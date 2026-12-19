# `dsh-plugin-comfy-scratch` 架构与核心契约冻结（T000）

> 状态：**FROZEN v1.0（基于本机 `@deepseek-ai/dsh@0.2.2-rc.3` + `dsh-desktop-next@2.0.23-next` 实读源码验证）**
> 适用范围：`T001`–`T007` 全部业务编码、单测、高保真仿真器与红队盲审（`R1`）唯一上游真源。
> **硬件基线校准说明**：本机实机基线为 **Windows 11 + RTX 5070 Laptop 8GB VRAM**，云端主力为 **Ultra Colab L4 / A100**；下文中 `RX 9070 XT 16G` 与 32 卡物理矩阵定位为多显卡兼容防死锁护栏与零显存仿真基线。

---

## 1. 本机 `dsh` 宿主勘探事实基线（Zero-Guesswork Ground Truth）

### 1.1 本机环境与参考插件清单
| 维度 | 实测路径 / 版本 | 关键工程事实 |
| :--- | :--- | :--- |
| Desktop 宿主壳 | `D:\Users\lenovo\AppData\Local\Programs\DSH NEXT` (`dsh-desktop-next@2.0.23-next`) | Electron 渲染进程运行于自定义协议 `dsh-app://app/index.html`（**非 `http:` origin**） |
| Harness 核心 SDK | `C:\Users\lenovo\.dsh\profiles\node_modules\dsh-desktop-next\node_modules\@deepseek-ai\*` | `@deepseek-ai/dsh@0.2.2-rc.3`、`@deepseek-ai/cordis@4.1.0`、`@deepseek-ai/schemastery@3.19.0`、React `18.3.1` |
| 内置运行时 | `C:\Users\lenovo\.dsh\dsh-runtimes\dsh-next-primary-runtime` | Node `24.21.0`、pnpm `11.28.5`、Python `3.12.14`（开发机全局 Node 为 `v26.13.1`） |
| 活动 Profile | `C:\Users\lenovo\.dsh\profiles\desktop` | `package.json` (`dsh.profile.bundles`) + `cordis.patch.yml` + `desktop-next.runtime.patch.json` (`port: 0`) |
| 已安装参考插件 | `dsh-media-desk@2.7.2`、`agentero-dsh@0.2.0`、`dsh-context@0.88.0`、`dsh-ops@0.5.0`、`dshmarket@1.85.0` | `dsh-better-sidebar@0.33.0` 仅存在于 `.dsh-market` 索引缓存而**未安装**；`dsh-media-desk` 示范了原生左栏 + 可选 `betterSidebar` 软注入双兼容模式 |
| 开发机 ComfyUI 状态 | 本机 `E:\Comfy-Desktop` 当前不存在（`False`） | 开发与 CI 验收必须默认通过内置 **RX 9070 XT 高保真仿真器**全链路跑通，实机无缝切换真实后端 |

### 1.2 单包双面（Host + Browser Client）装配契约
依据 `@deepseek-ai/dsh-client-modules` (`src/client/manifest.ts`) 与 `adding-a-settings-card.zh.md` 实测规则：
1. **根行同名铁律**：`dsh-client-modules` **仅在 Loader 条目的 `name` 精确等于裸包名 `dsh-plugin-comfy-scratch` 的那一行上挂载 `./client` 浏览器半片**。因此本插件采用单包双面结构，`cordis.patch.yml` 固定为：
   ```yaml
   - insert:
       - id: comfy-scratch
         name: 'dsh-plugin-comfy-scratch'
   ```
2. **`package.json` 导出与 `dsh` 字段契约**：
   ```json
   {
     "name": "dsh-plugin-comfy-scratch",
     "version": "0.1.0",
     "type": "module",
     "main": "./dist/host/index.js",
     "types": "./dist/host/index.d.ts",
     "exports": {
       ".": { "types": "./dist/host/index.d.ts", "default": "./dist/host/index.js" },
       "./client": { "types": "./dist/client/index.d.ts", "default": "./dist/client.js" },
       "./cordis.patch.yml": "./cordis.patch.yml",
       "./package.json": "./package.json",
       "./locale/*.json": "./locale/*.json"
     },
     "dsh": {
       "bundle": { "patch": "./cordis.patch.yml" },
       "client": {
         "platform": "web",
         "inject": [
           "@deepseek-ai/dsh-client-locale",
           "@deepseek-ai/dsh-client-ui-layout",
           "@deepseek-ai/dsh-client-ui-sidebar",
           "@deepseek-ai/dsh-client-ui-sidebar-right",
           "@deepseek-ai/dsh-client-ui-settings",
           "@deepseek-ai/dsh-client-ui-theme"
         ]
       }
     }
   }
   ```
3. **Client 懒加载 CJS Factory 打包格式**：
   `dist/client.js` 必须输出为 `window.__ModuleLoader__.load({ id: "dsh-plugin-comfy-scratch", factory: (require) => { ... return module.exports; } })`：
   - 严禁把 `react`、`react-dom`、`react/jsx-runtime`、`@deepseek-ai/cordis`、`@deepseek-ai/dsh-client-ui-primitives`、`@deepseek-ai/dsh-client-ui-slots` 打入插件产物，统一通过 `factory(require)` 从宿主 `PLATFORM_MODULES` 同步解析；
   - 所有 `<style id="dsh-comfy-scratch-styles">` 注入必须位于 `factory` 闭包或 `ctx.effect()` 内（并在 dispose 时移除），确保插件启停与 HMR 无残留。

### 1.3 Host 端四大接入面实测契约
1. **Cordis 插件入口与 `Volatile` 热配置（`@deepseek-ai/schemastery`）**：
   - `export const name = 'dsh-plugin-comfy-scratch'`
   - `export const inject = ['webServer', 'connection', 'tools']`（对 `agents` / `settings` 采用 `ctx.get(...)` 可选读取，保证测试最小容器可直接挂载）。
   - `export const Config = z.object({ ... })`：凡需在「设置 → 插件」页免重启实时修改的字段均标注 `.volatile()`，密钥字段（如 `civitaiApiKey`、`hfToken`、`cloudTrainerApiKey`）标注 `.role('secret')`（防前端表单回显泄露）。运行时统一用 `liveValue(v)`（`typeof v?.get === 'function' ? v.get() : v`）读取并监听 `ctx.on('loader/volatile-update', ...)`。
2. **Agent Tools 注册契约（`@deepseek-ai/dsh-tools`）**：
   - 使用 `ctx.effect(() => ctx.tools.register(defineTool({ name, description, parameters, output: { schema, render, presentationMeta }, execute })))`。
   - `execute(args, exec)` 必须返回符合 `output.schema` 的纯无损 JSON（以兼容原生工具执行器与 PTC `run_code` 模式），严禁在 `output.render` 中混入仅供 UI 使用的 HTML/组件标记；必须响应 `exec.signal` 取消。
   - 聊天流工具卡片增强：在 Client 侧通过 `ctx.slots.register({ name: 'tool.call.toolview', key: '<tool_name>' }, ToolCard)` 渲染积木变更摘要与出图缩略图。
3. **HTTP / SSE 路由挂载与强制鉴权栅栏（`@deepseek-ai/dsh-host-webserver` + `@deepseek-ai/dsh-client-connection`）**：
   - 挂载前缀路由：`ctx.effect(() => ctx.webServer.register({ kind: 'prefix', path: '/comfy-scratch', handler }))`。
   - **安全铁律**：`WebServer` 不会替插件路由做鉴权！每次请求进入 `handler` 的第一行必须调用：
     ```ts
     const rejection = ctx.connection.requestRejection({ headers: req.headers });
     if (rejection !== undefined) {
       sendJson(res, rejection, { ok: false, error: 'Unauthorized' });
       return;
     }
     ```
     且对所有 `POST` / `PUT` / `DELETE` 请求执行双轨防跨站栅栏：若携带 `req.headers['sec-fetch-site']` 则必须为单值 `'same-origin'` 或 `'none'`（多值或 `'same-site'` / `'cross-site'` 一律 `403`）；若因原版/旧版 `dsh-desktop` 的 `forwardWebRequest` 剥离或纯 HTTP 局域网非安全上下文省略 `sec-fetch-site`，则强制要求非简单请求头 `x-comfy-scratch-client: 1` 且（若携带 `origin`）`Origin` 与 `Host` 严格同源。
