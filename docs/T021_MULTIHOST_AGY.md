# `T021` 多宿主底座与 Antigravity MCP App 插件架构冻结（`v0.3.0` 规划）

> **状态**：已通过 `/grill-me` 全分支对齐冻结（2026-12-07），作为 `T021-A / T021-B / T021-C` 施工契约。  
> **总目标**：在保持 `dsh-plugin-comfy-scratch`（`v0.2.3`，36 套件 277 测试与 DSH 发版链路）**100% 零破坏兼容**的前提下，抽离平台无关的 `HostAdapter` / `HostStorageAdapter` / `ClientBridge` 内核接口，首站落地 **Antigravity MCP App 插件（`comfy-scratch`）**，并为后续其他 AI 桌面端（通用 MCP Apps）及独立桌面应用（Electron/Tauri）奠定同一套零重写底座。

---

## 1. 六项已冻结架构决策

| 维度 | 冻结方案 | 关键约束与收益 |
| :--- | :--- | :--- |
| **1. 仓位与目录演进** | **原仓无破坏演进** | 保留根包名 `dsh-plugin-comfy-scratch`、全部既有测试与 `npm run check` / `release:pack`；新增 `src/adapters/agy/` 与独立构建产物 `dist/agy-plugin/` + `sync-agy-plugin.ps1`；待未来引入 Electron/Tauri 大体积依赖时再按需拆包。 |
| **2. AGY 入口与工具面** | **双入口完整工作台 + 全量 11 工具** | 注册 `open_comfy_scratch`（挂载 `ui://comfy-scratch/app.html`，`entrypoints: [aux_pane, global]`）+ 原有全部 **11 个 Comfy 操控工具**为标准 MCP Tools；下载线上 LoRA 与启动云端炼丹仍强制人工审批，不受自动模式豁免。 |
| **3. 沙箱通信与安全桥** | **内嵌 `127.0.0.1:0` 鉴权 HTTP/SSE 桥** | MCP Server 进程启动纯 Node `LocalStudioServer`（随机端口 + 每次启动 256-bit 随机令牌 + 严格 Origin/Host 与 CORS 校验），在 `ui://` 资源 `_meta.ui.csp` 精准放行该环回端口的 `connectDomains` 与 `resourceDomains`；100% 复刻现有 `StudioStore`、实时去噪 SSE、画廊大图、手绘遮罩上传，并支持浏览器一键 Pop-out 独立舞台（同时直接作为未来独立桌面版/Web 版后端）。 |
| **4. 多宿主存储与共存** | **`HostStorageAdapter` 分层存储** | 重资产（模型、作品画廊、自定义模板）统一共享 `ComfyUI-Shared`，首次启动复用 `distro-detector.ts` 自动发现本机已有 ComfyUI / DSH 路径；宿主配置与 `last-workspace.json` 按宿主隔离（DSH 走原 Profile，AGY 走 `${PLUGIN_DATA}`，未来桌面版走 `%APPDATA%\ComfyScratchStudio\`）；沿用 `externalUnmanaged` 和平附着防双开 `:8188`。 |
| **5. 非 DSH 设置面板** | **环境抽屉内置「设置」标签页** | 受 `hostCapabilities.showBuiltinSettingsTab` 控制：AGY 与未来独立桌面版默认开启，DSH 保持原生 `schemastery` 设置页兼容（未来一行开关即可全端统一）。支持代理/地址/超时/Auto-Purge/低优先级及脱敏密钥管理（只写不回传明文）。 |
| **6. AGY 双向对话联动** | **原生 `sendMessage` / `updateModelContext` 联动** | 仅在 `aux_pane` 且宿主具备对应 capability 时显示「发给当前对话」按钮；**只推送纯文本文件路径、Seed 与配方摘要**（严禁把大图字节塞进主对话，严格遵守图像缓存隔离铁律）；对话中 `bunko-illustrator` 可直接通过 `comfy_workflow_import` 加载 `*_scratch_recipe.json` 并唤醒右侧栏进入手绘局部重绘。 |

---

## 2. 平台无关核心接口契约（`T021-A`）

### 2.1 后端宿主抽象（`src/core/host-adapter.ts`）

从 `src/host/index.ts` 抽离与 `@deepseek-ai/cordis` / `@deepseek-ai/schemastery` 的直接耦合，由各宿主适配器实现极薄的 `ComfyHostAdapter`：

```ts
export type HostPlatformKind = 'dsh' | 'agy_mcp' | 'standalone_desktop' | 'generic_mcp';

