import path from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { buildPresetWorkspaceAst } from '../compiler/index.js';
import { exportCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { portableWorkspace, injectSanitizedScratchAstIntoPng } from '../compiler/png-ast-codec.js';
import { insertBlockAfter } from '../client/store/workspace-ops.js';
import { readFileWithinRealRoot, sniffSafeRasterImage, writeFileAtomicallyWithinRealRoot } from './network-security.js';
import { extractGalleryAssetFilenameFromUrl, type GalleryLibrary } from './gallery-library.js';
import type { ScratchWorkspaceAst } from '../shared/types.js';

type Args = Record<string, unknown>;
const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\.|$)/i;
function validate(p: string) {
  if (!p || /[\x00-\x1f\x7f]|^[\\/]{2}/.test(p) || p.replace(/^[a-z]:[\\/]/i, '').split(/[\\/]/).some(s =>
    reserved.test(s) || s === '..' || (s !== '.' && /[. ]$/.test(s)) || s.includes(':') || /^\.(gemini|dsh)$/i.test(s))) throw Error('拒绝危险路径');
}
async function directory(p: string) {
  validate(p);
  if (!path.isAbsolute(p)) throw Error('需要本地绝对路径');
  const root = path.parse(p).root;
  let cur = root;
  for (const part of path.relative(root, p).split(path.sep)) {
    cur = path.join(cur, part);
    if (!(await lstat(cur)).isDirectory()) throw Error('拒绝目录联接或非目录');
  }
  if (path.relative(p, await realpath(p))) throw Error('路径重定向');
  return cur;
}
export function slug(value: unknown) {
  const s = String(value ?? '');
  if (!/^[\p{L}\p{N}_-]{1,96}$/u.test(s) || reserved.test(s)) throw Error('非法文件名');
  return s;
}
const tags = (v: unknown): string[] => Array.isArray(v) ? v.flatMap(t => typeof t === 'string' ? [t] : []) : typeof v === 'string' ? [v] : [];
interface Character {
  index?: number; id: string; name_zh: string; name_en: string; immutable_identity_tags: string[];
  outfits?: Record<string, unknown>; locked_ref_image?: string;
}
export async function importCharacterCard(a: Args, shared: string, signal?: AbortSignal) {
  const file = String(a.characterCardPath ?? a.visualDnaPath ?? '');
  validate(file);
  if (!/\.json$/i.test(file)) throw Error('需要 JSON');
  const dir = await directory(path.dirname(file));
  const read = await readFileWithinRealRoot(dir, file, { maxBytes: 2097152 });
  if (!read) throw Error('未找到视觉设定');
  const dna = JSON.parse(read.bytes.toString());
  const legacy = !!dna.art_direction;
  if (!legacy && dna.schemaVersion !== undefined && dna.schemaVersion !== 1) throw Error('角色卡版本无效');
  const records = dna.characters ?? [dna];
  if (!Array.isArray(records)) throw Error('角色列表无效');
  const chars: Character[] = records.map((c,i) => {
    if (legacy) return c;
    if (typeof c.name !== 'string' || !c.name.trim() || !tags(c.identityTags).length) throw Error('需要角色名称和身份特征');
    return { id:c.id ?? c.name, name_zh:c.name, immutable_identity_tags:tags(c.identityTags),
      outfits:c.outfits, locked_ref_image:c.referenceImage, index:i };
  }).filter(c => !a.characterIds || tags(a.characterIds).includes(c.id));
  if (!chars.length || chars.length > 24) throw Error('角色数量越界');
  const regional = a.combineMultiCharacterRegional !== false && [2, 3].includes(chars.length);
  const workspaces: ScratchWorkspaceAst[] = [];
  for (const group of regional ? [chars] : chars.map(c => [c])) {
    const cards = !legacy && dna.characters ? group.map(c => records[c.index!]) : [];
    const globalTags = (key:string) => [dna,...cards].flatMap(c => tags(c[key]));
    const art = dna.art_direction ?? { primary_engine:cards[0]?.engine ?? dna.engine,
      global_quality_tags:globalTags('qualityTags'), bunko_mono_style_tags:globalTags('styleTags'), negative_tags:globalTags('negativeTags') };
    const props = [dna,...cards].flatMap(c => c.signature_props ?? c.props ?? [])
      .filter((p: Args) => (!legacy && !a.propIds) || tags(a.propIds).includes(String(p.id)))
      .flatMap((p: Args) => tags(p.visual_tags ?? p.visualTags ?? p.tags));
    const krea = art.primary_engine === 'krea2' || art.primary_engine === 'flux';
    const base = buildPresetWorkspaceAst(krea ? 'break_dimension_cinema_lighting' : 'delicate_brush_anime_wallpaper', { gateMode: 'review_first' });
    const subjects = group.map(c => {
      const outfit = c.outfits?.[String(a.outfitKey ?? 'default')];
      return [...tags(c.immutable_identity_tags), ...tags(outfit), ...tags((outfit as Args)?.tags), ...tags((outfit as Args)?.visual_tags)].join(', ');
    });
    const pos = [...tags(art.global_quality_tags), ...tags(art.bunko_mono_style_tags), ...props, ...regional ? [] : subjects];
    const neg = [...tags(art.negative_tags), 'text', 'watermark', 'signature', 'kanji', 'hanzi', 'letters', 'logo', 'typography'];
    const blocks = { ...base.blocks };
    for (const [id, words] of [['prompt_pos_1', pos], ['prompt_neg_1', neg]] as const) {
      const b = blocks[id];
      if (b) blocks[id] = { ...b, params: { ...b.params, text: words.join(', '), tags: words } };
    }
    if (krea) {
      const b = blocks.prompt_pos_1!;
      blocks.prompt_pos_1 = { ...b, params: { ...b.params, text: pos.join(', ') + '. Avoid: ' + neg.join(', ') } };
    }
    if(!legacy && !dna.characters && dna.schemaVersion===1 && dna.views && dna.paletteHex) {
      const b=blocks.prompt_pos_1!;
      blocks[b.id]={...b,params:{...b.params,identityTags:tags(dna.identityTags),paletteHex:tags(dna.paletteHex),
        sheetViews:tags(dna.views),characterId:String(dna.id??dna.name)}};
    }
    let ws: ScratchWorkspaceAst = { ...base, blocks, title: group.map(c => c.name_zh || c.name_en || c.id).join(' / ') };
    if (art.primary_engine === 'flux') {
      const result = insertBlockAfter(ws,'model_flux_loader',ws.rootHatId);
      if (!result.ok) throw Error(result.check.reasonZh);
      ws = result.ast;
    }
    for (const c of group) {
      const ref = c.locked_ref_image;
      if (!ref) continue;
      validate(ref);
      const roots = [dir];
      if (legacy && (['config', 'metadata', 'assets', 'planning', 'data', 'bible'].includes(path.basename(dir).toLowerCase()) || path.basename(path.dirname(dir)) === dna.book_id))
        roots.push(path.dirname(dir));
      let bytes: Buffer | undefined;
      for (const root of roots) {
        const abs = path.resolve(root, ref);
        if (path.relative(root, abs).startsWith('..')) continue;
        bytes = (await readFileWithinRealRoot(root, abs, { maxBytes: 32 * 1024 * 1024, allowedExtensions: ['.png', '.jpg', '.jpeg', '.webp'] }))?.bytes;
        if (bytes) break;
      }
      const type = bytes && sniffSafeRasterImage(bytes);
      if (!bytes || !type) throw Error('角色参考图无效');
      const imagePath = 'char_ref_' + randomUUID() + '.' + type.mime.slice(6);
      signal?.throwIfAborted();
      await writeFileAtomicallyWithinRealRoot({ rootDir: shared, targetPath: path.join(shared, 'input', imagePath), data: bytes });
      const r = insertBlockAfter(ws, 'reference_character_lock', 'prompt_pos_1', { params: { imagePath, weight: 0.72, identityTags: tags(c.immutable_identity_tags) } });
      if (!r.ok) throw Error(r.check.reasonZh);
      ws = r.ast;
    }
    if (regional) {
      const r = insertBlockAfter(ws, 'regional_multi_subject', 'prompt_pos_1', {
        params: {
          layoutMode: group.length === 2 ? 'left_right' : 'left_center_right', region1Prompt: subjects[0]!, region2Prompt: subjects[1]!, region3Prompt: subjects[2] ?? ''
        }
      });
      if (!r.ok) throw Error(r.check.reasonZh);
      ws = r.ast;
    }
    workspaces.push(ws);
  }
  return workspaces;
}

