import {
  alignBpmTimeline, parseBeatGridJson, timelineFiles, type Timeline,
} from './bpm-analyzer.js';
import type { HardwareTierId } from './types.js';

const MAX_SHOTS = 24;
const MAX_MS = 30 * 60 * 1000;
const MAX_GRID_BYTES = 256 * 1024;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_EXPORT_BYTES = 1024 * 1024;
let encoder: TextEncoder | undefined;
const utf8Length = (value: string) => (encoder ??= new TextEncoder()).encode(value).length;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const tierIds: readonly HardwareTierId[] = ['safe_720p', 'balanced_864p', 'high_1080p'];
const timeSignatures = ['4/4', '3/4', '6/8'] as const;

type Dict = Record<string, unknown>;
type FrameKey = Readonly<{ at: number; x: number; y: number; zoom: number }>;
export interface AnimaticShotSource {
  readonly tabId: string;
  readonly frameId: string;
  readonly tier: HardwareTierId;
  readonly titleZh: string;
  readonly shotCode: string;
  readonly notesZh?: string;
  readonly camera?: readonly FrameKey[];
}
export interface AnimaticProjectSource {
  readonly projectId: string;
  readonly shots: readonly AnimaticShotSource[];
  readonly audioTrackIds?: readonly string[];
}

function reject(what: string): never {
  throw new Error('D19: ' + what);
}
function dict(value: unknown): Dict {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return reject('expected object');
  return value as Dict;
}
function exact(value: unknown, keys: readonly string[]): Dict {
  const obj = dict(value);
  if (Object.keys(obj).some(key => !keys.includes(key))) reject('unknown field');
  return obj;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !idPattern.test(value)) return reject('invalid project or asset ID');
  return value;
}
function list(value: unknown, cap: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > cap) return reject('invalid list or list over budget');
  return value;
}
function finite(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    return reject('number outside range');
  }
  return value;
}
function integer(value: unknown, min: number, max: number): number {
  const n = finite(value, min, max);
  return Number.isInteger(n) ? n : reject('expected integer');
}
function display(value: unknown, budget: number): string {
  if (typeof value !== 'string' || value.length > budget || utf8Length(value) > budget ||
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u.test(value)) return reject('invalid display text');
  return value;
}
function optionalDisplay<K extends string>(from: Dict, key: K, max: number): Partial<Record<K, string>> {
  return from[key] === undefined ? {} as Partial<Record<K, string>> :
    { [key]: display(from[key], max) } as Record<K, string>;
}
function optionalNumber<K extends string>(from: Dict, key: K, min: number, max: number): Partial<Record<K, number>> {
  return from[key] === undefined ? {} as Partial<Record<K, number>> :
    { [key]: finite(from[key], min, max) } as Record<K, number>;
}
function optionalBoolean<K extends string>(from: Dict, key: K): Partial<Record<K, boolean>> {
  const v = from[key];
  if (v === undefined) return {};
  if (typeof v !== 'boolean') reject('invalid boolean');
  return { [key]: v } as Record<K, boolean>;
}
function timeBounds(row: Dict) {
  const startMs = finite(row.start_ms, 0, MAX_MS);
  const endMs = finite(row.end_ms, 0, MAX_MS);
  if (endMs <= startMs) reject('invalid event time range');
  return { startMs, endMs };
}
function cameraKeys(value?: readonly FrameKey[]): FrameKey[] {
  if (value === undefined) return [{ at: 0, x: 500, y: 500, zoom: 1000 }];
  const keys = list(value, 16).map(raw => {
    const item = exact(raw, ['at', 'x', 'y', 'zoom']);
    return { at: integer(item.at, 0, 1000), x: integer(item.x, 0, 1000),
      y: integer(item.y, 0, 1000), zoom: integer(item.zoom, 1000, 4000) };
  });
  if (!keys.length || keys[0]?.at !== 0 || (keys.length > 1 && keys.at(-1)?.at !== 1000) ||
    keys.some((key, index) => index > 0 && key.at <= keys[index - 1]!.at)) reject('invalid camera key order');
  return keys;
}

/** All camera units are per mille. No I/O, pixels, audio or wall clock is consulted. */
export function sampleAnimaticCamera(camera: readonly FrameKey[], at: number): FrameKey {
  integer(at, 0, 1000);
  if (!camera.length) return reject('empty camera');
  const index = camera.findIndex(key => key.at >= at);
  const a = index <= 0 ? camera[0]! : camera[index - 1]!;
  const b = index < 0 ? camera.at(-1)! : camera[index]!;
  const lerp = (key: 'x' | 'y' | 'zoom') => a.at === b.at ? a[key] :
    Math.round(a[key] + (b[key] - a[key]) * ((at - a.at) / (b.at - a.at)));
  // Valid single-key cameras hold; only multi-key cameras interpolate.
  return { at, x: lerp('x'), y: lerp('y'), zoom: lerp('zoom') };
}

