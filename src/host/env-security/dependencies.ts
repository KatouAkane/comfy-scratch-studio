import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { isPathInsideRoot } from '../network-security.js';
import {
  MAX_EXECUTABLE_MANIFEST_ENTRIES,
  EnvSecurityError,
} from './contracts.js';
import {
  validateLocalFilesystemPath,
} from './local-paths.js';
import {
  sha256Equal,
  isValidSha256Hex,
} from './trust-store.js';
import {
  computeExecutableManifestSha256,
} from './manifest.js';

export interface ReleaseDependencyManifest {
  readonly dependencyFileDigests: Readonly<Record<string, string>>;
  readonly dependencyManifestSha256: string;
}

const PIP_COMMENT_RE = /(?:^|\s+)#.*$/;
const PIP_ENV_VAR_RE = /\$\{[A-Z0-9_]+\}/;

const PIP_SHORT_VALUE_OPTIONS = new Set(['r', 'c', 'i', 'e', 'f', 'C']);
const PIP_LONG_VALUE_OPTIONS = [
  '--requirement',
  '--constraint',
  '--index-url',
  '--pypi-url',
  '--extra-index-url',
  '--editable',
  '--find-links',
  '--no-binary',
  '--only-binary',
  '--all-releases',
  '--only-final',
  '--trusted-host',
  '--use-feature',
  '--hash',
  '--config-settings',
] as const;
const PIP_LONG_FLAG_OPTIONS = [
  '--no-index',
  '--prefer-binary',
  '--require-hashes',
  '--no-require-hashes',
  '--pre',
] as const;
const PIP_ALL_LONG_OPTIONS: readonly string[] = [
  ...PIP_LONG_VALUE_OPTIONS,
  ...PIP_LONG_FLAG_OPTIONS,
];
const PIP_LONG_FLAG_SET = new Set<string>(PIP_LONG_FLAG_OPTIONS);

function shlexSplitPipOptions(input: string, labelZh: string): readonly string[] {
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    hasToken = true;
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '\\') {
      if (i + 1 >= input.length) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含未闭合转义符的 pip 选项行，已拒绝执行。`,
        );
      }
      current += input[i + 1]!;
      i += 1;
    } else {
      current += ch;
    }
  }

  if (quote !== null) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}包含未闭合引号的 pip 选项行，已拒绝执行。`,
    );
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function matchPipLongOption(optName: string, labelZh: string): string {
  if (PIP_ALL_LONG_OPTIONS.includes(optName)) return optName;
  const matches = PIP_ALL_LONG_OPTIONS.filter((candidate) => candidate.startsWith(optName));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      `${labelZh}包含存在歧义的 pip 长选项「${optName}」（可能匹配 ${matches.join(', ')}），已拒绝执行。`,
    );
  }
  throw new EnvSecurityError(
    'E_ENV_UNTRUSTED_ENTRYPOINT',
    400,
    `${labelZh}包含不受支持的 pip 选项「${optName}」，已拒绝执行。`,
  );
}

/**
 * Parses transitive local `-r`/`--requirement` and `-c`/`--constraint` file references using the same
 * preprocessing (`join_lines` + `ignore_comments`), `break_args_options`, POSIX `shlex`, and `optparse`
 * option table (`SUPPORTED_OPTIONS` + `SUPPORTED_OPTIONS_REQ`) as pip's `req_file.py` (W3R6-03).
 *
 * Explicitly rejects environment variable expansion (`${VAR}`), unclosed quotes, unknown/ambiguous
 * options, remote URLs, absolute paths, and boundary-escaping relative paths before launching pip!
 */
