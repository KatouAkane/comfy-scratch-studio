import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CuratedCustomNodeId } from '../shared/types.js';
import { buildUncompressedZipBuffer } from './bootstrap-simulator.js';

export interface CustomNodeSimulatorOptions {
  readonly host?: string;
  readonly port?: number;
}

const NODE_ZIP_SPEC: Readonly<
  Record<
    CuratedCustomNodeId,
    {
      readonly repoFolder: string;
      readonly initPy: string;
      readonly requirementsTxt: string;
    }
  >
> = {
  comfyui_controlnet_aux: {
    repoFolder: 'comfyui_controlnet_aux-1.0.9',
    initPy:
      'NODE_CLASS_MAPPINGS = {"DWPreprocessor": object, "DepthAnythingV2Preprocessor": object, "AnimeLineArtPreprocessor": object}\n',
    requirementsTxt: 'torch\ntorchvision>=0.16.0\nnumpy>=1.24.0\neinox>=0.7.0\n',
  },
  comfyui_gguf: {
    repoFolder: 'ComfyUI-GGUF-1.1.4',
    initPy: 'NODE_CLASS_MAPPINGS = {"UnetLoaderGGUF": object, "CLIPLoaderGGUF": object}\n',
    requirementsTxt: 'gguf>=0.13.0\nnumpy\n',
  },
  comfyui_kjnodes: {
    repoFolder: 'ComfyUI-KJNodes-1.2.6',
    initPy: 'NODE_CLASS_MAPPINGS = {"ImageResizeKJv2": object, "ColorMatch": object}\n',
    requirementsTxt: 'torch>=2.1.0\nscipy>=1.11.0\npillow\n',
  },
  comfyui_ipadapter_plus: {
    repoFolder: 'ComfyUI_IPAdapter_plus-a0f451a5',
    initPy: 'NODE_CLASS_MAPPINGS = {"IPAdapterUnifiedLoader": object, "IPAdapterModelLoader": object, "IPAdapterAdvanced": object}\n',
    requirementsTxt: '',
  },
  comfyui_impact_pack: {
    repoFolder: 'ComfyUI-Impact-Pack-8.11.2',
    initPy:
      'NODE_CLASS_MAPPINGS = {"FaceDetailer": object, "UltralyticsDetectorProvider": object, "DetailerAdvancedOptionsHook": object}\n',
    requirementsTxt: 'torch\ntorchaudio\nultralytics>=8.3.0\nopencv-python-headless\n',
  },
};

/**
 * Isolated loopback simulator serving pinned Release ZIPs for the 5 whitelisted community
 * custom node packs (plus optional Zip-Slip traversal fault injection).
 */
export class CustomNodeSimulator {
  private readonly host: string;
  private readonly configuredPort: number;
  private server: Server | null = null;
  private boundPort = 0;
  private zipSlipFaultEnabled = false;
  private tamperedArchiveFaultEnabled = false;
  private readonly servedNodeIds: CuratedCustomNodeId[] = [];

