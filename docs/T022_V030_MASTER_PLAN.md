# `T022` Comfy Scratch Studio `v0.3.0` 总架构蓝图与八波次施工宪章（v2.0 通用旗舰扩编版）

> **状态**：v1.0（`W1`～`W4` 已全部 `PASS` 封版至 `a026a0d`）→ 经二轮 `/grill-me` 全分支拍板扩编冻结为 **v2.0 八波次通用旗舰总蓝图**（2026-12-14），作为 `T022-W5` ～ `T022-W8` 及 `R3` 终审的唯一上游架构契约。
> **当前基线**：`a026a0d`（`49/49` 测试套件 `371` 用例全绿，DSH 与 Antigravity MCP App 双宿主运行态已热同步）。
> **核心定位**：将 Comfy 积木工坊打造为**面向全体公开发行用户的「三端全栖（DSH / Antigravity & Claude·Cursor·VSCode 通用 MCP / 免宿主单机桌面窗）· 本机与云端（AutoDL / 15G 免费 Colab / 2TB Drive Pro / 局域网）双栖算力 · 可视化姿态分区导演板 · 自制组合积木宏 · 零依赖原画设定/黑白网点/零白边抠图/漫格对白与 BPM 卡点交付 · 交互式 ComfyUI 教学引擎」**的 `v0.3.0` 旗舰创作工坊。

---

## 1. `/grill-me` 已冻结十六大架构决策总表（`D1` ～ `D16`）

