import { matchesPinnedImpactImplementation } from '../impact-pack-integrity.js';
import path from 'node:path';
import { CURATED_CUSTOM_NODE_PACK_MAP } from '../../shared/index.js';
import { readFileWithinRealRoot } from '../network-security.js';
import { VERIFIED_PACK_RECEIPT_FILENAME } from './contract.js';

export interface ImpactPackCapabilityResult {
  readonly verified: boolean;
  readonly reasonCode:
    | 'OK_PINNED_AND_SCHEMA_VERIFIED'
    | 'E_IMPACT_PROBE_UNAVAILABLE'
    | 'E_IMPACT_VERSION_UNVERIFIED'
    | 'E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED';
  readonly reasonZh: string;
}

function getMergedNodeInputs(
  objectInfo: Readonly<Record<string, unknown>>,
  nodeClass: string,
): Record<string, unknown> | null {
  const def = objectInfo[nodeClass];
  if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
  const inputDef = (def as Record<string, unknown>).input;
  if (!inputDef || typeof inputDef !== 'object' || Array.isArray(inputDef)) return null;
  const req = (inputDef as Record<string, unknown>).required;
  const opt = (inputDef as Record<string, unknown>).optional;
  return {
    ...(req && typeof req === 'object' && !Array.isArray(req) ? (req as Record<string, unknown>) : {}),
    ...(opt && typeof opt === 'object' && !Array.isArray(opt) ? (opt as Record<string, unknown>) : {}),
  };
}

function hasInputOfType(
  inputs: Record<string, unknown>,
  field: string,
  expectedType: string,
  requiredIntValue?: number,
): boolean {
  const spec = inputs[field];
  if (!Array.isArray(spec) || spec.length === 0) return false;
  if (spec[0] !== expectedType) return false;
  if (requiredIntValue !== undefined && spec.length > 1 && spec[1] && typeof spec[1] === 'object') {
    const meta = spec[1] as { min?: unknown; max?: unknown };
    if (typeof meta.min === 'number' && Number.isFinite(meta.min) && requiredIntValue < meta.min) {
      return false;
    }
    if (typeof meta.max === 'number' && Number.isFinite(meta.max) && requiredIntValue > meta.max) {
      return false;
    }
  }
  return true;
}

function hasComboOption(
  inputs: Record<string, unknown>,
  field: string,
  optionValue: string,
): boolean {
  const spec = inputs[field];
  if (!Array.isArray(spec) || !Array.isArray(spec[0])) return false;
  return (spec[0] as unknown[]).includes(optionValue);
}

/**
 * R2-25: Verifies live `/object_info` schema confirms Impact-Pack's explicit 512/64 tiled internal
 * VAE decode contract (`FaceDetailer` tiled_decode/tiled_encode/detailer_hook + `DetailerAdvancedOptionsHook`
 * vae_decode_mode='tiled', vae_encode_mode='tiled', vae_tile_size allowing 512, vae_tile_overlap allowing 64).
 */
export function verifyImpactPackObjectInfoSchema(
  objectInfo: Readonly<Record<string, unknown>> | null | undefined,
): boolean {
  if (!objectInfo || typeof objectInfo !== 'object') return false;
  if (!Object.prototype.hasOwnProperty.call(objectInfo, 'UltralyticsDetectorProvider')) {
    return false;
  }
  const faceInputs = getMergedNodeInputs(objectInfo, 'FaceDetailer');
  if (!faceInputs) return false;
  if (
    !hasInputOfType(faceInputs, 'tiled_decode', 'BOOLEAN') ||
    !hasInputOfType(faceInputs, 'tiled_encode', 'BOOLEAN') ||
    !hasInputOfType(faceInputs, 'detailer_hook', 'DETAILER_HOOK')
  ) {
    return false;
  }
  const hookInputs = getMergedNodeInputs(objectInfo, 'DetailerAdvancedOptionsHook');
  if (!hookInputs) return false;
  if (
    !hasComboOption(hookInputs, 'vae_decode_mode', 'tiled') ||
    !hasComboOption(hookInputs, 'vae_encode_mode', 'tiled') ||
    !hasInputOfType(hookInputs, 'vae_tile_size', 'INT', 512) ||
    !hasInputOfType(hookInputs, 'vae_tile_overlap', 'INT', 64)
  ) {
    return false;
  }
  return true;
}

/**
 * R2-25: Verifies `<customNodesDir>/ComfyUI-Impact-Pack/.dsh-verified-pack.json` proves the
 * installed directory matches the pinned, SHA-256-verified Impact-Pack commit (distinguishing mere
 * directory existence from a proven implementation).
 */
