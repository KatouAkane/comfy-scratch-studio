# PROJECT_RULES — `dsh-plugin-comfy-scratch` 项目宪法（v0.4 · Wave Plus W2 契约冻结）

> 本文件记录 `dsh-plugin-comfy-scratch` 的**不可违背工程铁律与硬件实测红线**（仓库源码遵循根目录 `PolyForm Noncommercial License 1.0.0`，第三方洁净室依赖与创作者产出豁免见 `THIRD_PARTY_NOTICES.md`）。每轮 `CURRENT_TASK.md` 与 `REVIEW.md` 均须强制继承本清单。

---

## 1. 目标实机基线（不可假设为 N 卡或默认目录）

- **宿主**：DeepSeek Harness (`dsh`)，Web GUI 端口**每次会话动态变化**（如 `127.0.0.1:4690`），**严禁任何代码硬编码 `3080` 或固定端口**；前端一律使用相对路径 / `window.location.origin` / `dsh` 上下文路由。
- **本机实机基线与云端算力**：本机实机为 **Windows 11 + NVIDIA GeForce RTX 5070 Laptop GPU（8GB VRAM，Blackwell `sm_120`）**，云端重算力主力为 **Ultra Colab `L4 (24GB)` / `A100 (80GB)`**。
- **多显卡兼容护栏与仿真基线**：以 **AMD Radeon RX 9070 XT 16G（`15.92GB` 可用显存，`gfx1201` Navi 48，32GB RAM / 8.7GB 紧页文件）** 及内置 **32 卡物理矩阵** 作为跨卡防爆显存/防死锁护栏与零显存高保真仿真基线。
- **ComfyUI 环境**：ComfyUI Desktop standalone `v0.42.1`（`win-amd`，Python 3.13.12，`torch 2.12.0+rocm7.14.0`），API 默认 `http://127.0.0.1:8188`，后端与共享目录分离：
  - 后端：`<COMFY_ROOT>`（须可配置，严禁写死个人磁盘路径）
  - 共享资产：`<COMFY_SHARED>`（models/input/output，**严禁写死在 ComfyUI 源码目录下**）
  - 已验证启动参数：`--disable-dynamic-vram --disable-smart-memory`
- **双主力模型架构**：
  - **Krea 2 Turbo**：`krea2_turbo_fp8_scaled.safetensors` (12.53GB) + `qwen3vl_4b_fp8_scaled.safetensors` (4.9GB) + `qwen_image_vae.safetensors` (241MB) — `17.43GB > 15.92GB`，必然存在组件换出。
  - **Illustrious**：SDXL 架构（Danbooru 标签体系，与 Krea 2 自然语言及采样参数自动路由隔离）。

---

## 2. 多显卡通用防爆与 RX 9070 XT 16G 三条崩溃红线（编译器必须静态拦截）

1. **`VAEDecodeTiled` 锁死 `tile_size = 512, overlap = 64`**：严禁允许下调至 `256/48`（必发 HIP 静默死锁且 `/interrupt` 无效）。
2. **禁止隐式插入第二个 KSampler**：`保底档`与`中档`强制单遍采样；高清放大默认走**后期纯像素放大（无第二 KSampler）**；`高档`或手动添加第二 KSampler 必须显式标黄告警（会掉速至 `25~32 s/it` 并有偶发死锁风险）。
3. **Krea 2 Turbo `cfg` 锁死 `1.0` + 遮罩重绘护栏**：Krea 2 Turbo 默认锁定 `cfg = 1.0`（`cfg > 1` 速度减半）；检测到 `cfg > 1` 且大遮罩局部重绘时**静态阻断**。

### 三档实测安全预设（内置于橙色档位积木）
- **高档（质量优先）**：单遍 `1920×1080`，12 步，`cfg = 1.0`，`tile 512/64`（实测约 6.5~7 分钟）
- **中档（稳定优先，默认）**：单遍 `1536×864`，12 步，`cfg = 1.0`，`tile 512/64`（实测约 1.9 s/it）
- **保底档（绝不崩）**：单遍 `1280×720`，12 步，`cfg = 1.0` + 后期纯像素放大（无第二 KSampler）

