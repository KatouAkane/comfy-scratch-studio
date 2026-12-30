import { describe, expect, it } from 'vitest';
import {
  SAVED_EXPORT_LAYOUTS, planSavedExportLayout,
  type SavedExportArtworkRole, type SavedExportPreviewRequest, type SavedExportTarget, type VerifiedExportPng,
} from '../src/shared/export-target-layout.js';

const rootId = (index: number) => '00000000-0000-4000-8000-' + String(index + 1).padStart(12, '0');
const roots = SAVED_EXPORT_LAYOUTS.map((layout, i) => ({ rootId: rootId(i), label: '样例投递槽 ' + i, layout }));
const png = (i: number, role: SavedExportArtworkRole = 'artwork', overrides: Partial<VerifiedExportPng> = {}): VerifiedExportPng => ({
  assetId: 'fixture_art_' + i, role, mediaType: 'image/png', width: 640, height: 640, byteLength: 210 + i,
  sha256: i.toString(16).padStart(64, '0'), ...overrides,
});
const day = '2028-02-29', slug = 'paper-boat', directory = day + '/' + slug;
const request = (target: number, assets: readonly VerifiedExportPng[] = [png(1)]): SavedExportPreviewRequest => ({
  rootId: rootId(target), projectLabel: '合成纸船', utcDate: day, slug, assets,
});

