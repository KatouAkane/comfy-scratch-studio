import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { type BigIntStats } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type DirectoryIdentity,
  PathBoundaryViolationError,
  isPathInsideRoot,
  readFileWithinRealRoot,
  sameIdentity,
} from './root-paths.js';

/** Coordinate DSH and MCP processes. Never follow a junction or unlink a successor's lock. */
export async function withCrossProcessFileLock<T>(
  realRootDir: string,
  lockFilePath: string,
  fn: () => Promise<T>,
  { timeoutMs = 3_000, staleMs = 30_000 }: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const root = path.resolve(realRootDir);
  const target = path.resolve(lockFilePath);
  if (!isPathInsideRoot(root, target)) {
    throw new PathBoundaryViolationError('锁文件超出共享根目录边界。');
  }

  await mkdir(root, { recursive: true });
  const canonicalRoot = await realpath(root);
  const segments = path.relative(root, target).split(path.sep);
  const leaf = segments.pop()!;
  const parents = new Map<string, DirectoryIdentity>();
  const verifyParent = async (create = false) => {
    let dir = root;
    let canonical = canonicalRoot;
    for (const segment of ['', ...segments]) {
      dir = path.join(dir, segment);
      canonical = path.join(canonical, segment);
      if (create && segment) {
        await mkdir(dir).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== 'EEXIST') throw err;
        });
      }
      const st = await lstat(dir, { bigint: true });
      const pinned = parents.get(dir);
      if (!st.isDirectory() || st.isSymbolicLink() || (pinned && !sameIdentity(pinned, st)) ||
          path.relative(canonical, await realpath(dir)) !== '') {
        throw new PathBoundaryViolationError('锁目录身份已变化或包含符号链接、目录联接。');
      }
      parents.set(dir, st);
    }
    return path.join(canonical, leaf);
  };
  const lock = await verifyParent(true);
  const inspectLock = async () => {
    await verifyParent();
    const st = await lstat(lock, { bigint: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null;
      throw err;
    });
    if (st && (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n)) {
      throw new PathBoundaryViolationError('锁文件是链接或非常规文件。');
    }
    return st;
  };
  const removeOwned = async (owner: DirectoryIdentity) => {
    for (let attempt = 0; ; attempt++) {
      const entry = await inspectLock();
      if (!entry || !sameIdentity(owner, entry)) return;
      try {
        await unlink(lock);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') return;
        if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
        await delay(10 * (attempt + 1));
      }
    }
  };

  const deadline = Date.now() + timeoutMs;
  const expired = (entry: BigIntStats) => Date.now() - Number(entry.mtimeMs) > staleMs;
  const reapStale = async (observed: BigIntStats) => {
    // Serialize competing reapers so a late unlink cannot remove a newly acquired lock.
    return withCrossProcessFileLock(root, target + '.reap', async () => {
      const entry = await inspectLock();
      if (!entry || !sameIdentity(observed, entry) || !expired(entry)) return;
      const data = await readFileWithinRealRoot(root, target, { maxBytes: 1024 });
      if (!data) return;
      let pid: number | undefined;
      try {
        pid = JSON.parse(data.bytes.toString('utf8'))?.pid;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err; // Crash before metadata was fully written.
      }
      if (pid && Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff) {
        try {
          process.kill(pid, 0); // Long imports can exceed the stale TTL.
          return;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return;
        }
      }
      await removeOwned(entry);
    }, { timeoutMs: Math.max(0, deadline - Date.now()), staleMs });
  };

  let handle: FileHandle;
  let wait = 10;
  for (;;) {
    try {
      handle = await open(lock, 'wx', 0o600);
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM' && code !== 'EBUSY') throw err;
      const entry = await inspectLock();
      if (entry && expired(entry)) await reapStale(entry);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error('共享资产写锁等待超时，请稍后重试。');
      await delay(Math.min(wait, remaining));
      wait = Math.min(100, wait * 2);
      await verifyParent();
    }
  }

  let owner: BigIntStats | undefined;
  try {
    owner = await handle.stat({ bigint: true });
    const entry = await inspectLock();
    if (!entry || !sameIdentity(owner, entry)) {
      throw new PathBoundaryViolationError('锁文件身份已变化，已拒绝写入。');
    }
    await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
    return await fn();
  } finally {
    await handle.close();
    if (owner) await removeOwned(owner);
  }
}

const activeFileCommitLocks = new Map<string, Promise<void>>();

const heldCommitLockKeys = new AsyncLocalStorage<ReadonlySet<string>>();

