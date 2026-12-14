# `T023` Comfy Scratch Studio `v0.4.0` 总架构蓝图与五波次施工宪章（0.x Early Access 演进版）

> **状态**：2026-12-14 经 `/grill-me` 全分支拍板正式冻结，作为 `Comfy 积木工坊 v0.4.0`（`T023-W1` ～ `T023-W5` 及 `R4` 终审）的唯一上游架构契约。
> **上游基线**：`v0.3.0`（Tag `v0.3.0` / `f8e30f8`，`58/58` 测试套件 `437` 用例全绿，GitHub Release 七件套已公开上线，DSH NEXT 与 Antigravity 双宿主已同步）。
> **推进时序**：按跨项目总序，优先完成工作区 `../../docs/ECOSYSTEM_V030_LINKAGE_PLAN.md`（`#1`：`bunko-illustrator v0.2.0` + `flow-video-director v0.2.1` 实战协议咬合）后，无缝启动本蓝图 `T023-W1`。
> **品牌与合规铁律**：延续类似 Minecraft 的 **`0.x` 公开抢先体验版（Early Access）** 定位（主标题干净无 `[Preview]/内测版` 后缀、跨版本升级 100% 保留画廊/模板/自制积木资产）；严守 `D11` **零私有插件名暴露**、全界面 **零彩色 Emoji（`/\p{Extended_Pictographic}/u === false`）** 与 **`1 + 12` 高内聚 AI 工具面**。

---

## 1. `/grill-me` 已冻结六大架构决策总表（`D17` ～ `D22`，承接 `T022` `D1`～`D16`）