async function projectDirectory(value:unknown) {
  const rootDir = await directory(String(value ?? ''));
  const inside = (dir: string) => { const rel = path.relative(dir, rootDir); return !rel.startsWith('..') && !path.isAbsolute(rel); };
  if (rootDir === path.parse(rootDir).root || [process.cwd(), process.env.SystemRoot, process.env.ProgramFiles, process.env.ProgramData].some(p => p && inside(p)) ||
    /(^|[\\/])(windows|program files( \(x86\))?|dsh-plugin-comfy-scratch|etc|usr|sys|proc|dev|boot|bin)([\\/]|$)/i.test(rootDir)) throw Error('禁止写入受保护目录');
  return rootDir;
}

export async function readWorkshopInput(value:unknown,audio:boolean) {
  const file=String(value);
  validate(file);
  const root=await directory(path.dirname(file));
  const result=await readFileWithinRealRoot(root,file,{
    maxBytes:(audio?64:2)*1024*1024, allowedExtensions:audio?['.mp3','.wav']:['.json']
  });
  if(!result) throw Error('未找到节拍文件');
  return result.bytes;
}

export async function workshopWriter(a:Args,shared:string,signal?:AbortSignal) {
  const custom=a.targetProjectDir!==undefined;
  const rootDir=custom?await projectDirectory(a.targetProjectDir):await directory(shared);
  const files:string[]=[];
  return {files,slug:slug(a.shotSlug??'studio'),async write(name:string,data:Buffer|string){
    signal?.throwIfAborted();
    const targetPath=path.join(rootDir,custom?'':'exports',name);
    files.push((await writeFileAtomicallyWithinRealRoot({rootDir,targetPath,data})).canonicalPath);
  }};
}