function parsePipLocalReferencedFiles(
  bytes: Buffer,
  currentRelPosix: string,
  labelZh: string,
): readonly string[] {
  const refs: string[] = [];
  const currentDir = path.posix.dirname(currentRelPosix);
  // pip decodes the file before Python splitlines(). Never silently replace undecodable bytes.
  let encoding = 'utf-8';
  const bom = bytes.subarray(0, 4).toString('hex');
  if (bom.startsWith('fffe0000') || bom.startsWith('0000feff')) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '不支持 UTF-32 依赖清单。');
  }
  if (bom.startsWith('fffe') || bom.startsWith('feff')) {
    encoding = bom.startsWith('fffe') ? 'utf-16le' : 'utf-16be';
  } else if (!bom.startsWith('efbbbf')) {
    const header = bytes.toString('latin1').split('\n', 2).find(line => /^#.*coding[:=]\s*[-\w.]+/.test(line));
    const declared = header?.match(/coding[:=]\s*([-\w.]+)/)?.[1]?.toLowerCase().replace(/_/g, '-');
    if (declared) encoding = declared;
  }
  let content: string;
  try {
    if (['latin-1', 'latin1', 'iso-8859-1'].includes(encoding)) {
      content = bytes.toString('latin1');
    } else {
      if (!['utf-8', 'utf8', 'utf-16le', 'utf-16be', 'ascii', 'us-ascii'].includes(encoding) ||
          ((encoding === 'ascii' || encoding === 'us-ascii') && bytes.some(byte => byte > 127))) {
        throw new Error('unsupported encoding');
      }
      content = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    }
  } catch {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '依赖清单编码无法安全解析：' + encoding);
  }
  const rawLines = content.split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/u);
  const joinedLines: string[] = [];
  let acc: string[] = [];

  for (const rawLine of rawLines) {
    const isCommentOnly = /^\s*#/.test(rawLine);
    if (!rawLine.endsWith('\\') || isCommentOnly) {
      const normalizedLine = isCommentOnly ? ` ${rawLine}` : rawLine;
      if (acc.length > 0) {
        acc.push(normalizedLine);
        joinedLines.push(acc.join(''));
        acc = [];
      } else {
        joinedLines.push(normalizedLine);
      }
    } else {
      acc.push(rawLine.replace(/^\\+|\\+$/g, ''));
    }
  }
  if (acc.length > 0) {
    joinedLines.push(acc.join(''));
  }

  for (const line of joinedLines) {
    const stripped = line.replace(PIP_COMMENT_RE, '').trim();
    if (!stripped) continue;

    if (PIP_ENV_VAR_RE.test(stripped)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `${labelZh}包含环境变量展开语法（\${...}），无法静态核验依赖清单边界，已拒绝执行。`,
      );
    }

    // Exact pip `break_args_options(line)` semantics: split on ASCII space until first `-` option token
    const spaceTokens = stripped.split(' ');
    const firstOptIdx = spaceTokens.findIndex((tok) => tok.startsWith('-'));
    if (firstOptIdx < 0) continue;
    const optionsStr = spaceTokens.slice(firstOptIdx).join(' ');
    const optionTokens = shlexSplitPipOptions(optionsStr, labelZh);

    const rawTargets: string[] = [];
    for (let idx = 0; idx < optionTokens.length; idx += 1) {
      const tok = optionTokens[idx]!;
      if (!tok.startsWith('-') || tok === '-' || tok === '--') {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含不支持的 pip 选项位置参数「${tok}」，已拒绝执行。`,
        );
      }
      if (tok.startsWith('--')) {
        const eqIdx = tok.indexOf('=');
        const optName = eqIdx >= 0 ? tok.slice(0, eqIdx) : tok;
        const inlineVal = eqIdx >= 0 ? tok.slice(eqIdx + 1) : undefined;
        const resolvedLong = matchPipLongOption(optName, labelZh);
        if (PIP_LONG_FLAG_SET.has(resolvedLong)) {
          if (inlineVal !== undefined) {
            throw new EnvSecurityError(
              'E_ENV_UNTRUSTED_ENTRYPOINT',
              400,
              `${labelZh}为布尔 pip 选项「${resolvedLong}」提供了非法参数，已拒绝执行。`,
            );
          }
          continue;
        }
        let val: string | undefined;
        if (inlineVal !== undefined) {
          val = inlineVal;
        } else {
          idx += 1;
          val = optionTokens[idx];
        }
        if (val === undefined) {
          throw new EnvSecurityError(
            'E_ENV_UNTRUSTED_ENTRYPOINT',
            400,
            `${labelZh}的 pip 选项「${resolvedLong}」缺少参数，已拒绝执行。`,
          );
        }
        if (resolvedLong === '--requirement' || resolvedLong === '--constraint') {
          rawTargets.push(val);
        }
        continue;
      }

      // Short option (`-r`, `-c`, `-rsub/base.txt`, `-csub/lock.txt`, etc.)
      const shortFlag = tok[1]!;
      if (!PIP_SHORT_VALUE_OPTIONS.has(shortFlag)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含不受支持的 pip 短选项「-${shortFlag}」，已拒绝执行。`,
        );
      }
      let val: string | undefined;
      if ((shortFlag === 'r' || shortFlag === 'c') && tok[2] === '=') {
        throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '依赖清单短选项不接受等号。');
      }
      if (tok.length > 2) {
        val = tok.slice(2);
      } else {
        idx += 1;
        val = optionTokens[idx];
      }
      if (val === undefined) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}的 pip 短选项「-${shortFlag}」缺少参数，已拒绝执行。`,
        );
      }
      if (shortFlag === 'r' || shortFlag === 'c') {
        rawTargets.push(val);
      }
    }

    for (const rawTarget of rawTargets) {
      if (
        !rawTarget ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawTarget) ||
        /^file:/i.test(rawTarget) ||
        rawTarget.startsWith('/') ||
        rawTarget.startsWith('\\') ||
        /^[a-zA-Z]:/.test(rawTarget) ||
        rawTarget.includes('\0')
      ) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}包含非本目录相对路径的依赖引用（${rawTarget}），已拒绝执行。`,
        );
      }
      const normRel = path.posix.normalize(
        currentDir === '.'
          ? rawTarget.replace(/\\/g, '/')
          : path.posix.join(currentDir, rawTarget.replace(/\\/g, '/')),
      );
      if (!normRel || normRel === '.' || normRel === '..' || normRel.startsWith('../') || normRel.startsWith('/')) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `${labelZh}的依赖引用越出发行目录边界（${rawTarget}），已拒绝执行。`,
        );
      }
      refs.push(normRel);
    }
  }
  return refs;
}

