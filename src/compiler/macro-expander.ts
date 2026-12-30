import { BLOCK_CATALOG, type CustomMacroRecord, type MacroKnobSpec, type CompileDiagnostic,
  type ScratchBlockNode as Block, type ScratchWorkspaceAst as Workspace } from '../shared/index.js';

export const MAX_MACRO_EXPANSION_DEPTH = 3;
export const MAX_EXPANDED_WORKSPACE_BLOCKS = 64;
type Payload = Pick<CustomMacroRecord, 'arch' | 'innerBlocks' | 'exposedKnobs'>;
type Selection = Pick<MacroKnobSpec, 'paramKey' | 'targetInnerBlockId'> & Partial<MacroKnobSpec>;
const scalar = (v: unknown): v is MacroKnobSpec['defaultValue'] =>
  typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v);
const key = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && v.length <= 512 &&
  !Object.hasOwn(Object.prototype, v) && v !== 'prototype';
const middle = (b: Block) => b.kind !== 'hat_workflow_entry' && b.kind !== 'image_output_stage';
const object = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v);

export function validBlock(b: Block) {
  return b && key(b.id) && typeof b.kind === 'string' && Object.hasOwn(BLOCK_CATALOG, b.kind) &&
    b.category === BLOCK_CATALOG[b.kind].category && ['universal','krea2','illustrious','flux'].includes(b.arch) &&
    (b.disabled === undefined || typeof b.disabled === 'boolean') &&
    (b.collapsed === undefined || typeof b.collapsed === 'boolean') &&
    (!b.nextId || key(b.nextId)) && object(b.inputs) && object(b.params) &&
    Object.values(b.inputs).every(v => v === undefined || key(v)) &&
    Object.entries(b.params).every(([k,v]) => key(k) && (scalar(v) ||
      (Array.isArray(v) && v.every(x => typeof x === 'string'))));
}

export function knobCandidates(blocks: readonly Block[]): MacroKnobSpec[] {
  const priority = ['text','weight','steps','strengthModel','denoise','cfg','width','height'];
  return blocks.flatMap(b => Object.entries(b.params).flatMap(([paramKey, defaultValue]) => {
    if (!scalar(defaultValue) || (b.kind === 'macro_custom_group' && !paramKey.startsWith('knob__')) ||
        /token|secret|fingerprint|session|password/i.test(paramKey)) return [];
    return [{ targetInnerBlockId: b.id, paramKey, knobId: b.id + '_' + paramKey,
      labelZh: BLOCK_CATALOG[b.kind].titleZh + ' · ' + paramKey,
      valueType: typeof defaultValue as MacroKnobSpec['valueType'], defaultValue }];
  })).sort((a,b) => (priority.indexOf(a.paramKey)+1 || 99) - (priority.indexOf(b.paramKey)+1 || 99));
}

export function readMacroPayload(b: Block): Payload {
  const raw = b.params.macroPayloadJson;
  if (!key(b.params.macroId) || typeof raw !== 'string' || raw.length > 524288) throw Error('组合积木快照无效');
  const p: Payload = JSON.parse(raw);
  const { innerBlocks: list, exposedKnobs: knobs } = p;
  if (!['universal','krea2','illustrious','flux'].includes(p.arch) ||
      !Array.isArray(list) || list.length < 2 || list.length > 16 ||
      !list.every(x => validBlock(x) && middle(x)) || new Set(list.map(x => x.id)).size !== list.length ||
      !Array.isArray(knobs) || !knobs.length || knobs.length > 4 ||
      new Set(knobs.map(k => k.knobId)).size !== knobs.length) throw Error('组合积木内容不合法');
  for (const k of p.exposedKnobs) {
    const target = list.find(x => x.id === k.targetInnerBlockId);
    const value = b.params['knob__'+k.knobId];
    if (!target || !key(k.knobId) || !key(k.paramKey) || !key(k.labelZh) ||
        (target.kind === 'macro_custom_group' && !k.paramKey.startsWith('knob__')) ||
        !Object.hasOwn(target.params,k.paramKey) || typeof target.params[k.paramKey] !== k.valueType ||
        !scalar(k.defaultValue) || typeof k.defaultValue !== k.valueType ||
        (value !== undefined && (!scalar(value) || typeof value !== k.valueType))) throw Error('旋钮绑定无效');
  }
  return p;
}

