import { crc32, deflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { writeFileAtomicallyWithinRealRoot } from './network-security.js';
import type { ColabBundle } from '../shared/types.js';

function zip(entries: Map<string, Buffer | string>) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of entries) {
    const filename = Buffer.from(name);
    const raw = Buffer.from(value), text = typeof value === 'string';
    const compressed = text ? deflateRawSync(raw) : raw;
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50);
    h.writeUInt16LE(20, 4);
    h.writeUInt16LE(0x800, 6);
    h.writeUInt16LE(text ? 8 : 0, 8);
    h.writeUInt16LE(33, 12);
    h.writeUInt32LE(crc32(raw), 14);
    h.writeUInt32LE(compressed.length, 18);
    h.writeUInt32LE(raw.length, 22);
    h.writeUInt16LE(filename.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50);
    c.writeUInt16LE(0x314, 4);
    h.copy(c, 6, 4);
    c.writeUInt32LE((name.endsWith('.sh') ? 0o100755 : 0o100644) * 65536, 38);
    c.writeUInt32LE(offset, 42);
    central.push(c, filename);
    local.push(h, filename, compressed);
    offset += h.length + filename.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.size, 8);
  end.writeUInt16LE(entries.size, 10);
  end.writeUInt32LE(central.reduce((n, b) => n + b.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const script = `#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
nvidia-smi --query-gpu=name,memory.free --format=csv
if [ ! -f ai-toolkit/run.py ]; then
  git clone --recursive https://github.com/ostris/ai-toolkit.git
fi
(cd ai-toolkit && python -m pip install -r requirements.txt)
python ai-toolkit/run.py config/train_lora_aitoolkit.yaml
python - <<'PY'
from pathlib import Path
import json
f = max(Path("output").rglob("*.safetensors"), key=lambda p:p.stat().st_mtime)
with f.open("rb") as fp:
    n = int.from_bytes(fp.read(8), "little")
    if not 0 < n <= min(16777216, f.stat().st_size - 8):
        raise ValueError("Invalid header")
    if not isinstance(json.loads(fp.read(n)), dict):
        raise ValueError("Invalid metadata")
print(f)
PY
`;
const notebook = JSON.stringify({
  nbformat: 4, nbformat_minor: 4, metadata: { accelerator: 'GPU' },
  cells: [{
    cell_type: 'code', execution_count: null, metadata: {}, outputs: [], source: `import os
from google.colab import runtime
import subprocess
DRIVE_MODELS_RW = "/content/drive/MyDrive/ComfyUI-Shared/models/"
DRIVE_MODELS_RO = os.environ.get("COMFY_EXTRA_RO_MODELS_DIR", "")
AUTO_UNASSIGN = os.environ.get("COMFY_SCRATCH_AUTO_UNASSIGN", "0") == "1"  # interactive keep-alive default
try:
    subprocess.run(["bash","scripts/run_autodl_train.sh"], check=True)
finally:
    if AUTO_UNASSIGN:
        runtime.unassign()
`}]
});

export async function exportBundle(rootDir: string, name: string, entries: Map<string, Buffer | string>, aiToolkitYaml: string): Promise<ColabBundle> {
  entries.set('config/train_lora_aitoolkit.yaml', aiToolkitYaml);
  entries.set('notebooks/ComfyScratch_LoRA_Train_Colab.ipynb', notebook);
  entries.set('scripts/run_autodl_train.sh', script.replaceAll('\r', ''));
  entries.set('README_CN.md', '解压到持久存储，按 YAML name_or_path 备好底模（Colab 推荐持久化模型目录：主写 /content/drive/MyDrive/ComfyUI-Shared/models/，可选通过 COMFY_EXTRA_RO_MODELS_DIR 挂载只读复用目录）。使用带 CUDA PyTorch 的环境，在包根目录执行 bash scripts/run_autodl_train.sh。首次安装工具和依赖需要网络。Colab 请先选择 GPU 并挂载云盘切换到包根目录；交互模式默认保活不断连（AUTO_UNASSIGN=False），仅过夜无人批跑时可设 COMFY_SCRATCH_AUTO_UNASSIGN=1 自动释放实例。将 output 下的 .safetensors 放回 <ComfyUI-Shared>/models/loras/ 后在工坊本地自省并出验收图。');
  const data = zip(entries);
  const { canonicalPath } = await writeFileAtomicallyWithinRealRoot({ rootDir, targetPath: path.join(rootDir, 'training_bundles', name + '-colab-autodl.zip'), data });
  return { localPath: canonicalPath, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), files: [...entries.keys()], aiToolkitYaml };
}
