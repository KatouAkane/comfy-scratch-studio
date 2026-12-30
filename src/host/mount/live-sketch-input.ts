import { createHash, randomUUID } from 'node:crypto';
import { chmod, lstat, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { MeasuredInputImageInfo } from '../../shared/index.js';
import { readFileWithinRealRoot, sniffSafeRasterImage, writeFileAtomicallyWithinRealRoot } from '../network-security.js';

const MAX_PNG = 1280 * 1024;
const MAX_EDGE = 512;
const ALLOWED_CHUNKS = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'sRGB', 'gAMA', 'cHRM', 'pHYs']);
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function inspectSketchPng(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 33 || bytes.length > MAX_PNG || !bytes.subarray(0, 8).equals(PNG_MAGIC) ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  // Apply stricter dimensions before any inflate, then use the existing full raster guard.
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > MAX_EDGE || height > MAX_EDGE) return null;
  let offset = 8;
  for (let count = 0; count < 512 && offset + 12 <= bytes.length; count++) {
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    const next = offset + 12 + bytes.readUInt32BE(offset);
    if (next > bytes.length || !ALLOWED_CHUNKS.has(type) || (offset !== 8 && type === 'IHDR')) return null;
    if (type === 'IEND') {
      if (next !== bytes.length) return null;
      const raster = sniffSafeRasterImage(bytes);
      return raster?.mime === 'image/png' ? { width, height } : null;
    }
    offset = next;
  }
  return null;
}

export function readLiveSketchPng(value: unknown): Buffer | null {
  if (typeof value !== 'string' || !value.length || value.length > 4 * Math.ceil(MAX_PNG / 3) ||
      value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const bytes = Buffer.from(value, 'base64');
  return inspectSketchPng(bytes) ? bytes : null;
}

/** Own only this generation's unique private file; no shared cache eviction and no mutable input fallback. */
export async function freezeLiveSketchPng(
  rootDir: string, bytes: Uint8Array, signal: AbortSignal, isCurrent: () => boolean,
): Promise<{ readonly image: MeasuredInputImageInfo; cleanup(): Promise<void> } | null> {
  if (signal.aborted || !isCurrent()) return null;
  const data = Buffer.from(bytes);
  const raster = inspectSketchPng(data);
  if (!raster) return null;
  const relative = '_live_sketch/' + randomUUID() + '.png';
  const fingerprint = 'sha256:' + createHash('sha256').update(data).digest('hex');
  const file = await writeFileAtomicallyWithinRealRoot({ rootDir, targetPath: path.join(rootDir, relative), data });
  const identity = await lstat(file.canonicalPath, { bigint: true });
  const owned = (current: typeof identity): boolean => current.isFile() && !current.isSymbolicLink() &&
    current.nlink === 1n && current.dev === identity.dev && current.ino === identity.ino;
  async function cleanup(): Promise<void> {
    const current = await lstat(file.canonicalPath, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!current) return;
    if (!owned(current)) throw Error('Sketch temporary input identity changed');
    const read = await readFileWithinRealRoot(file.realRoot, file.canonicalPath, { maxBytes: MAX_PNG });
    if (!read || 'sha256:' + createHash('sha256').update(read.bytes).digest('hex') !== fingerprint ||
        !owned(await lstat(file.canonicalPath, { bigint: true }))) throw Error('Sketch temporary input is not owned');
    if (process.platform === 'win32') await chmod(file.canonicalPath, 0o600);
    await unlink(file.canonicalPath);
  }
  try {
    if (!owned(identity)) throw Error('Sketch temporary input is not a private file');
    await chmod(file.canonicalPath, 0o444);
    if (signal.aborted || !isCurrent()) { await cleanup(); return null; }
    return {
      image: { ...raster, valid: true, mime: 'image/png', sourcePath: relative, fingerprint,
        frozenRelPath: relative, frozenAbsPath: file.canonicalPath },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
