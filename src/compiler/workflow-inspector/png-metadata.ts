import { WorkflowInspectError } from './types.js';

export const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const MAX_COMPRESSED_TEXT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_PNG_TOTAL_CHUNKS = 4096;
const DEFAULT_MAX_PNG_TEXT_CHUNKS = 64;
const DEFAULT_MAX_PNG_DUPLICATE_KEY_OCCURRENCES = 1;

export interface ExtractPngMetadataOptions {
  readonly inflateZlibBytes?: (compressed: Uint8Array, maxBytes: number) => Uint8Array;
  readonly maxTotalDecodedBytes?: number;
  readonly maxTotalChunks?: number;
  readonly maxTextChunks?: number;
  readonly maxDuplicateKeyOccurrences?: number;
}

export interface ExtractedPngComfyMeta {
  readonly textMap: Readonly<Record<string, string>>;
  readonly scratchAstRaw?: string;
  readonly promptRaw?: string;
  readonly workflowRaw?: string;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

export function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function findZeroByte(bytes: Uint8Array, start = 0): number {
  for (let i = start; i < bytes.length; i += 1) {
    if (bytes[i] === 0) return i;
  }
  return -1;
}

/**
 * Pure browser-and-Node binary PNG chunk scanner extracting ComfyUI `prompt` & `workflow`
 * metadata across `tEXt`, `iTXt`, and `zTXt` chunks without leaking `node:*` imports into client bundles.
 */
export function extractComfyMetadataFromPng(
  bytes: Uint8Array,
  options?: ExtractPngMetadataOptions,
): ExtractedPngComfyMeta {
  if (bytes.length < 24) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_NOT_PNG_OR_JSON',
      415,
      '文件内容过短，不是有效的 PNG 原图或 JSON 工作流。',
    );
  }

  // Friendly guidance when user drops a social-media re-encoded JPEG or WebP
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_STRIPPED_IMAGE_META',
      422,
      '检测到 JPEG 格式图片：社交软件转存成 JPG 时会自动剥离 ComfyUI 节点元数据，请拖入未压缩的原始 .png 成图或 .json 工作流文件。',
    );
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    throw new WorkflowInspectError(
      'E_WORKFLOW_STRIPPED_IMAGE_META',
      422,
      '检测到 WebP 格式图片：该图片未保留 ComfyUI PNG 文本块，请使用原始 .png 成图或 .json 工作流文件。',
    );
  }

  for (let i = 0; i < PNG_MAGIC.length; i += 1) {
    if (bytes[i] !== PNG_MAGIC[i]) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_NOT_PNG_OR_JSON',
        415,
        '文件既不是合法的 PNG 图片，也不是可解析的 JSON 工作流（已拦截未知或伪装文件）。',
      );
    }
  }

  const maxTotalDecodedBytes = Math.max(
    1,
    options?.maxTotalDecodedBytes ?? MAX_COMPRESSED_TEXT_BYTES,
  );
  const maxTotalChunks = Math.max(1, options?.maxTotalChunks ?? DEFAULT_MAX_PNG_TOTAL_CHUNKS);
  const maxTextChunks = Math.max(1, options?.maxTextChunks ?? DEFAULT_MAX_PNG_TEXT_CHUNKS);
  const maxDuplicateKeyOccurrences = Math.max(
    1,
    options?.maxDuplicateKeyOccurrences ?? DEFAULT_MAX_PNG_DUPLICATE_KEY_OCCURRENCES,
  );

  const resolveNeededKey = (rawKey: string): 'prompt' | 'workflow' | 'comfy_scratch_ast' | null => {
    if (rawKey === 'comfy_scratch_ast') return rawKey;
    if (rawKey === 'prompt' || rawKey === 'Prompt') return 'prompt';
    if (rawKey === 'workflow' || rawKey === 'Workflow') return 'workflow';
    return null;
  };

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const textMap: Record<string, string> = {};
  const seenKeyCounts: Record<'prompt' | 'workflow' | 'comfy_scratch_ast', number> = {
    prompt: 0, workflow: 0, comfy_scratch_ast: 0,
  };
  let totalDecodedBytes = 0;
  let totalChunkCount = 0;
  let textChunkCount = 0;
  let sawCompressedChunkWithoutInflater = false;
  let offset = 8;

  const consumeBudgetAndRecord = (
    canonicalKey: 'prompt' | 'workflow' | 'comfy_scratch_ast',
    rawKey: string,
    mode: 'raw' | 'zlib',
    payload: Uint8Array,
  ): void => {
    seenKeyCounts[canonicalKey] += 1;
    if (seenKeyCounts[canonicalKey] > maxDuplicateKeyOccurrences) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：检测到重复键「${canonicalKey}」超过允许上限（${maxDuplicateKeyOccurrences} 次），已终止解析。`,
      );
    }

    const remainingBudget = maxTotalDecodedBytes - totalDecodedBytes;
    if (remainingBudget <= 0) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：整文件累计解压预算（${maxTotalDecodedBytes}B）已耗尽，已提前终止解析。`,
      );
    }

    let decodedBytes: Uint8Array;
    if (mode === 'raw') {
      if (payload.byteLength > remainingBudget) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：键「${canonicalKey}」明文长度（${payload.byteLength}B）超过剩余整文件预算（${remainingBudget}B）。`,
        );
      }
      decodedBytes = payload;
    } else {
      if (!options?.inflateZlibBytes) {
        sawCompressedChunkWithoutInflater = true;
        return;
      }
      try {
        decodedBytes = options.inflateZlibBytes(payload, remainingBudget);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
          throw new WorkflowInspectError(
            'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
            413,
            `PNG 元数据安全拦截：压缩块「${canonicalKey}」解压体积超出整文件剩余预算（${remainingBudget}B）。`,
          );
        }
        throw new WorkflowInspectError(
          'E_WORKFLOW_NOT_PNG_OR_JSON',
          422,
          `PNG 压缩元数据块「${canonicalKey}」解压失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (decodedBytes.byteLength > remainingBudget) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：压缩块「${canonicalKey}」返回长度（${decodedBytes.byteLength}B）超过整文件剩余预算（${remainingBudget}B）。`,
        );
      }
    }

    totalDecodedBytes += decodedBytes.byteLength;
    textMap[rawKey] = decodeUtf8(decodedBytes);
  };

  while (offset + 12 <= bytes.length) {
    totalChunkCount += 1;
    if (totalChunkCount > maxTotalChunks) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
        413,
        `PNG 元数据安全拦截：总数据块数超过允许上限（${maxTotalChunks}）。`,
      );
    }

    const chunkLen = view.getUint32(offset, false);
    const typeCode = decodeLatin1(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd + 4 > bytes.length) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_NOT_PNG_OR_JSON',
        422,
        `PNG 数据块「${typeCode}」边界截断，图片文件已损坏。`,
      );
    }

    const chunkData = bytes.subarray(dataStart, dataEnd);
    if (typeCode === 'tEXt' || typeCode === 'zTXt' || typeCode === 'iTXt') {
      textChunkCount += 1;
      if (textChunkCount > maxTextChunks) {
        throw new WorkflowInspectError(
          'E_WORKFLOW_PNG_META_BUDGET_EXCEEDED',
          413,
          `PNG 元数据安全拦截：文本元数据块数超过允许上限（${maxTextChunks}）。`,
        );
      }
    }

    if (typeCode === 'tEXt') {
      const nul = findZeroByte(chunkData, 0);
      if (nul > 0) {
        const key = decodeLatin1(chunkData.subarray(0, nul)).trim();
        const canonical = resolveNeededKey(key);
        if (canonical) {
          consumeBudgetAndRecord(canonical, key, 'raw', chunkData.subarray(nul + 1));
        }
      }
    } else if (typeCode === 'zTXt') {
      const nul = findZeroByte(chunkData, 0);
      if (nul > 0 && nul + 2 <= chunkData.length) {
        const key = decodeLatin1(chunkData.subarray(0, nul)).trim();
        const compMethod = chunkData[nul + 1];
        const compBody = chunkData.subarray(nul + 2);
        const canonical = resolveNeededKey(key);
        if (compMethod === 0 && canonical) {
          consumeBudgetAndRecord(canonical, key, 'zlib', compBody);
        }
      }
    } else if (typeCode === 'iTXt') {
      const nulKey = findZeroByte(chunkData, 0);
      if (nulKey > 0 && nulKey + 3 <= chunkData.length) {
        const key = decodeLatin1(chunkData.subarray(0, nulKey)).trim();
        const compFlag = chunkData[nulKey + 1];
        const compMethod = chunkData[nulKey + 2];
        const nulLang = findZeroByte(chunkData, nulKey + 3);
        if (nulLang >= 0) {
          const nulTrans = findZeroByte(chunkData, nulLang + 1);
          const canonical = resolveNeededKey(key);
          if (nulTrans >= 0 && canonical) {
            const payload = chunkData.subarray(nulTrans + 1);
            if (compFlag === 0) {
              consumeBudgetAndRecord(canonical, key, 'raw', payload);
            } else if (compFlag === 1 && compMethod === 0) {
              consumeBudgetAndRecord(canonical, key, 'zlib', payload);
            }
          }
        }
      }
    } else if (typeCode === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  const promptRaw = textMap.prompt ?? textMap.Prompt;
  const workflowRaw = textMap.workflow ?? textMap.Workflow;
  const scratchAstRaw = textMap.comfy_scratch_ast;
  if (!scratchAstRaw && !promptRaw && !workflowRaw) {
    if (sawCompressedChunkWithoutInflater) {
      throw new WorkflowInspectError(
        'E_WORKFLOW_PNG_COMPRESSED_UNSUPPORTED',
        422,
        '该 PNG 使用了压缩元数据块（zTXt/iTXt），请通过工作台服务端体检接口解析。',
      );
    }
    throw new WorkflowInspectError(
      'E_WORKFLOW_PNG_NO_COMFY_META',
      422,
      '这张 PNG 图片里未发现 ComfyUI 工作流信息（可能经过微信/QQ/网页压缩清除），请换用带元数据的原图或导入 .json 文件。',
    );
  }

  return {
    textMap,
    ...(scratchAstRaw ? { scratchAstRaw } : {}),
    ...(promptRaw ? { promptRaw } : {}),
    ...(workflowRaw ? { workflowRaw } : {}),
  };
}
