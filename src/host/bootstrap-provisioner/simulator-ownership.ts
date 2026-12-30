import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { type ExecutionTrustContext, inspectPeBinaryBuffer, verifyTrustedBootstrapVenvInterpreter } from '../env-security.js';
import { isPathInsideRoot } from '../network-security.js';


export const SIMULATOR_VENV_STUB_CONTENT = '#!/usr/bin/env python3\n';
const SIMULATOR_COMFY_MAIN_CONTENT = '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n';
const SIMULATOR_COMFY_REQUIREMENTS_CONTENT = 'safetensors>=0.4.2\neinops\n';
const SIMULATOR_VENV_STUB_BUFFERS: readonly Buffer[] = [Buffer.from(SIMULATOR_VENV_STUB_CONTENT, 'utf8')];
const SIMULATOR_COMFY_MAIN_BUFFERS: readonly Buffer[] = [Buffer.from(SIMULATOR_COMFY_MAIN_CONTENT, 'utf8')];
const SIMULATOR_COMFY_REQUIREMENTS_BUFFERS: readonly Buffer[] = [
  Buffer.from(SIMULATOR_COMFY_REQUIREMENTS_CONTENT, 'utf8'),
];
const SIMULATOR_TORCH_VERSION_STUB_BUFFERS: readonly Buffer[] = [
  Buffer.from("__version__ = '2.11.0+cu128'\ncuda = '12.8'\nhip = None\n", 'utf8'),
  Buffer.from("__version__ = '2.9.1+rocm7.2.1'\ncuda = None\nhip = '7.2.1'\n", 'utf8'),
];
const SIMULATOR_MAX_STUB_FILE_BYTES = 256;

function normalizeAutoHealEntryKey(relPath: string, platform: NodeJS.Platform): string {
  // W3R-06: Preserve exact case on case-sensitive platforms (Linux / POSIX); only fold case on Windows!
  return platform === 'win32' ? relPath.toLowerCase() : relPath;
}

function isWindowsStorePythonAliasPath(filePath: string): boolean {
  return filePath.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\');
}

/**
 * Verifies that `pythonPath` is a genuine executable binary (not a 23-byte simulator stub
 * or a 0-byte Windows Store `WindowsApps\\python.exe` alias) so real-mode `spawn` never
 * fails with `ERROR_BAD_EXE_FORMAT` (`spawn UNKNOWN`).
 */
