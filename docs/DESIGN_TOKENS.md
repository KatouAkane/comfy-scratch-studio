# `dsh-plugin-comfy-scratch` 视觉规范与交互设计令牌（T000）

> 状态：**FROZEN v1.0（原生对齐本机 `@deepseek-ai/dsh-client-ui-theme@0.2.2-rc.3`）**
> 适用范围：React 现代类 Scratch 积木画布、右侧会话伴随栏、左侧宽屏工作台、Pop-out 独立预览窗及审批抽屉。

---

## 1. 宿主 `dsh` 原生主题对齐基线（实测 CSS 变量映射）

### 1.1 亮/暗色切换铁律
实读 `@deepseek-ai/dsh-client-ui-theme` (`src/styles/design-platform.css`、`base.css`、`corner-shape.css`、`gradient-shadow-text.css`) 确认：
- **唯一权威暗色选择器**：`body[data-ds-dark-theme]`（**严禁**仅用 `@media (prefers-color-scheme: dark)` 或 `.dark` 类名，因为用户可在 `dsh`「设置 → 通用」手动锁定浅色或深色！）。
- **圆角与超椭圆守卫**：`dsh` 全局注入了 `@supports (corner-shape: superellipse(1.5))`；凡使用胶囊圆角（`border-radius: 999px`）或正圆（`border-radius: 50%`）的元素（如状态点、圆形槽口徽章、模式切换滑块），**必须显式配对声明 `corner-shape: round`**，防止超椭圆将正圆压扁变形。
- **字体与字号自适应**：统一继承界面字体 `var(--dsw-font-family)`、代码/Seed/参数字体 `var(--ds-font-family-code)`（已专门规避 Windows 中文回退宋体问题），正文字号跟随 `var(--dsh-content-font-size, 14px)` 与次级字号 `var(--dsh-content-font-size-secondary, 13px)`。

### 1.2 表面、描边与对比层级映射表
插件内部所有语义变量（`--cs-*`）一律桥接自 `--dsw-*`，禁止散落硬编码背景灰阶：

| 插件 Token | 宿主映射值 | 浅色实测表现 | 深色 (`body[data-ds-dark-theme]`) 实测表现 | 用途 |
| :--- | :--- | :--- | :--- | :--- |
| `--cs-bg-canvas` | `var(--dsw-alias-bg-base)` | `#FFFFFF` | `rgb(21, 21, 23)` (`neutral-bluish-950`) | 右栏面板与主画布底色（与会话列无缝融为一体） |
| `--cs-bg-dotgrid` | `var(--dsw-alias-border-l2)` | `rgba(0,0,0,0.10)` | `rgba(255,255,255,0.12)` | Scratch 画布 `16px` 微距点阵网格点色 |
| `--cs-surface-card` | `var(--dsw-alias-card-fill)` | `rgb(250, 250, 250)` | `rgb(33, 33, 35)` (`neutral-850`) | 积木抽屉、预览舞台底托、LoRA 候选卡 |
| `--cs-surface-elevated` | `var(--dsw-alias-bg-layer-2)` + `var(--dsw-elevation-panel)` | 纯白 + `0.5px` 发丝描边柔光 | `rgb(44, 44, 46)` + `0.5px` 发丝亮边 | 悬浮工具条、审批弹窗、画中画预览舞台 |
| `--cs-surface-hover` | `var(--dsw-alias-interactive-bg-hover)` | `rgba(38,49,72,0.06)` | `rgba(255,255,255,0.08)` | 图标按钮、预设胶囊、抽屉分类行悬停 |
| `--cs-border-subtle` | `var(--dsw-alias-border-l2)` | `rgba(0,0,0,0.10)` | `rgba(255,255,255,0.12)` | 区域分割线、只读参数胶囊描边 |
| `--cs-text-primary` | `var(--dsw-alias-label-primary)` | `rgb(15, 17, 21)` | `rgb(249, 250, 251)` | 标题、核心状态、输入框正文（对比度 > 13:1） |
| `--cs-text-secondary` | `var(--dsw-alias-label-secondary)` | `rgb(97, 102, 107)` | `rgb(207, 211, 214)` | 辅助说明、步进耗时、触发词副标题 |
| `--cs-text-tertiary` | `var(--dsw-alias-label-tertiary)` | `rgb(129, 133, 140)` | `rgb(173, 178, 184)` | 时间戳、哈希前缀、空闲提示 |
| `--cs-focus-ring` | `var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))` | `#4176E6` | `#7AAAFF` | 键盘无障碍聚焦环（`2px`） |

