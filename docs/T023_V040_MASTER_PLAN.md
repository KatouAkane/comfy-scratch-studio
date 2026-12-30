# `T023` Comfy Scratch Studio `v0.4.0` 总架构蓝图与六波次施工宪章（v2.0 实战扩编冻结版）

> **状态**：v1.0（2026-12-14）→ v2.0（2026-12-15）→ **v2.2 全工作区统筹升级冻结版（2026-12-16 选项 1B 护城河对齐）**（隶属总蓝图 [SE_MASTER_ROADMAP.md](../../../docs/SE_MASTER_ROADMAP.md)，补入「选项 2+」七大 >3000 行巨石与 9050 行 `styles.ts` 去重重铸、`NoobAI V-Pred + ZSNR / noobIPAMARK1` 开放节点兼容与防 `DifferentialDiffusion` 假去噪静态拦截、8GB 笔电甜点档 **`Wan 2.2 TI2V-5B`**、`:8188↔:8019` 8G 显存礼让协议及创作者产出可商用豁免附则；注：CSP 去 AI 水彩境界/色トレス精修与 3D 锥度手部双导轨归私享 `bunko-illustrator` 独占）。
> **上游基线**：`v0.3.2`（Commit `47defcc`，`60/60` 测试套件 `455` 用例全绿，已完成魔搭 `modelscope.cn` 国内满速直连热修与 `DSH NEXT 2.0.27-next / dsh 0.3.0-rc.1` 双兼容鉴权）。
> **推进时序与发版节奏**：
> 1. 按跨项目总序，先完成工作区 `../../docs/ECOSYSTEM_V030_LINKAGE_PLAN.md`（`#1` v2.0：`Wave E1 bunko-illustrator v0.2.0` + `Wave E2 flow-video-director v0.2.1`），随后无缝启动本蓝图 **`T023-W0`**（音乐纯源码仓迁入 `SE` 由用户在音乐工作区独立完成，互不阻塞）。
> 2. **「本机每波即享、公开发版一步到位 `v0.4.0`」**：`T023-W0` ～ `T023-W4` 每波通过「冷态 `npm run check` + 内置浏览器双轨视觉验收」并原子提交归档后，**立即同步本机 `DSH NEXT`（`npm run dsh:fast-sync`）与 `Antigravity`（`scripts/sync-agy-plugin.ps1`）供日常创作实战**；待 `W0`～`W5` 全部集齐后，统一执行 1 次 **`R4` 全仓异构红队终审**并公开发布 `v0.4.0`。
> **品牌与合规铁律**：延续 **`0.x` 公开抢先体验版（Early Access）** 定位（主标题无 `[Preview]/内测版` 后缀、跨版本升级 100% 保留画廊/模板/自制积木/提示词收藏资产）；严守 `D11` **零私有插件名暴露**、全界面 **零彩色 Emoji（`/\p{Extended_Pictographic}/u === false`）** 与 **`1 + 12` 高内聚 AI 工具面守恒**。

---

## 1. `/grill-me` 已冻结十大架构决策总表（`D17` ～ `D26`，承接 `T022` `D1`～`D16`）

