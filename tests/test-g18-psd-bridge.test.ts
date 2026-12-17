import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { decodePsdV1 } from '../src/host/psd-v1.js';
import { decodePngToRgba, encodeRgbaToPng } from '../src/host/xy-grid-compositor.js';
import { buildG18PsdEvidence, getG18PuppetPack } from './fixtures/g18-psd-bridge.js';

const width = 16, height = 16;
const psdName = 'cut_001_clubroom_sunset.psd';
const reportName = 'psd_layer_snapshots.json';
const packName = 'character_puppet_pack.json';
const profileName = 'cel_style_profile.json';
const names = ['BG_Art', 'Char_Body_RGBA', 'Eye_open', 'Eye_half', 'Eye_closed',
  'Mouth_closed', 'Mouth_half_a_e', 'Mouth_open_a_o', 'FG_LightWrap'];
const pack = {
  schema_version: '1.0', character_id: 'iris', canvas_size: [width, height], height_cm: 156,
  head_pivot_xy: [4, 3], eye_roi: [3, 1, 5, 3], mouth_roi: [4, 4, 6, 6], body_base_rgba: 'puppet/body.png',
  eye_layers: { open: 'puppet/eye_open.png', half: 'puppet/eye_half.png', closed: 'puppet/eye_closed.png' },
  mouth_layers: { closed: 'puppet/mouth_closed.png', half_a_e: 'puppet/mouth_half.png', open_a_o: 'puppet/mouth_open.png' },
};
const swatch = { base_hex: '#AABBCC', shadow_1_hex: '#526071', highlight_hex: '#DDEEFF' };
const profile = {
  schema_version: '1.0', profile_id: 'synthetic_iris', paper_grain: false, wet_rim: false,
  swatches: { skin: swatch, hair: swatch, uniform: swatch },
  iro_toresu_line_hex: '#2C383F', line_width_px: 1.5, max_quantized_delta_e2000: 3.5,
};
const bytes = (v: unknown) => Buffer.from(JSON.stringify(v) + '\n');
const sha = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
const png = (w: number, h: number, rgba: Uint8Array) => encodeRgbaToPng(w, h, rgba, { alpha: true, softwareTag: '' });
const pixel = (rgba: Uint8Array, w: number, x: number, y: number) => [...rgba.subarray((y * w + x) * 4, (y * w + x + 1) * 4)];

function fixture(full: boolean, leak = false) {
  const source = new Map<string, Buffer>(), expected = new Map<string, Uint8Array>();
  const body = new Uint8Array(width * height * 4);
  body.set([46, 89, 133, 255], (4 * width + 8) * 4);
  body.set([0, 0, 0, 2], (7 * width + 1) * 4);
  source.set(pack.body_base_rgba, png(width, height, body));
  expected.set('Char_Body_RGBA', body);
  const refs = [...Object.values(pack.eye_layers), ...Object.values(pack.mouth_layers)];
  refs.forEach((ref, i) => {
    const crop = Uint8Array.of(i + 70, 90, 210, 255, 69, i + 20, 200, 125, 1, 2, 3, 240, 0, 0, 0, 1);
    expected.set(names[i + 2]!, crop);
    if (full) {
      const [x0, y0] = i < 3 ? [3, 1] : [4, 4];
      const frame = new Uint8Array(width * height * 4);
      frame[3] = leak ? 3 : 2; // allowed near-transparent padding is cropped by schema B.
      frame.set(crop.subarray(0, 8), (y0! * width + x0!) * 4);
      frame.set(crop.subarray(8), ((y0! + 1) * width + x0!) * 4);
      source.set(ref, png(width, height, frame));
    } else source.set(ref, png(2, 2, crop));
  });
  const bg = new Uint8Array(width * height * 4).fill(255), fg = new Uint8Array(width * height * 4);
  fg.set([250, 170, 60, 64], (3 * width + 9) * 4);
  expected.set('BG_Art', bg);
  expected.set('FG_LightWrap', fg);
  return { packBytes: bytes(pack), profileBytes: bytes(profile), puppetPngs: source,
    backgroundPng: png(width, height, bg), foregroundPng: png(width, height, fg), expected };
}