function normalizeLockKey(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export async function withFileCommitLock<T>(
  targetPath: string,
  fn: () => Promise<T>,
): Promise<T> {
  const key = normalizeLockKey(targetPath);
  const currentHeld = heldCommitLockKeys.getStore();
  if (currentHeld?.has(key)) {
    // Re-entrant call within the same async execution context already owning `key`:
    // execute directly under the outer lock instead of waiting on `prev` (which would self-deadlock!).
    return await fn();
  }

  const prev = activeFileCommitLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  activeFileCommitLocks.set(key, chained);

  await prev;
  const nextHeld = new Set(currentHeld);
  nextHeld.add(key);
  try {
    return await heldCommitLockKeys.run(nextHeld, fn);
  } finally {
    release();
    if (activeFileCommitLocks.get(key) === chained) {
      activeFileCommitLocks.delete(key);
    }
  }
}

/**
 * R1-17 P1: Serializes read-and-pin verification against concurrent `atomicReplaceFileWithBackup`
 * commits on the same target weight path so pinning never observes a transient rename window.
 */
export function runWithWeightCommitLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
  return withFileCommitLock(targetPath, fn);
}

export interface AtomicReplaceFsOps {
  readonly access?: (p: string) => Promise<void>;
  readonly rename?: (oldPath: string, newPath: string) => Promise<void>;
  readonly unlink?: (p: string) => Promise<void>;
  /** Invoked inside the same per-path commit lock immediately after `partPath -> finalPath` succeeds. */
  readonly onCommitted?: () => void | Promise<void>;
}

/**
 * Replaces `finalPath` with verified `partPath` transactionally using a `.bak` backup:
 * - Never calls `unlink(finalPath)` prior to successful commit
 * - If `finalPath` already exists: renames `finalPath -> backupPath`, then `partPath -> finalPath`
 * - If replacing fails, restores `backupPath -> finalPath` so the pre-existing working model is preserved intact
 */
export async function atomicReplaceFileWithBackup(
  partPath: string,
  finalPath: string,
  ops?: AtomicReplaceFsOps,
): Promise<void> {
  const accessFn = ops?.access ?? ((p: string) => access(p));
  const renameFn = ops?.rename ?? ((a: string, b: string) => rename(a, b));
  const unlinkFn = ops?.unlink ?? ((p: string) => unlink(p));

  await withFileCommitLock(finalPath, async () => {
    let targetExists = false;
    try {
      await accessFn(finalPath);
      targetExists = true;
    } catch {
      targetExists = false;
    }

    if (!targetExists) {
      await renameFn(partPath, finalPath);
      if (ops?.onCommitted) await ops.onCommitted();
      return;
    }

    const backupPath = `${finalPath}.bak.${randomBytes(6).toString('hex')}`;
    // Step 1: move existing weight safely aside to .bak (if this fails, original finalPath is untouched!)
    await renameFn(finalPath, backupPath);

    // Step 2: move verified .part into finalPath; rollback from .bak if anything fails
    try {
      await renameFn(partPath, finalPath);
    } catch (replaceErr) {
      try {
        await renameFn(backupPath, finalPath);
      } catch (rollbackErr) {
        throw new Error(
          `模型替换失败且恢复备份失败（备份仍保留于 ${backupPath}）：${replaceErr instanceof Error ? replaceErr.message : String(replaceErr)} / ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
      throw replaceErr;
    }

    if (ops?.onCommitted) {
      await ops.onCommitted();
    }

    // Step 3: replacement succeeded; clean up .bak backup
    await unlinkFn(backupPath).catch(() => {});
  });
}

/* -------------------------------------------------------------------------- */
/* R1-17 P1: Shared Installed Weight Registry Across All Install Entrypoints  */
/* -------------------------------------------------------------------------- */

export interface CommittedWeightRecord {
  readonly normalizedPath: string;
  readonly absolutePath: string;
  readonly sha256: string;
  readonly ownerId: string;
  readonly source: 'trainer_hub' | 'lora_hub' | 'bootstrap_provisioner';
  readonly committedAt: string;
}

export type WeightCommittedListener = (record: CommittedWeightRecord) => void;

const sharedCommittedWeights = new Map<string, CommittedWeightRecord>();

const weightCommittedListeners = new Set<WeightCommittedListener>();

export function normalizeWeightPathKey(filePath: string): string {
  return normalizeLockKey(filePath);
}

export function recordCommittedWeightFile(params: {
  readonly absolutePath: string;
  readonly sha256: string;
  readonly ownerId: string;
  readonly source: 'trainer_hub' | 'lora_hub' | 'bootstrap_provisioner';
  readonly committedAt?: string;
}): CommittedWeightRecord {
  const normalizedPath = normalizeWeightPathKey(params.absolutePath);
  const record: CommittedWeightRecord = {
    normalizedPath,
    absolutePath: path.resolve(params.absolutePath),
    sha256: params.sha256.trim().toLowerCase(),
    ownerId: params.ownerId,
    source: params.source,
    committedAt: params.committedAt ?? new Date().toISOString(),
  };
  sharedCommittedWeights.set(normalizedPath, record);
  for (const listener of weightCommittedListeners) {
    try {
      listener(record);
    } catch {
      // ignore listener errors
    }
  }
  return record;
}

export function getCommittedWeightRecord(filePath: string): CommittedWeightRecord | undefined {
  return sharedCommittedWeights.get(normalizeWeightPathKey(filePath));
}

export function subscribeCommittedWeights(listener: WeightCommittedListener): () => void {
  weightCommittedListeners.add(listener);
  return () => {
    weightCommittedListeners.delete(listener);
  };
}