4. **动态端口与 `dsh-app://app` 跨端实时推送契约（关键排雷结论）**：
   - `desktop-next-webserver` 默认 `port: 0`（每次启动随机端口），且 Electron 主窗口地址为 `dsh-app://app/index.html`。
   - 实读 `dsh-desktop-next/lib/web-document-BSg-xuBI.js` 确认：Electron 的 `protocol.handle('dsh-app', forwardWebRequest)` 会将所有相对路径请求（如 `fetch('comfy-scratch/api/...')`、`<img src="comfy-scratch/api/media/...">`、以及流式 `Response`）自动附带 `cookie` 与 `x-dsh-desktop-renderer` 令牌转发至 `http://127.0.0.1:<port>/comfy-scratch/api/...`，且保留流式传输与取消信号（即使 Desktop 默认关闭外部浏览器访问 `ordinaryBrowserEnabled = false` 也 100% 放行！）。
   - 相反，在 `dsh-app://app` 下直接 `new WebSocket('/...')` 会因非 `http/ws` 协议报错，直连 `ws://127.0.0.1:<port>` 在 `ordinaryBrowserEnabled = false` 时会被 `NextWebServer.registerUpgrade` 拦截返回 `403`。
   - **架构定案**：
     - Client 端 HTTP/图片/事件流一律采用文档相对路径 `comfy-scratch/api/...`（或根相对 `/comfy-scratch/api/...`），**零端口硬编码、零 `window.location.origin` 协议假设**。
     - Host → Client 实时推送（队列状态、ComfyUI WS 步进心跳、去噪预览帧、Watchdog 告警、LoRA 下载进度）统一采用 **SSE（`GET /comfy-scratch/api/events`，`Content-Type: text/event-stream`，`Cache-Control: no-store, no-transform`）**，首帧下发完整状态快照（`snapshot` + 单调递增 `seq`），断线重连携带 `Last-Event-ID`（`WebServer` 对 SSE 自动跳过 gzip 压缩并在 dispose 时安全回收连接）。

### 1.4 Client 端双入口槽位与 Pop-out 独立预览窗机制
1. **右侧会话伴随栏（主高频入口：`@deepseek-ai/dsh-client-ui-sidebar-right`）**：
   - Stage 1：`ctx.effect(() => ctx.sidebarRightTabs.register({ id: 'dsh-plugin-comfy-scratch', kind: 'comfy-scratch', keepMounted: true, title: () => t('tabTitle'), guide: [{ id: 'comfy-scratch', order: 45, title: () => t('tabTitle'), description: () => t('guideDesc'), icon: ComfyScratchGuideIcon }] }))`
   - Stage 2：`ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-plugin-comfy-scratch' }, RightDockStudio)))`
   - 支持会话聊天同时在右侧拼积木与盯预览，原生复用 `dockkit` 的 `ctx.sidebarRight.float(tab.id)`（窗口内自由悬浮窗）、`dock(panel.id)`、`split()` 与 `toggleFullscreen()`。
2. **左侧全局宽屏工作台（沉浸模式：`@deepseek-ai/dsh-client-ui-sidebar` + `ui-layout`）+ `betterSidebar` 软兼容**：
   - 注册 `sidebar.panellist`（`id: 'comfy-scratch'`）与 `main` keyed slot（`key: 'comfy-scratch'`），提供双栏宽屏画布（左积木箱+拼装画布 / 右大尺寸预览舞台+LoRA与炼丹抽屉）。
   - 软注入 `ctx.inject(['betterSidebar'], ...)`，若用户日后安装 `dsh-better-sidebar` 自动额外挂载 Tab，未安装时静默跳过。
3. **Pop-out 独立预览窗机制（已拍板方案 B：原生 `float` 优先 + 宿主官方鉴权通道，零额外端口）**：
   - 实读 `dsh-desktop-next/lib/main.js:6167` 确认：Electron 主窗口拦截 `window.open`，对 `http(s):` 调用系统浏览器 `shell.openExternal(url)` 并返回 `{ action: 'deny' }`，对 `dsh-app:` 直接丢弃；同时 `dsh-desktop-next/lib/webserver.js:44` 在关闭「允许浏览器访问」时拒绝外部浏览器直连主 WebServer。
   - **冻结定案（零旁路端口、100% 复用宿主安全边界）**：
     - **桌面端默认（单屏丝滑体验）**：优先复用 `dsh` 原生 `dockkit` 自由悬浮窗（`ctx.sidebarRight.float(tab.id)` / 窗口内可拖拽缩放画中画悬浮 Stage）+ 全屏切换，0ms 响应、不乱弹外部浏览器、亮暗色主题 100% 同步。
     - **跨显示器 OS 级独立浏览器窗口（Pop-out）**：
       - 在 `dsh web` 浏览器模式下：直接 `window.open('/comfy-scratch/stage', 'dsh-comfy-stage', 'popup=yes,width=960,height=640')` 打开同源独立小窗，经 SSE + `BroadcastChannel` 实时同步；
       - 在 `DSH NEXT` 桌面端下：**绝不自建额外 HTTP 伴生端口**；若用户已在 DSH 设置开启官方「浏览器访问（Browser Access）」，则通过宿主官方 `ctx.connection.authenticatedUrl(...)` 打开受 `BrowserAuth` 保护的 `/comfy-scratch/stage` 独立窗；若未开启，则自动展开窗口内悬浮 Stage 并附一行无打扰引导提示。

---

## 2. 目录结构与单一硬门禁（Single-Command Gate）

```text
projects/dsh-plugin-comfy-scratch/
├── PROJECT_RULES.md                 # 项目宪法（含第 6 节 dsh 实测约束）
├── PROGRESS.md                      # 极简里程碑进度表（<= 40 行）
├── cordis.patch.yml                 # dsh bundle 注入描述（裸包名根行）
├── package.json                     # 双面 exports + npm run check 一键门禁
├── tsconfig.json                    # 严格 TS 配置（noUncheckedIndexedAccess 等）
├── locale/                          # en.json / zh.json 插件元信息与文案字典
├── docs/
│   ├── ARCHITECTURE.md              # 本架构与契约文档
│   └── DESIGN_TOKENS.md             # 视觉、积木 SVG 几何与交互契约
├── src/
│   ├── shared/
│   │   ├── types.ts                 # BlockAST、统一槽口体系、编译器/队列/API 契约
│   │   ├── catalog.ts               # 七大模块积木元数据、双快捷预设模板定义
│   │   └── slot-rules.ts            # 槽口类型 × 模型架构（Krea2/Illustrious）兼容矩阵
│   ├── compiler/                    # 【T002 核心心脏】双架构编译器 + 三条红线静态拦截器
│   │   ├── compile.ts               # BlockAST -> ComfyUI API Prompt JSON 确定性编译
│   │   ├── guardrails.ts            # RX 9070 XT 16G 三条红线静态校验与告警/阻断
│   │   └── presets.ts               # 三档安全预设 + 双快捷风格预设展开器
│   ├── host/                        # 【Host 半片】Cordis 插件、进程托管、队列、搜 LoRA、炼丹
│   │   ├── index.ts                 # Cordis apply/Config、路由鉴权与生命周期组装
│   │   ├── process-manager.ts       # 按需冷启、BelowNormal 优先级、8 秒强杀重启
│   │   ├── watchdog.ts              # 10 分钟静默死锁检测器（只重启、禁同 Seed 重排）
│   │   ├── queue-scheduler.ts       # concurrency=1 串行队列、Auto-Purge (/free)、闲时队列
│   │   ├── comfy-client.ts          # ComfyUI HTTP/WS 客户端与共享目录模型扫描
│   │   ├── lora-hub.ts              # 代理连通性探测、多源搜索、封面确认 + .safetensors 原子下载
│   │   ├── trainer-hub.ts           # 图集筛选、页文件预检、云端 ai-toolkit 优先训练与自动落盘验收
│   │   └── tools.ts                 # 面向 DeepSeek 本体的 Agent Tools 注册
│   ├── simulator/                   # 【物理隔离仿真器】无 ComfyUI 开发与故障注入孪生体
│   │   ├── rx9070xt-simulator.ts    # 完整模拟 HTTP + WS 去噪帧 + 静默死锁/HIP 故障注入
│   │   └── fixtures/                # 实机 env_snapshot.json 样例与测试资产
│   └── client/                      # 【Browser 半片】React 现代类 Scratch 工作台与预览舞台
│       ├── index.tsx                # Cordis client 插件（右栏 Tab + 左栏全屏面板 + ToolView）
│       ├── store/                   # useSyncExternalStore 状态镜像、SSE 恢复与撤销栈
│       ├── scratch/                 # SVG 凸榫积木渲染、磁吸拖拽、不兼容抖动提示、双快捷预设栏
│       ├── stage/                   # 实时去噪预览舞台、Pop-out 独立窗、换新 Seed 降档重试条
│       └── drawers/                 # 多源 LoRA 确认下载卡片、云端炼丹图集网格与审批单
└── tests/                           # Vitest 单元 + 三条红线回归 + Watchdog/仿真器集成测试
```

