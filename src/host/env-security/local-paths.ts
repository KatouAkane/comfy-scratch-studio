import { existsSync, lstatSync, openSync, readFileSync, readSync, closeSync, realpathSync, statSync } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  MAX_ENV_PATH_LENGTH,
  MAX_PE_INSPECT_BYTES,
  MAX_PYVENV_CFG_BYTES,
  SIMULATOR_VENV_STUB_CONTENT,
  PYTHON_DLL_IMPORT_RE,
  WINDOWS_DRIVE_ABS_RE,
  CONTROL_CHAR_RE,
  PARENT_SEGMENT_RE,
  WINDOWS_ILLEGAL_CHARS_RE,
  EnvSecurityError,
} from './contracts.js';

export function isUncOrDevicePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith('\\\\') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('\\??\\') ||
    trimmed.startsWith('/??/') ||
    /^\\\\[?.]\\/.test(trimmed) ||
    /^\/\/[?.]\//.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function isWindowsStorePythonAlias(filePath: string): boolean {
  return filePath.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\');
}

function assertLexicalLocalAbsolutePath(
  rawPath: string,
  labelZh: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (typeof rawPath !== 'string') {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」必须为字符串路径。`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」不能为空。`);
  }
  if (trimmed.length > MAX_ENV_PATH_LENGTH) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」路径长度超过安全上限（${MAX_ENV_PATH_LENGTH} 字符）。`,
    );
  }
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw new EnvSecurityError('E_ENV_INVALID_PATH', 400, `「${labelZh}」包含非法控制字符。`);
  }
  if (isUncOrDevicePath(trimmed)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」拒绝 UNC 网络共享、设备路径或 URI 路径：${trimmed}`,
    );
  }
  if (PARENT_SEGMENT_RE.test(trimmed)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」不允许包含 .. 父目录跳转段：${trimmed}`,
    );
  }
  if (platform === 'win32') {
    if (!WINDOWS_DRIVE_ABS_RE.test(trimmed)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」必须为本机盘符绝对路径（如 E:\\...）：${trimmed}`,
      );
    }
    const afterDrive = trimmed.slice(2);
    if (afterDrive.includes(':') || WINDOWS_ILLEGAL_CHARS_RE.test(afterDrive)) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」包含非法路径字符或 NTFS 备用数据流标识：${trimmed}`,
      );
    }
  } else {
    if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${labelZh}」必须为本机绝对路径：${trimmed}`,
      );
    }
  }

  const resolved = path.resolve(trimmed);
  if (isUncOrDevicePath(resolved)) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${labelZh}」规范化后落入受限网络/设备命名空间：${resolved}`,
    );
  }
  return resolved;
}

function buildPathPrefixes(resolvedPath: string): string[] {
  const parsed = path.parse(resolvedPath);
  const root = parsed.root;
  const rel = resolvedPath.slice(root.length);
  if (!rel) return [root];
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  const prefixes: string[] = [];
  let cursor = root;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    prefixes.push(cursor);
  }
  return prefixes;
}

function hasShort83Segment(resolvedPath: string): boolean {
  return resolvedPath
    .split(/[\\/]+/)
    .some((seg) => /~\d+(?:\.|$)/.test(seg));
}

export function assertRealMatchesLocalVolume(
  resolvedPath: string,
  realPath: string,
  labelZh: string,
  platform: NodeJS.Platform = process.platform,
): void {
  if (isUncOrDevicePath(realPath)) {
    throw new EnvSecurityError(
      'E_ENV_PATH_REPARSE_REJECTED',
      400,
      `「${labelZh}」真实落点指向 UNC/设备路径，已拒绝：${realPath}`,
    );
  }
  if (platform === 'win32') {
    if (!WINDOWS_DRIVE_ABS_RE.test(realPath)) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」真实落点不在本机卷上，已拒绝：${realPath}`,
      );
    }
    if (resolvedPath[0]!.toLowerCase() !== realPath[0]!.toLowerCase()) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」检测到跨卷重解析点/挂载点跳转，已拒绝。`,
      );
    }
    if (!hasShort83Segment(resolvedPath) && resolvedPath.toLowerCase() !== realPath.toLowerCase()) {
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${labelZh}」检测到符号链接、目录联接（Junction）或重解析点重定向，已拒绝。`,
      );
    }
  } else if (resolvedPath !== realPath) {
    throw new EnvSecurityError(
      'E_ENV_PATH_REPARSE_REJECTED',
      400,
      `「${labelZh}」包含符号链接重定向，已拒绝。`,
    );
  }
}