---

## 2. ComfyUI 七色统一模块配色与统一槽口符号体系

> **设计核心原则**：拒绝原版 ComfyUI 连线“意大利面”杂乱感，将同一功能域的所有节点与槽口**高度收敛为同一种模块主色 + 同一种几何槽口符号**。特别是 **VAE 模块**（无论模型自带 VAE、独立 `VAELoader`、`VAEEncode` 还是锁死 `512/64` 的 `VAEDecodeTiled`），在积木块体、输入凹槽、输出凸块及状态徽章上**全局统一使用「翡翠绿」与「正六边形槽口 `⬡`」**，一眼杜绝误插！

| 模块域 (`category`) | 模块名称 | 槽口类型 (`slotType`) | 槽口几何符号 | 浅色积木填充 / 描边 | 深色积木填充 / 描边 | 块内标题与控件文字 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`preset_hat`** | **总控与硬件档位（橙色帽块）** | *(顶帽入口，无上凹口)* | `⌒` 弧顶帽 | `#EA580C` / `#C2410C` | `#C2410C` / `#FB923C` | `#FFFFFF`（高对比纯白） |
| **`model`** | **模型底座（Checkpoint / UNet）** | `MODEL_PIPE` | `◆` 菱形槽 | `#3B5BDB` / `#2B44B8` | `#364FC7` / `#748FFC` | `#FFFFFF` |
| **`lora`** | **LoRA 风格微调链** | `LORA_CHAIN` | `◈` 双尖胶囊槽 | `#7C3AED` / `#5B21B6` | `#6D28D9` / `#A78BFA` | `#FFFFFF` |
| **`conditioning`** | **提示词条件（CLIP 正/负向）** | `CONDITIONING_TEXT` | `●` 正圆槽 | `#D97706` / `#B45309` | `#B45309` / `#FBBF24` | `#FFFFFF`（输入框内底色分明） |
| **`sampler`** | **潜空间画幅与 KSampler** | `LATENT_TENSOR` | `▣` 圆角方槽 | `#DB2777` / `#9D174D` | `#BE185D` / `#F472B6` | `#FFFFFF` |
| **`vae`** | **VAE 统一变分编解码（翡翠绿）** | **`VAE_UNIFIED`** | **`⬡` 统一正六边形槽** | **`#059669` / `#047857`** | **`#047857` / `#34D399`** | **`#FFFFFF` + `🔒 512/64` 翡翠徽章** |
| **`image_io`** | **像素图像、遮罩与纯像素放大** | `IMAGE_PIXELS` / `MASK_ALPHA` | `▲` 梯形槽 / `◐` 半圆槽 | `#0284C7` / `#0369A1` | `#0369A1` / `#38BDF8` | `#FFFFFF` |

### 2.1 架构徽章（`ModelArch` 视觉防呆）
每块涉及底座专属资产的积木右上角均带有一枚紧凑架构胶囊（`height: 18px`, `font-size: 11px`, `corner-shape: round`）：
- **`KREA 2 · 自然语言`**：深青金底徽章，提示用户输入电影级自然语言长句，并在积木内显式展示 `CFG 1.0 🔒`。
- **`ILLUSTRIOUS · TAGS`**：樱粉靛蓝底徽章，提示词输入框自动切换为 **Danbooru 标签胶囊编辑器**（输入逗号自动成签、点击开关权重 `(tag:1.15)`）。
- **`UNIVERSAL · 通用`**：中性半透明徽章（如 `image_pixel_upscale`、`image_output_stage`）。

---

## 3. React 现代类 Scratch SVG 凸榫几何与磁吸防呆规范

摒弃早期儿童向圆肿卡通风，采用**现代工业级扁平微立体 SVG 几何**（受 Linear / Figma / Scratch 3.0 精密网格启发）：

