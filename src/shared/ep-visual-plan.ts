import { parseBeatGridJson } from './bpm-analyzer.js';

export const EP_DESCRIPTOR_MAX_BYTES = 256 * 1024;
export const EP_TAB_LIMIT = 24;
const MAX_TRACKS = 12;
const MAX_MS = 12 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const ctl = /[\u0000-\u001f\u007f]/u;

type Obj = Record<string, unknown>;
export type EpDescriptorFormat = 'cue' | 'album';
export interface EpOffset { readonly ticks: number; readonly ticksPerSecond: number; readonly unit: 'cd_frame' | 'sample_frame' }
export interface EpTrack {
  readonly title: string;
  readonly offset: EpOffset;
  readonly claimedSourceSha256?: string;
  readonly claimedPackagedSha256?: string;
}
export interface EpDescriptor {
  readonly format: EpDescriptorFormat;
  readonly title: string;
  readonly byteLength: number;
  readonly claimedCertificateSha256?: string;
  readonly tracks: readonly EpTrack[];
}

function reject(message: string): never { throw new Error(message); }
function obj(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) reject('描述必须包含对象。');
  return value as Obj;
}
function array(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) reject('描述列表超出限制或格式无效。');
  return value;
}
function word(value: unknown, max: number, empty = false): string {
  if (typeof value !== 'string' || value.length > max || ctl.test(value) || (!empty && !value.trim())) {
    reject('标题或文本字段超出限制或格式无效。');
  }
  return value;
}
function num(value: unknown, min: number, max: number, integer = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max ||
      integer && !Number.isSafeInteger(value)) reject('描述时间或数值无效。');
  return value;
}
function declaredHash(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) reject('来源摘要格式无效。');
  return value;
}
function mediaBasename(value: unknown): string {
  const name = word(value, 192);
  if (name.trim() !== name || name.startsWith('.') || name.endsWith('.') ||
      ['/', '\\', ':'].some(ch => name.includes(ch)) || !/\.(wav|wave|mp3|aiff|aif|flac)$/iu.test(name)) {
    reject('关联音频必须是安全的文件名；不会读取该音频。');
  }
  return name;
}
function offset(ticks: number, ticksPerSecond: number, unit: EpOffset['unit']): EpOffset {
  return Object.freeze({ticks, ticksPerSecond, unit});
}
function descriptor(format: EpDescriptorFormat, title: string, byteLength: number, tracks: EpTrack[], cert?: string): EpDescriptor {
  if (tracks.length < 2 || tracks.length > MAX_TRACKS) reject('请提供 2 至 12 首有序曲目。');
  if (tracks.some((track, index) => index > 0 && track.offset.ticks <= tracks[index - 1]!.offset.ticks)) {
    reject('曲目时间必须严格递增。');
  }
  return Object.freeze({format, title, byteLength, ...(cert === undefined ? {} : {claimedCertificateSha256:cert}),
    tracks:Object.freeze(tracks.map(track=>Object.freeze(track)))});
}