export interface HostCapabilities {
  readonly platform: HostPlatformKind;
  readonly showBuiltinSettingsTab: boolean;
  readonly supportsNativeFloat: boolean;
  readonly supportsBrowserPopout: boolean;
  readonly supportsChatBridge: boolean;
}

export interface HostStorageAdapter {
  /** 宿主官方持久化状态目录（DSH Profile / AGY ${PLUGIN_DATA} / Desktop %APPDATA%） */
  readonly stateDir: string;
  /** 零配置回退 ComfyUI-Shared 路径（未配置真实路径且非仿真态时使用） */
  readonly fallbackSharedDir: string;
  readSettings(): ComfyScratchSettings;
  writeSettingsPatch(patch: Partial<ComfyScratchSettings>): Promise<ComfyScratchSettings>;
}

export interface ComfyHostAdapter {
  readonly capabilities: HostCapabilities;
  readonly storage: HostStorageAdapter;
  registerHttpPrefix(prefix: string, handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): () => void;
  registerAgentTools(definitions: readonly ComfyAgentToolDefinition[]): () => void;
  authorizeRequest(req: IncomingMessage): { readonly ok: boolean; readonly status?: number; readonly reason?: string };
  buildPopoutStageUrl(req: IncomingMessage): { readonly url: string | null; readonly reason?: string };
  onDispose(fn: () => void | Promise<void>): void;
}
```

### 2.2 前端运行时桥接（`src/client/runtime-bridge.ts`）

将 `studio-store.ts`、`InpaintMaskModal.tsx` 与 `popout-controller.ts` 中写死的相对路径 `comfy-scratch/api/...` 收拢为可注入的 `ClientTransportConfig`：

```ts
export interface ClientRuntimeBridge {
  /** DSH 下为 `'comfy-scratch'`；AGY / Standalone 下为 `'http://127.0.0.1:<port>/comfy-scratch'` */
  readonly apiBaseUrl: string;
  /** 非同源环回桥令牌：fetch 写入 `X-Comfy-Scratch-Token`，EventSource & <img> 追加 `?token=` */
  readonly authToken?: string;
  readonly capabilities: HostCapabilities;
  openExternalUrl?(url: string): Promise<void>;
  sendPathToConversation?(payload: {
    readonly title: string;
    readonly imagePath?: string;
    readonly recipePath?: string;
    readonly seed?: number;
    readonly summaryText: string;
  }): Promise<void>;
}
```

### 2.3 内置脱敏设置 API（新增）

- `GET /comfy-scratch/api/settings`：返回全部非敏感设置项（`comfyBaseUrl`、`proxyUrl`、`watchdogSilentMs`、`autoPurgeIdleMs`、`belowNormalPriority`、`hostCapabilities`）以及敏感密钥的**纯布尔状态**（`secretsConfigured: { civitaiApiKey: boolean, hfToken: boolean, cloudTrainerApiKey: boolean }`），**绝对禁止在任何响应或 SSE 快照中回传明文密钥**。
- `POST /comfy-scratch/api/settings`：原子写入更新后的非敏感项；密钥字段仅在显式提供非空新值时覆写，或传 `clearSecrets: ['civitaiApiKey']` 时清空；同步触发现有运行态热更新（Watchdog 超时、Auto-Purge、代理配置与 `belowNormalPriority`）。

---

## 3. Antigravity MCP App 适配器设计（`T021-B`）

### 3.1 产出的独立 AGY 插件包结构（`dist/agy-plugin/` → `~/.gemini/config/plugins/comfy-scratch/`）

```text
comfy-scratch/
├── plugin.json            # 仅含官方白名单字段 (name/displayName/version/description/logo/suggestedPrompts)
├── mcp_config.json        # node "${PLUGIN_ROOT}/server/index.mjs" "--data-dir=${PLUGIN_DATA}"
├── assets/logo.svg        # 复刻 icon.svg (>=128x128 方形 10% 留白高对比)
├── rules/AGENTS.md        # 无 frontmatter 常驻提示：AGY 下使用 comfy-scratch 与 RX 9070 XT 红线说明
├── server/index.mjs       # 单文件 Node ESM：LocalStudioServer + McpServer (1+11 工具 + ui:// 资源)
└── ui/app.html            # 单文件自包含 HTML（内联 React 18 + @modelcontextprotocol/ext-apps + ComfyScratchWorkbench）
```

### 3.2 MCP Tool 与 `ui://` Resource 契约

- Resource URI：`ui://comfy-scratch/app.html`，MIME：`text/html;profile=mcp-app`，`_meta.ui`：
  ```json
  {
    "prefersBorder": false,
    "csp": {
      "connectDomains": ["http://127.0.0.1:<ephemeralPort>"],
      "resourceDomains": ["http://127.0.0.1:<ephemeralPort>"]
    }
  }
  ```