export interface ValidateLocalPathOptions {
  readonly labelZh: string;
  readonly requireExists?: boolean;
  readonly expectKind?: 'dir' | 'file';
  readonly allowLeafSymlinkOnPosix?: boolean;
  readonly platform?: NodeJS.Platform;
}

export async function validateLocalFilesystemPath(
  rawPath: string,
  options: ValidateLocalPathOptions,
): Promise<{ readonly resolvedPath: string; readonly realPath: string; readonly exists: boolean }> {
  const platform = options.platform ?? process.platform;
  const resolvedPath = assertLexicalLocalAbsolutePath(rawPath, options.labelZh, platform);
  const prefixes = buildPathPrefixes(resolvedPath);
  const allowLeafSymlink = platform !== 'win32' && options.allowLeafSymlinkOnPosix === true;

  let deepestExisting: string | null = null;
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i]!;
    const isLeaf = i === prefixes.length - 1;
    try {
      const lst = await lstat(prefix);
      if (lst.isSymbolicLink() && !(isLeaf && allowLeafSymlink)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」路径组件存在符号链接或目录联接（Junction），已拒绝：${prefix}`,
        );
      }
      deepestExisting = prefix;
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.requireExists !== false) {
          throw new EnvSecurityError(
            'E_ENV_INVALID_PATH',
            400,
            `「${options.labelZh}」不存在或无法访问：${resolvedPath}`,
          );
        }
        break;
      }
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」路径无法核验（${code ?? 'IO_ERROR'}）：${resolvedPath}`,
      );
    }
  }

  const targetExists = deepestExisting !== null && deepestExisting === resolvedPath;
  if (options.requireExists !== false && !targetExists) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${options.labelZh}」不存在：${resolvedPath}`,
    );
  }

  let canonicalPath = resolvedPath;
  if (deepestExisting) {
    try {
      const realExisting = await realpath(deepestExisting);
      if (!(allowLeafSymlink && deepestExisting === resolvedPath)) {
        assertRealMatchesLocalVolume(deepestExisting, realExisting, options.labelZh, platform);
      } else if (isUncOrDevicePath(realExisting)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」符号链接目标指向非法路径，已拒绝。`,
        );
      }
      if (deepestExisting === resolvedPath) {
        canonicalPath = realExisting;
      } else {
        const tailRel = path.relative(deepestExisting, resolvedPath);
        canonicalPath = path.join(realExisting, tailRel);
      }
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${options.labelZh}」解析真实路径失败：${resolvedPath}`,
      );
    }
  }

  if (targetExists && options.expectKind) {
    const st = await stat(canonicalPath);
    if (options.expectKind === 'dir' && !st.isDirectory()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效目录：${canonicalPath}`,
      );
    }
    if (options.expectKind === 'file' && !st.isFile()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效文件：${canonicalPath}`,
      );
    }
  }

  return { resolvedPath, realPath: canonicalPath, exists: targetExists };
}

export function validateLocalFilesystemPathSync(
  rawPath: string,
  options: ValidateLocalPathOptions,
): { readonly resolvedPath: string; readonly realPath: string; readonly exists: boolean } {
  const platform = options.platform ?? process.platform;
  const resolvedPath = assertLexicalLocalAbsolutePath(rawPath, options.labelZh, platform);
  const prefixes = buildPathPrefixes(resolvedPath);
  const allowLeafSymlink = platform !== 'win32' && options.allowLeafSymlinkOnPosix === true;

  let deepestExisting: string | null = null;
  for (let i = 0; i < prefixes.length; i += 1) {
    const prefix = prefixes[i]!;
    const isLeaf = i === prefixes.length - 1;
    try {
      const lst = lstatSync(prefix);
      if (lst.isSymbolicLink() && !(isLeaf && allowLeafSymlink)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」路径组件存在符号链接或目录联接（Junction），已拒绝：${prefix}`,
        );
      }
      deepestExisting = prefix;
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.requireExists !== false) {
          throw new EnvSecurityError(
            'E_ENV_INVALID_PATH',
            400,
            `「${options.labelZh}」不存在或无法访问：${resolvedPath}`,
          );
        }
        break;
      }
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」路径无法核验（${code ?? 'IO_ERROR'}）：${resolvedPath}`,
      );
    }
  }

  const targetExists = deepestExisting !== null && deepestExisting === resolvedPath;
  if (options.requireExists !== false && !targetExists) {
    throw new EnvSecurityError(
      'E_ENV_INVALID_PATH',
      400,
      `「${options.labelZh}」不存在：${resolvedPath}`,
    );
  }

  let canonicalPath = resolvedPath;
  if (deepestExisting) {
    try {
      const realExisting = realpathSync(deepestExisting);
      if (!(allowLeafSymlink && deepestExisting === resolvedPath)) {
        assertRealMatchesLocalVolume(deepestExisting, realExisting, options.labelZh, platform);
      } else if (isUncOrDevicePath(realExisting)) {
        throw new EnvSecurityError(
          'E_ENV_PATH_REPARSE_REJECTED',
          400,
          `「${options.labelZh}」符号链接目标指向非法路径，已拒绝。`,
        );
      }
      if (deepestExisting === resolvedPath) {
        canonicalPath = realExisting;
      } else {
        const tailRel = path.relative(deepestExisting, resolvedPath);
        canonicalPath = path.join(realExisting, tailRel);
      }
    } catch (err) {
      if (err instanceof EnvSecurityError) throw err;
      throw new EnvSecurityError(
        'E_ENV_PATH_REPARSE_REJECTED',
        400,
        `「${options.labelZh}」解析真实路径失败：${resolvedPath}`,
      );
    }
  }

  if (targetExists && options.expectKind) {
    const st = statSync(canonicalPath);
    if (options.expectKind === 'dir' && !st.isDirectory()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效目录：${canonicalPath}`,
      );
    }
    if (options.expectKind === 'file' && !st.isFile()) {
      throw new EnvSecurityError(
        'E_ENV_INVALID_PATH',
        400,
        `「${options.labelZh}」不是有效文件：${canonicalPath}`,
      );
    }
  }

  return { resolvedPath, realPath: canonicalPath, exists: targetExists };
}

