# dsh-plugin-comfy-scratch

面向 **DeepSeek Harness (`dsh` / `DSH NEXT`)** 的类 Scratch 模块化 ComfyUI 出图与炼丹工作台，深度适配 **NVIDIA CUDA（含 RTX 50 系 Blackwell NVFP4）** 与 **AMD Radeon RX 9070 XT（16G ROCm / Navi 48）**，双主力支持 **Krea 2 Turbo / Qwen-Image**（自然语言流）与 **Illustrious / SDXL**（Danbooru 标签流），并内置**可扩展多显卡「零显存体验沙盒」**，无本地 ComfyUI 环境亦可 100% 开箱运行。

---

## 一、核心能力一览

1. **七色类 Scratch 积木画布 + 双架构防呆磁吸**
   - 统一七类模块配色与翡翠绿统一 VAE 槽口；Krea 2 Turbo 与 Illustrious 跨架构错接时自动拒绝吸附并高亮提示。
   - 内置「打破次元壁·电影实拍光影（Krea 2）」与「细腻笔触·二次元壁纸（Illustrious）」双官方预设，并支持将任意底座 + 提示词 + 多 LoRA 组合一键存为持久化自定义模板卡片（落盘 `<ComfyUI-Shared>/templates/custom-presets.json`，升级插件不丢失），支持撤销/重做与「自动直出 ↔ 先审积木再跑」顶栏门禁切换。
2. **RX 9070 XT 16G 三条实测崩溃红线静态拦截 + 三档安全预设**
   - 编译器前置 AST + 后置 `ComfyPromptGraph` 双重静态锁死：
     - `VAEDecodeTiled` 强制锁定 `tile_size = 512, overlap = 64`（阻断 `256/48` 引发的 HIP 静默死锁）；
     - 保底档（`1280×720`）与中档（`1536×864`，默认）强制单遍 KSampler + 纯像素放大；高档（`1920×1080`）或双 KSampler 显式标黄预警；
     - Krea 2 Turbo 默认锁定 `cfg = 1.0`，阻断 `cfg > 1` 叠加高占比遮罩重绘导致的显存换出雪崩。
3. **电脑解放套件：按需冷启 + 10 分钟静默死锁 8 秒硬重启 + Auto-Purge + 闲时队列**
   - **0 驻留冷启**：拼积木、搜 LoRA、聊天期间不启动后端 Python 进程（0 显存/内存占用）。
   - **严格串行队列（`concurrency = 1`）** + **静默死锁 Watchdog**：步进与日志心跳静默超阈值自动强杀进程树并以已验证 ROCm 参数（`--disable-dynamic-vram --disable-smart-memory`）重启；**严禁自动重排相同 Seed**，仅提供「换新 Seed 降档重试」确认条。
   - **Auto-Purge & 低优先级闲时队列**：出图空闲自动调用 `POST /free` 释放缓存，后台自动降为 `BelowNormal` 进程优先级，支持「离开电脑 · 闲时队列」错峰跑高档大图。
4. **双入口工作台 + 方案 B 零额外端口独立预览舞台**
   - 同时挂载**右侧会话伴随栏**（边聊边盯实时去噪进度）与**左侧宽屏工作台**（软兼容 `dsh-better-sidebar`）。
   - 预览舞台优先复用 `dsh` 原生自由悬浮窗/画中画与全屏切换；开启宿主官方「浏览器访问」或处于 `dsh web` 模式时，自动复用 `BrowserAuth` 打开 `/comfy-scratch/stage` 独立窗口，零私开旁路端口。
5. **多源搜 LoRA 与云端 `ai-toolkit` 优先炼丹闭环（强制人工审批）**
   - **多源搜 LoRA**：访问 Civitai / HuggingFace 前执行 1.5s 代理前置连通性探测提醒，支持一键切「仅搜国内源（ModelScope / LiblibAI）」；必须展示封面、底座、触发词与大小并经人工确认票据后才下载，严格限制 `.safetensors` 二进制头部与张量区间校验，原子落盘并自动回挂画布。
   - **云端 `ai-toolkit` 炼丹台**：支持本地拖入、目录导入与多角度参考图采集，经网格筛选与打标核验后生成含底座、耗时、云端费用明细及本机 RX 9070 XT 15.92GB 显存 / 8.7GB 页文件风险预检的加密审批单（不受 `auto_run` 豁免），训练完成后校验落盘并一键生成触发词验收画布。
