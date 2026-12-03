# `dsh-plugin-comfy-scratch` 架构与核心契约冻结（T000）

> 状态：**FROZEN v1.0（基于本机 `@deepseek-ai/dsh@0.2.2-rc.3` + `dsh-desktop-next@2.0.23-next` 实读源码验证）**
> 适用范围：`T001`–`T007` 全部业务编码、单测、高保真仿真器与红队盲审（`R1`）唯一上游真源。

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
     且对所有 `POST` / `PUT` / `DELETE` 请求校验 `req.headers['sec-fetch-site']`（若存在且既非 `'same-origin'` 也非 `'none'`，立即返回 `403`）。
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
3. **Pop-out 独立预览窗双模适配（针对 Electron `setWindowOpenHandler` 实测约束）**：
   - 实读 `dsh-desktop-next/lib/main.js:6167` 确认：Electron 主窗口拦截 `window.open`，对 `http(s):` 调用系统浏览器 `shell.openExternal(url)` 并返回 `{ action: 'deny' }`，对 `dsh-app:` 直接丢弃；同时 `dsh-desktop-next/lib/webserver.js:44` 在关闭「允许浏览器访问」时拒绝外部浏览器直连主 WebServer。
   - **统一双模方案**：
     - **模式 A（窗口内悬浮画中画 Stage，零配置 100% 可用）**：一键将预览舞台切换为可自由拖拽缩放的置顶悬浮窗（或触发 `sidebarRight.float`）。
     - **模式 B（跨显示器 OS 级独立预览窗 Pop-out）**：
       - 在 `dsh web` 浏览器模式下：直接 `window.open('/comfy-scratch/stage', 'dsh-comfy-stage', 'popup=yes,width=960,height=640')` 打开同源独立窗口，经 SSE + `BroadcastChannel` 毫秒级同步；
       - 在 `DSH NEXT` 桌面端下：由 Host 插件按需在 `127.0.0.1:0` 启动仅限本机 Loopback、带一次性随机 Capability Token（`?ticket=<256bit-hex>`，HttpOnly Cookie 交换后即焚、仅暴露只读预览舞台与「换新 Seed 降档重试」受控回调）的轻量 Stage 伴生端口，通过 `window.open('http://127.0.0.1:<stagePort>/stage?ticket=...')` 触发系统浏览器/Edge App 独立窗口，彻底绕开 Desktop `ordinaryBrowserEnabled=false` 限制且不暴露主 `dsh` WebServer！插件卸载时随 `ctx.effect` 自动关闭该伴生监听器。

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
│   │   ├── stage-popout.ts          # Loopback 只读独立预览窗一次性 Ticket 服务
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
