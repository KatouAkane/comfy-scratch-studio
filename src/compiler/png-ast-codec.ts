import { deflateSync } from 'node:zlib';
import type { ScratchWorkspaceAst } from '../shared/index.js';
import { compileWorkspaceAst } from './compile.js';
import { stripTransientWorkspaceFields } from './workspace-mutations.js';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const AST_KEY = 'comfy_scratch_ast';

function compressedText(key: string, value: unknown): Buffer {
  const payload = Buffer.concat([Buffer.from(key + '\0\0'), deflateSync(JSON.stringify(value))]);
  const chunk = Buffer.alloc(payload.length + 12);
  chunk.writeUInt32BE(payload.length);
  chunk.write('zTXt', 4);
  payload.copy(chunk, 8);
  // PNG CRC covers the type and compressed data, excluding length.
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  chunk.writeUInt32BE((~crc) >>> 0, chunk.length - 4);
  return chunk;
}

export function portableWorkspace(workspace: ScratchWorkspaceAst): ScratchWorkspaceAst {
  const stripped = stripTransientWorkspaceFields(workspace, { forceReviewFirst: true });
  const { schemaVersion, workspaceId, title, gateMode, rootHatId, detachedRootIds, updatedAt } = stripped;
  const blocks = Object.fromEntries(Object.entries(stripped.blocks).map(([key, block]) => {
    const { id, kind, category, arch, collapsed, disabled, params, inputs, nextId } = block;
    return [key, { id, kind, category, arch, collapsed, disabled, params, inputs, nextId }];
  }));
  const portable = { schemaVersion, workspaceId, title, gateMode, rootHatId, detachedRootIds, updatedAt, blocks };
  function cleanObject(value: unknown, depth: number): string {
    if (depth > 3) throw Error('组合积木嵌套过深');
    return JSON.stringify(value, (key, v) => {
      if (/token|session[_-]?id|password|secret|api[_-]?key|authorization|frozenPath|fingerprint|measuredSource|expectedLoraSha256/i.test(key)) return undefined;
      if (typeof v !== 'string') return v;
      if (key === 'macroPayloadJson') return cleanObject(JSON.parse(v), depth+1);
      const clean = v.replace(/([a-z][\w+.-]*:\/\/)[^\s/?#]*@/gi, '$1')
        .replace(/Bearer\s+\S+|(?:token|api_key|sessionId)=[^&\s]+/gi, '[已移除]');
      if (/^(?:[a-z]:[\\/]|[\\/])/i.test(clean) ||
          (/(?:path|file|image|mask|filename|name[12]?|filenamePrefix)$/i.test(key) && /[\\/]/.test(clean))) {
        return clean.split(/[\\/]/).pop();
      }
      return clean.replace(/(?:\b[a-z]:[\\/](?![\\/])|\/(?:Users|home|root|tmp)\/)[^\n,;]*[\\/]/gi,'');
    });
  }
  return JSON.parse(cleanObject(portable,0));
}

/** Host-only codec. Copy existing chunks verbatim, including IDAT and native Comfy metadata. */
export function injectSanitizedScratchAstIntoPng(
  pngBytes: Uint8Array,
  workspace: ScratchWorkspaceAst,
): Buffer {
  const png = Buffer.from(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  if (!png.subarray(0, 8).equals(SIGNATURE)) throw new Error('PNG 签名无效。');
  const parts = [png.subarray(0, 8)];
  let hasPrompt = false;
  for (let offset = 8; offset + 12 <= png.length;) {
    const length = png.readUInt32BE(offset);
    const end = offset + length + 12;
    if (end > png.length) break;
    const type = png.toString('latin1', offset + 4, offset + 8);
    if (type === 'IEND' && length === 0) {
      const ast = portableWorkspace(workspace);
      if (!hasPrompt) {
        const prompt = compileWorkspaceAst(ast).comfyPrompt;
        if (prompt) parts.push(compressedText('prompt', prompt));
      }
      parts.push(compressedText(AST_KEY, ast), png.subarray(offset));
      return Buffer.concat(parts);
    }
    let key = '';
    if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
      const data = png.subarray(offset + 8, end - 4);
      const nul = data.indexOf(0);
      if (nul > 0) key = data.toString('latin1', 0, nul).trim();
    }
    if (key === 'prompt' || key === 'Prompt') hasPrompt = true;
    if (key !== AST_KEY) parts.push(png.subarray(offset, end));
    offset = end;
  }
  throw new Error('PNG 数据截断或缺少 IEND。');
}