| 决策域 | 冻结定案 | 核心约束与不可违背边界 |
| :--- | :--- | :--- |
| **D1. 地基解耦与画廊头体分离** *(W1 已封版)* | **拆解三大超巨型单体 + 画廊 `1.09MB → ~21KB` 头体分离** | `studio-store.ts`、`host/index.ts`、`host/tools.ts` 按职责拆分为高内聚子模块，原入口导出 100% 兼容；`gallery-index.json` 升至 `schemaVersion: 2`（仅存轻量摘要，完整配方独立落盘 `gallery/recipes/<entryId>.json` 按需拉取，跨进程锁原子迁移）。 |
| **D2. 角色锁脸与多主体分区** *(W2 已封版)* | **原生免插件多区域防串色 + 双轨自适应角色特征锁** | `regional_multi_subject` 100% 编译为 ComfyUI 原生 `ConditioningSetArea / ConditioningSetMask + ConditioningCombine`；`reference_character_lock` 支持多模态原生参考条件及 SDXL 免插件潜空间引导 + 第 5 白名单扩展 `ComfyUI_IPAdapter_plus`（MIT 锁定归档 SHA-256，`0.65~0.80` 锁脸黄金区间）。 |
| **D3. 指令改图与第三架构域** *(W2 已封版)* | **内置精选主推 `Qwen-Image-Edit` + 编译器开放 `'flux'` 第三架构域** | 新增 `image_instruction_edit` 积木；内置 `Qwen-Image-Edit`（FP8 + GGUF Q4_K_M 零字节共享 `Qwen3VL 4B CLIP` 与 `Qwen VAE`）；`ModelArch` 扩为 `'krea2' \| 'illustrious' \| 'flux' \| 'universal'`，兼容存量 `Flux.1 Dev / Schnell / Kontext` 与跨架构防呆。 |
| **D4. 双档微动效与第 4 条硬件红线** *(W2 已封版)* | **0 显存 2.5D 呼吸视差 + 原生免插件 `Wan 2.1/2.2 I2V` 循环 WebP** | 新增 `video_motion_i2v` 积木（纯 Node RFC 9649 无损动画 WebP 合成 + 原生 `WanImageToVideo`）；**Redline #4** 静态锁死 `VAEDecodeTiled(512, 64, 64, 8)` 与三档 `4k+1` 帧数/画幅上限（`33f / 49f / 65f`），完赛强制 `POST /free`。 |
| **D5. PNG 无损积木往返与原生教学导出** *(W1 已封版)* | **双 `zTXt` 隐私脱敏嵌入 + 带中文 `Note` 便签的 LiteGraph 导出** | 成图 PNG 同步写入原生 `prompt` 与脱敏压缩 `comfy_scratch_ast`，拖回工坊 100% 还原积木并过红线门禁；支持一键导出带中文 `Note` 原理便签与分组框的原生 ComfyUI LiteGraph `.json`。 |
| **D6. 多画布分镜队列与资产导入导出** *(W3/W4 已封版，W5 去私有化升级)* | **多 Tab 分镜串行批跑 + 通用角色卡/项目资产目录直通** | 最多 24 Tab 分镜 `concurrency = 1` 串行批跑（严格 `review_first` 人工确认门禁）与实根安全资产导出。**W5 配合 D11 升级为通用创作者界面术语**，底层无感兼容既有生态协议。 |
| **D7. 本地资产自省与离线云炼丹包** *(W3/W4 已封版)* | **零联网 `.safetensors` 头部自省 + Colab / AutoDL 免公网 `.zip` 导出** | `readVerified` 只读 `<= 16 MiB` 头部提取 `ss_tag_frequency` Top 12 触发词与三底座防错挂；`TrainerHub` 经 `gridConfirmed` 人工筛图确认后一键生成含防漏点 `finally: runtime.unassign()` `.ipynb` 与 `run_autodl_train.sh` 的离线 PKZIP 包。 |
| **D8. 学习模式 2.0 交互式教学引擎** *(W4 已封版)* | **0-Token 三档渐进教练 + 5 关沙盒实战 + 实时电流脉冲与对症急救箱** | 三档切换（萌新口语 / 进阶双语 `NODE_XRAY` 原生节点透视 / 专业紧凑，`460px` 单行折叠）、5 关残局微闯关、Live Coach 动态把脉、WS `executingNodeId → nodeToBlockId` 电流脉冲、6 症状急救箱、6 槽填空 + 矛盾标签体检、分段显存物理账本条。 |
| **D9. 画布生产力与视觉对比增强** *(W4 已封版)* | **A/B 配方 Diff 条 + X/Y 双语海报 + 套索/羽化涂抹板 + `Ctrl+K` 键盘流** | 主舞台与 `/stage` `.webp` 循环定格 + A/B 卷帘自动配方 Diff 胶囊条；`xy-grid-compositor.ts` 中英双语表头；涂抹板自由/多边形套索、矩形、反选与 `0..48px` 线性盒式羽化（底图 RGB 100% 零损毁）；`Ctrl+K` / `Ctrl+Enter` / 空格闪看 / `Ctrl+D`；`800×800` 双栏自适应闭环。 |
| **D10. `1+12` 高内聚工具面、轻量自举单机桌面窗与 `generic_mcp` 伴随窗** *(W8 收官)* | **严守 `1+12` 工具面不膨胀 + `<8MB` 免污染便携 Node 自举单机包 + 通用 MCP 自动伴随窗** | ① **工具面铁律**：严守 `open_comfy_scratch` + 12 核心工具，新增五大能力全部作为新 `action` 内聚进既有工具；② **独立单机版 (`standalone_desktop`)**：状态隔离于 `%APPDATA%\ComfyScratchStudio` 并跨进程锁共享 `ComfyUI-Shared`；启动器优先复用系统/ComfyUI/DSH 已有 Node 20+，纯裸机缺失时一键从国内镜像拉取官方 SHA-256 校验的绿色 `runtime/node.exe`（零环境变量污染），拉起无黑框 Edge/Chrome `--app` 桌面窗；空闲关窗 15s 自动释放显存退出，若有在途生图/下载则跑完归档后再 `/free` 退出，并预留标准 Tauri Sidecar 口；③ **`generic_mcp` 可视化联动**：Antigravity 走 `ui://` 内嵌；当探测到 Claude Desktop / Cursor / VS Code 等无 `ui://` 渲染能力的通用 MCP 客户端调用 `open_comfy_scratch` 时，自动通过本机鉴权环回服务（`HttpOnly` Cookie + URL 令牌擦除）弹出 `--app` 伴随工作台窗口。 |
| **D11. 通用创作者一等公民与去私有化铁律** *(W5 落地，贯穿 W5~W8)* | **Universal-First, Ecosystem-Optional（零私有插件名暴露）** | 主界面、预设、提示与文档一律采用大众创作者通用概念（`导入角色设定卡 JSON`、`导出成图/动效到项目资产目录`、`手填 BPM 或拖入本地音频自动测节拍`），**严禁向外部普通用户暴露 `bunko-illustrator` / `flow-video-director` / `muse-wish-studio` 等私有插件名或开发者本机路径**；仅在拖入对应 JSON 或 API 收到既有枚举别名时在底层隐式无感兼容。 |
| **D12. 三模全覆盖远程与云端 ComfyUI 算力直连仓** *(W5 落地)* | **国内 AutoDL/Linux `.sh` + Colab 15GB 免费盘/Drive Pro 双档 `.ipynb` + 局域网/HTTPS 鉴权直连与动态护栏** | ① **国内云主机档（AutoDL / Featurize / Linux）**：一键导出按当前画布需求从 `hf-mirror.com` / ModelScope 拉模型并启动 256-bit 令牌门卫的 `.sh` 脚本与 SSH 端口转发指引；② **Colab 双档自适应**：**免费 15GB Drive 学生档**（大权重下至实例 80GB 临时盘 `/content/models`，Drive 仅存成图/LoRA/配方）与 **Drive Pro 全量持久化档**（`/content/drive/MyDrive/ComfyUI-Shared` + `/content/nvme_cache` 软链提速，兼容远程鉴权门卫），均配一键收工同步并销毁实例（`runtime.unassign()`）防漏点；③ **远程直连与动态护栏**：内置 Bearer/Gateway 令牌鉴权、防云元数据 SSRF 封锁、自动上传本地参考/遮罩图并回拉成图入本地画廊，按远程 `/system_stats` 真实 GPU 架构与显存动态适配护栏（远程 24GB+ CUDA 解锁高档帧数，远程 ROCm 仍严守四条 HIP 红线）；内聚入 `comfy_env_setup`。 |
| **D13. Scratch「自制组合积木（My Blocks）」与 `.csrecipe.json` 开放配方包** *(W5 落地)* | **可暴露 `1~4` 旋钮的 `macro_custom_group` + 编译前内联展开红线审计** | 新增第 23 类 `BlockKind: 'macro_custom_group'`（持久化于 `<ComfyUI-Shared>/templates/custom-macros.json` 跨进程锁保护）：支持将画布连续多块积木打包为一颗可复用积木、勾选暴露 `1~4` 个高频调参旋钮，并支持一键原地拆开还原（Unpack）；支持导入/导出隐私脱敏且附带精选模型包依赖清单与有界缩略图（`<= 64 KB`）的 `.csrecipe.json`；**编译前先无损内联展开（带递归深度/环路硬上限）再过四条硬件红线与安全权重校验**，外部导入强制 `review_first`；内聚入 `comfy_preset_manage`。 |
| **D14. 三合一「可视化构图导演板」** *(W6 落地)* | **1~3 人 COCO-18 彩骨摆姿器 + 姿态像素对齐分区画板 + 机位焦段/布光罗盘** | ① **纯前端/纯 Node 标准 COCO-18 彩骨摆姿器**：支持 `1~3` 人同框关节拖拽、缩放翻转、12 套通用姿势模板与半透明参考垫图描骨，零 `DWPose/mediapipe` Python 依赖直出 `#000000` 纯黑底标准 OpenPose RGB PNG 喂给 `controlnet_guidance`；② **可视化拖拽 `2~4` 分区框画板**：双向同步 `regional_multi_subject`，支持**一键按人偶骨骼包围盒自动对齐防串色分区**；③ **机位焦段与主辅布光罗盘**：按底座自动双模转译自然语言摄影长句或 Danbooru 镜头光影标签；内聚入 `comfy_workspace_patch`。 |
| **D15. 纯 Node 零依赖双模后处理与通用角色原画设定台** *(W7 落地)* | **引导式净底软边抠图去白边 + 45° 黑白漫画网点双模 + 带自动色卡的角色设定拼板** | ① **零白边透明立绘抠图**：引导式净底生图 + 纯 Node 边缘连通域软边 Alpha 估计与前景颜色去溢色除白边（Defringe），内置 `#0B0D12` 深暗底/棋盘格验边切换并可联动套索微调（零 `onnxruntime/rembg` 环境冲突）；② **0 显存 45° 可调网线密度（LPI）黑白漫画网点 / 全彩双模同步直出**（接入 `comfy_gallery_manage` 与 `image_output_stage`）；③ **通用角色设定板编排器**：一键创建「正背三视图 + 多表情」共享锁脸分镜组，纯 Node 拼合带自动吸管提取 `4~6` 枚主色 HEX 色卡与双语字标的《角色设定原画卡 PNG》（严守生图零汉字铁律）+ 开放 `character-card.json`（隐式兼容 `visual_dna.json`）。 |
| **D16. 分镜漫格对白拼版与三通道通用 BPM 卡点交付工坊** *(W7 落地)* | **高清 Canvas/SVG 全字库对白气泡排版 + 三通道通用音频/BPM 卡点与剪辑时间轴导出** | ① **分镜漫格排版台**：支持「竖版条漫四格 / 日漫非对称分格 / 导演分镜场记表」三版式，支持拖拽圆角/爆炸/心声气泡，浏览器端利用系统全字库高清 Canvas/SVG 渲染任意中日英台词直出 `2400px` PNG 与可打印单页 HTML/SVG（Node 工具侧同步产出内嵌图像的自包含矢量 SVG，零 16MB 字体包体积膨胀）；② **三通道通用音乐卡点**：支持「手填 BPM 与拍号 + 本地拖入 `.wav/.mp3` 纯前端/纯 Node 能量包络自动测 BPM + 隐式兼容节拍 JSON（含音愿工程）」，自动换算各分镜 `4k+1` 安全帧数并导出剪映 / Premiere / DaVinci 通用时间轴清单（`.srt` / `.csv` / `.json`）；内聚入 `comfy_storyboard_manage`。 |

