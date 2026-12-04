# PROGRESS — `dsh-plugin-comfy-scratch`

> 交接铁律：新会话先读 `PROJECT_RULES.md` + 本文件；每完成一单跑绿 `npm run check` 后原子提交并更新状态。

## 里程碑总览

- [x] **T000** 宿主实测勘探与架构/视觉契约冻结（`Carbon High`）— 已冻结 `ARCHITECTURE.md` / `DESIGN_TOKENS.md` / `PROJECT_RULES.md §6`
- [x] **T001** 双面工程脚手架、`shared/types.ts` 与 RX 9070 XT 16G 高保真仿真器（`Orchestrator` / `Neon High`）— 已交付双面构建与纯度校验门禁、`src/shared/*` 冻结契约及 `src/simulator/` 仿真器
- [x] **T002** 双架构（Krea 2 / Illustrious）编译器 + 三条崩溃红线静态拦截引擎（`Carbon High`）— 已交付 `src/compiler/*` 确定性编译器、AST 前置 + `comfyPrompt` 后置双重静态拦截及仿真器真出图回归测试
- [x] **T003** Host 进程按需冷启、串行队列、10min 静默死锁 8s 重启 Watchdog、Auto-Purge 与闲时队列（`Carbon High`）— 已交付 `src/host/{comfy-client,process-manager,watchdog,queue-scheduler}.ts` 并接入 `src/host/index.ts` 与仿真器故障注入回归测试
- [x] **T004** React 现代类 Scratch SVG 积木画布（七色统一模块与翡翠绿统一 VAE 槽口 + 双快捷预设）（`Neon XHigh` + 浏览器视觉验收）— 已交付 `src/client/{store,scratch,styles,index}` 双槽位画布、架构/类型磁吸防呆与抖动气泡、双快捷预设 + 三档安全预设、撤销重做栈及亮/暗色浏览器验收零报错通过
- [x] **T005** 右侧停靠舞台 + Pop-out 独立预览窗 + DeepSeek Agent Tools 双向联调（`Neon XHigh` + 浏览器视觉验收）— 已交付 `src/client/stage/*`（实时去噪舞台、方案 B 零端口原生浮窗/宿主 BrowserAuth `/comfy-scratch/stage`、静默死锁换新 Seed 降档重试条、聊天流 `tool.call.toolview` 卡片）与 `src/host/{tools,stage-page}.ts`（6 个 Agent Tools 注册与安全门禁），并通过亮/暗色与仿真器真出图联调验收
- [x] **T006** 多源搜 LoRA（代理前置探测提醒 + 国内源切换 + 封面人工确认 `.safetensors` 下载）（`Neon XHigh` + 浏览器视觉验收）— 已交付 `src/host/lora-hub.ts`（1500ms 代理前置探测提醒、HTTP 代理隧道、ModelScope/LiblibAI/Civitai/HuggingFace 适配、加密人工确认票据、`.safetensors` 扩展名+二进制头部+SHA-256 白名单校验与 `.part -> rename` 原子落盘 `ComfyUI-Shared` 回挂画布）、`src/simulator/lora-hub-simulator.ts` 与 `src/client/drawers/LoraSearchDrawer.tsx`，接入 `comfy_lora_search` 工具与工作台，通过 47 项单测与亮/暗色 + 460px 右栏浏览器验收
- [x] **T007** 云端 `ai-toolkit` 优先炼丹闭环（图集网格筛选 + 费用/页文件风险审批单 + 自动落盘验收）（`Neon XHigh` + 浏览器视觉验收）— 已交付 `src/host/trainer-hub.ts`（多源图集导入与 Caption 校对、`ostris/ai-toolkit` YAML 适配与费用明细预估、RX 9070 XT 15.92GB 显存 + 8.7GB 页文件高危风险预检、不受 `auto_run` 豁免的加密人工审批单、`.safetensors` 头部与 SHA-256 校验原子落盘 `ComfyUI-Shared` 及一键生成含触发词验收画布）、`src/simulator/trainer-cloud-simulator.ts` 与 `src/client/drawers/TrainingStudioDrawer.tsx`，接入 `comfy_train_prepare`、工作台与 `ToolViewCard`，通过 55 项单测与亮/暗色 + 460px 右栏浏览器验收
- [x] **R1** 全仓异构红队只读盲审返工清零（基线 `fbcb67d` → `0b57768`，R1-01～R1-21 首轮返工）
- [x] **R1-V2** 增量复审收官清零（基线 `0b57768` → `16107dd`，18 项返工）
- [x] **R1-V3** 终审残余缺陷彻底清零（基线 `16107dd` → `c798ba4`，12 项返工）
- [x] **R1-V4** 终态复核残余 8 项彻底清零（基线 `c798ba4` → `9209236`，3 P0 + 4 P1 + 1 P2 全闭环）
- [x] **R1-V5** 只读终审残余 7 项彻底清零（基线 `9209236` → `36463d0`，3 P0 + 4 P1 闭环）
- [x] **R1-V6** 只读终审残余 9 项彻底清零（基线 `36463d0` → `eb882a4`，1 P0 + 7 P1 + 1 P2 闭环）
- [x] **R1-V7 & R1-V7-FIX** 红队终审收官与最后 6 项彻底清零（`eb882a4` → `b0ff2da`，`GPT-6.2 Astra` 施工 + `Carbon High` 独立双轨盲审通过，**`R1-01`～`R1-21` 全量 21/21 `CLOSED`**）
- [x] **T008-A** 交付级 `README.md`、`npm pack` 产物核验与本机 `DSH NEXT` 安全可逆挂载/回滚脚本（已交付 `scripts/dsh-profile-mount.mjs` + `tests/dsh-profile-mount.test.ts`，自动识别 DSH 内置运行时、运行态 `DSH NEXT.exe` 防冲突拦截、SHA-256 基线快照备份、无 `E:` 盘自适应仿真器存储目录及一键无损卸载/逐字节回滚；冷态 `npm run check` 15 套件 79 测试全绿）

## 当前指针

- **最新完成**：`T008-A 交付文档与本机 DSH NEXT 安全可逆挂载/回滚工具就绪`（未改动真实 `.dsh` 目录，已通过只读 `dsh:status` 与干跑预检）
- **最后一步（`T008-B`）**：回到电脑旁执行 `npm run dsh:mount` → 打开 **DSH NEXT** 桌面端实聊验收 6 个 Agent Tools 与双入口工作台（随时可 `npm run dsh:unmount` 无损卸载）
