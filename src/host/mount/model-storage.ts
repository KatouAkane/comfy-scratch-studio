import { createHash, randomBytes } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, realpath, open, opendir, rename, unlink, link, mkdir, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { CURATED_BASE_MODEL_PACKS } from '../../shared/model-packs.js';
import type {
  ModelStorageEntry, ModelStorageOperation, ModelStoragePlan, ModelStorageResult,
  ModelStorageRoot, ModelStorageScan, ModelStorageStatus,
} from '../../shared/model-storage.js';
import { verifyGgufFile } from '../gguf-security.js';
import { verifySafetensorsFile } from '../lora-hub.js';
import { isPathInsideRoot, withCrossProcessFileLock, runWithWeightCommitLock } from '../network-security.js';

const MAX_NODES = 16_384;
const MAX_ROWS = 768;
const MAX_COPY = 25 * 2 ** 30;
const MAX_HASH = 96 * 2 ** 30;
const STALE_MS = 7 * 24 * 60 * 60_000;
const PLAN_MS = 3 * 60_000;
const CATEGORIES = new Set(['loras', 'checkpoints', 'clip', 'text_encoders', 'vae', 'unet',
  'diffusion_models', 'upscale_models', 'controlnet', 'clip_vision', 'ipadapter', 'embeddings']);
const WEIGHT = /\.(?:safetensors|gguf)$/iu;
const PART = /\.(?:safetensors|gguf)(?:\.import-[\da-f]{24})?\.part(?:\.[\da-f]{12})?$/iu;
const META = /\.(?:safetensors|gguf)\.part\.meta\.json$/iu;
const catalog = new Map(CURATED_BASE_MODEL_PACKS.flatMap(pack => pack.files.map(file =>
  [(file.subfolder + '/' + file.filename).toLowerCase(), file] as const)));

export class ModelStorageError extends Error {
  constructor(readonly code: string, message: string, readonly status = 409) { super(message); }
}
function changed(): never {
  throw new ModelStorageError('E_STORAGE_CHANGED', '目录、文件或任务状态发生变化，请重新盘点。');
}
function denied(): never {
  throw new ModelStorageError('E_STORAGE_CONFIRMATION', '请重新选择可操作的文件并在工作台确认。', 403);
}
function abortUnless(condition: unknown): asserts condition { if (!condition) changed(); }
function absent(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === 'ENOENT'; }
function opaque(): string { return randomBytes(32).toString('hex'); }
function samePath(a: string, b: string): boolean { return path.relative(a, b) === ''; }
function safeName(value: string): boolean {
  return !!value && value.length <= 255 && !/[/:\\\x00-\x1f\x7f]|[. ]$/u.test(value) && !value.startsWith('.');
}
function safeRoot(value: string): boolean {
  return path.isAbsolute(value) && !/^[\\/]{2}/u.test(value) && !samePath(value, path.parse(value).root);
}
function identity(st: BigIntStats): string { return [st.dev, st.ino].join(':'); }
function stamp(st: BigIntStats): string { return [identity(st), st.size, st.mtimeNs, st.ctimeNs, st.nlink].join(':'); }
async function at(file: string): Promise<BigIntStats | null> {
  try { return await lstat(file, { bigint: true }); } catch (err) { if (absent(err)) return null; throw err; }
}

export interface StorageRoots { shared: string; installation?: string }
interface Entry {
  view: ModelStorageEntry;
  file: string;
  roots: string;
  dirs: string;
  stat: BigIntStats;
}
interface Plan { entry: Entry; expires: number; operation: ModelStorageOperation; destination?: string }
interface Options {
  /** Both inputs are resolved host asset roots, never supplied by a request. */
  roots(): StorageRoots;
  busy(): boolean;
  referenced(name: string): boolean;
  now?(): number;
}

/** Refuse junctions, symlinks, escaped roots and changed directory identities. */
async function checkDirectory(root: string, dir: string): Promise<string> {
  abortUnless(safeRoot(root) && isPathInsideRoot(root, dir, { allowEqual: true }));
  let current = root;
  const stamps: string[] = [];
  for (const part of ['', ...path.relative(root, dir).split(path.sep).filter(Boolean)]) {
    current = path.join(current, part);
    const st = await lstat(current, { bigint: true });
    abortUnless(st.isDirectory() && !st.isSymbolicLink() && samePath(current, await realpath(current)));
    stamps.push(identity(st));
  }
  return stamps.join('/');
}

