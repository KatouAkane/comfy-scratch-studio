export interface SyntheticGgufOptions {
  readonly version?: 2 | 3;
  readonly architecture?: string;
  readonly modelName?: string;
  readonly fileTypeCode?: number;
  readonly alignment?: number;
  readonly tensorName?: string;
  readonly dims?: readonly number[];
  readonly ggmlType?: number;
}

function encodeGgufString(str: string): Buffer {
  const body = Buffer.from(str, 'utf8');
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(body.length), 0);
  return Buffer.concat([len, body]);
}

function encodeKvString(key: string, value: string): Buffer {
  const typeBuf = Buffer.alloc(4);
  typeBuf.writeUInt32LE(8, 0); // GGUF_METADATA_VALUE_TYPE_STRING
  return Buffer.concat([encodeGgufString(key), typeBuf, encodeGgufString(value)]);
}

function encodeKvUint32(key: string, value: number): Buffer {
  const typeBuf = Buffer.alloc(4);
  typeBuf.writeUInt32LE(4, 0); // GGUF_METADATA_VALUE_TYPE_UINT32
  const valBuf = Buffer.alloc(4);
  valBuf.writeUInt32LE(value >>> 0, 0);
  return Buffer.concat([encodeGgufString(key), typeBuf, valBuf]);
}

/**
 * Builds a spec-compliant binary GGUF v2/v3 weight buffer exclusively for isolated simulator
 * and automated security/regression tests (`PROJECT_RULES.md §5`).
 */
export function createValidGgufBuffer(options: SyntheticGgufOptions = {}): Buffer {
  const version = options.version ?? 3;
  const architecture = options.architecture ?? 'flux';
  const modelName = options.modelName ?? 'krea2-turbo-q4_k_m';
  const fileTypeCode = options.fileTypeCode ?? 15; // Q4_K_M
  const alignment = options.alignment ?? 32;
  const tensorName = options.tensorName ?? 'double_blocks.0.img_attn.qkv.weight';
  const dims = options.dims ?? [256, 4]; // 1024 elements = 4 Q4_K blocks (4 * 144 = 576 bytes)
  const ggmlType = options.ggmlType ?? 12; // GGML_TYPE_Q4_K

  const kvBuffers: Buffer[] = [
    encodeKvString('general.architecture', architecture),
    encodeKvString('general.name', modelName),
    encodeKvUint32('general.file_type', fileTypeCode),
    encodeKvUint32('general.alignment', alignment),
  ];

  const headerPrefix = Buffer.alloc(24);
  headerPrefix.write('GGUF', 0, 4, 'ascii');
  headerPrefix.writeUInt32LE(version, 4);
  headerPrefix.writeBigUInt64LE(1n, 8); // tensor_count = 1
  headerPrefix.writeBigUInt64LE(BigInt(kvBuffers.length), 16);

  const dimsBuf = Buffer.alloc(4 + dims.length * 8 + 4 + 8);
  dimsBuf.writeUInt32LE(dims.length, 0);
  let pos = 4;
  let totalElems = 1;
  for (const d of dims) {
    dimsBuf.writeBigUInt64LE(BigInt(d), pos);
    pos += 8;
    totalElems *= d;
  }
  dimsBuf.writeUInt32LE(ggmlType, pos);
  pos += 4;
  dimsBuf.writeBigUInt64LE(0n, pos); // offset = 0

  const tensorInfoBuf = Buffer.concat([encodeGgufString(tensorName), dimsBuf]);
  const unalignedHeader = Buffer.concat([headerPrefix, ...kvBuffers, tensorInfoBuf]);
  const rem = unalignedHeader.length % alignment;
  const padBytes = rem === 0 ? 0 : alignment - rem;
  const padding = Buffer.alloc(padBytes, 0);

  // Allocate generous payload bytes covering both F32 (4B/elem) and block-quantized tensors
  const payloadBytes = Math.max(576, totalElems * 4);
  const tensorData = Buffer.alloc(payloadBytes, 0x5a);

  return Buffer.concat([unalignedHeader, padding, tensorData]);
}
