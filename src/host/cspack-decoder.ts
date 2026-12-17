import { createHash } from 'node:crypto';
import { importCsrecipeJson } from '../compiler/csrecipe-codec.js';
import { sealCspackEditorRecipe } from './cspack-encoder.js';

const MAX_ARCHIVE = 2 * 1024 * 1024;
const MAX_RECIPE = 512 * 1024;
const MAX_MANIFEST = 4096;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function requirePack(condition: unknown): asserts condition {
  if (!condition) throw new Error('配方包结构无效');
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// The generic recipe codec deliberately projects a graph into review mode.
// A sealed v1 pack has a narrower contract: check the original envelope
// before projection so an inconsistency is not silently "repaired" on read.
function exactFields(row: unknown, fields: readonly string[]): asserts row is Record<string, unknown> {
  requirePack(typeof row === 'object' && row !== null && !Array.isArray(row) &&
    Object.keys(row).length === fields.length && fields.every(key => Object.hasOwn(row, key)));
}

/** @internal Shape check only. Archive integrity and graph validity are separate checks. */
export function checkCspackV1Envelope(recipe: unknown) {
  exactFields(recipe, ['format', 'schemaVersion', 'metadata', 'workspace', 'macros', 'dependencies']);
  exactFields(recipe.metadata, ['recipeId', 'titleZh', 'summaryZh', 'arch', 'recommendedTier', 'exportedAt', 'pluginVersion']);
  exactFields(recipe.dependencies, ['requiredModelPacks', 'requiredCustomNodes', 'referencedLoras']);
  const graph = recipe.workspace as { title?: unknown; gateMode?: unknown; rootHatId?: unknown;
    blocks?: Record<string, { params?: { gateMode?: unknown } }> } | undefined;
  requirePack(recipe.format === 'comfy-scratch-recipe' && recipe.schemaVersion === 1 &&
    Array.isArray(recipe.macros) && recipe.macros.length === 0 &&
    graph?.gateMode === 'review_first' && typeof graph.rootHatId === 'string' &&
    graph.blocks?.[graph.rootHatId]?.params?.gateMode === 'review_first' &&
    typeof graph.title === 'string' && graph.title === recipe.metadata.titleZh);
}

// Admit the encoder's single-disk STORE layout only. Names are derived here;
// no member is decompressed, extracted to disk, or used as a local path.
export function decodeCspackRecipes(input: Uint8Array) {
  try {
    requirePack(input instanceof Uint8Array && input.byteLength >= 22 && input.byteLength <= MAX_ARCHIVE);
    const bytes = Buffer.from(input);
    const end = bytes.length - 22;
    const u16 = (offset: number) => bytes.readUInt16LE(offset);
    const u32 = (offset: number) => bytes.readUInt32LE(offset);
    const count = u16(end + 8);
    const directory = u32(end + 16);
    requirePack(u32(end) === 0x06054b50 && u32(end + 4) === 0 && u16(end + 20) === 0 &&
      count >= 2 && count <= 9 && u16(end + 10) === count && directory + u32(end + 12) === end);
    let local = 0;
    let central = directory;
    const members: { name: string; data: Buffer; crc32: number }[] = [];
    for (let index = 0; index < count; index++) {
      const name = index === 0 ? 'manifest.json' : 'recipes/0' + index + '.csrecipe';
      const path = Buffer.from(name, 'ascii');
      const start = local + 30 + path.length;
      const nextCentral = central + 46 + path.length;
      requirePack(start <= directory && nextCentral <= end);
      const size = u32(local + 22);
      requirePack(size > 0 && size <= (index === 0 ? MAX_MANIFEST : MAX_RECIPE) && start + size <= directory);
      requirePack(u32(local) === 0x04034b50 && u16(local + 4) === 20 && u32(local + 6) === 0 &&
        u16(local + 10) === 0 && u16(local + 12) === 33 && u32(local + 18) === size &&
        u16(local + 26) === path.length && u16(local + 28) === 0);
      requirePack(u32(central) === 0x02014b50 && u16(central + 4) === 20 && u32(central + 32) === 0 &&
        u16(central + 36) === 0 && u32(central + 38) === 0 && u32(central + 42) === local);
      requirePack(bytes.subarray(central + 6, central + 32).equals(bytes.subarray(local + 4, local + 30)) &&
        bytes.subarray(central + 46, nextCentral).equals(path) && bytes.subarray(local + 30, start).equals(path));
      const data = bytes.subarray(start, start + size);
      const sum = crc32(data);
      requirePack(sum === u32(local + 14));
      members.push({ name, data, crc32: sum });
      local = start + size;
      central = nextCentral;
    }
    requirePack(local === directory && central === end);

    const manifest = members.shift()!.data;
    const parsed = JSON.parse(manifest.toString('utf8'));
    requirePack(Array.isArray(parsed?.recipes) && parsed.recipes.length === members.length);
    const rows = members.map(({ name, data, crc32 }, index) => {
      // Source digest describes the unbundled editor input; verify its shape, not provenance.
      const sourceSha256 = parsed.recipes[index]?.sourceSha256;
      requirePack(typeof sourceSha256 === 'string' && /^[a-f0-9]{64}$/.test(sourceSha256));
      return { name, bytes: data.length, sourceSha256, sha256: sha(data), crc32 };
    });
    requirePack(manifest.equals(Buffer.from(JSON.stringify({ format: 'comfy-scratch-pack', schemaVersion: 1, recipes: rows }))));

    const recipes = members.map(({ data }) => {
      const raw = data.toString('utf8');
      const recipe = JSON.parse(raw);
      checkCspackV1Envelope(recipe);
      requirePack(recipe && Array.isArray(recipe.macros) && recipe.macros.length === 0 &&
        !Object.hasOwn(recipe, 'thumbnailDataUrl') && data.equals(Buffer.from(JSON.stringify(recipe))));
      // Enforce the same portable subset and bounded graph traversal as the producer.
      sealCspackEditorRecipe(recipe.workspace);
      const result = importCsrecipeJson(raw);
      const graph = result.workspace;
      requirePack(recipe.workspace.gateMode === 'review_first' && graph.gateMode === 'review_first' &&
        graph.blocks[graph.rootHatId]?.params.gateMode === 'review_first');
      return result;
    });
    return { sha256: sha(bytes), recipes };
  } catch {
    throw new Error('配方包格式、容量或校验不通过');
  }
}
