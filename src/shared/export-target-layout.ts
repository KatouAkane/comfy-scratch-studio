export const SAVED_EXPORT_LAYOUTS = Object.freeze([
  'generic_project', 'illustrated_book', 'video_storyboard', 'music_album_mv',
] as const);
export type SavedExportLayout = (typeof SAVED_EXPORT_LAYOUTS)[number];

/** Public view of a host-enrolled destination. A root ID is not permission to write. */
export interface SavedExportTarget {
  readonly rootId: string;
  readonly label: string;
  readonly layout: SavedExportLayout;
}

export type SavedExportArtworkRole = 'artwork' | 'ep_cover' | 'single_cover';

/** The caller must already have verified the selected static PNG; this module never reads or verifies its bytes. */
export interface VerifiedExportPng {
  readonly assetId: string;
  readonly role: SavedExportArtworkRole;
  readonly mediaType: 'image/png';
  readonly width: number;
  readonly height: number;
  readonly byteLength: number;
  readonly sha256: string;
}

export interface SavedExportPreviewRequest {
  readonly rootId: string;
  /** Only display text, never converted into a directory or serialized into the manifest. */
  readonly projectLabel: string;
  /** Canonical UTC calendar day chosen by the caller. No current-time fallback. */
  readonly utcDate: string;
  readonly slug: string;
  readonly assets: readonly VerifiedExportPng[];
}

const ROOT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const ASSET_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u;
const SHA256 = /^[0-9a-f]{64}$/u;
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const DEVICE_NAMES = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/u;
const MAX_ASSETS = 13;
const MAX_ASSET_BYTES = 8 * 1024 * 1024;
const MAX_BATCH_BYTES = 32 * 1024 * 1024;
const MAX_DIMENSION = 4096;
const MAX_ASSET_PIXELS = 12_000_000;
const MAX_BATCH_PIXELS = 64_000_000;

