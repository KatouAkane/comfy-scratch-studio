import { expandCustomMacroGroups } from '../../compiler/macro-expander.js';
import { collectActiveWorkflowTopology } from '../../compiler/guardrails.js';
import type { HealthSnapshotPayload, ScratchWorkspaceAst } from '../../shared/index.js';

export function computeWorkspaceVramLedger(workspace: ScratchWorkspaceAst,
  health: Partial<HealthSnapshotPayload> & {vramTotalBytes?: number; pagefileTotalBytes?: number} = {}) {
  const t = collectActiveWorkflowTopology(expandCustomMacroGroups(workspace).workspace);
  const wan = t.activeBlocks.find(b => b.kind === 'video_motion_i2v' && b.params.engineMode === 'wan_i2v');
  const model = t.modelLoaders[0]?.params;
  const name = String(wan?.params.videoModelName ?? model?.unetName ?? model?.ckptName ?? '');
  const sdxl = !wan && t.arch === 'illustrious';
  const q4 = /\.gguf$/i.test(name) && !/q[568]/i.test(name);
  const fp8 = /fp8/i.test(String(model?.weightDtype)) || /fp8/i.test(name);
  const precision = q4 ? 'GGUF Q4' : /gguf/i.test(name) ? 'GGUF' : fp8 ? 'FP8' : 'FP16';
  // Estimate weight residency separately from the tiled working set. Components can be unloaded.
  const base = (wan ? 14 : sdxl ? 2.6 : t.arch === 'flux' ? 12 : 12.53)
    * (q4 ? .56 : precision === 'GGUF' ? .8 : fp8 ? 1 : 2);
  const encoder = sdxl ? 1.6 : wan ? 6.7 : t.arch === 'flux'
    ? (/gguf/i.test(String(model?.clipName2)) ? 2.9 : 5.1) : (/gguf/i.test(String(model?.clipName)) ? 2.6 : 4.9);
  const extras = t.loraBlocks.filter(b=>b.params.loraName).length * .25 + t.controlNetBlocks.length * 2.5
    + t.activeBlocks.filter(b=>b.kind==='reference_character_lock' && sdxl && b.params.engineMode!=='native_latent_guide').length * 1.7;
  const decode = wan ? 2 + Number(wan.params.frameCount ?? 33) / 32 : .85;
  const segments = { '模型':base, [sdxl ? 'CLIP' : t.arch==='krea2' && !wan ? 'Qwen3VL' : 'T5']:encoder,
    '附加':extras, [wan ? '时序解码' : '分块解码']:decode };
  const total = base + encoder + extras + decode;
  const bytes = health.remoteCompute?.connected ? health.remoteCompute.vramTotalBytes : health.vramTotalBytes;
  const capacity = bytes ? bytes / 2**30 : 15.92;
  const pagefile = health.pagefileTotalBytes === undefined ? 8.7 : health.pagefileTotalBytes / 2**30;
  const status = total <= capacity * .92 ? 'safe' : base + extras + decode > capacity || total > capacity + pagefile
    ? 'tight' : 'swap_managed';
  return { segments, total, capacity, pagefile, precision, status };
}
