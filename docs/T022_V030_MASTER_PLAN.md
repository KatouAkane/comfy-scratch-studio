# `T022` Comfy Scratch Studio `v0.3.0` 总架构蓝图与五波次施工宪章

> **状态**：已通过 `/grill-me` 11 轮全分支拍板冻结（2026-12-13），作为 `T022-W1` ～ `T022-W5` 及 `R3` 终审的唯一上游架构契约。  
> **基线**：`v0.2.3` + `T021-A..D`（`2f91fd3`，43 套件 315 测试全绿，DSH 与 Antigravity MCP App 双宿主运行态与跨进程资产锁已上线）。  
> **核心定位**：将 Comfy 积木工坊从「双宿主静态生图防崩插件」跨越升级为 **「三端全栖（DSH / Antigravity & 通用 MCP / 免宿主单机桌面窗）· 角色连续分镜与指令级精修 · 零重依赖微动效 · 交互式 ComfyUI 教学引擎」** 的 `v0.3.0` 旗舰创作工坊。

---

## 1. `/grill-me` 已冻结十大架构决策总表

| 决策域 | 冻结定案 | 核心约束与不可违背边界 |
| :--- | :--- | :--- |
| **D1. 地基解耦与画廊头体分离** | **拆解三大超巨型单体 + 画廊 `1.09MB → ~35KB` 头体分离** | `studio-store.ts`（9006 行）、`host/index.ts`（6102 行）、`host/tools.ts`（4833 行）按职责拆分为高内聚子模块，保持原入口导出 100% 兼容；`gallery-index.json` 升至 `schemaVersion: 2`（仅存轻量元数据摘要，积木 AST 独立落盘 `gallery/recipes/<entryId>.json` 按需加载，自动兼容迁移 v1 并保持 `withCrossProcessFileLock` 原子性）。 |
| **D2. 角色锁脸与多主体分区** | **原生免插件多区域防串色 + 双轨自适应角色特征锁** | `regional_multi_subject` 100% 编译为 ComfyUI 原生 `ConditioningSetArea / ConditioningSetMask + ConditioningCombine`（零插件、零额外显存）；`reference_character_lock` 在多模态下走原生参考图条件，在 Illustrious/SDXL 下支持「免插件潜空间参考引导 + 第 5 白名单扩展 `ComfyUI_IPAdapter_plus`（MIT 协议、锁定 commit 与归档 SHA-256、零 C++ 编译依赖，对齐 `bunko-illustrator` `0.65~0.80` 锁脸权重）」。 |
| **D3. 指令改图与第三架构域** | **内置精选主推 `Qwen-Image-Edit` + 编译器开放 `'flux'` 第三架构域** | 新增 `image_instruction_edit` 积木；精选下载目录内置 `Qwen-Image-Edit`（FP8 + 6G/8G GGUF Q4_K_M，**100% 零字节共享现有 `Qwen3VL 4B CLIP` 与 `Qwen VAE`**）；核验替换停用的多模态控图包；`ModelArch` 扩为 `'krea2' \| 'illustrious' \| 'flux' \| 'universal'`，原生兼容用户硬盘存量 `Flux.1 Dev / Schnell / Kontext`（`.safetensors` & `.gguf`）与跨架构 LoRA 防呆。 |
| **D4. 双档微动效与第 4 条硬件红线** | **0 显存 2.5D 呼吸视差 + 原生免插件 `Wan 2.1/2.2 I2V GGUF` 循环 WebP** | 新增 `video_motion_i2v` 积木（不引入 `VideoHelperSuite` / `opencv-python` 重依赖，直出原生循环 `.webp`）：① 零显存秒出 2.5D 景深/呼吸运镜档（沙盒与轻薄本即刻可用）；② 原生 `WanImageToVideo` AI 微动效档（3~5s）。**新增第 4 条硬件防死锁红线**：静态锁死 `VAEDecodeTiled(tile=512, overlap=64, temporal_size=64, temporal_overlap=8)`，按显存档位硬限帧数/画幅（8G `<= 33 帧 / 480p`，16G `<= 65 帧 / 540p~720p`，严禁裸解码爆 8.7G 页文件），完赛强制 `POST /free` 回收显存。 |
| **D5. PNG 无损积木往返与原生教学导出** | **双 `zTXt` 隐私脱敏嵌入 + 带中文 `Note` 便签的 LiteGraph 导出** | 成图 PNG 同步写入原生 `prompt` 与隐私脱敏压缩 `comfy_scratch_ast`（剥离本机绝对路径，仅保留相对资产名与积木拓扑），拖回工坊 100% 还原积木；支持一键导出带中文 `Note` 原理说明便签与分组框的原生 ComfyUI LiteGraph `.json`。 |
| **D6. 多画布分镜队列与跨插件直通车** | **多 Tab 分镜串行批跑 + `visual_dna.json` / `flow-video-director` 直通** | 支持多 Tab 画布与整章多镜头不同配方 `concurrency = 1` 串行批跑（支持闲时队列）；支持直接读取 `bunko-illustrator` 的 `visual_dna.json` 生成角色锁定卡与分镜草稿，成图/微动效一键归档导出至 `bunko-illustrator` 或 `flow-video-director` 工程目录。 |
| **D7. 本地资产自省与离线云炼丹包** | **零联网 `.safetensors` 头部自省 + Colab / AutoDL 免公网 `.zip` 导出** | 本地 `models/loras/*.safetensors` 解析二进制 JSON 头部（提取 `ss_tag_frequency` 高频触发词、识别 SDXL/Illustrious/Flux/Krea2 底座防错挂、关联同目录预览图）；`TrainerHub` 新增一键打包离线炼丹 `.zip`（筛好图集 + `.txt` 标词 + `ai-toolkit` YAML + 免配置 `.ipynb` & `run.sh`）。 |
| **D8. 学习模式 2.0 交互式教学引擎** | **0-Token 三档渐进教练 + 5 关沙盒实战 + 实时电流脉冲与对症急救箱** | ① 三档渐进（萌新口语 → 进阶双语节点透视镜 → 专业紧凑，`460px` 侧栏默认单行胶囊折叠）；② 零显存沙盒 **5 关交互式微闯关**；③ **动态调参把脉 Live Coach**（越界参数人话提醒+一键调回）；④ **出图电流脉冲与同步人话字幕**（跟随 WS `executing node` 高亮对应积木）；⑤ **「我的图怎么崩了？」对症急救箱**；⑥ **6 槽填空 + 矛盾标签体检**；⑦ **可视化显存物理账本条**。 |
| **D9. 画布生产力与视觉对比增强** | **A/B 配方 Diff 条 + X/Y 双语海报 + 套索/羽化涂抹板 + `Ctrl+K` 键盘流** | 舞台 A/B 卷帘底部自动展示两图 **配方参数 Diff 胶囊条**；`xy-grid-compositor.ts` 支持中英双语表头渲染（告别中文洗空）；涂抹板新增自由/多边形套索、矩形、反选与羽化过渡预览；全局支持 `Ctrl+K` 秒插积木、`Ctrl+Enter` 生成、长按空格闪看原图、`Ctrl+D` 复制积木；清零数据层残留系统 emoji。 |
| **D10. AI 工具面、`standalone_desktop` 与 `generic_mcp`** | **克制高内聚 `1+12` 工具面 + `--app` 零重型依赖单机窗（预留 Tauri Sidecar 口）** | 仅新增第 12 核心工具 `comfy_storyboard_manage`，其余能力内聚扩展至现有 11 工具；落地 `src/adapters/standalone/`（`%APPDATA%\ComfyScratchStudio` 状态隔离 + 共享 `ComfyUI-Shared` 跨进程锁 + 自动拉起系统 Edge/Chrome `--app` 无地址栏独立桌面窗 + 心跳退后台 + 预留标准 Tauri Sidecar 协议口）；MCP Server 自适应兼容 `generic_mcp`（Claude Desktop / Cursor / VS Code）；`release:pack` 一次构建 DSH + AGY + Standalone 三端 `v0.3.0` 发行包。 |

