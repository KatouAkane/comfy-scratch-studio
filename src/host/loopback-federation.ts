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
function askMuseWish(): Promise<PeerReply> {
  return new Promise(resolve => {
    const req = request({
      hostname: '127.0.0.1', port: 8019, path: '/v1/free', method: 'POST', agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': 2 },
      signal: AbortSignal.timeout(1200),
    }, res => {
      const status = res.statusCode ?? 0;
      res.on('error', () => resolve('unavailable'));
      if (status !== 200) {
        resolve(releaseReply(status, ''));
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > 4096) {
          resolve('unavailable');
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve(releaseReply(status, Buffer.concat(chunks).toString('utf8'))));
      res.on('close', () => resolve('unavailable'));
    });
    req.on('error', () => resolve('unavailable'));
    req.end('{}');
  });
}

export async function requestLoopbackRelease(options: {
  local: boolean;
  baseUrl: string;
  vramGb: number | undefined;
  measureGb: (signal: AbortSignal) => Promise<number>;
  cancelled: () => boolean;
}, send: () => Promise<PeerReply> = askMuseWish): Promise<ReleaseResult> {
  if (!options.local || !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):8188\/?$/i.test(options.baseUrl)
      || options.cancelled()) return 'skipped';
  try {
    const gb = options.vramGb || await options.measureGb(AbortSignal.timeout(700));
    if (!Number.isFinite(gb) || gb <= 0 || gb > 8 || options.cancelled()) return 'skipped';
    return await send();
  } catch {
    return 'unavailable';
  }
}