---

## 3. 进程托管、静默死锁 Watchdog 与“电脑解放套件”

1. **严格串行队列（`concurrency = 1`）**：由 Host 插件维护队列，同一时间只向 ComfyUI 提交 1 个任务，禁止堆叠后端队列。
2. **静默死锁 Watchdog（只重启不重排）**：
   - 运行态日志与 WS 步进心跳静默超过阈值（默认 **10 分钟**，可配置）即判定为 HIP/VAE 死锁（不依赖无效的 `/interrupt`）。
   - 恢复流程：强杀 ComfyUI 后端 Python 进程 → 使用已验证参数重启（约 8 秒恢复）→ **严格禁止自动重排相同 Seed**（同 Seed 会在同一步再次死锁），仅在 UI 通知并提供「换新 Seed 降档重试」按钮。
3. **电脑解放（低打扰）机制**：
   - **按需冷启**：平时拼积木/搜 LoRA/聊天不启动 ComfyUI（0 显存/内存占用）。
   - **Auto-Purge 显存/内存释放**：出图完成（或空闲超阈值）自动调用 `POST /free` 卸载模型与释放缓存。
   - **Windows 低优先级**：后台模式支持将 ComfyUI 进程优先级设为 `BelowNormal`，配合「离开电脑 · 闲时队列」错峰跑高档 1080p。

---

## 4. 交互与安全红线（LoRA / 炼丹 / UI）

1. **严禁静默下载、严禁静默出图**：
   - 联网找到候选 LoRA 后，必须先展示**封面图 + 底座标签 + 触发词 + 大小**，经用户确认后才下载；
   - **仅允许下载 `.safetensors` 格式**（严禁 `.ckpt` / `.pt` / `.pickle`）；
   - 访问 Civitai / HuggingFace 前执行快速连通性探测，**需开代理时必须提前明确提醒**，并提供“仅搜国内源（ModelScope / LiblibAI）”一键切换。
2. **模式切换**：顶部提供「自动直出 ↔ 先审积木再跑」切换；但下载线上 LoRA 与启动炼丹**不受自动模式豁免，始终需人工确认**。
3. **炼丹闭环（云端优先 + 本地预留）**：
   - 图集支持本地拖入 + AI 联网搜图/合成多角度参考图（目标 20~40 张高质量图），必须经人工筛选网格确认；
   - 审批单必须明示目标底座、预计耗时、云端预估费用（以及若选本地时的多卡显存与页文件风险预检）；
   - 云端训练（优先 `ai-toolkit` 生态适配）完成后自动下载 `.safetensors` 至 `ComfyUI-Shared` 对应目录并本地出验收图。
4. **React 现代类 Scratch 积木 + 独立预览窗**：
   - 按 ComfyUI 模块统一配色与统一类型槽口（例如 VAE 统一翡翠绿与统一槽口）；架构/类型不兼容时槽口拒绝吸附或高亮提示；
   - 预览舞台支持右侧停靠与一键 **Pop-out 独立窗口**。

---

## 5. 无 ComfyUI 开发验证基线

- 必须内置 **多卡零显存高保真仿真器（以 RX 9070 XT 16G 为红线基准，覆盖 RTX 5070 8GB 等 32 卡物理矩阵 + Krea 2 / Illustrious）**（支持模拟 `/system_stats`、`/object_info`、`/prompt`、`/queue`、`/free`、WS 去噪帧、静默死锁注入、HIP 错误注入、以及导入实机 `env_snapshot.json`）。
- 每轮交付必须通过：**代码轨**（`tsc --noEmit` + `vitest` 含三条红线与死锁回归测试 + `build`）+（凡涉前端）**视觉轨**（真实浏览器加载并截图检查 UI 与交互）。

---

## 6. 本机 `dsh` 宿主接口实测约束（`T000` 实读源码冻结）

