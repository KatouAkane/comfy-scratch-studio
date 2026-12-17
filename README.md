# Comfy 积木工坊 · Comfy Scratch Studio v0.4.0

把提示词、模型、采样和输出拼成一张可复用的画布。第一次用 ComfyUI，可以先在零显存仿真沙盒里走完一遍流程。要出真实作品，再接入本机或远程 ComfyUI 并准备相应模型。

> 版本定位：当前处于 **0.x 公开抢先体验阶段（Early Access）**，面向全体创作者开放并持续演进迭代；跨版本升级完整保留既有画廊作品、自定义模板与自制组合积木。

[下载发行包](https://github.com/KatouAkane/comfy-scratch-studio/releases/latest) · [反馈问题](https://github.com/KatouAkane/comfy-scratch-studio/issues) · [许可证](LICENSE)

## 选一个入口开始

| 使用方式 | 下载文件 | 打开位置 |
| --- | --- | --- |
| Windows x64 独立桌面版 | `ComfyScratchStudio-v0.4.0-standalone-win.zip` | 独立窗口或默认浏览器 |
| Antigravity 和通用 MCP | `comfy-scratch-v0.4.0-agy-plugin.zip` | 内嵌画布或本机伴随窗 |
| DSH NEXT | `dsh-plugin-comfy-scratch.tgz` 或 `dsh-plugin-comfy-scratch-v0.4.0-win-installer.zip` | 会话侧栏或宽屏面板 |

下载后用 PowerShell 的 `Get-FileHash -Algorithm SHA256 -LiteralPath "文件名"` 和同一发行页的 `SHA256SUMS.txt` 核对摘要。请完整解压 ZIP，再运行其中的文件。

### 1. 独立桌面版

**国内入口（候选构建，非已发布版本）**：先校验并完整解压便携 ZIP，再运行「Comfy积木工坊-国内免代理一键安装启动器.bat」。启动器只使用同包的应用，不远程执行脚本。缺少已核验的 Node v22.23.1 x64 时须先确认，按 npmmirror → Node 官网顺序取压缩包并双验 ZIP 与 node.exe。离线可在 runtime 放入相同官方版本。包体口径为完整应用 ZIP，不含 Node、模型或第三方底座。若系统策略阻止脚本，请按组织策略处理。

**可选文件关联**：从解压目录启动 Windows PowerShell 5.1，先执行 `.\associations.ps1 -Action Install -PreferCompoundDoubleClick -WhatIf`，确认后去掉 `-WhatIf` 再执行。只写当前用户 HKCU，支持 `.csrecipe.json` / `.cspack.zip`，不更改普通 JSON、ZIP 的全局默认值；撤销用 `.\associations.ps1 -Action Remove`，再移动目录。若 Explorer 优先服从默认应用或省略复合扩展名，请用「显示更多选项 → Review in Comfy Scratch Studio」。仅在本机读取、校验并唤起工坊，显示摘要，不替换画布、不入队。需要导入时在工坊中主动选择原文件并确认。

双击「启动 Comfy 积木工坊.vbs」。启动器优先复用便携目录、系统、ComfyUI 或 DSH NEXT 中的 Node 20+。找不到时，会提示下载 [Node v22.23.1](https://nodejs.org/en/blog/release/v22.23.1) Windows x64 压缩包，先尝试国内镜像，再回退官方站点。它会核验固定的 SHA-256，只提取 `node.exe`，不改 PATH 或注册表。离线电脑可自行把可信的 Node 20+ 放到解压目录的 `runtime\node.exe`。

- 默认用 Edge 或 Chrome 打开独立窗口。重复双击会复用后台服务。打不开时运行同名 `.bat` 查看诊断。
- 设置和画布保存在 `%APPDATA%\ComfyScratchStudio\state`。找不到已有资产库时，画廊、模板和自制积木保存在同级 `ComfyUI-Shared`。迁移前先核对设置中的实际共享目录。
- 关掉全部工作台和预览窗后，工坊等待 15 秒。期间重新打开会取消退出。已有生图、批次和下载完成后再释放资源。闲时队列仍受闲时策略约束，想立即退出可先在界面处理排队任务。
- 从命令行运行 `node app/standalone.mjs --data-dir="工作目录绝对路径"` 可以指定数据目录，也可设置 `COMFY_SCRATCH_STANDALONE_DATA_DIR`。集成桌面壳时用 `--tauri-sidecar` 读取标准输出的就绪事件，使用其中的一次性链接，结束时关闭标准输入。请勿记录或分享就绪事件。

### 2. Antigravity 与通用 MCP

准备 Node 22。Antigravity 以解压后含 `plugin.json` 的目录为插件根，启用后调用 `open_comfy_scratch` 打开侧栏或全屏工作台。可传 `initialView: "gallery"` 查看画廊，也可传 `recipePath` 导入本地配方或 PNG。

Claude Desktop、Cursor 等本地客户端可将下列服务合并到 MCP 配置。把两个示例路径替换为本机可访问的绝对路径，保留已有服务。VS Code 的 `mcp.json` 使用顶层键 `servers`。

```json
{
  "mcpServers": {
    "studio": {
      "command": "node",
      "args": ["C:/ComfyScratch/server/index.mjs", "--data-dir=C:/ComfyScratchData"]
    }
  }
}
```

重新连接后，试着说「调用 open_comfy_scratch，打开工坊，等我确认再生成」。支持 MCP Apps 的宿主可内嵌显示，其余客户端在运行服务的电脑上打开伴随窗。后台使用可追加 `--no-open-window`。窗口需要本机服务保持连接。通用窗口没有向聊天发送路径的按钮。

### 3. DSH NEXT 插件

在「设置 → 插件 → 安装插件」选择本地 `.tgz`，或粘贴[固定下载链接](https://github.com/KatouAkane/comfy-scratch-studio/releases/latest/download/dsh-plugin-comfy-scratch.tgz)。需要固定版本时选 `dsh-plugin-comfy-scratch-0.4.0.tgz`。市场索引为 `dsh-index.json`。

离线安装时先退出 DSH NEXT，包括托盘进程。解压安装包，运行「一键安装或更新到DSH.bat」，重新打开 DSH NEXT。需要撤回时退出宿主后运行「一键卸载回滚.bat」。

## 从第一张图到一组作品

1. **积木画布与配方**。从模板起步，在 Krea 2 Turbo、Illustrious SDXL 和 Flux 之间选择底座。类型槽口提示连接错误，常用步骤可以封装成自制组合积木。导入 `.csrecipe.json` 或带工作流的 PNG，先检查再运行。
2. **学习模式**。从口语讲解切到双语节点透视或紧凑视图。五关练习、执行高亮和显存账本帮助定位卡住的步骤。
3. **构图与修图**。用姿势骨架、分区提示和机位光线控制构图。选中不满意的区域手绘遮罩，或用指令编辑调整画面。
4. **抽卡和对比**。固定提示词串行试一组 Seed，再用 X/Y 网格比较两个变量。把满意的参数写回画布，去画廊拉动对比帘看差异。
5. **LoRA 与训练**。读取本地权重的触发词，核对底座与大小。筛选训练图集后，可导出 Colab 或 AutoDL 训练包。
6. **分镜与角色设定**。导入角色设定卡 JSON，多画布编排镜头，合成三视图、表情与主色卡。支持透明立绘、漫画网点和项目资产导出。
7. **动效与节拍**。使用轻量视差或 Wan 图生视频生成循环 WebP。手填 BPM 或拖入本地音频测节拍，导出 SRT、CSV 或 JSON 时间轴。
8. **漫格与交付**。把分镜排成条漫、非对称漫画页或场记表，拖动对白气泡，导出 PNG 或可打印页面。

## 接入已有环境与云算力

在「环境与设置」中探测 Desktop、便携版或整合包。核对代码目录、Python、模型共享目录和后端地址，再选择附着已有实例或按需启动。不同入口使用独立状态目录。想共享作品，请把它们的共享目录指向同一资产库。

| 算力 | 操作 |
| --- | --- |
| AutoDL 或 Linux 云主机 | 导出当前画布的启动脚本，检查模型来源与磁盘容量后在云主机执行。按说明建立 SSH 转发并配置网关令牌。 |
| Colab | 导出笔记本。小容量 Drive 档把大模型放在临时盘，持久化档把模型放在 Drive。结束前同步作品并执行收工单元，确认实例已释放。 |
| 已有局域网或 HTTPS 服务 | 在远程连接面板填写受信地址和令牌，确认目标 GPU 和显存。远程任务会上传所需参考图和遮罩，完成后拉回作品。 |

## 安全与使用范围

默认先审积木再跑。下载 LoRA 和启动训练必须单独确认。仅接收受支持的安全权重格式。不要公开后端端口、启动票据、访问令牌或私有素材。云服务费用由服务商计收。

队列逐项执行。ROCm 保护包括固定 VAE 分块 512/64、避免隐式二次采样、阻断 Krea 2 高 CFG 大遮罩组合，以及 Wan 帧数、画幅与时空分块约束。死锁恢复后需主动换 Seed 或降档重试。

本软件按 [PolyForm-Noncommercial-1.0.0](LICENSE) 提供，仅授权非商业用途。禁止倒卖、付费整合包捆绑和收费代装。模型、素材及云服务分别遵循各自条款。

## 从源码构建

使用 Node 22，依次执行 `npm ci`、`npm run check` 和 `npm run release:pack`。六件发行文件与校验清单位于 `release-artifacts/`。
