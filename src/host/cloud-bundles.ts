import path from 'node:path';
import { CURATED_BASE_MODEL_PACK_MAP, CURATED_CUSTOM_NODE_PACK_MAP, type ScratchWorkspaceAst } from '../shared/index.js';
import { compileWorkspaceAst } from '../compiler/compile.js';
import { recipeDependencies } from '../compiler/csrecipe-codec.js';
import { writeFileAtomicallyWithinRealRoot } from './network-security.js';

export const COLAB_DUAL_MOUNT_HINTS = {
  primaryModelsDirRw: '/content/drive/MyDrive/ComfyUI-Shared/models/',
  sharedModelsDirRoEnvVar: 'COMFY_EXTRA_RO_MODELS_DIR',
  interactiveKeepAliveDefault: true,
  autoUnassignEnvVar: 'COMFY_SCRATCH_AUTO_UNASSIGN',
  summaryZh:
    'Colab 持久化模型目录：主写 /content/drive/MyDrive/ComfyUI-Shared/models/（可通过 COMFY_EXTRA_RO_MODELS_DIR 挂载只读模型库；交互模式默认保活不断连，仅过夜批跑或显式收工时释放实例）',
} as const;

// Never interpolate workspace text into executable code. Only catalog artifacts are provisioned.
const gateway = String.raw`
import hmac, secrets, socket, select, threading, http.server, http.client
token = secrets.token_hex(32)
done = threading.Event()
class Gateway(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def parse_request(self):
        if not super().parse_request():
            return False
        auth = self.headers.get_all('Authorization', [])
        if len(auth) != 1 or not hmac.compare_digest(auth[0].encode(), ('Bearer ' + token).encode()):
            self.send_error(401)
            return False
        return True

    def dispatch(self):
        if self.command == 'POST' and self.path == '/comfy-scratch-gateway/teardown':
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b'{}')
            done.set()
            return
        if not self.path.startswith('/') or 'Transfer-Encoding' in self.headers:
            self.send_error(400)
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            self.send_error(400)
            return
        if not 0 <= size <= 134217728:
            self.send_error(413)
            return
        upgrade = self.headers.get('Upgrade','').lower() == 'websocket'
        with socket.create_connection(('127.0.0.1',8189),timeout=30) as upstream:
            request = [self.command+' '+self.path+' HTTP/1.1','Host: 127.0.0.1:8189',
                       'Connection: '+('Upgrade' if upgrade else 'close'),'Content-Length: '+str(size)]
            for name,value in self.headers.items():
                if name.lower() in ('content-type','accept','upgrade','sec-websocket-key','sec-websocket-version','sec-websocket-protocol'):
                    if '\r' in value or '\n' in value:
                        self.send_error(400)
                        return
                    request.append(name+': '+value)
            upstream.sendall(('\r\n'.join(request)+'\r\n\r\n').encode('latin1'))
            if size:
                upstream.sendall(self.rfile.read(size))
            sockets = [upstream,self.connection] if upgrade else [upstream]
            while not done.is_set():
                for src in select.select(sockets,[],[],1)[0]:
                    chunk = src.recv(65536)
                    if not chunk:
                        return
                    (upstream if src is self.connection else self.connection).sendall(chunk)

    do_GET = do_POST = do_HEAD = do_DELETE = do_PUT = do_PATCH = do_OPTIONS = dispatch

def run_gateway():
    server = http.server.ThreadingHTTPServer(('0.0.0.0',8188),Gateway)
    server.timeout = 1
    child = subprocess.Popen([sys.executable,'main.py','--listen','127.0.0.1','--port','8189',
                              '--output-directory',str(output),'--extra-model-paths-config',str(config)],cwd=comfy)
    print('Authorization: Bearer '+token, flush=True)
    try:
        while child.poll() is None and not done.is_set():
            server.handle_request()
    finally:
        server.server_close()
        try:
            if child.poll() is None:
                conn = http.client.HTTPConnection('127.0.0.1',8189,timeout=5)
                conn.request('POST','/free',b'{"unload_models":true,"free_memory":true}',{'Content-Type':'application/json'})
                conn.getresponse().read()
                conn.close()
        finally:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
`;

