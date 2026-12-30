import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createValidGgufBuffer } from './gguf-generator.js';
import { createValidSafetensorsBuffer } from './lora-hub-simulator.js';

export interface ZipEntryInput {
  readonly name: string;
  readonly content: Buffer | string;
  readonly unixMode?: number;
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      const mask = -(crc & 1);
      crc = (crc >>> 1) ^ (0xedb88320 & mask);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a standards-compliant uncompressed (`STORE`, method 0) PKZIP buffer in pure Node
 * for deterministic testing of release extraction and adversarial Zip-Slip rejection.
 */
export function buildUncompressedZipBuffer(entries: readonly ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, 'utf8');
    const dataBytes = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, 'utf8');
    const sum = crc32(dataBytes);
    const externalAttr = ((entry.unixMode ?? 0o100644) << 16) >>> 0;

    const localHeader = Buffer.alloc(30 + nameBytes.length);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(0, 8); // Compression method: 0 (STORE)
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0, 12); // Mod date
    localHeader.writeUInt32LE(sum, 14);
    localHeader.writeUInt32LE(dataBytes.length, 18);
    localHeader.writeUInt32LE(dataBytes.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra len
    nameBytes.copy(localHeader, 30);

    localParts.push(localHeader, dataBytes);

    const centralHeader = Buffer.alloc(46 + nameBytes.length);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by Unix
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(0, 10); // STORE
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(sum, 16);
    centralHeader.writeUInt32LE(dataBytes.length, 20);
    centralHeader.writeUInt32LE(dataBytes.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttr, 38);
    centralHeader.writeUInt32LE(localOffset, 42);
    nameBytes.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    localOffset += localHeader.length + dataBytes.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

export interface BootstrapSimulatorOptions {
  readonly stepDelayMs?: number;
  readonly injectZipSlipEntry?: boolean;
  readonly injectCorruptModelHeader?: boolean;
  /** Interrupts the first download attempt of any model after N bytes to test HTTP 206 Range resume. */
  readonly interruptFirstModelDownloadAfterBytes?: number;
}

export class BootstrapSimulator {
  private server: Server | null = null;
  private boundOrigin = '';
  private readonly stepDelayMs: number;
  private injectZipSlipEntry: boolean;
  private injectCorruptModelHeader: boolean;
  private interruptFirstAfterBytes: number | null;
  private readonly interruptedOnceKeys = new Set<string>();
  private range206ServedCount = 0;

  constructor(options?: BootstrapSimulatorOptions) {
    this.stepDelayMs = Math.max(5, options?.stepDelayMs ?? 25);
    this.injectZipSlipEntry = options?.injectZipSlipEntry ?? false;
    this.injectCorruptModelHeader = options?.injectCorruptModelHeader ?? false;
    this.interruptFirstAfterBytes =
      typeof options?.interruptFirstModelDownloadAfterBytes === 'number'
        ? options.interruptFirstModelDownloadAfterBytes
        : null;
  }

  get baseUrl(): string {
    return this.boundOrigin;
  }

  get rangeResumeHits(): number {
    return this.range206ServedCount;
  }

  get stepTickMs(): number {
    return this.stepDelayMs;
  }

  setFaults(faults: {
    readonly injectZipSlipEntry?: boolean;
    readonly injectCorruptModelHeader?: boolean;
    readonly interruptFirstModelDownloadAfterBytes?: number | null;
  }): void {
    if (faults.injectZipSlipEntry !== undefined) {
      this.injectZipSlipEntry = faults.injectZipSlipEntry;
    }
    if (faults.injectCorruptModelHeader !== undefined) {
      this.injectCorruptModelHeader = faults.injectCorruptModelHeader;
    }
    if (faults.interruptFirstModelDownloadAfterBytes !== undefined) {
      this.interruptFirstAfterBytes = faults.interruptFirstModelDownloadAfterBytes;
    }
  }

  async start(): Promise<{ readonly baseUrl: string }> {
    if (this.server && this.boundOrigin) {
      return { baseUrl: this.boundOrigin };
    }
    const srv = createServer((req, res) => this.handleRequest(req, res));
    await new Promise<void>((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        srv.removeListener('error', reject);
        resolve();
      });
    });
    const addr = srv.address() as AddressInfo;
    this.server = srv;
    this.boundOrigin = `http://127.0.0.1:${addr.port}`;
    return { baseUrl: this.boundOrigin };
  }

  async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundOrigin = '';
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    if (pathname === '/probe/pypi' || pathname === '/probe/mirror') {
      res.statusCode = 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === '/releases/comfyui-stable.zip') {
      const entries: ZipEntryInput[] = [
        {
          name: 'ComfyUI-release/main.py',
          content: '# Simulated ComfyUI entrypoint\nprint("ComfyUI ready")\n',
        },
        {
          name: 'ComfyUI-release/requirements.txt',
          content: 'safetensors>=0.4.2\neinops\n',
        },
      ];
      if (this.injectZipSlipEntry) {
        entries.push({
          name: 'ComfyUI-release/../../escaped_evil.txt',
          content: 'pwned',
        });
      }
      const zipBuf = buildUncompressedZipBuffer(entries);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.setHeader('content-length', String(zipBuf.length));
      res.end(zipBuf);
      return;
    }

    if (pathname.startsWith('/models/')) {
      const modelKey = pathname.slice('/models/'.length);
      const isGgufTarget = modelKey.toLowerCase().endsWith('.gguf');
      const fullPayload = this.injectCorruptModelHeader
        ? Buffer.from('PK\x03\x04corrupt_zip_disguised_as_model_payload_padding_bytes', 'utf8')
        : isGgufTarget
          ? createValidGgufBuffer({ modelName: modelKey })
          : createValidSafetensorsBuffer({
              metadata: {
                sim_model: modelKey,
                format: 'pt',
              },
              tensorByteLength: 512,
            }).buffer;

      const rangeHeader = req.headers.range;
      let startOffset = 0;
      if (typeof rangeHeader === 'string') {
        const m = /^bytes=(\d+)-$/i.exec(rangeHeader.trim());
        if (m) {
          const parsed = Number.parseInt(m[1]!, 10);
          if (Number.isFinite(parsed) && parsed > 0 && parsed < fullPayload.length) {
            startOffset = parsed;
            this.range206ServedCount += 1;
          }
        }
      }

      const strongEtag = `"${createHash('sha256').update(fullPayload).digest('hex')}"`;
      if (
        startOffset === 0 &&
        this.interruptFirstAfterBytes !== null &&
        !this.interruptedOnceKeys.has(modelKey)
      ) {
        this.interruptedOnceKeys.add(modelKey);
        const cutBytes = Math.min(fullPayload.length - 4, Math.max(8, this.interruptFirstAfterBytes));
        res.statusCode = 200;
        res.setHeader('etag', strongEtag);
        res.setHeader('accept-ranges', 'bytes');
        res.setHeader('content-type', 'application/octet-stream');
        res.setHeader('content-length', String(fullPayload.length));
        res.flushHeaders();
        res.write(fullPayload.subarray(0, cutBytes));
        setTimeout(() => {
          res.socket?.destroy();
        }, 15);
        return;
      }

      const slice = fullPayload.subarray(startOffset);
      res.statusCode = startOffset > 0 ? 206 : 200;
      res.setHeader('etag', strongEtag);
      res.setHeader('accept-ranges', 'bytes');
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(slice.length));
      if (startOffset > 0) {
        res.setHeader(
          'content-range',
          `bytes ${startOffset}-${fullPayload.length - 1}/${fullPayload.length}`,
        );
      }
      res.end(slice);
      return;
    }

    res.statusCode = 404;
    res.end('Not found');
  }
}
