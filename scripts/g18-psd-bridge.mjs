#!/usr/bin/env node
/** Offline harness for synthetic G18 fixtures only; no package or production API entry point. */
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const maxJson = 16_384;

async function boundedRead(file, maximum, label, canonical = false) {
  const entry = await lstat(file);
  if (!entry.isFile() || (canonical && await realpath(file) !== file)) throw new Error(label + ': not a plain fixture file');
  // O_NONBLOCK avoids opening a replaced special file indefinitely; FStat before reading.
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const before = await fd.stat();
    if (!before.isFile() || before.size < 1 || before.size > maximum
      || before.dev !== entry.dev || before.ino !== entry.ino) throw new Error(label + ': file identity or byte budget');
    const buffer = Buffer.alloc(before.size + 1);
    let at = 0;
    while (at < buffer.length) {
      const { bytesRead } = await fd.read(buffer, at, buffer.length - at, at);
      if (!bytesRead) break;
      at += bytesRead;
    }
    const after = await fd.stat();
    if (at !== before.size || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error(label + ': changed while reading');
    return buffer.subarray(0, at);
  } finally {
    await fd.close();
  }
}

async function loadDriver() {
  const result = await build({
    absWorkingDir: resolve(here, '..'),
    entryPoints: ['tests/fixtures/g18-psd-bridge.ts'],
    bundle: true, write: false, target: 'node22', platform: 'node', format: 'esm', logLevel: 'silent',
  });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}

async function main([pack, profile, bg, fg, destination]) {
  const { getG18PuppetPack, buildG18PsdEvidence, G18_MAX_PNG, G18_MAX_AGGREGATE } = await loadDriver();
  const source = resolve(pack), root = await realpath(dirname(source));
  const packBytes = await boundedRead(join(root, basename(source)), maxJson, 'puppet pack', true);
  const profileBytes = await boundedRead(resolve(profile), maxJson, 'cel profile');
  let remaining = G18_MAX_AGGREGATE;
  const nextPng = async (file, label, canonical = false) => {
    const png = await boundedRead(file, Math.min(G18_MAX_PNG, remaining), label, canonical);
    remaining -= png.length;
    return png;
  };
  const puppetPngs = new Map();
  for (const ref of getG18PuppetPack(packBytes).refs) {
    puppetPngs.set(ref, await nextPng(join(root, ...ref.split('/')), 'puppet PNG', true));
  }
  const files = buildG18PsdEvidence({ packBytes, profileBytes, puppetPngs,
    backgroundPng: await nextPng(resolve(bg), 'background'), foregroundPng: await nextPng(resolve(fg), 'foreground') });
  const requested = resolve(destination);
  const output = join(await realpath(dirname(requested)), basename(requested));
  // Destination must not already exist. The last file is the completion marker.
  await mkdir(output, { mode: 0o700 });
  await mkdir(join(output, 'layers'), { mode: 0o700 });
  for (const [name, bytes] of files) {
    await writeFile(join(output, ...name.split('/')), bytes, { flag: 'wx', mode: 0o600 });
  }
  console.log('G18 PSD evidence: ' + files.size + ' files, 9 editable layers, psd_layer_snapshots.json');
}

const args = process.argv.slice(2);
if (args.length !== 5) {
  console.error('Usage: node scripts/g18-psd-bridge.mjs <puppet.json> <cel_style_profile.json> <bg.png> <fg.png> <new-output-dir>');
  process.exitCode = 2;
} else {
  try {
    await main(args);
  } catch (error) {
    const message = error instanceof Error ? error.message.split('\n', 1)[0] : 'unknown error';
    const safe = error instanceof SyntaxError ? 'invalid fixture JSON' : (error?.code ?? message);
    console.error('G18 PSD evidence failed: ' + safe);
    process.exitCode = 1;
  }
}
