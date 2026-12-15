import { requestLoopbackRelease } from '../loopback-federation.js';
import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { isVideo, videoDiagnostics } from '../../compiler/motion.js';
import { safeWeight } from '../../compiler/creative-guards.js';
import { referenceInputs } from '../../compiler/creative-guards.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, readFileSync } from 'node:fs';
import { lstat, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  applyHardwareTierToWorkspace,
  collectActiveWorkflowTopology,
  compileWorkspaceAst,
  extractWorkspaceReferenceInputPath,
  resolveArchSamplingDefaults,
  validateComfyPromptGuardrails,
} from '../../compiler/index.js';
import type {
  CompileDiagnostic,
  CompileOutput,
  ComfyPromptGraph,
  DeadlockRecoveryOffer,
  ExecutionGateMode,
  HardwareTierId,
  MeasuredInpaintMaskInfo,
  MeasuredInputImageInfo,
  ModelArch,
  QueueJobRecord,
  ScratchBlockNode,
  ScratchWorkspaceAst,
  SimulatorMode,
} from '../../shared/index.js';
import {
  ComfyPromptRejectedError,
  extractModelsFromObjectInfo,
  extractRawLoraChoicesFromObjectInfo,
  isConfirmedTerminalHistoryEntry,
  isValidComfyQueueEntry,
  validateUploadedInputImageReceipt,
  type ComfyClient,
  type ComfyOutputImageRef,
  type ComfyPromptHistoryEntry,
  type ComfyWsMessageEvent,
  type ComfyWsSession,
  type ExternalLoraIdentityProof,
} from '../comfy-client.js';
import { EnvSecurityError } from '../env-security.js';
import {
  assertSafeGgufFilename,
  verifyGgufFileWithinRealRoot,
} from '../gguf-security.js';
import { verifyImpactPackDecodeCapability } from '../custom-node-manager.js';
import {
  measureWorkspaceInpaintMasks,
  measureWorkspaceInpaintMasksSync,
  measureWorkspaceInputImages,
  measureWorkspaceInputImagesSync,
  resolveIsolatedFrozenStagingRoot,
} from '../mask-inspector.js';
import {
  canonicalTmpdir,
  getCommittedWeightRecord,
  isPathInsideRoot,
  materializeImmutablePinnedFileWithinRealRoot,
  PathBoundaryViolationError,
  type PinImmutableFileFsOps,
  readFileWithinRealRoot,
  writeFileAtomicallyWithinRealRoot,
  resolveRealPathWithinRoot,
  runWithWeightCommitLock,
} from '../network-security.js';
import type { ProcessManager } from '../process-manager.js';
import type { SilentDeadlockWatchdog } from '../watchdog.js';

export class SameSeedForbiddenError extends Error {
  readonly code = 'E_WATCHDOG_SAME_SEED_FORBIDDEN' as const;
  readonly forbiddenSeed: number;

  constructor(forbiddenSeed: number, message?: string) {
    super(
      message ??
        `禁止使用触发静默死锁的原 Seed (${forbiddenSeed}) 重新入队；请更换新 Seed 并降档重试。`,
    );
    this.name = 'SameSeedForbiddenError';
    this.forbiddenSeed = forbiddenSeed;
  }
}

export function buildRelativeMediaViewUrl(image: ComfyOutputImageRef): string {
  const params = new URLSearchParams({
    filename: image.filename,
    type: image.type || 'output',
  });
  if (image.subfolder) {
    params.set('subfolder', image.subfolder);
  }
  return `comfy-scratch/api/media/view?${params.toString()}`;
}

function sharedModelFileExists(
  sharedDir: string,
  subdirs: readonly string[],
  filename: string,
): boolean {
  if (!sharedDir || !filename) return false;
  for (const sub of subdirs) {
    try {
      accessSync(path.join(sharedDir, 'models', sub, filename));
      return true;
    } catch {
      // try next subdir
    }
  }
  return false;
}