| 决策域 | 冻结定案 | 核心约束与不可违背安全边界 |
| :--- | :--- | :--- |
| **D17. 野生工作流反编译器 + 透传胶囊积木与双层节点安全门禁** *(W1)* | **社区任意 PNG/JSON 主干反编译 + `passthrough_node_capsule` + 默认红线穿透强洗/专家免责直通 +「10~12 精选白名单 + 专家免责自定义 Git 节点」双层扩展管家** | ① **智能反编译（零连线意大利面）**：拖入社区 `.png` / LiteGraph `.json` / API `.json` 时，自动识别主干模块（底座加载、正负提示词、LoRA、KSampler、ControlNet、分区/参考锁脸、放大与输出）还原为标准垂直磁吸 Scratch 积木；未识别第三方自定义节点子图无损封装为第 24 类 `BlockKind: 'passthrough_node_capsule'`（展示拓扑摘要、勾选暴露安全标量/文本旋钮，首次导入固定 `review_first`）；<br>② **默认红线穿透 vs 专家原样直通**：默认**穿透胶囊内部全部原生节点**执行 4 条防死锁清洗（裸 `VAEDecode → VAEDecodeTiled 512/64`、保底/中档双采样拦截、Krea 2 `CFG=1.0` 大遮罩锁、Wan `512/64/64/8`）；提供默认关闭的单配方显式开关「**专家原样直通模式**」，勾选必须弹出强免责确认框并写入审计标记（10 分钟静默死锁 Watchdog 仍保持在线）；**`.ckpt` / `.pt` / `.pickle` 非安全权重在任何模式下 100% 静态硬阻断，绝不可豁免**；<br>③ **第三方自定义节点双层策略**：(a) **安全默认层**：将 `CustomNodeManager` SHA-256 锁定归档白名单从 5 款扩充至 **10~12 款高频 MIT/Apache-2.0 安全扩展**（支持一键校验安装），且对用户本机/远端 ComfyUI 已装的任意存量节点（`/object_info` 命中）自动放行；(b) **专家免责层**：对既未安装又不在白名单的陌生社区节点，提供默认关闭、**不受 `auto_run` 豁免**的「**专家免责安装自定义 Git 节点**」通道——必须由用户在 UI 强风险确认框核验仓库地址、`requirements.txt` / `install.py` 预览后方可拉取（支持国内 GitHub 镜像加速），且**强制继续施加 PyTorch 版本钉扎约束（`buildTorchPinConstraintAndFilteredReqs`）与失败快照回滚**，严防野生依赖篡改摧毁本机 ROCm 7.14 / CUDA `cu128` PyTorch 环境。 |
| **D18. 实时草图涂鸦生图画板（Live Sketch-to-Image Pad）** *(W2)* | **左画板涂鸦 + 右舞台亚秒级联动 + `concurrency = 1` 单槽最新帧覆盖 + 会话显存驻留 + SDXL-Lightning 免换底加速** | ① **多层轻量画板**：内置零依赖 HTML5 Canvas 涂鸦板（背景色/参考底图垫描层 + 笔刷/色块/橡皮/吸管/撤销栈 + 构图引导强度滑杆）；支持绑定 `DreamShaper XL Lightning` / `Krea 2 Turbo` / `Flux.1 Schnell`，并**支持在用户现有 `Illustrious / NoobAI / Animagine` 二次元底座上一键热挂载 `~390MB SDXL-Lightning 4-Step` 加速微包**（免重复下载/切换 6.5GB 大底即可跑 `4~6` 步实时二次元草图转绘）；<br>② **严格串行单槽覆盖（Latest-Wins Single Slot）**：停笔防抖（默认 `400ms`，可切手动刷新）；当后端有 1 帧在跑时，新笔画仅在内存替换唯一待发槽位 `pendingSketchSnapshot`，**严禁向队列堆积多帧历史笔画**，100% 遵守 `concurrency = 1`；<br>③ **显存驻留与自动回收**：激活涂鸦会话期临时挂起单次 `Auto-Purge POST /free`，关闭画板、切回常规高档任务或连续空闲 `60s` 自动补发 `/free` 释放显存。 |
| **D19. 舞台 Animatic 三通道有声预演、首尾帧动效与魔搭双档新模型库** *(W3)* | **`MuseWish/beat-grid/1` 精准时钟 +「舞台实时 / 浏览器免装直出 / 系统 FFmpeg NVENC 离线」三通道导出 + 首尾双帧锁死 I2V + 8G 甜点 `Wan 2.2 TI2V-5B` 与 `Kontext` 魔搭店** | ① **Animatic 三通道有声分镜预演台**：原生无感兼容 `MuseWish/beat-grid/1`（`beat_grid_storyboard.json`）与通用节拍 JSON/音频——**修正 `bpm-analyzer.ts` 中 `6/8` 复拍子 2 倍时长计算错误**，舞台时间轴实时展示 `impact_peaks_ms` 鼓贝斯瞬态峰游标、`section_cuts` 能量高潮与 `快切/慢推/呼吸定格` 动效建议，以及 `words` 逐词卡拉 OK 字幕，支持拖拽调整单镜拍数回写分镜表；提供**三通道成片出口**：(a) 浏览器原生 `Canvas + WebAudio + MediaRecorder` 零依赖免装直出有声草稿 `.mp4/.webm`（保持便携包 `< 1 MB`）；(b) 若探测到系统 `PATH` 已装 `ffmpeg`，自动解锁后台离线 `h264_nvenc / libx264` 高清音画合成通道（未装则优雅隐藏/回退浏览器通道，绝不捆绑二进制）；(c) 导出开放分镜时间轴包直通 Flow / 剪映 / Premiere；<br>② **首尾双帧锁死微动效（First-Last Frame I2V）**：扩展 `video_motion_i2v` 支持同时绑定起始帧与结束帧实现零漂移转场/无缝循环（严守 Redline #4 `VAEDecodeTiled 512/64/64/8`、三档帧数上限与完赛 `/free`）；<br>③ **精选模型商店扩编（100% 强制绑定魔搭 `modelscope.cn` 国内第一顺位直连源 + 共享组件去重）**：(a) **`NoobAI-XL V-Pred 1.0`**（同步在编译器支持 `ModelSamplingDiscrete(v_prediction, zsnr=true)`、`noobIPAMARK1` 动漫锁脸、双路 `ConditioningConcat` 与 `V-Pred + DifferentialDiffusion` 假去噪静态阻断，保证 `.csrecipe.json` 无损导入不断链）；(b) **`SDXL-Lightning 4-Step 极速加速微包`**（`~390MB`）；(c) **`Wan 2.2 TI2V-5B`（8GB 笔电原生甜点档 FP8/GGUF ~5.3GB）& `Wan 14B 首尾帧`（16GB/云端档）**；(d) **`Flux.1 Kontext 免训练主体一致性改图包`**（`GGUF Q4_K_M` + `FP8` 双档）。 |
| **D20. 通用外部管线投递槽、EP 专辑视觉套图编排与 `.cspack.zip` 合集包** *(W4)* | **1~8 命名实根投递槽（含音乐封面/立绘槽）+ `.cue`/专辑清单 `1 主封 + N 单曲` 套图编排 + `.cspack.zip`** | ① **通用外部管线投递槽（Saved Export Targets）**：支持配置 `1~8` 个命名实根投递目录，内置 `generic_project`（Eagle/Obsidian）、`illustrated_book`（小说插画仓）、`video_storyboard`（视频导演/剪映素材夹）与 **`music_album_mv`（单曲/EP 封面与去白边立绘 MV 素材槽）** 四套通用布局模板及 `{date}/{slug}` 变量，自动维护 `export-manifest.json` 增量索引；100% 复用 `writeFileAtomicallyWithinRealRoot` 防越权，**只投递校验后的图像/清单资产，严禁跨仓改写外部业务数据库（如音乐 `project.json`）**；<br>② **专辑 / 系列套图一键编排（EP Album Visual Kit）**：严格遵循 `D11` 通用创作者文案（零私有插件名暴露），支持导入标准 `.cue` 文件或专辑清单 JSON（底层原生识别 `schema: "MuseWish/album/1"` `ALBUM_PROVENANCE.json`，`2~12` 首曲目），在 24-Tab 分镜台一键批量生成 **`Tab 00: EP 主封面 (1:1)` + `Tab 01..N: 各单曲统一画风子封面 / MV 去白边透明立绘`**（自动共享角色锁脸锚点、主色板与画风组合积木），支持串行批跑后一键投递；<br>③ **`.cspack.zip` 社区积木与配方合集包**：纯 Node `zlib` 打包/解包多份 `.csrecipe.json`、`macro_custom_group`、导演板姿势模板与 `.character-card.json`（含 `SHA-256` 清单、防 Zip-Slip、解压字节预算与缩略图消毒，导入强制 `review_first`）。 |
| **D21. CI Tauri v2 原生桌面端 × 国内 `npmmirror` 纯 Node 便携版双轨同权发行** *(W5)* | **本机零 Rust 极速门禁 + GitHub Actions 产 `<15MB` Tauri `.exe` + 阿里云 `npmmirror` 便携版同享 `HKCU` 免管理员文件双击关联** | ① **Tauri v2 原生壳与本机零 Rust 阻塞**：`standalone-tauri/` 对接既有 `--tauri-sidecar`（`stdout` 握手 + `stdin` 关闭触发 15s 在途排空与 `/free` 退出）；**本机 `npm run check` 保持 100% 纯 Node 极速门禁**（运行 `--tauri-sidecar` 全生命周期协议契约测试与 Tauri 配置静态校验；本机有 `cargo` 则编译，无 `cargo` 绝不阻塞门禁），由预置 Rust/MSVC 的 GitHub Actions `windows-latest` 自动编译发布 `< 15 MB` Windows x64 原生安装包（支持系统托盘、双击关联与国内 `npmmirror` 优先版本更新检查）；<br>② **国内免代理全渠道满速闭环（同享原生级双击体验）**：继续产出 `< 1 MB` `ComfyScratchStudio-v0.4.0-standalone-win.zip`，将三端产物去重合入 npm 包暴露 `bin/comfy-scratch.mjs`（支持 `npx --registry=https://registry.npmmirror.com dsh-plugin-comfy-scratch@latest [--mcp]` 一行启动），生成 `< 8 KB` 永久通用 **`Comfy积木工坊-国内免代理一键安装启动器.bat`** 与 `dsh-index-cn.json`；**为纯 Node 便携版同步补齐 Windows 用户态 `HKCU\Software\Classes` 免管理员一键绑定 `.csrecipe.json` / `.cspack.zip` 双击唤起工坊、桌面图标创建与单实例复用**，使走阿里云 `npmmirror` 免代理秒装的国内用户无需下载 GitHub `.exe` 也拥有完整桌面体验；GitHub Actions 发版后自动 `PUT` 触发 `npmmirror` 秒级同步，并在 `README.md` 置顶国内免代理指南。 |
| **D22. `1 + 12` 高内聚工具面守恒铁律** *(贯穿 W0~W5)* | **零新增顶层 MCP Tool，全部新能力内聚为既有 12 核心工具的 `action`** | 严格保持 `open_comfy_scratch` + 12 核心工具总数不变，新增参数与返回值 100% 通过 `dsh-tools` / MCP `Ajv` 双端 JSON Schema 等价校验与 UTF-8 字节预算门禁。 |
| **D23. 全仓巨石清剿与万行样式重铸（选项 2+）** *(W0 地基前置)* | **清剿 >2000~9050 行超级巨石（单模块 `<= 800~1000` 行）+ 保安全内核不破 + 8G 显存环回礼让** | 在 `T023-W0`（由云端 `Dot` `6 × 6.3 Astra` 阵型 B 并行施工）：① 重铸去重 `src/client/styles.ts`（9,050 行 + 4 个 `styles-w*.ts` 补丁，瘦身 `>= 40%`）并配重抽屉延迟实例化与虚拟列表提速首屏（严守 DSH 单文件 `__ModuleLoader__` 契约）；② 对 `env-security.ts` (5,701L)、`trainer-hub.ts` (3,933L)、`bootstrap-provisioner.ts` (3,658L)、`network-security.ts` (3,507L)、`queue-scheduler.ts` (3,296L)、`host/index.ts` (3,153L)、`custom-node-manager.ts` (2,130L)、`workflow-inspector.ts` (2,078L) 按职责无损拆分为高内聚子目录（**100% 保留 R1~R3 安全断言与原入口导出兼容**）；③ 补齐 `NoobAI V-Pred (v_prediction + ZSNR)` / `noobIPAMARK1` / 双路 `ConditioningConcat` 开放编译节点与 `V-Pred + DifferentialDiffusion` 假去噪静态拦截、以及 `:8188 ↔ :8019` 8GB 显存礼让卸载与 `/api/health` 联邦探针。 |
| **D24. 本地模型资产盘点与磁盘瘦身管家** *(W0)* | **`ComfyUI-Shared` 可视化空间账本 + 重复/孤立/`.part` 权重安全清理与归档** | 在环境设置抽屉与 `comfy_env_setup` 新增本地模型资产盘点器：扫描双权威模型路径下的已装精选包、外部散落 `.safetensors`/`.gguf`、内容哈希重复权重、孤立失效文件及超时残留 `.part` 分片，按分类可视化磁盘占用；支持一键将外部散落安全权重校验归档入库，以及**带加密确认票据（不受 `auto_run` 豁免）**的安全清理回收磁盘空间。 |
| **D25. 离线中文提示词生产力增强** *(W0)* | **个人词条/画风前缀收藏夹 + 中英标签组一键复用 + 矛盾词实时高亮** | 跨进程锁原子持久化 `<ComfyUI-Shared>/templates/prompt-snippets.json`：支持收藏个人常用画师串/质量前缀/负面避坑包与自然语言摄影模板，在 `DanbooruTagEditor` 与 `PromptSlotBuilder` 一键插入中英标签组，并扩展离线词典对互斥/矛盾修饰词（如互斥视角、互斥光影、互斥画风词）做实时温和标黄提醒与一键消解。 |
| **D26. `460px` 伴随窄侧栏交互再减负** *(W0 奠基，贯穿 W0~W5)* | **舞台 + 高频核心调参同屏免滚动 + 抽屉扁平化** | 针对 `DSH NEXT` 右侧伴随栏与 `Antigravity` `aux_pane`（`460px` 窄视口），重构紧凑态顶部工具条、折叠低频次级表单、压平抽屉多层嵌套卡片内边距，确保「实时舞台预览 + 核心提示词/档位/运行键」同屏直达免反复上下滚动；每波浏览器视觉轨强制加测 **`460×840` 窄伴随栏视口**零水平溢出、零遮挡与 WCAG AA `>= 4.5:1`。 |

