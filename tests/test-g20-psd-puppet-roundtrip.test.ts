import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { findBunkoDualKeyframeMotion } from '../src/compiler/bunko-dual-keyframes.js';
import { importCsrecipeJson } from '../src/compiler/csrecipe-codec.js';
import { encodePsdV1, type PsdLayer } from '../src/host/psd-v1.js';
import { getPsdRoundtripRefs, importPsdToPuppetPack, type PsdRoundtripInput } from '../src/host/psd-puppet-roundtrip.js';
import { decodePngToRgba, encodeRgbaToPng } from '../src/host/xy-grid-compositor.js';

const png = (w: number, h: number, rgba: Uint8Array) => encodeRgbaToPng(w, h, rgba, { alpha: true, softwareTag: 'original not regenerated' });
const asJson = (v: unknown) => Buffer.from(JSON.stringify(v, null, 1) + '\n', 'utf8');
const sha = (v: Uint8Array) => createHash('sha256').update(v).digest('hex');
const pixel = (w: number, x: number, y: number) => (y * w + x) * 4;
const raster = (w: number, h: number, at: number, color: [number, number, number, number]) => {
  const rgba = new Uint8Array(w * h * 4);
  rgba.set(color, at);
  return rgba;
};
const rasterLayer = (name: string, left: number, top: number, width: number, height: number,
  rgba: Uint8Array, visible = true): PsdLayer => ({ name, left, top, width, height, rgba, visible, opacity: 255, blendMode: 'norm' });

const W = 20, H = 16;
const B = { schema_version: '1.0', character_id: 'iris', canvas_size: [W, H], height_cm: 156,
  head_pivot_xy: [6, 2], eye_roi: [4, 2, 7, 4], mouth_roi: [4, 7, 7, 9], body_base_rgba: 'src/body.png',
  eye_layers: { open: 'src/eye1.png', half: 'src/eye2.png', closed: 'src/eye3.png' },
  mouth_layers: { closed: 'src/mouth1.png', half_a_e: 'src/mouth2.png', open_a_o: 'src/mouth3.png' } };

function puppetFixture(omitBlank = false) {
  const body = raster(W, H, pixel(W, 8, 5), [23, 41, 99, 255]);
  const bg = rasterLayer('BG_Art', 0, 0, W, H, new Uint8Array(W * H * 4).fill(255));
  const bodyLayer = rasterLayer('Char_Body_RGBA', 0, 0, W, H, body);
  const refs = [B.body_base_rgba, ...Object.values(B.eye_layers), ...Object.values(B.mouth_layers)];
  const names = ['Char_Body_RGBA', 'Eye_open', 'Eye_half', 'Eye_closed', 'Mouth_closed', 'Mouth_half_a_e', 'Mouth_open_a_o'];
  const layers = [bg, bodyLayer];
  const sourceArtwork = new Map<string, Buffer>([[refs[0]!, png(W, H, body)]]);
  for (let i = 1; i < refs.length; ++i) {
    const crop = raster(3, 2, 4, [20 + i, 50, 90, omitBlank && i === 5 ? 0 : 255]);
    if (omitBlank && i === 5) crop.fill(0);
    sourceArtwork.set(refs[i]!, png(3, 2, crop));
    if (omitBlank && i === 5) continue;
    layers.push(rasterLayer(names[i]!, 4, i < 4 ? 2 : 7, 3, 2, crop, i === 1 || i === 4));
  }
  const sourceDocument = asJson(B);
  const baselinePsd = encodePsdV1({ width: W, height: H, layers });
  const input = (changed: readonly PsdLayer[]): PsdRoundtripInput => ({
    mode: 'puppet', sourceDocument, sourceArtwork, baselinePsd, editedPsd: encodePsdV1({ width: W, height: H, layers: changed }),
  });
  return { sourceDocument, sourceArtwork, layers, input };
}