describe('G18 synthetic PSD producer bridge', () => {
  it('preserves all nine detached layers, states, alpha bytes, offsets, and snapshot hashes', () => {
    const cropped = fixture(false), full = fixture(true);
    const out = buildG18PsdEvidence(cropped), fromFull = buildG18PsdEvidence(full);
    expect(out.get(psdName)!.subarray(0, 4).toString('ascii')).toBe('8BPS');
    expect(out.get(psdName)).toEqual(fromFull.get(psdName));
    expect(out.get(packName)).toEqual(fromFull.get(packName));
    const decoded = decodePsdV1(out.get(psdName)!);
    const report = JSON.parse(out.get(reportName)!.toString());
    expect(report.psd_sha256).toBe(sha(out.get(psdName)!));
    expect(report.source_puppet_pack_sha256).toBe(sha(cropped.packBytes));
    expect(report.normalized_puppet_pack_sha256).toBe(sha(out.get(packName)!));
    expect(report.layers.map((v: { name: string }) => v.name)).toEqual(names);
    expect(decoded.layers.map(v => v.visible)).toEqual([true, true, true, false, false, true, false, false, true]);
    expect(report.layers[2].bounds_xyxy).toEqual(pack.eye_roi);
    expect(report.layers[7].bounds_xyxy).toEqual(pack.mouth_roi);
    expect(report.layers[8].blend_mode).toBe('scrn');
    expect(report.layers[0].source_png_sha256).toBe(sha(cropped.backgroundPng));
    expect(report.layers[2].source_png_sha256).toBe(sha(cropped.puppetPngs.get(pack.eye_layers.open)!));
    expect(report.layers[8].source_png_sha256).toBe(sha(cropped.foregroundPng));
    const normalized = getG18PuppetPack(out.get(packName)!);
    expect(normalized.refs).toEqual(names.slice(1, 8).map(n => 'layers/' + n + '.png'));
    for (const [i, layer] of decoded.layers.entries()) {
      const expected = cropped.expected.get(layer.name)!;
      const record = report.layers[i];
      const shown = out.get(record.png)!;
      expect(layer.rgba).toEqual(expected);
      expect(decodePngToRgba(shown).rgba).toEqual(expected);
      expect(record.png_sha256).toBe(sha(shown));
      expect(record.rgba_sha256).toBe(sha(expected));
    }
  });

  it('uses exact Bunko Schema A bytes for a deterministic visible contour, never recoloring the PSD', () => {
    const data = fixture(false);
    const first = buildG18PsdEvidence(data);
    const changed = bytes({ ...profile, iro_toresu_line_hex: '#1571AD' });
    const second = buildG18PsdEvidence({ ...data, profileBytes: changed });
    expect(first.get(profileName)).toEqual(data.profileBytes);
    expect(second.get(profileName)).toEqual(changed);
    const status = JSON.parse(first.get(reportName)!.toString());
    expect(status.source_cel_style_profile_sha256).toBe(sha(data.profileBytes));
    expect(status.contour_guide.max_quantized_delta_e2000).toBe(3.5);
    expect(status.contour_guide.png_sha256).toBe(sha(first.get(status.contour_guide.png)!));
    const a = decodePngToRgba(first.get(status.contour_guide.png)!);
    const b = decodePngToRgba(second.get(status.contour_guide.png)!);
    expect(pixel(a.rgba, width, 8, 4)).toEqual([0, 0, 0, 0]);
    expect(pixel(a.rgba, width, 9, 4)).toEqual([44, 56, 63, 255]);
    expect(pixel(a.rgba, width, 10, 4)).toEqual([44, 56, 63, 128]);
    expect(pixel(b.rgba, width, 10, 4)).toEqual([21, 113, 173, 128]);
    for (const name of [psdName, packName, ...names.map(n => 'layers/' + n + '.png')]) {
      expect(first.get(name)).toEqual(second.get(name));
    }
  });

  it('rejects incompatible schemas and fixture states rather than silently changing them', () => {
    const data = fixture(false);
    expect(() => buildG18PsdEvidence(fixture(true, true))).toThrow('outside ROI');
    const duplicate = data.profileBytes.toString().replace('"paper_grain":false', '"paper_grain":false,"paper_grain":false');
    expect(() => buildG18PsdEvidence({ ...data, profileBytes: Buffer.from(duplicate) })).toThrow('duplicate fixture JSON key');
    expect(() => buildG18PsdEvidence({ ...data, packBytes: bytes({ ...pack, canvas_size: [12, 8] }) })).toThrow('canvas pixel budget');
    expect(() => buildG18PsdEvidence({ ...data, packBytes: bytes({ ...pack, character_id: 'invalid id' }) })).toThrow('puppet version or ID');
    const solid = new Map(data.puppetPngs);
    solid.set(pack.body_base_rgba, png(width, height, new Uint8Array(width * height * 4).fill(255)));
    expect(() => buildG18PsdEvidence({ ...data, puppetPngs: solid })).toThrow('empty profile contour');
    for (const invalid of [{ ...profile, paper_grain: true }, { ...profile, wet_rim: true },
      { ...profile, max_quantized_delta_e2000: 3.501 }]) {
      expect(() => buildG18PsdEvidence({ ...data, profileBytes: bytes(invalid) })).toThrow('Schema A');
    }
    expect(() => buildG18PsdEvidence({ ...data, backgroundPng: png(1, 1, Uint8Array.of(1, 2, 3, 255)) }))
      .toThrow('RGBA8 dimensions');
  });

  it('publishes the exact evidence tree through the offline CLI, with predictable exit codes', async () => {
    const work = await mkdtemp(join(tmpdir(), 'g18-psd-bridge-')), data = fixture(false);
    const invoke = promisify(execFile);
    const cli = fileURLToPath(new URL('../scripts/g18-psd-bridge.mjs', import.meta.url));
    const arg = [join(work, packName), join(work, profileName), join(work, 'bg.png'), join(work, 'fg.png'), join(work, 'result')];
    try {
      await mkdir(join(work, 'puppet'));
      for (const [ref, pngBytes] of data.puppetPngs) await writeFile(join(work, ref), pngBytes);
      for (const [i, d] of [data.packBytes, data.profileBytes, data.backgroundPng, data.foregroundPng].entries()) {
        await writeFile(arg[i]!, d);
      }
      const result = await invoke(process.execPath, [cli, ...arg], { cwd: dirname(cli) });
      expect(result.stdout).toContain('9 editable layers');
      for (const [ref, value] of buildG18PsdEvidence(data)) expect(await readFile(join(arg[4]!, ref))).toEqual(value);
      await expect(invoke(process.execPath, [cli, ...arg])).rejects.toMatchObject({ code: 1 }); // Never overwrite.
      await expect(invoke(process.execPath, [cli])).rejects.toMatchObject({ code: 2 });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }, 15_000);
});
