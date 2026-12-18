/** G20 24fps X-sheet text exports. Everything in this module is integer-frame metadata. */

export const X_SHEET_COLUMNS = ['BG', 'A', 'B', 'C'] as const;
export const X_SHEET_MAX_FRAMES = 30 * 60 * 24;
const MAX_CUTS = 512;
const MAX_BYTES = 16 * 1024 * 1024;
type Column = (typeof X_SHEET_COLUMNS)[number];
type ObjectMap = Record<string, unknown>;
type Exposure = { readonly at: number; readonly end: number; readonly drawing: string };
type Cue = { readonly camera: string; readonly dialogue: string };
type Cut = { readonly id: string; readonly at: number; readonly end: number;
  readonly spans: Record<Column, Exposure[]>; readonly cues: ReadonlyMap<number, Cue> };
type Cell = { readonly drawing: string; readonly exposure: 'new' | 'hold' | 'blank' };
export interface XSheetRow {
  readonly global_frame: number;
  readonly timecode: string;
  readonly cut_id: string | null;
  readonly cut_frame_index: number | null;
  readonly sheet_row: number | null;
  readonly cells: Record<Column, Cell>;
  readonly camera: string;
  readonly dialogue: string;
}

function assertSheet(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error('G20 X-sheet: ' + message);
}
function checkedObject(value: unknown, allowed: readonly string[], required = allowed): ObjectMap {
  assertSheet(value !== null && typeof value === 'object' && !Array.isArray(value), 'expected object');
  const obj = value as ObjectMap;
  assertSheet(Object.keys(obj).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(obj, k)), 'unexpected fields');
  return obj;
}
function integer(value: unknown, min: number, max: number): number {
  assertSheet(typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max, 'invalid 24fps frame index');
  return value;
}
const utf8 = new TextEncoder();
function display(value: unknown, max: number, permitBlank = false): string {
  assertSheet(typeof value === 'string' && value.length <= max && utf8.encode(value).byteLength <= max
    && (permitBlank || !!value.trim()) && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(value), 'invalid display cell');
  return value;
}
function list(value: unknown, max: number): readonly unknown[] {
  assertSheet(Array.isArray(value) && value.length <= max, 'item budget exceeded');
  return value;
}

function parseCut(raw: unknown, length: number): Cut {
  const v = checkedObject(raw, ['cut_id', 'start_frame', 'end_frame_exclusive', 'exposures', 'cues'],
    ['cut_id', 'start_frame', 'end_frame_exclusive', 'exposures']);
  const id = v.cut_id;
  assertSheet(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id), 'invalid cut ID');
  const at = integer(v.start_frame, 0, length - 1), end = integer(v.end_frame_exclusive, at + 1, length), span = end - at;
  const spans: Record<Column, Exposure[]> = { BG: [], A: [], B: [], C: [] };
  for (const raw of list(v.exposures, X_SHEET_COLUMNS.length * span)) {
    const s = checkedObject(raw, ['column', 'start_frame', 'end_frame_exclusive', 'drawing']);
    const column = s.column;
    assertSheet(column === 'BG' || column === 'A' || column === 'B' || column === 'C', 'unsupported X-sheet column');
    const start = integer(s.start_frame, 0, span - 1);
    spans[column].push({ at: start, end: integer(s.end_frame_exclusive, start + 1, span), drawing: display(s.drawing, 80) });
  }
  for (const column of X_SHEET_COLUMNS) {
    spans[column].sort((a, b) => a.at - b.at);
    for (const [i, row] of spans[column].entries()) {
      assertSheet(!i || spans[column][i - 1]!.end <= row.at, 'overlapping exposures in one column');
    }
  }
  const cues = new Map<number, Cue>();
  if (v.cues !== undefined) for (const raw of list(v.cues, span)) {
    const q = checkedObject(raw, ['frame_index', 'camera', 'dialogue'], ['frame_index']);
    const frame = integer(q.frame_index, 0, span - 1);
    assertSheet(!cues.has(frame) && (q.camera !== undefined || q.dialogue !== undefined), 'duplicate or empty cut cue');
    cues.set(frame, {
      camera: q.camera === undefined ? '' : display(q.camera, 120, true),
      dialogue: q.dialogue === undefined ? '' : display(q.dialogue, 384, true),
    });
  }
  return { id, at, end, spans, cues };
}