function cueTime(minutes: string, seconds: string, frames: string): number {
  const s = num(Number(seconds), 0, 59, true), f = num(Number(frames), 0, 74, true);
  return num((Number(minutes) * 60 + s) * 75 + f, 0, MAX_MS * 75 / 1000, true);
}
function parseCue(raw: string, bytes: number): EpDescriptor {
  let title: string | undefined, file = false;
  const tracks: {title?:string; start?:number; pregap?:number}[] = [];
  for (const original of raw.split(/\r?\n/u)) {
    const line = original.trim();
    if (line.length > 1024 || ctl.test(line.replace(/\t/gu, ' '))) reject('CUE 行超出限制或格式无效。');
    if (!line || /^REM(?:\s|$)/iu.test(line)) continue;
    const track = tracks.at(-1);
    let m: RegExpExecArray | null;
    if ((m = /^PERFORMER\s+"([^"]*)"$/iu.exec(line))) { word(m[1], 128, true); continue; }
    if ((m = /^TITLE\s+"([^"]+)"$/iu.exec(line))) {
      if (track) {
        if (track.title !== undefined) reject('CUE 曲目标题重复。');
        track.title = word(m[1], 128);
      } else {
        if (title !== undefined) reject('CUE 专辑标题重复。');
        title = word(m[1], 128);
      }
      continue;
    }
    if ((m = /^FILE\s+"([^"]+)"\s+(WAVE|MP3|AIFF|FLAC)$/iu.exec(line))) {
      if (file || track) reject('仅支持引用一个连续音频的 CUE 描述。');
      mediaBasename(m[1]); file = true; continue;
    }
    if ((m = /^TRACK\s+(\d{2})\s+AUDIO$/iu.exec(line))) {
      if (!file || tracks.length >= MAX_TRACKS || Number(m[1]) !== tracks.length + 1) reject('CUE 曲目编号无效。');
      tracks.push({}); continue;
    }
    if ((m = /^INDEX\s+(00|01)\s+(\d{2,3}):(\d{2}):(\d{2})$/iu.exec(line))) {
      if (!track || track.start !== undefined) reject('CUE 索引重复或未归属曲目。');
      const at = cueTime(m[2]!, m[3]!, m[4]!);
      if (m[1] === '00') {
        if (track.pregap !== undefined) reject('CUE 预间隔索引重复。');
        track.pregap = at;
      } else {
        if (track.pregap !== undefined && track.pregap > at) reject('CUE 预间隔晚于曲目。');
        track.start = at;
      }
      continue;
    }
    reject('CUE 含不支持的指令；预览只接受连续音频及 AUDIO 曲目。');
  }
  if (!title || !file) reject('CUE 缺少专辑标题或音频声明。');
  return descriptor('cue', title, bytes, tracks.map(track => {
    if (!track.title || track.start === undefined) reject('CUE 曲目缺少标题或 INDEX 01。');
    return {title:track.title,offset:offset(track.start, 75, 'cd_frame')};
  }));
}
function parseAlbum(raw: string, bytes: number): EpDescriptor {
  const album = obj(JSON.parse(raw));
  if (album.schema !== 'MuseWish/album/1') reject('不是支持的专辑描述版本。');
  const rate = num(album.sample_rate, 8000, 192000, true);
  const packaged = album.files_sha256 === undefined ? undefined : obj(album.files_sha256);
  const songs = array(album.tracks, MAX_TRACKS).map(value => {
    const track = obj(value);
    const name = track.file === undefined ? undefined : mediaBasename(track.file);
    const sourceSha = declaredHash(track.source_sha256);
    const packagedSha = name && packaged && Object.hasOwn(packaged,name) ? declaredHash(packaged[name]) : undefined;
    return {title:word(track.title,128), offset:offset(num(track.start_frame,0,MAX_MS*rate/1000,true),rate,'sample_frame'),
      ...(sourceSha===undefined?{}:{claimedSourceSha256:sourceSha}),
      ...(packagedSha===undefined?{}:{claimedPackagedSha256:packagedSha})};
  });
  return descriptor('album', word(album.title,128), bytes, songs, declaredHash(album.signature_sha256));
}

/** Selected descriptor bytes only. No file name, path, project ID, URL, or track authority is returned. */
export function parseEpDescriptor(bytes: Uint8Array, format: EpDescriptorFormat): EpDescriptor {
  if (!bytes.byteLength || bytes.byteLength > EP_DESCRIPTOR_MAX_BYTES) reject('描述为空或超过 256 KiB。');
  const raw = new TextDecoder('utf-8', { fatal:true }).decode(bytes);
  if (!raw.trim() || raw.includes('\0')) reject('描述为空或不是 UTF-8 文本。');
  if (format === 'cue') return parseCue(raw, bytes.byteLength);
  if (format === 'album') return parseAlbum(raw, bytes.byteLength);
  return reject('请选择 CUE 或专辑描述。');
}

export function planEpVisualTabs(input: EpDescriptor, existingTabs: number) {
  const used = num(existingTabs, 0, EP_TAB_LIMIT, true);
  if (input.tracks.length < 2 || input.tracks.length > MAX_TRACKS) reject('请提供 2 至 12 首有序曲目。');
  const count = input.tracks.length + 1, remaining = EP_TAB_LIMIT - used;
  const sharedVisual = Object.freeze({mode:'same_series' as const, authority:'none' as const});
  const rows = Object.freeze([
    Object.freeze({slot:'00',role:'ep_cover' as const,title:input.title,aspect:'1:1' as const,offset:null,sharedVisual}),
    ...input.tracks.map((track,i) => Object.freeze({slot:String(i+1).padStart(2,'0'),role:'single_cover' as const,
      title:track.title,aspect:'1:1' as const,offset:track.offset,sharedVisual})),
  ]);
  return Object.freeze({status:count<=remaining?'preview' as const:'capacity' as const,count,remaining,
    rows:count<=remaining?rows:Object.freeze([])});
}

