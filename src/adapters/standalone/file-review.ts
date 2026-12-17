import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { importCsrecipeJson } from '../../compiler/csrecipe-codec.js';
import { decodeCspackRecipes } from '../../host/cspack-decoder.js';
import type { AgyLoadedRecipeNotice } from '../agy/mcp-server.js';

// Only this closed summary crosses the authenticated instance boundary. Never
// give the listener a path, graph, thumbnail or a request to mutate the board.
export function reviewNotice(tag: unknown): AgyLoadedRecipeNotice | undefined {
  if (tag === undefined) return;
  if (typeof tag !== 'string' || !/^(?:r1|p[1-8]):[a-f0-9]{64}$/.test(tag)) throw Error('无效的只读摘要');
  const pack = tag.startsWith('p');
  const caption = pack ? '配方包 ' + tag[1] + ' 项' : '配方 1 项';
  return { ok: true, appliedToCanvas: false, recipePath: '', filename: '',
    summaryZh: caption + '已只读校验（SHA-256 ' + tag.slice(3, 15) + '…）。未载入或运行；请从' +
      (pack ? '分镜表' : '工作流') + '手动选择原文件，先审再跑。' };
}

export async function reviewAssociatedFile(file: string): Promise<string> {
  const fail = () => { throw Error('只支持本地、完整且大小合规的配方或配方包。'); };
  try {
    const win = process.platform === 'win32';
    const pack = /\.cspack\.zip$/i.test(file);
    if ((!pack && !/\.csrecipe\.json$/i.test(file)) || !path.isAbsolute(file) ||
        file.length > 4096 || /[\0-\x1f"<>|*?]/.test(file) || /^[\\/]{2}/.test(file) ||
        path.normalize(file) !== file || (win && (!/^[A-Za-z]:\\/.test(file) || file.slice(2).includes(':')))) fail();
    const root = path.parse(file).root;
    let current = root;
    for (const part of file.slice(root.length).split(path.sep)) {
      if (!part || /[. ]$/.test(part) || (win && /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) fail();
      current = path.join(current, part);
      const entry = await lstat(current);
      if (entry.isSymbolicLink() || (current !== file && !entry.isDirectory())) fail();
    }
    const before = await lstat(file, { bigint: true });
    const max = pack ? 2 * 1024 * 1024 : 512 * 1024;
    if (!before.isFile() || before.nlink !== 1n || before.size < 1n || before.size > BigInt(max) ||
        (await realpath(file)) !== file) fail();
    const fd = await open(file, constants.O_RDONLY | (win ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
    try {
      const verify = (v: typeof before) => {
        if (!v.isFile() || v.nlink !== 1n || before.ino !== v.ino || before.dev !== v.dev ||
            before.size !== v.size || before.ctimeNs !== v.ctimeNs || before.mtimeNs !== v.mtimeNs) fail();
      };
      verify(await fd.stat({ bigint: true }));
      const bytes = Buffer.alloc(Number(before.size));
      for (let used = 0; used < bytes.length;) {
        const {bytesRead} = await fd.read(bytes, used, bytes.length - used, used);
        if (!bytesRead) fail();
        used += bytesRead;
      }
      verify(await fd.stat({ bigint: true }));
      verify(await lstat(file, { bigint: true }));
      if (pack) {
        const checked = decodeCspackRecipes(bytes);
        return 'p' + checked.recipes.length + ':' + checked.sha256;
      }
      const { workspace } = importCsrecipeJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (workspace.gateMode !== 'review_first' || workspace.blocks[workspace.rootHatId]?.params.gateMode !== 'review_first') fail();
      return 'r1:' + createHash('sha256').update(bytes).digest('hex');
    } finally { await fd.close(); }
  } catch { throw Error('文件校验失败，未载入或运行配方。'); }
}