- **单一硬门禁命令**：`npm run check` 串联 `npm run typecheck && npm run test && npm run build`（外加产物纯度校验：检查 `dist/client.js` 含 `__ModuleLoader__.load` 且零 `node:*` 泄漏、零 `3080` 硬编码）。

---

## 3. `src/shared/types.ts` 核心数据结构草案（冻结契约）

```ts
/** 模型架构域：严格隔离 Krea 2 自然语言流与 Illustrious (SDXL) Danbooru 标签流 */
export type ModelArch = 'krea2' | 'illustrious' | 'universal';

/**
 * 按 ComfyUI 模块统一的七大积木分类与槽口值类型：
 * 特别是 VAE 模块不论 Loader / Encode / DecodeTiled 均统一归属 'vae' 模块与 'VAE_PIPE' 翡翠绿六角槽口。
 */
export type BlockModuleCategory =
  | 'preset_hat'   // 橙色：总控帽积木、硬件安全档位、快捷风格宏
  | 'model'        // 皇家蓝：Checkpoint / UNet+CLIP 底座加载
  | 'lora'         // 紫罗兰：LoRA 风格微调链
  | 'conditioning' // 琥珀金：正/负向提示词（自然语言 / Danbooru 标签胶囊）
  | 'sampler'      // 洋红：潜空间尺寸与单遍 KSampler
  | 'vae'          // 翡翠绿：统一 VAE 模块（VAELoader / VAEEncode / VAEDecodeTiled 512/64）
  | 'image_io';    // 青蓝：参考图输入、遮罩、后期纯像素放大（无第二 KSampler）、保存输出

export type UnifiedSlotType =
  | 'MODEL_PIPE'        // ◆ 菱形槽：承载底座模型流（携带 ModelArch 标签）
  | 'LORA_CHAIN'        // ◈ 六角胶囊槽：LoRA 串联修饰链（校验底座 ModelArch）
  | 'CONDITIONING_TEXT' // ● 圆形槽：已编码正/负条件向量
  | 'LATENT_TENSOR'     // ▣ 圆角方槽：潜空间张量
  | 'VAE_UNIFIED'       // ⬡ 翡翠绿统一六角槽：VAE 实例与编解码通道统一接口
  | 'IMAGE_PIXELS'      // ▲ 青蓝梯形槽：RGB 像素图像
  | 'MASK_ALPHA';       // ◐ 半圆遮罩槽：局部重绘遮罩（携带 maskAreaRatio 元数据）

/** RX 9070 XT 16G 三档实测安全预设 */
export type HardwareTierId = 'safe_720p' | 'balanced_864p' | 'high_1080p';

/** 两大内置快捷预设 ID */
export type QuickStylePresetId =
  | 'break_dimension_cinema_lighting' // 打破次元壁·电影实拍光影（Krea 2 Turbo）
  | 'delicate_brush_anime_wallpaper'; // 细腻笔触·二次元壁纸（Illustrious SDXL）

/** 顶栏运行审批模式：下载线上 LoRA 与启动炼丹始终强制人工确认，不受 auto_run 豁免 */
export type ExecutionGateMode = 'auto_run' | 'review_first';

/** 单个槽口连接点定义 */
export interface BlockPortSpec {
  readonly portId: string;
  readonly labelZh: string;
  readonly direction: 'input' | 'output';
  readonly slotType: UnifiedSlotType;
  readonly acceptedArch: readonly ModelArch[];
  readonly required: boolean;
}

/** 类 Scratch 积木实例节点（支持纵向凸榫堆叠 Stack 与嵌入式参数槽 Reporter） */
export interface ScratchBlockNode {
  readonly id: string;
  readonly kind: BlockKind;
  readonly category: BlockModuleCategory;
  readonly arch: ModelArch;
  readonly collapsed?: boolean;
  readonly disabled?: boolean;
  /** 字面量参数（如 prompt 文本、seed、tier、loraWeight、upscaleFactor 等） */
  readonly params: Readonly<Record<string, string | number | boolean | readonly string[]>>;
  /** 嵌入到本积木槽口内的子积木 ID 映射（portId -> childBlockId） */
  readonly inputs: Readonly<Record<string, string | undefined>>;
  /** 纵向凸榫下一块积木 ID */
  readonly nextId?: string;
}

export type BlockKind =
  | 'hat_workflow_entry'          // 橙色帽积木：选择运行模式 + 硬件安全档位（高/中/保底）
  | 'macro_quick_preset'          // 橙色快捷预设宏（一键展开或内联承载两大预设）
  | 'model_krea2_loader'          // 皇家蓝：Krea 2 Turbo 三件套（UNet FP8 + Qwen3VL 4B FP8 + Qwen VAE）
  | 'model_illustrious_loader'    // 皇家蓝：Illustrious SDXL Checkpoint 加载器
  | 'lora_stack_item'             // 紫罗兰：单个 LoRA 挂载块（含触发词自动注入开关与权重）
  | 'prompt_positive'             // 琥珀金：正向提示词（依底座自动切换自然语言段 vs Danbooru 标签）
  | 'prompt_negative'             // 琥珀金：负向提示词（Krea 2 cfg=1.0 时静态提示负向词不参与引导）
  | 'latent_canvas_size'          // 洋红：画幅比例与分辨率（受硬件档位约束）
  | 'sampler_single_pass'         // 洋红：主 KSampler（保底/中档锁死单遍）
  | 'sampler_second_pass_expert'  // 洋红（专家块，默认折叠）：第二遍精细采样（触发标黄降速/死锁告警）
  | 'vae_unified_codec'           // 翡翠绿：统一 VAE 编解码积木（DecodeTiled 硬锁 tile=512, overlap=64）
  | 'image_load_inpaint_mask'     // 青蓝：参考图与重绘遮罩输入（计算 maskAreaRatio）
  | 'image_pixel_upscale'         // 青蓝：纯像素/ESRGAN 后期放大（零 KSampler，保底档黄金搭档）
  | 'image_output_stage';         // 青蓝：保存至 ComfyUI-Shared/output 并推送预览舞台

/** 完整积木画布工作区文档（支持 JSON 导入/导出、撤销栈与 Agent Tool 原子 Patch） */
export interface ScratchWorkspaceAst {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly title: string;
  readonly gateMode: ExecutionGateMode;
  readonly rootHatId: string;
  readonly blocks: Readonly<Record<string, ScratchBlockNode>>;
  /** 游离未吸附的草稿积木根 ID 列表（不参与编译） */
  readonly detachedRootIds: readonly string[];
  readonly updatedAt: string;
}

/** 编译器静态诊断分级：`BLOCK` 直接拦截禁止提交 ComfyUI，`WARN` 标黄警示但允许运行 */
export type DiagnosticSeverity = 'BLOCK' | 'WARN' | 'INFO';

export type GuardrailRuleCode =
  | 'E_RX9070_VAE_TILE_UNSAFE'          // [BLOCK] 红线 1：VAEDecodeTiled tile_size != 512 或 overlap != 64
  | 'E_RX9070_IMPLICIT_SECOND_SAMPLER'  // [BLOCK] 红线 2a：保底档/中档出现第二个 KSampler
  | 'W_RX9070_SECOND_KSAMPLER_SLOW'     // [WARN]  红线 2b：高档手动挂载第二 KSampler（25~32 s/it + 偶发死锁风险）
  | 'E_KREA2_CFG_LARGE_MASK_DEADLOCK'   // [BLOCK] 红线 3a：Krea 2 Turbo cfg > 1.0 且大遮罩局部重绘
  | 'E_KREA2_CFG_LOCKED'                // [BLOCK] 红线 3b：Krea 2 Turbo 未显式解锁却传入 cfg != 1.0
  | 'W_KREA2_CFG_SPEED_HALVED'          // [WARN]  Krea 2 纯文生图手动超驰 cfg > 1.0（速度减半告警）
  | 'E_ARCH_SLOT_MISMATCH'              // [BLOCK] Krea 2 与 Illustrious 模型/LoRA/VAE 跨架构混插
  | 'E_SLOT_TYPE_MISMATCH'              // [BLOCK] 槽口几何类型不匹配（如非 VAE 接入翡翠绿六角槽）
  | 'W_KREA2_NEGATIVE_IGNORED';         // [INFO]  Krea 2 cfg=1.0 下负向提示词不生效提示

export interface CompileDiagnostic {
  readonly code: GuardrailRuleCode;
  readonly severity: DiagnosticSeverity;
  readonly blockId?: string;
  readonly messageZh: string;
  readonly remediationZh: string;
}

export interface CompileOutput {
  readonly ok: boolean;
  readonly arch: ModelArch;
  readonly tier: HardwareTierId;
  readonly seed: number;
  readonly diagnostics: readonly CompileDiagnostic[];
  /** 仅当 ok === true（零 BLOCK 诊断）时生成可提交给 ComfyUI POST /prompt 的节点图 */
  readonly comfyPrompt?: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  readonly summaryZh: string;
}
```