| 决策域 | 冻结定案 | 核心约束与不可违背安全边界 |
| :--- | :--- | :--- |
| **D17. 野生工作流反编译 + 透传胶囊积木与双轨风险门禁** *(W1)* | **社区任意 PNG/JSON 反编译可调主链 + `passthrough_node_capsule` + 默认红线强洗 / 可选专家免责直通** | ① **智能反编译**：拖入任意社区 ComfyUI `.png` / LiteGraph `.json` / API `.json` 时，自动识别核心主链（底座加载、正负提示词、LoRA、KSampler、ControlNet、VAE 解码与输出）还原为可编辑 Scratch 积木；其余未识别第三方自定义节点子图无损封装为第 24 类 `BlockKind: 'passthrough_node_capsule'`（支持展示拓扑摘要、勾选暴露安全标量/文本调参旋钮，并前置检测缺失自定义节点联动扩展管家）；<br>② **默认安全护栏（Default On）**：编译后默认**穿透胶囊内部全部原生节点**执行 4 条硬件防死锁清洗（裸 `VAEDecode → VAEDecodeTiled 512/64`、保底/中档双采样拦截、Krea 2 `CFG=1.0` 大遮罩锁、Wan 时空分块 `512/64/64/8`），且外部导入首次固定为 `review_first`；<br>③ **可选「专家原样直通模式（Expert Raw Passthrough）」**：针对确需多遍采样或特殊自定义解码链的高级野生图，提供默认关闭的单配方显式开关；勾选时必须弹出**强免责确认框**（明确告知：*「开启原样直通将跳过硬件防死锁改写与显存护栏，可能导致显卡驱动超时、ComfyUI 静默卡死或系统异常，相关风险由用户自行承担，本软件概不负责」*）并写入审计标记（10 分钟静默死锁 Watchdog 强杀恢复仍保持在线）；<br>④ **永不妥协的安全底线**：含 Python `pickle` 任意代码执行风险的 **`.ckpt` / `.pt` / `.pickle` 非安全权重格式在任何模式下均 100% 静态硬阻断**，绝不允许由专家直通开关豁免。 |
| **D18. 实时草图涂鸦生图画板（Live Sketch-to-Image Pad）** *(W2)* | **左画板涂鸦 + 右舞台亚秒级联动 + `concurrency = 1` 单槽最新帧覆盖 + 会话期显存驻留** | ① **交互画板**：内置轻量无依赖 HTML5 Canvas 多层涂鸦板（背景色/参考底图垫描层 + 笔刷/色块/橡皮/吸管/撤销栈 + 构图引导强度滑杆），一键绑定 `DreamShaper XL Lightning` / `Flux.1 Schnell` / `Krea 2 Turbo` 低步数（`4~8` 步）草图转绘流；<br>② **严格串行防爆队列（Latest-Wins Single Slot）**：停笔防抖（默认 `400ms`，支持手动切换「仅点刷新触发」）；当后端已有 1 帧涂鸦任务在跑时，后续笔画仅在内存合并替换**唯一**待发槽位 `pendingSketchSnapshot`，**严禁向队列堆积多帧历史笔画**，100% 遵守 `PROJECT_RULES.md §3.1` `concurrency = 1`；<br>③ **显存保活与收工释放**：处于激活涂鸦会话期间临时挂起单次出图后的 `Auto-Purge POST /free`（避免每画一笔反复重载十余 GB 模型），在关闭涂鸦画板或连续空闲 `60s` 后自动补发 `/free` 干净回收显存。 |
| **D19. 舞台有声分镜预演台（Animatic Player）与新一代视频/改图底座** *(W3)* | **舞台内 BPM 音画同步连播预演 + 首尾双帧锁死微动效 + `Flux Kontext / Redux` 免训练主体改图** | ① **Animatic 有声分镜预演台**：在主舞台与独立预览窗支持加载 24-Tab 分镜序列（静帧 PNG / 循环动效 WebP）与本地音频（`.wav/.mp3` 或节拍网格 JSON），按 `4k+1` BPM 时间轴实时同步播放音画、显示强拍鼓点游标并支持拖拽微调单镜拍数后一键回写分镜表；<br>② **首尾双帧锁死微动效（First-Last Frame I2V）**：扩展 `video_motion_i2v` 支持同时绑定起始帧与结束帧实现零漂移转场/循环动效（严守 Redline #4 时空分块 `512/64/64/8`、三档帧数上限与完赛 `/free`）；<br>③ **新一代免训练主体一致性改图**：扩展 `model-packs.ts` 与 `image_instruction_edit` / `reference_character_lock`，纳入 `Flux.1 Kontext` / `Redux` 级指令与参考图联合编辑预设。 |
| **D20. 通用外部管线投递槽与 `.cspack.zip` 社区合集包** *(W4)* | **零私有耦合自定义导出槽位 + 多配方/自制积木 `.cspack.zip` 分享包** | ① **通用外部管线投递槽（Saved Export Targets）**：在设置页与画廊/分镜导出面板支持用户配置 `1~8` 个命名本地投递目标（自定义名称、目标实根目录、预设布局模板 `generic_project` / `illustrated_book` / `video_storyboard` 或 `{date}/{slug}` 子目录模板、自动生成 `export-manifest.json` 增量索引）；面向公众开箱适配 Eagle / Obsidian / 剪映草稿素材夹，在本地创作环境中零私有硬编码一键投递小说插画仓与视频导演仓；路径校验 100% 复用 `readFileWithinRealRoot` / `writeFileAtomicallyWithinRealRoot` 实根边界防越权；<br>② **`.cspack.zip` 社区积木与配方合集包**：纯 Node `zlib` 打包/解包多份 `.csrecipe.json`、自制组合积木 `macro_custom_group`、导演板姿势模板与公开 `.character-card.json`（含 `SHA-256` 清单、防 Zip-Slip、解压字节预算与缩略图消毒，导入一律置 `review_first`）。 |
| **D21. Tauri v2 原生桌面端 × `<1MB` 便携单机双轨发行 + 国内全渠道免代理分发闭环** *(W5)* | **复用 `--tauri-sidecar` 落地 `<15MB` 原生 `.exe` + `<1MB` 便携 ZIP + 借力阿里云 `npmmirror` 三端全量免代理直装** | ① **Tauri v2 原生桌面壳（`standalone_tauri`）**：独立子目录对接已落地的 `--tauri-sidecar`（`stdout` `comfy_scratch_sidecar_ready` 握手 + `stdin` 关闭触发 15s 在途排空与 `/free` 优雅退出），产出 `< 15 MB` Windows x64 WebView2 原生 `.exe` / 安装包；支持系统托盘驻留、操作系统级双击 `.csrecipe.json` / `.cspack.zip` 直接唤起工坊导入审阅、以及版本更新检查（优先探测国内 `registry.npmmirror.com` 最新版本摘要，回退 GitHub Releases `SHA256SUMS.txt`）；<br>② **双轨保留 `< 1 MB` 免安装便携 ZIP**：继续产出 `ComfyScratchStudio-v0.4.0-standalone-win.zip`；<br>③ **国内全渠道免代理分发闭环（零自建服务器成本）**：将三端产物去重合入 npm 包并暴露 `bin/comfy-scratch.mjs`（支持 `npx --registry=https://registry.npmmirror.com dsh-plugin-comfy-scratch@latest [--mcp]` 一行免下载启动单机版或通用 MCP 服务）；同步生成 `< 8 KB` 永久通用的 **`Comfy积木工坊-国内免代理一键安装启动器.bat`**（裸机双击全程走阿里云 `npmmirror` 拉取最新版 `.tgz` + `SHA-512` `dist.integrity` 校验 + 缺运行时自动从阿里云拉取 `SHA-256` 校验便携 Node 22，一键安装/无损更新独立桌面版、DSH NEXT、Antigravity 与通用 MCP）及绑定国内镜像源的 `dsh-index-cn.json`；在 `.github/workflows/release.yml` OIDC 发布 npm 后自动调用 `PUT https://registry-direct.npmmirror.com/-/package/dsh-plugin-comfy-scratch/syncs` 触发阿里云秒级同步，并在 `README.md` 置顶国内免代理安装指南。 |
| **D22. `1 + 12` 高内聚工具面守恒铁律** *(贯穿 W1~W5)* | **零新增顶层 MCP Tool，全部新能力内聚为既有 12 核心工具的 `action`** | 严格保持 `open_comfy_scratch` + 12 核心工具总数不变，新增参数与返回值 100% 通过 `dsh-tools` / MCP `Ajv` 双端 JSON Schema 等价校验与 UTF-8 字节预算门禁。 |

