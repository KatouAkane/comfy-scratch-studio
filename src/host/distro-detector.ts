import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readdir, statfs } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  inferGpuArchitectureDetails,
  type ComfyDistroKind,
  type DetectedGpuHardwareInfo,
  type DiskVolumeSpaceInfo,
  type DiscoveredDistroCandidate,
  type HardwareBackendProfile,
  type HardwareProfileSetting,
} from '../shared/index.js';
import { isPathInsideRoot } from './network-security.js';
import {
  isPlausibleLocalPythonPathSync,
  isUncOrDevicePath,
  resolveSafeLocalRealDirSync,
  resolveSafeLocalRealFileSync,
  validateLocalFilesystemPathSync,
} from './env-security.js';

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

export const DEFAULT_UNMOUNTED_DESKTOP_SHARED_LOWER = 'e:\\comfy-desktop\\comfyui-shared';
export const DEFAULT_UNMOUNTED_DESKTOP_INSTALL_LOWER =
  'e:\\comfy-desktop\\comfyui-installs\\comfyui\\comfyui';

export interface ParsedExtraModelPaths {
  readonly configPath: string;
  readonly allRoots: readonly string[];
  readonly checkpointsDirs: readonly string[];
  readonly unetDirs: readonly string[];
  readonly clipDirs: readonly string[];
  readonly vaeDirs: readonly string[];
  readonly lorasDirs: readonly string[];
  readonly upscaleModelsDirs: readonly string[];
  readonly controlnetDirs?: readonly string[];
}

export interface ResolvedDistroLayout {
  readonly distroKind: Exclude<ComfyDistroKind, 'simulator_twin'>;
  readonly labelZh: string;
  readonly packageRoot: string;
  readonly comfyCodeDir: string;
  readonly mainPyExists: boolean;
  readonly pythonExecPath: string;
  readonly pythonExists: boolean;
  readonly primaryAssetRoot: string;
  readonly inPlaceAssetMode: boolean;
  readonly extraModelPaths: ParsedExtraModelPaths | null;
  readonly detectedTorchBackend: 'cuda' | 'rocm' | 'cpu_or_unknown';
  readonly detectedTorchVersion: string | null;
}

export interface ExecCommandRunner {
  (cmd: string, args: readonly string[], timeoutMs: number): Promise<string | null>;
}