// The manifests and planned names are the only artifacts inspected: no file, registry or gallery is opened.
describe('D20 saved export layout preview', () => {
  it('plans the four contracted layouts with exact relative paths and the same fixed index leaf', () => {
    expect(SAVED_EXPORT_LAYOUTS).toEqual(['generic_project', 'illustrated_book', 'video_storyboard', 'music_album_mv']);
    const fixtures = [
      { index: 0, assets: [png(1), png(2)], paths: ['images/art-01.png', 'images/art-02.png'] },
      { index: 1, assets: [png(1), png(2)], paths: ['assets/illust/vol01/illust-01.png', 'assets/illust/vol01/illust-02.png'] },
      { index: 2, assets: [png(1), png(2)], paths: ['input/shot-01_clean_base.png', 'input/shot-02_clean_base.png'] },
      { index: 3, assets: [png(1, 'ep_cover'), png(2, 'single_cover'), png(3, 'single_cover')],
        paths: ['covers/ep.png', 'covers/single-01.png', 'covers/single-02.png'] },
    ];
    for (const item of fixtures) {
      const plan = planSavedExportLayout(roots, request(item.index, item.assets));
      const expected = item.assets.map(({ assetId, ...metadata }, i) => ({ path: item.paths[i]!, ...metadata }));
      expect(plan.status).toBe('preview_only');
      expect(plan.target).toEqual(roots[item.index]);
      expect(plan.relativeDirectory).toBe(directory);
      expect(plan.files).toEqual(expected.map((file, i) => ({ ...file, path: directory + '/' + file.path, assetId: item.assets[i]!.assetId })));
      expect(plan.manifest).toEqual({ path: directory + '/export-manifest.json', content: JSON.stringify({
        schema: 'ComfyScratch/saved-export/1', layout: roots[item.index]!.layout, utcDate: day, slug, files: expected,
      }) + '\n' });
      expect(plan.files.every(file => file.path.startsWith(directory + '/') && !file.path.includes('\\'))).toBe(true);
    }
  });

  it('keeps labels and opaque asset / root IDs separate from paths and index bytes', () => {
    const bench = request(0);
    const first = planSavedExportLayout(roots, bench);
    const other = planSavedExportLayout([{ ...roots[0]!, rootId: rootId(7), label: '  Café 投递台  ' }], {
      ...bench, rootId: rootId(7), projectLabel: '  Cafe\u0301 / 海岸 🎵  ',
      assets: [{ ...bench.assets[0]!, assetId: 'paper_boat' }],
    });
    expect(other.projectLabel).toBe('Café / 海岸 🎵');
    expect(other.target.label).toBe('Café 投递台');
    expect(other.target.rootId).toBe(rootId(7));
    expect(other.files[0]?.assetId).toBe('paper_boat');
    expect(other.manifest).toEqual(first.manifest);
    expect(other.files.map(f => f.path)).toEqual(first.files.map(f => f.path));
    expect(other.manifest.content).not.toMatch(/Caf|海岸|paper_boat|00000000-0000|fixture_art/);
  });

  it('accepts one or eight host descriptors; never chooses a root by label or defaults to the first', () => {
    const set: SavedExportTarget[] = Array.from({ length: 8 }, (_, i) => ({
      rootId: rootId(i), label: '共享显示名', layout: i === 7 ? 'video_storyboard' : 'generic_project',
    }));
    expect(planSavedExportLayout(set, request(7)).files[0]?.path).toBe(directory + '/input/shot-01_clean_base.png');
    expect(planSavedExportLayout(set.slice(7), request(7)).target.rootId).toBe(rootId(7));
    expect(() => planSavedExportLayout(set.slice(0, 7), request(7))).toThrow(/未提供/);
    expect(() => planSavedExportLayout(set, { ...request(0), rootId: '共享显示名' })).toThrow(/标识/);
    expect(() => planSavedExportLayout([], request(0))).toThrow(/1 至 8/);
    expect(() => planSavedExportLayout([...set, { ...set[0]!, rootId: rootId(8) }], request(0))).toThrow(/1 至 8/);
    expect(() => planSavedExportLayout([...set.slice(0, 7), set[0]!], request(0))).toThrow(/重复/);
    const nonpublic = [{ ...roots[0]!, rootName: 'unexpected extra field' }];
    expect(() => planSavedExportLayout(nonpublic, request(0))).toThrow(/描述/);
    const layoutOverride = { ...request(0), layout: 'music_album_mv' };
    expect(() => planSavedExportLayout(set, layoutOverride)).toThrow(/参数/);
  });

  it('uses a real UTC calendar day and a canonical independent project slug on any platform', () => {
    expect(planSavedExportLayout(roots, { ...request(0), utcDate: '2000-02-29', slug: 'a' }).relativeDirectory).toBe('2000-02-29/a');
    for (const utcDate of ['2027-02-29', '1900-02-29', '2028-04-31', '2028-2-3', '2028-02-29T01:00:00Z', '2028-02-29\n']) {
      expect(() => planSavedExportLayout(roots, { ...request(0), utcDate })).toThrow(/UTC/);
    }
    for (const slug of ['Paper-Boat', 'paper boat', 'paper--boat', 'paper-boat ', 'paper-boat\n', 'aux', 'com1', 'a'.repeat(49)]) {
      expect(() => planSavedExportLayout(roots, { ...request(0), slug })).toThrow(/短名/);
    }
    expect(() => planSavedExportLayout(roots, { ...request(0), projectLabel: '   ' })).toThrow(/显示名称/);
  });

  it('requires explicit square cover roles in order, from one single to an EP and twelve tracks', () => {
    const single = planSavedExportLayout(roots, request(3, [png(1, 'single_cover')]));
    expect(single.files.map(f => f.path)).toEqual([directory + '/covers/single-01.png']);
    const batch = [png(0, 'ep_cover'), ...Array.from({ length: 12 }, (_, i) => png(i + 1, 'single_cover'))];
    const plan = planSavedExportLayout(roots, request(3, batch));
    expect(plan.files.map(f => f.assetId)).toEqual(batch.map(item => item.assetId));
    expect(plan.files.at(-1)?.path).toBe(directory + '/covers/single-12.png');
    for (const selection of [[png(1)], [png(1, 'ep_cover')], batch.slice(0, 2),
      [batch[1]!, batch[0]!, batch[2]!], [png(1, 'single_cover', { height: 600 })]]) {
      expect(() => planSavedExportLayout(roots, request(3, selection))).toThrow(/封面|角色/);
    }
    expect(() => planSavedExportLayout(roots, request(0, [png(1, 'single_cover')]))).toThrow(/角色/);
  });

  it('validates artifact metadata, ordering, counts and budgets without reading or minting image bytes', () => {
    expect(() => planSavedExportLayout(roots, request(0, []))).toThrow(/1 至 13/);
    expect(() => planSavedExportLayout(roots, request(0, Array.from({ length: 14 }, (_, i) => png(i))))).toThrow(/1 至 13/);
    expect(() => planSavedExportLayout(roots, request(0, [png(1), png(1)]))).toThrow(/PNG/);
    const extra = { ...png(1), artistNote: 'not part of the verified descriptor' };
    expect(() => planSavedExportLayout(roots, request(0, [extra]))).toThrow(/字段/);
    const videoMeta = { ...png(1), mediaType: 'video/webm' } as unknown as VerifiedExportPng;
    expect(() => planSavedExportLayout(roots, request(2, [videoMeta]))).toThrow(/PNG/);
    const maxBytes = 8 * 1024 * 1024;
    const measure = (i: number) => png(i, 'artwork', { byteLength: maxBytes });
    const batch = Array.from({ length: 5 }, (_, i) => measure(i));
    expect(planSavedExportLayout(roots, request(0, batch.slice(0, 4))).files).toHaveLength(4);
    expect(() => planSavedExportLayout(roots, request(0, batch))).toThrow(/预算/);
    const largePixels = Array.from({ length: 6 }, (_, i) => png(i, 'artwork', { width: 4_000, height: 3_000 }));
    expect(() => planSavedExportLayout(roots, request(0, largePixels))).toThrow(/预算/);
    expect(() => planSavedExportLayout(roots, request(0, [png(2, 'artwork', { sha256: 'pending' })]))).toThrow(/描述/);
  });

  it('produces stable immutable text and ordered metadata independent of later caller edits', () => {
    const enrolled = [{ ...roots[0]! }];
    const chosen = [{ ...png(4) }, { ...png(1) }];
    const key = request(0, chosen);
    const a = planSavedExportLayout(enrolled, key), b = planSavedExportLayout(enrolled, key);
    expect(a).toEqual(b);
    expect(a.files.map(f => f.assetId)).toEqual(['fixture_art_4', 'fixture_art_1']);
    expect(a.files.map(f => f.path)).toEqual([directory + '/images/art-01.png', directory + '/images/art-02.png']);
    enrolled[0]!.label = '另一个名称';
    chosen[0]!.sha256 = 'f'.repeat(64);
    expect(a).toEqual(b);
    expect(a.target.label).toBe(roots[0]!.label);
    expect(a.files[0]?.sha256).toBe(png(4).sha256);
    expect([a, a.target, a.files, a.manifest, ...a.files].every(Object.isFrozen)).toBe(true);
  });
});
