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
- [x] **R1-V3** 终审残余缺陷彻底清零（基线 `16107dd`，4 P0 + 7 P1 + 1 P2 全 12 项闭环：`PinnedTunnelHttpsAgent` 绑定 `CONNECT` TLS 隧道与 `https:` 代理加密认证、宿主私有 `frozen_inputs` 隔离 `--input-directory` + 零静默回退 + 外部非托管 `POST /upload/image`、`QueueScheduler` 四态提交与 `/queue`+`/history` 终态对账/受管重启栅栏、`ProcessManager` 单转换互斥锁与 `spawn` 前同步重检、`readFileWithinRealRoot` `O_NOFOLLOW`+双向目录链 `lstat` 三明治、`importDatasetImages` 会话单调序号与同步容量截断、`allowCrossOriginRedirect: false` + 分块 `PUT` 零元数据头、不确定创建态 `by-key` 轮询/取消、`WriteStream` 全生命周期错误监听、跨模块 `CommittedWeightRecord` 权重注册表防错挂及五格式光栅像素/结构深度嗅探；冷态删 `dist` 后 `npm run check` 14 套件 76 测试全绿）

## 当前指针

- **最新完成**：`R1-V3 终审残余缺陷彻底清零`（全部 12 项问题闭环 + 端到端对抗回归补齐 + 冷态 `rm -rf dist && npm run check` 14 套件 76 测试一次全绿）
- **下一单**：`R1-V4`（Codex 只读终态复核 `16107dd..<HEAD>` 及全量 `R1-01`～`R1-21` `CLOSED` 核验）