export async function verifyImpactPackPinnedReceipt(
  customNodesDir: string | null | undefined,
  trustedShaOverride?: string,
): Promise<boolean> {
  if (!customNodesDir || !customNodesDir.trim()) return false;
  const resolvedRoot = path.resolve(customNodesDir);
  const spec = CURATED_CUSTOM_NODE_PACK_MAP.comfyui_impact_pack;
  const receiptPath = path.join(resolvedRoot, spec.dirName, VERIFIED_PACK_RECEIPT_FILENAME);
  try {
    const read = await readFileWithinRealRoot(resolvedRoot, receiptPath, { maxBytes: 32 * 1024 });
    if (!read) return false;
    const parsed = JSON.parse(read.bytes.toString('utf8')) as {
      schemaVersion?: unknown;
      nodeId?: unknown;
      pinnedCommit?: unknown;
      trustedArchiveSha256?: unknown;
    };
    const expectedSha = (trustedShaOverride ?? spec.trustedArchiveSha256 ?? '')
      .trim()
      .toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedSha)) return false;
    return (
      Boolean(parsed && typeof parsed === 'object') &&
      parsed.schemaVersion === 1 &&
      parsed.nodeId === 'comfyui_impact_pack' &&
      parsed.pinnedCommit === spec.pinnedCommit &&
      typeof parsed.trustedArchiveSha256 === 'string' &&
      parsed.trustedArchiveSha256.trim().toLowerCase() === expectedSha &&
      await matchesPinnedImpactImplementation(resolvedRoot)
    );
  } catch {
    return false;
  }
}

export function hasPinnedImpactModuleOrigin(info: Readonly<Record<string, unknown>>): boolean {
  return ['FaceDetailer', 'DetailerAdvancedOptionsHook'].every((name) => {
    const definition = info[name] as { python_module?: unknown } | undefined;
    return definition?.python_module === 'custom_nodes.ComfyUI-Impact-Pack';
  });
}

export async function verifyImpactPackDecodeCapability(params: {
  readonly objectInfo: Readonly<Record<string, unknown>> | null | undefined;
  readonly probeAvailable: boolean;
  readonly simulatorMode: 'disabled' | 'rx9070xt_twin';
  readonly customNodesDir?: string | null;
  readonly isExternalUnmanaged?: boolean;
  readonly pinnedAtManagedStart?: boolean;
  readonly trustedShaOverride?: string;
}): Promise<ImpactPackCapabilityResult> {
  if (!params.probeAvailable || !params.objectInfo) {
    return {
      verified: false,
      reasonCode: 'E_IMPACT_PROBE_UNAVAILABLE',
      reasonZh:
        '安全阻断（E_IMPACT_PROBE_UNAVAILABLE）：无法探测 ComfyUI /object_info 以核验 Impact-Pack 的 512/64 分块解码能力，已阻断提交 FaceDetailer（请切换为受控原生 512 精修或零采样超分）。',
    };
  }
  if (!verifyImpactPackObjectInfoSchema(params.objectInfo)) {
    return {
      verified: false,
      reasonCode: 'E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED',
      reasonZh:
        '安全阻断（E_IMPACT_SCHEMA_CAPABILITY_UNCONFIRMED）：后端同名 FaceDetailer / DetailerAdvancedOptionsHook 节点未证实支持 tiled_decode + 512/64 分块参数，已阻断提交 FaceDetailer（请改走受控原生节点组合）。',
    };
  }
  if (params.simulatorMode !== 'rx9070xt_twin') {
    if (params.isExternalUnmanaged) {
      return {
        verified: false,
        reasonCode: 'E_IMPACT_VERSION_UNVERIFIED',
        reasonZh:
          '安全阻断（E_IMPACT_VERSION_UNVERIFIED）：外部非托管 ComfyUI 实例无法证实 ComfyUI-Impact-Pack 为已核验的固定安全版本，已阻断提交 FaceDetailer（请改走受控原生节点组合）。',
      };
    }
    const samePack = hasPinnedImpactModuleOrigin(params.objectInfo);
    const receiptOk = samePack && params.pinnedAtManagedStart === true && await verifyImpactPackPinnedReceipt(
      params.customNodesDir,
      params.trustedShaOverride,
    );
    if (!receiptOk) {
      return {
        verified: false,
        reasonCode: 'E_IMPACT_VERSION_UNVERIFIED',
        reasonZh:
          '安全阻断（E_IMPACT_VERSION_UNVERIFIED）：检测到 ComfyUI-Impact-Pack 目录存在但缺少有效的固定版本核验凭证（版本未知或未经 SHA-256 校验安装），已阻断提交 FaceDetailer（请通过扩展管家重新安装固定版本或改走受控原生节点）。',
      };
    }
  }
  return {
    verified: true,
    reasonCode: 'OK_PINNED_AND_SCHEMA_VERIFIED',
    reasonZh: '已证实固定版本 Impact-Pack 支持显式 512/64 分块内部 VAE 解码契约。',
  };
}
