# G1 · Comfy Scratch Studio 开放协议

分支：`dot/g1-stage1-protocols` · [Draft PR #1](https://github.com/KatouAkane/comfy-scratch-studio-dot/pull/1)。本页仅记录 Comfy 侧，不代替其他仓库的验收，不执行合并或发布。

## 使用约定

- **NoobAI-XL V-Pred**：在 `model_illustrious_loader.params` 设 `ckptName: "NoobAI-XL-Vpred-1.0.safetensors"`、`sampling: "v_prediction"`、`zsnr: true`。编译器在底模后插入 `ModelSamplingDiscrete`。旧配方仅在名称明确匹配时自动识别；普通底模不追加采样模式。
- **参考锁**：`reference_character_lock` 使用 `engineMode: "ipadapter_plus"` 和本地参考图。MARK1 配对 `noobIPAMARK1_mark1.safetensors` 与 `CLIP-ViT-bigG-14-laion2B-39B-b160k.safetensors`，经 `IPAdapterAdvanced` 接入采样器。需自行安装匹配权重和节点；本分支不下载模型。配方依赖也按实际推断的 MARK1 解析，不把通用 ViT-H 套件误列为必需。
- **双段条件与拦截**：正、负提示词可分别增加 `params.text2`。独立编码后按首段、次段顺序做 `ConditioningConcat`。AST、导入的 API / LiteGraph 图和编译后校验均拒绝 V-Pred + ZSNR 与 `DifferentialDiffusion` 共存。只使用通用节点和协议，不引入外部专有绘制流程。
- **节拍与事件**：`MuseWish/beat-grid/1` 的 BPM 指四分音符；6/8 每拍为 `30 / BPM` 秒。120 BPM 下六拍为 0、250、500、750、1000、1250 ms，下一小节从 1500 ms 开始。支持时间签名别名、拍点数组、分段切点及逐小节回退；按累计拍位取时，保留歌词读音、冲击峰和分段信息。
- **联邦探针**：宿主 `GET /comfy-scratch/api/health` 保持兼容。添加 `?federation=1` 只返回 `ok, service, version, backendState, busy, queueDepth, idleQueueDepth`，仍需原有宿主认证。这里的 busy 是宿主队列状态，不是独占 GPU 租约。
- **显存礼让**：只在本地真实 Comfy 8188、已确认显存大于 0 且至多 8 GiB、完成校验并准备提交时，直连 `127.0.0.1:8019`。先 `GET /health`，仅当返回布尔值 `free_if_idle: true` 时才 `POST /v1/free`，正文为 `{}`。不转发任务数据、认证信息，不跟随重定向。对端明确忙碌或返回 409 时不提交任务，提示稍后重试。反向由音乐端使用原生 Comfy `/queue` 与 `/free`；本仓没有增加未授权的释放路由。
- **局限**：仅 `200` 且 `freed: true` 算确认。旧版、未授权、无响应、响应超过 4096 字节、健康探测超过 500 ms 或释放超过 1200 ms 均不能证明已腾出显存。礼让为可选协作，不是跨进程互斥锁；对端不可用时本地任务仍可继续。未在真实 GPU 上联机运行两个服务或检验出图质量。

## 验证记录

- 代码与样本检查点 [f122568](https://github.com/KatouAkane/comfy-scratch-studio-dot/commit/f1225687175c9a31507f574310d76920be4e5b98)：[push #43](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49617755679) 与 [PR #44](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49617770237) 均通过。主测试 58 个文件、460 项通过、2 项条件跳过，构建后 3 个文件、5 项通过。其中 G1 协议集成测试 8/8，节拍与布局套件 12/12。报告提交后的最终状态见 [PR 检查](https://github.com/KatouAkane/comfy-scratch-studio-dot/pull/1/checks)。
- **跨应用固定样本**：Bunko 侧 Iris 导出的 UTF-8 原文为 3352 字节，SHA-256 为 `8d033e4c43379d8444f3da61bddd37457345cd7b8d071bb2c46e25b7ca98938f`。本仓严格导入并实际编译，断言人工复核、独立修图入口、单遍采样、参考锁、双段条件和分块解码。采样器的模型槽必须连到底模，参考锁由主链应用；反例将其错接至修饰链时仍触发 `E_SLOT_TYPE_MISMATCH`。
- MuseWish 侧角色卡、配方与节拍样本按字节摘要校验；另验证 `timelineFiles` 产生的 412 字节原生时间轴，SHA-256 为 `446926228a1812b55f3a1dc8022f6786be007aa472649fcd2ff02c42f7e5bd1b`。这是固定样本的生产端与消费端验证，不依赖同目录的兄弟仓库。
- 现有 Linux `Dot Gate` 运行 `npm run check`，涵盖类型检查、Vitest、宿主/AGY/独立构建、打包校验和构建后测试。未修改工作流。`tests/g1-stage1-protocols.test.ts` 使用相同的合成 Iris 角色卡、节拍表和配方字节，实际调用角色卡导入、临时 PNG 复制、配方编解码、编译器、工作流检查器和时间轴函数。对端交互使用注入式测试，无真实远程请求。
- 两项已有条件跳过：Windows 实机 CPython 签名验证，以及需要本地上游归档的 Impact 解码器集成测试。本分支未新增跳过项，Linux 结果不等于 Windows 实机验证。

### 失败与修复

1. [基线](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49605994578) 及早期 [时钟改动](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49606452273) / [回归测试](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49607214026) 出现同样三处失败。仅修改夹具：`b2602e3` 在原生平台验证启动程序；`8c86c2c` 在 POSIX 上使用原生解释器和固定信任记录，保留 Windows 签名路径；`96209c3` 等待重试完成与异步清理。未放宽生产信任逻辑。修复后的 [push #9](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49609727690) 和 [PR #10](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49609742956) 通过。
2. `d8ff330` 的 [push #27](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49614051342) 通过，但 [PR #28](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49614068588) 在 `host-queue-simulator-e2e.test.ts:272` 读到尚未广播的 `vram_purged`。`3bd07b2` 在取快照前等待该事件，保留全部断言；[PR #30](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49614676365) 通过。
3. 两轮测试修复，共四次夹具提交；无连续失败的修复推送。并发策略取消的旧检查既不计为成功，也不计为失败。最终结论以最新提交的实际检查为准。


## G2 · T023-W0 验收记录

- 分支：`dot/g2-comfy-w0`，基于 G1 `ddf1f73`；[Draft PR #2](https://github.com/KatouAkane/comfy-scratch-studio-dot/pull/2)，不合并、不发布。
- **D23 模块。** 八个目标入口从 29,094 行合计缩至 2,961 行，实现在 54 个职责模块中，单文件最大 962 行，不等于删除原实现。逐项核对 250 个显式类型或值导出及 29 条星号重导出、原宿主 59 个静态方法与路径组合；拆出的 51 条路由保留原分发。目标模块静态导入子图未见环。原 R1–R3 断言和断点续传回归均通过。
- **D23 样式。** 实际挂载 CSS 按同口径 UTF-8 字节数从 238,805 降至 141,999，下降 40.54%；初始与全量按同一拼装口径统计。八层样式保留旧入口，DSH 单文件装载、注销和 AGY／独立版构建均经原门禁检查。重抽屉首次打开才创建，关闭时不重复渲染；大画廊为保留键盘访问支持分页及显示全部。
- **D24 模型库。** 只读盘点共享／安装目录，显示分类、同 SHA 重复项、孤立和过期残片。共享目录中符合条件的残片或孤立文件仅能凭三分钟、单件、一次性确认清理，操作前重查文件身份；非空重复权重只提示，不自动删除。归档须先初始化共享 models，二进制校验后独占发布副本，不覆盖、不删除来源。超预算明确显示部分结果，精选分类表示清单路径匹配而非盘点时重新全文验签。
- **D25 提示词。** 双语收藏经既有跨进程锁原子保存；两个编辑入口共享收藏、插入及可选冲突修复，保留原项目的正负词及权值。紧凑栏绑定实际生效的控制节点，含图片指令编辑。工具数保持原 1+12，新动作经既有鉴权、运行时长度及 UTF-8 容量检查。
- **D26 浏览器实测。** 真实 Chromium 挂载工作台，使用模拟宿主 I/O；460×840 和 1200×840 分别在亮／暗主题通过布局、遮挡、抽屉、分页、键盘焦点和注销测试。实测所选档位文字 6.54:1、运行按钮 7.57:1，窄栏提示词及其同色占位字亮 18.90:1、暗 13.34:1。两个 PNG 做了非空像素检查；没有人工逐图验收、实体 DSH／AGY 或 GPU 实机验证，也不代表全界面 WCAG 认证。D24/D25 联测实际覆盖主动盘点、取消不提交、手动收藏、双语词条和冲突修正。
- **实现提交** `6126b35267c232d6735a14541315717b8d177a0e`：[push #221](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49708720032)、[PR #222](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49708725962) 均通过。每侧 60 组、473 项通过、2 项既有跳过，构建后 5/5；跳过来自 t020-w3r-p0-trust-identity 和 r2-p1-regressions，各一。报告是独立文档提交，其最新 push／PR 状态以草稿 PR 及 Actions 为准。

## G5 · T023-W1–W2 验收记录

- 分支：`dot/g5-comfy-w1w2`，基于 G2 `2184037a56e22356bdbc805b10ce62790f8c2038`；[Draft PR #3](https://github.com/KatouAkane/comfy-scratch-studio-dot/pull/3)。未合并或发布；既有 `npm run check` 门禁和 1+12 工具数量不变。
- **D17 · 工作流复核。** 复用既有导入约束，以有界方式识别受支持的 API／LiteGraph 工作流及 JSON／PNG 元数据，预览的是规范化投影，不是原始工作流。无法识别的节点只以惰性胶囊描述，保留有界拓扑与允许的标量，不把原始未知字段、标签或提示词带入可执行图或配方。输出依赖无法确认、图不合法或预算超限时阻止应用；受支持的投影仍需普通编译校验及现有应用授权，强制 `review_first`，检查或应用都不会提交渲染。挂载工作台只采纳当前已审源的宿主回执；关闭、过期、过时结果或缺少应用回执不写入画布。
- **D18 · 本机草图预览。** 只接入既有工作台、队列和临时媒体路径；帧须为不超过 512×512、1.25 MiB 的合规 PNG。手动模式须确认当前帧；实时须本机明确开启并具有既有自动运行权限，工具不能代签。最多一帧正在处理、一帧可替换待处理；以 400 ms 对新笔画防抖，不中断已提交任务，只显示当前会话中仍是最新的结果。虚拟时钟覆盖显式关闭、切换常规任务和空闲 60 s 后释放；60 s 是安全模型释放计时，不等于会话过期，客户端骤断没有自动恢复；真实宿主 HTTP 加本机仿真器证明只回复临时 PNG、会话关闭后不可取、无常规队列历史或正式输出。
- **精选清单与硬件边界。** 保持既有五条自定义节点清单；仅按 [上游固定提交的许可文件](https://github.com/cubiq/ComfyUI_IPAdapter_plus/blob/a0f451a5113cf9becb0847b92884cb10cbdec0ef/LICENSE) 将 IPAdapter Plus 更正为 `GPL-3.0 (External)`，原归档定位、摘要与确认逻辑未变。未新增未核验节点、任意代码透传、安装、下载或旁路。未能核验同时具备确切授权、校验和与兼容本机绑定的约 390 MB 四步包；未将现有条目当作替代验收。草图功能仅本机仿真可用；未验证真实 GPU、显存、四步质量或延迟。
- **D17 检查点** `717ae194ca4fffd31f6fc7047df16e50eca32f15`：[push #306](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49765100364)、[PR #307](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49765107979) 均通过。每侧主测试 67 组，496 通过／2 既有跳过，构建后 5/5；D17 投影 5、真实宿主／工具 1、挂载授权 3 均通过。
- **D18 宿主检查点** `760ace1f36dff9dc268fe2674eaf1194f8688341`：[push #337](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49767032681)、[PR #338](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49767042967) 均通过。每侧主测试 68 组，497 通过／2 既有跳过，构建后 5/5；D18 单槽 7、仿真调度 4、临时输出 2、真实宿主 HTTP 1 均通过。
- **实际 Chromium 检查点** `4fd996ad52589c72c333e14aa53a517bd7baf934`：[push #361](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49770890864)、[PR #362](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49770902832) 均通过。每侧主测试 69 组，503 通过／2 既有跳过，构建后 5/5。工作台在 460×840、1200×840 的亮／暗主题实际挂载；抽样文字对比度分别为 18.90:1、13.34:1，检查了两张合成 PNG 的尺寸和字节、A／B／Z 可解码帧、两模式的手动确认、重新打开、D17 已识别／不透明工作流。浏览器使用替代传输；另有独立真实鉴权宿主 HTTP 加仿真后端测试，不代表二者直连的端到端或全部 D17／D18 条目验收。
- **浏览器夹具修复。** [PR #358](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49769680004) 失败于 Chromium 启动；[PR #360](https://github.com/KatouAkane/comfy-scratch-studio-dot/actions/runs/49770388403) 的浏览器断言通过，但夹具清理失败。只修复测试夹具；不把未完成的运行计为通过。
- **报告提交后的门禁**以本文件提交触发的 [Draft PR #3 检查](https://github.com/KatouAkane/comfy-scratch-studio-dot/pull/3/checks) 及相同提交的 push 为准。


## G18 Wave 1 保底验收（2026-12-18 JST）

- 四仓交叉基线：Bunko `bdc5a527c10b002481cb62bd1ece395cd1df8b03`；Comfy `74fc28fc4fbecffdc59ae1693fc2c840952da817`；MuseWish `772bd799a40767123e2d05437df57ad4af869536`；Flow `56ed31619a5cda1fbd1b979ba00e6883d42af393`。本节是报告补记，不替代这些已跑产物的原始收据。
- [G18 联跑](https://github.com/KatouAkane/flow-video-director-dot/actions/runs/50115394130) 17 步退出 0，收录 38 项输入；加固复跑的 MP4、原 WAV/PCM16、ASS/VTT 均逐字节一致。[回放包](https://github.com/KatouAkane/flow-video-director-dot/actions/runs/50115394130/artifacts/17145581772) 为合成数据，保留至 2026-12-25 02:38 JST，不是永久归档。
- 画面审计：1280×720、24 fps、288 帧、12 秒；PTS 首尾 0 / 287000（1/24000）。Iris 运动/口型取样第一句约 0.33–0.92 秒，第二句约 4.50–5.79 秒；另一路 Twin 不应驱动 Iris（核对线索，非主观观测）。黑板连续可读性、光包边缘观感仍待原生验看。
- 波形审计：独立 WAV 24 kHz 双声道 PCM16，288000 采样帧；闪避 -7.5000 dB，原 WAV -14.0 LUFS / -4.1 dBTP；MP4 AAC 的 1197 个 40 ms 窗（10 ms 步进）最低相关 0.99808、最差绝对增益差 0.172 dB。计量不替代试听。
- **原生双遍视听未执行**：云端控制界面未提供可供助手直接接收的连续有声回放。本保底封存按指令采用画面/波形量化替代，不宣称已看完或听完，也不把它算作真机验收。
- 同线程 Top-10 / Fix-Top-3：① 子进程超时与清理（已修）；② 局部掉音、增益/尾长异常（已修）；③ 输入篡改/发布前分支漂移（已修）；④ 主观原生 AV；⑤ 源 WAV 与交付 AAC 响度不可混称；⑥ 工具链版本重现；⑦ Windows 11 真机；⑧ 实际 GPU/桌面绘图软件；⑨ preflight 结构化故障报告；⑩ 单镜头及占位字幕的覆盖限制。前三项修复以已链接复跑为证，未修改 Wire A–D。

本仓口径：Comfy：PSD 9 层，桥接、K1/K2 与通用 PSD 测试已有证据；未做真实 Krita 或 GPU 往返。

## G23 Wave 2 机器验收记录

- 六卡专用联跑：[50201733065](https://github.com/KatouAkane/flow-video-director-dot/actions/runs/50201733065)，四站实际退出码均为 0。Flow 同源普通 [Dot Gate 50201733072](https://github.com/KatouAkane/flow-video-director-dot/actions/runs/50201733072) 另行全绿。验收绑定下列实现 SHA；本档案提交不改实现。
- 准确来源：Bunko `1f31d4a787d14777edcafa06a78c2afe137fdb52`；Comfy `027c69ece2590c4dc79e4f1e94f9f4f6bc5bbd7d`；MuseWish `d0291c999dd268875e7a35e47ce9bb4225bfdeb2`；Flow `5b59c4a53410d501ae7e888998316340cf231274`。Flow 的 G22 先行基线 `2f94dd18504d51c37ee155b3e20a6f553d38b5a0`。
- [合成回放与五轨工程](https://github.com/KatouAkane/flow-video-director-dot/actions/runs/50201733065/artifacts/17184538458)：12 秒、24 fps、288 帧；回放 MP4 SHA-256 `0653eb7601a596cd94921da1e97308e0e4c2a42952165d834380b2b47defc8bc`，五轨包 `132f0e30356db0f471aa3c0ff674785fda4697da3a03bc273e9d4d302e52115c`。外层 GitHub artifact 由 Actions 保留至 2026-12-25 10:32 JST，不是永久文件库。
- 同线程 Fix-Top-3：① 从真实四仓入口、校验实时分支与完整有界收据；修复首轮 Flow 将 Job 的切段 ID 读错，复跑四站 exit 0。② 验实际 B/姿势/像素，单层改动、13 PNG 未改、Twin 清单相同，前两卡各 28 帧检验说话者与闭口听者。③ 验三个实际渲染平面与同钟的两条 Muse 前母带 PCM，不复用扁平轨；独立解码查 Alpha/起点/长度，另以原主混输出预演。
- Top-10 余项：真实机位越轴（第 3、5 卡）、黑板/字幕读得清的主观验收、FCPXML 模式及实机导入、连续有声回放、Krita/Win11/NVENC 真机、整集与性能棘轮、制品留存。第 1 帧段黑板投影与字幕像素检查不是实机双遍回放。
- **验收口径：2026-12-18 10:40 JST，仓主同意按本轮机器量化证据收口与封存，原生两遍带声视听及官方 FCPXML 1.9 DTD 校验待本机终审补验。** 官方 Apple 1.9 DTD 未取得可信固定拷贝，未实际验证；macOS/Windows 非编导入、桌面 Krita、Windows 11/RTX5070 以及 G21 同机 24 次双模棘轮未验。只交合成、未使用付费 API，没有 main 或 G18 修改。最终报告分支以各自精确 SHA 的实际门禁为准。
