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
  - **双轨盲审与 Wave 1.1 连续缩放/萌新教学闭环（`v0.4.2-wave1-ui.1` → `v0.4.2-wave1-ui.2`）**：修复 P1-01/P2-02 与实机反馈 4 大痛点——① 顶栏 Priority+ 同源分组（`340→1440px` 9 档宽度严格 `44px` 单行、0 重叠、0 裁切、0 丢失入口）；② 根治 `780–1019px` 积木箱 `240px` 裁切黑洞（改为舒适双栏 + 满高滑出抽屉，21 块积木完整可见）并去重 `aux_pane` 重复提示词框；③ 分镜栏去重并归并「分镜工具 ▾」零截断；④ 底部 `RX 9070 XT` 告警 UI 中性化并仅 BLOCK 默认展开，简易模式加入中文场景一键示例 + 显性「带讲解学拼积木」、5 步互动教学与 5 关实战练习。`npm.cmd run check`（87 套件 577 单测 + 3 端构建 + postbuild 5/5，内联 CSS `143,283 B`）与 9 档宽度真机浏览器几何防碰撞验屏全部 PASS。

## 当前指针
- **最新完成**：**`v0.4.2-wave1-ui.2`（Wave 1.1 9 档连续缩放防重叠、积木箱防黑洞、诊断中性化与萌新互动教学闭环）**，双轨终审 PASS 并完成 AGY + DSH 双宿主同步。
- **诚实边界**：尚未在真机桌面端 Krita 打开 `.psd` 做人工重存实测，也未在 `>=24 GiB` GPU 实跑 `Wan 14B` 权重。