6. **黄金混合精准控图、安全修脸与受控社区扩展管家（`T012`）**
   - **免扩展原生开箱控图与修脸**：内置「图生图参考底图（Img2Img）」、「ControlNet 精准控图（内置免插件官方 `Canny` 线稿提取 + Union 一合一权重商店）」与「面部与焦点安全精修（保底/中档默认零额外采样 4x 超分羽化融合，0 死锁；高档可选原生 512 裁剪重绘 + `VAEDecodeTiled 512/64`）」，所有参考图强制经位图魔数校验与 `frozen_inputs` 只读快照固化。
   - **防炸环境社区扩展管家**：提供 `controlnet_aux`、`ComfyUI-GGUF`、`KJNodes`、`Impact-Pack` 四大锁定稳定 Release 版本的免 Git 安装与 `.disabled` 秒级隔离切换；安装依赖时**自动锁定当前 GPU 版 PyTorch 版本并剥离裸 `torch` 项**，100% 杜绝把 CUDA/ROCm 环境覆盖为 CPU 版。
   - **可扩展零显存体验沙盒**：默认镜像本机显卡型号，内置 5 套代表性显卡测试画像（含 RTX 5070 Blackwell、RX 9070 XT ROCm、RTX 4060 8G、核显轻薄本），并支持在面板随时新增/保存任意自定义仿真显卡。
7. **GGUF 二进制魔数校验量化推理 + 外部野生 `.png`/`.json` 工作流体检与红线清洗（`T013`）**
   - **`.gguf` 安全白名单与低显存多模态加载**：内置 GGUF v2/v3 二进制魔数（`0x47475546`）、KV 元数据头与张量边界校验器，严密阻断伪装为 `.gguf` 的 `.pt`/`.ckpt`/Pickle/HTML 文件；支持 6G/8G 全显卡通过 `UnetLoaderGGUF` / `CLIPLoaderGGUF` 流畅运行 `Krea 2 Turbo (GGUF Q4_K_M)`。
   - **野生工作流 X 光体检与自动清洗**：支持拖入社区 `.png` 原图（解析 `tEXt`/`zTXt`/`iTXt` 内嵌元数据）或 `.json` 节点图（兼容 API 图与 UI LiteGraph），自动拦截裸 `VAEDecode` / `256` 分块、潜空间二遍 Hires.fix、Krea 2 `CFG > 1.0` 及高危 `.ckpt/.pt` 权重，一键重构为可撤销的安全单遍 Scratch 积木流（含第 9 个官方工具 `comfy_workflow_import`）。

---

## 二、一键挂载至本机 DSH NEXT（带自动快照备份与无损回滚）

> **重要前置提醒**：对 `desktop` Profile 执行挂载或卸载前，请先**完全退出 DSH NEXT 桌面端**（包含右下角系统托盘图标），脚本会自动检测运行态进程并在写入前创建带 SHA-256 校验的快照备份。

在项目目录 `d:\ai\gemini\Software Engineering\projects\dsh-plugin-comfy-scratch` 下打开终端：

### 1. 只读检查本机环境与挂载状态（随时可跑，零文件改动）
```powershell
npm run dsh:status
```

### 2. 一键备份并挂载至 DSH NEXT
- **默认自适应模式**（本机未安装 `E:\Comfy-Desktop` 时自动启用内置 **RX 9070 XT 高保真仿真器**，并将共享资产目录初始化至 `C:\Users\<用户>\.dsh\storages\comfy-scratch-shared`；若已存在 `E:\Comfy-Desktop\ComfyUI-Shared` 则自动接入真实后端）：
  ```powershell
  npm run dsh:mount
  ```
- **强制指定内置仿真器模式**（推荐首次实聊验收使用）：
  ```powershell
  npm run dsh:mount -- --mode twin
  ```
- **切换接入已有秋叶绘世整合包 / 便携版 / 黑鹤包 / 机制罗 A卡包（原位互通，零搬家）**：
  ```powershell
  npm run dsh:mount -- --distro-dir "D:\ComfyUI-aki-v3"
  ```
  *(装完插件进入工作台后，也可直接点击顶栏 **「🩺 环境/底座」** 一键扫描本机整合包、和平附着已运行的绘世启动器 `:8188`，或在零 Python/Git 裸机上一键自动部署本地 CUDA/ROCm 环境并勾选下载五大分类 10+ 款精选 `.safetensors` 底座模型。)*