### 3.1 标准几何尺寸常量（1x CSS 像素，支持缩放 `0.75x ~ 1.25x`）
- **块体圆角**：外轮廓圆角 `R = 8px`（`--dsw-radius-sm`），顶部高光内描边 `inset 0 1px 0 rgba(255,255,255,0.22)`。
- **纵向执行流凸榫（Top Notch / Bottom Tab）**：
  - 距左边缘偏移：`notchStartX = 20px`
  - 梯形凸榫总宽：`notchWidth = 28px`（上底 `28px`、下底 `18px`、`45°` 精密斜切倒角 `chamfer = 5px`、深度 `notchDepth = 6px`）
  - **帽积木（`hat_workflow_entry`）**：无顶部凹槽，顶部为平滑非对称微拱冠（左拱高 `10px` 渐收至右平顶），一眼识别整条工作流的唯一执行起点。
  - **终端积木（`image_output_stage`）**：底部平封无凸榫，象征出图落盘终点。
- **内嵌参数槽口（Typed Input Sockets）**：
  - 最小高度 `28px`，水平内边距 `10px`，内部空置时绘制对应模块配色的半透明内凹阴影（`rgba(0,0,0,0.22)`）及左侧 `14×14px` **槽口几何符号（如 VAE 统一绘制翡翠绿 `⬡`）**。

### 3.2 拖拽磁吸与不兼容拒绝动效
1. **合法靠近（距离 `<= 24px` 且 `slotType` + `ModelArch` 全匹配）**：
   - 目标凹槽亮起 `2px` 翡翠绿/亮白磁吸预览幽灵影（`opacity: 0.65`），松手瞬间 `120ms cubic-bezier(0.2, 0.9, 0.3, 1)` 吸附落位。
2. **类型或架构不兼容靠近（如将 Illustrious LoRA 拖向 Krea 2 积木链，或将普通图片拖向翡翠绿 `⬡ VAE` 槽口）**：
   - **严禁吸附**！目标槽口切换为珊瑚红虚线框（`var(--dsw-alias-state-error-secondary)`），松手时被拖积木自动回弹原位并触发 `180ms` 横向微抖动（`±4px`），同时在槽口旁浮出 2.8 秒精简气泡说明原因（例：`「架构隔离：Illustrious (SDXL) LoRA 不可混入 Krea 2 积木链」`）。
3. **三条红线静态诊断内联高亮**：
   - **`BLOCK` 级红线**：违规积木外围包裹 `2px solid var(--dsw-alias-state-error-primary)`，顶部运行按钮自动置灰锁死并变为「存在 1 项硬件红线阻断 · 点击一键修复」。
   - **`WARN` 级告警**（如高档手动挂载第二 KSampler）：积木右侧浮现琥珀黄 `⚠ 25~32 s/it 慢速风险` 徽章（`var(--dsw-alias-state-warn-primary)`），不阻断手动点击运行但清晰告知代价。

---

## 4. 顶栏双控开关与两大快捷预设交互规范

### 4.1 顶部全局控制栏（高度 `44px`，紧凑单行）
从左至右固定排布：
1. **执行门禁双态分段开关（`SegmentedControl`）**：
   - **`🔍 先审积木再跑`（`review_first`，安全推荐默认）**：无论用户在聊天里怎么让 DeepSeek 改画布，AI 只负责把积木拼好、高亮变更块并停在待审态，必须用户亲手点「▶ 生成」才入队。
   - **`⚡ 自动直出`（`auto_run`）**：对话生成合法积木后自动入队出图；**但「下载线上 LoRA」与「启动云端/本地炼丹」永远强制弹窗人工确认，显示锁形图标提示不受豁免**。
2. **硬件安全三档快速选择器（联动帽积木）**：
   - `🛡 保底 720p+像素超分` ｜ `⚖ 中档 864p (默认 1.9s/it)` ｜ `🎬 高档 1080p`
3. **电脑解放状态胶囊**：
   - 实时显示 `ComfyUI 未启动 (0MB)` / `运行中 · 1.9 s/it` / `已释放显存 (Auto-Purge)` + 一键 `🧹 释放显存` 与 `🌙 闲时队列 (n)` 入口。

### 4.2 双快捷预设胶囊栏（「一键开箱即画」核心体验）
位于画布顶部工具条最显眼位置，并排提供两枚带微光材质图标的胶囊卡片（圆角 `var(--dsw-radius-md)` `12px`）：