---

## 2. 扩展后的积木矩阵、硬件护栏与工具面内聚映射

### 2.1 23 类 `BlockKind` 完整体系
- 既有 17 类基础积木 + `W2` 新增 5 类创作积木（`model_flux_loader`、`reference_character_lock`、`regional_multi_subject`、`image_instruction_edit`、`video_motion_i2v`）+ **`W5` 新增第 23 类组合宏积木 `macro_custom_group`（「自制组合积木 · My Block」）**。
- `image_output_stage` 增量扩展可选无损后处理开关（如同步产出 45° 黑白漫画网点衍生版、引导净底透明立绘去白边衍生版），保持既有默认行为 100% 兼容。

### 2.2 本机与远程双栖硬件防崩护栏规则
1. **本机 / 远程 AMD ROCm（含 RX 9070 XT 16G）**：100% 严格锁死全部四条硬件防死锁红线（① `VAEDecodeTiled 512/64`、② 保底/中档单遍采样、③ Krea 2 `CFG=1.0` + 25% 大遮罩锁、④ 微动效 `VAEDecodeTiled 512/64/64/8` + 档位帧数上限 + 完赛 `/free`）。
2. **远程大显存 NVIDIA CUDA 云主机（如 AutoDL 4090 24G / Colab L4 24G / A100 40G–80G，经远程 `/system_stats` 实测确认）**：
   - 保持 `VAEDecodeTiled 512/64`（及视频 `512/64/64/8`）与完赛 `/free` 防爆显存底线不变；
   - 根据远程真实 `vram_total` 自动更新显存物理账本条容量与推荐档位（例如 `>= 22 GB` CUDA 远端自动消除 8GB 轻薄本本地显存紧缺告警，顺畅开放 `high_1080p` `65 帧` `Wan I2V` 与 `Flux.1 Dev` FP8/FP16）。

