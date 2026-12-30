import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { encodePsdV1, type PsdLayer } from '../src/host/psd-v1.js';
import { decodePngToRgba, encodeRgbaToPng } from '../src/host/xy-grid-compositor.js';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../scripts/g20-offline-export.mjs', import.meta.url));
const invoke = (args: string[]) => run(process.execPath, [cli, ...args]);
const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

describe('G20 offline review/export entry point', () => {
  it('materializes only one re-encoded asset and a portable detached B result while preserving all original inputs', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'g20-roundtrip-'));
    try {
      await mkdir(join(tmp, 'source'));
      const originalBody = new Uint8Array(16 * 16 * 4);
      originalBody.set([3, 90, 26, 255], 0);
      const body = encodeRgbaToPng(16, 16, originalBody, { alpha: true, softwareTag: 'keep input' });
      const blank = new Uint8Array(2 * 2 * 4);
      const mat = encodeRgbaToPng(2, 2, blank, { alpha: true, softwareTag: 'keep unchanged source bytes' });
      const paths = ['body', 'eo', 'eh', 'ec', 'mc', 'me', 'mo'];
      for (const role of paths) await writeFile(join(tmp, 'source', role + '.png'), role === 'body' ? body : mat);
      const pack = { schema_version: '1.0', character_id: 'iris', canvas_size: [16, 16], height_cm: 156, head_pivot_xy: [4, 2],
        eye_roi: [2, 1, 4, 3], mouth_roi: [2, 5, 4, 7], body_base_rgba: 'source/body.png',
        eye_layers: { open: 'source/eo.png', half: 'source/eh.png', closed: 'source/ec.png' },
        mouth_layers: { closed: 'source/mc.png', half_a_e: 'source/me.png', open_a_o: 'source/mo.png' } };
      const base: PsdLayer = { name: 'Char_Body_RGBA', left: 0, top: 0, width: 16, height: 16,
        rgba: originalBody, blendMode: 'norm', opacity: 255, visible: true };
      const change = { ...base, left: 7, top: 8, width: 1, height: 1, rgba: Uint8Array.of(7, 15, 210, 255) };
      const manifest = join(tmp, 'actor.json'), before = join(tmp, 'original.psd'), after = join(tmp, 'edited.psd'), out = join(tmp, 'new');
      await writeFile(manifest, json(pack));
      await writeFile(before, encodePsdV1({ width: 16, height: 16, layers: [base] }));
      await writeFile(after, encodePsdV1({ width: 16, height: 16, layers: [change] }));
      const args = ['roundtrip', 'puppet', manifest, before, after, out];
      expect((await invoke(args)).stdout).toContain('1 changed PNGs');
      const result = JSON.parse(await readFile(join(out, 'character_puppet_pack.json'), 'utf8'));
      const receipt = JSON.parse(await readFile(join(out, 'g20-evidence.json'), 'utf8'));
      expect(result.body_base_rgba).toMatch(/^layers\/g20_b_/);
      expect(receipt.reencoded_count).toBe(1);
      expect(receipt.manual_review_required).toBe(true);
      expect(Object.keys(receipt.published_files)).toHaveLength(8);
      for (const name of paths.slice(1)) expect(await readFile(join(out, 'source', name + '.png'))).toEqual(mat);
      const updated = decodePngToRgba(await readFile(join(out, result.body_base_rgba)));
      expect([...updated.rgba.subarray((8 * 16 + 7) * 4, (8 * 16 + 8) * 4)]).toEqual([7, 15, 210, 255]);
      expect(await readFile(manifest, 'utf8')).toBe(json(pack));
      expect(await readFile(join(tmp, 'source', 'body.png'))).toEqual(body);
      await expect(invoke(args)).rejects.toMatchObject({ code: 1 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 25_000);

  it('exports real 24fps JSON and CSV to a new folder, and refuses invalid modes', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'g20-timesheet-'));
    try {
      const request = join(tmp, 'request.json'), out = join(tmp, 'x-sheet');
      await writeFile(request, json({ fps: 24, total_frames: 2, cuts: [
        { cut_id: 'cut_001', start_frame: 0, end_frame_exclusive: 2,
          exposures: [{ column: 'A', start_frame: 0, end_frame_exclusive: 2, drawing: 'A1' }] },
      ] }));
      expect((await invoke(['timesheet', request, out])).stdout).toContain('24fps JSON and CSV');
      expect(JSON.parse(await readFile(join(out, 'x-sheet.json'), 'utf8')).rows[1].cells.A.exposure).toBe('hold');
      expect(await readFile(join(out, 'x-sheet.csv'), 'utf8')).toContain('00:00:00:01');
      expect(JSON.parse(await readFile(join(out, 'g20-evidence.json'), 'utf8')).mode).toBe('timesheet');
      await expect(invoke(['bogus'])).rejects.toMatchObject({ code: 2 });
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 25_000);
});
