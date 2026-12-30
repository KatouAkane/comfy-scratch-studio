# PROGRESS — `dsh-plugin-comfy-scratch`
> 交接铁律：新会话先读 `PROJECT_RULES.md` + 本文件；每完成一单跑绿 `npm run check` 后原子提交并更新状态。

## 里程碑总览
- [x] **T000–T008 & R1** 双面宿主脚手架、RX 9070 XT 仿真器与三条防死锁静态拦截、Scratch SVG 积木画布、独立舞台、LoRA/炼丹闭环及首轮红队清零（21/21 CLOSED）
- [x] **T009–T016 & R2** RTX 5070 真机实跑、自定义模板库、整合包原位互通、混合控图与视觉减负、GGUF 校验与工作流体检、32 款显卡物理矩阵、作品画廊与涂抹重绘、X/Y 对比网格及二轮红队清零（26/26 CLOSED）
- [x] **T017–T022 & v0.3.x** 全通道发布、`PolyForm-Noncommercial-1.0.0` 防商用协议、644 词条 Danbooru 词典、AGY MCP App 单文件发布、23 类积木 + Flux/Wan、24-Tab 分镜与单机桌面版
- [x] **G1→G13（`v0.4.0` Stage 2 正式封版）** 8 巨石拆为 54 模块、跨仓 3352B Iris 配方字节锁、`LiveSketchPad` 实时手绘、`.cspack.zip` v1 严格校验、`WanFirstLastFrameToVideo` 显存硬门禁（8 GiB 拦截 >=24 GiB）、Windows 便携伴车启动器及浅色 WCAG AA 终审加固（80 套件 543 单测 + postbuild 5/5 PASS）
- [x] **Wave Plus W1+W2（`G15/G18/G20/G23` · `v0.4.1-w2`）**（2026-12-18）
  - **`G15`**：纯 TypeScript 零 GPL 依赖 Big-Endian Adobe PSD v1（`8BPS`）多图层 RGBA 编解码器（`src/host/psd-v1.ts`，支持 9 层 RGBA 100% 逐像素往返与 Krita/CSP 直开）+ Bunko `K1/K2` 双原画导入生成 `review_first` `WanFirstLastFrameToVideo` 与 `.cspack` 离线打包（`src/compiler/bunko-dual-keyframes.ts`、`src/host/bunko-keyframe-cspack.ts`）；
  - **`G20`**：Krita 手修 `.psd` 逆向解包回流器（`src/host/psd-puppet-roundtrip.ts`，仅重导出像素变更图层并无损更新 `character_puppet_pack.json` / `K1/K2`）+ 24fps 番剧数字律表（`src/shared/production-timesheet.ts`，JSON & CSV）+ 离线导出 CLI（`scripts/g20-offline-export.mjs`、`scripts/g18-psd-bridge.mjs`）；
  - **Windows 11 双轨终审**：`npm.cmd run check` **86 套件 572 单测 + postbuild 3 套件 5 测试全绿**；Live Chromium/Edge CDP 6 模式（Dark/Light × `1280×720`/`460×840`/`768×768`）零溢出、零外网请求、CSP `frame-ancestors 'none'; base-uri 'none'; object-src 'none'` 完整、Dark 最小对比度 `5.18:1`、`v0.4.0` Light 色板零回归；清理 `PROJECT_RULES.md` 个人路径与版本/协议口径。