describe('G20 approved layered PSD roundtrip', () => {
  it('rebuilds one modified and trimmed body layer at its exact canvas position, inventing no other files', () => {
    const f = puppetFixture(), rgba = Uint8Array.of(8, 220, 32, 245);
    const result = importPsdToPuppetPack(f.input(f.layers.map(l => l.name === 'Char_Body_RGBA'
      ? rasterLayer(l.name, 10, 6, 1, 1, rgba) : l)));
    expect(result.changes).toHaveLength(1);
    const change = result.changes[0]!;
    expect(change).toMatchObject({ role: 'Char_Body_RGBA', from: B.body_base_rgba });
    expect(change.to).toMatch(/^layers\/g20_b_[a-f0-9]{64}\.png$/);
    const reemitted = result.newPngs.get(change.to)!;
    const expected = raster(W, H, pixel(W, 10, 6), [8, 220, 32, 245]);
    expect(decodePngToRgba(reemitted).rgba).toEqual(expected);
    expect(change.png_sha256).toBe(sha(reemitted));
    expect(change.rgba_sha256).toBe(sha(expected));
    const doc = JSON.parse(result.document.toString('utf8'));
    expect(doc).toEqual({ ...B, body_base_rgba: change.to });
    expect([...result.newPngs]).toHaveLength(1);
    expect(f.sourceDocument).toEqual(asJson(B));
    expect(f.sourceArtwork.has(change.to)).toBe(false);
  });

  it('leaves manifest bytes and all original PNG encoding intact when only preview and eye visibility change', () => {
    const f = puppetFixture(), art = new Map(f.sourceArtwork);
    const changed = f.layers.map(l => l.name === 'BG_Art' ? { ...l, rgba: new Uint8Array(l.rgba.length).fill(9) }
      : l.name === 'Eye_open' ? { ...l, visible: false } : l);
    const input = f.input(changed);
    expect(input.editedPsd).not.toEqual(input.baselinePsd);
    const result = importPsdToPuppetPack(input);
    expect(result.document).toEqual(f.sourceDocument);
    expect(result.newPngs.size).toBe(0);
    expect(result.ignoredLayers).toEqual(['BG_Art']);
    expect(result.visibilityChanges).toEqual(['Eye_open']);
    expect(f.sourceArtwork).toEqual(art);
  });

  it('allows a new canonical mouth layer only via its pre-existing transparent B slot', () => {
    const f = puppetFixture(true);
    const correction = rasterLayer('Mouth_half_a_e', 5, 8, 1, 1, Uint8Array.of(92, 122, 155, 255), false);
    const result = importPsdToPuppetPack(f.input([...f.layers, correction]));
    expect(result.changes.map(c => c.role)).toEqual(['Mouth_half_a_e']);
    const ref = result.changes[0]!.to;
    const doc = JSON.parse(result.document.toString());
    expect(doc).toEqual({ ...B, mouth_layers: { ...B.mouth_layers, half_a_e: ref } });
    expect(decodePngToRgba(result.newPngs.get(ref)!).rgba).toEqual(raster(3, 2, pixel(3, 1, 1), [92, 122, 155, 255]));
  });

  it('treats near-clear hidden RGB as transparent but retains its alpha byte', () => {
    const f = puppetFixture(), target = f.layers.find(l => l.name === 'Eye_open')!;
    const painted = target.rgba.slice();
    painted.set([111, 99, 88, 2], 0);
    const result = importPsdToPuppetPack(f.input(f.layers.map(l => l === target ? { ...l, rgba: painted } : l)));
    const c = result.changes[0]!;
    expect(c.role).toBe('Eye_open');
    expect([...decodePngToRgba(result.newPngs.get(c.to)!).rgba.subarray(0, 4)]).toEqual([0, 0, 0, 2]);
  });

  it('fails closed for a stale source asset, removed/misplaced or styled bound layer', () => {
    const f = puppetFixture();
    const stale = new Map(f.sourceArtwork);
    stale.set(B.body_base_rgba, png(W, H, new Uint8Array(W * H * 4)));
    const eye = f.layers.find(l => l.name === 'Eye_open')!;
    const transform = (pick: PsdLayer) => f.layers.map(l => l === eye ? pick : l);
    expect(() => importPsdToPuppetPack({ ...f.input(f.layers), sourceArtwork: stale })).toThrow('baseline PSD and source asset differ');
    expect(() => importPsdToPuppetPack(f.input(f.layers.filter(l => l !== eye)))).toThrow('removed bound layer');
    expect(() => importPsdToPuppetPack(f.input(transform({ ...eye, left: 0 })))).toThrow('outside');
    expect(() => importPsdToPuppetPack(f.input(transform({ ...eye, opacity: 200 })))).toThrow('blend or opacity');
    expect(() => importPsdToPuppetPack(f.input([...f.layers, { ...eye, name: 'eye_open' }]))).toThrow('ambiguous PSD layer');
  });

  it('replaces only the edited K1 still and keeps K2, review gates and both rails', () => {
    const sourceDocument = readFileSync(new URL('./fixtures/g15-bunko-k1k2.csrecipe.json', import.meta.url));
    const original = JSON.parse(sourceDocument.toString('utf8'));
    const originalMotion = findBunkoDualKeyframeMotion(importCsrecipeJson(sourceDocument.toString()).workspace)!;
    const [w, h] = [originalMotion.params.width as number, originalMotion.params.height as number];
    const { artwork, guides } = getPsdRoundtripRefs('k1k2', sourceDocument);
    expect(artwork).toEqual(['k1.png', 'k2.png']);
    expect(guides).toEqual(['depth.png', 'lineart.png']);
    const first = raster(w, h, 0, [25, 100, 200, 255]), last = raster(w, h, 0, [17, 75, 230, 255]);
    const k1 = rasterLayer('K1_Original_RGBA', 0, 0, w, h, first), k2 = rasterLayer('K2_Original_RGBA', 0, 0, w, h, last, false);
    const replacement = rasterLayer(k1.name, 8, 2, 1, 1, Uint8Array.of(23, 250, 77, 255));
    const baselinePsd = encodePsdV1({ width: w, height: h, layers: [k1, k2] });
    const editedPsd = encodePsdV1({ width: w, height: h, layers: [replacement, k2] });
    const sourceArtwork = new Map<string, Buffer>([[artwork[0]!, png(w, h, first)], [artwork[1]!, png(w, h, last)]]);
    const out = importPsdToPuppetPack({ mode: 'k1k2', sourceDocument, baselinePsd, editedPsd, sourceArtwork });
    expect(out.changes).toHaveLength(1);
    const c = out.changes[0]!, updated = JSON.parse(out.document.toString('utf8'));
    original.workspace.blocks[originalMotion.id].params.sourceImagePath = c.to;
    expect(updated).toEqual(original);
    expect(c.to).toMatch(/^g20_k1_[a-f0-9]{64}\.png$/);
    expect(decodePngToRgba(out.newPngs.get(c.to)!).rgba).toEqual(raster(w, h, pixel(w, 8, 2), [23, 250, 77, 255]));
    expect(importCsrecipeJson(out.document.toString()).workspace.gateMode).toBe('review_first');
  }, 25_000);
});
