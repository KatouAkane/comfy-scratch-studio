import { describe, expect, it } from 'vitest';
import { buildProductionTimesheet, exportProductionTimesheet, X_SHEET_MAX_FRAMES, xSheetTimecode } from '../src/shared/production-timesheet.js';

const first = { cut_id: 'cut_001', start_frame: 1, end_frame_exclusive: 4,
  exposures: [
    { column: 'A', start_frame: 0, end_frame_exclusive: 2, drawing: 'A01' },
    { column: 'A', start_frame: 2, end_frame_exclusive: 3, drawing: 'A02' },
    { column: 'BG', start_frame: 0, end_frame_exclusive: 3, drawing: 'classroom' },
  ],
  cues: [{ frame_index: 1, dialogue: '「音、聞こえる？」\n"はい"', camera: '  =text cue' }],
};
const second = { cut_id: 'cut_002', start_frame: 4, end_frame_exclusive: 7,
  exposures: [
    { column: 'A', start_frame: 0, end_frame_exclusive: 1, drawing: 'A01' },
    { column: 'B', start_frame: 1, end_frame_exclusive: 3, drawing: '+ key frame' },
  ] };
const request = { fps: 24, total_frames: 8, cuts: [second, first] };

function readCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [], cell = '', inside = false;
  for (let i = 1; i < text.length; ++i) { // First character is the UTF-8 BOM for spreadsheet import.
    const c = text[i]!;
    if (inside) {
      if (c === '"' && text[i + 1] === '"') { cell += c; ++i; }
      else if (c === '"') inside = false;
      else cell += c;
    } else if (c === '"') inside = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); out.push(row); row = []; cell = ''; ++i; }
    else cell += c;
  }
  return out;
}

describe('G20 24fps X-sheet exports', () => {
  it('uses exact 24/1 non-drop frame numbers and editorial cut intervals, not an I2V cap or FPS rounding', () => {
    const sheet = buildProductionTimesheet(request);
    expect(sheet.schema).toBe('ComfyScratch/x-sheet/1');
    expect(sheet.fps).toBe(24);
    expect(sheet.rows.map(r => [r.global_frame, r.cut_id, r.cut_frame_index, r.sheet_row])).toEqual([
      [0, null, null, null], [1, 'cut_001', 0, 1], [2, 'cut_001', 1, 2], [3, 'cut_001', 2, 3],
      [4, 'cut_002', 0, 1], [5, 'cut_002', 1, 2], [6, 'cut_002', 2, 3], [7, null, null, null],
    ]);
    expect([23, 24, 1439, 1440, X_SHEET_MAX_FRAMES].map(xSheetTimecode)).toEqual([
      '00:00:00:23', '00:00:01:00', '00:00:59:23', '00:01:00:00', '00:30:00:00',
    ]);
    const held = buildProductionTimesheet({ fps: 24, total_frames: 70, cuts: [{ cut_id: 'c', start_frame: 0,
      end_frame_exclusive: 70, exposures: [{ column: 'A', start_frame: 0, end_frame_exclusive: 70, drawing: 'A1' }] }] });
    expect(held.rows).toHaveLength(70);
    expect(held.rows[69]!.cells.A.exposure).toBe('hold');
  });

  it('assigns new, hold, and blank independently per column, and resets holders on cut boundaries', () => {
    const data = buildProductionTimesheet(request);
    expect(data.rows.map(r => r.cells.A.exposure)).toEqual(['blank', 'new', 'hold', 'new', 'new', 'blank', 'blank', 'blank']);
    expect(data.rows.map(r => r.cells.B.exposure)).toEqual(['blank', 'blank', 'blank', 'blank', 'blank', 'new', 'hold', 'blank']);
    expect(data.rows[1]!.cells.BG).toEqual({ drawing: 'classroom', exposure: 'new' });
    expect(data.rows[4]!.cells.BG).toEqual({ drawing: '', exposure: 'blank' });
    expect(data.rows[2]!.dialogue).toBe(first.cues[0]!.dialogue);
    expect(data.rows[3]!.dialogue).toBe('');
  });

  it('writes stable JSON/CSV rows, preserving literal multiline text without spreadsheet execution', () => {
    const data = exportProductionTimesheet(request);
    expect(data).toEqual(exportProductionTimesheet({ ...request, cuts: [first, second] }));
    const json = JSON.parse(data['x-sheet.json']);
    const csv = data['x-sheet.csv'];
    expect(csv[0]).toBe('\uFEFF');
    expect(csv.endsWith('\r\n')).toBe(true);
    const [header, ...records] = readCsv(csv);
    expect(records).toHaveLength(8);
    expect(records.map(r => Number(r[0]))).toEqual(json.rows.map((r: { global_frame: number }) => r.global_frame));
    expect(records.map(r => r[1])).toEqual(json.rows.map((r: { timecode: string }) => r.timecode));
    const camera = header!.indexOf('camera'), dialogue = header!.indexOf('dialogue'), trackB = header!.indexOf('B_drawing');
    expect(records[2]![dialogue]).toBe(first.cues[0]!.dialogue);
    expect(records[2]![camera]).toBe("'  =text cue");
    expect(json.rows[2].camera).toBe('  =text cue');
    expect(records[5]![trackB]).toBe("'+ key frame");
  });

  it('rejects fractional/overlapping clocks, spans, duplicate IDs and unsupported frame rates', () => {
    expect(() => buildProductionTimesheet({ ...request, fps: 23.976 })).toThrow('24/1');
    expect(() => buildProductionTimesheet({ ...request, cuts: [{ ...first, start_frame: .5 }] })).toThrow('24fps frame index');
    expect(() => buildProductionTimesheet({ ...request, cuts: [first, { ...second, start_frame: 3 }] })).toThrow('overlapping cuts');
    expect(() => buildProductionTimesheet({ ...request, cuts: [first, { ...second, cut_id: 'CUT_001' }] })).toThrow('duplicate cuts');
    const overlapping = [{ column: 'A', start_frame: 0, end_frame_exclusive: 2, drawing: 'A' },
      { column: 'A', start_frame: 1, end_frame_exclusive: 3, drawing: 'B' }];
    expect(() => buildProductionTimesheet({ ...request, cuts: [{ ...first, exposures: overlapping }] })).toThrow('overlapping exposures');
  });
});
