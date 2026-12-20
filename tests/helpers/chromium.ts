import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Real Chromium through a dynamic localhost socket in a disposable test-only profile. */
export const chrome = [
  ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)']].flatMap(root => root
    ? [join(root, 'Microsoft/Edge/Application/msedge.exe'), join(root, 'Google/Chrome/Application/chrome.exe')]
    : []),
  '/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(path => existsSync(path));
type PipeResult = Record<string, unknown>;
export const browserDelay = (ms: number) => new Promise<void>(done => setTimeout(done, ms));

export async function chromeSocket(dir: string) {
  const profile = join(dir, 'profile');
  const child = spawn(chrome!, ['--headless=new','--disable-extensions','--disable-background-networking','--disable-component-update',
    '--disable-gpu','--disable-background-timer-throttling','--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows','--disable-sync','--disable-dev-shm-usage','--no-first-run','--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=0','--window-size=1440,1100','--user-data-dir='+profile,'about:blank'], {
    stdio: 'ignore', windowsHide: true,
  });
  let exited = false;
  const ended = new Promise<void>(done => {
    const finish = () => { exited = true; done(); };
    child.once('exit', finish);
    child.once('error', finish);
  });
  async function terminate(): Promise<void> {
    if (exited || !child.pid) return;
    child.kill();
    const fallback = setTimeout(() => child.kill('SIGKILL'), 1500);
    try { await ended; } finally { clearTimeout(fallback); }
  }
  try {
    let endpoint: string | undefined;
    const readyBy = Date.now() + 20_000;
    // Chrome publishes its own randomized private endpoint only once DevTools is listening.
    while (Date.now() < readyBy && (!exited || child.exitCode === 0)) {
      try {
        const [port, pathname] = readFileSync(join(profile,'DevToolsActivePort'),'utf8').trim().split(/\r?\n/);
        if (port && /^\d{1,5}$/.test(port) && Number(port)>=1024 && Number(port)<=65535 &&
            pathname && /^\/devtools\/browser\/[0-9a-f-]+$/i.test(pathname)) {
          endpoint = 'ws://127.0.0.1:'+port+pathname;
          break;
        }
      } catch { /* Profile is not ready. No request until Chrome publishes the endpoint. */ }
      await browserDelay(75);
    }
    if (!endpoint) throw new Error('Chromium did not publish its local inspection endpoint');
    const socket = new WebSocket(endpoint);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chromium local socket did not open')), 8_000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once:true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Chromium local socket failed')); }, { once:true });
    });
    let next = 0;
    const pending = new Map<number, { resolve:(v:PipeResult)=>void; reject:(e:Error)=>void }>();
    const fail = () => {
      for (const waiter of pending.values()) waiter.reject(new Error('Chromium inspection socket closed'));
      pending.clear();
    };
    socket.addEventListener('close', fail);
    socket.addEventListener('error', fail);
    socket.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      let parsed: { id?:number; error?:{code?:number}; result?:PipeResult };
      try { parsed = JSON.parse(event.data) as typeof parsed; } catch { return; }
      if (parsed.id === undefined) return;
      const waiter = pending.get(parsed.id);
      pending.delete(parsed.id);
      if (!waiter) return;
      if (parsed.error) waiter.reject(new Error('Chromium protocol error '+parsed.error.code));
      else waiter.resolve(parsed.result ?? {});
    });
    function send(method:string,params:Record<string,unknown>={},sessionId?:unknown):Promise<PipeResult> {
      const id = ++next;
      return new Promise<PipeResult>((resolve,reject)=>{
        if (socket.readyState !== WebSocket.OPEN) return reject(new Error('Chromium inspection socket not open'));
        const timer=setTimeout(()=>{
          pending.delete(id);reject(new Error('Chromium did not respond to '+method));
        },12_000);
        pending.set(id,{resolve:v=>{clearTimeout(timer);resolve(v);},reject:e=>{clearTimeout(timer);reject(e);}});
        socket.send(JSON.stringify({id,method,params,sessionId}));
      });
    }
    async function close(): Promise<void> {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        if (socket.readyState === WebSocket.OPEN) {
          // Let Chrome drain and stop its profile-writing workers before removing the profile.
          socket.send(JSON.stringify({ id: ++next, method: 'Browser.close' }));
          // Windows Edge can return from the launcher before the profile is closed.
        const closed = new Promise<void>(done => socket.addEventListener('close', () => done(), { once: true }));
        await Promise.race([Promise.all([ended, closed]), new Promise<void>(done => { deadline = setTimeout(done, 4000); })]);
        }
      } finally {
        if (deadline) clearTimeout(deadline);
        socket.close();
        await terminate();
      }
    }
    return { send, close };
  } catch (e) {
    await terminate();
    throw e;
  }
}