---

## 2. `v0.4.0` 工具面内聚映射表（严守 `1 + 12`）

| 新增通用能力域 | 归属既有核心工具 | 新增 / 扩展 `action` |
| :--- | :--- | :--- |
| 本地模型资产盘点、散落权重归档与 `.part`/孤立权重安全瘦身 | `comfy_env_setup` | `scan_model_storage` / `cleanup_model_artifacts`（清理强制人工确认票据） |
| 第三方自定义节点双层扩展（10~12 白名单 + 专家免责 Git 安装） | `comfy_env_setup` | `prepare_unverified_git_node` / `install_unverified_git_node`（强制 UI 强免责确认 + Torch 钉扎保护） |
| 离线中英提示词片段/画风前缀收藏夹管理 | `comfy_preset_manage` | `list_prompt_snippets` / `save_prompt_snippet` / `delete_prompt_snippet` |
| `.cspack.zip` 社区组合积木与配方合集包导入导出 | `comfy_preset_manage` | `export_cspack` / `import_cspack` |
| 野生 PNG/JSON 反编译积木链 + 透传胶囊 + 专家原样直通门禁 | `comfy_workflow_import` | `decompile_to_blocks` / `inspect_capsule_nodes`（显式布尔门禁 `expertRawPassthroughConfirmed`） |
| 实时草图涂鸦会话控制、Lightning 加速挂载与单槽草图帧推送 | `comfy_workspace_patch` / `comfy_generate_submit` | `configure_live_sketch` / `submit_sketch_frame`（Latest-Wins 单槽合并） |
| 首尾双帧锁死微动效与 `Flux.1 Kontext` 主体一致性改图绑定 | `comfy_workspace_patch` | `bind_first_last_frames` / `configure_kontext_edit` |
| Animatic 三通道有声分镜预演（含 `MuseWish/beat-grid/1` `6/8`）& EP 专辑 `.cue`/JSON 套图编排 | `comfy_storyboard_manage` | `build_animatic_manifest` / `render_animatic_offline` / `create_album_visual_tabs` |
| 通用外部管线命名投递槽（含小说/视频/音乐 MV 素材槽）管理与投递 | `comfy_gallery_manage` / `comfy_storyboard_manage` | `list_export_targets` / `save_export_target` / `export_to_target` |