function checkedGrid(raw: unknown) {
  const json = display(raw, MAX_GRID_BYTES);
  let source: Dict, effective: Dict;
  try {
    source = dict(JSON.parse(json));
    effective = source.blueprint === undefined ? source : dict(source.blueprint);
  } catch {
    return reject('invalid beat grid JSON');
  }
  // Bound legacy parser's projected arrays before it allocates them; D19 does not modify the legacy parser.
  for (const [key, maximum] of [
    ['sections', 256], ['beats', 4096], ['bars', 1024], ['section_cuts', 256],
    ['impact_peaks_ms', 4096], ['words', 2048],
  ] as const) {
    if (effective[key] !== undefined) list(effective[key], maximum);
  }
  for (const row of list(effective.sections ?? [], 256)) {
    const section = dict(row);
    for (const key of ['lyricsLines', 'lyrics_lines'] as const) {
      if (section[key] !== undefined) list(section[key], 48).forEach(line => display(line, 512));
    }
  }
  let grid: ReturnType<typeof parseBeatGridJson>;
  try { grid = parseBeatGridJson(json); } catch { return reject('invalid beat grid timing'); }
  const isMuse = grid.schema === 'MuseWish/beat-grid/1';
  // Use the original arrays after format check so the older compatibility parser cannot
  // silently discard malformed rows. Only explicit typed display fields are projected.
  const beatHeads = isMuse ? list(effective.beats ?? [], 4096).map(item => {
    const row = dict(item);
    return { bar: integer(row.bar, 1, 100_000), beat: integer(row.beat, 1, grid.beatsPerBar),
      atMs: finite(row.ms, 0, MAX_MS), ...optionalDisplay(row, 'accent', 32) };
  }) : [];
  const cuts = isMuse ? list(effective.section_cuts ?? [], 256).map(item => {
    const row = dict(item);
    return { ...timeBounds(row), ...optionalDisplay(row, 'id', 64), ...optionalDisplay(row, 'label', 256),
      ...optionalDisplay(row, 'motion', 64), ...optionalNumber(row, 'energy', 0, 1), ...optionalBoolean(row, 'climax') };
  }) : [];
  const words = isMuse ? list(effective.words ?? [], 2048).map(item => {
    const row = dict(item);
    return { ...timeBounds(row), text: display(row.text, 256), ...optionalDisplay(row, 'reading', 256),
      ...optionalNumber(row, 'pitch', 0, 127), ...optionalNumber(row, 'line', 0, 100_000),
      ...optionalDisplay(row, 'lang', 32), ...optionalDisplay(row, 'section', 64) };
  }) : [];
  const impacts = isMuse ? list(effective.impact_peaks_ms ?? [], 4096).map(ms => finite(ms, 0, MAX_MS)) : [];
  const durationMs = effective.duration_ms === undefined || !isMuse ? undefined : finite(effective.duration_ms, 0, MAX_MS);
  return { json, grid, durationMs, beatHeads, cuts, words, impacts };
}

/** Platform capability provenance only; never a graph, queue permit or installed asset claim. */
export function describeWanAnimaticBinding(profile: unknown, frames: unknown) {
  const request = exact(frames, ['startFrameId', 'endFrameId']);
  const startFrameId = id(request.startFrameId);
  const endFrameId = request.endFrameId === undefined ? undefined : id(request.endFrameId);
  if (profile === 'wan22-ti2v-5b') {
    return { profile, documented: 'start_only', node: 'Wan22ImageToVideoLatent', startFrameId,
      ...(endFrameId === undefined ? {} : { endFrameId }),
      state: endFrameId === undefined ? 'plan_only' : 'reject_end_frame', runnable: false } as const;
  }
  if (profile === 'wan22-i2v-a14b-flf') {
    return { profile, documented: 'first_last', node: 'WanFirstLastFrameToVideo', startFrameId,
      ...(endFrameId === undefined ? {} : { endFrameId }),
      state: endFrameId === undefined ? 'missing_end_frame' : 'blocked_by_sampler_guardrail', runnable: false } as const;
  }
  return reject('unknown Wan capability profile');
}

/** Project membership is resolved only against this caller-provided snapshot, not paths or URLs.
 *  Every channel is a plan. This module has no renderer, recorder, process, filesystem or queue access. */