---

## 4. Krea 2 Turbo / Illustrious 双架构编译器与三条红线契约

### 4.1 双架构自动路由表
| 编译维度 | **Krea 2 Turbo (`arch = 'krea2'`)** | **Illustrious (`arch = 'illustrious'`)** |
| :--- | :--- | :--- |
| 底座加载节点组合 | `UNETLoader` (`krea2_turbo_fp8_scaled.safetensors`, `fp8_e4m3fn`) + `CLIPLoader` (`qwen3vl_4b_fp8_scaled.safetensors`, `type: "qwen_image"`) + `VAELoader` (`qwen_image_vae.safetensors`) | `CheckpointLoaderSimple` (`illustrious_xl_*.safetensors`) 或显式外挂 SDXL `VAELoader` |
| 提示词编译策略 | 保留自然语言长句光影/镜头叙事；若含触发词自动前置自然连接；`cfg = 1.0` 时 `ConditioningZeroOut` 零化负向条件省算力 | 自动规范化英文逗号分隔 Danbooru 标签，去重并按需补齐画质前缀（`masterpiece, best quality`）与标准负向防护词（`lowres, bad anatomy, worst quality`） |
| 默认采样参数 | `steps = 12`, **`cfg = 1.0`（锁死）**, `sampler_name = 'euler'`, `scheduler = 'simple'` | `steps = 24`, `cfg = 5.5`, `sampler_name = 'euler_ancestral'`, `scheduler = 'karras'` |
| 三档分辨率映射 | **高档**：`1920×1080`（单遍 12 步）<br>**中档（默认）**：`1536×864`（单遍 12 步，~1.9 s/it）<br>**保底档**：`1280×720`（单遍 12 步）+ 可选纯像素放大节点 `ImageScaleBy` / `UpscaleModelLoader` | **高档**：`1536×1024` / `1344×768`（单遍）<br>**中档（默认）**：`1216×832` / `1344×768`（单遍）<br>**保底档**：`1024×1024` / `1152×648` + 纯像素放大（禁隐式 Hires.fix 第二 KSampler） |
| VAE 解码强制形态 | **一律编译为 `VAEDecodeTiled`**，硬编码 `tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8`（严禁裸 `VAEDecode` 或 `256/48`） | **一律编译为 `VAEDecodeTiled`**，硬编码 `tile_size: 512, overlap: 64`（统一防 16GB 显存 + 8.7GB 页文件峰值溢出） |

### 4.2 RX 9070 XT 16G 三条实测崩溃红线（编译器 100% 静态拦截）
1. **红线 1（VAE Tiled 锁死 512/64）**：
   - 编译器既在 AST 层锁死 `vae_unified_codec` 的 `tileSize = 512, overlap = 64`，又在最终生成 `comfyPrompt` 后做二次 AST 后置不变量扫描：凡存在 `VAEDecode`（非 Tiled）或 `VAEDecodeTiled` 的 `tile_size !== 512 || overlap !== 64`，立即抛出 `E_RX9070_VAE_TILE_UNSAFE` (`BLOCK`)，拒绝产出 `comfyPrompt`。
2. **红线 2（严禁隐式第二 KSampler）**：
   - 统计 `comfyPrompt` 中所有采样器类节点（`KSampler`、`KSamplerAdvanced`、`SamplerCustom*`）数量 `samplerCount`：
   - 若 `tier === 'safe_720p' || tier === 'balanced_864p'` 且 `samplerCount > 1` → 立即 `E_RX9070_IMPLICIT_SECOND_SAMPLER` (`BLOCK`)；
   - 高清放大块 `image_pixel_upscale` 仅允许编译为纯像素插值（`ImageScaleBy`）或纯超分模型（`ImageUpscaleWithModel`），**绝对禁止**生成 Latent Upscale + 第二 KSampler；
   - 若 `tier === 'high_1080p'` 且用户显式拖入 `sampler_second_pass_expert`（`samplerCount === 2`）→ 产出 `W_RX9070_SECOND_KSAMPLER_SLOW` (`WARN`)，在积木与运行按钮旁显式标黄告警（`25~32 s/it` 掉速与偶发死锁风险），`samplerCount > 2` 直接 `BLOCK`。
3. **红线 3（Krea 2 Turbo `cfg = 1.0` 锁死 + 大遮罩重绘阻断）**：
   - 当 `arch === 'krea2'` 时，默认锁定 `cfg = 1.0`；若未开启专家超驰开关而传入 `cfg !== 1.0` → `E_KREA2_CFG_LOCKED` (`BLOCK`)；
   - 若包含 `image_load_inpaint_mask`（局部重绘）且 `cfg > 1.0` 且 `maskAreaRatio >= 0.25`（或遮罩面积未知）→ **无条件静态阻断 `E_KREA2_CFG_LARGE_MASK_DEADLOCK` (`BLOCK`)**！

---

## 5. 进程托管、10 分钟静默死锁 8 秒重启 Watchdog 与“电脑解放套件”

### 5.1 按需冷启与共享目录分离
- **按需冷启（0 空闲占用）**：用户浏览积木、对话改积木、搜线上 LoRA、整理炼丹图集时，**绝不启动** ComfyUI Python 进程（保持 0 VRAM / 0 RAM 占用）。仅当第一笔通过编译门禁与审批门禁的出图任务进入 `executing` 阶段且探测 `comfyBaseUrl` 未就绪时，由 `ProcessManager` 冷启动后端。
- **启动命令与资产隔离**：
  - 默认可配置工作目录：`E:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI`
  - 默认可配置共享资产根：`E:\Comfy-Desktop\ComfyUI-Shared`（通过生成的临时 `extra_model_paths.yaml` + `--output-directory` + `--input-directory` 挂载，**严禁向 ComfyUI 源码目录写模型或输出图**）
  - 强制附加已验证 ROCm 防崩参数：`--disable-dynamic-vram --disable-smart-memory --listen 127.0.0.1 --port 8188`
  - Windows 低打扰后台模式开启时，进程启动后立即将进程优先级设为 `BelowNormal`（避免抢占前台游戏/浏览器/IDE 调度）。

### 5.2 串行队列（`concurrency = 1`）与静默死锁 Watchdog 状态机
```text
[Queued] --(轮到队首 & 按需冷启就绪)--> [Submitting] --(POST /prompt 成功)--> [Running]
   │                                                                            │
   │  心跳源（任一触发即刷新 lastActivityAt）：                                 │
   │   1. ComfyUI WS: progress / executing / binary preview frame               │
   │   2. ComfyUI 子进程 stdout/stderr 步进输出（如 "s/it"、"%|"）              │
   │                                                                            ▼
   │                     (now - lastActivityAt > watchdogSilentMs [默认 10min])
   │                                                                            │
   │  Watchdog 恢复铁律（跳过无效的 POST /interrupt）：                         ▼
   │   1. taskkill /PID <pid> /T /F 强杀后端进程树                              [Deadlocked]
   │   2. 以原验证参数冷启新后端并轮询 /system_stats 就绪（实测约 8 秒恢复）    │
   │   3. 当前任务标记为 `deadlocked_terminated`（记录崩溃时节点与原 Seed）     ▼
   │   4. 【严禁自动重排原任务/同 Seed！】推送 SSE 告警并提供一键操作：        [Recovered_Idle]
   └────── 用户点击「换新 Seed 降档重试」 -> 生成全新随机 Seed + 自动降一档（高->中 / 中->保底）重新入队
```

### 5.3 Auto-Purge 显存/内存自动释放与「离开电脑 · 闲时队列」
- **Auto-Purge（`POST /free`）**：
  - 当串行队列变为空闲后达到 `autoPurgeIdleMs`（默认 `15_000 ms`，或用户在顶栏点「立即释放显存」），自动向 ComfyUI 发送 `POST /free` 请求体 `{"unload_models": true, "free_memory": true}`，立即回收 `17.43GB`（Krea 2 三件套）占用的显存与宝贵的系统内存/页文件（保护仅 `8.7GB` 的系统页文件）。
- **离开电脑 · 闲时队列（`IdleQueueScheduler`）**：
  - 用户可将耗时约 `6.5~7 分钟` 的 **高档 1080p** 任务点击「加入闲时队列」而非立即阻塞电脑；
  - 触发条件支持「手动开启『我离开电脑了』开关」或「Windows 系统输入空闲超过阈值（默认 15 分钟，`GetLastInputInfo` / Host 活动探测）」；一旦检测到用户回到电脑并选择了「回座暂停后续闲时单」，当前在跑单安全跑完并 `Auto-Purge` 后立即暂停拉取下一单。

---