function remap(b: Block, ids: Map<string,string>, depth=0): Block {
  if (depth>MAX_MACRO_EXPANSION_DEPTH) throw Error('组合积木嵌套过深');
  if (b.kind==='macro_custom_group' && [...ids].some(([from,to])=>from!==to)) {
    const payload=readMacroPayload(b);
    const outer=new Map(ids);
    for(const inner of payload.innerBlocks) outer.delete(inner.id);
    const innerBlocks=payload.innerBlocks.map(x=>remap(x,outer,depth+1));
    b={...b,params:{...b.params,macroPayloadJson:JSON.stringify({...payload,innerBlocks})}};
  }
  function resolve(v:string) {
    if (ids.has(v)) return ids.get(v);
    // Nested groups expose qualified ports. Remap the outermost matching owner.
    for (const [id,next] of ids) if (v.startsWith(id+'__')) return next+v.slice(id.length);
    return v;
  }
  return { ...b, inputs: Object.fromEntries(Object.entries(b.inputs).map(([k,v]) => [k, v && resolve(v)])) };
}

// Rewire both stack edges and reporter ports. A packed port retains its qualified inner ID.
function splice(ast: Workspace, remove: Block[], add: Block[], ports: Map<string,string>): Workspace {
  const blocks = { ...ast.blocks };
  const first = remove[0]!.id;
  for (const b of remove) delete blocks[b.id];
  for (const b of Object.values(blocks)) {
    const updated = remap(b, ports);
    blocks[b.id] = b.nextId === first ? { ...updated, nextId: add[0]!.id } : updated;
  }
  add.forEach((b,i) => {
    if (!key(b.id) || Object.hasOwn(blocks,b.id)) throw Error('组合积木 ID 冲突');
    blocks[b.id] = { ...b, nextId: add[i+1]?.id ?? remove.at(-1)!.nextId };
  });
  return { ...ast, blocks, detachedRootIds: ast.detachedRootIds.map(id => id === first ? add[0]!.id : id) };
}

function inline(ast: Workspace, b: Block, restore: boolean) {
  const p = readMacroPayload(b);
  const ids = new Map(p.innerBlocks.map(x => [x.id, restore && !Object.hasOwn(ast.blocks,x.id) ? x.id : b.id+'__'+x.id]));
  const ports = new Map<string,string>();
  const add = p.innerBlocks.map(x => {
    const params = { ...x.params };
    for (const k of p.exposedKnobs) if (k.targetInnerBlockId === x.id) {
      const value = b.params['knob__'+k.knobId] ?? k.defaultValue;
      params[k.paramKey] = value;
      if (k.paramKey==='text' && x.arch==='illustrious' && typeof value==='string' && value!==x.params.text)
        params.tags = value.split(',').map(t=>t.trim()).filter(Boolean);
    }
    const id = ids.get(x.id)!;
    ports.set(b.id+'__'+x.id,id);
    return { ...remap({...x,params},ids), id, ...(b.disabled && { disabled:true }) };
  });
  return { ast: splice(ast,[b],add,ports), add };
}