export function xSheetTimecode(frame: number): string {
  integer(frame, 0, X_SHEET_MAX_FRAMES);
  return [Math.floor(frame / (3600 * 24)), Math.floor(frame / (60 * 24)) % 60,
    Math.floor(frame / 24) % 60, frame % 24].map(n => String(n).padStart(2, '0')).join(':');
}

const blank: Cell = Object.freeze({ drawing: '', exposure: 'blank' });
const empty: Cue = Object.freeze({ camera: '', dialogue: '' });

export function buildProductionTimesheet(raw: unknown) {
  const v = checkedObject(raw, ['fps', 'total_frames', 'cuts']);
  assertSheet(v.fps === 24, 'exact 24/1 frame clock required');
  const length = integer(v.total_frames, 1, X_SHEET_MAX_FRAMES);
  const cuts = list(v.cuts, MAX_CUTS).map(cut => parseCut(cut, length)).sort((a, b) => a.at - b.at);
  assertSheet(cuts.length > 0 && new Set(cuts.map(cut => cut.id.toLowerCase())).size === cuts.length, 'missing or duplicate cuts');
  for (const [i, cut] of cuts.entries()) assertSheet(!i || cuts[i - 1]!.end <= cut.at, 'overlapping cuts');
  const rows: XSheetRow[] = [];
  let cutAt = 0;
  const cursors: Record<Column, number> = { BG: 0, A: 0, B: 0, C: 0 };
  for (let frame = 0; frame < length; ++frame) {
    if (frame === cuts[cutAt]?.end) {
      ++cutAt;
      for (const col of X_SHEET_COLUMNS) cursors[col] = 0;
    }
    const cut = cuts[cutAt];
    const local = cut && frame >= cut.at ? frame - cut.at : null;
    const cells: Record<Column, Cell> = { BG: blank, A: blank, B: blank, C: blank };
    let cue = empty;
    if (cut && local !== null) {
      for (const col of X_SHEET_COLUMNS) {
        const list = cut.spans[col];
        while (list[cursors[col]] && list[cursors[col]]!.end <= local) cursors[col] += 1;
        const s = list[cursors[col]];
        if (s && s.at <= local) cells[col] = { drawing: s.drawing, exposure: s.at === local ? 'new' : 'hold' };
      }
      cue = cut.cues.get(local) ?? empty;
    }
    rows.push({ global_frame: frame, timecode: xSheetTimecode(frame),
      cut_id: local === null ? null : cut!.id, cut_frame_index: local, sheet_row: local === null ? null : local + 1,
      cells, camera: cue.camera, dialogue: cue.dialogue });
  }
  return { schema: 'ComfyScratch/x-sheet/1', fps: 24, clock: '24/1_non_drop', total_frames: length,
    columns: X_SHEET_COLUMNS, rows } as const;
}

function csvText(value: string | number | null): string {
  let cell = value === null ? '' : String(value);
  if (typeof value === 'string' && /^[\s\uFEFF]*[=+@-]/u.test(value)) cell = "'" + cell;
  return '"' + cell.replace(/"/g, '""') + '"';
}

export function exportProductionTimesheet(raw: unknown) {
  const sheet = buildProductionTimesheet(raw);
  const columns = ['global_frame', 'timecode', 'cut_id', 'cut_frame_index', 'sheet_row',
    ...X_SHEET_COLUMNS.flatMap(col => [col + '_drawing', col + '_exposure']), 'camera', 'dialogue'];
  const records = sheet.rows.map(r => [r.global_frame, r.timecode, r.cut_id, r.cut_frame_index, r.sheet_row,
    ...X_SHEET_COLUMNS.flatMap(col => [r.cells[col].drawing, r.cells[col].exposure]), r.camera, r.dialogue]);
  const json = JSON.stringify(sheet) + '\n';
  const csv = '\uFEFF' + [columns.join(','), ...records.map(row => row.map(csvText).join(','))].join('\r\n') + '\r\n';
  assertSheet(utf8.encode(json).byteLength <= MAX_BYTES && utf8.encode(csv).byteLength <= MAX_BYTES, 'X-sheet export exceeds byte budget');
  return { 'x-sheet.json': json, 'x-sheet.csv': csv } as const;
}