/**
 * Adapts a compiled Krea 2 ComfyPromptGraph to real ComfyUI backend semantics (`simulatorMode === 'disabled'`):
 * 1. Maps `CLIPLoader(qwen3vl*, type='qwen_image')` -> `type='krea2'` (`comfy.sd.CLIPType.KREA2`).
 * 2. When `krea2_turbo_fp8_scaled.safetensors` is absent on disk and `krea2_turbo_nvfp4.safetensors` is installed
 *    (RTX 50-series Blackwell 8GB/12GB hardware quantization), upgrades `unet_name` -> `krea2_turbo_nvfp4.safetensors`.
 * 3. Preserves native pre-scaled quantization (`weight_dtype='default'`) for `nvfp4`/`fp8_scaled`/`int8`/`mxfp8`.
 * 4. Sets `strength_clip=0` on Krea 2 `LoraLoader` nodes (official Krea 2 LoRAs are UNet-only weights).
 */
export async function verifyPromptGgufAssetsOnDisk(
  prompt: ComfyPromptGraph,
  sharedDir: string,
): Promise<void> {
  const loaders: Array<{
    readonly nodeId: string;
    readonly classType: 'UnetLoaderGGUF' | 'CLIPLoaderGGUF' | 'DualCLIPLoaderGGUF';
    readonly modelName: string;
    readonly subdirs: readonly string[];
  }> = [];

  for (const [nodeId, spec] of Object.entries(prompt)) {
    if (spec.class_type === 'UnetLoaderGGUF') {
      const unetName = typeof spec.inputs.unet_name === 'string' ? spec.inputs.unet_name : '';
      loaders.push({
        nodeId,
        classType: 'UnetLoaderGGUF',
        modelName: unetName,
        subdirs: ['unet', 'diffusion_models'],
      });
    } else if (spec.class_type === 'DualCLIPLoaderGGUF') {
      for (const name of [spec.inputs.clip_name1, spec.inputs.clip_name2]) {
        if (typeof name === 'string' && /\.gguf$/i.test(name.trim()))
          loaders.push({ nodeId, classType: spec.class_type, modelName: name, subdirs: ['clip', 'text_encoders'] });
      }
    } else if (spec.class_type === 'CLIPLoaderGGUF') {
      const clipName = typeof spec.inputs.clip_name === 'string' ? spec.inputs.clip_name : '';
      loaders.push({
        nodeId,
        classType: 'CLIPLoaderGGUF',
        modelName: clipName,
        subdirs: ['clip', 'text_encoders'],
      });
    }
  }

  if (loaders.length === 0) return;

  const resolvedShared = sharedDir.trim() ? path.resolve(sharedDir) : '';
  if (!resolvedShared) {
    throw new ComfyPromptRejectedError(
      '安全阻断（R2-13）：缺少可信 ComfyUI-Shared 根目录，无法核验 GGUF 实体文件，已阻断提交。',
      422,
    );
  }

  for (const loader of loaders) {
    let safeName: string;
    try {
      safeName = assertSafeGgufFilename(loader.modelName, `${loader.classType} (#${loader.nodeId})`);
    } catch (err) {
      throw new ComfyPromptRejectedError(
        `${loader.classType} (#${loader.nodeId}) GGUF 文件名安全校验拦截：${err instanceof Error ? err.message : String(err)}`,
        422,
      );
    }
    if (safeName !== loader.modelName) {
      throw new ComfyPromptRejectedError(
        `${loader.classType} (#${loader.nodeId}) GGUF 核验对象（${safeName}）与提交原名（${loader.modelName}）不一致，已阻断提交。`,
        422,
      );
    }

    let verified = false;
    for (const sub of loader.subdirs) {
      const candidatePath = path.join(resolvedShared, 'models', sub, safeName);
      try {
        const meta = await verifyGgufFileWithinRealRoot(resolvedShared, candidatePath);
        if (meta) {
          verified = true;
          break;
        }
      } catch (err) {
        if (err instanceof PathBoundaryViolationError) {
          throw new ComfyPromptRejectedError(
            `${loader.classType} (#${loader.nodeId}) GGUF 路径边界安全拦截：${err.message}`,
            403,
          );
        }
        throw new ComfyPromptRejectedError(
          `${loader.classType} (#${loader.nodeId}) GGUF 安全校验拦截：${err instanceof Error ? err.message : String(err)}`,
          422,
        );
      }
    }

    if (!verified) {
      throw new ComfyPromptRejectedError(
        `${loader.classType} (#${loader.nodeId}) GGUF 实体文件缺失或仅后端可见无法确认身份（${safeName}），已阻断提交。`,
        422,
      );
    }
  }
}