const provision = String.raw`
from pathlib import Path
import hashlib, shutil, sys, subprocess, json
def run(*args):
    subprocess.run(args,check=True)

def setup():
    if not comfy.exists():
        run('git','clone','--depth','1','https://github.com/comfyanonymous/ComfyUI.git',comfy)
    run(sys.executable,'-m','pip','install','-r',comfy/'requirements.txt')
    for folder in (output, persistent/'loras', persistent/'recipes',models):
        folder.mkdir(parents=True,exist_ok=True)
    for repo, commit, name in nodes:
        target = comfy/'custom_nodes'/name
        if not target.exists():
            run('git','clone','--no-checkout',repo,target)
        run('git','-C',target,'checkout','--detach',commit)
        if (target/'requirements.txt').exists():
            run(sys.executable,'-m','pip','install','-r',target/'requirements.txt')
    for folder,name,primary,fallback,digest in files:
        target = storage/folder/name
        target.parent.mkdir(parents=True,exist_ok=True)
        if not target.exists():
            part = target.with_suffix('.part')
            for url in dict.fromkeys([primary,fallback]):
                if not url.startswith('https://'):
                    continue
                try:
                    run('curl','-fL','--retry','3','-C','-','-o',part,url)
                except subprocess.CalledProcessError:
                    continue
                if digest:
                    sha = hashlib.sha256()
                    with part.open('rb') as stream:
                        for chunk in iter(lambda:stream.read(8388608),b''):
                            sha.update(chunk)
                    if sha.hexdigest()!=digest:
                        part.unlink()
                        continue
                part.replace(target)
                break
            if not target.exists():
                raise RuntimeError('请手动安装 '+name)
        if storage != models:
            cache = models/folder/name
            cache.parent.mkdir(parents=True,exist_ok=True)
            if not cache.exists() or cache.stat().st_size!=target.stat().st_size:
                shutil.copyfile(target,cache)
    paths = {k:str(models/k) for k in ('checkpoints','unet','clip','vae','controlnet','clip_vision','ipadapter','upscale_models')}
    paths['loras'] = str(persistent/'loras')
    yaml_cfg = {'scratch':paths}
    if 'drive_models_rw' in globals() and drive_models_rw.exists() and drive_models_rw != models:
        yaml_cfg['drive_shared_rw'] = {k:str(drive_models_rw/k) for k in ('checkpoints','unet','clip','vae','controlnet','clip_vision','ipadapter','upscale_models','loras')}
    if 'extra_shared_models' in globals() and extra_shared_models is not None and extra_shared_models.exists():
        yaml_cfg['extra_shared_ro'] = {k:str(extra_shared_models/k) for k in ('checkpoints','unet','clip','vae','controlnet','clip_vision','ipadapter','upscale_models','loras')}
    config.write_text(json.dumps(yaml_cfg),encoding='utf8')
`;

