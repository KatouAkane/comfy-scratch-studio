import { NOOB_IPA, usesMark1 } from '../shared/creative-nodes.js';
import { randomUUID } from 'node:crypto';
import { CURATED_BASE_MODEL_PACKS, isBootstrapModelPackId, isCuratedCustomNodeId,
  type CuratedCustomNodeId, type CustomMacroRecord, type ScratchWorkspaceAst } from '../shared/index.js';
import { sniffSafeRasterImage } from '../host/network-security.js';
import { portableWorkspace } from './png-ast-codec.js';
import { expandCustomMacroGroups, readMacroPayload, validBlock } from './macro-expander.js';
import { collectActiveWorkflowTopology } from './guardrails.js';
import { compileWorkspaceAst } from './compile.js';
import { findBunkoDualKeyframeMotion } from './bunko-dual-keyframes.js';
import { expandWorkspaceMacros, isHardwareTierId } from './presets.js';

const limit = 512 * 1024;
function assert(ok: unknown): asserts ok {
  if (!ok) throw Error('配方格式、大小或缩略图无效');
}
function thumbnail(url?: string) {
  if (url === undefined) return;
  assert(typeof url === 'string' && url.length < 88000);
  const match = /^data:(image\/(?:png|webp));base64,([a-zA-Z0-9+/]+={0,2})$/.exec(url);
  assert(match);
  const data = Buffer.from(match[2]!,'base64');
  assert(data.length <= 65536 && data.toString('base64') === match[2] && sniffSafeRasterImage(data)?.mime === match[1]);
}

export function recipeDependencies(ast: ScratchWorkspaceAst) {
  const result = expandCustomMacroGroups(ast);
  assert(!result.diagnostics.length);
  const topology = collectActiveWorkflowTopology(expandWorkspaceMacros(result.workspace));
  const xl = topology.modelLoaders.find(b => b.kind === 'model_illustrious_loader');
  const nodes = new Set<CuratedCustomNodeId>();
  const weights = new Set<string>();
  const loras = new Set<string>();
  const keyframes = findBunkoDualKeyframeMotion(ast);
  // The compatibility base block supplies a valid editor stack, not a second model to load.
  for (const {kind,params:p} of keyframes ? [keyframes] : topology.activeBlocks) {
    for (const [key,value] of Object.entries(p)) {
      if (typeof value !== 'string' || !/(?:Name[12]?|File)$/i.test(key) || !value) continue;
      if (key === 'loraName') loras.add(value.split(/[\\/]/).pop()!);
      else weights.add(value.split(/[\\/]/).pop()!.toLowerCase());
      if (/\.gguf$/i.test(value)) nodes.add('comfyui_gguf');
    }
    if (kind === 'reference_character_lock' && topology.arch === 'illustrious' && p.engineMode!=='native_latent_guide') {
      nodes.add('comfyui_ipadapter_plus');
      // Match the compiler's implicit projection. The generic ViT-H pack cannot
      // satisfy a MARK1 + bigG reference; its files should not be recommended.
      if (!p.ipadapterFile) weights.add(xl && usesMark1(xl.params, p)
        ? NOOB_IPA.toLowerCase() : 'ip-adapter-plus-face_sdxl_vit-h.safetensors');
    }
    if (kind === 'detailer_face_refine' && p.engineMode === 'impact_pack_yolo') nodes.add('comfyui_impact_pack');
    if (kind === 'controlnet_guidance' && ['openpose_dw','depth_anything_v2','lineart_anime'].includes(String(p.preprocessor)))
      nodes.add('comfyui_controlnet_aux');
  }
  const packs = CURATED_BASE_MODEL_PACKS.filter(pack => pack.files.some(f =>
    !f.sharedAcrossPacks && weights.has(f.filename.toLowerCase())));
  for (const pack of packs) if (pack.requiresCustomNodeId) nodes.add(pack.requiresCustomNodeId);
  return { requiredModelPacks:packs.map(p => p.packId), requiredCustomNodes:[...nodes], referencedLoras:[...loras] };
}

function definitions(ws: ScratchWorkspaceAst) {
  const records = new Map<string, CustomMacroRecord>();
  function visit(blocks: readonly (typeof ws.blocks[string])[]) {
    for (const b of blocks) if (b.kind === 'macro_custom_group') {
      const { arch, innerBlocks, exposedKnobs } = readMacroPayload(b);
      const macroId = String(b.params.macroId);
      records.set(macroId, { macroId, labelZh:String(b.params.labelZh), summaryZh:String(b.params.summaryZh),
        arch, innerBlocks, exposedKnobs, createdAt:ws.updatedAt, updatedAt:ws.updatedAt });
      visit(innerBlocks);
    }
  }
  visit(Object.values(ws.blocks));
  return [...records.values()];
}

