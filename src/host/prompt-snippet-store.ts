import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { PROMPT_SNIPPET_KINDS, type PromptSnippet, type PromptSnippetKind } from '../shared/prompt-snippets.js';
import {
  readFileWithinRealRoot,
  withCrossProcessFileLock,
  writeFileAtomicallyWithinRealRoot,
} from './network-security.js';

const MAX_FILE_BYTES = 256 * 1024;
const MAX_SNIPPETS = 128;
const MAX_PROMPT_LENGTH = 768;
const ID = /^[a-zA-Z0-9-]{1,64}$/u;
const NON_TEXT = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u;

type RecordLike = Record<string, unknown>;
function record(value: unknown): RecordLike | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as RecordLike : undefined;
}

export class PromptSnippetError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message); }
}

function field(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || NON_TEXT.test(value)) {
    throw new PromptSnippetError('E_SNIPPET_FIELD', '词条格式或长度不正确。');
  }
  return value.normalize('NFC').trim();
}

function idOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ID.test(raw)) {
    throw new PromptSnippetError('E_SNIPPET_ID', '词条编号无效。');
  }
  return raw;
}

function parseSnippet(body: RecordLike, id: string): PromptSnippet {
  const labelZh = field(body.labelZh, 80);
  const english = field(body.english ?? '', MAX_PROMPT_LENGTH);
  const chinese = field(body.chinese ?? '', MAX_PROMPT_LENGTH);
  if (!labelZh || (!english && !chinese) || !PROMPT_SNIPPET_KINDS.includes(body.kind as PromptSnippetKind)) {
    throw new PromptSnippetError('E_SNIPPET_FIELD', '请输入名称和至少一组提示词，并选择片段类型。');
  }
  return { id, labelZh, english, chinese, kind: body.kind as PromptSnippetKind };
}

interface Location { root: string; file: string }

/** No cache: DSH, AGY and Standalone share the same cross-process edit lock. */
export class PromptSnippetStore {
  constructor(private readonly resolveRoot: () => string | Promise<string>) {}

  private async location(): Promise<Location> {
    const root = (await this.resolveRoot()).trim();
    if (!path.isAbsolute(root)) throw new PromptSnippetError('E_SNIPPET_ROOT', '未配置可信的共享资源目录。', 409);
    return { root, file: path.join(root, 'templates', 'prompt-snippets.json') };
  }

  private async ensureSameRoot(location: Location): Promise<void> {
    if (path.relative(location.root, (await this.location()).root) !== '') {
      throw new PromptSnippetError('E_SNIPPET_ROOT_CHANGED', '共享资源目录已改变，请重新打开词条库。', 409);
    }
  }

  private async read(location: Location): Promise<PromptSnippet[]> {
    const data = await readFileWithinRealRoot(location.root, location.file, {
      maxBytes: MAX_FILE_BYTES, allowedExtensions: ['.json'],
    });
    if (!data) return [];
    try {
      const doc = record(JSON.parse(data.bytes.toString('utf8')));
      if (!doc || doc.schemaVersion !== 1 || !Array.isArray(doc.snippets) || doc.snippets.length > MAX_SNIPPETS) {
        throw Error('Invalid document');
      }
      const snippets = doc.snippets.map(raw => {
        const candidate = record(raw);
        if (!candidate) throw Error('Invalid record');
        return parseSnippet(candidate, idOf(candidate.id));
      });
      if (new Set(snippets.map(x => x.id)).size !== snippets.length) throw Error('Duplicate ID');
      return snippets;
    } catch {
      throw new PromptSnippetError('E_SNIPPET_STORE_CORRUPT', '词条库格式无法读取，原文件没有改动。', 409);
    }
  }

  private async write(location: Location, snippets: PromptSnippet[]): Promise<void> {
    await this.ensureSameRoot(location);
    const json = JSON.stringify({ schemaVersion: 1, snippets });
    if (snippets.length > MAX_SNIPPETS || Buffer.byteLength(json) > MAX_FILE_BYTES) {
      throw new PromptSnippetError('E_SNIPPET_CAPACITY', '词条库已满，请先整理旧词条。', 409);
    }
    await writeFileAtomicallyWithinRealRoot({ rootDir: location.root, targetPath: location.file, data: json });
  }

  async list(): Promise<PromptSnippet[]> {
    const location = await this.location();
    const snippets = await this.read(location);
    await this.ensureSameRoot(location);
    return snippets;
  }

  async save(body: RecordLike): Promise<PromptSnippet> {
    const update = body.id !== undefined;
    const snippet = parseSnippet(body, update ? idOf(body.id) : randomUUID());
    const location = await this.location();
    return withCrossProcessFileLock(location.root, location.file + '.lock', async () => {
      await this.ensureSameRoot(location);
      const snippets = await this.read(location);
      if (update) {
        const at = snippets.findIndex(x => x.id === snippet.id);
        if (at < 0) throw new PromptSnippetError('E_SNIPPET_NOT_FOUND', '词条已不存在。', 404);
        snippets[at] = snippet;
      } else snippets.push(snippet);
      await this.write(location, snippets);
      return snippet;
    });
  }

  async delete(rawId: unknown): Promise<boolean> {
    const id = idOf(rawId);
    const location = await this.location();
    return withCrossProcessFileLock(location.root, location.file + '.lock', async () => {
      await this.ensureSameRoot(location);
      const snippets = await this.read(location);
      const next = snippets.filter(x => x.id !== id);
      if (next.length === snippets.length) return false;
      await this.write(location, next);
      return true;
    });
  }
}