async function validate(entry: Entry, root: string): Promise<void> {
  abortUnless(entry.dirs === await checkDirectory(root, path.dirname(entry.file)));
  const st = await at(entry.file);
  abortUnless(st && st.isFile() && !st.isSymbolicLink() && stamp(st) === stamp(entry.stat));
  abortUnless(samePath(entry.file, await realpath(entry.file)));
}

/** Read through one pinned descriptor, never from a fresh pathname after validation. */
async function digest(entry: Entry, root: string, signal?: AbortSignal, output?: FileHandle): Promise<string> {
  await validate(entry, root);
  const fd = await open(entry.file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fd.stat({ bigint: true });
    abortUnless(st.isFile() && stamp(st) === stamp(entry.stat));
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    for (let offset = 0; offset < entry.view.bytes;) {
      signal?.throwIfAborted();
      const { bytesRead } = await fd.read(buffer, 0, Math.min(buffer.length, entry.view.bytes - offset), offset);
      abortUnless(bytesRead > 0);
      const part = buffer.subarray(0, bytesRead);
      hash.update(part);
      if (output) {
        if (offset === 0 && entry.view.bytes <= 16 * 1024 &&
            (/\.gguf$/iu.test(entry.file) ? entry.view.bytes < 4096 : part.includes('"sim_model"'))) denied();
        await output.writeFile(part);
      }
      offset += bytesRead;
    }
    abortUnless(stamp(await fd.stat({ bigint: true })) === stamp(st));
    await validate(entry, root);
    return hash.digest('hex');
  } finally { await fd.close(); }
}

/** Each host owns a bounded inventory and a separate, expiring approval cache. */
export class ModelStorage {
  private inventory = new Map<string, Entry>();
  private readonly plans = new Map<string, Plan>();
  private scanning = false;
  private readonly now: () => number;
  constructor(private readonly opts: Options) { this.now = opts.now ?? Date.now; }

  private resolve(): StorageRoots {
    const roots = this.opts.roots();
    abortUnless(safeRoot(roots.shared));
    const shared = path.resolve(roots.shared);
    const installation = roots.installation && safeRoot(roots.installation) ? path.resolve(roots.installation) : '';
    return installation && !samePath(installation, shared) ? { shared, installation } : { shared };
  }

  async scan(signal?: AbortSignal): Promise<ModelStorageScan> {
    if (this.scanning) throw new ModelStorageError('E_STORAGE_BUSY', '正在盘点，请稍候。');
    this.scanning = true;
    try { return await this.inspect(signal); } finally { this.scanning = false; }
  }

  private async inspect(signal?: AbortSignal): Promise<ModelStorageScan> {
    const roots = this.resolve();
    const snapshot = JSON.stringify(roots);
    const inventory = new Map<string, Entry>();
    const counts = new Map<number, number>();
    const byCategory: Record<string, number> = Object.create(null);
    let remaining = MAX_NODES, totalBytes = 0, truncated = false;
    const walk = async (key: ModelStorageRoot, root: string, dir: string, depth: number): Promise<void> => {
      if (depth > 8 || remaining <= 0 || inventory.size >= MAX_ROWS) { truncated = true; return; }
      let dirs: string;
      try { dirs = await checkDirectory(root, dir); }
      catch (err) { if (!absent(err)) truncated = true; return; }
      const stream = await opendir(dir);
      for await (const item of stream) {
        signal?.throwIfAborted();
        if (--remaining < 0 || inventory.size >= MAX_ROWS) { truncated = true; break; }
        if (item.isSymbolicLink() || !safeName(item.name)) continue;
        const file = path.join(dir, item.name);
        if (item.isDirectory()) { await walk(key, root, file, depth + 1); continue; }
        if (!item.isFile() || !(WEIGHT.test(item.name) || PART.test(item.name) || META.test(item.name))) continue;
        const relativePath = path.relative(path.join(root, 'models'), file).split(path.sep).join('/');
        if (relativePath.length > 480) { truncated = true; continue; }
        const stat = await at(file);
        if (!stat?.isFile() || stat.isSymbolicLink() || stat.nlink !== 1n || stat.ino === 0n) continue;
        if (dirs !== await checkDirectory(root, dir)) changed();
        const bytes = Number(stat.size);
        if (!Number.isSafeInteger(totalBytes + bytes)) { truncated = true; continue; }
        const category = relativePath.includes('/') ? relativePath.split('/')[0]! : 'other';
        const known = catalog.has(relativePath.toLowerCase());
        const status: ModelStorageStatus = PART.test(item.name) ? 'partial' : META.test(item.name) || !bytes ? 'orphan'
          : known ? 'curated' : 'external';
        if (META.test(item.name) && await at(file.slice(0, -'.meta.json'.length))) continue;
        const id = opaque();
        const view: ModelStorageEntry = { id, root: key, relativePath, category, bytes, status, action: null };
        const entry = { view, file, stat, dirs, roots: snapshot };
        let action: ModelStorageOperation | null = null;
        if (key === 'shared' && await this.cleanupAllowed(entry)) action = 'cleanup';
        if (key === 'installation' && bytes > 0 && bytes <= MAX_COPY && WEIGHT.test(item.name) &&
            CATEGORIES.has(category) && !await at(path.join(roots.shared, 'models', category, item.name))) action = 'archive';
        if (action) entry.view = { ...view, action };
        inventory.set(id, entry);
        if (bytes && WEIGHT.test(item.name)) counts.set(bytes, (counts.get(bytes) ?? 0) + 1);
        byCategory[category] = (byCategory[category] ?? 0) + bytes;
        totalBytes += bytes;
      }
    };
    for (const key of ['shared', 'installation'] as const) {
      const root = roots[key];
      if (root) await walk(key, root, path.join(root, 'models'), 0);
    }
    // Only equal-size candidates incur hashing. Duplicate is an advisory, not delete authority.
    const seen = new Set<string>();
    let budget = MAX_HASH;
    for (const entry of inventory.values()) {
      const { bytes, root } = entry.view;
      if ((counts.get(bytes) ?? 0) < 2 || !WEIGHT.test(entry.file)) continue;
      if (bytes > budget || bytes > MAX_COPY) { truncated = true; continue; }
      budget -= bytes;
      const sha = await digest(entry, roots[root]!, signal);
      if (seen.has(sha)) entry.view = { ...entry.view, status: 'duplicate', action: null };
      seen.add(sha);
    }
    signal?.throwIfAborted();
    abortUnless(snapshot === JSON.stringify(this.resolve()));
    this.inventory = inventory;
    return { entries: Array.from(inventory.values(), row => ({ ...row.view })), totalBytes, byCategory, truncated };
  }

