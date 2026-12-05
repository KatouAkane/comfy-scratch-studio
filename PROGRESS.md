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
- [x] **T008-B** DSH NEXT 实聊黑盒测试报告（`D1`～`D9`）与预览舞台视觉反馈（`V1`）全量闭环修复（补齐 `includeRawAst`/`includeModels` 完整渲染输出、提示词显式截断标记与长度统计、多词分词匹配与 `OK`/`NO_MATCH`/`UNREACHABLE` 三态网络诊断、`rx9070xt_twin` 动态端口及 `/system_stats` 实测溯源、手动/自动显存释放拆分与前后显存差值、预设幂等标识，以及舞台 `适应` 模式自动铺满样式；`npm run check` 全绿）
- [x] **T009** 本机 RTX 5070 Laptop 8G（Blackwell `sm_120`）真机双架构全栈部署与实跑验收闭环（部署 `PyTorch 2.11+cu128` + `ComfyUI` + `19.8GB` Illustrious SDXL / Krea 2 Turbo NVFP4 / 双架构 LoRA 全套权重；新增 `cuda_nvidia` 启动档、Krea 2 真机节点与 Windows `_pinned` 路径自适应、异步 `/free` 显存回收差值采样；真卡实跑产出 `1728×972` 与 `1920×1080` 成图、捕获 24 帧实时去噪流并实测回收 `+4355.4MB` 显存，已挂载至 `DSH NEXT` 真机模式）
- [x] **T010** 持久化自定义模板库 + `comfy_preset_manage` Agent 模板管理工具闭环（新增 `src/host/preset-library.ts` 原子持久化 `<ComfyUI-Shared>/templates/custom-presets.json`，接入 `/api/presets/*`、`comfy_preset_manage` `list/save/apply/delete`、`comfy_workspace_patch` 自定义模板展开、`EventSource` `presets_updated` 穷尽订阅及顶栏卡片/行内保存表单；代码轨 `npm run check` + 亮/暗色浏览器视觉轨验收全绿）
- [x] **T011** 存量整合包（秋叶绘世包/便携版/Desktop/Stability Matrix）零配置原位互通、绘世启动器 `:8188` 和平附着、基于 DSH 内置 Python 3.12 (`cp312`) 的零环境一键自适应部署引擎与五大分类 10+1 款精选底座库（含共享组件去重计费、HTTP `206 Range` 断点续传、防 Zip-Slip、`EnvironmentSetupDrawer`、智能顶部引导条与第 8 个 Agent Tool `comfy_env_setup`）
- [x] **T012** 黄金混合精准控图（图生图 `Img2Img` + 官方免插件 `Canny` / `Aux` 骨骼景深 `ControlNet` + 三模自适应防死锁修脸 `Detailer`）、四大锁定版本白名单扩展节点管家（含 PyTorch 版本约束锁防覆盖与 `.disabled` 一键隔离）及可扩展多显卡「零显存体验沙盒」画像系统（`twin-profiles.ts` + 自定义仿真显卡持久化）
- [x] **T012-UI** 全界面视觉减负与文案精修（线性矢量图标体系 `UiIcons.tsx`、顶栏 14→6 精简合并 + 算力气泡菜单 + 分裂生成入队按钮、积木去工程化文案与模型友好简称胶囊、一键「精简视图」主链高度压缩 `58.6%`、窄栏 `460px` 横排预设条及抽屉单行可展开安全护盾条；代码轨 + 浏览器亮/暗色视觉轨全绿）
- [x] **UI-R2** 商业级深度 UI/交互与微文案精修及盲审收口（`UiIcons` 扩至 45 枚并全量替换主工作台/抽屉/独立预览窗 `/stage` 的系统 emoji、`display-copy.ts` 展示层清洗、宽屏 grid `minmax(0,1fr)` 防裁切、460px 顶栏 2 行 + 窄态限定预设芯片 + 右栏全屏容器自适应 + 积木箱左侧滑出面板与分层 `Esc` 守卫、算力气泡窄栏锚定、三大抽屉与 Store 提示去工程化文案；`npm run check` 16 套件 91 测试全绿 + 浏览器视觉验收零报错 + `dsh:fast-sync`）
- [x] **T013** `.gguf` 二进制魔数安全校验与低显存量化加载 + 外部野生 `.png`/`.json` 工作流体检与红线自动清洗（新增 `src/host/gguf-security.ts` GGUF v2/v3 魔数/KV/张量边界校验、`krea2_turbo_gguf_q4km` 6G/8G 量化底座、`UnetLoaderGGUF`/`CLIPLoaderGGUF` 编译路由与运行前磁盘体检、`src/compiler/workflow-inspector.ts` PNG `tEXt/zTXt/iTXt` 与 API/LiteGraph 双格式体检及三条红线/`.ckpt` 自动清洗、`comfy_workflow_import` 第 9 工具与 `WorkflowDoctorDrawer` 拖放导入；`npm run check` 18 套件 96 测试全绿 + 浏览器亮/暗色与 460px 视觉轨验收通过 + `dsh:fast-sync`）
- [x] **R2（R2-V1～R2-V3）** 二轮全仓异构红队盲审与终态返修收官（基线 `a462def`，闭环 `R2-01`～`R2-26` 共 10 P0 + 15 P1 + 1 P2：SSE 凭证隔离、实根非跟随原子写入、PNG/ZIP 解压预算、外部 LoRA 实体摘要证明、Preset/Profile 只读预验、断点强 ETag/最终源绑定、GGUF 原名零改写、Auto-Purge 同步共享 Promise、全入口 UTF-8 字节预算、离线 wheel 锁与固定 Impact-Pack 132 文件代码树 + `512/64` 解码边界核验；冷态 `npm run check` 20 套件 125 测试通过）
- [x] **T014** 全谱系 Windows 显卡仿真矩阵、32 款型号快选库与物理级显存/页文件水位及步速联动（`GpuArchitectureFamily` 9 代际枚举 + 10 档内置阶梯画像向后兼容旧 5 ID + 32 款 `WINDOWS_GPU_SKU_CATALOG` + 旧持久化画像无损推导 + 代际感知 `evaluatePackGpuFit` 与动态 `TrainerHub` 风险预检 + `estimatePromptMemoryFootprint` 物理显存/页文件换出与相对步速联动 + 冷态切画像首单同步修复 + 抽屉阵营筛选与快选表单；冷态 `npm run check` 21 套件 129 测试全绿 + 亮/暗色与 460px 浏览器视觉验收零报错 + `dsh:fast-sync`）
- [x] **T015** 持久化作品画廊 + 第 10 工具 `comfy_gallery_manage` + 舞台 A/B 卷帘拉杆对比 + 内置非破坏性 RGBA Canvas 手绘局部重绘涂抹板（`src/host/gallery-library.ts` 严格继承 R2-09 非跟随目录身份与 R2-18 原子提交后更新缓存、`MAX_GALLERY_ENTRIES=200` 星标免淘汰、`/api/media/view?type=gallery` & `/api/gallery/*` & SSE `gallery_updated` & `upload-input` 同步 `analyzePngMaskAreaRatio`、`SplitCurtainCompare` 零形变 `clip-path` + `role="slider"` 及独立预览窗同步、`InpaintMaskModal` 独立 RGB/遮罩分离直出非隔行 8-bit RGBA PNG + Krea 2 25% 红线 3 实时联动；无 `dist` 冷态 `npm run check` 22 套件 135 通过 + 亮/暗色与 460px 浏览器视觉复验零报错 + `dsh:fast-sync`）

## 当前指针

- **最新完成**：`T015` 及其盲审 `P2` 收口（`b89f32f`，持久化作品画廊 + `comfy_gallery_manage` 第 10 工具 + 舞台/独立窗 A/B 卷帘对比 + 非破坏性 RGBA 涂抹板，冷态 22 套件 136 测试 + 浏览器双轨复验零报错 + `dsh:fast-sync`）
- **下一阶段（契约已冻结）**：**`T016`**（见 `docs/ARCHITECTURE.md §12`：串行安全 Seed N 连抽 + X/Y 参数对比网格工坊 + 第 11 工具 `comfy_batch_sweep`）→ **`T017`**（GitHub 免环境双击安装包发布 `v1.0.0`）