- 主入口工具 `open_comfy_scratch`（全部参数可选，支持空参 `{}` 启动）：
  - `_meta["ui"]["resourceUri"] = "ui://comfy-scratch/app.html"`
  - `_meta["com.google.antigravity/ui"]["entrypoints"]`:
    - `{ "type": "aux_pane", "title": "Comfy 积木工坊" }`
    - `{ "type": "global", "title": "Comfy 积木工坊" }`
  - `structuredContent` 下发 `{ apiBaseUrl, authToken, surfaceHint, capabilities, initialView }`（`< 8 KB`，绝不触碰 1 MiB 轨迹上限）；
  - 可选参数 `recipePath`：支持由 `bunko-illustrator` 直接传入 `*_scratch_recipe.json` 路径，打开面板同时自动载入画布并保持 `review_first` 门禁。
- 其余 11 个工具直接透传 `src/host/tools.ts` 的定义与 JSON Schema，并在执行完画布变更类工具后通过 SSE 实时推送给已打开的 AGY 面板。
- 主题自动同步：`app.onhostcontextchanged` 与初始化 `app.getHostContext()` 同步调用 `applyHostStyleVariables()`，并按 `ctx.theme === 'dark'` 切换 `document.body.dataset.dsDarkTheme`，使既有 `--dsw-alias-*` 亮/暗双色体系无缝融入 AGY。

### 3.3 本地环回桥安全硬红线（继承 R1/R2 审计标准）

1. `LocalStudioServer` 仅监听 `127.0.0.1` 随机端口（`port: 0`），严禁 `0.0.0.0`；
2. 每次进程启动使用 `crypto.randomBytes(32).toString('hex')` 生成会话令牌，采用 `crypto.timingSafeEqual` 校验；
3. 严禁 `Access-Control-Allow-Origin: *` 放开任意网站：仅对带合法 `X-Comfy-Scratch-Token` 的写/读请求放行，预检 `OPTIONS` 仅允许 `X-Comfy-Scratch-Token, X-Comfy-Scratch-Client, Content-Type`；
4. SSE (`GET /comfy-scratch/api/events?token=...`) 与媒体流 (`GET /comfy-scratch/api/media/view?...&token=...`) 均带 `Cache-Control: no-store` 且校验合法令牌，继承既有实根防逃逸校验。

---

## 4. 分期施工里程碑与门禁

- **`T021-A`｜宿主无关核心抽离 + 内置脱敏设置 API 与标签页**
  - 抽离 `ComfyHostAdapter` / `HostStorageAdapter` / `ClientRuntimeBridge`；
  - 落地 `GET/POST /api/settings`（脱敏写-only 密钥）与 `EnvironmentSetupDrawer` 内置「设置」标签页；
  - 门禁：`npm run check`（全部既有 36+ 套件 277+ 测试零回归 + 新增多宿适配器与脱敏设置单测）。
- **`T021-B`｜AGY MCP Server、单文件 HTML 构建、主题与双向联动 + 同步脚本**
  - 新增 `src/adapters/agy/`（`LocalStudioServer`、`McpServer` 1+11 工具、`client-entry.tsx`、`build-agy.mjs`、`sync-agy-plugin.ps1`）；
  - 落地 `aux_pane` 窄栏与 `global` 全屏自适应、主题同步、Pop-out `openLink` 与「发给当前对话」纯文本路径回传；
  - 门禁：代码轨 `npm run check` + 新增 AGY MCP 协议/令牌鉴权/单文件体积 `< 10 MiB` 单测 + 浏览器双轨视觉验收（亮/暗色 + 460px 右栏 + 全屏页）。
- **`T021-C`｜AGY 真机部署与 `bunko-illustrator` 闭环实测**
  - 运行 `sync-agy-plugin.ps1` 同步至 `~/.gemini/config/plugins/comfy-scratch/`，通过只读 `GetAllPlugins` 核验插件就绪；
  - 在 AGY 内实测打开侧栏/全屏工作台 + 从 `bunko-illustrator` 一键载入 `book-01` 配方重绘并回传路径。

---

## 5. 新会话 5 秒接力启动口令

> 在 Antigravity 打开 `d:\ai\gemini\Software Engineering`（推荐 `Gemini 4 Neon (XHigh)`），输入：  
> `读取 projects/dsh-plugin-comfy-scratch/PROJECT_RULES.md、PROGRESS.md 与 docs/T021_MULTIHOST_AGY.md，开始执行 T021-A（抽离宿主无关适配层与内置脱敏设置标签页），保持 DSH 全量门禁零回归。`