function defaultExecRunner(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 512 * 1024 },
      (err, stdout) => {
        if (err || typeof stdout !== 'string') {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function safeFileExists(targetPath: string): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function safeDirExists(targetPath: string): boolean {
  try {
    return existsSync(targetPath) && statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function isUncOrRemotePath(rawPath: string): boolean {
  return isUncOrDevicePath(rawPath);
}

function hasParentTraversalSegment(rawPath: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath);
}

function resolveTrustedDirWithChecker(
  candidatePath: string,
  checkDirExists: (dirPath: string) => boolean,
): string | null {
  if (checkDirExists === safeDirExists) {
    return resolveSafeLocalRealDirSync(candidatePath);
  }
  const resolved = path.resolve(candidatePath);
  if (isUncOrRemotePath(resolved)) return null;
  return checkDirExists(resolved) ? resolved : null;
}

export function getDistroKindLabelZh(kind: ComfyDistroKind): string {
  switch (kind) {
    case 'akibanzu_launcher':
      return '秋叶绘世整合包';
    case 'portable_embeded':
      return '官方便携版 / 社区整合包';
    case 'comfy_desktop':
      return '官方 ComfyUI Desktop';
    case 'stability_matrix':
      return 'Stability Matrix 包环境';
    case 'dsh_managed_venv':
      return 'DSH 本地自适应部署环境';
    case 'custom_venv':
      return '自定义 Python 虚拟环境';
    case 'simulator_twin':
      return '内置零显存体验沙盒';
    case 'unconfigured':
      return '未配置本地 ComfyUI';
  }
}

/**
 * Safely parses ComfyUI `extra_model_paths.yaml` (2-level YAML mapping + `|` multiline path lists)
 * without executing code or traversing UNC shares / out-of-base relative escapes.
 */
export interface ImplicitExtraModelPathsAuditResult {
  readonly exists: boolean;
  readonly yamlPath: string;
  readonly isSafe: boolean;
  readonly reasons: readonly string[];
}

const SAFE_EXTRA_MODEL_PATHS_ALLOWED_KEYS = new Set<string>([
  'base_path',
  'is_default',
  'checkpoints',
  'unet',
  'diffusion_models',
  'clip',
  'text_encoders',
  'vae',
  'loras',
  'controlnet',
  'upscale_models',
  'embeddings',
  'vae_approx',
  'clip_vision',
  'configs',
  'style_models',
  'hypernetworks',
  'gligen',
  'photomaker',
  'classifiers',
  'diffusers',
  'model_patches',
  'audio_encoders',
  'latent_upscale_models',
]);

const MAX_IMPLICIT_EXTRA_MODEL_YAML_BYTES = 256 * 1024;

/**
 * W3R-07: ComfyUI v0.3.27 `main.py` lines 21-28 unconditionally auto-loads
 * `os.path.join(os.path.dirname(os.path.realpath(__file__)), "extra_model_paths.yaml")`
 * BEFORE processing `--extra-model-paths-config`.
 *
 * This strict auditor inspects `<comfyCodeDir>/extra_model_paths.yaml` (if present) and confirms
 * whether ComfyUI implicitly loading it would consume ONLY verified safe local model directories
 * (zero symlinks/junctions, zero UNC/remote shares, zero `..` escapes, zero YAML metasyntax, and
 * zero executable keys such as `custom_nodes`). Any filtered or unverifiable entry causes managed
 * launch to reject rather than letting ComfyUI silently consume what Host filtered out!
 */
export function auditImplicitComfyExtraModelPathsYaml(
  comfyCodeDir: string,
  platform: NodeJS.Platform = process.platform,
): ImplicitExtraModelPathsAuditResult {
  const yamlPath = path.join(comfyCodeDir, 'extra_model_paths.yaml');
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(yamlPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { exists: false, yamlPath, isSafe: true, reasons: [] };
    }
    return {
      exists: true,
      yamlPath,
      isSafe: false,
      reasons: [`无法检查安装目录 extra_model_paths.yaml 状态（${code ?? 'IO_ERROR'}）`],
    };
  }

  if (lst.isSymbolicLink()) {
    return {
      exists: true,
      yamlPath,
      isSafe: false,
      reasons: ['安装目录 extra_model_paths.yaml 为符号链接/重解析点，ComfyUI v0.3.27 会隐式跟随读取'],
    };
  }
  if (!lst.isFile()) {
    return {
      exists: true,
      yamlPath,
      isSafe: false,
      reasons: ['安装目录 extra_model_paths.yaml 不是普通文件'],
    };
  }
  if (lst.size > MAX_IMPLICIT_EXTRA_MODEL_YAML_BYTES) {
    return {
      exists: true,
      yamlPath,
      isSafe: false,
      reasons: [`安装目录 extra_model_paths.yaml 体积超出 ${MAX_IMPLICIT_EXTRA_MODEL_YAML_BYTES} 字节安全上限`],
    };
  }

  const realCodeDir = resolveSafeLocalRealDirSync(comfyCodeDir, platform);
  const realYaml = resolveSafeLocalRealFileSync(yamlPath, platform);
  if (!realCodeDir || !realYaml || !isPathInsideRoot(realCodeDir, realYaml, { allowEqual: false })) {
    return {
      exists: true,
      yamlPath,
      isSafe: false,
      reasons: ['安装目录 extra_model_paths.yaml 未通过非重解析本地路径核验'],
    };
  }

  let content: string;
  try {
    const rawBuf = readFileSync(realYaml);
    if (rawBuf.includes(0)) {
      return {
        exists: true,
        yamlPath: realYaml,
        isSafe: false,
        reasons: ['安装目录 extra_model_paths.yaml 包含非法二进制空字节'],
      };
    }
    content = rawBuf.toString('utf8');
  } catch (err) {
    return {
      exists: true,
      yamlPath: realYaml,
      isSafe: false,
      reasons: [`读取安装目录 extra_model_paths.yaml 失败：${err instanceof Error ? err.message : String(err)}`],
    };
  }

  const reasons: string[] = [];
  const sections = new Map<string, Record<string, string[]>>();
  const seenKeysBySection = new Map<string, Set<string>>();
  let currentSection: string | null = null;
  let currentSectionKeyIndent: number | null = null;
  let multilineKey: string | null = null;
  let multilineIndent = 0;
  let multilineContentIndent: number | null = null;

  const stripYamlCommentOutsideQuotes = (text: string): string => {
    let inSingle = false;
    let inDouble = false;
    for (let idx = 0; idx < text.length; idx += 1) {
      const ch = text[idx]!;
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (inDouble) {
        if (ch === '\\' && idx + 1 < text.length) {
          idx += 1;
          continue;
        }
        if (ch === '"') inDouble = false;
        continue;
      }
      if (ch === "'") {
        inSingle = true;
      } else if (ch === '"') {
        inDouble = true;
      } else if (ch === '#' && (idx === 0 || /\s/.test(text[idx - 1]!))) {
        return text.slice(0, idx);
      }
    }
    return text;
  };

  // Exact PyYAML SafeLoader (YAML 1.1) implicit non-string scalar resolvers:
  // Any UNQUOTED plain scalar matching these resolves to None / bool / int / float / datetime
  // in `yaml.safe_load`, crashing ComfyUI v0.3.27 `utils/extra_config.py` (`conf[x].split("\n")` / `os.path.expanduser`).
  const PYYAML_11_NULL_RE = /^(?:~|null|Null|NULL)$/;
  const PYYAML_11_BOOL_RE =
    /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/;
  const PYYAML_11_INT_RE =
    /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/;
  const PYYAML_11_FLOAT_RE =
    /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
  const PYYAML_11_TIMESTAMP_RE =
    /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/;
  const PYYAML_11_SPECIAL_RE = /^(?:=|!|&|\*|<<)$/;

  const detectPyYamlNonStringTag = (plainScalar: string): string | null => {
    if (PYYAML_11_NULL_RE.test(plainScalar)) return 'null';
    if (PYYAML_11_BOOL_RE.test(plainScalar)) return 'bool';
    if (PYYAML_11_INT_RE.test(plainScalar)) return 'int';
    if (PYYAML_11_FLOAT_RE.test(plainScalar)) return 'float';
    if (PYYAML_11_TIMESTAMP_RE.test(plainScalar)) return 'timestamp';
    if (PYYAML_11_SPECIAL_RE.test(plainScalar)) return 'yaml';
    return null;
  };

  const parseStrictYamlScalar = (
    raw: string,
    lineNo: number,
    kindLabel: string,
    options?: { readonly allowPlainBool?: boolean },
  ): { readonly value: string; readonly quoted: boolean } | null => {
    const trimmedVal = raw.trim();
    if (!trimmedVal) {
      reasons.push(`第 ${lineNo} 行 ${kindLabel} 值为空，存在与 PyYAML 语义歧义`);
      return null;
    }
    if (trimmedVal.startsWith('"')) {
      if (trimmedVal.length < 2 || !trimmedVal.endsWith('"')) {
        reasons.push(`第 ${lineNo} 行 ${kindLabel} 双引号未闭合或存在尾随内容`);
        return null;
      }
      const inner = trimmedVal.slice(1, -1);
      let out = '';
      for (let k = 0; k < inner.length; k += 1) {
        const ch = inner[k]!;
        if (ch === '"') {
          reasons.push(`第 ${lineNo} 行 ${kindLabel} 双引号包含未转义引号`);
          return null;
        }
        if (ch === '\\') {
          const next = inner[k + 1];
          // Reject PyYAML escape sequences (\x2e, \u002e, \n, \r, \t, \0, etc.) that diverge from literal paths!
          if (next === '\\') {
            out += '\\';
            k += 1;
            continue;
          }
          reasons.push(`第 ${lineNo} 行 ${kindLabel} 双引号包含可能改变路径语义的转义序列（\\${next ?? ''}）`);
          return null;
        }
        out += ch;
      }
      if (!out.trim()) {
        reasons.push(`第 ${lineNo} 行 ${kindLabel} 双引号内容为空`);
        return null;
      }
      return { value: out.trim(), quoted: true };
    }
    if (trimmedVal.startsWith("'")) {
      if (trimmedVal.length < 2 || !trimmedVal.endsWith("'")) {
        reasons.push(`第 ${lineNo} 行 ${kindLabel} 单引号未闭合或存在尾随内容`);
        return null;
      }
      const inner = trimmedVal.slice(1, -1);
      if (inner.includes("'")) {
        reasons.push(`第 ${lineNo} 行 ${kindLabel} 单引号包含嵌套引号转义，已拒绝`);
        return null;
      }
      if (!inner.trim()) {
        reasons.push(`第 ${lineNo} 行 ${kindLabel} 单引号内容为空`);
        return null;
      }
      return { value: inner.trim(), quoted: true };
    }
    if (/['"]/.test(trimmedVal)) {
      reasons.push(`第 ${lineNo} 行 ${kindLabel} 包含未成对引号：${trimmedVal}`);
      return null;
    }
    const nonStringTag = detectPyYamlNonStringTag(trimmedVal);
    if (nonStringTag) {
      if (options?.allowPlainBool && nonStringTag === 'bool') {
        return { value: trimmedVal, quoted: false };
      }
      reasons.push(
        `第 ${lineNo} 行 ${kindLabel} 为未加引号的 YAML ${nonStringTag} 非字符串标量（${trimmedVal}），后端 PyYAML 解析为非字符串将导致加载失败或歧义，已拒绝`,
      );
      return null;
    }
    return { value: trimmedVal, quoted: false };
  };

  const hasShellOrEnvExpansion = (p: string): boolean => {
    return /^~(?:[\\/]|$)/.test(p) || /\$\{?[A-Za-z_]/.test(p) || /%[^%]+%/.test(p);
  };

  const hasDriveRelativeWindowsPath = (p: string): boolean => {
    return platform === 'win32' && /^[a-zA-Z]:(?![\\/])/.test(p);
  };

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = lines[i]!;

    // Reject tab indentation anywhere (PyYAML rejects or behaves ambiguously with tabs)
    if (/^\s*\t/.test(rawLine)) {
      reasons.push(`第 ${lineNo} 行包含 Tab 缩进，无法保证与后端 PyYAML 解析一致`);
      continue;
    }

    const indentMatch = /^(\s*)/.exec(rawLine);
    const indent = indentMatch ? indentMatch[1]!.length : 0;

    // Handle literal block scalar (`|` / `|-`) BEFORE stripping `#` comments, because inside a
    // PyYAML literal block scalar `#` and quotes are literal path characters!
    if (multilineKey && currentSection) {
      if (!rawLine.trim()) {
        continue;
      }
      if (indent > multilineIndent) {
        if (multilineContentIndent === null) {
          multilineContentIndent = indent;
        } else if (indent !== multilineContentIndent) {
          reasons.push(`第 ${lineNo} 行块标量缩进不一致，存在与 PyYAML 语义歧义`);
          continue;
        }
        const rawBlockContent = rawLine.slice(multilineContentIndent);
        if (rawBlockContent.includes('#') || /['"]/.test(rawBlockContent)) {
          reasons.push(`第 ${lineNo} 行块标量路径包含引号或 # 字符，存在与 PyYAML 语义歧义`);
          continue;
        }
        const cleanedVal = rawBlockContent.trim();
        if (cleanedVal) {
          const bucket = sections.get(currentSection)!;
          bucket[multilineKey] = [...(bucket[multilineKey] ?? []), cleanedVal];
        }
        continue;
      }
      multilineKey = null;
      multilineContentIndent = null;
    }

    const withoutComment = stripYamlCommentOutsideQuotes(rawLine);
    if (!withoutComment.trim()) continue;

    const trimmed = withoutComment.trim();
    if (
      trimmed === '---' ||
      trimmed === '...' ||
      /(?:^|\s)[&*!][^\s]+/.test(trimmed) ||
      /(?:^|\s)<<\s*:/.test(trimmed) ||
      /[{}[\]]/.test(trimmed) ||
      /^-\s/.test(trimmed) ||
      trimmed === '-' ||
      /^\?\s/.test(trimmed) ||
      trimmed === '?'
    ) {
      reasons.push(`第 ${lineNo} 行包含高级或歧义 YAML 语法（锚点/标签/流式/列表/文档分隔），无法保证与后端 PyYAML 解析一致`);
      continue;
    }

    if (indent === 0) {
      const secMatch = /^(.+?):\s*$/.exec(trimmed);
      if (!secMatch) {
        reasons.push(`第 ${lineNo} 行顶层 YAML 语法非法或存在歧义：${trimmed}`);
        continue;
      }
      const parsedSection = parseStrictYamlScalar(secMatch[1]!, lineNo, '配置段名');
      if (!parsedSection) continue;
      const sectionName = parsedSection.value;
      if (/[:\s]/.test(sectionName)) {
        reasons.push(`第 ${lineNo} 行配置段名包含空白或冒号：${sectionName}`);
        continue;
      }
      // W3R-07: Reject duplicate section names (PyYAML overwrites earlier section with later one!)
      if (sections.has(sectionName)) {
        reasons.push(`第 ${lineNo} 行存在重复配置段名「${sectionName}」，后端 PyYAML 后值覆盖将导致语义不一致`);
        continue;
      }
      currentSection = sectionName;
      currentSectionKeyIndent = null;
      sections.set(sectionName, Object.create(null));
      seenKeysBySection.set(sectionName, new Set<string>());
      continue;
    }

    if (currentSection && indent > 0) {
      if (currentSectionKeyIndent === null) {
        currentSectionKeyIndent = indent;
      } else if (indent !== currentSectionKeyIndent) {
        reasons.push(`第 ${lineNo} 行配置段「${currentSection}」键缩进不一致（疑似嵌套映射或多行续行），已拒绝`);
        continue;
      }
      const kvMatch = /^([^:]+?):(?:\s+(.*)|\s*)$/.exec(trimmed);
      if (!kvMatch) {
        reasons.push(`第 ${lineNo} 行 YAML 键值对语法无法严格核验：${trimmed}`);
        continue;
      }
      const parsedKey = parseStrictYamlScalar(kvMatch[1]!, lineNo, '配置键');
      if (!parsedKey) continue;
      const key = parsedKey.value;
      if (/[:\s]/.test(key)) {
        reasons.push(`第 ${lineNo} 行配置键「${key}」包含非法空白或冒号`);
        continue;
      }
      const seenKeys = seenKeysBySection.get(currentSection)!;
      // W3R-07: Reject duplicate keys within the same section (PyYAML last-key-wins diverges from first-value-wins!)
      if (seenKeys.has(key)) {
        reasons.push(`第 ${lineNo} 行配置段「${currentSection}」存在重复键「${key}」，后端 PyYAML 后值覆盖将导致语义不一致`);
        continue;
      }
      seenKeys.add(key);

      const rawVal = (kvMatch[2] ?? '').trim();
      const bucket = sections.get(currentSection)!;
      if (rawVal === '|' || rawVal === '|-') {
        if (key === 'base_path' || key === 'is_default') {
          reasons.push(`第 ${lineNo} 行配置键「${key}」不允许使用多行块标量`);
          continue;
        }
        multilineKey = key;
        multilineIndent = indent;
        multilineContentIndent = null;
        bucket[key] = [];
      } else if (/^[|>][+-]?\d*$/.test(rawVal)) {
        reasons.push(`第 ${lineNo} 行配置键「${key}」使用了歧义块标量语法（${rawVal}），已拒绝`);
      } else {
        const parsedVal = parseStrictYamlScalar(rawVal, lineNo, `键「${key}」`, {
          allowPlainBool: key === 'is_default',
        });
        if (parsedVal !== null) {
          if (key === 'is_default' && parsedVal.quoted) {
            reasons.push(`第 ${lineNo} 行键「is_default」不允许加引号（PyYAML 字符串在 Python 中恒为真值），已拒绝`);
          } else {
            bucket[key] = [parsedVal.value];
          }
        }
      }
      continue;
    }

    reasons.push(`第 ${lineNo} 行存在游离或无法核验的 YAML 行：${trimmed}`);
  }

  for (const [sectionName, kv] of sections) {
    const rawBase = kv.base_path?.[0]?.trim() ?? '';
    let baseDir = realCodeDir;
    if (rawBase) {
      if (
        isUncOrRemotePath(rawBase) ||
        hasParentTraversalSegment(rawBase) ||
        hasShellOrEnvExpansion(rawBase) ||
        hasDriveRelativeWindowsPath(rawBase)
      ) {
        reasons.push(`段「${sectionName}」的 base_path 非法（UNC/穿越/环境变量展开/盘符相对路径）：${rawBase}`);
        continue;
      }
      if (path.isAbsolute(rawBase)) {
        const trustedBase = resolveSafeLocalRealDirSync(rawBase, platform);
        if (!trustedBase) {
          reasons.push(`段「${sectionName}」的绝对 base_path 未通过本地非符号链接校验：${rawBase}`);
          continue;
        }
        baseDir = trustedBase;
      } else {
        const lexicalBase = path.resolve(realCodeDir, rawBase);
        const trustedRelBase = resolveSafeLocalRealDirSync(lexicalBase, platform);
        if (
          !isPathInsideRoot(realCodeDir, lexicalBase, { allowEqual: true }) ||
          !trustedRelBase ||
          !isPathInsideRoot(realCodeDir, trustedRelBase, { allowEqual: true })
        ) {
          reasons.push(`段「${sectionName}」的相对 base_path 越界或包含符号链接：${rawBase}`);
          continue;
        }
        baseDir = trustedRelBase;
      }
    }

    for (const [key, values] of Object.entries(kv)) {
      if (key === 'base_path') continue;
      if (key === 'is_default') {
        const flagVal = (values[0] ?? '').toLowerCase();
        if (flagVal !== 'true' && flagVal !== 'false') {
          reasons.push(`段「${sectionName}」的 is_default 值非法：${flagVal}`);
        }
        continue;
      }
      if (!SAFE_EXTRA_MODEL_PATHS_ALLOWED_KEYS.has(key)) {
        reasons.push(`段「${sectionName}」包含禁止隐式加载的配置键「${key}」`);
        continue;
      }
      if (values.length === 0) {
        reasons.push(`段「${sectionName}」键「${key}」未包含任何有效路径条目`);
        continue;
      }
      for (const rawEntry of values) {
        for (const sub of rawEntry.split(/\r?\n/)) {
          const cleaned = sub.trim();
          if (!cleaned) continue;
          if (
            isUncOrRemotePath(cleaned) ||
            hasParentTraversalSegment(cleaned) ||
            hasShellOrEnvExpansion(cleaned) ||
            hasDriveRelativeWindowsPath(cleaned)
          ) {
            reasons.push(`段「${sectionName}」键「${key}」含 UNC/穿越/环境变量展开/盘符相对条目：${cleaned}`);
            continue;
          }
          if (path.isAbsolute(cleaned)) {
            const trustedAbs = resolveSafeLocalRealDirSync(cleaned, platform);
            if (!trustedAbs) {
              reasons.push(`段「${sectionName}」键「${key}」绝对路径未通过安全目录校验：${cleaned}`);
            }
            continue;
          }
          const resolved = path.resolve(baseDir, cleaned);
          if (!isPathInsideRoot(baseDir, resolved, { allowEqual: true })) {
            reasons.push(`段「${sectionName}」键「${key}」相对路径越出 base_path 边界：${cleaned}`);
            continue;
          }
          if (existsSync(resolved)) {
            const trustedRel = resolveSafeLocalRealDirSync(resolved, platform);
            if (!trustedRel || !isPathInsideRoot(baseDir, trustedRel, { allowEqual: true })) {
              reasons.push(`段「${sectionName}」键「${key}」指向符号链接/联接或越界目录：${cleaned}`);
            }
          } else {
            // Nonexistent relative subdir: still ensure no existing ancestor segment is a symlink/reparse point!
            try {
              const checked = validateLocalFilesystemPathSync(resolved, {
                labelZh: `extra_model_paths ${key}`,
                requireExists: false,
                platform,
              });
              if (!isPathInsideRoot(baseDir, checked.realPath, { allowEqual: true })) {
                reasons.push(`段「${sectionName}」键「${key}」祖先解析越出 base_path 边界：${cleaned}`);
              }
            } catch {
              reasons.push(`段「${sectionName}」键「${key}」包含非法或重解析祖先路径：${cleaned}`);
            }
          }
        }
      }
    }
  }

  return {
    exists: true,
    yamlPath: realYaml,
    isSafe: reasons.length === 0,
    reasons,
  };
}

export function parseExtraModelPathsYaml(
  yamlContent: string,
  configFilePath: string,
  checkDirExists: (dirPath: string) => boolean = safeDirExists,
  onBasePath?: (baseDir: string, isDefault: boolean) => void,
): ParsedExtraModelPaths {
  const configDir = path.dirname(path.resolve(configFilePath));
  const sections = new Map<string, Record<string, string[]>>();

  let currentSection: string | null = null;
  let multilineKey: string | null = null;
  let multilineIndent = 0;

  const lines = yamlContent.split(/\r?\n/);
  for (const rawLine of lines) {
    const withoutComment = rawLine.replace(/\s+#.*$/, '').replace(/^#.*$/, '');
    if (!withoutComment.trim()) {
      continue;
    }

    const indentMatch = /^(\s*)/.exec(withoutComment);
    const indent = indentMatch ? indentMatch[1]!.length : 0;
    const trimmed = withoutComment.trim();

    if (multilineKey && currentSection && indent > multilineIndent) {
      const bucket = sections.get(currentSection);
      if (bucket) {
        const cleanedVal = trimmed.replace(/^['"]|['"]$/g, '').trim();
        if (cleanedVal) {
          bucket[multilineKey] = [...(bucket[multilineKey] ?? []), cleanedVal];
        }
      }
      continue;
    }
    multilineKey = null;

    if (indent === 0 && trimmed.endsWith(':')) {
      currentSection = trimmed.slice(0, -1).trim();
      if (currentSection && !sections.has(currentSection)) {
        sections.set(currentSection, Object.create(null));
      }
      continue;
    }

    if (currentSection && indent > 0) {
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const rawVal = trimmed.slice(colonIdx + 1).trim();
      const bucket = sections.get(currentSection)!;

      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        multilineKey = key;
        multilineIndent = indent;
        bucket[key] = bucket[key] ?? [];
      } else {
        const isQuoted =
          (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
          (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
        const unquoted = isQuoted ? rawVal.slice(1, -1).trim() : rawVal.trim();
        const isNonStringPlain =
          !isQuoted &&
          key !== 'is_default' &&
          (/^(?:~|null|Null|NULL|yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF|=|!|&|\*|<<)$/.test(
            unquoted,
          ) ||
            /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/.test(
              unquoted,
            ) ||
            /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/.test(
              unquoted,
            ) ||
            /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{1,2}-[0-9]{1,2}(?:[Tt]|[ \t]+)[0-9]{1,2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]{1,2}(?::[0-9]{2})?))?)$/.test(
              unquoted,
            ));
        if (unquoted && !isNonStringPlain) {
          bucket[key] = [...(bucket[key] ?? []), unquoted];
        }
      }
    }
  }

  const checkpoints = new Set<string>();
  const unet = new Set<string>();
  const clip = new Set<string>();
  const vae = new Set<string>();
  const loras = new Set<string>();
  const upscales = new Set<string>();
  const controlnets = new Set<string>();
  const allRoots = new Set<string>();

  const useRealFsValidation = checkDirExists === safeDirExists;
  const realConfigDir = useRealFsValidation ? resolveSafeLocalRealDirSync(configDir) : configDir;

  for (const [, kv] of sections) {
    const rawBase = kv.base_path?.[0]?.trim() ?? '';
    if (rawBase && (isUncOrRemotePath(rawBase) || hasParentTraversalSegment(rawBase))) {
      continue;
    }

    let baseDir: string;
    if (!rawBase) {
      if (!realConfigDir) continue;
      baseDir = realConfigDir;
    } else if (path.isAbsolute(rawBase)) {
      // Explicit external local model root: must resolve to a local non-symlink/non-UNC volume directory
      const trustedAbsBase = resolveTrustedDirWithChecker(rawBase, checkDirExists);
      if (!trustedAbsBase) continue;
      baseDir = trustedAbsBase;
    } else {
      // Relative `base_path`: strictly constrained inside configDir (both lexically and after realpath)
      if (!realConfigDir) continue;
      const lexicalBase = path.resolve(realConfigDir, rawBase);
      if (!isPathInsideRoot(realConfigDir, lexicalBase, { allowEqual: true })) {
        continue;
      }
      const trustedRelBase = resolveTrustedDirWithChecker(lexicalBase, checkDirExists);
      if (!trustedRelBase || !isPathInsideRoot(realConfigDir, trustedRelBase, { allowEqual: true })) {
        continue;
      }
      baseDir = trustedRelBase;
    }

    if (rawBase) {
      onBasePath?.(baseDir, kv.is_default?.[0]?.toLowerCase() === 'true');
      allRoots.add(baseDir);
    }

    const resolveEntries = (keys: readonly string[], targetSet: Set<string>) => {
      for (const key of keys) {
        const entries = kv[key] ?? [];
        for (const entry of entries) {
          for (const sub of entry.split(/\r?\n/)) {
            const cleaned = sub.trim();
            if (!cleaned || isUncOrRemotePath(cleaned) || hasParentTraversalSegment(cleaned)) continue;
            if (path.isAbsolute(cleaned)) {
              const trustedAbs = resolveTrustedDirWithChecker(cleaned, checkDirExists);
              if (trustedAbs) {
                targetSet.add(trustedAbs);
                allRoots.add(rawBase ? baseDir : trustedAbs);
              }
              continue;
            }
            // Constrain ALL relative sub-entries inside `baseDir` (whether `rawBase` was explicit or implicit `configDir`)
            const resolved = path.resolve(baseDir, cleaned);
            if (!isPathInsideRoot(baseDir, resolved, { allowEqual: true })) {
              continue;
            }
            const trustedRel = resolveTrustedDirWithChecker(resolved, checkDirExists);
            if (trustedRel && isPathInsideRoot(baseDir, trustedRel, { allowEqual: true })) {
              targetSet.add(trustedRel);
              allRoots.add(rawBase ? baseDir : trustedRel);
            }
          }
        }
      }
    };

    resolveEntries(['checkpoints'], checkpoints);
    resolveEntries(['unet', 'diffusion_models'], unet);
    resolveEntries(['clip', 'text_encoders'], clip);
    resolveEntries(['vae'], vae);
    resolveEntries(['loras'], loras);
    resolveEntries(['upscale_models'], upscales);
    resolveEntries(['controlnet'], controlnets);
  }

  return {
    configPath: path.resolve(configFilePath),
    allRoots: [...allRoots],
    checkpointsDirs: [...checkpoints],
    unetDirs: [...unet],
    clipDirs: [...clip],
    vaeDirs: [...vae],
    lorasDirs: [...loras],
    upscaleModelsDirs: [...upscales],
    controlnetDirs: [...controlnets],
  };
}

/**
 * Zero-subprocess (<1ms) inspection of `torch/version.py` inside a Python environment
 * to determine whether CUDA (`+cu`) or AMD ROCm (`+rocm` / `hip`) is installed.
 */
export function detectTorchRuntimeFromPython(pythonExecPath: string): {
  readonly backend: 'cuda' | 'rocm' | 'cpu_or_unknown';
  readonly version: string | null;
} {
  const trimmed = pythonExecPath.trim();
  if (!trimmed) {
    return { backend: 'cpu_or_unknown', version: null };
  }

  const pyDir = path.dirname(path.resolve(trimmed));
  const candidateVersionFiles = [
    // Portable / Akibanzu (`<root>/python/python.exe` -> `<root>/python/Lib/site-packages/torch/version.py`)
    path.join(pyDir, 'Lib', 'site-packages', 'torch', 'version.py'),
    // Windows venv (`<venv>/Scripts/python.exe` -> `<venv>/Lib/site-packages/torch/version.py`)
    path.join(pyDir, '..', 'Lib', 'site-packages', 'torch', 'version.py'),
    // Unix venv (`<venv>/bin/python` -> `<venv>/lib/python3.12/site-packages/torch/version.py`)
    path.join(pyDir, '..', 'lib', 'python3.12', 'site-packages', 'torch', 'version.py'),
    path.join(pyDir, '..', 'lib', 'python3.13', 'site-packages', 'torch', 'version.py'),
    path.join(pyDir, '..', 'lib', 'python3.11', 'site-packages', 'torch', 'version.py'),
  ];

  for (const filePath of candidateVersionFiles) {
    if (!safeFileExists(filePath)) continue;
    try {
      const text = readFileSync(filePath, 'utf8');
      const verMatch = /__version__\s*=\s*['"]([^'"]+)['"]/.exec(text);
      const cudaMatch = /cuda\s*=\s*(?:['"]([^'"]+)['"]|None)/.exec(text);
      const hipMatch = /hip\s*=\s*(?:['"]([^'"]+)['"]|None)/.exec(text);

      const version = verMatch?.[1]?.trim() ?? null;
      const cudaVal = cudaMatch?.[1]?.trim() ?? null;
      const hipVal = hipMatch?.[1]?.trim() ?? null;

      if (hipVal || (version && /\+rocm/i.test(version))) {
        return { backend: 'rocm', version };
      }
      if (cudaVal || (version && /\+cu\d+/i.test(version))) {
        return { backend: 'cuda', version };
      }
      return { backend: 'cpu_or_unknown', version };
    } catch {
      continue;
    }
  }

  return { backend: 'cpu_or_unknown', version: null };
}

function buildStabilityMatrixSyntheticExtraPaths(
  packageRoot: string,
): ParsedExtraModelPaths | null {
  // Stability Matrix layout: `<MatrixData>/Packages/ComfyUI` + `<MatrixData>/Models/...`
  const modelsRoot = path.resolve(packageRoot, '..', 'Models');
  if (!safeDirExists(modelsRoot)) {
    return null;
  }
  const existingSub = (names: readonly string[]): string[] =>
    names.map((n) => path.join(modelsRoot, n)).filter((p) => safeDirExists(p));

  const checkpointsDirs = existingSub(['StableDiffusion', 'checkpoints']);
  const unetDirs = existingSub(['DiffusionModels', 'unet']);
  const clipDirs = existingSub(['TextEncoders', 'clip']);
  const vaeDirs = existingSub(['VAE', 'vae']);
  const lorasDirs = existingSub(['Lora', 'LyCORIS', 'loras']);
  const upscaleModelsDirs = existingSub(['ESRGAN', 'RealESRGAN', 'upscale_models']);
  const controlnetDirs = existingSub(['ControlNet', 'controlnet']);

  const hasAny =
    checkpointsDirs.length +
      unetDirs.length +
      clipDirs.length +
      vaeDirs.length +
      lorasDirs.length +
      upscaleModelsDirs.length +
      controlnetDirs.length >
    0;
  if (!hasAny) return null;

  return {
    configPath: modelsRoot,
    allRoots: [modelsRoot],
    checkpointsDirs,
    unetDirs,
    clipDirs,
    vaeDirs,
    lorasDirs,
    upscaleModelsDirs,
    controlnetDirs,
  };
}

/**
 * Resolves any user-provided ComfyUI directory (outer package root OR inner `ComfyUI/` code folder)
 * into normalized code dir, matched Python executable, in-place or shared asset root, and extra model paths.
 */
export interface ComfyDesktopUserConfigInfo {
  readonly basePath: string | null;
  readonly installDirs: readonly string[];
  readonly defaultSharedRoot: string | null;
  readonly extraModelPaths: ParsedExtraModelPaths | null;
}

export function mergeParsedExtraModelPaths(
  items: readonly (ParsedExtraModelPaths | null | undefined)[],
): ParsedExtraModelPaths | null {
  const paths = items.filter((item): item is ParsedExtraModelPaths => Boolean(item));
  if (!paths[0]) return null;
  const merge = (key: Exclude<keyof ParsedExtraModelPaths, 'configPath'>) =>
    [...new Set(paths.flatMap(item => item[key] ?? []))];
  return {
    configPath: paths[0].configPath,
    allRoots: merge('allRoots'), checkpointsDirs: merge('checkpointsDirs'),
    unetDirs: merge('unetDirs'), clipDirs: merge('clipDirs'), vaeDirs: merge('vaeDirs'),
    lorasDirs: merge('lorasDirs'), upscaleModelsDirs: merge('upscaleModelsDirs'),
    controlnetDirs: merge('controlnetDirs'),
  };
}

export function readComfyDesktopUserConfig(
  appDataDir = process.platform === 'win32' ? process.env.APPDATA : '',
): ComfyDesktopUserConfigInfo {
  const empty: ComfyDesktopUserConfigInfo = {
    basePath: null,
    installDirs: [],
    defaultSharedRoot: null,
    extraModelPaths: null,
  };
  if (!appDataDir) return empty;
  const realRoot = resolveSafeLocalRealDirSync(path.join(appDataDir, 'Comfy Desktop'));
  if (!realRoot) return empty;

  const readJson = (name: string) => {
    try {
      const realFile = resolveSafeLocalRealFileSync(path.join(realRoot, name));
      if (!realFile || !isPathInsideRoot(realRoot, realFile)) return null;
      return JSON.parse(readFileSync(realFile, 'utf8'));
    } catch {
      return null;
    }
  };
  const trustedLocalDir = (v: unknown): string | null => {
    if (typeof v !== 'string' || !path.isAbsolute(v) || isUncOrRemotePath(v) || hasParentTraversalSegment(v)) {
      return null;
    }
    return resolveSafeLocalRealDirSync(v);
  };
  const base = readJson('config.json')?.basePath;
  const installations = readJson('installations.json');
  const installDirs = new Set<string>();
  function collect(value: unknown): void {
    const validDir = trustedLocalDir(value);
    if (validDir) installDirs.add(validDir);
    else if (value && typeof value === 'object') Object.values(value).forEach(collect);
  }
  collect(installations);
  const realInstanceDir = resolveSafeLocalRealDirSync(path.join(realRoot, 'instance-model-paths'));
  const extras: ParsedExtraModelPaths[] = [];
  let defaultSharedRoot: string | null = null;
  if (realInstanceDir && isPathInsideRoot(realRoot, realInstanceDir)) {
    let names: string[] = [];
    try { names = readdirSync(realInstanceDir).sort(); } catch { /* inaccessible config */ }
    for (const name of names.filter(name => /\.ya?ml$/i.test(name))) {
      const realFile = resolveSafeLocalRealFileSync(path.join(realInstanceDir, name));
      if (!realFile || !isPathInsideRoot(realInstanceDir, realFile)) continue;
      try {
        const content = readFileSync(realFile, 'utf8');
        extras.push(parseExtraModelPathsYaml(content, realFile, safeDirExists, (baseDir, isDefault) => {
          const verifiedBase = resolveSafeLocalRealDirSync(baseDir);
          if (!verifiedBase) return;
          const sharedCandidate = path.basename(verifiedBase).toLowerCase() === 'models'
            ? path.dirname(verifiedBase) : verifiedBase;
          const verifiedShared = resolveSafeLocalRealDirSync(sharedCandidate);
          if ((!defaultSharedRoot || isDefault) && verifiedShared) defaultSharedRoot = verifiedShared;
        }));
      } catch { /* skip unreadable instance configuration */ }
    }
  }
  return {
    basePath: trustedLocalDir(base),
    installDirs: [...installDirs],
    defaultSharedRoot,
    extraModelPaths: mergeParsedExtraModelPaths(extras),
  };
}

export function extractRuntimeModelPathsFromArgv(
  argv: readonly string[], checkDirExists = safeDirExists,
  readTextFile = (file: string) => readFileSync(file, 'utf8'),
): { readonly baseDirectory: string | null; readonly extraModelPaths: ParsedExtraModelPaths | null } {
  let baseDirectory: string | null = null;
  const configs: ParsedExtraModelPaths[] = [];
  const useRealFs = checkDirExists === safeDirExists;
  for (let i = 0; i < argv.length; i++) {
    const match = /^(--base-directory|--extra-model-paths-config)(?:=(.*))?$/.exec(argv[i]!);
    if (!match) continue;
    const value = match[2] ?? argv[i + 1];
    if (
      !value ||
      value.startsWith('--') ||
      !path.isAbsolute(value) ||
      isUncOrRemotePath(value) ||
      hasParentTraversalSegment(value)
    ) {
      continue;
    }
    if (match[2] === undefined) i++;
    if (match[1] === '--base-directory') {
      const verified = resolveTrustedDirWithChecker(value, checkDirExists);
      if (verified) baseDirectory = verified;
    } else {
      const targetConfig = useRealFs ? resolveSafeLocalRealFileSync(value) : path.resolve(value);
      if (!targetConfig) continue;
      try { configs.push(parseExtraModelPathsYaml(readTextFile(targetConfig), targetConfig, checkDirExists)); }
      catch { /* stale runtime argument */ }
    }
  }
  return { baseDirectory, extraModelPaths: mergeParsedExtraModelPaths(configs) };
}

export function resolveDistroLayout(params: {
  readonly comfyInstallDir: string;
  readonly comfySharedDir?: string;
  readonly pythonExecPath?: string;
  readonly dshHome?: string;
  readonly appDataDir?: string;
}): ResolvedDistroLayout {
  const rawInstall = params.comfyInstallDir.trim();
  const rawShared = (params.comfySharedDir ?? '').trim();
  const explicitPython = (params.pythonExecPath ?? '').trim();
  const dshHome = params.dshHome ?? path.join(os.homedir(), '.dsh');

  if (!rawInstall) {
    return {
      distroKind: 'unconfigured',
      labelZh: getDistroKindLabelZh('unconfigured'),
      packageRoot: '',
      comfyCodeDir: '',
      mainPyExists: false,
      pythonExecPath: explicitPython || (process.platform === 'win32' ? 'python.exe' : 'python3'),
      pythonExists: explicitPython ? isPlausibleLocalPythonPathSync(explicitPython) : false,
      primaryAssetRoot: rawShared || '',
      inPlaceAssetMode: false,
      extraModelPaths: null,
      detectedTorchBackend: 'cpu_or_unknown',
      detectedTorchVersion: null,
    };
  }

  const resolvedInput = path.resolve(rawInstall);
  let comfyCodeDir = resolvedInput;
  let packageRoot = path.dirname(resolvedInput);

  if (safeFileExists(path.join(resolvedInput, 'main.py'))) {
    comfyCodeDir = resolvedInput;
    packageRoot = path.dirname(resolvedInput);
  } else if (safeFileExists(path.join(resolvedInput, 'ComfyUI', 'main.py'))) {
    comfyCodeDir = path.join(resolvedInput, 'ComfyUI');
    packageRoot = resolvedInput;
  } else if (
    safeFileExists(
      path.join(resolvedInput, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI', 'main.py'),
    )
  ) {
    comfyCodeDir = path.join(resolvedInput, 'ComfyUI-Installs', 'ComfyUI', 'ComfyUI');
    packageRoot = resolvedInput;
  }

  const mainPyExists = safeFileExists(path.join(comfyCodeDir, 'main.py'));

  // Detect distribution fingerprint
  const hasQiuyeLauncher =
    safeFileExists(path.join(packageRoot, '绘世启动器.exe')) ||
    safeFileExists(path.join(packageRoot, 'AIGC启动器.exe')) ||
    safeDirExists(path.join(packageRoot, '.launcher'));

  const singleEmbedPy = path.join(packageRoot, 'python_embeded', 'python.exe');
  const doubleEmbedPy = path.resolve(comfyCodeDir, '..', '..', 'python_embeded', 'python.exe');
  const hasPortableEmbed = [singleEmbedPy, doubleEmbedPy, path.join(packageRoot, 'python', 'python.exe')]
    .some(safeFileExists);

  const dshBootstrapMarker =
    safeFileExists(path.join(packageRoot, '.dsh-bootstrap-manifest.json')) ||
    safeFileExists(path.join(packageRoot, '.bootstrap-checkpoint.json'));

  const smVenvWin = path.join(comfyCodeDir, 'venv', 'Scripts', 'python.exe');
  const smVenvUnix = path.join(comfyCodeDir, 'venv', 'bin', 'python');
  const hasStabilityMatrix =
    (safeFileExists(smVenvWin) || safeFileExists(smVenvUnix)) &&
    (/stabilitymatrix/i.test(comfyCodeDir) ||
      safeDirExists(path.resolve(packageRoot, '..', 'Models')));

  const desktopRootCandidate =
    /comfyui-installs/i.test(comfyCodeDir)
      ? path.resolve(comfyCodeDir, '..', '..', '..')
      : packageRoot;
  const desktopSharedCandidate = path.join(desktopRootCandidate, 'ComfyUI-Shared');
  const parentVenvWin = path.resolve(comfyCodeDir, '..', '.venv', 'Scripts', 'python.exe');
  const parentVenvUnix = path.resolve(comfyCodeDir, '..', '.venv', 'bin', 'python');
  const desktopConfig = readComfyDesktopUserConfig(
    params.appDataDir ?? (params.dshHome !== undefined ? '' : undefined),
  );
  const configuredShared = desktopConfig.defaultSharedRoot ??
    (desktopConfig.basePath && safeDirExists(desktopConfig.basePath) ? desktopConfig.basePath : null);
  const hasComfyDesktop =
    !dshBootstrapMarker &&
    (/comfyui-installs/i.test(comfyCodeDir) ||
      safeDirExists(path.join(packageRoot, 'standalone-env')) ||
      desktopConfig.installDirs.some(dir => isPathInsideRoot(dir, comfyCodeDir, { allowEqual: true })) ||
      (safeDirExists(desktopSharedCandidate) &&
        (safeFileExists(parentVenvWin) || safeFileExists(parentVenvUnix))));

  let distroKind: Exclude<ComfyDistroKind, 'simulator_twin'> = 'unconfigured';
  if (hasQiuyeLauncher && mainPyExists) {
    distroKind = 'akibanzu_launcher';
  } else if (hasComfyDesktop && mainPyExists) {
    distroKind = 'comfy_desktop';
  } else if (hasPortableEmbed && mainPyExists) {
    distroKind = 'portable_embeded';
  } else if (dshBootstrapMarker && mainPyExists) {
    distroKind = 'dsh_managed_venv';
  } else if (hasStabilityMatrix && mainPyExists) {
    distroKind = 'stability_matrix';
  } else if (mainPyExists) {
    distroKind = 'custom_venv';
  }

  // Resolve Python executable
  const pythonCandidates: string[] = [];
  const validExplicitPython =
    explicitPython && isPlausibleLocalPythonPathSync(explicitPython)
      ? path.resolve(explicitPython)
      : '';
  if (validExplicitPython) {
    pythonCandidates.push(validExplicitPython);
  }
  if (distroKind === 'akibanzu_launcher') {
    pythonCandidates.push(
      path.join(packageRoot, 'python', 'python.exe'),
      path.join(packageRoot, 'python', 'bin', 'python'),
    );
  }
  if (distroKind === 'portable_embeded') {
    pythonCandidates.push(singleEmbedPy, doubleEmbedPy);
  }
  if (distroKind === 'stability_matrix') {
    pythonCandidates.push(smVenvWin, smVenvUnix);
  }
  pythonCandidates.push(
    parentVenvWin,
    path.join(comfyCodeDir, '.venv', 'Scripts', 'python.exe'),
    smVenvWin,
    path.join(packageRoot, 'python', 'python.exe'),
    singleEmbedPy,
    doubleEmbedPy,
    parentVenvUnix,
    path.join(comfyCodeDir, '.venv', 'bin', 'python'),
    smVenvUnix,
    path.join(dshHome, 'comfy-cuda-venv', 'Scripts', 'python.exe'),
  );

  let resolvedPython = explicitPython
    ? path.resolve(explicitPython)
    : process.platform === 'win32'
      ? 'python.exe'
      : 'python3';
  let pythonExists = false;
  for (const cand of pythonCandidates) {
    if (safeFileExists(cand) && (cand !== validExplicitPython || isPlausibleLocalPythonPathSync(cand))) {
      resolvedPython = cand;
      pythonExists = true;
      break;
    }
  }

  // Resolve primaryAssetRoot (User Decision A2: in-place `<ComfyUI>` for Qiuye/Portable when no custom shared dir)
  const normalizedSharedLower = rawShared.replace(/\//g, '\\').toLowerCase();
  const isDefaultPlaceholderShared =
    !rawShared || (normalizedSharedLower === DEFAULT_UNMOUNTED_DESKTOP_SHARED_LOWER && !safeDirExists(rawShared));

  let primaryAssetRoot: string;
  let inPlaceAssetMode = false;

  if (!isDefaultPlaceholderShared) {
    primaryAssetRoot = path.resolve(rawShared);
    inPlaceAssetMode =
      path.resolve(primaryAssetRoot).toLowerCase() === path.resolve(comfyCodeDir).toLowerCase();
  } else if (distroKind === 'comfy_desktop' && safeDirExists(desktopSharedCandidate)) {
    primaryAssetRoot = desktopSharedCandidate;
  } else if (distroKind === 'comfy_desktop' && configuredShared) {
    primaryAssetRoot = configuredShared;
  } else if (
    distroKind === 'dsh_managed_venv' &&
    safeDirExists(path.join(packageRoot, 'ComfyUI-Shared'))
  ) {
    primaryAssetRoot = path.join(packageRoot, 'ComfyUI-Shared');
  } else if (
    distroKind === 'akibanzu_launcher' ||
    distroKind === 'portable_embeded' ||
    distroKind === 'stability_matrix' ||
    distroKind === 'custom_venv'
  ) {
    const siblingShared = path.join(packageRoot, 'ComfyUI-Shared');
    if (safeDirExists(siblingShared) && !safeDirExists(path.join(comfyCodeDir, 'models', 'checkpoints'))) {
      primaryAssetRoot = siblingShared;
    } else {
      primaryAssetRoot = comfyCodeDir;
      inPlaceAssetMode = true;
    }
  } else if (rawShared && safeDirExists(rawShared)) {
    primaryAssetRoot = path.resolve(rawShared);
  } else {
    primaryAssetRoot = mainPyExists ? comfyCodeDir : rawShared || comfyCodeDir;
    inPlaceAssetMode = mainPyExists;
  }

  // Parse existing `extra_model_paths.yaml` (if any) + Stability Matrix shared `Models/`
  // W3R-07: Enforce identical non-reparse/non-symlink real-file verification on install-root YAML
  // as on Desktop instance-model-paths and runtime argv configs.
  const yamlCandidates: ReadonlyArray<{ readonly yamlPath: string; readonly parentDir: string }> = [
    { yamlPath: path.join(comfyCodeDir, 'extra_model_paths.yaml'), parentDir: comfyCodeDir },
    { yamlPath: path.join(packageRoot, 'extra_model_paths.yaml'), parentDir: packageRoot },
  ];
  let extraModelPaths: ParsedExtraModelPaths | null = null;
  for (const { yamlPath, parentDir } of yamlCandidates) {
    const realYaml = resolveSafeLocalRealFileSync(yamlPath);
    const realParent = resolveSafeLocalRealDirSync(parentDir);
    if (realYaml && realParent && isPathInsideRoot(realParent, realYaml, { allowEqual: false })) {
      try {
        const content = readFileSync(realYaml, 'utf8');
        extraModelPaths = parseExtraModelPathsYaml(content, realYaml);
        break;
      } catch {
        // ignore unreadable YAML
      }
    }
  }
  if (!extraModelPaths && distroKind === 'stability_matrix') {
    extraModelPaths = buildStabilityMatrixSyntheticExtraPaths(packageRoot);
  }

  if (distroKind === 'comfy_desktop') {
    extraModelPaths = mergeParsedExtraModelPaths([extraModelPaths, desktopConfig.extraModelPaths]);
  }

  const torchInfo = pythonExists
    ? detectTorchRuntimeFromPython(resolvedPython)
    : { backend: 'cpu_or_unknown' as const, version: null };

  return {
    distroKind,
    labelZh: getDistroKindLabelZh(distroKind),
    packageRoot,
    comfyCodeDir,
    mainPyExists,
    pythonExecPath: resolvedPython,
    pythonExists,
    primaryAssetRoot,
    inPlaceAssetMode,
    extraModelPaths,
    detectedTorchBackend: torchInfo.backend,
    detectedTorchVersion: torchInfo.version,
  };
}

function isValidBootstrapPythonCandidate(targetPath: string): boolean {
  if (!targetPath || targetPath.replace(/\//g, '\\').toLowerCase().includes('\\microsoft\\windowsapps\\')) {
    return false;
  }
  try {
    return existsSync(targetPath) && statSync(targetPath).isFile() && statSync(targetPath).size > 0;
  } catch {
    return false;
  }
}

/**
 * Locates DSH / DSH NEXT's built-in official Python 3.12 (`cp312`) executable so 0-prerequisite
 * local ComfyUI deployment works even on bare Windows machines without Python/Git installed.
 */
export function resolveDshBundledPython312(dshHome?: string): string | null {
  const baseHome = dshHome ?? process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const runtimeDirs = [
    path.join(baseHome, 'dsh-runtimes', 'dsh-next-primary-runtime'),
    path.join(baseHome, 'dsh-runtimes', 'dsh-primary-runtime'),
  ];
  if (dshHome === undefined) {
    for (const arg of process.argv.slice(1)) {
      if (arg && /primary-runtime/i.test(arg)) {
        runtimeDirs.push(arg);
      }
    }
    const execDir = path.dirname(process.execPath);
    runtimeDirs.push(
      path.join(execDir, 'resources', 'runtime', process.arch, 'primary-runtime'),
      path.join(execDir, '..', 'runtime', process.arch, 'primary-runtime'),
    );
  }
  const candidates: string[] = [];
  for (const rtDir of runtimeDirs) {
    candidates.push(
      path.join(rtDir, 'dependencies', 'python', 'python.exe'),
      path.join(rtDir, 'dependencies', 'python', 'bin', 'python3'),
    );
  }
  for (const cand of candidates) {
    if (isValidBootstrapPythonCandidate(cand)) {
      return cand;
    }
  }
  return null;
}

export function parseNvidiaSmiGpuOutput(rawStdout: string): DetectedGpuHardwareInfo | null {
  const firstLine = rawStdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!firstLine) return null;

  const parts = firstLine.split(',').map((s) => s.trim());
  const rawName = parts[0] ?? '';
  if (!rawName) return null;

  const memMib = Number.parseFloat(parts[1] ?? '');
  const computeCap = parts[2]?.trim() ?? '';
  const vramTotalBytes =
    Number.isFinite(memMib) && memMib > 0 ? Math.round(memMib * MB) : 8 * GB;

  const computeMajor = Number.parseInt(computeCap.split('.')[0] ?? '', 10);
  const isBlackwellSm120 =
    (Number.isFinite(computeMajor) && computeMajor >= 12) || /\bRTX\s*50\d{2}/i.test(rawName);
  const archDetails = inferGpuArchitectureDetails({
    vendor: 'nvidia',
    modelName: rawName,
    vramTotalBytes,
    ...(computeCap ? { computeCapability: computeCap } : {}),
    isBlackwellSm120,
  });

  const canBootstrapLocal = vramTotalBytes >= 5.5 * GB;
  const recommendedKreaVariant = isBlackwellSm120
    ? 'nvfp4'
    : vramTotalBytes >= 11.5 * GB
      ? 'fp8_scaled'
      : 'warn_low_vram';

  return {
    vendor: 'nvidia',
    modelName: rawName,
    vramTotalBytes,
    ...(computeCap ? { computeCapability: computeCap } : {}),
    archFamily: archDetails.archFamily,
    supportsNativeFp8: archDetails.supportsNativeFp8,
    computeThroughputIndex: archDetails.computeThroughputIndex,
    isBlackwellSm120,
    isRdna3Or4: false,
    recommendedProfile: 'cuda_nvidia',
    recommendedKreaVariant,
    canBootstrapLocal,
    ...(!canBootstrapLocal
      ? {
          limitationReasonZh: `检测到显存小于 6GB（${(vramTotalBytes / GB).toFixed(1)}GB），建议保持内置仿真器或连接外部算力实例`,
        }
      : {}),
  };
}

function inferKnownAmdVramBytes(modelName: string, reportedBytes: number): number {
  // Win32_VideoController.AdapterRAM is uint32 and caps >=4GB cards at ~4293918720 bytes!
  if (/7900\s*XTX/i.test(modelName)) return 24 * GB;
  if (/7900\s*XT\b/i.test(modelName)) return 20 * GB;
  if (/9070|7900\s*GRE|7800\s*XT|6950\s*XT|6900\s*XT|6800/i.test(modelName)) return 16 * GB;
  if (/7700\s*XT|6750\s*XT|6700\s*XT/i.test(modelName)) return 12 * GB;
  if (/9060\s*XT.*16G|7600\s*XT/i.test(modelName)) return 16 * GB;
  if (/7600|6650|6600/i.test(modelName)) return 8 * GB;
  if (reportedBytes >= 4_000_000_000) return 16 * GB;
  return Math.max(0, reportedBytes);
}

function inferKnownNvidiaVramBytes(modelName: string, reportedBytes: number): number {
  // Win32_VideoController.AdapterRAM is uint32 and caps >=4GB cards at ~4293918720 bytes!
  if (/\b5090\b/i.test(modelName) && !/Laptop/i.test(modelName)) return 32 * GB;
  if (/\b(?:4090|3090)\b/i.test(modelName) && !/Laptop/i.test(modelName)) return 24 * GB;
  if (/\b5090\b.*Laptop/i.test(modelName)) return 24 * GB;
  if (/\b(?:5080|4080|4070\s*Ti\s*Super|5070\s*Ti|4060\s*Ti\s*16G|5060\s*Ti\s*16G)\b/i.test(modelName) && !/Laptop/i.test(modelName)) {
    return 16 * GB;
  }
  if (/\b(?:4090|5080)\b.*Laptop/i.test(modelName)) return 16 * GB;
  if (/\b(?:5070\s*Ti|4080)\b.*Laptop/i.test(modelName)) return 12 * GB;
  if (/\b(?:5070|4070(?:\s*Super|\s*Ti)?|30[8]0\s*12G|3060\b(?!.*8G))\b/i.test(modelName) && !/Laptop/i.test(modelName)) {
    return 12 * GB;
  }
  if (reportedBytes >= 4_000_000_000) return 8 * GB;
  return Math.max(0, reportedBytes);
}

export function parseWindowsVideoControllerJson(rawJson: string): DetectedGpuHardwareInfo | null {
  try {
    const parsed = JSON.parse(rawJson.trim()) as unknown;
    const items = Array.isArray(parsed) ? parsed : [parsed];
    const records = items.filter(
      (x): x is { Name?: unknown; AdapterRAM?: unknown } => Boolean(x && typeof x === 'object'),
    );
    if (records.length === 0) return null;

    // Prefer discrete AMD or NVIDIA adapter over virtual/iGPU adapters
    const findDiscrete = (re: RegExp) =>
      records.find((r) => typeof r.Name === 'string' && re.test(r.Name));

    const nvidiaRec = findDiscrete(/NVIDIA|GeForce|RTX|Quadro/i);
    if (nvidiaRec && typeof nvidiaRec.Name === 'string') {
      const name = nvidiaRec.Name.trim();
      const rawRam = Number(nvidiaRec.AdapterRAM ?? 0);
      const vramBytes = inferKnownNvidiaVramBytes(name, Number.isFinite(rawRam) ? rawRam : 0);
      const isBlackwell = /\bRTX\s*50\d{2}/i.test(name);
      const archDetails = inferGpuArchitectureDetails({
        vendor: 'nvidia',
        modelName: name,
        vramTotalBytes: vramBytes,
        isBlackwellSm120: isBlackwell,
      });
      const canBootstrap = vramBytes >= 5.5 * GB;
      return {
        vendor: 'nvidia',
        modelName: name,
        vramTotalBytes: vramBytes,
        archFamily: archDetails.archFamily,
        supportsNativeFp8: archDetails.supportsNativeFp8,
        computeThroughputIndex: archDetails.computeThroughputIndex,
        isBlackwellSm120: isBlackwell,
        isRdna3Or4: false,
        recommendedProfile: 'cuda_nvidia',
        recommendedKreaVariant: isBlackwell
          ? 'nvfp4'
          : vramBytes >= 11.5 * GB
            ? 'fp8_scaled'
            : 'warn_low_vram',
        canBootstrapLocal: canBootstrap,
      };
    }

    const amdDiscrete =
      findDiscrete(/Radeon\s+RX\s+[6789]\d{2,3}/i) ??
      findDiscrete(/AMD\s+Radeon(?!\s*\(TM\)\s*Graphics)/i);
    if (amdDiscrete && typeof amdDiscrete.Name === 'string') {
      const name = amdDiscrete.Name.trim();
      const rawRam = Number(amdDiscrete.AdapterRAM ?? 0);
      const vramBytes = inferKnownAmdVramBytes(name, Number.isFinite(rawRam) ? rawRam : 0);
      const isRdna3Or4 = /RX\s*[79]\d{2,3}/i.test(name);
      const archDetails = inferGpuArchitectureDetails({
        vendor: 'amd',
        modelName: name,
        vramTotalBytes: vramBytes,
        isRdna3Or4,
      });
      const canBootstrap = vramBytes >= 7.5 * GB && isRdna3Or4;
      return {
        vendor: 'amd',
        modelName: name,
        vramTotalBytes: vramBytes,
        archFamily: archDetails.archFamily,
        supportsNativeFp8: archDetails.supportsNativeFp8,
        computeThroughputIndex: archDetails.computeThroughputIndex,
        isBlackwellSm120: false,
        isRdna3Or4,
        recommendedProfile: 'rocm_rx9070xt',
        recommendedKreaVariant: vramBytes >= 14 * GB ? 'fp8_scaled' : 'warn_low_vram',
        canBootstrapLocal: canBootstrap,
        ...(!canBootstrap
          ? {
              limitationReasonZh: isRdna3Or4
                ? `检测到 AMD 显存不足 8GB，建议保持内置仿真器或连接外部实例`
                : `Windows 原生 ROCm 一键部署重点面向 RX 7000 / RX 9000 系显卡；当前显卡（${name}）建议接入社区专用整合包或使用仿真器`,
            }
          : {}),
      };
    }

    const intelArcDiscrete = findDiscrete(/Intel.*Arc.*\b[AB]\d{3}\b/i);
    if (intelArcDiscrete && typeof intelArcDiscrete.Name === 'string') {
      const name = intelArcDiscrete.Name.trim();
      const inferredArcVram = /\bA770\b/i.test(name)
        ? 16 * GB
        : /\bB580\b/i.test(name)
          ? 12 * GB
          : /\bB570\b/i.test(name)
            ? 10 * GB
            : 8 * GB;
      const archDetails = inferGpuArchitectureDetails({
        vendor: 'intel_or_igpu',
        modelName: name,
        vramTotalBytes: inferredArcVram,
        explicitArchFamily: 'intel_arc_xpu',
      });
      return {
        vendor: 'intel_or_igpu',
        modelName: name,
        vramTotalBytes: inferredArcVram,
        archFamily: 'intel_arc_xpu',
        supportsNativeFp8: false,
        computeThroughputIndex: archDetails.computeThroughputIndex,
        isBlackwellSm120: false,
        isRdna3Or4: false,
        recommendedProfile: 'cuda_nvidia',
        recommendedKreaVariant: 'warn_low_vram',
        canBootstrapLocal: false,
        limitationReasonZh: `检测到 Intel Arc 独显（${name}），支持在外部 Intel XPU 整合包中运行 SDXL / GGUF Q4，或直接体验内置零显存沙盒`,
      };
    }

    const firstName =
      typeof records[0]?.Name === 'string' ? records[0].Name.trim() : 'Integrated Graphics';
    return {
      vendor: 'intel_or_igpu',
      modelName: firstName,
      vramTotalBytes: Number(records[0]?.AdapterRAM ?? 0) || 0,
      archFamily: 'igpu_shared',
      supportsNativeFp8: false,
      computeThroughputIndex: 0.28,
      isBlackwellSm120: false,
      isRdna3Or4: false,
      recommendedProfile: 'rocm_rx9070xt',
      recommendedKreaVariant: 'warn_low_vram',
      canBootstrapLocal: false,
      limitationReasonZh: `当前仅检测到核显或非 CUDA/ROCm 独显（${firstName}），已自动启用内置零显存高保真仿真器`,
    };
  } catch {
    return null;
  }
}

export function formatShortGpuBadgeLabel(gpu: DetectedGpuHardwareInfo): string {
  if (gpu.vendor === 'unknown') {
    return '未探测到独显';
  }
  const cleanName = gpu.modelName
    .replace(/^NVIDIA\s+GeForce\s+/i, '')
    .replace(/^NVIDIA\s+/i, '')
    .replace(/^AMD\s+Radeon\s+/i, 'Radeon ')
    .replace(/\s*\(\s*\d+(?:\.\d+)?\s*G(?:B|iB)?(?:\s+[A-Za-z0-9_+.-]+)?\s*\)$/i, '')
    .replace(/\s+\d+(?:\.\d+)?\s*G(?:B|iB)?$/i, '')
    .replace(/\s+Laptop\s+GPU$/i, '')
    .replace(/\s+GPU$/i, '')
    .trim();
  const gb = gpu.vramTotalBytes > 0 ? Math.max(1, Math.round(gpu.vramTotalBytes / GB)) : 0;
  const backendTag =
    gpu.vendor === 'nvidia'
      ? 'CUDA'
      : gpu.vendor === 'amd'
        ? 'ROCm'
        : gpu.archFamily === 'intel_arc_xpu'
          ? 'XPU'
          : 'iGPU';
  return gb > 0 ? `${cleanName} (${gb}G ${backendTag})` : `${cleanName} (${backendTag})`;
}

export async function detectLocalGpuHardware(options?: {
  readonly execRunner?: ExecCommandRunner;
  readonly platform?: NodeJS.Platform;
  readonly nvidiaSmiTimeoutMs?: number;
  readonly windowsCimTimeoutMs?: number;
}): Promise<DetectedGpuHardwareInfo> {
  const runner = options?.execRunner ?? defaultExecRunner;
  const platform = options?.platform ?? process.platform;
  // Hybrid Optimus / Advantage laptops in PCIe D3cold sleep take ~2.4-3.5s on first wake!
  const nvidiaTimeoutMs = Math.max(500, options?.nvidiaSmiTimeoutMs ?? 6_000);
  const cimTimeoutMs = Math.max(500, options?.windowsCimTimeoutMs ?? 6_000);
  const nvidiaArgs = ['--query-gpu=name,memory.total,compute_cap', '--format=csv,noheader,nounits'];

  let nvidiaOut = await runner('nvidia-smi', nvidiaArgs, nvidiaTimeoutMs);
  if (!nvidiaOut && platform === 'win32' && !options?.execRunner) {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    const explicitNvidiaSmi = path.join(sysRoot, 'System32', 'nvidia-smi.exe');
    if (safeFileExists(explicitNvidiaSmi)) {
      nvidiaOut = await runner(explicitNvidiaSmi, nvidiaArgs, nvidiaTimeoutMs);
    }
  }
  if (nvidiaOut) {
    const parsedNvidia = parseNvidiaSmiGpuOutput(nvidiaOut);
    if (parsedNvidia) {
      return parsedNvidia;
    }
  }

  if (platform === 'win32') {
    const cimOut = await runner(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_VideoController | Select-Object Name,AdapterRAM | ConvertTo-Json -Compress',
      ],
      cimTimeoutMs,
    );
    if (cimOut) {
      const parsedWin = parseWindowsVideoControllerJson(cimOut);
      if (parsedWin) {
        return parsedWin;
      }
    }
  }

  return {
    vendor: 'unknown',
    modelName: 'Unknown GPU',
    vramTotalBytes: 0,
    isBlackwellSm120: false,
    isRdna3Or4: false,
    recommendedProfile: 'rocm_rx9070xt',
    recommendedKreaVariant: 'warn_low_vram',
    canBootstrapLocal: false,
    limitationReasonZh: '未能探测到可用 NVIDIA CUDA 或 AMD ROCm 独立显卡，默认使用内置仿真器',
  };
}

/**
 * Resolves `'auto'` hardware profile deterministically from:
 * 1) Live ComfyUI `/system_stats` device name/type (if warm)
 * 2) Installed Python `torch/version.py` build backend (`cuda` vs `rocm`)
 * 3) Detected local GPU vendor (`nvidia` vs `amd`)
 */
export function resolveEffectiveHardwareProfile(params: {
  readonly configured: HardwareProfileSetting;
  readonly liveDeviceName?: string | null;
  readonly detectedTorchBackend?: 'cuda' | 'rocm' | 'cpu_or_unknown';
  readonly detectedGpu?: DetectedGpuHardwareInfo | null;
}): HardwareBackendProfile {
  if (params.configured === 'cuda_nvidia' || params.configured === 'rocm_rx9070xt') {
    return params.configured;
  }

  const live = (params.liveDeviceName ?? '').trim();
  if (live) {
    if (/nvidia|geforce|rtx|gtx|quadro|tesla/i.test(live)) {
      return 'cuda_nvidia';
    }
    if (/amd|radeon|gfx\d+|rocm/i.test(live)) {
      return 'rocm_rx9070xt';
    }
  }

  if (params.detectedTorchBackend === 'cuda') {
    return 'cuda_nvidia';
  }
  if (params.detectedTorchBackend === 'rocm') {
    return 'rocm_rx9070xt';
  }

  if (params.detectedGpu?.vendor === 'nvidia') {
    return 'cuda_nvidia';
  }
  if (params.detectedGpu?.vendor === 'amd') {
    return 'rocm_rx9070xt';
  }

  return 'rocm_rx9070xt';
}

export async function scanDiskVolumes(options?: {
  readonly dshHome?: string;
  readonly appDataDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly candidateRoots?: readonly string[];
  readonly statfsImpl?: (targetPath: string) => Promise<{ bavail: number; blocks: number; bsize: number }>;
}): Promise<readonly DiskVolumeSpaceInfo[]> {
  const platform = options?.platform ?? process.platform;
  const dshHome = options?.dshHome ?? path.join(os.homedir(), '.dsh');
  const statfsFn = options?.statfsImpl ?? ((p: string) => statfs(p));
  const sysDrive = (process.env.SystemDrive ?? 'C:').toUpperCase().replace(/\\+$/, '');

  const roots =
    options?.candidateRoots ??
    (platform === 'win32'
      ? ['C:\\', 'D:\\', 'E:\\', 'F:\\', 'G:\\', 'H:\\'].filter((drv) => safeDirExists(drv))
      : [os.homedir()]);

  const rawVolumes: Array<Omit<DiskVolumeSpaceInfo, 'recommended'>> = [];
  for (const mount of roots) {
    try {
      const stats = await statfsFn(mount);
      const blockSize = Number(stats.bsize) || 4096;
      const freeBytes = Math.max(0, Number(stats.bavail) * blockSize);
      const totalBytes = Math.max(freeBytes, Number(stats.blocks) * blockSize);
      const normalizedMount =
        platform === 'win32' ? mount.slice(0, 2).toUpperCase() + '\\' : path.resolve(mount);
      const isSystemDrive =
        platform === 'win32'
          ? normalizedMount.slice(0, 2).toUpperCase() === sysDrive
          : normalizedMount === '/';
      const defaultInstallRoot =
        platform === 'win32' && !isSystemDrive
          ? path.join(normalizedMount, 'DSH-ComfyUI')
          : path.join(dshHome, 'storages', 'comfy-local');

      rawVolumes.push({
        mountPath: normalizedMount,
        defaultInstallRoot,
        freeBytes,
        totalBytes,
        isSystemDrive,
      });
    } catch {
      continue;
    }
  }

  if (rawVolumes.length === 0) {
    return [];
  }

  // Recommend non-system drive with largest free space (>= 25GB), else largest drive overall
  const nonSysRich = [...rawVolumes]
    .filter((v) => !v.isSystemDrive && v.freeBytes >= 25 * GB)
    .sort((a, b) => b.freeBytes - a.freeBytes)[0];
  const bestOverall =
    nonSysRich ?? [...rawVolumes].sort((a, b) => b.freeBytes - a.freeBytes)[0]!;

  return rawVolumes.map((v) => ({
    ...v,
    recommended: v.mountPath === bestOverall.mountPath,
  }));
}

function countQuickSafetensors(modelsParentDir: string): number {
  const modelsDir = path.join(modelsParentDir, 'models');
  if (!safeDirExists(modelsDir)) return 0;
  let count = 0;
  const subdirs = ['checkpoints', 'unet', 'diffusion_models', 'loras', 'controlnet'];
  for (const sub of subdirs) {
    const dir = path.join(modelsDir, sub);
    if (!safeDirExists(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.toLowerCase().endsWith('.safetensors')) {
          count += 1;
        }
      }
    } catch {
      // ignore
    }
  }
  return count;
}

/**
 * Bounded shallow scan (depth <= 2, 0 full-disk recursion) for existing ComfyUI distributions
 * such as Akibanzu (秋叶绘世包), Official Portable / 黑鹤 / 机制罗包, ComfyUI Desktop, and Stability Matrix.
 */
export async function scanLocalComfyDistributions(options?: {
  readonly configuredInstallDir?: string;
  readonly configuredSharedDir?: string;
  readonly customRootDir?: string;
  readonly dshHome?: string;
  readonly appDataDir?: string;
  readonly extraCandidateDirs?: readonly string[];
}): Promise<readonly DiscoveredDistroCandidate[]> {
  const dshHome = options?.dshHome ?? path.join(os.homedir(), '.dsh');
  const candidateDirs = new Set<string>();

  const pushIfNonEmpty = (p: string | undefined) => {
    const trimmed = p?.trim();
    if (trimmed && !isUncOrRemotePath(trimmed)) {
      candidateDirs.add(path.resolve(trimmed));
    }
  };

  const appDataDir = options?.appDataDir ?? (options?.dshHome !== undefined || options?.extraCandidateDirs !== undefined
    ? '' : process.platform === 'win32' ? process.env.APPDATA ?? '' : '');
  const desktop = readComfyDesktopUserConfig(appDataDir);
  desktop.installDirs.forEach(pushIfNonEmpty);
  if (desktop.basePath) pushIfNonEmpty(desktop.basePath);
  pushIfNonEmpty(options?.customRootDir);
  pushIfNonEmpty(options?.configuredInstallDir);
  pushIfNonEmpty(path.join(dshHome, 'storages', 'comfy-local'));

  if (options?.extraCandidateDirs) {
    for (const dir of options.extraCandidateDirs) {
      pushIfNonEmpty(dir);
    }
  } else if (process.platform === 'win32') {
    const appData = appDataDir;
    if (appData) {
      pushIfNonEmpty(path.join(appData, 'StabilityMatrix', 'Packages', 'ComfyUI'));
    }
    for (const drv of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) {
      if (!safeDirExists(drv)) continue;
      pushIfNonEmpty(path.join(drv, 'DSH-ComfyUI'));
      pushIfNonEmpty(path.join(drv, 'Comfy-Desktop'));
      pushIfNonEmpty(path.join(drv, 'ai', 'DSH', 'comfyUI'));

      // Shallow level-1 folder match (`Comfy*`, `*aki*`, `*秋叶*`, `*绘世*`)
      try {
        const topEntries = await readdir(drv, { withFileTypes: true });
        for (const entry of topEntries) {
          if (!entry.isDirectory()) continue;
          if (/comfy|aki|秋叶|秋葉|绘世/i.test(entry.name)) {
            candidateDirs.add(path.join(drv, entry.name));
          }
        }
      } catch {
        // ignore protected drive root errors
      }

      const aiDir = path.join(drv, 'ai');
      if (safeDirExists(aiDir)) {
        try {
          const aiEntries = await readdir(aiDir, { withFileTypes: true });
          for (const entry of aiEntries) {
            if (entry.isDirectory() && /comfy|aki|秋叶|秋葉|绘世/i.test(entry.name)) {
              candidateDirs.add(path.join(aiDir, entry.name));
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }

  const seenCodeDirs = new Set<string>();
  const discovered: DiscoveredDistroCandidate[] = [];

  for (const dir of candidateDirs) {
    if (!safeDirExists(dir)) continue;
    const isConfiguredDir =
      options?.configuredInstallDir &&
      path.resolve(options.configuredInstallDir).toLowerCase() === dir.toLowerCase();

    const layout = resolveDistroLayout({
      comfyInstallDir: dir,
      ...(isConfiguredDir && options?.configuredSharedDir
        ? { comfySharedDir: options.configuredSharedDir }
        : {}),
      dshHome, appDataDir,
    });
    if (!layout.mainPyExists || layout.distroKind === 'unconfigured') {
      continue;
    }

    const codeKey =
      process.platform === 'win32'
        ? layout.comfyCodeDir.toLowerCase()
        : layout.comfyCodeDir;
    if (seenCodeDirs.has(codeKey)) {
      continue;
    }
    seenCodeDirs.add(codeKey);

    const recommendedHardwareProfile: HardwareBackendProfile =
      layout.detectedTorchBackend === 'cuda'
        ? 'cuda_nvidia'
        : layout.detectedTorchBackend === 'rocm'
          ? 'rocm_rx9070xt'
          : 'cuda_nvidia';

    const candidateId =
      'distro_' + createHash('sha256').update(codeKey).digest('hex').slice(0, 12);

    discovered.push({
      candidateId,
      distroKind: layout.distroKind,
      labelZh: layout.labelZh,
      rootDir: layout.packageRoot,
      comfyCodeDir: layout.comfyCodeDir,
      pythonExecPath: layout.pythonExecPath,
      pythonExists: layout.pythonExists,
      primaryAssetRoot: layout.primaryAssetRoot,
      inPlaceAssetMode: layout.inPlaceAssetMode,
      extraModelConfigPath: layout.extraModelPaths?.configPath ?? null,
      extraModelRootsCount: layout.extraModelPaths?.allRoots.length ?? 0,
      detectedTorchBackend: layout.detectedTorchBackend,
      detectedTorchVersion: layout.detectedTorchVersion,
      recommendedHardwareProfile,
      modelSummaryCount: countQuickSafetensors(layout.primaryAssetRoot),
    });
  }

  return discovered;
}
