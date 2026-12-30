#!/usr/bin/env node
/** Trusted local checkout entry point. Never operates in place, and never starts ComfyUI. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');
const requireBuiltin = createRequire(import.meta.url);
const pngMagic = Buffer.from('89504e470d0a1a0a', 'hex');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

async function driver() {
  const bundled = await build({
    absWorkingDir: root, bundle: true, write: false, target: 'node20', format: 'cjs', platform: 'node', logLevel: 'silent',
    stdin: { contents: "export * from './src/host/psd-puppet-roundtrip.ts'; export * from './src/shared/production-timesheet.ts';",
      loader: 'ts', sourcefile: 'g20-offline-export-entry.ts', resolveDir: root },
  });
  // esbuild input is only the fixed checked-out sources above; fixture bytes never enter the JS bundle.
  const box = { exports: {} };
  new Function('module', 'exports', 'require', '__filename', '__dirname', bundled.outputFiles[0].text)(
    box, box.exports, requireBuiltin, fileURLToPath(import.meta.url), here);
  return box.exports;
}

async function readBytes(file, limit, canonical = false) {
  const leaf = await lstat(file);
  if (!leaf.isFile() || (canonical && await realpath(file) !== file)) throw new Error('fixture must be a plain canonical input file');
  const fd = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.dev !== leaf.dev || before.ino !== leaf.ino || before.size < 1 || before.size > limit) {
      throw new Error('input identity or byte budget');
    }
    const data = Buffer.alloc(before.size + 1);
    let at = 0;
    while (at < data.length) {
      const { bytesRead } = await fd.read(data, at, data.length - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    const after = await fd.stat();
    if (at !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) {
      throw new Error('input changed during capture');
    }
    return data.subarray(0, at);
  } finally {
    await fd.close();
  }
}

async function publish(path, files, receipt) {
  const requested = resolve(path);
  const out = join(await realpath(dirname(requested)), basename(requested));
  const within = relative(await realpath(root), out);
  if (!isAbsolute(within) && within !== '..' && !within.startsWith('../') && !within.startsWith('..\\')) {
    throw new Error('choose an output directory outside the Comfy source checkout');
  }
  const allPaths = [...files.keys(), 'g20-evidence.json'].map(name => name.toLowerCase());
  const used = new Set(allPaths);
  if (used.size !== allPaths.length || allPaths.some(name => {
    const parts = name.split('/');
    return parts.some((_, index) => index > 0 && used.has(parts.slice(0, index).join('/')));
  })) throw new Error('output path clashes with a manifest or report basename');
  await mkdir(out, { mode: 0o700 }); // Target must not exist; never overwrites or merges.
  for (const [ref, bytes] of files) {
    const leaf = join(out, ...ref.split('/'));
    if (dirname(leaf) !== out) await mkdir(dirname(leaf), { recursive: true, mode: 0o700 });
    await writeFile(leaf, bytes, { flag: 'wx', mode: 0o600 });
  }
  // Consumers require this final marker and reject any interrupted, partial output directory.
  await writeFile(join(out, 'g20-evidence.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
}

async function roundtrip(d, [mode, manifest, baseline, edited, destination]) {
  const source = resolve(manifest), sourceRoot = await realpath(dirname(source));
  const sourceDocName = mode === 'puppet' ? 'character_puppet_pack.json' : 'k1k2.csrecipe.json';
  const document = await readBytes(join(sourceRoot, basename(source)),
    mode === 'puppet' ? d.G20_MAX_PUPPET_JSON_BYTES : d.G20_MAX_RECIPE_JSON_BYTES, true);
  const originalPsd = await readBytes(resolve(baseline), d.G20_MAX_PSD_BYTES);
  const updatedPsd = await readBytes(resolve(edited), d.G20_MAX_PSD_BYTES);
  const orig = d.getPsdRoundtripRefs(mode, document);
  const captured = new Map(), arts = new Map();
  let remaining = 128 * 1024 * 1024 - originalPsd.length - updatedPsd.length;
  for (const path of [...orig.artwork, ...orig.guides]) {
    const bytes = await readBytes(join(sourceRoot, ...path.split('/')), Math.min(remaining, d.G20_MAX_PNG_BYTES), true);
    if (!bytes.subarray(0, 8).equals(pngMagic)) throw new Error('bound reference is not PNG');
    remaining -= bytes.length;
    captured.set(path, bytes);
  }
  for (const path of orig.artwork) arts.set(path, captured.get(path));
  const result = d.importPsdToPuppetPack({ mode, sourceDocument: document, baselinePsd: originalPsd,
    editedPsd: updatedPsd, sourceArtwork: arts });
  const normalized = d.getPsdRoundtripRefs(mode, result.document);
  const files = new Map([[sourceDocName, result.document]]);
  for (const path of [...normalized.artwork, ...normalized.guides]) {
    const bytes = result.newPngs.get(path) ?? captured.get(path);
    if (!bytes) throw new Error('missing bound output reference');
    files.set(path, bytes);
  }
  // Unchanged PNGs and rails are copied byte for byte for a self-contained review folder, not re-encoded.
  const fileSha = Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)]));
  await publish(destination, files, { schema_version: '1.0', mode, source_document_sha256: hash(document),
    baseline_psd_sha256: hash(originalPsd), edited_psd_sha256: hash(updatedPsd), published_files: fileSha,
    reencoded_count: result.newPngs.size, changes: result.changes, ignored_layers: result.ignoredLayers,
    detached_visibility_changes: result.visibilityChanges, manual_review_required: true });
  console.log('G20 PSD review export: ' + result.newPngs.size + ' changed PNGs; source project unchanged');
}

async function timesheet(d, [request, destination]) {
  const payload = await readBytes(resolve(request), 8 * 1024 * 1024);
  const raw = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(payload));
  const files = new Map(Object.entries(d.exportProductionTimesheet(raw)).map(([name, data]) => [name, Buffer.from(data, 'utf8')]));
  await publish(destination, files, { schema_version: '1.0', mode: 'timesheet', input_sha256: hash(payload),
    published_files: Object.fromEntries([...files].map(([name, bytes]) => [name, hash(bytes)])) });
  console.log('G20 X-sheet export: exact 24fps JSON and CSV');
}

const [action, ...args] = process.argv.slice(2);
if (!((action === 'roundtrip' && args.length === 5 && ['puppet', 'k1k2'].includes(args[0]))
  || (action === 'timesheet' && args.length === 2))) {
  console.error('Usage: node scripts/g20-offline-export.mjs roundtrip <puppet|k1k2> <manifest> <baseline.psd> <edited.psd> <new-output-dir>\n'
    + '       node scripts/g20-offline-export.mjs timesheet <request.json> <new-output-dir>');
  process.exitCode = 2;
} else {
  try {
    const d = await driver();
    if (action === 'roundtrip') await roundtrip(d, args);
    else await timesheet(d, args);
  } catch (e) {
    const safe = e instanceof SyntaxError ? 'invalid input JSON' :
      e?.code ?? (e instanceof Error ? e.message.split('\n', 1)[0] : 'operation failed');
    console.error('G20 offline export: ' + safe);
    process.exitCode = 1;
  }
}
