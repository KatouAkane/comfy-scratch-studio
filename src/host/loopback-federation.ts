import { request } from 'node:http';

export type ReleaseResult = 'skipped' | 'busy' | 'released' | 'unavailable';
type PeerReply = Exclude<ReleaseResult, 'skipped'>;

export function releaseReply(status: number, payload: string): PeerReply {
  if (status === 409) return 'busy';
  if (status !== 200 || payload.length > 4096) return 'unavailable';
  try {
    const value: unknown = JSON.parse(payload);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'unavailable';
    if ('busy' in value && value.busy === true) return 'busy';
    if ('freed' in value && value.freed === true) return 'released';
  } catch { /* Optional peer may be absent or speak a different protocol. */ }
  return 'unavailable';
}

// Fixed numeric loopback, direct socket, no redirects, proxy, cookies, or forwarded tokens.
// No job data leaves Comfy. A timeout is not an acknowledgement of eviction.
type Route = '/health' | '/v1/free';
type Reply = { status: number; body: string };
function exchange(path: Route): Promise<Reply> {
  return new Promise(resolve => {
    const release = path === '/v1/free';
    const unavailable = () => resolve({ status: 0, body: '' });
    const req = request({
      hostname: '127.0.0.1', port: 8019, path, method: release ? 'POST' : 'GET', agent: false,
      headers: release ? { 'Content-Type': 'application/json', 'Content-Length': 2 } : {},
      signal: AbortSignal.timeout(release ? 1200 : 500),
    }, res => {
      const status = res.statusCode ?? 0;
      res.on('error', unavailable);
      if (status !== 200) {
        resolve({ status, body: '' });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4096) {
          unavailable();
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('close', unavailable);
    });
    req.on('error', unavailable);
    req.end(release ? '{}' : undefined);
  });
}

// Older workers wait on a render lock and may release after our timeout. Do not
// call their endpoint. The compatible worker rechecks active + queued work atomically.
export async function askMuseWish(cancelled: () => boolean, call = exchange): Promise<PeerReply> {
  try {
    const health = await call('/health');
    if (health.status !== 200 || health.body.length > 4096 || cancelled()) return 'unavailable';
    const worker: unknown = JSON.parse(health.body);
    if (!worker || typeof worker !== 'object' || !('free_if_idle' in worker) || worker.free_if_idle !== true)
      return 'unavailable';
    if ('busy' in worker && worker.busy === true) return 'busy';
    const result = await call('/v1/free');
    return releaseReply(result.status, result.body);
  } catch {
    return 'unavailable';
  }
}

export async function requestLoopbackRelease(options: {
  local: boolean;
  baseUrl: string;
  vramGb: number | undefined;
  measureGb: (signal: AbortSignal) => Promise<number>;
  cancelled: () => boolean;
}, send: (cancelled: () => boolean) => Promise<PeerReply> = askMuseWish): Promise<ReleaseResult> {
  if (!options.local || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):8188\/?$/i.test(options.baseUrl)
      || options.cancelled()) return 'skipped';
  try {
    const gb = options.vramGb || await options.measureGb(AbortSignal.timeout(700));
    if (!Number.isFinite(gb) || gb <= 0 || gb > 8 || options.cancelled()) return 'skipped';
    return await send(options.cancelled);
  } catch {
    return 'unavailable';
  }
}