export function buildAnimaticManifest(project: AnimaticProjectSource, raw: unknown) {
  const request = exact(raw, ['projectId', 'tabIds', 'audioTrackId', 'beatGridJson', 'fps',
    'bpm', 'timeSignature', 'beatsPerShot', 'shotBeats']);
  const projectId = id(project.projectId);
  if (id(request.projectId) !== projectId) reject('project mismatch');
  const catalog = new Map<string, AnimaticShotSource>();
  for (const source of list(project.shots, MAX_SHOTS) as readonly AnimaticShotSource[]) {
    const tabId = id(source.tabId);
    if (catalog.has(tabId)) reject('ambiguous project shot');
    catalog.set(tabId, source);
  }
  const tabIds = list(request.tabIds, MAX_SHOTS).map(id);
  if (!tabIds.length || new Set(tabIds).size !== tabIds.length) reject('invalid selected shots');
  const shots = tabIds.map(tabId => {
    const source = catalog.get(tabId);
    if (!source) return reject('shot not in project');
    if (!tierIds.includes(source.tier)) reject('invalid shot tier');
    return { tabId, frameId: id(source.frameId), camera: cameraKeys(source.camera), tier: source.tier,
      titleZh: display(source.titleZh, 256), shotCode: display(source.shotCode, 64),
      notesZh: source.notesZh === undefined ? '' : display(source.notesZh, 2048) };
  });
  const audioTrackId = request.audioTrackId === undefined ? null : id(request.audioTrackId);
  if (audioTrackId && !list(project.audioTrackIds ?? [], 24).map(id).includes(audioTrackId)) reject('audio not in project');
  const fps = request.fps ?? 16;
  if (typeof fps !== 'number' || ![8, 12, 16, 24].includes(fps)) reject('invalid fps');
  const incoming = request.beatGridJson === undefined ? undefined : checkedGrid(request.beatGridJson);
  if (incoming && (request.bpm !== undefined || request.timeSignature !== undefined)) reject('ambiguous beat clock');
  const meter = request.timeSignature ?? '4/4';
  if (!timeSignatures.some(signature => signature === meter)) reject('invalid time signature');
  const beatGridJson = incoming?.json ?? JSON.stringify({ bpm: finite(request.bpm, 30, 240), timeSignature: meter });
  const grid = incoming?.grid ?? parseBeatGridJson(beatGridJson);
  const timingArgs: Dict = { beatGridJson, fps };
  if (request.beatsPerShot !== undefined && request.shotBeats !== undefined) reject('ambiguous beat count');
  if (request.beatsPerShot !== undefined) timingArgs.beatsPerShot = finite(request.beatsPerShot, .01, 4096);
  if (request.shotBeats !== undefined) timingArgs.shotBeats = list(request.shotBeats, MAX_SHOTS)
    .map(value => finite(value, .01, 4096));
  const editorialInputs = shots.map(({ frameId: _frame, camera: _camera, ...timing }) => timing);
  const timeline = alignBpmTimeline(editorialInputs, timingArgs);
  const durationMs = Math.round(timeline.at(-1)!.endSec * 1000);
  if (durationMs > MAX_MS) reject('timeline exceeds duration budget');
  // Legacy timeline labels and lyrics are input-derived and subject to D19 output bounds.
  for (const row of timeline) {
    display(row.label, 256);
    display(row.text, 24 * 1024);
  }
  const manifest = {
    schema: 'ComfyScratch/animatic/1', projectId, audioTrackId,
    clock: { bpm: grid.bpm, timeSignature: grid.timeSignature, beatsPerBar: grid.beatsPerBar,
      beatUnitMs: (grid.timeSignature === '6/8' ? 30_000 : 60_000) / grid.bpm,
      sourceDurationMs: incoming?.durationMs ?? null, durationMs, fps },
    shots: timeline.map((row, index) => ({
      tabId: row.tabId, frameId: shots[index]!.frameId, titleZh: row.titleZh, shotCode: row.shotCode, tier: row.tier,
      startMs: Math.round(row.startSec * 1000), endMs: Math.round(row.endSec * 1000), beats: row.beats,
      frameCount: row.frameCount, actualMotionMs: Math.round(row.actualClipSec * 1000),
      motionClamped: row.clampedByTier, camera: shots[index]!.camera,
    })),
    events: {
      beatHeads: incoming?.beatHeads ?? [], impactPeaksMs: incoming?.impacts ?? [],
      sectionCuts: incoming?.cuts ?? [], words: incoming?.words ?? [],
    },
    channels: {
      stage: { status: 'plan_only', clock: 'audio_or_monotonic_preview' },
      browserRecord: { status: 'plan_only', requires: ['Canvas.captureStream', 'WebAudio', 'MediaRecorder'],
        possibleContainers: ['webm', 'mp4'] },
      systemFfmpeg: { status: 'not_probed', requires: ['host_approved_system_ffmpeg'],
        possibleEncoders: ['libx264', 'h264_nvenc'] },
    },
  } as const;
  if (utf8Length(JSON.stringify(manifest, null, 2)) + 1 > MAX_MANIFEST_BYTES) {
    reject('manifest exceeds byte budget');
  }
  return { manifest, timeline };
}
export type AnimaticManifest = ReturnType<typeof buildAnimaticManifest>['manifest'];

function srtPlainText(rows: Timeline): Timeline {
  return rows.map(row => ({ ...row, text: row.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') }));
}

/** Actual portable text exports, not an encoded movie. All names are constant, not caller-supplied paths. */
export function exportAnimaticText(project: AnimaticProjectSource, request: unknown) {
  const { manifest, timeline } = buildAnimaticManifest(project, request);
  const files = timelineFiles(timeline);
  const outputs = {
    'animatic.json': JSON.stringify(manifest, null, 2) + '\n',
    'timeline.json': files.json,
    'timeline.srt': timelineFiles(srtPlainText(timeline)).srt,
    'timeline.csv': files.csv,
  } as const;
  if (Object.values(outputs).reduce((size, value) => size + utf8Length(value), 0) > MAX_EXPORT_BYTES) {
    reject('text export exceeds byte budget');
  }
  return outputs;
}