  private async cleanupAllowed(entry: Entry): Promise<boolean> {
    const { file, stat } = entry;
    if (this.now() - Number(stat.mtimeMs) < STALE_MS || (WEIGHT.test(file) && stat.size > 0n)) return false;
    // A partial can refer to the same logical name as a pending or restored workspace.
    const basename = path.basename(file);
    const model = basename.replace(/(?:\.import-[\da-f]{24})?\.part(?:\.[\da-f]{12}|\.meta\.json)?$/iu, '');
    if (this.opts.referenced(basename) || (model !== basename && this.opts.referenced(model))) return false;
    // Never remove a usable weight, an active/resumable transfer or a fresh partial.
    if (PART.test(file)) return !await at(file + '.meta.json');
    if (META.test(file)) return !await at(file.slice(0, -'.meta.json'.length));
    return !stat.size && WEIGHT.test(file) && !catalog.has(entry.view.relativePath.toLowerCase());
  }

  private async review(entry: Entry): Promise<StorageRoots> {
    const roots = this.resolve();
    if (this.opts.busy() || JSON.stringify(roots) !== entry.roots || !entry.view.action) changed();
    await validate(entry, roots[entry.view.root]!);
    if (entry.view.action === 'cleanup' && !await this.cleanupAllowed(entry)) denied();
    return roots;
  }