function need(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

function closed(value: unknown, fields: readonly string[], message: string): void {
  need(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === fields.length && fields.every(key => {
      const prop = Object.getOwnPropertyDescriptor(value, key);
      return prop?.enumerable && 'value' in prop;
    }), message);
}

function boundedList(value: readonly unknown[], max: number, message: string): void {
  need(Array.isArray(value) && value.length >= 1 && value.length <= max &&
    Reflect.ownKeys(value).length === value.length + 1, message);
  for (let i = 0; i < value.length; i++) {
    const prop = Object.getOwnPropertyDescriptor(value, i);
    need(prop?.enumerable && 'value' in prop, message);
  }
}

function label(raw: string): string {
  need(typeof raw === 'string' && raw.length <= 120 &&
    !/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(raw), '投递显示名称无效。');
  const clean = raw.trim().normalize('NFC');
  need(clean.length > 0 && clean.length <= 80, '投递显示名称无效。');
  return clean;
}

function day(raw: string): string {
  need(typeof raw === 'string' && /^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$/u.test(raw), '请使用 UTC 日历日期。');
  const stamp = new Date(raw + 'T00:00:00.000Z');
  need(Number.isFinite(stamp.getTime()) && stamp.toISOString().slice(0, 10) === raw, '请使用 UTC 日历日期。');
  return raw;
}

function slug(raw: string): string {
  need(typeof raw === 'string' && raw.length <= 48 && SLUG.test(raw) && !DEVICE_NAMES.test(raw), '请使用安全的小写项目短名。');
  return raw;
}

function rootKey(raw: string): string {
  need(typeof raw === 'string' && ROOT_ID.test(raw), '投递槽标识无效。');
  return raw;
}

function positiveWhole(raw: number, maximum: number): boolean {
  return Number.isSafeInteger(raw) && raw > 0 && raw <= maximum;
}

/** A deterministic preview. No destination lookup, directory access, file opening, or authorization. */
export function planSavedExportLayout(roots: readonly SavedExportTarget[], request: SavedExportPreviewRequest) {
  boundedList(roots, 8, '工作台必须提供 1 至 8 个命名投递槽。');
  closed(request, ['rootId', 'projectLabel', 'utcDate', 'slug', 'assets'], '投递预览参数无效。');
  const rootId = rootKey(request.rootId), seenRoots = new Set<string>();
  let target: Readonly<SavedExportTarget> | undefined;
  for (let i = 0; i < roots.length; i++) {
    const row = roots[i]!;
    closed(row, ['rootId', 'label', 'layout'], '投递槽描述无效。');
    const id = rootKey(row.rootId), name = label(row.label);
    need(!seenRoots.has(id) && SAVED_EXPORT_LAYOUTS.includes(row.layout), '投递槽标识重复或布局无效。');
    seenRoots.add(id);
    if (id === rootId) target = Object.freeze({ rootId: id, label: name, layout: row.layout });
  }
  need(target, '当前工作台未提供这个投递槽。');
  const { layout } = target;
  const projectLabel = label(request.projectLabel);
  const utcDate = day(request.utcDate), projectSlug = slug(request.slug);
  const relativeDirectory = utcDate + '/' + projectSlug;
  const { assets } = request;
  boundedList(assets, MAX_ASSETS, '请选择 1 至 13 张已核验的 PNG。');
  const isMusic = layout === 'music_album_mv', isEp = isMusic && assets.length > 1;
  need(!isEp || assets.length >= 3, 'EP 封面需要一张主封及 2 至 12 张单曲封面。');

  const entries = [];
  const files = [];
  const seenAssets = new Set<string>();
  let sum = 0, pixels = 0;
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i]!;
    closed(asset, ['assetId', 'role', 'mediaType', 'width', 'height', 'byteLength', 'sha256'], 'PNG 描述字段无效。');
    const { assetId, role, mediaType, width, height, byteLength, sha256 } = asset;
    need(typeof assetId === 'string' && ASSET_ID.test(assetId) && !seenAssets.has(assetId) && mediaType === 'image/png' &&
      typeof sha256 === 'string' && SHA256.test(sha256) && positiveWhole(byteLength, MAX_ASSET_BYTES) &&
      positiveWhole(width, MAX_DIMENSION) && positiveWhole(height, MAX_DIMENSION) && width * height <= MAX_ASSET_PIXELS &&
      (pixels += width * height) <= MAX_BATCH_PIXELS && (sum += byteLength) <= MAX_BATCH_BYTES, 'PNG 描述无效或超过预算。');
    seenAssets.add(assetId);
    const expectedRole: SavedExportArtworkRole = isMusic ? (isEp && i === 0 ? 'ep_cover' : 'single_cover') : 'artwork';
    need(role === expectedRole && (!isMusic || width === height), '图像角色、顺序或方形封面尺寸不匹配。');
    const index = String(i + 1).padStart(2, '0');
    let path: string;
    switch (layout) {
      case 'generic_project': path = 'images/art-' + index + '.png'; break;
      case 'illustrated_book': path = 'assets/illust/vol01/illust-' + index + '.png'; break;
      case 'video_storyboard': path = 'input/shot-' + index + '_clean_base.png'; break;
      case 'music_album_mv':
        path = role === 'ep_cover' ? 'covers/ep.png' : 'covers/single-' + String(i + (isEp ? 0 : 1)).padStart(2, '0') + '.png';
        break;
    }
    const metadata = { path, role, mediaType, width, height, byteLength, sha256 };
    entries.push(metadata);
    files.push(Object.freeze({ ...metadata, path: relativeDirectory + '/' + path, assetId }));
  }

  // A candidate batch index, not a read or update of an existing index. Its paths are relative to the index itself.
  const content = JSON.stringify({ schema: 'ComfyScratch/saved-export/1', layout, utcDate, slug: projectSlug, files: entries }) + '\n';
  return Object.freeze({ status: 'preview_only' as const, target, projectLabel, relativeDirectory,
    files: Object.freeze(files), manifest: Object.freeze({ path: relativeDirectory + '/export-manifest.json', content }) });
}