- **切换接入真实 ComfyUI（台式机 AMD RX 9070 XT ROCm 后端）**：
  ```powershell
  npm run dsh:mount -- --mode real --gpu rocm --shared-dir "E:\Comfy-Desktop\ComfyUI-Shared" --install-dir "E:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI"
  ```
- **切换接入真实 ComfyUI（笔记本 NVIDIA RTX 5070 8G CUDA / Blackwell NVFP4 后端）**：
  ```powershell
  npm run dsh:mount -- --mode real --gpu cuda --shared-dir "D:\ai\DSH\comfyUI\ComfyUI-Shared" --install-dir "D:\ai\DSH\comfyUI\ComfyUI" --python-exec "C:\Users\lenovo\.dsh\comfy-cuda-venv\Scripts\python.exe"
  ```
  *(挂载后也可直接在工作台「🩺 环境/底座」抽屉或 DSH NEXT「设置 → 插件 → dsh-plugin-comfy-scratch」中免重启热切换。)*

### 3. 一键无损卸载 / 逐字节回滚基线
- **常规干净卸载**（移除插件依赖、清理 `dsh.profile.bundles` 与 `cordis.patch.yml` 受管段，默认保留已下载的 LoRA 与出图资产）：
  ```powershell
  npm run dsh:unmount
  ```
- **按首次挂载前 SHA-256 基线快照逐字节回滚**：
  ```powershell
  npm run dsh:unmount -- --restore-backup
  ```

---

## 三、DeepSeek 本体 7 个 Agent Tools 实聊验收清单

启动 **DSH NEXT** 后，可在右侧栏或左侧导航打开 **Comfy Scratch 工作台**，并在任意聊天会话中用自然语言驱动以下 7 个工具验收：

| 工具名 | 实聊验收示例话术 | 预期行为 |
| :--- | :--- | :--- |
| `comfy_workspace_get` | 「查看我当前的 Comfy Scratch 积木画布配置和档位」 | 返回当前架构、档位预设、积木节点与连线摘要卡片 |
| `comfy_workspace_patch` | 「帮我切到 Illustrious 二次元壁纸模板，挂上草图走 Canny 线稿控图并开启零采样面部安全精修」 | 画布实时刷新积木（含图生图、ControlNet 与修脸块），跨架构或触碰三条红线时静态拦截或一键修复 |
| `comfy_preset_manage` | 「把当前这套底座和 LoRA 组合存成自定义模板，名字叫『雨夜电影光』」 | 原子写入 `ComfyUI-Shared/templates/custom-presets.json`，工作台顶部预设栏实时新增自定义卡片（内置预设受保护不可误删，且绝不静默出图） |
| `comfy_generate_submit` | 「按当前画布提交生成一张图」 | `review_first` 模式下生成待人工确认卡片；点击确认（或切 `auto_run`）后右侧舞台实时展示去噪帧与最终成图 |
| `comfy_queue_control` | 「查看当前出图队列和显存回收状态 / 开启离开电脑闲时队列」 | 查询/取消排队作业、手动触发 `POST /free` 显存释放或切换闲时队列策略 |
| `comfy_lora_search` | 「帮我在国内源搜索适配 Krea 2 的电影感胶片光影 LoRA」 | 返回候选卡片（封面+底座+触发词+体积），**绝不静默下载**，需在抽屉人工点击确认后校验 `.safetensors` 落盘并挂入画布 |
| `comfy_train_prepare` | 「准备一个触发词为 `neo_cyber_cat` 的 Krea 2 云端 LoRA 炼丹草稿，步数 1200」 | 创建草稿会话并展示云端 `ai-toolkit` 预估费用与本机 8.7GB 页文件风险预检，必须经网格筛选与人工点击审批后才可启动 |
| `comfy_preset_manage` | 「把当前画布保存为我的胶片雨夜模板」 | 持久化保存、列表查询、加载或删除用户自定义积木模板 |
| `comfy_env_setup` | 「帮我体检本机显卡和整合包，并生成 controlnet_aux 扩展节点安装确认单」 | 全景诊断硬件/盘符/扩展节点状态，生成底座或扩展节点确认单推送至抽屉（剥离确认票据，严禁静默安装） |

---

## 四、开发与单一硬门禁

```powershell
npm run check
```

串联执行：`tsc --noEmit` 类型检查 → 预构建全套单测与安全/并发对抗回归 → Host/Client 双面构建 → `verify:bundle`（懒加载 CJS 沙箱、`apply/dispose` 卸载零泄漏、零 `node:*` 泄漏、零固定端口扫描）→ 后构建产物回归测试。