/** Check large model files without buffering multi-GiB weights in the host. */
export async function verifyCreativeWeights(prompt: ComfyPromptGraph, root: string, remoteCatalog?:Record<string,unknown>) {
  const folders: Record<string,string[]> = {
    unet_name: ['unet','diffusion_models'], clip_name: ['clip','text_encoders'],
    clip_name1: ['clip','text_encoders'], clip_name2: ['clip','text_encoders'],
    ipadapter_file: ['ipadapter'], vae_name: ['vae'], control_net_name: ['controlnet'],
  };
  for (const node of Object.values(prompt)) {
    for (const [key,dirs] of Object.entries(folders)) {
      const name = node.inputs[key];
      if (name === undefined) continue;
      if (!safeWeight(name, true)) throw new Error('非法权重文件名：' + key);
      if (remoteCatalog) {
        const definition = remoteCatalog[node.class_type] as {input?:{required?:Record<string,unknown[]>}} | undefined;
        const choices = definition?.input?.required?.[key]?.[0];
        if (!Array.isArray(choices) || !choices.some(v=>typeof v==='string' && v.replace(/\\/g,'/')===String(name).replace(/\\/g,'/')))
          throw Error('远程节点未列出所需权重，请在云端核对模型目录：'+String(name));
        continue;
      }
      const candidates = node.class_type === 'CLIPVisionLoader' ? ['clip_vision'] : dirs;
      let found = false;
      for (const dir of candidates) {
        if (await resolveRealPathWithinRoot(root, path.join(root,'models',dir,String(name)))) {
          found = true;
          break;
        }
      }
      if (!found) throw new Error('共享目录缺少可核验权重：' + String(name));
    }
  }
}

export function adaptComfyPromptForRealBackend(
  prompt: ComfyPromptGraph,
  sharedDir: string,
  options?: { readonly normalizeWindowsBackslash?: boolean },
): ComfyPromptGraph {
  const hasKrea2Unet = Object.values(prompt).some(
    (n) => (n.class_type === 'UNETLoader' || n.class_type === 'UnetLoaderGGUF') &&
      /krea/i.test(String(n.inputs.unet_name)),
  );
  const useWinSep = options?.normalizeWindowsBackslash === true;
  const normWinRel = (val: unknown): unknown =>
    useWinSep && typeof val === 'string' ? val.replace(/\//g, '\\') : val;

  const nextGraph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};
  for (const [nodeId, spec] of Object.entries(prompt)) {
    const inputs = { ...spec.inputs };
    if (spec.class_type === 'CheckpointLoaderSimple' && typeof inputs.ckpt_name === 'string') {
      inputs.ckpt_name = normWinRel(inputs.ckpt_name);
    } else if (spec.class_type === 'VAELoader' && typeof inputs.vae_name === 'string') {
      inputs.vae_name = normWinRel(inputs.vae_name);
    } else if (spec.class_type === 'UnetLoaderGGUF' && typeof inputs.unet_name === 'string') {
      inputs.unet_name = normWinRel(inputs.unet_name);
    } else if (spec.class_type === 'UNETLoader') {
      let unetName = typeof inputs.unet_name === 'string' ? inputs.unet_name.trim() : '';
      if (
        unetName === 'krea2_turbo_fp8_scaled.safetensors' &&
        !sharedModelFileExists(sharedDir, ['unet', 'diffusion_models'], unetName) &&
        sharedModelFileExists(
          sharedDir,
          ['unet', 'diffusion_models'],
          'krea2_turbo_nvfp4.safetensors',
        )
      ) {
        unetName = 'krea2_turbo_nvfp4.safetensors';
      }
      inputs.unet_name = normWinRel(unetName);
      const lower = unetName.toLowerCase();
      if (
        lower.includes('nvfp4') ||
        lower.includes('fp8_scaled') ||
        lower.includes('int8') ||
        lower.includes('mxfp8')
      ) {
        inputs.weight_dtype = 'default';
      }
    } else if (spec.class_type.startsWith('DualCLIPLoader')) {
      inputs.clip_name1 = normWinRel(inputs.clip_name1);
      inputs.clip_name2 = normWinRel(inputs.clip_name2);
    } else if (spec.class_type === 'CLIPLoader' || spec.class_type === 'CLIPLoaderGGUF') {
      inputs.clip_name = normWinRel(inputs.clip_name);
      const clipName = typeof inputs.clip_name === 'string' ? inputs.clip_name.toLowerCase() : '';
      if (hasKrea2Unet && clipName.includes('qwen3vl') && inputs.type === 'qwen_image') {
        inputs.type = 'krea2';
      }
    } else if (spec.class_type === 'LoraLoader') {
      inputs.lora_name = normWinRel(inputs.lora_name);
      if (hasKrea2Unet) {
        inputs.strength_clip = 0;
      }
    }
    nextGraph[nodeId] = {
      class_type: spec.class_type,
      inputs,
    };
  }
  return nextGraph;
}