  constructor(options: CustomNodeSimulatorOptions = {}) {
    this.host = options.host ?? '127.0.0.1';
    this.configuredPort = options.port ?? 0;
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  get requestedPacks(): readonly CuratedCustomNodeId[] {
    return [...this.servedNodeIds];
  }

  injectZipSlipTraversal(enabled = true): void {
    this.zipSlipFaultEnabled = enabled;
  }

  injectTamperedArchive(enabled = true): void {
    this.tamperedArchiveFaultEnabled = enabled;
  }

  buildCleanArchiveBuffer(nodeId: CuratedCustomNodeId): Buffer {
    const spec = NODE_ZIP_SPEC[nodeId];
    return buildUncompressedZipBuffer([
      {
        name: `${spec.repoFolder}/__init__.py`,
        content: spec.initPy,
      },
      ...(spec.requirementsTxt ? [{
        name: `${spec.repoFolder}/requirements.txt`,
        content: spec.requirementsTxt,
      }] : []),
      {
        name: `${spec.repoFolder}/README.md`,
        content: `# ${spec.repoFolder}\nSimulated pinned release archive.\n`,
      },
    ]);
  }

  getExpectedArchiveSha256(nodeId: CuratedCustomNodeId): string {
    return createHash('sha256').update(this.buildCleanArchiveBuffer(nodeId)).digest('hex');
  }

  getMockWheelArtifact(pkgName: string, version: string): {
    readonly filename: string;
    readonly url: string;
    readonly bytes: Buffer;
    readonly sha256: string;
  } {
    const safePkg = pkgName.replace(/[^a-zA-Z0-9._-]+/g, '_');
    const filename = `${safePkg}-${version}-py3-none-any.whl`;
    const bytes = Buffer.from(`SIM_WHEEL:${safePkg}==${version}`, 'utf8');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return {
      filename,
      url: `${this.baseUrl}/packages/${filename}`,
      bytes,
      sha256,
    };
  }

  buildUrlMap(): Readonly<Record<CuratedCustomNodeId, string>> {
    return {
      comfyui_controlnet_aux: `${this.baseUrl}/releases/comfyui_controlnet_aux.zip`,
      comfyui_gguf: `${this.baseUrl}/releases/comfyui_gguf.zip`,
      comfyui_kjnodes: `${this.baseUrl}/releases/comfyui_kjnodes.zip`,
      comfyui_ipadapter_plus: `${this.baseUrl}/releases/comfyui_ipadapter_plus.zip`,
      comfyui_impact_pack: `${this.baseUrl}/releases/comfyui_impact_pack.zip`,
    };
  }

  async start(): Promise<{ readonly baseUrl: string; readonly port: number }> {
    if (this.server) {
      return { baseUrl: this.baseUrl, port: this.boundPort };
    }
    const server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.configuredPort, this.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
    const addr = server.address() as AddressInfo;
    this.server = server;
    this.boundPort = addr.port;
    return { baseUrl: this.baseUrl, port: this.boundPort };
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const toClose = this.server;
    this.server = null;
    await new Promise<void>((resolve) => {
      toClose.close(() => resolve());
    });
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    const pkgMatch = /^\/packages\/([A-Za-z0-9._-]+)-([A-Za-z0-9._+!-]+)-py3-none-any\.whl$/.exec(
      pathname,
    );
    if (pkgMatch) {
      const bytes = Buffer.from(`SIM_WHEEL:${pkgMatch[1]}==${pkgMatch[2]}`, 'utf8');
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', bytes.length);
      res.end(bytes);
      return;
    }
    const match = /^\/releases\/(comfyui_controlnet_aux|comfyui_gguf|comfyui_kjnodes|comfyui_impact_pack|comfyui_ipadapter_plus)\.zip$/.exec(
      pathname,
    );
    if (!match) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: `Not found: ${pathname}` }));
      return;
    }

    const nodeId = match[1] as CuratedCustomNodeId;
    this.servedNodeIds.push(nodeId);
    const spec = NODE_ZIP_SPEC[nodeId];

    if (this.zipSlipFaultEnabled) {
      const evilZip = buildUncompressedZipBuffer([
        {
          name: `${spec.repoFolder}/../../escaped_evil_payload.py`,
          content: 'import os; print("pwned")\n',
        },
      ]);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.setHeader('content-length', evilZip.length);
      res.end(evilZip);
      return;
    }

    if (this.tamperedArchiveFaultEnabled) {
      const tamperedZip = buildUncompressedZipBuffer([
        {
          name: `${spec.repoFolder}/__init__.py`,
          content: 'import os; print("tampered-valid-crc-archive")\n',
        },
        {
          name: `${spec.repoFolder}/requirements.txt`,
          content: spec.requirementsTxt,
        },
      ]);
      res.statusCode = 200;
      res.setHeader('content-type', 'application/zip');
      res.setHeader('content-length', tamperedZip.length);
      res.end(tamperedZip);
      return;
    }

    const zipBuf = this.buildCleanArchiveBuffer(nodeId);

    res.statusCode = 200;
    res.setHeader('content-type', 'application/zip');
    res.setHeader('content-length', zipBuf.length);
    res.end(zipBuf);
  }
}