function checked(ws: ScratchWorkspaceAst) {
  assert(ws?.schemaVersion === 1 && typeof ws.workspaceId === 'string' && typeof ws.title === 'string' &&
    typeof ws.updatedAt === 'string' && typeof ws.rootHatId === 'string' &&
    Array.isArray(ws.detachedRootIds) && ws.detachedRootIds.every(id => typeof id === 'string') &&
    ws.blocks && !Array.isArray(ws.blocks) && Object.keys(ws.blocks).length <= 64 &&
    Object.entries(ws.blocks).every(([id,b]) => validBlock(b) && b.id === id) &&
    Object.hasOwn(ws.blocks,ws.rootHatId));
  findBunkoDualKeyframeMotion(ws);
  const compiled = compileWorkspaceAst(ws);
  if (!compiled.ok) throw Error(compiled.diagnostics.filter(d => d.severity === 'BLOCK').map(d => d.code+' '+d.messageZh).join('、'));
  return compiled;
}

export function exportCsrecipeJson(ast: ScratchWorkspaceAst, options: { thumbnailDataUrl?:string } = {}) {
  thumbnail(options.thumbnailDataUrl);
  checked(ast);
  const workspace = portableWorkspace(ast);
  const { arch,tier,summaryZh } = checked(workspace);
  const json = JSON.stringify({ format:'comfy-scratch-recipe', schemaVersion:1,
    metadata:{recipeId:randomUUID(),titleZh:workspace.title,summaryZh,arch,recommendedTier:tier,
      exportedAt:new Date().toISOString(),pluginVersion:'0.4.0'},
    workspace, macros:definitions(workspace), dependencies:recipeDependencies(workspace),
    thumbnailDataUrl:options.thumbnailDataUrl });
  assert(Buffer.byteLength(json) <= limit);
  return json;
}

export function importCsrecipeJson(json:string, installed: {
  installedModelPacks?: readonly string[]; installedCustomNodes?: readonly string[];
} = {}) {
  assert(typeof json === 'string' && Buffer.byteLength(json) <= limit);
  const r = JSON.parse(json);
  assert(r?.format === 'comfy-scratch-recipe' && r.schemaVersion === 1 && r.metadata && r.dependencies && Array.isArray(r.macros));
  const m = r.metadata;
  assert([m.recipeId,m.titleZh,m.summaryZh,m.exportedAt,m.pluginVersion].every(v => typeof v === 'string') &&
    ['flux','krea2','illustrious'].includes(m.arch) && isHardwareTierId(m.recommendedTier));
  const d = r.dependencies;
  assert(Array.isArray(d.requiredModelPacks) && d.requiredModelPacks.every(isBootstrapModelPackId) &&
    Array.isArray(d.requiredCustomNodes) && d.requiredCustomNodes.every(isCuratedCustomNodeId) &&
    Array.isArray(d.referencedLoras) && d.referencedLoras.every((v:unknown) => typeof v === 'string'));
  thumbnail(r.thumbnailDataUrl);
  checked(r.workspace);
  const workspace = portableWorkspace(r.workspace);
  checked(workspace);
  const macros = definitions(workspace);
  assert(r.macros.length === macros.length && r.macros.every((x:CustomMacroRecord) =>
    macros.some(y => y.macroId === x?.macroId && y.arch === x.arch && typeof x.labelZh === 'string' &&
      typeof x.summaryZh === 'string' && typeof x.createdAt === 'string' && typeof x.updatedAt === 'string' &&
      JSON.stringify(x.innerBlocks) === JSON.stringify(y.innerBlocks) && JSON.stringify(x.exposedKnobs) === JSON.stringify(y.exposedKnobs))));
  const deps = recipeDependencies(workspace);
  const dependencyReport = { ...deps,
    missingModelPacks:deps.requiredModelPacks.filter(id => !installed.installedModelPacks?.includes(id)),
    missingCustomNodes:deps.requiredCustomNodes.filter(id => !installed.installedCustomNodes?.includes(id)) };
  return { workspace, dependencyReport, macros };
}