## 6. 多源搜 LoRA（代理前置提醒 + 封面人工确认下载）

1. **前置连通性微探测（`1500 ms` 快速探测）**：
   - 搜索开始前并发探测国内直连源（ModelScope / LiblibAI）与海外源（Civitai / HuggingFace，若配置了 `proxyUrl` 则经代理探测）。
   - 若海外源超时/连接重置且未配有效代理：**绝不盲目卡死 30 秒**，立即在搜索面板顶部弹出醒目提示条：「连接 Civitai / HuggingFace 需要开启代理（可在插件设置填入本地代理端口）」，并提供一键胶囊按钮 **「仅搜国内源（ModelScope / LiblibAI）」** 立即返回国内可用结果。
2. **强制封面确认与 `.safetensors` 白名单**：
   - 搜索结果（无论是用户在 UI 搜还是 DeepSeek 本体调用 `comfy_lora_search` 工具找到）一律进入 `pending_confirmation` 候选态，展示：**封面预览图 + 底座架构徽章（Krea 2 / Illustrious / 不兼容警告）+ 触发词列表 + 文件体积 + 来源站点**。
   - **人工确认铁律**：必须由用户在 UI 点击「确认下载并挂载积木」才发起下载请求（`POST /comfy-scratch/api/lora/download` 校验用户交互确认票据 `confirmationToken`，Agent 工具无权直接触发静默下载）。
   - **格式与路径安全铁律**：URL 最终文件名与响应魔数/扩展名仅允许 `.safetensors`（严禁 `.ckpt` / `.pt` / `.pth` / `.bin` / `.pickle`）；先写入 `E:\Comfy-Desktop\ComfyUI-Shared\models\loras\<arch>\<slug>.safetensors.part`，校验哈希（若有）与文件头合法后原子重命名，完成后自动刷新积木箱并在画布生成对应紫罗兰 LoRA 积木。

---

## 7. 云端 `ai-toolkit` 优先炼丹闭环（+ 本地高风险预检预留）

1. **阶段 1：多源图集采集与人工网格筛选（目标 20~40 张）**：
   - 支持本地文件夹拖拽导入 + AI 辅助联网参考图检索/本地基于当前底座合成多角度补全图；
   - 强制进入 **人工网格筛选台**（勾选保留/剔除、自动裁剪分辨率预览、每张图 Caption 自然语言或 Danbooru 打标校对），未确认网格前不可提交训练。
2. **阶段 2：炼丹审批单（始终强制人工审批，不受 `auto_run` 豁免）**：
   - 审批单明示：**目标底座（`Krea 2` / `Illustrious`）**、确认图集张数、训练步数与 Rank、预计耗时、**云端预估费用（明细到币种与单价）**。
   - **云端优先（默认推荐）**：内置标准 **`ai-toolkit`（ostris/ai-toolkit YAML 配置契约）** 云端适配器接口（支持对接 RunPod / AutoDL / Modal / 自定义远端 `ai-toolkit` Worker）。
   - **本地预留与硬件红线预检**：本地训练选项默认折叠为「高级预留」；若用户展开选择本地，立刻执行 **RX 9070 XT `15.92GB` 显存 + Windows `8.7GB` 页文件风险预检**（对于 Krea 2 `17.43GB` 明确标红警告极易触发页文件耗尽 OOM，强烈引导回云端 `ai-toolkit`）。
3. **阶段 3：自动落盘与验收出图**：
   - 云端训练完成后自动拉取产出的 `.safetensors`（同样执行扩展名与文件头安全校验）至 `ComfyUI-Shared/models/loras/<arch>/`，并一键在画布拼好「对应底座 + 新炼 LoRA + 触发词验收提示词（中档安全预设）」供用户点按生成首张验收图。

---

## 8. Agent Tools 目录（供 DeepSeek 本体自然语言操控积木）

| 工具名 | 并发属性 | 核心职责与安全边界 |
| :--- | :--- | :--- |
| `comfy_workspace_get` | `parallel` | 读取当前会话或全局积木画布的 `ScratchWorkspaceAst`、编译诊断与本地可用模型/LoRA 目录 |
| `comfy_workspace_patch` | `exclusive` | 自然语言自动拼/改积木（支持应用两大快捷预设、切换高/中/保底档、增删改 LoRA/提示词块），立即运行静态编译器并返回三条红线检查结果；**绝不直接触发出图** |
| `comfy_generate_submit` | `exclusive` | 提交当前画布出图：当顶栏处于 `review_first`（先审积木再跑）模式时，仅高亮待审积木并返回 `{ status: 'awaiting_user_approval' }`，**严禁静默出图**；仅当用户显式切到 `auto_run` 且编译零 `BLOCK` 时才入队串行执行 |
| `comfy_queue_control` | `exclusive` | 查询队列/Watchdog 状态、手动触发 `Auto-Purge`（`/free`）、切换闲时队列开关、或对死锁单执行「换新 Seed 降档重试」 |
| `comfy_lora_search` | `parallel` | 联网（含代理前置探测与国内源回退）搜索候选 LoRA 并把候选卡片推送到前端确认抽屉；**不具备下载执行权** |
| `comfy_train_prepare` | `exclusive` | 生成 `ai-toolkit` 训练配置草案与图集打标建议并推送至前端审批单；**不具备静默开练权限** |

---

## 9. RX 9070 XT 16G 高保真仿真器契约（`src/simulator/`）

为保障在无 ComfyUI 环境（如当前开发机 `E:\Comfy-Desktop` 不存在）下实现 100% 真实工程验证：
1. **物理隔离**：全部代码位于 `src/simulator/`，生产环境仅在 `config.simulatorMode === 'rx9070xt_twin'`（或开发测试脚本显式开启）时由 Host `ComfyClient` 指向本地 Loopback 仿真 Server，正式业务模块零假数据硬编码。
2. **协议级全真模拟（对齐 ComfyUI Desktop `v0.42.1`）**：
   - `GET /system_stats`：返回 `devices: [{ name: "AMD Radeon RX 9070 XT (gfx1201)", type: "cuda", vram_total: 17093969920, vram_free: ... }]`、Python `3.13.12`、`torch 2.12.0+rocm7.14.0`，并随模拟生图与 `POST /free` 动态变化 `vram_free` 与系统 RAM/页文件水位！
   - `GET /object_info`：返回真实节点签名（`UNETLoader`、`CLIPLoader`、`CheckpointLoaderSimple`、`LoraLoader`、`VAEDecodeTiled`、`KSampler`、`ImageScaleBy` 等）及模拟或从 `env_snapshot.json` 导入的模型/LoRA 列表。
   - `POST /prompt`、`GET /queue`、`GET /history/<id>`、`GET /view`、`POST /free`、`POST /interrupt`。
   - `WS /ws?clientId=...`：按实测速率（如中档 12 步加速模拟步进）推送 `status` → `executing` → `progress` → 二进制 `PREVIEW_IMAGE` 渐进清晰去噪帧 → `executed`，最终在临时沙箱共享目录写出真实可读 PNG。
3. **故障注入契约（用于自动化回归测试）**：
   - `injectSilentDeadlock({ afterStep: 6 })`：在第 6 步后完全冻结 WS 与日志输出，且令 `POST /interrupt` 空转失效，专门验证 Watchdog 在阈值到达后强杀子进程、8 秒重启、**且绝不重排相同 Seed**！
   - `injectHipTileCrash()`：若收到绕过前端直接打入的 `tile_size < 512` 请求，模拟 ROCm HIP 静默挂死。
   - `loadEnvSnapshot(filePath)`：支持一键导入目标实机导出的 `env_snapshot.json`（真实模型文件名、LoRA 清单、目录拓扑），实现开发机与 RX 9070 XT 实机 1:1 镜像联调。


---

## 10. 全谱系 Windows 显卡仿真矩阵、型号快选库与物理级水位联动契约（`T014` 冻结）

针对 `T012` 初版仿真画像偏重单一测试机型号、主流显存梯度断档及 `/system_stats` 水位比例写死的问题，`T014` 在**严格保留 `PROJECT_RULES.md §2` 三条静态编译红线与既有 5 个内置画像 ID 向后兼容**的前提下，升级为三层参数化硬件仿真体系：

### 10.1 硬件架构代际枚举与扩展契约（`src/shared/types.ts` + `src/shared/twin-profiles.ts`）