### 2.3 严守 `1 + 12` 高内聚 AI 工具面映射表
| 新增通用能力域 | 归属既有核心工具 | 新增 / 扩展 `action` |
| :--- | :--- | :--- |
| 三模远程/云端 ComfyUI 算力直连仓 | `comfy_env_setup` | `export_cloud_comfy_bundle` / `connect_remote_comfy` / `teardown_remote_comfy` |
| 自制组合积木 (`macro_custom_group`) 与 `.csrecipe.json` | `comfy_preset_manage` | `list_macros` / `save_macro` / `unpack_macro` / `delete_macro` / `export_csrecipe` / `import_csrecipe` |
| 三合一构图导演板（1~3 人 COCO-18 彩骨 / 分区对齐 / 机位布光） | `comfy_workspace_patch` | `compose_openpose_skeleton` / `align_regions_from_pose` / `apply_camera_lighting` |
| 零白边透明立绘抠图 & 45° 黑白漫画网点衍生 | `comfy_gallery_manage` | `extract_clean_cutout` / `render_manga_screentone` |
| 通用角色设定板拼版、漫格对白页 SVG 与通用 BPM 卡点时间轴 | `comfy_storyboard_manage` | `create_character_sheet_tabs` / `compose_character_sheet` / `export_comic_layout` / `align_bpm_timeline` |