| 预设按钮文案 | 绑定架构与默认档位 | 一键展开的标准积木链（含可随时微调的开放槽口） | 默认提示词体验 |
| :--- | :--- | :--- | :--- |
| **🎬 打破次元壁·电影实拍光影** | **Krea 2 Turbo** + `中档 1536×864`（12步，`cfg=1.0 🔒`） | `橙色帽积木(中档)` → `皇家蓝 Krea 2 三件套加载器` → `紫罗兰 LoRA 挂载槽(空置待选)` → `琥珀金自然语言光影提示词块` → `洋红 1536×864 单遍采样器` → `翡翠绿统一 VAE Tiled (512/64 🔒)` → `青蓝舞台输出块` | 预填电影级光学叙事骨架（`35mm Kodak Vision3 500T 胶片实拍感、自然皮肤纹理、体积逆光与浅景深虚化`），光标自动聚焦在**主体描述填空区** |
| **🎨 细腻笔触·二次元壁纸** | **Illustrious (SDXL)** + `中档 1344×768` + `后期纯像素放大 1.5x`（零第二 KSampler） | `橙色帽积木(中档)` → `皇家蓝 Illustrious 加载器` → `紫罗兰画风 LoRA 槽` → `琥珀金 Danbooru 标签胶囊正/负向块` → `洋红单遍采样器(24步/CFG 5.5)` → `翡翠绿统一 VAE Tiled (512/64 🔒)` → `青蓝纯像素高清放大块` → `青蓝舞台输出块` | 预置 `masterpiece, best quality, ultra-detailed illustration, delicate painterly brushstrokes, atmospheric lighting` 品质签与标准防崩负向签，光标聚焦在**角色/场景标签输入胶囊** |

- **防误覆盖保护**：若当前画布已有用户手改且未保存的自定义积木栈，点击任一快捷预设不会直接冲掉内容，而是先记入 `Undo` 历史栈并在底部弹出 5 秒可一键 `撤销 (Ctrl+Z)` 的轻提示条（遵循 `dsh-media-desk` 同款无打扰 Undo 范式）。

---

## 5. 右侧停靠舞台 + Pop-out 独立预览窗与恢复交互

### 5.1 右侧停靠面板（`sidebar.right.pane.tab`）自适应双区布局
- **宽度 `360px ~ 560px`（聊天伴随态）**：采用**上舞台（可折叠/可拖拽高度 `220px~340px`）+ 下积木画布**纵向分栏；顶部带 `⧉ 浮窗 (Float)`、`↗ 独立窗口 (Pop-out)` 与 `⛶ 全屏` 三枚紧凑图标按钮（`28×28px`，对齐 `dsh` 原生 Header 按钮圆角）。
- **宽度 `>= 780px`（全屏态或左栏 `main` 宽屏工作台）**：自动通过 CSS `@container (min-width: 780px)` 切换为**左积木箱+大画布（58%）/ 右高清预览舞台+历史胶片条（42%）**横向双栏布局。

### 5.2 实时去噪预览与死锁恢复提示条
1. **渐进去噪动画**：运行期间实时渲染来自 ComfyUI WS（或 RX 9070 XT 仿真器）的去噪预览帧，底部叠加半透明毛玻璃遥测胶囊：`Step 7/12 · 1.88 s/it · Seed 849201442 · Tile 512/64`。
2. **Watchdog 静默死锁恢复条（高辨识度零焦虑交互）**：
   - 当触发 10 分钟静默死锁自动 8 秒重启后，预览窗显示温和但清晰的琥珀色恢复卡片：
     - 标题：`检测到 RX 9070 XT 底层静默卡死，已自动重启后端（8s 恢复就绪）`
     - 说明：`为避免相同随机种子在同一算子再次死锁，已按安全铁律停止重排原 Seed（#849201442）。`
     - 主操作按钮：**`🎲 换新 Seed 并降一档安全重试`**（旁附次按钮 `仅换新 Seed 原档重试`）。
3. **多源 LoRA 确认卡片与炼丹审批单**：
   - 统一采用 `dsh` 原生 `Modal` / 抽屉规范，LoRA 卡片固定 `3:4` 封面缩略图、醒目 `.safetensors` 绿色安全勾标、底座兼容色标与复制触发词按钮；炼丹审批单固定展示「目标底座 | 筛选后有效图张数 | 预计耗时 | 云端预估费用」四宫格指标卡。