1. **`GpuArchitectureFamily`（精确区分量化指令集与后端栈）**：
   - `'nvidia_blackwell'`：RTX 50 系（`sm_120`，原生 `NVFP4 + FP8 + BF16`，`2.7.0+cu128`）
   - `'nvidia_ada'`：RTX 40 系（`sm_89`，原生 `FP8 + BF16`，无 `NVFP4`，`2.6.0+cu126`）
   - `'nvidia_ampere'`：RTX 30 系（`sm_86`，原生 `BF16/FP16`，**无原生 FP8 Tensor Core**，`2.6.0+cu126`）
   - `'nvidia_turing'`：RTX 20 / GTX 16 系（`sm_75`，仅 `FP16`，无 `BF16/FP8`，`2.6.0+cu126`）
   - `'amd_rdna4'`：RX 9000 系（`gfx1201`，ROCm + `FP8` + `hipTileCrashStrict: true`，`2.12.0+rocm7.14.0`）
   - `'amd_rdna3'`：RX 7000 系（`gfx1100`，12G–24G ROCm + `hipTileCrashStrict: true`，`2.12.0+rocm7.14.0`）
   - `'amd_rdna2'`：RX 6000 系（`gfx1030`，8G–16G ROCm + `hipTileCrashStrict: true`，`2.12.0+rocm7.14.0`）
   - `'intel_arc_xpu'`：Intel Arc A/B 系独显（如 `Arc B580 12G` / `Arc A770 16G`，`vram >= 8GB` 可流畅体验 SDXL / GGUF Q4）
   - `'igpu_shared'`：Intel Iris Xe / AMD Radeon 780M·890M 轻薄本共享显存核显兜底档（禁用重型本地部署）
2. **扩展 `TwinGpuProfileSpec` 与 `CustomTwinGpuProfileInput`（向后兼容旧 `twin-profiles-state.json`）**：
   - 新增可选/填充字段：`archFamily: GpuArchitectureFamily`、`supportsNativeFp8: boolean`、`computeThroughputIndex: number`（相对算力倍率 `0.25 ~ 3.2`，以 8G 主流卡 `1.0` 为基准）；`CustomTwinGpuProfileInput` 新增 `archFamily?: GpuArchitectureFamily`、`pagefileGb?: number`、`hipTileCrashStrict?: boolean`。
   - 对旧持久化自定义画像缺失新字段时，在 `mergeTwinGpuProfiles` / `resolveTwinProfileDetectedGpu` 中按 `vendor + modelName + isBlackwellSm120` 无损推导默认值。
3. **10 档标准阶梯内置画像（`BUILTIN_TWIN_GPU_PROFILES`，完整保留原 5 个 ID）**：
   - `mirror_host_gpu`（自动镜像本机显卡，默认）
   - `nvidia_entry_6g_ampere`（6GB 入门量化档 · RTX 3060 Laptop / 2060 6G）
   - `rtx4060_8g_cuda`（8GB 主流甜品档 · RTX 4060 / 4060 Laptop Ada FP8）
   - `rtx5070_8g_blackwell`（8GB 次世代甜品档 · RTX 5060 / 5070 Laptop Blackwell NVFP4）
   - `nvidia_mid_12g_cuda`（12GB 均衡黄金档 · RTX 4070 Super / 5070 / 3060 12G）
   - `nvidia_high_16g_cuda`（16GB 高清进阶档 N 卡 · RTX 4070 Ti Super / 5070 Ti / 4060 Ti 16G）
   - `rx9070xt_16g_rocm`（16GB 高清进阶档 A 卡 · RX 9070 XT / 7800 XT + 8.7GB 紧页文件 ROCm 红线基准）
   - `flagship_24g_plus`（24GB–32GB 旗舰满血档 · RTX 4090 24G / 5090 32G / RX 7900 XTX 24G，零换页基准）
   - `intel_arc_12g_xpu`（12GB–16GB Intel Arc 独显档 · Arc B580 12G / A770 16G）
   - `igpu_ultrabook`（轻薄本核显兜底档 · Iris Xe / Radeon 780M）
4. **`WINDOWS_GPU_SKU_CATALOG`（24+ 款真实型号快选词典）**：
   - 覆盖 NVIDIA 50/40/30/20 系、AMD RX 9000/7000/6000 系、Intel Arc A/B 系及主流核显；供前端下拉搜索一键填入精确 `vendor / archFamily / vramGb / ramGb / pagefileGb / hipTileCrashStrict`，用户仍可二次微调任意数值并保存。

### 10.2 代际感知底座推荐与训练预检联动（`src/shared/model-packs.ts` + `src/host/trainer-hub.ts`）

1. **`evaluatePackGpuFit` 精细化分级**：
   - 区分 `nvidia_ampere` / `nvidia_turing`（`supportsNativeFp8 === false`）与 `nvidia_ada` / `nvidia_blackwell`：如 `RTX 3060 12G` 在 `krea2_turbo_gguf_q4km` 上提示「30系无原生 FP8 硬件加速，GGUF Q4 往往更轻快」；
   - `vramGb >= 22`（24G/32G 旗舰卡）对 `krea2_turbo_fp8` / `qwen_image_fp8` 显示「🚀 24G+ 全驻留零换页满血直出」；
   - 当 `vramGb < 18` 且 `pagefileTotalBytes < 12GB` 时，对 `17.4GB` 大模型包追加紧页文件换出风险提示。
2. **`TrainerHub` 本地风险预检动态化**：
   - 在 `simulatorMode === 'rx9070xt_twin'` 下读取当前激活仿真画像的真实 `vramTotalBytes` 与 `pagefileTotalBytes`（替代固定 15.92GB / 8.7GB 常量），使 24G+ 大内存画像与 8G 紧页文件画像呈现真实差异化的本地炼丹风险评估。

### 10.3 物理级显存/页文件水位计算、步速联动与冷启同步（`src/simulator/rx9070xt-simulator.ts` + `src/host/`）

1. **按真实节点图估算活跃显存足迹（`estimatePromptMemoryFootprint`）**：
   - 根据提交图中的加载器与附加模块动态计算：`UnetLoaderGGUF`（约 `7.2GB`）、`nvfp4`（约 `8.4GB`）、`krea2_turbo_fp8_scaled`（约 `17.43GB`）、SDXL `CheckpointLoaderSimple`（约 `6.8GB`），叠加 `ControlNetLoader`（`+2.4GB`）与画幅分辨率激活开销。
   - **`buildSystemStats()` 物理水位**：若 `footprint <= vramTotal * 0.92`，模型全驻留显存（`pagefile_free` 不额外掉血，`POST /free` 精确回收对应显存）；若 `footprint > vramTotal * 0.92`，显存打满至 `94%~96%`，溢出字节真实扣减 `ram_free` 与 `pagefile_free`。
2. **相对步速体感模拟（零单测拖慢）**：
   - 凡单测/集成测试显式传入 `options.stepIntervalMs` 时，严格遵守传入毫秒数（保证全量测试毫秒级跑完）；未显式锁死步长时，按 `computeThroughputIndex` 与是否发生 `RAM/Pagefile` 换页（`1.8x` 惩罚系数）动态调整交互态去噪帧间隔。
3. **冷态切画像首单同步修复**：
   - 在 `createHostRuntime` → `ProcessManager` 注入 `initialSimulatorSnapshotProvider`（或冷启后立即调用 `syncTwinSimulatorSnapshot`），确保后端处于 `cold_stopped` 时切换或新建的显卡画像在首单冷启仿真器时 100% 立即生效。
4. **前端抽屉体验（`EnvironmentSetupDrawer.tsx`）**：
   - 画像区顶部提供厂商/阵营筛选胶囊（`全部 / NVIDIA / AMD / Intel·核显 / 自定义`）；
   - 自定义面板升级为「24+ 常见显卡型号下拉快填 + 架构代际 + 显存/内存/虚拟内存(页文件) GB 调节 + ROCm 严格分块死锁模拟开关」，保持 460px 右栏与亮/暗色高对比度零溢出。


---

## 11. 持久化作品画廊、舞台 A/B 卷帘对比与内置手绘遮罩板契约（`T015` 冻结）

为打通创作者「出图沉淀 → 细节对比 → 一键垫图/局部涂抹再创作」闭环，同时为后续 `T016`（串行连抽与 X/Y 矩阵）及 `T017`（GitHub 免环境一键安装包 `v1.0.0`）奠定持久化资产底座，`T015` 冻结以下四大契约：

### 11.1 持久化作品画廊与 `R2` 级落盘安全（`src/host/gallery-library.ts` + `<ComfyUI-Shared>/gallery/`）