1. **宿主与运行时真实版本基线**：
   - 桌面端壳：`<DSH_INSTALL_DIR>`（`dsh-desktop-next`），主窗口运行于自定义协议 **`dsh-app://app/index.html`**（非 `http:` origin），内置 WebServer 配置为 `host: "127.0.0.1", port: 0`（每次启动随机端口）。
   - 核心包：`@deepseek-ai/dsh`、`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、React `18.3.1`（位于 `<DSH_HOME>\profiles\node_modules\...`）；活动 Profile 为 `<DSH_HOME>\profiles\desktop`。
   - 所有开发与门禁验收必须支持在无外部 ComfyUI 目录下由内置 **多卡零显存高保真仿真器（RX 9070 XT 16G 仿真基准 + 32 卡矩阵）** 100% 跑通。
2. **单包双面与根行同名铁律（`dsh-client-modules`）**：
   - `cordis.patch.yml` 插入行的 `name` **必须精确等于裸包名 `'dsh-plugin-comfy-scratch'`**（子路径 specifier 无法挂载浏览器 `./client` 半片）。
   - `dist/client.js` 必须打包为 `window.__ModuleLoader__.load({ id: "dsh-plugin-comfy-scratch", factory: (require) => ... })` 懒加载 CJS 格式；`react`、`react-dom`、`react/jsx-runtime`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-slots` 必须作为宿主平台 external 由 `require(...)` 解析，严禁重复打入 bundle；CSS 注入必须在 `factory` / `ctx.effect` 内完成并随卸载清理。
3. **Host 路由鉴权、SSE 实时流与 Agent Tools 硬约束**：
   - HTTP/SSE 统一通过 `ctx.webServer.register({ kind: 'prefix', path: '/comfy-scratch', handler })` 挂载；**`WebServer` 不替插件做鉴权**，handler 首行必须执行 `ctx.connection.requestRejection({ headers: req.headers })` 拒绝未授权请求，并对写操作执行双轨防跨站校验（存在 `sec-fetch-site` 时严格仅放行单值 `'same-origin'` 或 `'none'`；旧版 DSH 桌面壳 `forwardWebRequest` 或纯 HTTP 局域网缺失 `sec-fetch-site` 时要求单值 `x-comfy-scratch-client: 1` 且若带 `origin` 必须与 `host` 严格同源）。
   - 因 Electron `dsh-app://app` 通过 `forwardWebRequest` 原生转发相对路径 HTTP/流式响应且自动附带渲染器令牌（而裸 `new WebSocket` 在 `dsh-app:` 或关闭浏览器访问时会失败/403），Client 一律使用相对路径 `comfy-scratch/api/...` + **SSE (`GET /comfy-scratch/api/events`, `Cache-Control: no-store, no-transform`)** 作为主推送通道。
   - 热配置统一使用 `@deepseek-ai/schemastery` 的 `.volatile()`（敏感密钥加 `.role('secret')`）；Agent Tools 统一通过 `@deepseek-ai/dsh-tools` 的 `defineTool` 注册，返回符合 `output.schema` 的纯 JSON 并遵守 `exec.signal` 取消。
4. **Client 槽位、主题变量与独立预览窗硬约束**：
   - 同时注册右侧会话伴随栏（`ctx.sidebarRightTabs.register` + `sidebar.right.pane.tab` keyed slot，启用 `keepMounted: true`）与左侧宽屏面板（`sidebar.panellist` + `main` keyed slot），并对 `betterSidebar` 做可选软注入（`ctx.inject(['betterSidebar'], ...)`）。
   - 暗色模式唯一权威选择器为 **`body[data-ds-dark-theme]`**，颜色/圆角/阴影优先复用 `--dsw-alias-*` 与 `--dsw-elevation-*`；凡正圆或胶囊圆角（`999px` / `50%`）必须配对 `corner-shape: round` 以防全局 `superellipse(1.5)` 压扁变形。
   - 独立预览舞台采用**方案 B（零额外端口）**：桌面端优先复用 `dsh` 原生 `dockkit` 自由悬浮窗（`ctx.sidebarRight.float` / 窗口内画中画 Stage）+ 全屏切换；`dsh web` 模式或桌面端已开启宿主官方「浏览器访问」时，复用 `ctx.connection` 官方 `BrowserAuth` 鉴权打开 `/comfy-scratch/stage` 独立窗口，严禁插件私开旁路监听端口。
