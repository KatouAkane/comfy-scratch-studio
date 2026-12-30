import { reviewAssociatedFile, reviewNotice } from './file-review.js';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PLUGIN_VERSION } from '../../host/host-settings.js';
import { withCrossProcessFileLock } from '../../host/network-security.js';
import { COMFY_SCRATCH_AUTH_TOKEN_HEADER, type HostCapabilities } from '../../shared/index.js';
import {
  generateSessionAuthToken, resolveInitialAgySharedDir, startLocalStudioServer,
  type LocalStudioServerInstance, type LocalStudioServerOptions,
} from '../agy/local-studio-server.js';
import { createWindowLauncher, type WindowLauncher } from './window.js';

export const STANDALONE_CAPABILITIES: HostCapabilities = {
  platform: 'standalone_desktop', showBuiltinSettingsTab: true,
  supportsNativeFloat: false, supportsBrowserPopout: true, supportsChatBridge: false,
};

export interface StandaloneOptions extends Pick<LocalStudioServerOptions,
  'initialSettings' | 'runtimeDeps' | 'fallbackSharedDir' | 'autoDiscoverSharedDir' | 'appHtmlPath' | 'dshHome'> {
  dataDir?: string;
  idleExitMs?: number;
  startupGraceMs?: number;
  sidecar?: boolean;
  openFile?: string;
  launchCompanionWindow?: WindowLauncher;
}

interface InstanceRecord { pid: number; port: number; key: string }

async function requestExisting(file: string, review?: string) {
  let record: InstanceRecord;
  try {
    record = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (err instanceof SyntaxError) return; // Replaced atomically under the instance lock.
    throw err;
  }
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 0 || record.pid > 0x7fffffff ||
      !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
      typeof record.key !== 'string' || !/^[a-f0-9]{64}$/.test(record.key)) return;
  try { process.kill(record.pid, 0); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return;
    throw err;
  }

  const origin = 'http://127.0.0.1:' + record.port;
  const endpoint = origin + '/comfy-scratch/app/launch';
  const deadline = Date.now() + 2000;
  const request = async (init: RequestInit) => {
    try {
      return await fetch(endpoint, { ...init, redirect:'manual', signal:AbortSignal.timeout(2000) });
    } catch (err) {
      const code = ((err as Error).cause as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ECONNREFUSED' || code?.startsWith('HPE_')) return;
      throw err;
    }
  };
  for (;;) {
    // Verify the listener before disclosing any instance secret to a reused port.
    const nonce = randomBytes(16).toString('hex');
    const probe = await request({method:'HEAD', headers:{'x-studio-challenge':nonce}});
    if (!probe) return;
    const proof = createHmac('sha256', record.key).update(nonce + ':' + record.pid).digest('hex');
    if (probe.headers.get('x-studio-proof') !== proof) return;
    if (probe.status === 204) {
      const response = await request({
        method:'POST',
        headers:{[COMFY_SCRATCH_AUTH_TOKEN_HEADER]:record.key, ...(review ? {'x-studio-review':review} : {})},
      });
      if (!response) return;
      if (response.ok) {
        const {pid,appUrl} = await response.json() as {pid:number;appUrl:string};
        const url = new URL(appUrl);
        if (pid !== record.pid || url.origin !== origin || url.pathname !== '/comfy-scratch/app' ||
            !/^[a-f0-9]{48}$/.test(url.searchParams.get('ticket') ?? '')) throw Error('工作台响应无效。');
        return {pid,origin,appUrl};
      }
      await response.body?.cancel();
      if (response.status !== 503) throw Error('工作台暂时无法响应，请稍后重试。');
    }
    if (Date.now() >= deadline) throw Error('已有工作台正在退出，请稍后重试。');
    await delay(80);
  }
}

// LoRA downloads run inside the HTTP handler even if its socket closes. Bootstrap
// and node installation continue independently, as do sweep poster and gallery writes.
async function drained(server: LocalStudioServerInstance): Promise<boolean> {
  const runtime = server.mounted.runtime;
  const queue = runtime.queueScheduler;
  const busy = () => server.pendingWrites > 0 || queue.getQueueDepth() ||
    queue.getIdleQueueDepth() > queue.pausedIdleDepth ||
    queue.getJobsSnapshot().some(job => ['queued','submitting','running','unknown_submitted'].includes(job.status)) ||
    ['uploading_dataset','training_running','cancelling','downloading_artifact','verifying_safetensors']
      .includes(runtime.trainerHub.getActiveSession()?.status ?? '');
  if (busy()) return false;
  const revision = server.writeRevision;
  const sweep = server.mounted.getActiveSweep();
  if (sweep?.status === 'running' && !sweep.cells.some(cell =>
    cell.jobId && queue.getJob(cell.jobId)?.status === 'idle_queued')) return false;
  await Promise.all([
    runtime.bootstrapProvisioner.waitForIdle(),
    runtime.customNodeManager.waitForIdle(),
    runtime.waitForGalleryArchiveIdle(),
  ]);
  return revision === server.writeRevision && !busy();
}