export async function isValidRealVenvPythonExecutable(
  pythonPath: string,
  platform: NodeJS.Platform = process.platform,
  options?: {
    readonly targetRootDir?: string;
    readonly trustContext?: ExecutionTrustContext;
  },
): Promise<boolean> {
  if (!pythonPath || isWindowsStorePythonAliasPath(pythonPath)) {
    return false;
  }
  if (options?.targetRootDir) {
    try {
      await verifyTrustedBootstrapVenvInterpreter({
        venvPythonPath: pythonPath,
        targetRootDir: options.targetRootDir,
        ...(options.trustContext ? { trustContext: options.trustContext } : {}),
        platform,
      });
      return true;
    } catch {
      return false;
    }
  }
  try {
    const st = await stat(pythonPath);
    if (!st.isFile() || st.size < 64 || st.size > 64 * 1024 * 1024) {
      return false;
    }
    const probeLen = Math.min(st.size, 2 * 1024 * 1024);
    const fh = await open(pythonPath, 'r');
    const head = Buffer.alloc(probeLen);
    try {
      const { bytesRead } = await fh.read(head, 0, probeLen, 0);
      if (bytesRead <= 0) return false;
      const slice = head.subarray(0, bytesRead);
      const ascii = slice.subarray(0, Math.min(bytesRead, 128)).toString('utf8');
      if (
        (ascii.startsWith(SIMULATOR_VENV_STUB_CONTENT) && st.size <= 64) ||
        ascii.includes('COMFY_SCRATCH_SIMULATOR_STUB')
      ) {
        return false;
      }
      if (platform === 'win32') {
        const pe = inspectPeBinaryBuffer(slice);
        return (
          pe.isValidPe &&
          pe.isExecutable &&
          !pe.isDll &&
          (pe.importedPythonDlls.length > 0 || pe.hasCpythonVenvLauncherMarkers)
        );
      }
      const isElf =
        bytesRead >= 4 && slice[0] === 0x7f && slice[1] === 0x45 && slice[2] === 0x4c && slice[3] === 0x46;
      const magicBE = bytesRead >= 4 ? slice.readUInt32BE(0) : 0;
      const isMachO =
        magicBE === 0xfeedface ||
        magicBE === 0xcefaedfe ||
        magicBE === 0xfeedfacf ||
        magicBE === 0xcffaedfe ||
        magicBE === 0xcafebabe;
      return isElf || isMachO;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

type SimulatorArtifactDirStatus =
  | 'missing'
  | 'pure_sim_stub'
  | 'real_or_mixed'
  | 'read_error'
  | 'reparse_point';

type AutoHealReadFileFn = (filePath: string) => Promise<Buffer | Uint8Array | string>;

export const defaultAutoHealReadFile: AutoHealReadFileFn = (filePath) => readFile(filePath);

async function verifyExactSimulatorStubFile(
  filePath: string,
  expectedBuffers: readonly Buffer[],
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<'exact_stub' | 'not_stub' | 'missing' | 'read_error' | 'reparse_point'> {
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink()) return 'reparse_point';
    if (!lst.isFile()) return 'not_stub';
    if (lst.size === 0 || lst.size > SIMULATOR_MAX_STUB_FILE_BYTES) return 'not_stub';
    const raw = await readRawFile(filePath);
    // W3R-06: Compare exact raw bytes (NO line-ending normalization!) so CRLF vs LF differences preserve files!
    const actualBuf = Buffer.isBuffer(raw)
      ? raw
      : raw instanceof Uint8Array
        ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
        : Buffer.from(raw, 'utf8');
    if (actualBuf.length === 0 || actualBuf.length > SIMULATOR_MAX_STUB_FILE_BYTES) {
      return 'not_stub';
    }
    const matchesExact = expectedBuffers.some(
      (exp) => exp.length === actualBuf.length && timingSafeEqual(exp, actualBuf),
    );
    return matchesExact ? 'exact_stub' : 'not_stub';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    return 'read_error';
  }
}

export async function inspectSimulatorVenvDirOwnership(
  targetRootDir: string,
  _venvPythonPath: string,
  platform: NodeJS.Platform = process.platform,
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string }> {
  const venvDir = path.join(targetRootDir, '.venv');
  let rootReal: string;
  try {
    rootReal = await realpath(targetRootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '目标根目录不存在' };
    return { status: 'read_error', detailZh: `无法解析目标根目录（${code ?? 'IO_ERROR'}）` };
  }

  try {
    const lst = await lstat(venvDir);
    if (lst.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: '.venv 为符号链接或目录联接，禁止自动删除' };
    }
    if (!lst.isDirectory()) {
      return { status: 'real_or_mixed', detailZh: '.venv 不是普通目录，禁止自动删除' };
    }
    const venvReal = await realpath(venvDir);
    if (!isPathInsideRoot(rootReal, venvReal)) {
      return { status: 'reparse_point', detailZh: '.venv 真实落点越出目标目录，禁止自动删除' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '.venv 不存在' };
    return { status: 'read_error', detailZh: `读取 .venv 目录失败（${code ?? 'IO_ERROR'}）` };
  }

  const pyRel = platform === 'win32' ? 'scripts/python.exe' : 'bin/python';
  const torchVerRel =
    platform === 'win32'
      ? 'lib/site-packages/torch/version.py'
      : 'lib/python3.12/site-packages/torch/version.py';

  const allowedRelDirs = new Set<string>(
    platform === 'win32'
      ? ['scripts', 'lib', 'lib/site-packages', 'lib/site-packages/torch']
      : ['bin', 'lib', 'lib/python3.12', 'lib/python3.12/site-packages', 'lib/python3.12/site-packages/torch'],
  );

  const expectedByRelFile = new Map<string, readonly Buffer[]>([
    [pyRel, SIMULATOR_VENV_STUB_BUFFERS],
    [torchVerRel, SIMULATOR_TORCH_VERSION_STUB_BUFFERS],
  ]);

  let verifiedStubFileCount = 0;
  const walk = async (
    dir: string,
    relPrefix: string,
    depth: number,
  ): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string } | null> => {
    if (depth > 8) {
      return { status: 'real_or_mixed', detailZh: '.venv 目录层级异常（非纯沙盒桩），已保留目录' };
    }
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return { status: 'read_error', detailZh: `读取 .venv/${relPrefix || ''} 失败，已保留目录` };
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const entryKey = normalizeAutoHealEntryKey(rel, platform);
      let st;
      try {
        st = await lstat(full);
      } catch {
        return { status: 'read_error', detailZh: `读取 .venv/${rel} 状态失败，已保留目录` };
      }
      if (st.isSymbolicLink()) {
        return { status: 'reparse_point', detailZh: `.venv/${rel} 为符号链接/联接，禁止自动删除` };
      }
      if (st.isDirectory()) {
        if (!allowedRelDirs.has(entryKey)) {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv 包含非沙盒目录「${rel}」（可能为真实虚拟环境或用户文件），已保留目录`,
          };
        }
        const sub = await walk(full, rel, depth + 1);
        if (sub) return sub;
      } else if (st.isFile()) {
        const expectedBufs = expectedByRelFile.get(entryKey);
        if (!expectedBufs) {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv 包含非沙盒文件「${rel}」，禁止自动删除`,
          };
        }
        // W3R-06: Verify EXACT raw simulator stub bytes for EVERY single file inside `.venv`!
        const fileStatus = await verifyExactSimulatorStubFile(full, expectedBufs, readRawFile);
        if (fileStatus === 'read_error') {
          return {
            status: 'read_error',
            detailZh: `读取 .venv/${rel} 失败（权限不足或被占用），已保留目录`,
          };
        }
        if (fileStatus === 'reparse_point') {
          return { status: 'reparse_point', detailZh: `.venv/${rel} 为符号链接，已保留目录` };
        }
        if (fileStatus !== 'exact_stub') {
          return {
            status: 'real_or_mixed',
            detailZh: `.venv/${rel} 原始字节与沙盒占位桩不完全匹配（含真实或本地修改内容），已保留目录`,
          };
        }
        verifiedStubFileCount += 1;
      } else {
        return { status: 'real_or_mixed', detailZh: `.venv/${rel} 不是普通文件，已保留目录` };
      }
    }
    return null;
  };

  const walkProblem = await walk(venvDir, '', 0);
  if (walkProblem) {
    return walkProblem;
  }

  if (verifiedStubFileCount === 0) {
    return { status: 'real_or_mixed', detailZh: '.venv 未包含可正向核验的沙盒占位文件，已保留目录' };
  }
  return { status: 'pure_sim_stub', detailZh: '已逐文件原始字节精确核验 .venv 仅含沙盒演练占位文件' };
}