---

## 2. 新增积木、槽口与第 4 条硬件红线契约

### 2.1 扩展后的架构枚举与新增 `BlockKind`

```ts
export type ModelArch = 'krea2' | 'illustrious' | 'flux' | 'universal';

// 在现有 17 类 BlockKind 基础上新增 5 类核心积木（总计 22 类）：
export type NewV030BlockKind =
  | 'model_flux_loader'           // 皇家蓝：存量 Flux.1 Dev / Schnell / Kontext（UNet/GGUF + DualCLIP/T5 + AE）加载器
  | 'reference_character_lock'    // 紫罗兰/青蓝：角色一致性特征锁（多模态原生参考图 / SDXL 潜空间引导 + IPAdapter Plus 0.65~0.80）
  | 'regional_multi_subject'      // 琥珀金：多主体/左右双人/前景背景原生分区提示词（防衣服瞳色串色，100% 免插件）
  | 'image_instruction_edit'      // 青蓝：指令级免遮罩自然语言改图（Qwen-Image-Edit / Flux Kontext，支持单图/双图参考）
  | 'video_motion_i2v';           // 洋红/青蓝：双档低显存微动效（2.5D 零显存呼吸视差 / Wan 2.1-2.2 I2V GGUF 循环 WebP）
```

### 2.2 RX 9070 XT 16G & 8G 笔电「第四条硬件防崩红线」（视频/微动效静态拦截）

