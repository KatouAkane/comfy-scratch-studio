# PROGRESS — `dsh-plugin-comfy-scratch`

> 交接铁律：新会话先读 `PROJECT_RULES.md` + 本文件；每完成一单跑绿 `npm run check` 后原子提交并更新状态。

## 里程碑总览

- [x] **T000** 宿主实测勘探与架构/视觉契约冻结（`Carbon High`）— 已冻结 `ARCHITECTURE.md` / `DESIGN_TOKENS.md` / `PROJECT_RULES.md §6`
- [x] **T001** 双面工程脚手架、`shared/types.ts` 与 RX 9070 XT 16G 高保真仿真器（`Orchestrator` / `Neon High`）— 已交付双面构建与纯度校验门禁、`src/shared/*` 冻结契约及 `src/simulator/` 仿真器
- [x] **T002** 双架构（Krea 2 / Illustrious）编译器 + 三条崩溃红线静态拦截引擎（`Carbon High`）— 已交付 `src/compiler/*` 确定性编译器、AST 前置 + `comfyPrompt` 后置双重静态拦截及仿真器真出图回归测试
- [x] **T003** Host 进程按需冷启、串行队列、10min 静默死锁 8s 重启 Watchdog、Auto-Purge 与闲时队列（`Carbon High`）— 已交付 `src/host/{comfy-client,process-manager,watchdog,queue-scheduler}.ts` 并接入 `src/host/index.ts` 与仿真器故障注入回归测试
- [x] **T004** React 现代类 Scratch SVG 积木画布（七色统一模块与翡翠绿统一 VAE 槽口 + 双快捷预设）（`Neon XHigh` + 浏览器视觉验收）— 已交付 `src/client/{store,scratch,styles,index}` 双槽位画布、架构/类型磁吸防呆与抖动气泡、双快捷预设 + 三档安全预设、撤销重做栈及亮/暗色浏览器验收零报错通过
- [ ] **T005** 右侧停靠舞台 + Pop-out 独立预览窗 + DeepSeek Agent Tools 双向联调（`Neon High` + 浏览器视觉验收）
- [ ] **T006** 多源搜 LoRA（代理前置探测提醒 + 国内源切换 + 封面人工确认 `.safetensors` 下载）（`Neon High`）
- [ ] **T007** 云端 `ai-toolkit` 优先炼丹闭环（图集网格筛选 + 费用/页文件风险审批单 + 自动落盘验收）（`Neon High`）
- [ ] **R1** 全仓异构红队只读盲审与 P0/P1 清零收官（Codex `AUDIT`: `GPT-6.2 Astra + 高` → `Neon High` 修复）

## 当前指针

- **最新完成**：`T004`（`src/client/{store,scratch,styles,index}`：React 现代类 Scratch SVG 积木画布、七色模块与翡翠绿统一 `⬡ VAE 512/64` 六角槽口、架构/类型磁吸校验与不兼容抖动提示、双快捷风格预设 + 三档硬件安全预设 + Danbooru 标签胶囊 + 撤销重做栈，接入双槽位并通过亮/暗色与 460px 右栏浏览器视觉验收）
- **下一单**：`T005`（右侧停靠舞台 + Pop-out 独立预览窗 + DeepSeek Agent Tools 双向联调）