export async function inspectSimulatorComfyDirOwnership(
  targetRootDir: string,
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
  readRawFile: AutoHealReadFileFn = defaultAutoHealReadFile,
): Promise<{ readonly status: SimulatorArtifactDirStatus; readonly detailZh: string }> {
  let rootReal: string;
  try {
    rootReal = await realpath(targetRootDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: '目标根目录不存在' };
    return { status: 'read_error', detailZh: `无法解析目标根目录（${code ?? 'IO_ERROR'}）` };
  }

  try {
    const lst = await lstat(comfyCodeDir);
    if (lst.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: 'ComfyUI 目录为符号链接或目录联接，禁止自动删除' };
    }
    if (!lst.isDirectory()) {
      return { status: 'real_or_mixed', detailZh: 'ComfyUI 目标不是普通目录，禁止自动删除' };
    }
    const codeReal = await realpath(comfyCodeDir);
    if (!isPathInsideRoot(rootReal, codeReal)) {
      return { status: 'reparse_point', detailZh: 'ComfyUI 目录真实落点越出目标目录，禁止自动删除' };
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return { status: 'missing', detailZh: 'ComfyUI 目录不存在' };
    return { status: 'read_error', detailZh: `读取 ComfyUI 目录失败（${code ?? 'IO_ERROR'}）` };
  }

  let entries;
  try {
    entries = await readdir(comfyCodeDir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return { status: 'read_error', detailZh: `读取 ComfyUI 目录项失败（${code ?? 'IO_ERROR'}）` };
  }

  const expectedComfyFiles = new Map<string, readonly Buffer[]>([
    ['main.py', SIMULATOR_COMFY_MAIN_BUFFERS],
    ['requirements.txt', SIMULATOR_COMFY_REQUIREMENTS_BUFFERS],
  ]);

  let sawExactMainStub = false;
  for (const ent of entries) {
    const full = path.join(comfyCodeDir, ent.name);
    let st;
    try {
      st = await lstat(full);
    } catch {
      return { status: 'read_error', detailZh: `读取 ComfyUI/${ent.name} 失败，已保留目录` };
    }
    if (st.isSymbolicLink()) {
      return { status: 'reparse_point', detailZh: `ComfyUI/${ent.name} 为符号链接，已保留目录` };
    }
    if (!st.isFile()) {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI 目录含子目录「${ent.name}」（可能为真实源码/插件/模型），已保留目录`,
      };
    }
    const entryKey = normalizeAutoHealEntryKey(ent.name, platform);
    const expectedBufs = expectedComfyFiles.get(entryKey);
    if (!expectedBufs) {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI 目录含额外本地文件「${ent.name}」，禁止自动删除`,
      };
    }
    // W3R-06: Verify EXACT raw simulator stub bytes for BOTH `main.py` AND `requirements.txt`!
    const fileStatus = await verifyExactSimulatorStubFile(full, expectedBufs, readRawFile);
    if (fileStatus === 'read_error') {
      return { status: 'read_error', detailZh: `读取 ComfyUI/${ent.name} 失败，已保留目录` };
    }
    if (fileStatus === 'reparse_point') {
      return { status: 'reparse_point', detailZh: `ComfyUI/${ent.name} 为符号链接，已保留目录` };
    }
    if (fileStatus !== 'exact_stub') {
      return {
        status: 'real_or_mixed',
        detailZh: `ComfyUI/${ent.name} 原始字节与沙盒占位桩不完全一致（含真实代码或本地修改），已保留目录`,
      };
    }
    if (entryKey === 'main.py') {
      sawExactMainStub = true;
    }
  }

  if (!sawExactMainStub) {
    return { status: 'real_or_mixed', detailZh: 'ComfyUI 目录未包含沙盒占位 main.py，已保留目录' };
  }
  return { status: 'pure_sim_stub', detailZh: '已逐文件原始字节精确核验 ComfyUI 仅含沙盒演练占位文件' };
}

