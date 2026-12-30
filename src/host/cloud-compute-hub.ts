import path from 'node:path';
import { ComfyClient, type ComfyClientOptions } from './comfy-client.js';
import { validateComfyBaseUrl } from './env-security.js';
import { PathBoundaryViolationError, readFileWithinRealRoot, withCrossProcessFileLock, writeFileAtomicallyWithinRealRoot } from './network-security.js';
import type { RemoteCompute } from '../shared/types.js';
export { exportCloudComfyBundle } from './cloud-bundles.js';

type Session = { origin:string; authToken:string; provider:RemoteCompute['provider'] };
export class CloudComputeHub {
  private session?:Session;
  private info?:RemoteCompute;
  private pending?:{origin:string};
  constructor(private options:{
    stateDir:()=>string; trust:()=>ReadonlySet<string>; transport:Pick<ComfyClientOptions,'dnsLookup'|'fetchImpl'>;
    attach:(origin?:string)=>void;
  }) {}
  get remoteCompute() { return this.info; }
  get status() { return {remoteCompute:this.info,pendingRemoteConnection:this.pending}; }
  get trustedRemoteOrigins() {
    const origins = new Set(this.options.trust());
    if (this.session) origins.add(this.session.origin);
    return origins;
  }
  headers():Record<string,string> {
    return this.session?.authToken ? {Authorization:'Bearer '+this.session.authToken} : {};
  }
  async connectRemoteComfy(args:Record<string,unknown>, ui:boolean, signal?:AbortSignal) {
    const dest = validateComfyBaseUrl(String(args.remoteBaseUrl ?? ''),{allowRemote:true});
    const {origin,isLoopback} = dest;
    const rootDir = this.options.stateDir();
    const targetPath = path.join(rootDir,'remote-comfy-session.json');
    return withCrossProcessFileLock(rootDir,targetPath+'.lock',async()=>{
      let stored: Awaited<ReturnType<typeof readFileWithinRealRoot>>;
      for (let attempt = 0; ; attempt++) {
        try {
          stored = await readFileWithinRealRoot(rootDir,targetPath,{maxBytes:65536});
          break;
        } catch (err) {
          if (attempt >= 3 || !(err instanceof PathBoundaryViolationError) || !err.message.includes('父级目录发生并发重命名')) throw err;
          await new Promise(r => setTimeout(r, 8 * (attempt + 1)));
        }
      }
      let prev;
      if (stored) {
        try { prev = JSON.parse(stored.bytes.toString()); }
        catch { throw Error('远程会话文件损坏'); }
      }
      if (prev && (!Array.isArray(prev.trustedRemoteOrigins) || typeof prev.authToken!=='string'))
        throw Error('远程会话格式无效');
      const trusted = new Set<string>(prev?.trustedRemoteOrigins ?? []);
      if (!ui && !isLoopback && !trusted.has(origin) && !this.options.trust().has(origin)) {
        this.pending = {origin};
        return {started:false,autoRunExemptBlocked:true,summaryZh:'请在远程算力面板确认地址和令牌',...this.status};
      }
      if (this.session && this.session.origin !== origin) throw Error('请先断开当前算力');
      const authToken = ui && typeof args.authToken === 'string' ? args.authToken.trim() :
        prev?.origin === origin ? prev.authToken : '';
      if (typeof authToken !== 'string' || authToken.length > 4096 || /[^\x21-\x7e]/.test(authToken))
        throw Error('门卫令牌格式无效');
      const provider = args.cloudProvider;
      const session:Session = { origin,authToken,provider:provider==='autodl_linux'||provider==='colab_drive_pro'||provider==='colab_free_15g'
        ? provider : isLoopback?'local_ssh_tunnel':'lan_or_https' };
      if (!isLoopback) trusted.add(origin);
      // Probe through a separate pinned client. A failed probe cannot change the live credentials.
      const client = new ComfyClient({...this.options.transport,getBaseUrl:()=>origin,
        getTrustedRemoteOrigins:()=>trusted,getAuthHeaders:():Record<string,string>=>authToken?{Authorization:'Bearer '+authToken}:{}});
      const stats = await client.getSystemStats(signal);
      const gpu = stats.devices?.find(d=>d.type!=='cpu');
      if (!gpu || typeof gpu.name !== 'string') throw Error('未读取到有效远程 GPU');
      const total = gpu.vram_total;
      const free = gpu.vram_free;
      const verified = Number.isSafeInteger(total) && total >= 512 * 2**20 && total <= 512 * 2**30 &&
        (free === undefined || (Number.isSafeInteger(free) && free >= 0 && free <= total));
      const desc = [gpu.name,gpu.type,stats.system?.pytorch_version].join(' ');
      const remoteCompute:RemoteCompute = {connected:true,provider:session.provider,baseUrlRedacted:origin,
        hasAuthToken:!!authToken,gpuName:gpu.name.slice(0,128).replace(/[\p{Extended_Pictographic}\p{Cc}]/gu,''),
        backend:/rocm|hip|gfx|radeon|amd/i.test(desc)?'rocm':/cuda|nvidia/i.test(desc)?'cuda':'unknown',
        vramTotalBytes:verified ? total : 0, vramFreeBytes:verified ? free ?? 0 : 0 };
      signal?.throwIfAborted();
      await writeFileAtomicallyWithinRealRoot({rootDir,targetPath,data:JSON.stringify({...session,trustedRemoteOrigins:[...trusted]})});
      this.session=session;
      this.info=remoteCompute;
      this.pending=undefined;
      this.options.attach(origin);
      return {started:true,autoRunExemptBlocked:false,summaryZh:verified ? '已连接远程算力' : '已连接，显存容量未核实，请核对远端设备信息，高档风险告警保留',...this.status};
    });
  }
  async teardownRemoteComfy(client:ComfyClient,shutdown:boolean,signal?:AbortSignal) {
    if (!this.session) throw Error('没有已连接的远程算力');
    let summaryZh='已释放显存并断开连接';
    try {
      await client.freeMemory({signal});
      if (shutdown) summaryZh = await client.teardownGateway(signal) ? '已请求销毁云实例' : '已释放显存，未检测到门卫，请手动关闭实例';
    } finally {
      this.session=undefined;
      this.info=undefined;
      this.pending=undefined;
      this.options.attach();
    }
    return {started:false,autoRunExemptBlocked:false,summaryZh};
  }
}