在严守既有三条红线（① `VAEDecodeTiled 512/64`、② 保底/中档单遍采样、③ Krea 2 `cfg=1.0` + 25% 大遮罩阻断）的基础上，编译器 `guardrails.ts` 新增 **Redline #4（时序微动效显存/页文件硬护栏）**：
1. **`video_motion_i2v`（`engineMode = 'wan_i2v'`）强制走时序分块解码**：输出必须绑定 `VAEDecodeTiled` 且静态锁死 `tile_size = 512, overlap = 64, temporal_size = 64, temporal_overlap = 8`，任何裸 `VAEDecode` 或低于 `512/64/64/8` 的外部导入视频流一律静态重写或阻断；
2. **帧数 × 分辨率按硬件档位硬上限**（遵循 ComfyUI Wan `4k + 1` 帧对齐规则）：
   - `safe_720p`（及 `< 10 GB` 显存画像）：上限 `33 帧`（约 `2.1s @ 16fps`），长边 `<= 832`（`480p` 级画幅，如 `832×480` / `480×832` / `640×640`）；
   - `balanced_864p`（`12~16 GB` 显存，含 RX 9070 XT `8.7 GB` 页文件基线）：上限 `49 帧`（约 `3.1s @ 16fps`），长边 `<= 960`（`540p` 级）；
   - `high_1080p`（`>= 16 GB` 且显式升档）：上限 `65 帧`（约 `4.1s @ 16fps`），长边 `<= 1280`（`720p` 级），并标黄提示预计耗时与页文件水位；超过 `65 帧` 或在微动效链串联第二 KSampler 一律静态阻断；
3. **微动效完赛强制显存回收**：`wan_i2v` 作业结束后（无论单次或分镜队末尾），调度器无条件执行 `POST /free` 卸载视频扩散权重，防止 14B/5B 视频权重常驻挤爆后续生图。

---

## 3. 五波次递进施工路线图（`T022-W1` → `T022-W5` + `R3`）

> **铁律**：每一波完工后必须独立跑绿冷态 `npm run check`（零 `dist` 起步），涉及 UI 的波次必须加跑内置浏览器双轨视觉验收，通过后原子 `git commit` + 归档 `_handoff/dsh-plugin-comfy-scratch/archive/` 再进入下一波。

### Wave 1：`T022-W1`｜架构地基解耦、画廊 30x 瘦身、PNG 积木无损往返与双语海报（纯后端/状态地基，零 UI 破坏）
- **推荐路由**：Codex `GPT-6.2 Astra + 高` → Antigravity `Carbon High` 代码轨盲审
- **交付范围**：
  1. **三大单体文件无损模块化拆分**：将 `src/client/store/studio-store.ts`、`src/host/index.ts`、`src/host/tools.ts` 按领域拆分为清晰子模块，原路径保留薄聚合入口，既有 43 套件 315 测试零改动全绿；
  2. **画廊头体分离（`schemaVersion: 2`）**：`gallery-index.json` 仅存轻量摘要（200 条 `~35 KB`），完整 `workspaceSnapshot` 独立落盘 `gallery/recipes/<entryId>.json`，`restore` / `refine` 按需读取，自动无损迁移 `v1` 旧索引并同步淘汰孤儿 `.json`；
  3. **PNG 双 `zTXt` 积木无损往返 + 带中文便签原生 LiteGraph 导出**：成图落盘/归档自动注入隐私脱敏压缩 `comfy_scratch_ast` `zTXt` 块，`workflow-inspector.ts` 优先无损还原积木（仍强制过四条红线与 `review_first` 门禁）；新增 `exportAnnotatedLiteGraphJson(workspace)` 生成带中文 `Note` 节点与分组框的原生 ComfyUI 工作流；
  4. **X/Y 海报中英双语表头渲染 + 数据层残留 Emoji 清零**：`xy-grid-compositor.ts` 支持 CJK 中文与 ASCII 混合清晰表头（纯 Node 零外部二进制依赖）；清除 `src/shared/model-packs.ts` 等数据层残留系统 emoji。