export async function isSimulatorTorchStub(
  targetRootDir: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const siteTorchDir =
    platform === 'win32'
      ? path.join(targetRootDir, '.venv', 'Lib', 'site-packages', 'torch')
      : path.join(targetRootDir, '.venv', 'lib', 'python3.12', 'site-packages', 'torch');
  const verPath = path.join(siteTorchDir, 'version.py');
  const initPath = path.join(siteTorchDir, '__init__.py');
  if (existsSync(initPath)) return false;
  return (await verifyExactSimulatorStubFile(verPath, SIMULATOR_TORCH_VERSION_STUB_BUFFERS)) === 'exact_stub';
}

export async function isSimulatorModelWeightStub(filePath: string, extension = path.extname(filePath)): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile() || st.size > 16 * 1024) {
      return false;
    }
    const lower = extension.toLowerCase();
    if (lower.endsWith('.safetensors')) {
      if (st.size < 8) return true;
      const readLen = Math.min(st.size, 4096);
      const fh = await open(filePath, 'r');
      const buf = Buffer.alloc(readLen);
      try {
        const { bytesRead } = await fh.read(buf, 0, readLen, 0);
        if (bytesRead < 8) return true;
        const headerLen = Number(buf.readBigUInt64LE(0));
        if (!Number.isFinite(headerLen) || headerLen <= 0 || headerLen > 16 * 1024) {
          return false;
        }
        const jsonEnd = Math.min(bytesRead, 8 + headerLen);
        const headerJson = buf.subarray(8, jsonEnd).toString('utf8');
        return headerJson.includes('"sim_model"');
      } finally {
        await fh.close();
      }
    }
    if (lower.endsWith('.gguf')) {
      return st.size < 4096;
    }
    return false;
  } catch {
    return false;
  }
}