export async function exportProjectAsset(a: Args, gallery: GalleryLibrary, signal?: AbortSignal) {
  const rootDir = await projectDirectory(a.targetProjectDir);
  const shot = slug(a.shotSlug ?? a.shotCode ?? a.entryId);
  const entry = await gallery.getEntryRecipe(String(a.entryId ?? ''));
  const filename = extractGalleryAssetFilenameFromUrl(entry?.imageUrls[0]);
  const asset = filename && await gallery.readGalleryAsset(filename);
  if (!entry || !asset || !['image/png', 'image/webp'].includes(asset.mime)) throw Error('未找到 PNG/WebP 原图');
  const ext = asset.mime.slice(6);
  const files: string[] = [];
  async function write(rel: string, data: Buffer | string) {
    signal?.throwIfAborted();
    files.push((await writeFileAtomicallyWithinRealRoot({ rootDir, targetPath: path.join(rootDir, rel), data })).canonicalPath);
  }
  const target = a.targetPreset ?? a.targetPlugin ?? 'generic_project';
  if (target === 'generic_project') {
    const prefix = (a.subfolderSlug ? slug(a.subfolderSlug)+'/' : '') + shot;
    const recipe = exportCsrecipeJson(entry.workspaceSnapshot);
    await write(prefix+'.'+ext, ext === 'png' ? injectSanitizedScratchAstIntoPng(asset.bytes,entry.workspaceSnapshot) : asset.bytes);
    await write(prefix+'.csrecipe.json',recipe);
  } else if (target === 'illustrated_book' || target === 'bunko_illustrator') {
    const prefix = 'assets/illust/' + slug(a.volumeSlug || 'vol01') + '/' + shot;
    const recipe = JSON.stringify(portableWorkspace(entry.workspaceSnapshot));
    await write(prefix + '.' + ext, ext === 'png' ? injectSanitizedScratchAstIntoPng(asset.bytes, JSON.parse(recipe)) : asset.bytes);
    await write(prefix + '_scratch_recipe.json', recipe);
  } else if (target === 'video_storyboard' || target === 'flow_video_director') {
    const { seed, arch, tier, positivePromptPreview } = entry;
    const { width, height } = asset;
    await write('input/' + shot + '_clean_base.' + ext, asset.bytes);
    if (ext === 'webp' && asset.bytes.includes(Buffer.from('ANIM'))) await write('inbox/' + shot + '_motion_preview.webp', asset.bytes);
    await write('inbox/' + shot + '_scratch_meta.json', JSON.stringify({ seed, arch, tier, width, height, positivePromptPreview }));
  } else throw Error('未知目录预设');
  return { ok: true, files };
}

export { importCharacterCard as importBunkoVisualDna, exportProjectAsset as exportEcosystemAsset };
