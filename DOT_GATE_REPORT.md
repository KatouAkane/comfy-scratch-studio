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