### Wave 2：`T022-W2`｜新一代创作积木核心、第三架构域 `'flux'` 与第 4 条硬件红线
- **推荐路由**：Codex `GPT-6.2 Astra + 高` → Antigravity `Carbon High` 盲审
- **交付范围**：
  1. 新增 5 类 `BlockKind`（`model_flux_loader`、`reference_character_lock`、`regional_multi_subject`、`image_instruction_edit`、`video_motion_i2v`）、槽口兼容矩阵（`slot-rules.ts`）与物理显存评估公式（`twin-profiles.ts`）；
  2. 编译器落地：原生免插件多区域分区编译、双轨角色特征锁编译（含第 5 白名单锁定扩展 `comfyui_ipadapter_plus` 与 CLIPVision/IPAdapter 精选权重）、`Qwen-Image-Edit`（FP8 + GGUF Q4 零字节共享 CLIP/VAE）指令改图编译、存量 `Flux.1 / Kontext` 编译适配、以及 `2.5D 零显存呼吸视差 WebP 合成器` + `Wan I2V` 编译与 **Redline #4** 前后置双重静态拦截；
  3. 核验更新 `model-packs.ts` 多模态控图包，扩展 `Rx9070XtSimulator` 支持新节点与动画 `.webp` 高保真仿真输出。

### Wave 3：`T022-W3`｜本地 LoRA 自省、离线云炼丹包、多画布分镜引擎与生态直通车（第 12 工具）
- **推荐路由**：Codex `GPT-6.2 Sol + 高` → Antigravity `Carbon High` 盲审
- **交付范围**：
  1. 本地 `.safetensors` 头部零联网自省器（自动提取 `ss_tag_frequency` Top 触发词、底座架构防呆标签与同目录 `.preview.png/.webp` 缩略图），扩展 `comfy_lora_search(action: 'inspect_local')`；
  2. `TrainerHub` 新增 `exportColabAutodlBundle`（生成含筛好图片、`.txt` 标词、`ai-toolkit` 配置、开箱即跑 `.ipynb` 与 `run_train.sh` 的标准 PKZIP 包），扩展 `comfy_train_prepare(action: 'export_colab_bundle')`；
  3. 多 Tab 画布持久化与串行分镜批跑调度器（`StoryboardManager`）+ 第 12 核心工具 `comfy_storyboard_manage` + `bunko-illustrator` (`visual_dna.json` 导入角色卡/回写插画资产) 与 `flow-video-director`（导出镜头底板/微动效）双向实根安全桥接，并补齐 AGY 12 工具 `Ajv` 三方等价测试。

### Wave 4：`T022-W4`｜学习模式 2.0 交互教练与全画布生产力 UI / 键盘流精修
- **推荐路由**：Codex `GPT-6.2 Astra + 高`（带精确 UI Design Tokens 契约）→ Antigravity `Carbon High` + 内置浏览器（暗/亮色 + `460px` 右栏 + `16:9` 宽屏）双轨视觉验收
- **交付范围**：
  1. **学习模式 2.0 七大教学模块**：三档渐进切换 + 原生 ComfyUI 节点透视镜（`460px` 窄栏单行折叠）、零显存沙盒 5 关交互式闯关、动态把脉 Live Coach、出图 WS 节点电流脉冲与同步人话字幕、「我的图怎么崩了？」对症急救箱、6 槽结构化提示词填空 + 矛盾标签体检、可视化显存物理账本条；
  2. **工作台生产力交互**：多 Tab 分镜顶栏、5 类新积木 UI 卡片、舞台与独立预览窗 `/stage` 循环 `.webp` 播放 + **A/B 卷帘底部自动配方 Diff 胶囊条**、`InpaintMaskModal` **自由/多边形套索 + 矩形 + 反选 + 羽化预览**、以及 **`Ctrl+K` 极速插积木命令面板与全局键盘快捷键流**。

### Wave 5：`T022-W5`｜免宿主独立单机版、`generic_mcp` 通用适配、`R3` 全仓红队终审与 `v0.3.0` 三端发版
- **推荐路由**：Codex `GPT-6.2 Sol + 高` 施工 → Codex `GPT-6.2 Astra + 高` `R3` 只读红队盲审 → Antigravity `Carbon High` 终验、打 `v0.3.0` Tag 与双宿主热同步
- **交付范围**：
  1. `src/adapters/standalone/`（`%APPDATA%\ComfyScratchStudio` 存储隔离、Edge/Chrome `--app` 无地址栏原生独立桌面窗启动器、无黑框启动脚本、窗口心跳保活退后台、以及标准 Tauri Sidecar 协议口预留）；
  2. `src/adapters/agy/` 自适应支持 `generic_mcp`（Claude Desktop / Cursor / VS Code 等标准 MCP 客户端优雅兼容）；
  3. 全链路版本号升至 `0.3.0`，升级 `scripts/build-release-bundle.mjs` 与 `.github/workflows/release.yml` 一次性打包 **DSH 四件套 + `comfy-scratch-v0.3.0-agy-plugin.zip` + `ComfyScratchStudio-v0.3.0-standalone-win.zip` + `SHA256SUMS.txt`**，全面重写三端 `README.md`；
  4. 完成 `R3` 全仓异构红队盲审清零 P0/P1，实机核验 DSH + Antigravity + Standalone 三端并正式封版 `v0.3.0`。