---

## 2. `v0.4.0` 工具面内聚映射表（严守 `1 + 12`）

| 新增通用能力域 | 归属既有核心工具 | 新增 / 扩展 `action` |
| :--- | :--- | :--- |
| 野生 PNG/JSON 反编译积木链 + 透传胶囊 + 专家免责直通显式确认 | `comfy_workflow_import` | `decompile_to_blocks` / `inspect_capsule_nodes`（显式布尔门禁 `expertRawPassthroughConfirmed`） |
| 实时草图涂鸦会话控制与单槽草图帧推送 | `comfy_workspace_patch` / `comfy_generate_submit` | `configure_live_sketch` / `submit_sketch_frame`（Latest-Wins 单槽合并） |
| Animatic 有声分镜预演配置 & 首尾双帧微动效 | `comfy_storyboard_manage` / `comfy_workspace_patch` | `build_animatic_manifest` / `bind_first_last_frames` |
| 通用外部管线投递槽管理与一键投递 | `comfy_gallery_manage` / `comfy_storyboard_manage` | `list_export_targets` / `save_export_target` / `export_to_target` |
| `.cspack.zip` 社区组合积木与配方合集包导入导出 | `comfy_preset_manage` | `export_cspack` / `import_cspack` |

---

## 3. 五波次递进施工路线图（`T023-W1` → `T023-W5` + `R4`）

1. **`T023-W1`｜野生工作流双向反编译器 + 第 24 类 `passthrough_node_capsule` 透传胶囊积木 + 默认红线强洗与专家免责原样直通门禁**（后端编译核心 + 画布胶囊卡片 UI + 安全回归单测）。
2. **`T023-W2`｜实时草图涂鸦生图画板（Live Sketch-to-Image Pad）+ `concurrency = 1` 单槽最新帧覆盖调度器 + 会话期显存保活/60s 空闲自动 `/free`**（含浏览器高频涂鸦防抖与零堆积压测）。
3. **`T023-W3`｜舞台 Animatic 有声分镜预演播放器 + `First-Last Frame` 首尾双帧锁死微动效 + `Flux Kontext / Redux` 级免训练主体编辑扩展**。
4. **`T023-W4`｜通用外部管线命名投递槽（Saved Export Targets）+ `.cspack.zip` 社区积木/配方合集包打包与安全导入器**。
5. **`T023-W5`｜Tauri v2 Windows 原生桌面端（`< 15 MB` `.exe`、托盘、`.csrecipe/.cspack` 双击关联、国内镜像优先更新检查）× `< 1 MB` 便携 ZIP 双轨打包 + 阿里云 `npmmirror` 全渠道免代理分发闭环（`bin/comfy-scratch.mjs`、`< 8 KB` 裸机一键安装启动器 `.bat`、`dsh-index-cn.json`、GitHub Actions 自动触发 `npmmirror` 同步与 `README.md` 国内置顶指南）+ `v0.4.0` 封版**。
6. **`R4`｜`v0.4.0` 全仓异构只读红队终审（`AUDIT` → Codex `GPT-6.2 Astra + 高`）与双轨终验发版**。

---

## 4. 启动前置检查与下一会话 5 秒口令

- **启动前置条件**：确认 `../../docs/ECOSYSTEM_V030_LINKAGE_PLAN.md`（`Wave E1` `bunko-illustrator v0.2.0` 与 `Wave E2` `flow-video-director v0.2.1`）已验收封版；进入 `T023-W5` 前在本机与 GitHub Actions `windows-latest` 核验 Rust `cargo` / Tauri v2 CLI 工具链。
- **5 秒接力启动口令**（待 `#1` 完结后使用）：
  > `请读取 projects/dsh-plugin-comfy-scratch/PROJECT_RULES.md、PROGRESS.md 和 docs/T023_V040_MASTER_PLAN.md，按 se-codex-handoff 规范编写并派发 T023-W1（野生工作流双向反编译器 + passthrough_node_capsule 透传胶囊积木 + 默认红线强洗与专家免责原样直通门禁）。`
