import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { constants as fsConstants, type BigIntStats } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import {
  type DirectoryIdentity,
  PathBoundaryViolationError,
  readFileWithinRealRoot,
  sameIdentity,
} from './root-paths.js';
import { withFileCommitLock } from './file-commit.js';

export interface PinImmutableFileFsOps {
  readonly chmod?: (handle: FileHandle, mode: number) => Promise<void>;
  readonly lstat?: (targetPath: string, opts: { bigint: true }) => Promise<BigIntStats>;
  readonly stat?: (targetPath: string, opts: { bigint: true }) => Promise<BigIntStats>;
  /** Optional deterministic hook invoked right before opening temp files inside `pinnedDir`. */
  readonly onBeforeTempCreate?: (pinnedDir: string) => Promise<void>;
  /** Optional deterministic hook invoked right before atomic `rename(tempPart -> target)`. */
  readonly onBeforePublishRename?: (pinnedDir: string, tempPartPath: string) => Promise<void>;
}

function isReadOnlyStatMode(mode: bigint | number): boolean {
  return (Number(mode) & 0o222) === 0;
}

// Hold native directory handles without write/delete sharing from the volume down.
// Pin each component before inspecting its attributes or creating its child.
// Compiles `DirectoryPin` once per pooled worker process and explicitly disposes every
// SafeFileHandle on `release` before acknowledging so temp-dir cleanup never hits ENOTEMPTY.
const windowsPinWorkerScript = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class DirectoryPin {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern SafeFileHandle CreateFileW(string path, uint access, uint sharing,
    System.IntPtr security, uint disposition, uint flags, System.IntPtr template);
}
"@
$held = [Collections.Generic.List[Microsoft.Win32.SafeHandles.SafeFileHandle]]::new()
function Release-Held {
  for ($i = $held.Count - 1; $i -ge 0; $i--) {
    try { $held[$i].Dispose() } catch {}
  }
  $held.Clear()
}
function Hold-Directory([string]$name) {
  # FILE_READ_ATTRIBUTES, FILE_SHARE_READ, OPEN_EXISTING, BACKUP_SEMANTICS | OPEN_REPARSE_POINT
  $h = [DirectoryPin]::CreateFileW($name, 128, 1, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
  if ($h.IsInvalid) { throw 'Directory pin failed' }
  $held.Add($h)
  $attributes = [IO.File]::GetAttributes($name)
  if (!$attributes.HasFlag([IO.FileAttributes]::Directory) -or
      $attributes.HasFlag([IO.FileAttributes]::ReparsePoint)) { throw 'Invalid directory' }
}
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
[Console]::WriteLine('ready')
[Console]::Out.Flush()
$currentParent = $null
while ($true) {
  $cmd = [Console]::ReadLine()
  if ($null -eq $cmd -or $cmd -eq 'quit') {
    Release-Held
    break
  }
  if ($cmd.StartsWith('hold ')) {
    Release-Held
    $currentParent = $null
    try {
      $b64 = $cmd.Substring(5)
      $parentPath = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($b64))
      $chain = [Collections.Generic.Stack[string]]::new()
      $cur = [IO.DirectoryInfo]::new($parentPath)
      while ($cur.Parent) {
        $chain.Push($cur.FullName)
        $cur = $cur.Parent
      }
      foreach ($name in $chain) { Hold-Directory $name }
      $currentParent = $parentPath
      [Console]::WriteLine('parent')
    } catch {
      Release-Held
      [Console]::WriteLine('err')
    }
    [Console]::Out.Flush()
    continue
  }
  if ($cmd -eq 'bind') {
    try {
      if ([string]::IsNullOrEmpty($currentParent)) { throw 'No held parent' }
      $dir = [IO.Path]::Combine($currentParent, '_pinned')
      if (![IO.Directory]::Exists($dir)) {
        $acl = New-Object Security.AccessControl.DirectorySecurity
        $acl.SetOwner($sid)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
          $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
        [IO.Directory]::CreateDirectory($dir, $acl) | Out-Null
      }
      Hold-Directory $dir
      $acl = [IO.Directory]::GetAccessControl($dir)
      $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
      if ($null -eq $descriptor.DiscretionaryAcl) { throw 'Null DACL' }
      if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin $trusted) { throw 'Untrusted owner' }
      foreach ($ace in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -notin $trusted -and
            (([int]$ace.FileSystemRights -band 0x500D0156) -ne 0)) { throw 'Untrusted write ACE' }
      }
      [Console]::WriteLine('bound')
    } catch {
      Release-Held
      $currentParent = $null
      [Console]::WriteLine('err')
    }
    [Console]::Out.Flush()
    continue
  }
  if ($cmd -eq 'release') {
    Release-Held
    $currentParent = $null
    [Console]::WriteLine('released')
    [Console]::Out.Flush()
    continue
  }
}
`;

interface WindowsPinWorker {
  readonly child: ReturnType<typeof spawn>;
  readonly lines: ReturnType<typeof createInterface>;
  readonly reader: AsyncIterator<string>;
  readonly closed: Promise<void>;
  dead: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

const MAX_IDLE_WIN_PIN_WORKERS = 2;

const WIN_PIN_WORKER_IDLE_MS = 4_000;

const idleWindowsPinWorkers: WindowsPinWorker[] = [];

const allWindowsPinWorkers = new Set<WindowsPinWorker>();

let winPinExitHookRegistered = false;

function setStreamUnref(stream: unknown, unref: boolean): void {
  const s = stream as { unref?: () => void; ref?: () => void } | null | undefined;
  if (!s) return;
  if (unref) s.unref?.();
  else s.ref?.();
}

function setWindowsPinWorkerIdle(worker: WindowsPinWorker, idle: boolean): void {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  if (idle) {
    worker.child.unref?.();
    setStreamUnref(worker.child.stdin, true);
    setStreamUnref(worker.child.stdout, true);
    setStreamUnref(worker.child.stderr, true);
    worker.idleTimer = setTimeout(() => {
      const idx = idleWindowsPinWorkers.indexOf(worker);
      if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
      void destroyWindowsPinWorker(worker);
    }, WIN_PIN_WORKER_IDLE_MS);
    worker.idleTimer.unref?.();
  } else {
    worker.child.ref?.();
    setStreamUnref(worker.child.stdin, false);
    setStreamUnref(worker.child.stdout, false);
    setStreamUnref(worker.child.stderr, false);
  }
}

async function destroyWindowsPinWorker(worker: WindowsPinWorker): Promise<void> {
  if (worker.idleTimer) {
    clearTimeout(worker.idleTimer);
    worker.idleTimer = null;
  }
  const idx = idleWindowsPinWorkers.indexOf(worker);
  if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
  allWindowsPinWorkers.delete(worker);
  if (!worker.dead) {
    worker.dead = true;
    try {
      worker.child.stdin?.end('quit\n');
    } catch {
      // ignore broken pipe
    }
    try {
      worker.child.kill();
    } catch {
      // ignore already exited
    }
  }
  await worker.closed;
  worker.lines.close();
}

function registerWinPinExitHooks(): void {
  if (winPinExitHookRegistered) return;
  winPinExitHookRegistered = true;
  const killAllSync = (): void => {
    for (const w of [...allWindowsPinWorkers]) {
      if (w.idleTimer) {
        clearTimeout(w.idleTimer);
        w.idleTimer = null;
      }
      w.dead = true;
      try {
        w.child.kill();
      } catch {
        // ignore
      }
    }
    idleWindowsPinWorkers.length = 0;
    allWindowsPinWorkers.clear();
  };
  process.once('beforeExit', killAllSync);
  process.once('exit', killAllSync);
}

async function acquireWindowsPinWorker(): Promise<WindowsPinWorker> {
  registerWinPinExitHooks();
  while (idleWindowsPinWorkers.length > 0) {
    const candidate = idleWindowsPinWorkers.pop()!;
    if (!candidate.dead && candidate.child.exitCode === null && !candidate.child.killed) {
      setWindowsPinWorkerIdle(candidate, false);
      return candidate;
    }
    await destroyWindowsPinWorker(candidate);
  }

  const child = spawn(
    path.win32.join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(windowsPinWorkerScript, 'utf16le').toString('base64')],
    {
      env: { ...process.env },
      cwd: process.env.SystemRoot!,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    },
  );
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  const worker: WindowsPinWorker = {
    child,
    lines,
    reader: lines[Symbol.asyncIterator](),
    closed,
    dead: false,
    idleTimer: null,
  };
  allWindowsPinWorkers.add(worker);
  child.once('close', () => {
    worker.dead = true;
    allWindowsPinWorkers.delete(worker);
    const idx = idleWindowsPinWorkers.indexOf(worker);
    if (idx >= 0) idleWindowsPinWorkers.splice(idx, 1);
  });
  child.once('error', () => {
    worker.dead = true;
    lines.close();
  });

  const readyLine = await worker.reader.next();
  if (readyLine.done || readyLine.value !== 'ready') {
    await destroyWindowsPinWorker(worker);
    throw new Error('无法初始化 Windows 目录固化助手。');
  }
  return worker;
}

async function withControlledPinDirectory<T>(
  parent: string,
  parentIdentity: DirectoryIdentity,
  verifyParent: () => Promise<void>,
  run: (dir: string) => Promise<T>,
): Promise<T> {
  if (process.platform === 'win32') {
    const worker = await acquireWindowsPinWorker();
    let workerHealthy = false;
    try {
      const sendReleaseAndCheckHealthy = async (): Promise<boolean> => {
        try {
          worker.child.stdin!.write('release\n');
          const relResp = await worker.reader.next();
          return !relResp.done && relResp.value === 'released';
        } catch {
          return false;
        }
      };

      const encodedParent = Buffer.from(parent, 'utf16le').toString('base64');
      worker.child.stdin!.write(`hold ${encodedParent}\n`);
      const parentResp = await worker.reader.next();
      if (parentResp.done || parentResp.value !== 'parent') {
        if (!parentResp.done && parentResp.value === 'err') {
          workerHealthy = true;
        }
        throw new Error('无法固定权重父目录。');
      }
      try {
        await verifyParent();
      } catch (verifyErr) {
        workerHealthy = await sendReleaseAndCheckHealthy();
        throw verifyErr;
      }
      worker.child.stdin!.write('bind\n');
      const boundResp = await worker.reader.next();
      if (boundResp.done || boundResp.value !== 'bound') {
        if (!boundResp.done && boundResp.value === 'err') {
          workerHealthy = true;
        }
        throw new Error('固化目录必须由宿主独占写入。');
      }
      try {
        const result = await run(path.join(parent, '_pinned'));
        workerHealthy = await sendReleaseAndCheckHealthy();
        return result;
      } catch (runErr) {
        workerHealthy = await sendReleaseAndCheckHealthy();
        throw runErr;
      }
    } finally {
      if (
        workerHealthy &&
        !worker.dead &&
        worker.child.exitCode === null &&
        idleWindowsPinWorkers.length < MAX_IDLE_WIN_PIN_WORKERS
      ) {
        setWindowsPinWorkerIdle(worker, true);
        idleWindowsPinWorkers.push(worker);
      } else {
        await destroyWindowsPinWorker(worker);
      }
    }
  }

  if (process.platform !== 'linux') throw new Error('当前平台无法安全固定权重目录。');
  const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | fsConstants.O_NOFOLLOW;
  const parentFd = await open(parent, flags);
  try {
    if (!sameIdentity(await parentFd.stat({ bigint: true }), parentIdentity)) {
      throw new PathBoundaryViolationError('固化父目录身份已变化。');
    }
    await verifyParent();
    const scoped = `/proc/self/fd/${parentFd.fd}/_pinned`;
    await mkdir(scoped, { mode: 0o700 }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    });
    const dirFd = await open(scoped, flags);
    try {
      const st = await dirFd.stat({ bigint: true });
      if (st.uid !== BigInt(process.geteuid!()) || (st.mode & 0o022n) !== 0n) {
        throw new Error('固化目录必须由宿主独占写入。');
      }
      return await run(`/proc/self/fd/${dirFd.fd}`);
    } finally {
      await dirFd.close();
    }
  } finally {
    await parentFd.close();
  }
}

export async function materializeImmutablePinnedFileWithinRealRoot(params: {
  readonly rootDir: string;
  readonly pinnedRelPath: string;
  readonly expectedBytes: Buffer;
  readonly expectedSha256: string;
  readonly fsOps?: PinImmutableFileFsOps;
}): Promise<{ readonly pinnedAbsPath: string; readonly realPath: string }> {
  const { pinnedRelPath, expectedBytes, expectedSha256, fsOps } = params;
  const segments = pinnedRelPath.split('/');
  const leaf = segments.pop();
  if (!/^[a-f0-9]{64}$/.test(expectedSha256) || leaf !== `${expectedSha256}.safetensors` ||
      segments.pop() !== '_pinned' ||
      segments.some((s) => !s || s === '.' || s === '..' || s !== s.trim() || /[\\:\0]/.test(s))) {
    throw new PathBoundaryViolationError('非法的摘要固化路径。');
  }
  const root = path.resolve(params.rootDir);
  const parent = path.join(root, ...segments);
  const pinnedDir = path.join(parent, '_pinned');
  const target = path.join(pinnedDir, leaf);
  const inspect = fsOps?.lstat ?? lstat;
  const follow = fsOps?.stat ?? stat;
  const opts = { bigint: true } as const;
  const readOptional = async (name: string) => inspect(name, opts).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  });

  return withFileCommitLock(target, async () => {
    const stamps = new Map<string, DirectoryIdentity>();
    const checkDirectory = async (name: string) => {
      const st = await inspect(name, opts);
      const previous = stamps.get(name);
      if (!st.isDirectory() || st.isSymbolicLink() || (previous && !sameIdentity(previous, st)) ||
          path.relative(name, await realpath(name)) !== '') {
        throw new PathBoundaryViolationError('权重目录链已变化或包含目录联接。');
      }
      stamps.set(name, st);
      return st;
    };
    const verifyParent = async () => {
      let dir = root;
      await checkDirectory(dir);
      for (const segment of segments) {
        dir = path.join(dir, segment);
        await checkDirectory(dir);
      }
    };
    await verifyParent();
    const priorDir = await readOptional(pinnedDir);
    if (priorDir) await checkDirectory(pinnedDir);
    await fsOps?.onBeforeTempCreate?.(pinnedDir);

    return withControlledPinDirectory(parent, stamps.get(parent)!, verifyParent, async (scope) => {
      const verifyDirectory = async () => {
        await verifyParent();
        if (!sameIdentity(await checkDirectory(pinnedDir), await stat(scope, opts))) {
          throw new PathBoundaryViolationError('固化目录与固定句柄不匹配。');
        }
      };
      await verifyDirectory();
      const destination = path.join(scope, leaf);
      const existing = await readOptional(destination);
      const verifyBytes = async (identity: DirectoryIdentity) => {
        const bytes = await readFileWithinRealRoot(root, target);
        const st = await inspect(destination, opts);
        await verifyDirectory();
        if (!bytes || !sameIdentity(st, identity) || !st.isFile() || st.nlink !== 1n ||
            !isReadOnlyStatMode(st.mode)) {
          throw new Error('固化权重身份、权限或字节摘要校验失败。');
        }
        if (createHash('sha256').update(bytes.bytes).digest('hex') !== expectedSha256) return null;
        return { pinnedAbsPath: target, realPath: bytes.realPath };
      };
      if (existing && !existing.isFile()) throw new PathBoundaryViolationError('摘要目标不是普通文件。');
      if (existing?.nlink === 1n && isReadOnlyStatMode(existing.mode)) {
        const reusable = await verifyBytes(existing);
        if (reusable) return reusable;
      }

      const part = path.join(scope, `.${leaf}.part.${randomUUID()}`);
      const handle = await open(part, fsConstants.O_CREAT | fsConstants.O_EXCL |
        fsConstants.O_RDWR | (fsConstants.O_NOFOLLOW ?? 0), 0o600);
      let published = false;
      try {
        const identity = await handle.stat(opts);
        const checkPart = async () => {
          const st = await handle.stat(opts);
          const entry = await inspect(part, opts);
          if (!st.isFile() || st.nlink !== 1n || !entry.isFile() || entry.nlink !== 1n ||
              !sameIdentity(identity, st) || !sameIdentity(st, entry)) {
            throw new PathBoundaryViolationError('临时权重文件身份已变化。');
          }
        };
        try {
          await checkPart();
          await handle.writeFile(expectedBytes);
          await handle.sync();
          await checkPart();
          if (fsOps?.chmod) await fsOps.chmod(handle, 0o444);
          else await handle.chmod(0o444);
          await fsOps?.onBeforePublishRename?.(pinnedDir, path.join(pinnedDir, path.basename(part)));
          await verifyDirectory();
          await checkPart();
          if (!isReadOnlyStatMode((await follow(part, opts)).mode)) throw new Error('固化权重未设为只读。');
          const current = await readOptional(destination);
          if (existing ? !current || !sameIdentity(existing, current) : current) {
            throw new PathBoundaryViolationError('发布目标身份已变化。');
          }
          // Windows cannot replace a read-only destination via rename. Only discard a
          // verified single-link stale copy, after the replacement is ready to publish.
          if (process.platform === 'win32' && current && isReadOnlyStatMode(current.mode)) {
            if (!current.isFile() || current.nlink !== 1n) throw new Error('只读旧目标具有额外硬链接。');
            await unlink(destination);
          }
          await rename(part, destination);
          published = true;
          const publishedFile = await verifyBytes(identity);
          if (!publishedFile) throw new Error('固化权重发布后字节摘要不匹配。');
          return publishedFile;
        } finally {
          if (!published) {
            const st = await readOptional(part);
            const held = await handle.stat(opts);
            if (st?.isFile() && st.nlink === 1n && held.isFile() && held.nlink === 1n &&
                sameIdentity(identity, st) && sameIdentity(identity, held)) {
              await handle.chmod(0o600);
              await unlink(part);
            }
          }
        }
      } finally {
        await handle.close();
      }
    });
  });
}