/**
 * Queries Windows user input idle duration via `GetLastInputInfo` (returns 0 on non-Windows or error).
 */
export function queryWindowsSystemIdleMs(): Promise<number> {
  if (process.platform !== 'win32') {
    return Promise.resolve(0);
  }
  const psScript = [
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class IdleProbe {',
    '  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }',
    '  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);',
    '  public static uint GetIdleMs() {',
    '    LASTINPUTINFO lii = new LASTINPUTINFO();',
    '    lii.cbSize = (uint)Marshal.SizeOf(lii);',
    '    if (!GetLastInputInfo(ref lii)) return 0;',
    '    return unchecked((uint)Environment.TickCount - lii.dwTime);',
    '  }',
    '}',
    '"@;',
    '[IdleProbe]::GetIdleMs()',
  ].join(' ');

  return new Promise<number>((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', psScript],
      { windowsHide: true, timeout: 2_500 },
      (err, stdout) => {
        if (err) {
          resolve(0);
          return;
        }
        const parsed = Number.parseInt(String(stdout).trim(), 10);
        resolve(Number.isFinite(parsed) && parsed >= 0 ? parsed : 0);
      },
    );
  });
}

export function applySeedToWorkspace(ast: ScratchWorkspaceAst, seed: number): ScratchWorkspaceAst {
  const nextBlocks: Record<string, ScratchBlockNode> = { ...ast.blocks };
  for (const [id, block] of Object.entries(nextBlocks)) {
    if (block.kind === 'hat_workflow_entry' || block.kind === 'sampler_single_pass') {
      nextBlocks[id] = {
        ...block,
        params: {
          ...block.params,
          seed,
        },
      };
    }
  }
  return {
    ...ast,
    blocks: nextBlocks,
    updatedAt: new Date().toISOString(),
  };
}

export function computeTotalStepsFromPrompt(
  prompt: ComfyPromptGraph,
  arch: ScratchWorkspaceAst['blocks'][string]['arch'],
  tier: HardwareTierId,
): number {
  let total = 0;
  for (const node of Object.values(prompt)) {
    if (node.class_type === 'KSampler' || node.class_type === 'KSamplerAdvanced') {
      const steps = Number(node.inputs.steps ?? 0);
      if (Number.isFinite(steps) && steps > 0) {
        total += Math.trunc(steps);
      }
    }
  }
  if (total > 0) return total;
  return resolveArchSamplingDefaults(arch, tier).steps;
}