export async function startStandalone(options: StandaloneOptions = {}) {
  const dataDir = path.resolve(options.dataDir || process.env.COMFY_SCRATCH_STANDALONE_DATA_DIR ||
    path.join(process.env.APPDATA || os.homedir(), 'ComfyScratchStudio'));
  const startupGraceMs = options.startupGraceMs ?? 60_000;
  if (!Number.isInteger(startupGraceMs) || startupGraceMs < 1 || startupGraceMs > 2147483647)
    throw Error('启动宽限时间无效。');
  const idleMs = options.idleExitMs ?? 15_000;
  if (!Number.isInteger(idleMs) || idleMs < 1 || idleMs > 2147483647) throw new Error('空闲时间无效。');
  const review = options.openFile === undefined ? undefined : await reviewAssociatedFile(options.openFile);
  await mkdir(dataDir, { recursive: true });
  const file = path.join(dataDir, 'standalone-instance.json');
  const launch = options.launchCompanionWindow ?? createWindowLauncher(dataDir);
  const instance = await withCrossProcessFileLock(dataDir, file + '.lock', async () => {
    const existing = await requestExisting(file, review);
    if (existing) return { ...existing, reused: true as const };

    const fallbackSharedDir = options.fallbackSharedDir || await resolveInitialAgySharedDir({
      dataDir, autoDiscover: options.autoDiscoverSharedDir, dshHome: options.dshHome,
      defaultSharedDir: path.join(dataDir, 'ComfyUI-Shared'),
    });
    const key = generateSessionAuthToken();
    let timer: NodeJS.Timeout | undefined;
    let generation = 0;
    let windows = 0;
    let quitting = false;
    let resolveClosed!: () => void;
    let rejectClosed!: (err: unknown) => void;
    const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });

    const pendingLaunches: number[] = [];
    function resetIdle(count: number, launching = false) {
      if (quitting) return;
      const now = Date.now();
      while (pendingLaunches.length && pendingLaunches[0]! <= now) pendingLaunches.shift();
      if (launching) pendingLaunches.push(now + startupGraceMs);
      else if (count > windows) pendingLaunches.shift();
      windows = count;
      const epoch = ++generation;
      clearTimeout(timer);
      if (!windows && !options.sidecar) {
        const remaining = (pendingLaunches.at(-1) ?? 0) - now;
        timer = setTimeout(() => { void finish(epoch); }, remaining > 0 ? remaining : idleMs);
      }
    }
    const localServer = await startLocalStudioServer({
      ...options, dataDir, fallbackSharedDir, capabilities: STANDALONE_CAPABILITIES,
      initialSettings: { comfySharedDir: fallbackSharedDir, ...options.initialSettings },
      instanceKey: key, onWindowsChanged: resetIdle, onLaunch: () => resetIdle(windows, true),
    });

    async function finish(epoch: number) {
      try {
        while (epoch === generation && !(await drained(localServer))) await delay(100);
        if (epoch !== generation) return;
        quitting = true;
        localServer.stopAdmission();
        try {
          const queue = localServer.mounted.runtime.queueScheduler;
          const sweep = localServer.mounted.getActiveSweep();
          const waiting = sweep?.status === 'running' ? sweep.cells.find(cell =>
            cell.jobId && queue.getJob(cell.jobId)?.status === 'idle_queued') : undefined;
          await queue.parkIdleQueue(localServer.stateDir, waiting?.jobId ?? undefined);
          await queue.purgeNow();
        } finally {
          await localServer.close();
          // A successor may already own the record after the listener closes.
          await withCrossProcessFileLock(dataDir, file + '.lock', async () => {
            if ((await readFile(file, 'utf8')) === JSON.stringify(record)) await unlink(file);
          });
        }
        resolveClosed();
      } catch (err) { rejectClosed(err); }
    }
    function close() {
      if (!quitting) {
        quitting = true;
        clearTimeout(timer);
        localServer.stopAdmission();
        void finish(++generation);
      }
      return closed;
    }
    const record: InstanceRecord = { pid: process.pid, port: localServer.port, key };
    const temp = file + '.' + key.slice(0, 12);
    try {
      await mkdir(localServer.stateDir, {recursive:true});
      await writeFile(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      await rename(temp, file);
      await localServer.mounted.runtime.queueScheduler.restoreIdleQueue(localServer.stateDir);
    } catch (err) {
      await localServer.close();
      throw err;
    }
    const appUrl = localServer.issueAppLaunchTicket({ platform: 'standalone_desktop', loadedRecipe: reviewNotice(review) });
    return { pid: process.pid, origin: localServer.origin, appUrl, reused: false as const, localServer, close, closed };
  });
  if (!options.sidecar) {
    const result = await launch(instance.appUrl);
    if (!result.launched && result.mode !== 'disabled') console.error('未能打开工作台，请检查默认浏览器。');
  }
  return instance;
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name: string) => args.find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  const sidecar = args.includes('--tauri-sidecar');
  const instance = await startStandalone({
    openFile: arg('--open-file'),
    dataDir: arg('--data-dir'), fallbackSharedDir: arg('--shared-dir'),
    autoDiscoverSharedDir: !args.includes('--no-auto-discover'),
    idleExitMs: Number(arg('--idle-exit-ms') ?? 15000), sidecar,
    startupGraceMs: Number(arg('--startup-grace-ms') ?? 60000),
    appHtmlPath: fileURLToPath(new URL('./ui/app.html', import.meta.url)),
  });
  const { pid, origin, appUrl } = instance;
  if (sidecar) process.stdout.write(JSON.stringify({
    event: 'comfy_scratch_sidecar_ready', version: PLUGIN_VERSION, origin, appUrl, pid, reused: instance.reused,
  }) + '\n');
  if (instance.reused) return;
  const shutdown = () => { void instance.close(); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  if (sidecar) {
    process.stdin.once('close', shutdown);
    process.stdin.once('end', shutdown);
    process.stdin.resume();
  }
  await instance.closed;
  if (sidecar) process.stdin.pause();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(err => {
    console.error('工作台启动或退出失败', err instanceof Error ? err.message : '未知错误');
    process.exitCode = 1;
  });
}