  async prepare(operation: unknown, ids: unknown): Promise<ModelStoragePlan> {
    if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== 'string') denied();
    const entry = this.inventory.get(ids[0]);
    if (!entry || !entry.view.action || entry.view.action !== operation) denied();
    const roots = await this.review(entry);
    const destination = await checkDirectory(roots.shared, path.join(roots.shared, 'models'));
    const expiresAt = this.now() + PLAN_MS;
    for (const [key, plan] of this.plans) if (plan.expires <= this.now()) this.plans.delete(key);
    if (this.plans.size >= 16) throw new ModelStorageError('E_STORAGE_PLANS', '待确认项目过多，请稍后重新盘点。');
    const ticket = opaque();
    this.plans.set(ticket, { entry, operation: entry.view.action, expires: expiresAt, destination });
    return { operation: entry.view.action, ticket, expiresAt, entries: [{ ...entry.view }], totalBytes: entry.view.bytes };
  }

  async commit(ticket: unknown, confirmed: unknown, signal?: AbortSignal): Promise<ModelStorageResult> {
    if (typeof ticket !== 'string' || confirmed !== true) denied();
    const plan = this.plans.get(ticket);
    this.plans.delete(ticket); // Claim before the first await, even if revalidation fails.
    if (!plan || plan.expires <= this.now()) denied();
    const entry = plan.entry;
    const roots = await this.review(entry);
    const root = roots.shared;
    const models = path.join(root, 'models');
    abortUnless(plan.destination === await checkDirectory(root, models));
    const target = plan.operation === 'archive' ? path.join(models, entry.view.category, path.basename(entry.file)) : entry.file;
    const guard = () => {
      signal?.throwIfAborted();
      abortUnless(!this.opts.busy() && JSON.stringify(this.resolve()) === entry.roots);
      if (plan.operation === 'cleanup' && this.opts.referenced(path.basename(entry.file))) denied();
    };
    return withCrossProcessFileLock(root, path.join(models, '.model-storage.lock'), () =>
      runWithWeightCommitLock(target, async () => {
        if (plan.expires <= this.now()) denied();
        await this.review(entry);
        abortUnless(plan.destination === await checkDirectory(root, models));
        guard();
        if (plan.operation === 'archive') await this.archive(entry, roots, target, guard, signal);
        else await this.cleanup(entry, root, guard);
        this.inventory.delete(entry.view.id);
        return { affected: [entry.view.id], bytes: entry.view.bytes };
      }), { timeoutMs: 3_000, staleMs: 60 * 60_000 });
  }

  private async cleanup(entry: Entry, root: string, guard: () => void): Promise<void> {
    const parent = path.dirname(entry.file);
    const holding = path.join(parent, '.storage-review-' + opaque());
    await validate(entry, root);
    guard();
    await rename(entry.file, holding);
    try {
      const held = await at(holding);
      abortUnless(held !== null && held.isFile() && held.nlink === 1n && identity(held) === identity(entry.stat) &&
        held.size === entry.stat.size && held.mtimeNs === entry.stat.mtimeNs);
      abortUnless(await this.cleanupAllowed(entry) && entry.dirs === await checkDirectory(root, parent));
      const checked = await at(holding);
      abortUnless(checked && stamp(held) === stamp(checked));
      guard();
      await unlink(holding);
    } catch (err) {
      // Never clobber a replacement file during rollback. A refused restore leaves the held bytes intact.
      if (entry.dirs === await checkDirectory(root, parent) && !await at(entry.file)) {
        const held = await at(holding);
        if (held?.isFile() && held.nlink === 1n) { await link(holding, entry.file); await unlink(holding); }
      }
      throw err;
    }
  }

  private async archive(entry: Entry, roots: StorageRoots, target: string, guard: () => void, signal?: AbortSignal): Promise<void> {
    // Copy; never move the source, displace an installed model or import an unverified extension.
    const root = roots.shared;
    const parent = path.dirname(target);
    const name = path.basename(target);
    if (!roots.installation || !WEIGHT.test(name) || !CATEGORIES.has(entry.view.category) ||
        !safeName(name) || entry.view.bytes > MAX_COPY) denied();
    await mkdir(parent).catch(err => { if (err.code !== 'EEXIST') throw err; });
    const before = await checkDirectory(root, parent);
    if (await at(target)) changed();
    const temp = path.join(parent, '.storage-import-' + opaque() + '.part');
    const output = await open(temp, 'wx', 0o600);
    const created = await output.stat({ bigint: true }).catch(async (err: unknown) => {
      await output.close();
      throw err;
    });
    try {
      let sha: string;
      try {
        sha = await digest(entry, roots.installation, signal, output);
        await output.sync();
      } finally { await output.close(); }
      const expected = catalog.get((entry.view.category + '/' + name).toLowerCase())?.sha256;
      if (expected && expected.toLowerCase() !== sha) denied();
      const copied = await at(temp);
      abortUnless(copied !== null && copied.isFile() && copied.nlink === 1n && identity(created) === identity(copied) && copied.size === entry.stat.size);
      abortUnless(before === await checkDirectory(root, parent));
      const verified = /\.gguf$/iu.test(name) ? await verifyGgufFile(temp) : await verifySafetensorsFile(temp);
      abortUnless(verified.sizeBytes === entry.view.bytes);
      await validate(entry, roots.installation);
      abortUnless(before === await checkDirectory(root, parent));
      const ready = await at(temp);
      abortUnless(ready && stamp(ready) === stamp(copied));
      guard();
      await link(temp, target); // Exclusive publication: EEXIST is a refusal, never a replacement.
    } finally {
      if (before === await checkDirectory(root, parent)) {
        const current = await at(temp);
        if (current?.isFile() && identity(current) === identity(created)) await unlink(temp);
      }
    }
  }
}