export function expandCustomMacroGroups(ast: Workspace) {
  const expandedBlockOwnerMap: Record<string,string> = Object.create(null);
  const diagnostics: CompileDiagnostic[] = [];
  const activeMacroChain = new Set<string>();
  let workspace = ast;
  function expand(b: Block, owner: string) {
    const id = String(b.params.macroId);
    if (activeMacroChain.has(id) || activeMacroChain.size >= MAX_MACRO_EXPANSION_DEPTH)
      throw Error('组合积木循环引用或超过三层');
    activeMacroChain.add(id);
    const result = inline(workspace,b,false);
    workspace = result.ast;
    if (Object.keys(workspace.blocks).length > MAX_EXPANDED_WORKSPACE_BLOCKS) throw Error('展开超过 64 块');
    for (const x of result.add) {
      if (x.kind === 'macro_custom_group') expand(workspace.blocks[x.id]!, owner);
      else expandedBlockOwnerMap[x.id] = owner;
    }
    activeMacroChain.delete(id);
  }
  for (const b of Object.values(ast.blocks)) if (b.kind === 'macro_custom_group') {
    try { expand(workspace.blocks[b.id]!, b.id); }
    catch {
      diagnostics.push({ severity:'BLOCK', code:'E_MACRO_EXPANSION_UNSAFE', blockId:b.id,
        messageZh:'组合积木快照不合法、存在环路或超出展开限制。', remediationZh:'请重新打包，最多嵌套 3 层、展开 64 块。' });
      workspace = ast;
      break;
    }
  }
  return { workspace, expandedBlockOwnerMap, diagnostics };
}

export function unpackMacroGroupInWorkspace(ast: Workspace, macroBlockId: string) {
  const b = ast.blocks[macroBlockId];
  if (b?.kind !== 'macro_custom_group' || expandCustomMacroGroups(ast).diagnostics.length) throw Error('无法拆开组合积木');
  return inline(ast,b,true).ast;
}

export function macroInstance(record: CustomMacroRecord, id: string): Block {
  const { macroId, labelZh, summaryZh, arch, innerBlocks, exposedKnobs } = record;
  return { id, kind:'macro_custom_group', arch:'universal', category:'preset_hat', inputs:{},
    params:{ macroId,labelZh,summaryZh,macroPayloadJson:JSON.stringify({arch,innerBlocks,exposedKnobs}),
      ...Object.fromEntries(exposedKnobs.map(k => ['knob__'+k.knobId,k.defaultValue])) } };
}

export function packContiguousBlocksIntoMacro(ast: Workspace, options: {
  blockIds: readonly string[]; labelZh: string; summaryZh?: string; macroId?: string;
  exposedKnobs?: readonly Selection[];
}) {
  const ids = new Set(options.blockIds);
  const selected: Block[] = [];
  const seen = new Set<string>();
  let b = ast.blocks[ast.rootHatId];
  while (b && !seen.has(b.id)) {
    seen.add(b.id);
    if (ids.has(b.id)) selected.push(b);
    else if (selected.length) break;
    b = ast.blocks[b.nextId ?? ''];
  }
  if (ids.size !== options.blockIds.length || selected.length !== ids.size || ids.size < 2 || ids.size > 16 ||
      !selected.every(middle)) throw Error('请选择主链上连续的 2~16 块中间积木');
  const candidates = knobCandidates(selected);
  const requested = options.exposedKnobs?.length ? options.exposedKnobs : candidates.slice(0,2);
  if (!requested.length || requested.length > 4) throw Error('请精选 1~4 个核心旋钮');
  const exposedKnobs = requested.map(k => {
    const c = candidates.find(x => x.targetInnerBlockId === k.targetInnerBlockId && x.paramKey === k.paramKey);
    if (!c) throw Error('旋钮参数不存在');
    return { ...c, knobId:k.knobId || c.knobId, labelZh:k.labelZh || c.labelZh,
      ...Object.fromEntries(['min','max','step'].filter(n=>Number.isFinite(k[n as keyof Selection])).map(n=>[n,k[n as keyof Selection]])) };
  });
  if (!key(options.labelZh)) throw Error('请填写组合名称');
  const now = new Date().toISOString();
  const macro: CustomMacroRecord = { macroId:options.macroId ?? crypto.randomUUID(), labelZh:options.labelZh.trim(),
    summaryZh:options.summaryZh ?? '内含 '+ids.size+' 块积木', arch:ast.blocks[ast.rootHatId]!.arch,
    innerBlocks:selected, exposedKnobs, createdAt:now, updatedAt:now };
  const block = macroInstance(macro, 'macro_'+macro.macroId);
  const workspace = splice(ast,selected,[block],new Map(selected.map(x => [x.id,block.id+'__'+x.id])));
  if (expandCustomMacroGroups(workspace).diagnostics.length) throw Error('组合积木无法安全展开');
  return { workspace, macro, block };
}