---

## 3. 八波次递进施工路线图（`T022-W1` → `T022-W8` + `R3`）

> **铁律**：每一波完工后必须独立跑绿冷态 `npm run check`（删除 `dist/` 起步），涉及 UI 的波次必须加跑内置浏览器多画幅双轨视觉验收，通过后更新 `PROGRESS.md`（`<= 40` 行）、原子 `git commit` + 归档 `_handoff/dsh-plugin-comfy-scratch/archive/` 再进入下一波。

### 已封版波次（`W1` ～ `W4`）
- **[x] Wave 1：`T022-W1`（`43de9e6`）**｜三大巨石单体无损解耦、画廊 `v2` 30x 头体分离、PNG `comfy_scratch_ast` 无损往返、带中文 `Note` 便签原生 LiteGraph 导出与双语 X/Y 海报（45 套件 325 测试 PASS）
- **[x] Wave 2：`T022-W2`（`ae06dcb`）**｜5 类新创作积木、第三架构域 `'flux'`、纯 Node 无损循环 `.webp`（0 显存 2.5D 视差 & `Wan I2V`）与第 4 条硬件红线（47 套件 343 测试 PASS）
- **[x] Wave 3：`T022-W3`（`5fd73eb`）**｜本地 `.safetensors` 有界二进制头零联网自省、Colab/AutoDL 离线云炼丹 PKZIP 包、多 Tab `StoryboardManager` 串行批跑、生态实根桥与第 12 工具 `comfy_storyboard_manage`（48 套件 346 测试 PASS）
- **[x] Wave 4：`T022-W4`（`a026a0d`）**｜学习模式 2.0 七大 0-Token 交互教学引擎、多 Tab 分镜顶栏、5 类新积木专属卡片、`.webp` 定格 + A/B 自动配方 Diff 条、套索/矩形/反选/`48px` 羽化涂抹板、`Ctrl+K` 键盘流与 `800×800` 双栏自适应闭环（49 套件 371 测试 + 浏览器五视图 0 报错 PASS）

---

### 待推进扩编与收官波次（`W5` ～ `W8` + `R3`）

