import path from 'node:path';
import { readdir, lstat } from 'node:fs/promises';
import { readFileWithinRealRoot, sniffSafeRasterImage } from './network-security.js';
import type { ModelArch, LocalInspectItem } from '../shared/types.js';

async function header(root: string, file: string) {
  const read = await readFileWithinRealRoot(root, file, {
    readVerified: async (fd, size) => {
      async function exact(n: number, offset: number) {
        const b = Buffer.alloc(n);
        for (let i = 0; i < n;) {
          const { bytesRead } = await fd.read(b, i, n - i, offset + i);
          if (!bytesRead) throw Error('截断的权重头');
          i += bytesRead;
        }
        return b;
      }
      const prefix = await exact(8, 0), n = prefix.readBigUInt64LE();
      if (!n || n > 16777216n || n + 8n > size || prefix.toString('ascii', 0, 2) === 'PK')
        throw Error('非法权重头');
      return exact(Number(n), 8);
    }
  });
  if (!read) return null;
  const data = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(read.bytes));
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  return data;
}

export async function preview(root: string, name: string) {
  if (!/\.(png|webp|jpg)$/i.test(name) || name.includes('..') || name.includes(':')) return null;
  const file = await readFileWithinRealRoot(root, path.join(root, name), { maxBytes: 16777216 });
  const type = file && sniffSafeRasterImage(file.bytes);
  return type && file ? { bytes: file.bytes, mime: type.mime } : null;
}

function parseJson(s: string) {
  try { return JSON.parse(s); } catch { return null; }
}

export async function inspectLocal(roots: string[], arch: ModelArch, query = '', filename = '', signal?: AbortSignal) {
  const items: LocalInspectItem[] = [];
  async function scan(root: string, dir: string) {
    if (!(await lstat(dir)).isDirectory()) return;
    for (const e of await readdir(dir, { withFileTypes: true })) {
      signal?.throwIfAborted();
      const file = path.join(dir, e.name);
      if (e.isDirectory()) { await scan(root, file); continue; }
      const name = path.relative(root, file).split(path.sep).join('/');
      if (!e.isFile() || !name.toLowerCase().endsWith('.safetensors') || (filename && name !== filename)) continue;
      const data = await header(root, file).catch(() => null);
      if (!data) continue;
      const m = data.__metadata__ ?? {};
      const hints = [m.ss_base_model_version, m['modelspec.architecture'], m.ss_network_module, ...Object.keys(data)].join(' ');
      const detectedArch: ModelArch = /qwen|krea/i.test(hints) ? 'krea2' : /double_blocks|single_blocks|flux/i.test(hints) ? 'flux' :
        /lora_te[12]_|sdxl|sd_xl|illustrious|noob|pony/i.test(hints) ? 'illustrious' : 'universal';
      const counts = new Map<string, number>();
      function add(tag: unknown, n = 1) {
        if (typeof tag !== 'string' || !Number.isFinite(n) || n <= 0) return;
        const t = tag.trim().toLowerCase();
        if (t && t.length <= 256 && !/^(masterpiece|best[ _]quality|\d+(girls?|boys?)|solo|highres|absurdres)$/i.test(t))
          counts.set(t, (counts.get(t) ?? 0) + n);
      }
      const freq = typeof m.ss_tag_frequency === 'string' ? parseJson(m.ss_tag_frequency) : m.ss_tag_frequency;
      for (const v of Object.values(freq ?? {})) if (v && typeof v === 'object')
        for (const [t, n] of Object.entries(v)) add(t, Number(n));
      for (const tag of String(m['modelspec.trigger_phrase'] ?? '').split(',')) add(tag);
      const stem = name.slice(0, -12);
      for (const ext of ['.civitai.info', '.json']) {
        const side = await readFileWithinRealRoot(root, path.join(root, stem + ext), { maxBytes: 262144 }).catch(() => null);
        const words = side && parseJson(side.bytes.toString())?.trainedWords;
        if (Array.isArray(words)) for (const word of words) add(word);
      }
      const triggerWords = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)!).slice(0, 12);
      if (![name, ...triggerWords].join(' ').toLowerCase().includes(query.toLowerCase())) continue;
      let previewUrl: string | null = null;
      for (const ext of ['.preview.png', '.preview.webp', '.preview.jpg', '.png', '.webp']) {
        if (await preview(root, stem + ext).catch(() => null)) {
          previewUrl = '/comfy-scratch/api/media/view?type=lora_preview&filename=' + encodeURIComponent(stem + ext);
          break;
        }
      }
      const compatibleWithActiveArch = arch === 'universal' || detectedArch === 'universal' || arch === detectedArch;
      items.push({
        filename: name, triggerWords, detectedArch, compatibleWithActiveArch, previewUrl,
        totalFrequency: [...counts.values()].reduce((a, b) => a + b, 0), uniqueTags: counts.size,
        training: Object.fromEntries(['ss_num_epochs', 'ss_steps', 'ss_network_dim', 'ss_network_alpha', 'ss_mixed_precision'].map(k => [k, String(m[k] ?? '').slice(0, 80)])),
        messageZh: !compatibleWithActiveArch ? '底座不兼容，请切换画布架构后再挂载' : detectedArch === 'universal' ? '底座未知，请人工确认' : '底座匹配'
      });
    }
  }
  for (const root of roots) await scan(root, root);
  return items;
}