/** Optional in-memory score clock is separate from the album/continuous-audio track offsets. */
export function readEpBeatGridEvidence(raw: string) {
  if (!raw || raw.length > EP_DESCRIPTOR_MAX_BYTES || encoder.encode(raw).byteLength > EP_DESCRIPTOR_MAX_BYTES) {
    reject('独立节拍网格超过容量上限。');
  }
  const source = obj(JSON.parse(raw)), grid = source.blueprint === undefined ? source : obj(source.blueprint);
  if (source.schema !== 'MuseWish/beat-grid/1' && grid.schema !== 'MuseWish/beat-grid/1') reject('仅支持版本 1 节拍网格。');
  for (const [key,cap] of [['beats',4096],['section_cuts',256],['bars',1024],['sections',256],
    ['words',2048],['impact_peaks_ms',4096]] as const) array(grid[key]??[],cap);
  for (const item of array(grid.sections??[],256)) {
    const section=obj(item);
    array(section.lyrics_lines??section.lyricsLines??[],48).forEach(line=>word(line,512,true));
    if (Array.isArray(section.beats)) array(section.beats,4096);
  }
  const parsed = parseBeatGridJson(raw), signature = parsed.timeSignature;
  if (!['4/4','3/4','6/8'].includes(signature) || parsed.beatsPerBar !== Number(signature[0])) reject('无效节拍网格拍号。');
  const durationMs = grid.duration_ms === undefined ? null : num(grid.duration_ms,0,MAX_MS);
  const max = durationMs ?? MAX_MS;
  const timed = (row: Obj) => {
    const start_ms=num(row.start_ms,0,max), end_ms=num(row.end_ms,start_ms,max);
    return {start_ms,end_ms};
  };
  const maybeText = <K extends string>(row:Obj,key:K,limit:number) => row[key]===undefined?{}:{[key]:word(row[key],limit,true)};
  const beats = Object.freeze(array(grid.beats??[],4096).map(item=>{
    const row=obj(item);
    return Object.freeze({bar:num(row.bar,1,100_000,true),beat:num(row.beat,1,parsed.beatsPerBar,true),
      ms:num(row.ms,0,max),...maybeText(row,'accent',32)});
  }));
  const cuts = Object.freeze(array(grid.section_cuts??[],256).map(item=>{
    const row=obj(item);
    if (row.climax!==undefined && typeof row.climax!=='boolean') reject('高潮标记无效。');
    return Object.freeze({...timed(row),...maybeText(row,'id',64),...maybeText(row,'label',128),...maybeText(row,'motion',64),
      ...(row.energy===undefined?{}:{energy:num(row.energy,0,1)}),...(row.climax===undefined?{}:{climax:row.climax})});
  }));
  const words = Object.freeze(array(grid.words??[],2048).map(item=>{
    const row=obj(item);
    return Object.freeze({...timed(row),text:word(row.text,256,true),
      ...(row.reading===undefined?{}:{reading:word(row.reading,256,true)}),...maybeText(row,'lang',32),...maybeText(row,'section',64),
      ...(row.pitch===undefined?{}:{pitch:num(row.pitch,0,127)}),
      ...(row.line===undefined?{}:{line:row.line===null?null:num(row.line,0,100_000,true)})});
  }));
  const impactPeaksMs = Object.freeze(array(grid.impact_peaks_ms??[],4096).map(value=>num(value,0,max)));
  return Object.freeze({schema:'MuseWish/beat-grid/1' as const, bpm:parsed.bpm, timeSignature:signature,
    beatsPerBar:parsed.beatsPerBar, beatUnitMs:(signature==='6/8'?30_000:60_000)/parsed.bpm,
    durationMs, beats, cuts, words, impactPeaksMs});
}