---

## 3. 六波次递进施工路线图（`T023-W0` → `T023-W5` + `R4`）

1. **`T023-W0`｜三大巨石无损解耦（`D23`）+ 本地模型盘点瘦身管家（`D24`）+ 离线中文提示词收藏/冲突高亮（`D25`）+ `460px` 伴随侧栏首屏减负基线（`D26`）+ `bpm-analyzer.ts` `6/8` 复拍子与 `MuseWish/beat-grid/1` 底层协议先行修复**（过门禁后即刻同步本机双宿主）。
2. **`T023-W1`｜野生工作流双向反编译器 + 第 24 类 `passthrough_node_capsule` 透传胶囊积木 + 默认红线穿透强洗/专家免责直通 + 10~12 精选扩展白名单与专家免责 Git 节点安全沙箱（`D17`）**（过门禁后即刻同步本机双宿主）。
3. **`T023-W2`｜实时草图涂鸦生图画板（`Live Sketch-to-Image Pad`）+ `SDXL-Lightning 4-Step` 免换底极速微包 + `concurrency = 1` 单槽最新帧覆盖调度器 + 会话显存保活/`60s` 空闲自动 `/free`（`D18`）**（含浏览器高频涂鸦防抖与零堆积压测，过门禁后即刻同步本机双宿主）。
4. **`T023-W3`｜舞台 Animatic 三通道有声分镜预演台（WebAudio 鼓点卡拉 OK + 浏览器 `MediaRecorder` 免装直出 + 可选系统 `FFmpeg` NVENC 离线合成）+ `Wan` 首尾双帧锁死微动效（`GGUF Q4 / FP8`）+ `Flux.1 Kontext`（`GGUF Q4 / FP8`）魔搭国内直连新模型商店（`D19`）**（过门禁后即刻同步本机双宿主）。
5. **`T023-W4`｜通用外部管线 `1~8` 命名投递槽（`generic / illustrated_book / video_storyboard / music_album_mv`）+ `.cue` / 专辑清单 `1 主封 + N 单曲` EP 视觉套图批量编排台 + `.cspack.zip` 社区合集包安全导入导出器（`D20`）**（过门禁后即刻同步本机双宿主，并可顺手跑一行脚本刷新 `bunko`/`flow` 新增底座索引）。
6. **`T023-W5` + `R4`｜CI Tauri v2 原生桌面端（`< 15 MB` `.exe`）× 国内阿里云 `npmmirror` 纯 Node 便携版（`< 1 MB` + `< 8 KB` 裸机一键 `.bat` + `npx` + `HKCU` 免管理员文件双击关联与桌面图标）双轨发行闭环（`D21`）→ `R4` 全仓异构只读红队终审（Codex `GPT-6.2 Astra + 高`）→ 双轨终验公开发版 `v0.4.0`**。

---

## 4. 启动前置检查与下一会话 5 秒口令

- **启动前置条件**：按总序先完成 `../../docs/ECOSYSTEM_V030_LINKAGE_PLAN.md`（`Wave E1` `bunko-illustrator v0.2.0` 与 `Wave E2` `flow-video-director v0.2.1`）；本机全程无需强制安装 Rust/Cargo（`npm run check` 保持纯 Node 极速门禁，GitHub Actions `windows-latest` 负责原生 Tauri `.exe` 编译）。
- **5 秒接力启动口令**（待 `#1` `Wave E1/E2` 完结后启动 Comfy 本体首波）：
  > `请读取 projects/dsh-plugin-comfy-scratch/PROJECT_RULES.md、PROGRESS.md 和 docs/T023_V040_MASTER_PLAN.md，按 se-codex-handoff 规范编写并派发 T023-W0（三大巨石无损解耦 + 本地模型盘点与磁盘瘦身管家 + 离线中文提示词收藏/冲突高亮 + 460px 伴随栏减负 + MuseWish/beat-grid/1 6/8 节拍底层协议对齐）。`