1. **目录与原子索引契约（严格继承 `R2-09` & `R2-18` 不变量）**：
   - 索引文件：`<ComfyUI-Shared>/gallery/gallery-index.json`（`schemaVersion: 1`，上限 `MAX_GALLERY_ENTRIES = 200`，`starred: true` 星标作品豁免自动淘汰）；
   - 图像资产目录：`<ComfyUI-Shared>/gallery/assets/`。每当 `QueueScheduler` 作业进入 `succeeded`（含真机模式与 `rx9070xt_twin` 沙盒模式），自动读取成图经 `sniffSafeRasterImage` 校验后，通过 `writeFileAtomicallyWithinRealRoot` 固化副本至 `gallery/assets/<entryId>_<idx>.<ext>`，使沙盒临时目录销毁或重启 `DSH NEXT` 后历史作品与缩略图 **100% 永不丢失**；
   - 每次命中内存缓存或写入前，必须像 `PresetLibrary` 一样通过非跟随 `lstat` + `realpath` + `(dev, ino)` 复核 `sharedDir`、`gallery` 与 `gallery/assets` 目录身份（拒绝外向 Junction / symlink），且仅在原子写盘成功后更新内存缓存；
   - `/comfy-scratch/api/media/view` 新增 `type=gallery` 分支，使用 `readFileWithinRealRoot` + `sniffSafeRasterImage` + `SAFE_IMAGE_RESPONSE_HEADERS` 安全返回画廊图像。
2. **`GalleryArtworkRecord` 数据结构（`src/shared/types.ts`）**：
   - 包含 `entryId`、`jobId`、`createdAt`、`starred`、`titleZh`、`arch`（`'krea2' | 'illustrious'`）、`tier`、`seed`、`totalSteps`、`secPerIter?`、`positivePromptPreview`、`baseModelName`、`loraNames`、`imageUrls`（相对路径 `comfy-scratch/api/media/view?type=gallery&filename=...`）、可选 `beforeReferenceImageUrl?`（若该作业含 `Img2Img` / `Inpaint` / `ControlNet` / `FaceDetailer` 输入源，自动关联原参考图视图 URL 供一键 A/B 对比），以及剥离瞬态字段的完整 `workspaceSnapshot: ScratchWorkspaceAst`。
3. **Host API、SSE 与第 10 个 Agent Tool `comfy_gallery_manage`**：
   - 路由：`GET /api/gallery/list`（支持 `q` 关键词、`arch`、`starredOnly` 筛选）、`POST /api/gallery/star`、`POST /api/gallery/delete`（同步清理无引用的 `gallery/assets/` 文件）、`POST /api/gallery/restore`（恢复 `workspaceSnapshot` 与可选锁定 `seed`，**严禁直接静默触发出图**）、`POST /api/gallery/send-to-input`（将选定画廊成图原子复制入 `<ComfyUI-Shared>/input/`，并自动挂载/更新画布中的 `image_load_img2img` / `controlnet_guidance` / `image_load_inpaint_mask` 积木，自动解除互斥潜空间源冲突）；
   - SSE 事件：新增 `'gallery_updated'`，新连接快照与状态变更实时推送最新画廊列表；
   - Agent Tool：在 `ComfyAgentToolName`、`src/host/tools.ts`、`COMFY_TOOLVIEW_KEYS` 与 `ComfyToolViewCard.tsx` 注册第 10 个工具 **`comfy_gallery_manage`**（支持 `list` / `star` / `restore` / `send_to_img2img` / `send_to_controlnet` / `delete`，遵守 `exec.signal` 取消，所有画布回写动作绝不静默出图）。

### 11.2 预览舞台 A/B 卷帘拉杆对比（Before / After Split Curtain）（`src/client/stage/`）

1. **双触发入口**：
   - **原图 vs 成图一键对比**：当选中作业或画廊记录带有 `beforeReferenceImageUrl`（垫图、控图、局部重绘或面部精修）时，舞台顶栏自动浮现「⇄ 对比原图」开关；
   - **任意双图自由对比**：在胶片条或画廊抽屉任意作品上点击「钉为对比基准 A」，再点选任意另一张作品即进入 `A（左）vs B（右）` 同屏卷帘对比。
2. **零形变同构几何与无障碍交互**：
   - 双图层严格共享同一套等比容器尺寸（`object-fit: contain`），上层图通过 `clip-path: inset(0 ${100 - splitPct}% 0 0)` 裁切（严禁改变 `width` 导致上层图挤压变形），适配任意画幅比例、460px 右栏、宽屏及独立预览窗；
   - 分割手柄支持指针拖拽（`PointerEvent` 捕获）与键盘方向键微调（`role="slider"`, `aria-valuemin=0`, `aria-valuemax=100`），左右四角悬浮半透明 `A · 基准` / `B · 当前` 胶囊标签（`corner-shape: round`）。

### 11.3 内置零依赖 Canvas 手绘局部重绘涂抹板（`InpaintMaskModal` + `upload-input` 联动）

1. **双入口唤起**：
   - 从 `image_load_inpaint_mask` 积木卡片内点击「🖌 手绘涂抹重绘区域」直接打开；
   - 从预览舞台成图或画廊卡片点击「🎨 局部涂抹重绘」，自动将该成图载入涂抹板并在完成后自动挂载/切换至画布 `image_load_inpaint_mask` 积木。
2. **工具栏与实时红线 3 面积联动**：
   - 支持 **画笔（Brush）**、**橡皮擦（Eraser）**、**笔刷粗细滑块（8px～120px）**、**撤销笔画（Undo）**、**清空重涂（Clear）** 与 **反选区域（Invert）**，按 `Esc` 安全分层关闭弹窗；
   - 每次落笔实时计算涂抹像素占比 `maskAreaRatio = paintedPixels / totalPixels` 并显示百分比胶囊；当画布为 `krea2` 且 `maskAreaRatio >= KREA2_LARGE_MASK_RATIO_THRESHOLD`（`0.25`，即 `25%`）时，行内即时温和提示「涂抹面积已达 25%+，Krea 2 将锁定 CFG = 1.0 保障不爆显存」。
3. **非破坏性 RGBA 合成铁律（严防预乘 Alpha 黑斑 Bug）**：
   - ComfyUI `LoadImage` + `VAEEncodeForInpaint` 的真实语义为 `mask = 1 - alpha / 255`（见 `src/host/mask-inspector.ts:105, 237`）：**被涂抹待重绘像素 `Alpha = 0`，保留不改像素 `Alpha = 255`**；
   - **严禁在底图 Canvas 上直接使用 `globalCompositeOperation = 'destination-out'`**（浏览器预乘 Alpha 缓冲区会将透明像素的 `(R, G, B)` 一并清零为纯黑 `(0,0,0)`，导致 `denoise < 1.0` 局部微调时潜空间编码出现黑斑）！必须维护独立的「原始 RGB 像素层」与「遮罩笔画层」，导出时通过 `ImageData` 逐像素合成：**100% 原样保留底图 `(R, G, B)` 字节，仅将涂抹处 `A` 置 `0`、未涂抹处 `A` 置 `255`**，导出标准非隔行 8-bit RGBA PNG；
   - `POST /comfy-scratch/api/media/upload-input` 对上传的 `.png` 同步执行 `analyzePngMaskAreaRatio(rawBytes)` 并在响应 JSON 返回 `{ maskAreaKnown, maskAreaRatio }`，客户端直接写入积木参数并与运行前 `_frozen_masks` 二次校验无缝闭环。

---

## 12. 串行安全 Seed N 连抽与 X/Y 参数对比网格工坊契约（`T016` 冻结）

针对 RX 9070 XT 16G（8.7GB 页文件）及 8G 显存设备调大 ComfyUI 内部 `batch_size > 1` 或并发堆叠 `/prompt` 必爆显存/诱发 HIP 静默死锁的物理限制，`T016` 在 `QueueScheduler` 之上冻结基于 **`concurrency = 1` 严格逐张串行调度** 的批量抽卡与控制变量调参工坊契约：

### 12.1 零爆显存串行批次引擎与红线/死锁协同（`src/host/batch-sweep-manager.ts` + `QueueScheduler`）

1. **逐格单张串行铁律（`batch_size = 1, concurrency = 1`）**：
   - 单批最大格数硬上限 `MAX_BATCH_CELLS = 16`（Seed 连抽支持 `2..8` 张；X/Y 网格支持 X 轴 `2..4` 档 × 可选 Y 轴 `1..4` 档）；
   - 展开后的每一格 `BatchSweepCellSpec` 始终以单张潜空间（`batch_size = 1`）交由 `QueueScheduler.submitWorkspace` 串行执行，仅当前一格进入 `succeeded` 后才提交下一格，支持 `targetQueue: 'normal' | 'idle'`（立即执行或投入「离开电脑 · 闲时队列」错峰后台执行）。
2. **同底座温热续跑与尾单 Auto-Purge 闭环（继承 `R2-16` 锁语义）**：
   - `SubmitWorkspaceParams` 新增可选 `deferAutoPurge?: boolean`（默认 `false`）：同一批次内非末格（`cellIndex < totalCells - 1`）且底座架构不变时传 `deferAutoPurge: true`，避免格间重复卸载/冷加载大模型；
   - 当**最后一格完成**、**用户中途取消批次**、**闲时队列因用户回电脑暂停**或**任一格失败/死锁终止**时，必须确保触发 `QueueScheduler` 共享幂等 `POST /free` Auto-Purge，严守 `R2-16` 互斥锁与 `modelsPotentiallyLoaded` 状态真实性。