- [x] **Wave 1 桌面化 UI 全量重铸与实机 BUG 清零（`v0.4.2-wave1-ui` → `v0.4.2-wave1-ui.1`）**（2026-12-18 / 2026-12-19）
  - **BUG-1~6 清零**：彻底移除常驻 13 卡 `.cs-preset-strip` 改归独立「模板库」视图与顶栏 28px 快捷下拉、将「导出 `.csrecipe.json`」移入模板库操作栏与 `Ctrl+K`、修复宽屏右舞台无法折叠/拖宽（支持双边拖拽+双击复位+`36px` 展开轨+``Ctrl+` `` 专注画布）、大屏 `⚙` 切换为顶栏下整页 Settings（左 188px 竖排 6 项导航零折行，窄栏单行横滑）、可关闭紧凑错误条附就地修复按钮；**BUG-6 双层分流**：便携/秋叶包默认零报错「一键外部附着接入（共用模型 · 连 `:8188`）」，可选两步显式人工授权冷启（`/api/env/enroll/{prepare,claim,confirm}` 写入 `operator_enrolled` v2 SHA-256 凭据，裸 HTTP `/api/env/apply` 拦截零削弱）。
  - **无蜘蛛网 OKLCH 积木与双态**：保留 Scratch 竖向凸榫几何与七色槽口（翡翠绿 `⬡ 512/64`），块体降饱和为中性卡片 + 12% OKLCH 底染 + 3px 左色条 + 紧凑折叠（`1440×900` 一屏可见 8/8 块）+ 就地红线一键修复；新增简易/积木双态、`global`/`aux_pane` 独立 `localStorage` 持久化、3 步可跳过 Coach Mark、空画布 3 起步卡与出图状态机主按钮。
  - **双轨盲审与 Wave 1.1 连续缩放/萌新教学闭环（`v0.4.2-wave1-ui.1` → `v0.4.2-wave1-ui.2`）**：Priority+ 44px 单行顶栏、780–1019px 积木箱抽屉、诊断中性化与 5 步教学（87 套件 577 单测 PASS）。
- [x] **Wave 2 视图拆石、样式减法与跨仓联调闭环（`v0.4.3-wave2-ux` · `4f35c4d`）**（2026-12-20）
  - **巨石拆分与 CSS 减法**：`EnvironmentSetupDrawer`（`2,497 → 256L`）、`ScratchBlockCard`（`1,969 → 667L`）、`ComfyScratchWorkbench`（`1,113 → 547L`）全部拆至 `<= 721L`；内联 `COMFY_SCRATCH_BASE_CSS` 实测 **`139,772 B <= 143,283 B`**（余量 `3,511 B`），唯一暗色入口 `shell.ts:5`，保留精确 **`65`** 处含空格 `corner-shape: round`（无空格 `0`）。
  - **体验与安全加固**：高隔离 `staticColdStartOnly` 默认 `false`（开启拦截 `/api/env/enroll/*` 返回 `403`）；简易中文默认词与本地雨窗/天台 SVG 待机图、`底座/部署` 3→20 款精选与 `已有整合包` 3 步卡、折叠积木去噪；P1 清零浅色控件对比度（`.cs-ref-preview-meta` `~5.7:1` / `.cs-tag-chip-weight` `#854900` / `.cs-well-btn--paint` `#19588e`）、Bunko `.csrecipe.json` 活体导入同步 Shot 标题 + 反转义 `(askzy)` + ControlNet 折叠摘要附控图文件名（20 节点零红线）、暗色 Env 激活导航 `8.81:1` 柔蓝灰及 3 卡底栏 `0.00px` 齐平。
  - **Windows 11 双轨终审 PASS**：`npm.cmd run check` **`88/88` 套件 `596` 通过 / `2` 条件跳过 + 3 端构建 + `verify:bundle` + `postbuild 5/5`** 全绿，真机浏览器定向抽验全绿。

- [x] **Wave 2.5 `A+D` 门禁补盲与 `aux_pane` 安全区加固（`v0.4.4` · `train/wave2.5-a`）**（2026-12-20）
  - **`A3` / `D2` / `D3`**：`open_comfy_scratch` `aux_pane` 声明 `hideFloatingComposer: true` + `--cs-safe-bottom`；`stage.ts` 过渡补齐与 `wave2-ux.test.ts` 静态 CSS 扫描；外部 `.csrecipe.json` 导入刷新活跃 Shot 标题双锁（88 套件 597 单测 PASS）。
- [x] **Wave 2.5 C Store 减债、CSS 瘦身棘轮与 5 步真动作教学（`v0.4.5` · `train/wave2.5-c`）**（2026-12-21）：5 座千行模块拆 25 文件（`<=781L`、`0` 循环依赖）、`COMFY_SCRATCH_BASE_CSS` 降至 `134,737 B`、5 步真动作教学，89 套件 606 单测 + 6 视口 PASS。
- [x] **Wave 3.5 官方通用模板扩编、洗画风互通与 6 视口真机回归（`v0.4.6` · `train/wave3.5-a`）**（2026-12-30）：新增 `style_wash_low_denoise`、`minimax_h3_anime_slider_high/low` 官方模板与 Anima 禁叠双角色 LoRA 底层红线（0 BLOCK/WARN），Colab 持久化目录与交互保活，`134,737 B` CSS 零增长，6 视口 PASS。
- [x] **v0.4.7 零白名单本地冷启人工确认闭环（DSH / AGY / Standalone / 外接 Agent 全入口）**（2026-12-30）
  - **零文件哈希白名单治本**：`annotateDistroCandidatesTrust` 面对 `host_static_config` / `os_registered_distro` 下含未登记 `custom_nodes`（如官方自带 `websocket_image_save.py`）或未来 ComfyUI 升级 `main.py` 漂移时，不再误标 `coldStartTrusted: true`，直接引导走内置两步显式人工确认卡片；`bindDiscoveredDistro` / `applyManualEnvironmentPaths` / 顶栏错误条遇到 `E_ENV_UNTRUSTED_ENTRYPOINT` 自动切至 `existing` 页签打开确认单（**`+0 B` CSS，严守 `134,737 B`**）；同步修复 `scanLocalComfyDistributions` 继承 `configuredPythonExecPath`（真 CUDA `comfy-cuda-venv`）、AGY `local-studio-server` 透传 `.dsh` 及 `comfy_env_setup` 暴露外接 Agent 信任状态。
  - **真机与全门禁 PASS**：`npm.cmd run check` **91/91 套件 + 三端构建 + `postbuild 5/5`** 全绿，本地真实 ComfyUI + `comfy-cuda-venv`（CUDA `2.11.0+cu128`）隔离端到端实测 PASS。
- [x] **v0.4.8 全仓默认零暴露与公开仓安全加固（8 件套基线）**（2026-12-30）
  - 移除内置非通用试验预设并保留通用 Anima 双角色 LoRA 静态护栏；全面清除个人盘符/用户名/云盘目录与机型指纹硬编码，全部路径改走 `CLI > 环境变量（COMFY_INSTALL_DIR/COMFY_SHARED_DIR/COMFY_PYTHON_EXEC/COMFY_EXTRA_RO_MODELS_DIR）> UI 选择器`；修复 `host-foundation.ts` 非持久化模式误读宿主覆盖配置；新增源码与构建产物隐私红线单测（`92/92` 套件 + `postbuild 6/6` + `release:pack` 7 件套全绿、`COMFY_SCRATCH_BASE_CSS` 保持 `134,737 B`）。

## 当前指针
- **最新完成**：**`v0.4.8`（全仓默认零暴露、通用预设净化、环境变量解耦与公开发行包重签）**，双轨验证 PASS 并同步 AGY + DSH 宿主。
- **诚实边界**：尚未在真机桌面端 Krita 打开 `.psd` 做人工重存实测，也未在真机 `:8188` 执行真实模型联网下载或 `>=24 GiB` `Wan 14B` 推理。
