import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { constants as fsConstants, realpathSync, type Stats, type BigIntStats } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, rm, stat } from 'node:fs/promises';

export function canonicalTmpdir(): string {
  const raw = os.tmpdir();
  try {
    return realpathSync.native(raw);
  } catch {
    return raw;
  }
}

export class PathBoundaryViolationError extends Error {
  readonly code = 'E_PATH_BOUNDARY_VIOLATION' as const;
  readonly status = 403;

  constructor(message: string) {
    super(message);
    this.name = 'PathBoundaryViolationError';
  }
}

/* -------------------------------------------------------------------------- */
/* R1-05: Canonical `realpath` Boundary Enforcement                           */
/* -------------------------------------------------------------------------- */

export function isPathInsideRoot(
  rootPath: string,
  targetPath: string,
  options?: { readonly allowEqual?: boolean },
): boolean {
  const normRoot = path.resolve(rootPath);
  const normTarget = path.resolve(targetPath);
  const cmpRoot = process.platform === 'win32' ? normRoot.toLowerCase() : normRoot;
  const cmpTarget = process.platform === 'win32' ? normTarget.toLowerCase() : normTarget;
  const rel = path.relative(cmpRoot, cmpTarget);
  if (rel === '') {
    return options?.allowEqual === true;
  }
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * Resolves both `rootDir` and `candidatePath` via `fs.realpath` and guarantees the canonical
 * target resides strictly within `realRoot` (defeating symlinks and Windows directory junctions).
 *
 * Returns `null` when either `rootDir` or `candidatePath` does not exist;
 * throws `PathBoundaryViolationError` (403) when lexical or canonical path escapes `rootDir`.
 */
export async function resolveRealPathWithinRoot(
  rootDir: string,
  candidatePath: string,
  options?: { readonly requireFile?: boolean; readonly allowRootDir?: boolean },
): Promise<string | null> {
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝访问。');
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate, { allowEqual: options?.allowRootDir === true })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  let realTarget: string;
  try {
    realTarget = await realpath(resolvedCandidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  if (!isPathInsideRoot(realRoot, realTarget, { allowEqual: options?.allowRootDir === true })) {
    throw new PathBoundaryViolationError(
      '检测到符号链接或目录联接（Junction）逃逸出受控目录边界，已拒绝读取。',
    );
  }

  if (options?.requireFile !== false) {
    const st = await stat(realTarget);
    if (!st.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
  }

  return realTarget;
}

interface NonFollowingNodeStamp {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly ctimeNs: bigint;
  readonly mtimeNs: bigint;
}

async function captureNonFollowingChainStamps(
  realRoot: string,
  relSegments: readonly string[],
): Promise<{ readonly dirStamps: readonly NonFollowingNodeStamp[]; readonly leafStat: BigIntStats }> {
  const dirStamps: NonFollowingNodeStamp[] = [];

  const checkDir = async (dirPath: string): Promise<void> => {
    let st: BigIntStats;
    try {
      st = await lstat(dirPath, { bigint: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new PathBoundaryViolationError('文件读取期间目录结构发生并发移除或替换，已拒绝读取。');
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new PathBoundaryViolationError(
        '检测到路径组件包含符号链接或目录联接（Junction），已拒绝读取。',
      );
    }
    dirStamps.push({
      path: dirPath,
      dev: st.dev,
      ino: st.ino,
      ctimeNs: st.ctimeNs,
      mtimeNs: st.mtimeNs,
    });
  };

  await checkDir(realRoot);
  let curPath = realRoot;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    curPath = path.join(curPath, relSegments[i]!);
    await checkDir(curPath);
  }

  const leafPath = path.join(curPath, relSegments[relSegments.length - 1]!);
  let leafStat: BigIntStats;
  try {
    leafStat = await lstat(leafPath, { bigint: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new PathBoundaryViolationError('文件读取期间目标路径被移除或替换，已拒绝读取。');
    }
    throw err;
  }
  if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
    throw new PathBoundaryViolationError(
      '目标文件为符号链接、重解析点或非常规文件，已拒绝读取。',
    );
  }

  return { dirStamps, leafStat };
}

/**
 * R1-05: Opens the target via a single `FileHandle` (with `O_NOFOLLOW` where supported),
 * verifies canonical membership directly from the open descriptor (`/proc/self/fd/<fd>` on Linux)
 * AND enforces a two-pass non-following `lstat` directory-chain `(dev, ino, ctimeNs, mtimeNs)`
 * stability sandwich pinned to `(handleStat.dev, handleStat.ino)` while the handle remains open
 * (defeating both leaf swaps AND parent-directory junction flip-flop races on Windows/POSIX).
 */
export class FileSizeLimitExceededError extends Error {
  readonly code = 'E_FILE_SIZE_LIMIT_EXCEEDED' as const;
  readonly status = 413;
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(maxBytes: number, actualBytes: number, message?: string) {
    super(
      message ??
        `文件大小（${actualBytes} bytes）超出允许读取上限（${maxBytes} bytes），已拒绝读入内存。`,
    );
    this.name = 'FileSizeLimitExceededError';
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

export class FileExtensionNotAllowedError extends Error {
  readonly code = 'E_FILE_EXTENSION_NOT_ALLOWED' as const;
  readonly status = 415;

  constructor(message: string) {
    super(message);
    this.name = 'FileExtensionNotAllowedError';
  }
}

export async function readFileWithinRealRoot(
  rootDir: string,
  candidatePath: string,
  options?: {
    /** Optional deterministic test hook invoked immediately after `open()` before verification. */
    readonly onAfterOpen?: () => Promise<void>;
    /** Optional deterministic test hook invoked between Pass A and Pass B of non-following chain verification. */
    readonly onBetweenVerifyPasses?: () => Promise<void>;
    readVerified?: (handle: import("node:fs/promises").FileHandle, size: bigint) => Promise<Buffer>;
    /** R2-17: Optional hard byte ceiling enforced on open handle stat AND bounded chunked read before full buffering. */
    readonly maxBytes?: number;
    /** R2-17: Optional allowlist of lowercase file extensions (e.g. `['.png', '.json']`) checked BEFORE opening handle. */
    readonly allowedExtensions?: readonly string[];
  },
): Promise<{ readonly bytes: Buffer; readonly realPath: string } | null> {
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝访问。');
  }

  if (options?.allowedExtensions && options.allowedExtensions.length > 0) {
    const ext = path.extname(candidatePath).toLowerCase();
    const allowedSet = new Set(options.allowedExtensions.map((e) => e.toLowerCase()));
    if (!allowedSet.has(ext)) {
      throw new FileExtensionNotAllowedError(
        `不支持的文件格式「${ext || '(无后缀)'}」，仅允许 ${options.allowedExtensions.join(' / ')} 文件。`,
      );
    }
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  if (!isPathInsideRoot(resolvedRoot, resolvedCandidate, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }

  // Enforce non-reparse relative traversal from `realRoot` (rejecting any symlink/junction along `candidatePath`!)
  const relFromCandidateRoot = path.relative(resolvedRoot, resolvedCandidate);
  const relSegments = relFromCandidateRoot.split(path.sep).filter((seg) => seg.length > 0);
  if (
    relSegments.length === 0 ||
    relSegments.some((seg) => seg === '.' || seg === '..')
  ) {
    throw new PathBoundaryViolationError('目标相对路径非法，已拒绝访问。');
  }

  // Pre-open non-following check: reject symlinks/junctions on any segment of `resolvedCandidate`
  let walkCheck = resolvedRoot;
  for (let i = 0; i < relSegments.length; i += 1) {
    walkCheck = path.join(walkCheck, relSegments[i]!);
    let st: Stats;
    try {
      st = await lstat(walkCheck);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return null;
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new PathBoundaryViolationError(
        '检测到符号链接或目录联接（Junction）逃逸出受控目录边界，已拒绝读取。',
      );
    }
    if (i < relSegments.length - 1 && !st.isDirectory()) {
      return null;
    }
    if (i === relSegments.length - 1 && !st.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
  }

  const expectedCanonicalTarget = path.join(realRoot, ...relSegments);
  if (!isPathInsideRoot(realRoot, expectedCanonicalTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标路径超出允许根目录边界，已拒绝访问。');
  }

  const openFlags =
    fsConstants.O_RDONLY |
    (typeof (fsConstants as Record<string, number>).O_NOFOLLOW === 'number'
      ? (fsConstants as Record<string, number>).O_NOFOLLOW!
      : 0);

  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(expectedCanonicalTarget, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new PathBoundaryViolationError('检测到符号链接打开拦截（O_NOFOLLOW），已拒绝读取。');
    }
    throw err;
  }

  try {
    if (options?.onAfterOpen) {
      await options.onAfterOpen();
    }

    const handleStat = await handle.stat({ bigint: true });
    if (!handleStat.isFile()) {
      throw new PathBoundaryViolationError('目标不是普通文件，已拒绝读取。');
    }
    if (options?.maxBytes !== undefined && handleStat.size > BigInt(options.maxBytes)) {
      throw new FileSizeLimitExceededError(options.maxBytes, Number(handleStat.size));
    }

    // 1. Direct kernel fd-to-realpath check where `/proc/self/fd/<fd>` exists (Linux)
    if (process.platform === 'linux') {
      const fdCanonicalPath = await realpath(`/proc/self/fd/${handle.fd}`);
      if (!isPathInsideRoot(realRoot, fdCanonicalPath, { allowEqual: false })) {
        throw new PathBoundaryViolationError(
          '句柄内核最终路径超出受控根目录边界，已拒绝读取。',
        );
      }
    }

    // 2. Pass A: Non-following `lstat` walk from `realRoot` down to leaf + `(dev, ino)` match with open `handle`
    const passA = await captureNonFollowingChainStamps(realRoot, relSegments);
    if (passA.leafStat.dev !== handleStat.dev || passA.leafStat.ino !== handleStat.ino) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间目标对象发生并发替换（dev/ino 不一致），已拒绝读取。',
      );
    }

    if (options?.onBetweenVerifyPasses) {
      await options.onBetweenVerifyPasses();
    }

    // 3. Pass B: Re-verify `resolvedRoot` realpath AND every directory's unforgeable `(dev, ino, ctimeNs, mtimeNs)`
    // + leaf `(dev, ino)` while `handle` remains pinned open (defeating parent-directory flip-flop races)!
    const currentRealRoot = await realpath(resolvedRoot);
    if (
      (process.platform === 'win32'
        ? currentRealRoot.toLowerCase() !== realRoot.toLowerCase()
        : currentRealRoot !== realRoot) ||
      !isPathInsideRoot(currentRealRoot, expectedCanonicalTarget, { allowEqual: false })
    ) {
      throw new PathBoundaryViolationError(
        '检测到文件打开期间受控根目录发生并发重绑定，已拒绝读取。',
      );
    }

    const passB = await captureNonFollowingChainStamps(realRoot, relSegments);
    if (
      passB.leafStat.dev !== handleStat.dev ||
      passB.leafStat.ino !== handleStat.ino ||
      passB.dirStamps.length !== passA.dirStamps.length
    ) {
      throw new PathBoundaryViolationError(
        '检测到文件核验期间目标对象发生并发替换（dev/ino 不一致），已拒绝读取。',
      );
    }
    for (let i = 0; i < passA.dirStamps.length; i += 1) {
      const a = passA.dirStamps[i]!;
      const b = passB.dirStamps[i]!;
      if (
        a.dev !== b.dev ||
        a.ino !== b.ino ||
        a.ctimeNs !== b.ctimeNs ||
        a.mtimeNs !== b.mtimeNs
      ) {
        throw new PathBoundaryViolationError(
          '检测到文件核验期间父级目录发生并发重命名或联接切换，已拒绝读取。',
        );
      }
    }

    let bytes: Buffer;
    if (options?.readVerified) bytes = await options.readVerified(handle, handleStat.size);
    else if (options?.maxBytes !== undefined) {
      const cap = Math.max(0, Math.trunc(options.maxBytes));
      const chunks: Buffer[] = [];
      let totalRead = 0;
      const chunkBuf = Buffer.alloc(Math.min(64 * 1024, Math.max(1, cap + 1)));
      while (true) {
        const remainingPlusOne = cap - totalRead + 1;
        const toRead = Math.min(chunkBuf.length, remainingPlusOne);
        const { bytesRead } = await handle.read(chunkBuf, 0, toRead, totalRead);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
        if (totalRead > cap) {
          throw new FileSizeLimitExceededError(cap, totalRead);
        }
        chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
      }
      bytes = Buffer.concat(chunks);
    } else {
      bytes = await handle.readFile();
    }
    return { bytes, realPath: expectedCanonicalTarget };
  } finally {
    await handle.close().catch(() => {});
  }
}

export interface WriteFileWithinRealRootParams {
  readonly rootDir: string;
  readonly targetPath: string;
  readonly data: Buffer | string;
  readonly encoding?: BufferEncoding;
  readonly createMissingDirs?: boolean;
}

/**
 * R2-02 & R2-09: Verifies `rootDir`, every intermediate parent directory segment, and the leaf
 * target against symlinks / Windows directory junctions BEFORE any write, stages bytes into an
 * exclusive (`O_CREAT | O_EXCL`) same-directory temporary file, re-verifies the non-following
 * parent chain and leaf target, and atomically replaces the destination.
 */
export async function writeFileAtomicallyWithinRealRoot(
  params: WriteFileWithinRealRootParams,
): Promise<{ readonly canonicalPath: string; readonly realRoot: string }> {
  const { rootDir, targetPath, data, encoding, createMissingDirs = true } = params;
  if (rootDir.includes('\0') || targetPath.includes('\0')) {
    throw new PathBoundaryViolationError('路径包含非法空字节，已拒绝写入。');
  }

  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isPathInsideRoot(resolvedRoot, resolvedTarget, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标写入路径超出可信根目录边界，已拒绝写入。');
  }

  const relFromRoot = path.relative(resolvedRoot, resolvedTarget);
  const relSegments = relFromRoot.split(path.sep).filter((seg) => seg.length > 0);
  if (relSegments.length === 0 || relSegments.some((seg) => seg === '.' || seg === '..')) {
    throw new PathBoundaryViolationError('目标相对路径非法，已拒绝写入。');
  }

  // Ensure rootDir exists and is NOT itself a symlink/junction
  let rootLstat: Stats | null = null;
  try {
    rootLstat = await lstat(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') throw err;
  }
  if (!rootLstat) {
    if (!createMissingDirs) {
      throw new PathBoundaryViolationError('可信根目录不存在，已拒绝写入。');
    }
    await mkdir(resolvedRoot, { recursive: true });
    rootLstat = await lstat(resolvedRoot);
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new PathBoundaryViolationError(
      '检测到受控根目录自身为符号链接或目录联接（Junction），已拒绝写入。',
    );
  }
  const realRoot = await realpath(resolvedRoot);

  const verifyOrCreateDirChain = async (allowCreate: boolean): Promise<string> => {
    let cur = realRoot;
    for (let i = 0; i < relSegments.length - 1; i += 1) {
      cur = path.join(cur, relSegments[i]!);
      let st: Stats | null = null;
      try {
        st = await lstat(cur);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code !== 'ENOENT') throw err;
      }
      if (!st) {
        if (!allowCreate) {
          throw new PathBoundaryViolationError('写入核验期间父级目录被移除，已拒绝写入。');
        }
        await mkdir(cur);
        st = await lstat(cur);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new PathBoundaryViolationError(
          '检测到写入父路径包含符号链接或目录联接（Junction），已拒绝写入。',
        );
      }
      const realCur = await realpath(cur);
      if (!isPathInsideRoot(realRoot, realCur, { allowEqual: true })) {
        throw new PathBoundaryViolationError('父级目录规范路径超出受控根目录边界，已拒绝写入。');
      }
    }
    return cur;
  };

  const assertLeafNotSymlink = async (destPath: string): Promise<void> => {
    try {
      const destStat = await lstat(destPath);
      if (destStat.isSymbolicLink() || !destStat.isFile()) {
        throw new PathBoundaryViolationError(
          '目标文件为符号链接、重解析点或非常规文件，已拒绝写入。',
        );
      }
    } catch (err) {
      if (err instanceof PathBoundaryViolationError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT') throw err;
    }
  };

  const canonicalParentDir = await verifyOrCreateDirChain(createMissingDirs);
  const leafName = relSegments[relSegments.length - 1]!;
  const canonicalDest = path.join(canonicalParentDir, leafName);
  if (!isPathInsideRoot(realRoot, canonicalDest, { allowEqual: false })) {
    throw new PathBoundaryViolationError('目标文件规范路径超出受控根目录边界，已拒绝写入。');
  }
  await assertLeafNotSymlink(canonicalDest);

  const payloadBuf = Buffer.isBuffer(data) ? data : Buffer.from(data, encoding ?? 'utf8');
  const tempPath = path.join(
    canonicalParentDir,
    `.${leafName}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
  );
  const exclFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof (fsConstants as Record<string, number>).O_NOFOLLOW === 'number'
      ? (fsConstants as Record<string, number>).O_NOFOLLOW!
      : 0);

  let tempCreated = false;
  try {
    const fh = await open(tempPath, exclFlags, 0o600);
    tempCreated = true;
    try {
      await fh.writeFile(payloadBuf);
      await fh.sync().catch(() => {});
    } finally {
      await fh.close();
    }

    // Re-verify parent chain and destination leaf right before atomic replacement
    const recheckedParent = await verifyOrCreateDirChain(false);
    const recheckedDest = path.join(recheckedParent, leafName);
    await assertLeafNotSymlink(recheckedDest);
    await rename(tempPath, recheckedDest);
    tempCreated = false;
    return { canonicalPath: recheckedDest, realRoot };
  } catch (err) {
    if (tempCreated) {
      await rm(tempPath, { force: true }).catch(() => {});
    }
    throw err;
  }
}

/* -------------------------------------------------------------------------- */
/* R1-17 & R1-18: Per-Path Commit Lock + Transactional `.bak` Atomic Replace  */
/* -------------------------------------------------------------------------- */

type DirectoryIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

function sameIdentity(a: DirectoryIdentity, b: DirectoryIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

// Shared only by sibling security modules.
export {
  type DirectoryIdentity,
  sameIdentity,
};