#### Wave 5：`T022-W5`｜去私有化通用接口升级、三模远程/云端 ComfyUI 算力直连仓与 Scratch「自制组合积木 (`macro_custom_group`)」
- **推荐路由**：Codex `GPT-6.2 Astra + 高` → Antigravity `Carbon High` + 内置浏览器双轨盲审
- **交付范围**：
  1. **去私有化通用创作者界面与协议无感兼容（D11）**：全面清洗分镜栏与桥接接口的面向用户文案（升级为 `导入角色设定卡 JSON`、`导出成图/动效到项目目录` 及通用目录预设，零私有插件名暴露；底层自动识别通用 `character-card.json` 与 `visual_dna.json`，并保留既有 API 枚举别名 100% 向后兼容）；
  2. **三模全覆盖远程/云端 ComfyUI 算力直连仓（D12）**：
     - 国内 AutoDL / Linux 云主机一键启动与 256-bit 令牌门卫 `.sh` + SSH 隧道指引生成器（自动按当前画布与国内镜像 `hf-mirror.com` / ModelScope 生成权重拉取脚本）；
     - Colab 双档自适应 Notebook（`免费 15GB Drive 临时盘学生档` vs `Drive Pro 全量持久化 + NVMe 软链档`）导出器与一键远程收工销毁（`runtime.unassign()`）按钮；
     - 远程 HTTP/WS Bearer 令牌鉴权连接器（严封云元数据/非法内网 SSRF，自动上传本地输入/遮罩图并回拉远程成图落入本地持久化画廊，按远程 `/system_stats` 真实显卡动态适配显存账本与档位护栏）+ `EnvironmentSetupDrawer`「远程 / 云算力」专属面板 + `comfy_env_setup` 新 `action` + 12 工具 `Ajv` 三方等价校验；
  3. **Scratch「自制组合积木 (`macro_custom_group`)」与可分享 `.csrecipe.json`（D13）**：
     - 新增第 23 类 `BlockKind: 'macro_custom_group'`（跨进程锁持久化 `<ComfyUI-Shared>/templates/custom-macros.json`），支持在画布选择连续积木一键打包、勾选暴露 `1~4` 个调参旋钮、一键原地拆开还原（Unpack）；
     - 编译前无损内联展开器（含递归深度/环路硬拦截，100% 穿透四条硬件防死锁红线与 `.ckpt/.pt` 安全校验）+ 隐私脱敏带模型包依赖清单的 `.csrecipe.json` 导入/导出（强制 `review_first`）+ `comfy_preset_manage` 扩展。

#### Wave 6：`T022-W6`｜三合一「可视化构图导演板」（1~3 人 COCO-18 彩骨摆姿器 + 姿态像素对齐分区画板 + 机位焦段/主辅光位罗盘）
- **推荐路由**：Codex `GPT-6.2 Astra + 高` → Antigravity `Carbon High` + 内置浏览器双轨盲审
- **交付范围**：
  1. **纯前端 Canvas/SVG + 纯 Node 标准 COCO-18 彩骨摆姿器（D14-①）**：支持 `1~3` 人同框 18 关节拖拽、整体移动/缩放/镜像翻转、12 套通用姿势模板与半透明本地垫图描骨；纯 Node 光栅合成 `#000000` 纯黑底标准 OpenPose RGB 骨骼 PNG 自动冻结挂载至 `controlnet_guidance`（零 Python 预处理节点依赖，沙盒与真机 100% 即刻可用）；
  2. **多主体分区框拖拽画板与姿态一键对齐（D14-②）**：可视化拖拽/缩放 `2~4` 个彩色角色分区框并编辑各区独立描述词，实时回写 `regional_multi_subject`（含 `custom_boxes` 归一化坐标），支持**一键按第 1~3 个人偶骨骼包围盒自动生成防串色分区框**；
  3. **可视化机位焦段与主辅布光罗盘（D14-③）**：交互式俯仰角/方位角/景别焦段与主光/轮廓逆光罗盘，双模精准转译 `Krea 2 / Flux` 电影摄影语句或 `Illustrious` Danbooru 镜头光影标签，并内聚扩展至 `comfy_workspace_patch`。

