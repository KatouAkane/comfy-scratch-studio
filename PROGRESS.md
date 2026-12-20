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
- [x] **Wave 2.5 C Store 减债、CSS 瘦身棘轮与 5 步真动作教学（`v0.4.5` · `train/wave2.5-c`）**（2026-12-21）
  - **Store 减债与零环拆分**：5 座千行模块（`workspace-store` `2,309→631L`、`studio-store` `1,878→420L`、`gallery-store` `1,344→565L`、`workspace-ops` `1,321→595L`、`environment-store` `1,292→666L`）拆为 25 文件（新模块均 `<=781L`，`0` 运行时循环依赖，`0` 字段遮蔽，`index.ts` 保留全部 85 导出，Host/Compiler/Simulator/Adapters 零改动）。
  - **CSS 死规则清扫与 5 步真动作教学**：移除 25 处零引用死类名与重复声明，`COMFY_SCRATCH_BASE_CSS` 降至 **`134,737 B <= 135,000 B`**（距 `143,283 B` 硬顶余 `8,546 B`，唯一 `data-ds-dark-theme = 1`，`61/61` 完整 `corner-shape: round`）；升级 5 步真实动作判定教学（实时绿勾、非阻塞跳步/稍后退出、JSON 持久恢复 + 旧 `'1'` 兼容与重开重置）。
  - **Windows 11 双轨终审与外科微修 PASS**：`npm.cmd run check` **`89/89` 套件 `606` 通过 / `2` 环境条件跳过 + 3 端构建 + `verify:bundle` + `postbuild 5/5`** 全绿；真机浏览器 6 视口×双主题零溢出（原 340px `.cs-lessons` `402px` 清零，Light 对比度 `>=5.78:1` / Dark `>=7.45:1`，分割条 `384→444→384`，`0` 报错/外网），顺手修复已展开 `.cs-lessons` 下第 5 步亮勾、`.cs-coach-panel` 层级压盖及 `fixGuardrails()` 残留手动 BLOCK 提示。

## 当前指针
- **最新完成**：**`v0.4.5`（`train/wave2.5-c` · Wave 2.5 全生态封板：Store 减债拆分、`134,737 B` CSS 棘轮、5 步真动作教学）**，双轨终审 PASS 并同步 AGY + DSH 宿主。
- **诚实边界**：尚未在真机桌面端 Krita 打开 `.psd` 做人工重存实测，也未在真机 `:8188` 执行真实模型联网下载或 `>=24 GiB` `Wan 14B` 推理。
