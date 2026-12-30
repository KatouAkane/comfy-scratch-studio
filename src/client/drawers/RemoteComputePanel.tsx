import { useState } from 'react';
import type { EnvironmentSetupDrawerProps } from './EnvironmentSetupDrawer.js';

export function RemoteComputePanel({store,snapshot}:EnvironmentSetupDrawerProps) {
  const [provider,choose]=useState('autodl_linux');
  const [busy,setBusy]=useState(false);
  const [message,report]=useState('');
  const [bundle,setBundle]=useState<{directory:string;models:string[];manualModels:string[]}>();
  const {remoteCompute:gpu,pendingRemoteConnection:pending}=snapshot.health;
  async function run(action:string,body:Record<string,unknown>){
    setBusy(true); report('');
    try {
      const data=await store.studioAction('env/remote/'+action,body);
      if(data.cloudBundle) setBundle(data.cloudBundle);
      report(data.summaryZh??'');
    } catch(error){report(String(error));}
    finally{setBusy(false);}
  }
  return <section className="cs-w5 cs-remote cs-mono">
    <strong>按当前画布生成启动包</strong>
    <select aria-label="云算力平台" value={provider} onChange={e=>{choose(e.target.value);setBundle(undefined)}}>
      <option value="autodl_linux">AutoDL / 国内云主机 (.sh + SSH 指引)</option>
      <option value="colab_free_15g">Colab 免费 15GB 云盘学生档 (.ipynb)</option>
      <option value="colab_drive_pro">Colab Drive Pro 全量持久化档 (.ipynb)</option>
    </select>
    <button disabled={busy} onClick={()=>void run('export-bundle',{cloudProvider:provider,workspace:snapshot.workspace})}>生成云端启动包</button>
    {provider.startsWith('colab_') && <small>
      Colab 持久化模型目录：默认主写 /content/drive/MyDrive/ComfyUI-Shared/models/（可选环境变量 COMFY_EXTRA_RO_MODELS_DIR 挂载只读复用库）；交互模式默认保活不强制断开，仅过夜批跑开启 COMFY_SCRATCH_AUTO_UNASSIGN=1。
    </small>}
    {bundle && <output>{bundle.directory}<br/>{bundle.models.join('、')}
      {bundle.manualModels.length>0 && <p>请手动放置 · {bundle.manualModels.join('、')}</p>}</output>}
    <strong>远程 / SSH 隧道直连</strong>
    {pending && <output>待人工确认 · {pending.origin}。连接后，提示词与参考图将发送至该地址。</output>}
    {gpu?.connected ? <>
      <output>{gpu.baseUrlRedacted}<br/>{gpu.gpuName} · {gpu.backend.toUpperCase()} · 可用 {(gpu.vramFreeBytes/2**30).toFixed(1)} / {(gpu.vramTotalBytes/2**30).toFixed(1)} GB</output>
      <button disabled={busy} onClick={()=>void run('teardown',{})}>释放显存并断开</button>
      <button disabled={busy} onClick={()=>void run('teardown',{shutdownCloudInstance:true})}>收工销毁云实例 (防漏点)</button>
    </> : <form className="cs-w5" key={pending?.origin} onSubmit={e=>{
      e.preventDefault();
      const data=new FormData(e.currentTarget);
      e.currentTarget.reset();
      void run('connect',{...Object.fromEntries(data),...(bundle && {cloudProvider:provider})});
    }}>
      <label>连接地址<input required type="url" name="remoteBaseUrl" defaultValue={pending?.origin}
        placeholder="https://your-cloud-comfy.example.com 或本机 SSH 隧道地址"/></label>
      <label>Bearer 门卫令牌<input type="password" autoComplete="off" name="authToken"/></label>
      <small>仅连接可信地址。公网请使用 HTTPS 或本机 SSH 隧道。</small>
      <button disabled={busy}>{pending?'确认并连接待审地址':'连接并探测远程显卡'}</button>
    </form>}
    <output role="status">{busy?'正在处理…':message}</output>
  </section>;
}
