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

## 当前指针
- **最新完成**：**`v0.4.1-w2`（`Wave Plus W1+W2 · G15/G18/G20/G23` + Windows 11 双轨终审封版）**，AGY + DSH 双宿主同步。
- **诚实边界**：尚未在真机桌面端 Krita 打开 `.psd` 做人工重存实测，也未在 `>=24 GiB` GPU 实跑 `Wan 14B` 权重。