/**
 * Safely resolves an existing local non-symlink/non-junction directory, or returns `null`.
 * Used by auto-discovery (Desktop YAML, extra_model_paths.yaml, argv) so symlinks/junctions
 * and UNC/device paths can never redirect model discovery or shared-root selection.
 */
export function resolveSafeLocalRealDirSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '目录',
      requireExists: true,
      expectKind: 'dir',
      platform,
    });
    return res.realPath;
  } catch {
    return null;
  }
}

export function resolveSafeLocalRealFileSync(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    const res = validateLocalFilesystemPathSync(rawPath, {
      labelZh: '文件',
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    return res.realPath;
  } catch {
    return null;
  }
}

/* -------------------------------------------------------------------------- */
/* W3-01: PE / ELF Binary & CPython Runtime Identity Verification             */
/* -------------------------------------------------------------------------- */

export interface PeBinaryInspection {
  readonly isValidPe: boolean;
  readonly isExecutable: boolean;
  readonly isDll: boolean;
  readonly importedDlls: readonly string[];
  readonly importedPythonDlls: readonly string[];
  readonly hasCpythonVenvLauncherMarkers: boolean;
}

export function inspectPeBinaryBuffer(buf: Buffer): PeBinaryInspection {
  const empty: PeBinaryInspection = {
    isValidPe: false,
    isExecutable: false,
    isDll: false,
    importedDlls: [],
    importedPythonDlls: [],
    hasCpythonVenvLauncherMarkers: false,
  };
  if (buf.length < 0x40 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    return empty;
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff < 0x40 || peOff + 24 > buf.length) {
    return empty;
  }
  if (
    buf[peOff] !== 0x50 ||
    buf[peOff + 1] !== 0x45 ||
    buf[peOff + 2] !== 0x00 ||
    buf[peOff + 3] !== 0x00
  ) {
    return empty;
  }

  const machine = buf.readUInt16LE(peOff + 4);
  if (machine !== 0x8664 && machine !== 0x014c && machine !== 0xaa64) {
    return empty;
  }
  const numberOfSections = buf.readUInt16LE(peOff + 6);
  const sizeOfOptionalHeader = buf.readUInt16LE(peOff + 20);
  const characteristics = buf.readUInt16LE(peOff + 22);
  const isExecutable = (characteristics & 0x0002) !== 0;
  const isDll = (characteristics & 0x2000) !== 0;

  const optOff = peOff + 24;
  if (sizeOfOptionalHeader < 24 || optOff + sizeOfOptionalHeader > buf.length) {
    return empty;
  }
  const optMagic = buf.readUInt16LE(optOff);
  if (optMagic !== 0x20b && optMagic !== 0x10b) {
    return empty;
  }

  const dataDirOffset = optMagic === 0x20b ? 112 : 96;
  const numRvaAndSizesOffset = optMagic === 0x20b ? 108 : 92;
  const numRvaAndSizes =
    optOff + numRvaAndSizesOffset + 4 <= buf.length
      ? buf.readUInt32LE(optOff + numRvaAndSizesOffset)
      : 0;
  const importDirRva =
    numRvaAndSizes > 1 && optOff + dataDirOffset + 16 <= buf.length
      ? buf.readUInt32LE(optOff + dataDirOffset + 8)
      : 0;

  const secTableOff = optOff + sizeOfOptionalHeader;
  const sections: Array<{ readonly va: number; readonly vsz: number; readonly raw: number; readonly rsz: number }> = [];
  for (let i = 0; i < numberOfSections && i < 96; i += 1) {
    const o = secTableOff + i * 40;
    if (o + 40 > buf.length) break;
    sections.push({
      vsz: buf.readUInt32LE(o + 8),
      va: buf.readUInt32LE(o + 12),
      rsz: buf.readUInt32LE(o + 16),
      raw: buf.readUInt32LE(o + 20),
    });
  }

  const rvaToOffset = (rva: number): number => {
    for (const sec of sections) {
      const span = Math.max(sec.vsz, sec.rsz);
      if (rva >= sec.va && rva < sec.va + span) {
        const off = sec.raw + (rva - sec.va);
        return off >= 0 && off < buf.length ? off : -1;
      }
    }
    return -1;
  };

  const importedDlls: string[] = [];
  if (importDirRva > 0) {
    let descOff = rvaToOffset(importDirRva);
    let guard = 0;
    while (descOff >= 0 && descOff + 20 <= buf.length && guard < 128) {
      guard += 1;
      const originalFirstThunk = buf.readUInt32LE(descOff);
      const nameRva = buf.readUInt32LE(descOff + 12);
      const firstThunk = buf.readUInt32LE(descOff + 16);
      if (originalFirstThunk === 0 && nameRva === 0 && firstThunk === 0) break;
      if (nameRva > 0) {
        const nameOff = rvaToOffset(nameRva);
        if (nameOff >= 0) {
          const nul = buf.indexOf(0, nameOff);
          const end = nul >= 0 ? Math.min(nul, nameOff + 128) : Math.min(buf.length, nameOff + 128);
          const dllName = buf.subarray(nameOff, end).toString('ascii').trim();
          if (dllName) importedDlls.push(dllName);
        }
      }
      descOff += 20;
    }
  }

  const importedPythonDlls = importedDlls.filter((dll) => PYTHON_DLL_IMPORT_RE.test(dll));
  const hasUtf16Marker = (needle: string): boolean => buf.includes(Buffer.from(needle, 'utf16le'));
  const hasAsciiMarker = (needle: string): boolean => buf.includes(Buffer.from(needle, 'ascii'));
  const hasCpythonVenvLauncherMarkers =
    (hasUtf16Marker('pyvenv.cfg') &&
      (hasUtf16Marker('Python Software Foundation') || hasUtf16Marker('venvlauncher'))) ||
    (hasAsciiMarker('pyvenv.cfg') && hasAsciiMarker('uv-trampoline'));

  return {
    isValidPe: true,
    isExecutable,
    isDll,
    importedDlls,
    importedPythonDlls,
    hasCpythonVenvLauncherMarkers,
  };
}

function readBoundedFilePrefixSync(filePath: string, maxBytes = MAX_PE_INSPECT_BYTES): Buffer {
  const st = statSync(filePath);
  const readLen = Math.min(st.size, maxBytes);
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const bytesRead = readSync(fd, buf, 0, readLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
}

export async function readBoundedFilePrefix(filePath: string, maxBytes = MAX_PE_INSPECT_BYTES): Promise<Buffer> {
  const st = await stat(filePath);
  const readLen = Math.min(st.size, maxBytes);
  const fh = await open(filePath, 'r');
  try {
    const buf = Buffer.alloc(readLen);
    const { bytesRead } = await fh.read(buf, 0, readLen, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

export function isSimulatorStubBuffer(buf: Buffer, fileSize: number): boolean {
  const head = buf.subarray(0, Math.min(buf.length, 128)).toString('utf8');
  return (
    (head.startsWith(SIMULATOR_VENV_STUB_CONTENT) && fileSize <= 64) ||
    head.includes('COMFY_SCRATCH_SIMULATOR_STUB')
  );
}

function hasWindowsPythonStdlibAtSync(pythonDir: string, pythonDlls: readonly string[]): boolean {
  if (resolveSafeLocalRealFileSync(path.join(pythonDir, 'Lib', 'os.py'))) {
    return true;
  }
  for (const dll of pythonDlls) {
    const stem = dll.replace(/\.dll$/i, '');
    if (
      resolveSafeLocalRealFileSync(path.join(pythonDir, `${stem}.zip`)) ||
      resolveSafeLocalRealFileSync(path.join(pythonDir, `${stem}._pth`))
    ) {
      return true;
    }
  }
  return false;
}

export function verifyWindowsBasePythonHomeSync(pythonExePath: string): {
  readonly ok: boolean;
  readonly reasonZh?: string;
  readonly realPath?: string;
  readonly pythonDllPath?: string;
  readonly pythonDllName?: string;
} {
  let validFile: { readonly realPath: string };
  try {
    validFile = validateLocalFilesystemPathSync(pythonExePath, {
      labelZh: '基础 Python 解释器',
      requireExists: true,
      expectKind: 'file',
      platform: 'win32',
    });
  } catch (err) {
    return { ok: false, reasonZh: err instanceof Error ? err.message : '基础 Python 路径非法' };
  }

  const st = statSync(validFile.realPath);
  if (st.size < 256 || st.size > 64 * 1024 * 1024) {
    return { ok: false, reasonZh: 'Python 可执行文件体积异常。' };
  }
  const buf = readBoundedFilePrefixSync(validFile.realPath);
  if (isSimulatorStubBuffer(buf, st.size)) {
    return { ok: false, reasonZh: '检测到沙盒演练占位脚本，并非真实 Python 解释器。' };
  }
  const pe = inspectPeBinaryBuffer(buf);
  if (!pe.isValidPe || !pe.isExecutable || pe.isDll) {
    return { ok: false, reasonZh: '目标文件不是合法的 Windows PE 可执行程序。' };
  }
  if (pe.importedPythonDlls.length === 0) {
    return {
      ok: false,
      reasonZh: 'PE 导入表未绑定 python3*.dll，疑似非 CPython 可执行程序。',
    };
  }

  const pyDir = path.dirname(validFile.realPath);
  let matchedDllPath: string | undefined;
  let matchedDllName: string | undefined;
  for (const dllName of pe.importedPythonDlls) {
    const dllPath = resolveSafeLocalRealFileSync(path.join(pyDir, dllName));
    if (!dllPath) continue;
    try {
      const dllBuf = readBoundedFilePrefixSync(dllPath, 64 * 1024);
      const dllPe = inspectPeBinaryBuffer(dllBuf);
      if (dllPe.isValidPe && dllPe.isDll) {
        matchedDllPath = dllPath;
        matchedDllName = dllName;
        break;
      }
    } catch {
      // keep checking
    }
  }
  if (!matchedDllPath || !matchedDllName) {
    return {
      ok: false,
      reasonZh: `同目录缺少与解释器匹配的受信任 Python 运行库（${pe.importedPythonDlls.join(', ')}）。`,
    };
  }
  if (!hasWindowsPythonStdlibAtSync(pyDir, pe.importedPythonDlls)) {
    return {
      ok: false,
      reasonZh: '同目录缺少 Python 标准库结构（Lib/os.py、python3*.zip 或 ._pth）。',
    };
  }
  return {
    ok: true,
    realPath: validFile.realPath,
    pythonDllPath: matchedDllPath,
    pythonDllName: matchedDllName,
  };
}

export function parsePyvenvHomeSync(pyvenvCfgPath: string): string | null {
  const realCfg = resolveSafeLocalRealFileSync(pyvenvCfgPath);
  if (!realCfg) return null;
  const st = statSync(realCfg);
  if (!st.isFile() || st.size <= 0 || st.size > MAX_PYVENV_CFG_BYTES) return null;
  const content = readFileSync(realCfg, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const match = /^\s*home\s*=\s*(.+?)\s*$/i.exec(rawLine);
    if (match?.[1]) {
      return match[1].trim();
    }
  }
  return null;
}

export function verifyPosixPythonBinarySync(realPyPath: string): {
  readonly ok: boolean;
  readonly reasonZh?: string;
} {
  const st = statSync(realPyPath);
  if (st.size < 64) return { ok: false, reasonZh: 'Python 二进制体积过小。' };
  const buf = readBoundedFilePrefixSync(realPyPath, 4096);
  if (isSimulatorStubBuffer(buf, st.size)) {
    return { ok: false, reasonZh: '检测到沙盒占位脚本，并非真实 Python 解释器。' };
  }
  const isElf = buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
  const magicBE = buf.length >= 4 ? buf.readUInt32BE(0) : 0;
  const isMachO =
    magicBE === 0xfeedface ||
    magicBE === 0xcefaedfe ||
    magicBE === 0xfeedfacf ||
    magicBE === 0xcffaedfe ||
    magicBE === 0xcafebabe;
  if (!isElf && !isMachO) {
    return { ok: false, reasonZh: '目标解释器不是合法的 ELF/Mach-O 原生可执行文件。' };
  }
  const pyDir = path.dirname(realPyPath);
  const envRoot = path.dirname(pyDir);
  if (resolveSafeLocalRealFileSync(path.join(envRoot, 'pyvenv.cfg'))) {
    return { ok: true };
  }
  const libDir = path.join(envRoot, 'lib');
  if (existsSync(libDir)) {
    return { ok: true };
  }
  return { ok: false, reasonZh: '未检测到对应的 Python 虚拟环境或标准库布局。' };
}