/**
 * Extracts and hashes `requirements.txt` (and any transitive local `-r`/`-c` includes) directly
 * from a verified ComfyUI release ZIP buffer in memory so pip dependency inputs are cryptographically
 * bound to the trusted release archive (W3R5-02).
 */
export function computeReleaseDependencyManifestFromZipBuffer(
  zipBytes: Buffer,
  options?: { readonly stripSingleTopFolder?: boolean },
): ReleaseDependencyManifest {
  const stripSingleTopFolder = options?.stripSingleTopFolder !== false;
  if (zipBytes.length < 22) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档体积异常，无法提取依赖清单。');
  }
  let eocdOffset = -1;
  const minSearch = Math.max(0, zipBytes.length - 65_557);
  for (let pos = zipBytes.length - 22; pos >= minSearch; pos -= 1) {
    if (zipBytes.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档缺少有效 ZIP EOCD，无法提取依赖清单。');
  }
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff ||
    totalEntries > MAX_EXECUTABLE_MANIFEST_ENTRIES ||
    centralDirOffset + centralDirSize > eocdOffset
  ) {
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录越界或超限，无法核验依赖清单。');
  }

  interface ZipFileMeta {
    readonly segments: readonly string[];
    readonly isDirectory: boolean;
    readonly method: number;
    readonly compressedSize: number;
    readonly uncompressedSize: number;
    readonly localHeaderOffset: number;
  }

  const parsedEntries: ZipFileMeta[] = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > centralDirOffset + centralDirSize || zipBytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档中央目录损坏，无法提取依赖清单。');
    }
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compressedSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > centralDirOffset + centralDirSize) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行归档文件名越界。');
    }
    const rawName = zipBytes.subarray(nameStart, nameEnd).toString('utf8');
    cursor = nameEnd + extraLen + commentLen;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含符号链接条目「${rawName}」，已拒绝。`);
    }
    if (rawName.includes('\0') || rawName.startsWith('/') || rawName.startsWith('\\') || /^[a-zA-Z]:/.test(rawName)) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含非法路径条目「${rawName}」。`);
    }
    const isDirectory = rawName.endsWith('/') || rawName.endsWith('\\');
    const segments = rawName.replace(/\\/g, '/').split('/').filter(Boolean);
    if (segments.some((s) => s === '.' || s === '..')) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含路径穿越条目「${rawName}」。`);
    }
    if (segments.length === 0) continue;
    parsedEntries.push({
      segments,
      isDirectory,
      method,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  let stripTopPrefix: string | null = null;
  if (stripSingleTopFolder && parsedEntries.length > 0) {
    const firstRoot = parsedEntries[0]!.segments[0]!;
    const allShareRoot = parsedEntries.every(
      (e) => e.segments[0] === firstRoot && (e.isDirectory || e.segments.length >= 2),
    );
    if (allShareRoot) {
      stripTopPrefix = firstRoot;
    }
  }

  const entryMap = new Map<string, ZipFileMeta>();
  for (const item of parsedEntries) {
    if (item.isDirectory) continue;
    const effectiveSegs = stripTopPrefix ? item.segments.slice(1) : item.segments;
    if (effectiveSegs.length === 0) continue;
    entryMap.set(effectiveSegs.join('/'), item);
  }

  const readEntryBytes = (relPosix: string): Buffer => {
    const item = entryMap.get(relPosix);
    if (!item) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `已核验发行归档中缺少依赖文件「${relPosix}」，拒绝执行依赖安装。`,
      );
    }
    if (item.localHeaderOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(item.localHeaderOffset) !== 0x04034b50) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档局部头损坏：${relPosix}`);
    }
    const localNameLen = zipBytes.readUInt16LE(item.localHeaderOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(item.localHeaderOffset + 28);
    const dataStart = item.localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + item.compressedSize;
    if (dataEnd > zipBytes.length) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档压缩数据越界：${relPosix}`);
    }
    const compressedSlice = zipBytes.subarray(dataStart, dataEnd);
    if (item.method === 0) return compressedSlice;
    if (item.method === 8) {
      return inflateRawSync(compressedSlice, {
        maxOutputLength: Math.max(item.uncompressedSize + 1024, 4 * 1024 * 1024),
      });
    }
    throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, `发行归档包含不支持的压缩方式（${item.method}）：${relPosix}`);
  };

  const digests: Record<string, string> = Object.create(null);
  const queue: string[] = ['requirements.txt'];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (visited.size > 64) {
      throw new EnvSecurityError('E_ENV_UNTRUSTED_ENTRYPOINT', 400, '发行依赖清单引用文件数超限，已拒绝。');
    }
    const rawBytes = readEntryBytes(rel);
    digests[rel] = createHash('sha256').update(rawBytes).digest('hex');
    const nestedRefs = parsePipLocalReferencedFiles(rawBytes, rel, `发行归档依赖文件「${rel}」`);
    for (const ref of nestedRefs) {
      if (!visited.has(ref)) queue.push(ref);
    }
  }

  const sortedDigests: Record<string, string> = {};
  for (const key of Object.keys(digests).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    sortedDigests[key] = digests[key]!;
  }
  return {
    dependencyFileDigests: sortedDigests,
    dependencyManifestSha256: computeExecutableManifestSha256(sortedDigests),
  };
}

/**
 * Verifies every pip dependency file (`requirements.txt` + transitive `-r`/`-c` includes) on disk
 * against the Host-persisted release dependency manifest, and materializes a private Host-controlled
 * copy under `stagingDir` so `pip install -r` consumes ONLY verified release bytes (W3R5-02).
 */
interface DependencyVerificationInput {
  readonly comfyCodeDir: string;
  readonly expectedDependencyFileDigests: Readonly<Record<string, string>>;
  readonly expectedDependencyManifestSha256: string;
  readonly platform?: NodeJS.Platform;
}

export async function readVerifiedDependencyFiles(params: DependencyVerificationInput): Promise<Map<string, Buffer>> {
  const platform = params.platform ?? process.platform;
  if (!isValidSha256Hex(params.expectedDependencyManifestSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据缺少合法的依赖清单总摘要，拒绝执行 pip 依赖安装。',
    );
  }
  const recomputedExpected = computeExecutableManifestSha256(params.expectedDependencyFileDigests);
  if (!sha256Equal(recomputedExpected, params.expectedDependencyManifestSha256)) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据的依赖清单摘要自检不一致，拒绝执行 pip 依赖安装。',
    );
  }
  if (!isValidSha256Hex(params.expectedDependencyFileDigests['requirements.txt'])) {
    throw new EnvSecurityError(
      'E_ENV_UNTRUSTED_ENTRYPOINT',
      400,
      '受管入口凭据的依赖清单缺少 requirements.txt 绑定摘要，拒绝执行 pip 依赖安装。',
    );
  }

  const validCode = await validateLocalFilesystemPath(params.comfyCodeDir, {
    labelZh: 'ComfyUI 代码目录',
    requireExists: true,
    expectKind: 'dir',
    platform,
  });

  const expectedMap = new Map<string, string>();
  for (const [k, v] of Object.entries(params.expectedDependencyFileDigests)) {
    if (!isValidSha256Hex(v)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `依赖清单包含非法摘要项「${k}」，拒绝执行 pip 依赖安装。`,
      );
    }
    expectedMap.set(k, v.trim().toLowerCase());
  }

  const queue: string[] = ['requirements.txt'];
  const visited = new Set<string>();
  const verifiedFiles = new Map<string, Buffer>();

  while (queue.length > 0) {
    const rel = queue.shift()!;
    if (visited.has(rel)) continue;
    visited.add(rel);
    const expectedSha = expectedMap.get(rel);
    if (!expectedSha) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到未绑定到受信发行内容的依赖清单引用「${rel}」，已拒绝执行 pip。`,
      );
    }
    const diskPath = path.join(validCode.realPath, ...rel.split('/'));
    const validFile = await validateLocalFilesystemPath(diskPath, {
      labelZh: `ComfyUI 依赖清单 ${rel}`,
      requireExists: true,
      expectKind: 'file',
      platform,
    });
    if (!isPathInsideRoot(validCode.realPath, validFile.realPath)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `依赖清单「${rel}」越出 ComfyUI 代码目录边界，已拒绝执行 pip。`,
      );
    }
    const rawBytes = await readFile(validFile.realPath);
    const actualSha = createHash('sha256').update(rawBytes).digest('hex');
    if (!sha256Equal(actualSha, expectedSha)) {
      throw new EnvSecurityError(
        'E_ENV_UNTRUSTED_ENTRYPOINT',
        400,
        `检测到依赖清单「${rel}」内容与受信发行摘要不一致（疑似解压后被篡改），已拒绝执行 pip 安装器。`,
      );
    }
    verifiedFiles.set(rel, rawBytes);
    const nestedRefs = parsePipLocalReferencedFiles(rawBytes, rel, `依赖清单「${rel}」`);
    for (const ref of nestedRefs) {
      if (!expectedMap.has(ref)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `依赖清单「${rel}」引用了未登记文件「${ref}」，已拒绝执行 pip 安装器。`,
        );
      }
      if (!visited.has(ref)) queue.push(ref);
    }
  }

  // Ensure every bound dependency file in the manifest was verified and copy verified bytes to private stagingDir
  for (const [rel, expectedSha] of expectedMap) {
    if (!verifiedFiles.has(rel)) {
      const diskPath = path.join(validCode.realPath, ...rel.split('/'));
      const validFile = await validateLocalFilesystemPath(diskPath, {
        labelZh: `ComfyUI 依赖清单 ${rel}`,
        requireExists: true,
        expectKind: 'file',
        platform,
      });
      if (!isPathInsideRoot(validCode.realPath, validFile.realPath)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `依赖清单「${rel}」越出 ComfyUI 代码目录边界，已拒绝执行 pip。`,
        );
      }
      const rawBytes = await readFile(validFile.realPath);
      const actualSha = createHash('sha256').update(rawBytes).digest('hex');
      if (!sha256Equal(actualSha, expectedSha)) {
        throw new EnvSecurityError(
          'E_ENV_UNTRUSTED_ENTRYPOINT',
          400,
          `检测到依赖清单「${rel}」内容与受信发行摘要不一致（疑似解压后被篡改），已拒绝执行 pip 安装器。`,
        );
      }
      verifiedFiles.set(rel, rawBytes);
    }
  }

  return verifiedFiles;
}

export async function verifyAndStageTrustedReleaseDependencyFiles(
  params: DependencyVerificationInput & { readonly stagingDir: string },
): Promise<{ readonly controlledRequirementsPath: string }> {
  const verifiedFiles = await readVerifiedDependencyFiles(params);
  for (const [rel, rawBytes] of verifiedFiles) {
    const stagedTarget = path.join(params.stagingDir, ...rel.split('/'));
    await mkdir(path.dirname(stagedTarget), { recursive: true, mode: 0o700 });
    await writeFile(stagedTarget, rawBytes, { mode: 0o600 });
  }

  return {
    controlledRequirementsPath: path.join(params.stagingDir, 'requirements.txt'),
  };
}