#### Wave 7：`T022-W7`｜零依赖双模后处理与角色原画设定台（零白边透明抠图 + 45° 黑白漫画网点 + 角色设定拼板）& 漫格对白/通用 BPM 卡点交付工坊
- **推荐路由**：Codex `GPT-6.2 Astra + 高` → Antigravity `Carbon High` + 内置浏览器双轨盲审
- **交付范围**：
  1. **纯 Node 引导式净底软边透明抠图 + 除白边 & 45° 黑白漫画网点双模（D15-①②）**：
     - 引导式净底提示增强 + 纯 Node 边缘连通域洪泛软边 Alpha 抠图与前景去溢色除白边（Defringe），配 `#0B0D12` 深暗底/棋盘格一键验白边视图与套索补修闭环；
     - 纯 Node 0 显存 45° 可调网线密度（LPI）高反差纸白净化黑白漫画网点渲染器（支持画廊一键衍生与 `image_output_stage` 双模同步直出，接入 `comfy_gallery_manage`）；
  2. **通用角色原画设定板编排与拼版合成器（D15-③）**：一键创建「正背三视图 + 多表情特写」共享锁脸分镜组，纯 Node 合成带自动吸管提取 `4~6` 枚主色 HEX 色卡与双语字标的《角色设定原画卡 PNG》及开放 `character-card.json`（隐式双向兼容 `visual_dna.json`）；
  3. **分镜漫格对白拼版与三通道通用音乐 BPM 卡点工坊（D16）**：
     - 「竖版条漫四格 / 日漫非对称分格 / 导演分镜场记表」三版式交互排版台，支持圆角/爆炸/心声气泡拖拽与浏览器系统全字库高清 `2400px` PNG / 可打印 HTML/SVG 导出（Node 工具侧同步产出内嵌图像的自包含矢量 SVG）；
     - 「手填 BPM + 本地拖入 `.wav/.mp3` 自动能量包络测 BPM + 隐式兼容节拍 JSON」三通道卡点器，自动对齐各镜 `4k+1` 安全帧数并导出剪映 / Premiere / DaVinci 通用时间轴清单（`.srt` / `.csv` / `.json`），内聚扩展至 `comfy_storyboard_manage`。

#### Wave 8：`T022-W8` + `R3`｜免宿主轻量自举单机桌面版、`generic_mcp` 自动伴随窗、三端 `v0.3.0` 发行打包与 `R3` 全仓红队终审封版
- **推荐路由**：Codex `GPT-6.2 Sol + 高` 施工 → Codex `GPT-6.2 Astra + 高` `R3` 只读红队盲审 → Antigravity `Carbon High` 三端终验、打 `v0.3.0` Tag 与双宿主热同步
- **交付范围**：
  1. **`src/adapters/standalone/` 轻量自举独立桌面版（D10-②）**：`%APPDATA%\ComfyScratchStudio` 状态隔离 + 共享 `ComfyUI-Shared` 跨进程锁、优先复用本机已有 Node 20+ 且裸机缺失时一键从国内镜像拉取官方 SHA-256 校验绿色 `runtime/node.exe`（零环境变量污染，发行包 `< 8 MB`）、无黑框拉起 Edge/Chrome `--app` 原生独立桌面窗、空闲关窗 15s 自动释放显存退出 & 在途队列跑完归档后再 `/free` 退出，以及标准 Tauri Sidecar 协议口预留；
  2. **`src/adapters/agy/` `generic_mcp` 自动伴随工作台（D10-③）**：智能探测客户端能力——Antigravity 原生走 `ui://` 内嵌，Claude Desktop / Cursor / VS Code 等无 `ui://` 宿主调用 `open_comfy_scratch` 时自动通过本机鉴权环回服务（`HttpOnly` Cookie + URL 令牌擦除）弹出 `--app` 伴随工作台窗口；
  3. **全链路升版 `0.3.0` 与三端一次打包**：升级 `package.json`、`PLUGIN_VERSION`、`scripts/build-release-bundle.mjs` 与 `.github/workflows/release.yml`，一次产出 **DSH 四件套 + `comfy-scratch-v0.3.0-agy-plugin.zip` + `ComfyScratchStudio-v0.3.0-standalone-win.zip` + `SHA256SUMS.txt`**，并面向全体外部用户全面重写三端开箱 `README.md`；
  4. **`R3` 全仓异构只读红队终审与封版**：对 `W1`～`W8` 全量代码执行安全/并发/跨宿主锁/SSRF/红线穿透/Bundle 纯度红队盲审，清零 P0/P1，实机核验 DSH + Antigravity + Generic MCP + Standalone，正式打 `git tag v0.3.0` 并执行最终宿主同步。
