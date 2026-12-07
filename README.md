# Comfy Scratch Studio · Comfy 积木工坊（内测预览版 `v0.2.3`）

> **⚠️ 内测预览版说明（Preview / Early Access `0.x`）**：本项目当前处于 `0.2.x` 早期公开测试与功能打磨阶段（尚未进入 `1.0.0` 正式版），功能细节与交互仍在持续迭代完善中，欢迎在 [Issues](https://github.com/KatouAkane/comfy-scratch-studio/issues) 反馈问题与建议。
>
> **🛡️ 永久免费与防倒卖声明（`PolyForm-Noncommercial-1.0.0`）**：本软件唯一官方免费发布主页为 `https://github.com/KatouAkane/comfy-scratch-studio`，仅供个人与非商业学习娱乐使用，**严禁任何形式的闲鱼/淘宝/知识星球售卖、付费整合包捆绑或收费代装**。如您通过任何付费渠道购得本安装包，请立即申请全额退款并举报卖家！

面向 **DeepSeek Harness (`dsh` / `DSH NEXT`)**（并预留多端 MCP / 独立桌面架构）的类 Scratch 模块化 ComfyUI 出图与炼丹工坊，深度适配 **NVIDIA CUDA（含 RTX 50 系 Blackwell NVFP4）** 与 **AMD Radeon RX 9070 XT（16G ROCm / Navi 48）**，双主力支持 **Krea 2 Turbo / Qwen-Image**（自然语言流）与 **Illustrious / SDXL**（Danbooru 标签流），并内置**全谱系 32 款显卡「零显存体验沙盒」**——**电脑未安装 ComfyUI、Python、Git 或 Node.js 亦可 100% 零配置开箱体验**。

---

## 一、零门槛安装与一键更新指南（无需装 Node.js / Git / Python）

> **数据永久保留与防撑爆 C 盘保护**：历史画廊成图与自定义模板独立保存在 `~/.dsh/storages/comfy-scratch-shared`（或您接入的非系统盘 ComfyUI 目录）中，**更新或重装插件绝不丢失任何作品与配置**；画廊内置 **200 张自动循环淘汰上限**（星标作品免淘汰），且一键部署几十 GB 大模型时**自动优先推荐剩余空间最大的非 C 盘（如 D:/E: 盘）并内置磁盘余量硬拦截**，绝不会静默塞爆 C 盘。

### 方式 1：在 DSH NEXT 软件内一键安装 & 一键更新（最推荐）

1. **通过 `npm` 包名直装（支持 DSH 内原生点按钮「一键更新」，国内自动走 `npmmirror` 镜像免代理）**
   - 打开 **`DSH NEXT → 设置 → 插件 → 安装插件`**，直接输入包名：
     ```text
     dsh-plugin-comfy-scratch
     ```
   - **后续一键更新**：当发布新版后，打开 **`DSH NEXT → 设置 → 插件 → 已安装 → dsh-plugin-comfy-scratch`**，在「版本」区域直接点击 **「更新」** 即可一键无损升级（若网络异常会自动回滚旧版）。
2. **通过 GitHub Release 预编译包直链或本地 `.tgz` 一键装**
   - 打开 **`DSH NEXT → 设置 → 插件 → 安装插件`**，粘贴固定最新版直链：
     ```text
     https://github.com/KatouAkane/comfy-scratch-studio/releases/latest/download/dsh-plugin-comfy-scratch.tgz
     ```
   - 或在 [Releases 页面](https://github.com/KatouAkane/comfy-scratch-studio/releases/latest) 下载 `dsh-plugin-comfy-scratch-0.2.3.tgz` 选择本地文件安装。
3. **通过 DSH「发现（自定义插件市场）」卡片浏览安装**
   - 在 **`DSH NEXT → 插件 → 发现 → 管理索引源`** 中添加以下索引链接即可卡片式浏览与一键安装/更新：
     ```text
     https://github.com/KatouAkane/comfy-scratch-studio/releases/latest/download/dsh-index.json
     ```

### 方式 2：纯离线双击安装 / 覆盖更新包（适合无代理或离线分享）

1. 在 GitHub Releases 下载 **`dsh-plugin-comfy-scratch-v0.2.3-win-installer.zip`** 并完整解压到任意文件夹；
2. 先完全退出 **DSH NEXT**（含右下角系统托盘图标）；
3. 双击运行 **`一键安装或更新到DSH.bat`**（自动调用本机 `DSH NEXT` 自带的内置运行时并创建 SHA-256 配置快照备份）；
4. 重新打开 **DSH NEXT**，在右侧会话伴随栏或左侧导航栏点击 **「Comfy 积木工坊」** 即可使用！
   - **覆盖更新**：日后下载新版 `.zip` 解压后再次双击 `一键安装或更新到DSH.bat` 即可无损升级；
   - **无损卸载**：退出 DSH NEXT 后双击 `一键卸载回滚.bat`（或在 DSH 插件设置页直接卸载）。

---

## 二、核心能力一览

1. **七色类 Scratch 积木画布 + 双架构磁吸防呆 + 持久化模板库**
   - Krea 2 Turbo 与 Illustrious 跨架构错接时自动拒绝吸附并高亮提示；支持一键保存自定义模板卡片（持久化落盘 `templates/custom-presets.json`），内置撤销/重做与「自动直出 ↔ 先审积木再跑」门禁切换。
2. **RX 9070 XT 16G 三条实测崩溃红线静态拦截 + GGUF 低显存量化推理 + 野生工作流体检**
   - 前置 AST + 后置 `ComfyPromptGraph` 双重锁死：`VAEDecodeTiled` 强制 `512/64`、保底/中档强制单遍 KSampler + 纯像素放大、Krea 2 大遮罩重绘阻断 `CFG > 1.0`；
   - 内置 `.gguf` v2/v3 二进制魔数校验，6G/8G 显卡可流畅运行 `Krea 2 Turbo (GGUF Q4_K_M)`；支持拖入社区野生 `.png` / `.json` 工作流自动体检清洗为安全积木流。
3. **电脑解放套件 + 存量整合包零配置互通**
   - **0 驻留按需冷启**、**10 分钟静默死锁 8 秒硬重启 Watchdog（严禁同 Seed 重排）**、**Auto-Purge 自动释放显存**与 **`BelowNormal` 闲时错峰队列**；
   - 顶栏「环境/底座」支持一键扫描对接本机已有**秋叶绘世包 / 便携版 / Desktop / Stability Matrix**（和平附着运行中的绘世启动器 `:8188`），或在裸机上基于 DSH 内置环境一键部署并断点续传下载精选 `.safetensors` 底座。
4. **持久化作品画廊 + 舞台 A/B 卷帘对比 + 非破坏性 RGBA 手绘局部重绘板**
   - 每次出图自动固化入画廊（支持星标免淘汰、一键恢复原积木配方与锁定 Seed、一键送入图生图/ControlNet/局部重绘）；舞台及独立预览窗内置零形变 A/B 卷帘拉杆对比，手绘遮罩板保留 100% 原始 RGB 字节杜绝局部微调黑边。
5. **串行安全 Seed N 连抽（2/4/8）+ X/Y 参数对比网格工坊 + 零原生依赖 PNG 海报合成**
   - 严守 `batch_size = 1, concurrency = 1` 逐张串行调度与同底座温热续跑，支持步数、CFG、重绘幅度、LoRA/ControlNet 强度、提示词变体与三档画幅对比，纯 Node 内置 `zlib` 自动拼合带表头总览海报并永久归档画廊。
6. **多源搜 LoRA + 热门角色/画风榜单 + 云端 `ai-toolkit` 优先炼丹闭环（强制人工审批）**
   - 海外源 1.5s 代理前置探测提醒与国内源（ModelScope / LiblibAI）一键切换，内置 6 小时热门角色/画风榜单与新番二游角色别名扩词，严格校验 `.safetensors` 二进制头；云端炼丹审批单明示费用与本机 8.7GB 页文件风险预检。
7. **萌新学习模式 + 644 词条中英双语 Danbooru 胶囊词典 + 一键「局部精修」与三分离执行信任防线（`v0.2.3` 新增）**
   - 顶栏一键开启「萌新学习模式」（积木口语化外号、`?` 参数百科与待接虚影插槽一键补件）；Illustrious 标签流支持 644 词条中英双语联想与中文回车自动转英文胶囊；N 连抽/X-Y 单格、画廊与舞台支持一键「局部精修」（恢复配方锁 Seed、强制先审积木再跑并保持 25% 遮罩护栏）；环境抽屉支持手动路径直改、三分离执行信任凭据核验与扩展回滚恢复。

---

## 三、DeepSeek 本体 11 个官方 Agent Tools 一览

| 工具名 | 典型对话示例 | 安全门禁与行为 |
| :--- | :--- | :--- |
| `comfy_workspace_get` | 「查看我当前的积木画布配置和显卡档位」 | 只读返回当前架构、档位、积木连线与红线体检摘要 |
| `comfy_workspace_patch` | 「切到二次元壁纸模板，挂草图开 Canny 线稿控图」 | 实时编辑画布积木，自动拦截跨架构或三条崩溃红线冲突 |
| `comfy_preset_manage` | 「把当前底座和 LoRA 存成自定义模板『雨夜电影光』」 | 管理持久化模板库，应用模板时强制保持审阅态不静默出图 |
| `comfy_generate_submit` | 「按当前画布生成一张图」 | `review_first` 下生成待确认卡片；确认后实时推送去噪帧 |
| `comfy_queue_control` | 「释放显存 / 开启离开电脑闲时队列」 | 查询/取消作业、触发 `POST /free` 回收显存、死锁换新 Seed 重试 |
| `comfy_lora_search` | 「在国内源搜适配 Krea 2 的胶片光影 LoRA」 | 返回封面与触发词候选，**严禁静默下载**，须人工确认后落盘 |
| `comfy_train_prepare` | 「准备一套 Krea 2 角色 LoRA 云端炼丹审批单」 | 生成费用与显存/页文件风险审批单，不受自动模式豁免 |
| `comfy_env_setup` | 「体检本机显卡和存量 ComfyUI 整合包」 | 诊断硬件/盘符/白名单扩展节点并推送人工确认单 |
| `comfy_workflow_import` | 「体检并清洗这张社区 PNG 里内嵌的节点工作流」 | 解析 `.png`/`.json` 元数据并自动修复高危红线参数 |
| `comfy_gallery_manage` | 「列出我星标的画廊作品并恢复第一张的配方」 | 检索/星标/删除画廊作品或恢复配方、送入参考图（不静默出图） |
| `comfy_batch_sweep` | 「帮我规划一组 8/12/16 步的 X/Y 对比网格」 | `review_first` 下仅创建 `0` 入队待确认草案，串行完赛后合成海报 |

---

## 四、开发者本地构建、挂载与单一硬门禁

在插件仓库根目录下执行：

```powershell
# 1. 全量单一硬门禁（tsc + 全套单测 + 双面打包 + 沙箱零泄漏校验 + 后构建回归）
npm run check

# 2. 生成全套发行产物（release-artifacts/: 预编译 .tgz + dsh-index.json + 双击安装包 .zip + SHA256SUMS.txt）
npm run release:pack

# 3. 开发者本地挂载 / 快速热同步 / 无损卸载（操作前请先退出 DSH NEXT）
npm run dsh:status
npm run dsh:mount
npm run dsh:fast-sync
npm run dsh:unmount
```

## 五、使用许可协议（非商业授权 · 严禁倒卖）

本项目采用 **[PolyForm Noncommercial License 1.0.0](./LICENSE)**（`SPDX: PolyForm-Noncommercial-1.0.0`）非商业源码可用协议授权：允许个人与非商业机构免费下载、使用、修改与免费分享，未经作者书面许可严禁任何商业售卖、付费捆绑或商业服务变现。