3. **全格前置静态红线预检与静默死锁安全断路（继承 `R1-08`～`R1-10`）**：
   - 批次开跑前必须先对展开后的**全部 `1..N` 格 AST** 逐格执行 `compileWorkspaceOnHost` 预检（含掩码实测、三条 RX 9070 XT 崩溃红线、GGUF 校验与 `forbiddenSeeds` 核查）。**任一格存在 `BLOCK` 诊断（如 Krea 2 挂 `>= 25%` 大遮罩时 X 轴扫描 `CFG > 1.0`），整批必须以 `0` 入队副作用前置拒绝并指明违规格**；
   - 运行途中若第 `k` 格触发 Watchdog 静默死锁（`deadlocked_terminated`），8s 重启并拉黑该 `forbiddenSeed` 后，`BatchSweepManager` 立即将批次置为 `partial_stopped`，**严禁重跑同 Seed 且自动停止后续未跑格子**（前 `k-1` 格已出成图完整保留）；
   - 中途取消（`POST /api/sweep/cancel`）立即将未提交格子标为 `skipped_cancelled`，并对在跑单格复用 `QueueScheduler.cancelJob` 等待 `/interrupt` 栅栏收口。

### 12.2 受控调参维度与零外部依赖 PNG 总览海报合成（`src/compiler/sweep-expander.ts` + `src/host/xy-grid-compositor.ts`）

1. **双模式与受控维度（`src/shared/types.ts`）**：
   - `mode: 'seed_draw'`：基于当前画布配方派生 `count`（`2 | 4 | 8`）个互不重复且避开 `forbiddenSeeds` 的随机正整数 Seed；
   - `mode: 'xy_grid'`：默认锁定同一基准 Seed 控制变量，支持 `SweepAxisKind`：
     - `'seed'`（多指定/随机种子）、`'steps'`（采样步数 `4..60`）、`'cfg'`（引导系数 `1.0..15.0`，Krea 2 解锁 `> 1.0` 时显式置 `cfgExpertUnlocked: true` 交由红线 3 裁决）、`'denoise'`（`0.10..1.00`，校验主链含启用态 `Img2Img`/`Inpaint`）、`'lora_strength'`（`0.0..1.5`，同步更新主链目标 LoRA 的 `strengthModel`/`strengthClip`）、`'controlnet_strength'`（`0.0..1.5`，更新主链 `controlnet_guidance`）、`'prompt_variant'`（正向提示词变体后缀或片段替换）、`'tier'`（三档安全画幅对照）。
2. **纯 Node 内置 `zlib` 非隔行 PNG 表头拼图器（`xy-grid-compositor.ts`）**：
   - **零 C++ 原生依赖**（严禁引入 `sharp` / `canvas` 等二进制包，保障 `T017` 免环境即装即用）：解码已完成格的 8-bit PNG 位图，按等比信箱缩放（不拉伸变形）拼合为 `N × M` 网格，顶部与左侧渲染清晰的参数表头栏（内置无乱码点阵字形渲染 ASCII 参数名/数值/Seed，中文长变体映射为 `V1..V4` 索引并在画廊记录元数据完整保留中文原文）；
   - 输出标准非隔行 8-bit PNG 并经 `GalleryLibrary.recordCompletedJob` 自动固化入 `<ComfyUI-Shared>/gallery/assets/`（携带基准配方快照），重启 `DSH NEXT` 永不丢失。

### 12.3 Host API、SSE 推送、第 11 工具 `comfy_batch_sweep` 与前端工坊 UI

1. **Host API 与 SSE**：
   - 路由：`GET /api/sweep/status`、`POST /api/sweep/preview`（0 副作用全格静态预检）、`POST /api/sweep/start`、`POST /api/sweep/cancel`、`POST /api/sweep/apply-cell`（将选定单元格完整参数与锁定 Seed 剥离瞬态字段后回写主画布，**强制 `review_first` 绝不静默出图**）；
   - SSE：新增 `'sweep_updated'`（及 `snapshot.activeSweep`），实时同步每格状态、缩略图 URL 与合成总览海报 URL。
2. **第 11 个 Agent Tool `comfy_batch_sweep`**：
   - 在 `COMFY_AGENT_TOOL_NAMES`、`src/host/tools.ts`、`COMFY_TOOLVIEW_KEYS` 与 `ComfyToolViewCard.tsx` 全链路注册（`action: 'status' | 'plan_seed_draw' | 'plan_xy_grid' | 'cancel' | 'apply_cell'`，遵守 `exec.signal` 取消）；
   - **严守非静默出图门禁**：`review_first` 模式下 `plan_seed_draw` / `plan_xy_grid` 仅创建通过静态预检的 `draft_awaiting_approval` 批次草案并唤起前端确认（`queueDepth === 0`），必须经人工确认后才启动串行队列。
3. **前端交互（顶栏分裂菜单 + `BatchSweepDrawer.tsx` + 预览舞台进度胶囊）**：
   - 顶栏「生成 ▾」分裂菜单整合 **「🎲 2 连抽 / 4 连抽 / 8 连抽（串行安全）」** 与 **「📊 X/Y 参数对比网格…」**，顶栏及舞台在批次运行中实时展示 `批次 k / N` 进度与「停止剩余格」按钮；
   - `BatchSweepDrawer` 提供连抽/网格双页签、常用调参快捷模板、全格红线预检提示、交互式结果矩阵（支持单格放大、钉为舞台对比基准 A、一键采纳该格参数与 Seed 回画布）及总览对比海报预览下载，完美适配 `body[data-ds-dark-theme]`、`460px` 右栏窄态、`corner-shape: round` 与分层 `Esc` 关闭。

---

## 13. 内测预览版（`0.2.0`）全通道一键安装/更新与零配置存储自适应契约（`T017` 冻结）

1. **内测先行版 SemVer 规范（`0.2.0`）**：
   - 在正式进入 `1.0.0` 前采用 `0.2.0` 系列递增版本号（`0.2.0` → `0.2.1` → `0.3.0`），向用户明确传达「持续演进内测版（Preview）」定位，同时完全兼容 `@deepseek-ai/dsh-plugin-manager`（`update: 'registry'` / `'git'`）与 `@deepseek-ai/dsh-plugin-market-index` 的稳定流版本发现，确保后续版本可在 DSH 内直接触发一键检测与一键升级（失败自动回滚）。
2. **DSH 内置插件管理器直装零配置存储自适应（`src/host/index.ts`）**：
   - 当用户通过 `DSH → 设置 → 插件 → 安装` 直接从 `npm`、插件市场或 Release `.tgz` 安装（未运行本地挂载脚本、初始 `Config` 为默认空值）且本机不存在默认 `E:\Comfy-Desktop\ComfyUI-Shared` 时，宿主 `apply()` 自动将共享资产根目录持久化回退至 `<DSH_HOME>/storages/comfy-scratch-shared` 并按需初始化基础目录结构，使作品画廊、自定义模板、仿真显卡画像与已下载 LoRA 开箱可用且跨插件更新永久保留；`VITEST` 单测沙盒在未显式注入 `dshHome` 时保持 `os.tmpdir()` 隔离，零污染宿主 `~/.dsh`。
3. **三通道安装与一键更新发行体系**：
   - **通道 A（公共 `npm` + `dsh-index.json` 官方 `format: 1` 插件市场索引）**：`scripts/build-market-index.mjs` 生成内联 `< 32 KiB` SVG 图标、双语元数据与版本列表的 `dsh-index.json`，配合 `npm`（国内自动回退 `registry.npmmirror.com`）实现免 Git、免代理输入包名一键安装与已安装页一键更新；
   - **通道 B（GitHub Release 固定名预编译包 `dsh-plugin-comfy-scratch.tgz`）**：支持在 DSH 插件页粘贴固定 `releases/latest/download/dsh-plugin-comfy-scratch.tgz` 直链或选取本地 `.tgz` 一键安装；
   - **通道 C（免 Node/Git 离线双击安装/更新包 `win-installer.zip`）**：`scripts/dsh-profile-mount.mjs` 扩展 `--tarball <path.tgz>` 免源码挂载，`scripts/build-release-bundle.mjs`（`npm run release:pack`）使用纯 Node `zlib` 生成含 `一键安装或更新到DSH.bat` / `一键卸载回滚.bat`（自动复用朋友电脑 `DSH NEXT` 内置 `node.exe`）与 `SHA256SUMS.txt` 的完整发行产物，并由 `.github/workflows/release.yml` 在推送 `v*` 标签时自动门禁验证与发布。