export async function exportCloudComfyBundle(rootDir:string, workspace:ScratchWorkspaceAst, provider:unknown, signal?:AbortSignal) {
  if (provider!=='autodl_linux' && provider!=='colab_free_15g' && provider!=='colab_drive_pro') throw Error('请选择云算力平台');
  const dependencies=recipeDependencies(workspace);
  const packs=dependencies.requiredModelPacks.map(id=>CURATED_BASE_MODEL_PACK_MAP[id]);
  const files=Array.from(new Map(packs.flatMap(p=>p.files).map(f=>[f.artifactKey,f])).values());
  const compiled=compileWorkspaceAst(workspace);
  if (!compiled.ok || !compiled.comfyPrompt) throw Error(compiled.summaryZh);
  const folders:Record<string,string>={unet_name:'unet',clip_name:'clip',clip_name1:'clip',clip_name2:'clip',vae_name:'vae',
    ckpt_name:'checkpoints',ipadapter_file:'ipadapter',control_net_name:'controlnet',lora_name:'loras',model_name:'upscale_models'};
  const manualModels=new Set<string>();
  for (const node of Object.values(compiled.comfyPrompt)) for (const [key,v] of Object.entries(node.inputs)) {
    if (!Object.hasOwn(folders,key) || typeof v!=='string' || !v) continue;
    const file=v.split(/[\\/]/).pop()!;
    if (!files.some(f=>f.filename===file)) manualModels.add((node.class_type==='CLIPVisionLoader'?'clip_vision':folders[key])+'/'+file);
  }
  const downloads=files.map(f=>[f.subfolder,f.filename,f.domesticUrl,f.fallbackUrl,f.sha256??'']);
  const nodes=dependencies.requiredCustomNodes.map(id=>{
    const n=CURATED_CUSTOM_NODE_PACK_MAP[id];
    return [n.repoUrl,n.pinnedCommit,n.dirName];
  });
  const slug=(/[:\\/]/.test(workspace.title)?'scratch':workspace.title).replace(/[^\p{L}\p{N}_-]/gu,'-').slice(0,48)||'scratch';
  const directory=path.join(rootDir,'cloud_compute_bundles',slug+'-'+provider);
  const paths:string[]=[];
  async function write(name:string,data:string) {
    signal?.throwIfAborted();
    paths.push((await writeFileAtomicallyWithinRealRoot({rootDir,targetPath:path.join(directory,name),data})).canonicalPath);
  }
  const auto=provider==='autodl_linux';
  const pro=provider==='colab_drive_pro';
  const root=auto?'/root/autodl-tmp':'/content';
  const disk=auto?root+'/ComfyUI-Shared':pro?'/content/drive/MyDrive/ComfyUI-Shared':'/content/drive/MyDrive/ComfyScratch-Lite';
  const models=auto?disk+'/models':pro?'/content/nvme_cache':'/content/models';
  const code=provision+gateway+`
files = ${JSON.stringify(downloads)}
nodes = ${JSON.stringify(nodes)}
comfy = Path('${root}/ComfyUI')
persistent = Path('${disk}')
models = Path('${models}')
storage = ${pro?"persistent/'models'":"models"}
output = Path('${auto?disk:root}/output')
config = Path('${root}/extra_model_paths.yaml')
`;
  if (auto) {
    await write('start_autodl_comfy_gateway.sh',`#!/usr/bin/env bash
set -euo pipefail
export HF_ENDPOINT="https://hf-mirror.com"
mkdir -p /root/autodl-tmp/ComfyUI-Shared
python3 - <<'PY'
${code}
setup()
run_gateway()
PY
`);
    await write('SSH_TUNNEL_GUIDE_CN.md',`在云主机运行 bash start_autodl_comfy_gateway.sh，复制终端本次生成的令牌。请限制公网入站端口。
在本机替换区域与端口后执行 ssh -CNg -L 18188:127.0.0.1:8188 root@<region>.autodl.com -p <port>
如只供本机使用请去掉 -g。在工坊「远程 / 云算力」填写 http://127.0.0.1:18188 和令牌，连接并探测显卡。
停机后请在平台核对计费状态。\n`);
  } else {
    const main=code+`
import os
drive_models_rw = Path('/content/drive/MyDrive/ComfyUI-Shared/models')
_extra_ro_env = os.environ.get('COMFY_EXTRA_RO_MODELS_DIR', '').strip()
extra_shared_models = Path(_extra_ro_env) if _extra_ro_env else None
AUTO_UNASSIGN = os.environ.get('COMFY_SCRATCH_AUTO_UNASSIGN', '0') == '1'  # interactive keep-alive default
from google.colab import drive, runtime
try:
    drive.mount('/content/drive')
    setup()
    run_gateway()
finally:
    if output.exists() and persistent.exists():
        shutil.copytree(output,persistent/'output',dirs_exist_ok=True)
    if AUTO_UNASSIGN:
        try:
            pass
        finally:
            runtime.unassign()
`;
    await write('ComfyScratch_Cloud_Colab_'+(pro?'DrivePro':'Free15G')+'.ipynb',JSON.stringify({
      nbformat:4,nbformat_minor:4,metadata:{accelerator:'GPU',kernelspec:{name:'python3',display_name:'Python 3'}},
      cells:[{cell_type:'markdown',metadata:{},source:[
        '请先在 Colab 选择目标 GPU 后再运行下方单元。\n',
        '持久化模型目录：主写 `/content/drive/MyDrive/ComfyUI-Shared/models/`；如需只读复用外部共享目录可设环境变量 `COMFY_EXTRA_RO_MODELS_DIR`。\n',
        '交互模式默认保活不断连（`AUTO_UNASSIGN=False`）；仅过夜无人批跑时可设环境变量 `COMFY_SCRATCH_AUTO_UNASSIGN=1` 自动释放，平时请通过工坊或 Colab 界面手动收工释放实例。\n',
        '通过自备 HTTPS 隧道转发实例的 8188 端口，在工坊输入隧道地址和终端令牌。',
      ]},
        {cell_type:'code',execution_count:null,outputs:[],metadata:{},source:main.split(/(?<=\n)/)}]
    },null,2));
  }
  if (manualModels.size) await write('MANUAL_MODELS.txt','请在云端模型目录中自行放置以下未收录的权重。请勿上传凭据。\n'+[...manualModels].join('\n'));
  return {
    provider,directory,paths,manualModels:[...manualModels],models:files.map(f=>f.subfolder+'/'+f.filename),
    ...(!auto ? { colabHints: COLAB_DUAL_MOUNT_HINTS } : {}),
    ...dependencies,
  };
}
