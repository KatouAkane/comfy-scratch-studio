import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildPresetWorkspaceAst } from '../src/compiler/index.js';
import { GalleryLibrary } from '../src/host/gallery-library.js';
import {
  PathBoundaryViolationError,
  withCrossProcessFileLock,
  writeFileAtomicallyWithinRealRoot,
  type WriteFileWithinRealRootParams,
} from '../src/host/network-security.js';
import { PresetLibrary } from '../src/host/preset-library.js';
import { encodeDeterministicPng } from '../src/simulator/png-generator.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'comfy-t021-d-shared-lock-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 3 });
});

const workspace = buildPresetWorkspaceAst('break_dimension_cinema_lighting');
const png = encodeDeterministicPng({ arch: 'krea2', width: 32, height: 32, seed: 1, step: 12, totalSteps: 12 });
const options = {
  resolveSharedDir: () => root,
  async persistFileAtomically(params: WriteFileWithinRealRootParams) {
    if (params.targetPath.endsWith('.json')) {
      const lock = JSON.parse(await readFile(params.targetPath + '.lock', 'utf8'));
      expect(lock).toMatchObject({ pid: process.pid, createdAt: expect.any(Number) });
      await delay(15); // Deliberately overlap independent read/modify/write windows.
    }
    return writeFileAtomicallyWithinRealRoot(params);
  },
};

function record(lib: GalleryLibrary, jobId: string) {
  return lib.recordCompletedJob({
    job: {
      jobId, workspaceId: workspace.workspaceId, arch: 'krea2', tier: 'balanced_864p',
      seed: 1, status: 'succeeded', progressStep: 12, totalSteps: 12, outputImageUrls: [],
      retryForbiddenSameSeed: false, createdAt: new Date().toISOString(),
    },
    workspaceSnapshot: workspace,
    outputImages: [{ bytes: png }],
  });
}

describe('T021-D shared asset transactions', () => {
  it('merges simultaneous gallery adds, stars and deletes from two warmed hosts', async () => {
    const dsh = new GalleryLibrary(options);
    const agy = new GalleryLibrary(options);
    await Promise.all([dsh.listEntries(), agy.listEntries()]);
    await Promise.all([record(dsh, 'a'), record(agy, 'b')]);
    const fresh = new GalleryLibrary(options);
    expect((await fresh.listEntries()).map(e => e.jobId).sort()).toEqual(['a', 'b']);
    await Promise.all([agy.setStarred('a', true), dsh.deleteEntry('b')]);
    expect(await fresh.listEntries()).toMatchObject([{ jobId: 'a', starred: true }]);
    expect(await readdir(path.join(root, 'gallery', 'assets'))).toHaveLength(1);
  });

  it('serializes cold legacy migration with normal writes', async () => {
    await mkdir(path.join(root, 'output'));
    await writeFile(path.join(root, 'output', 'ComfyScratch_old.png'), png);
    const dsh = new GalleryLibrary(options);
    const agy = new GalleryLibrary(options);
    await Promise.all([dsh.listEntries(), record(agy, 'added')]);
    const jobs = (await new GalleryLibrary(options).listEntries()).map(e => e.jobId);
    expect(jobs.sort()).toEqual(['added', 'legacy_output_ComfyScratch_old.png']);
  });

  it('merges simultaneous preset saves and deletes from two warmed hosts', async () => {
    const dsh = new PresetLibrary(options);
    const agy = new PresetLibrary(options);
    await Promise.all([dsh.listPresets(), agy.listPresets()]);
    await Promise.all([
      dsh.savePreset({ workspace, labelZh: 'alpha' }),
      agy.savePreset({ workspace, labelZh: 'beta' }),
    ]);
    const fresh = new PresetLibrary(options);
    expect((await fresh.listPresets()).map(p => p.labelZh).sort()).toEqual(['alpha', 'beta']);
    await Promise.all([agy.deletePreset('alpha'), dsh.savePreset({ workspace, labelZh: 'gamma' })]);
    expect((await fresh.listPresets()).map(p => p.labelZh).sort()).toEqual(['beta', 'gamma']);
  });

  it('excludes another Node process and preserves an active lock past TTL even on timeout', async () => {
    const lock = path.join(root, 'busy.lock');
    await expect(withCrossProcessFileLock(root, lock, async () => {
      const { stdout } = await promisify(execFile)(process.execPath, ['-e', `
        try { require('node:fs').openSync(process.argv[1], 'wx'); }
        catch (err) { console.log(err.code); }
      `, lock], { windowsHide: true });
      expect(stdout.trim()).toBe('EEXIST');
      await utimes(lock, 1, 1);
      await expect(withCrossProcessFileLock(root, lock, async () => 0, { timeoutMs: 50 }))
        .rejects.toThrow(/超时/);
      expect(JSON.parse(await readFile(lock, 'utf8')).pid).toBe(process.pid);
      throw new Error('simulated write failure');
    })).rejects.toThrow('simulated write failure');
    expect(await readdir(root)).toEqual([]);
  });

  it('reclaims only expired locks, serializes competing reapers and never unlinks a successor', async () => {
    const lock = path.join(root, 'old.lock');
    await writeFile(lock, '{');
    await expect(withCrossProcessFileLock(root, lock, async () => 0, { timeoutMs: 20 }))
      .rejects.toThrow(/超时/);
    await utimes(lock, 1, 1);
    let active = 0;
    await Promise.all([1, 2, 3].map(() => withCrossProcessFileLock(root, lock, async () => {
      expect(++active).toBe(1);
      await delay(20);
      active--;
    })));
    expect(await readdir(root)).toEqual([]);
    await withCrossProcessFileLock(root, lock, async () => {
      await rename(lock, lock + '.old');
      await writeFile(lock, 'successor');
    });
    expect(await readFile(lock, 'utf8')).toBe('successor');
  });

  it('rejects escaping, linked directories and linked lock leaves without touching targets', async () => {
    const trusted = path.join(root, 'trusted');
    const outside = path.join(root, 'outside');
    await mkdir(trusted);
    await mkdir(outside);
    const link = path.join(trusted, 'link');
    await symlink(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    for (const lock of [path.join(outside, 'escape'), path.join(link, 'foo.lock'), link]) {
      await expect(withCrossProcessFileLock(trusted, lock, async () => 0))
        .rejects.toBeInstanceOf(PathBoundaryViolationError);
    }
    expect(await readdir(outside)).toEqual([]);
  });
});
