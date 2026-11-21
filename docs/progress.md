# V2 实施进度

本页记录最近验收的产品基线、覆盖范围和下一项建议。功能合入并获得运行证据后更新相应条目，保留指向具体提交、试验轮次和归档的链接。方案的取舍与阶段出口见[三层重设计原提案](history/redesign-proposal.md)，旧仓规则的复用入口见[架构说明](architecture.md#旧仓仍可复用的业务规则)。

## 固定试验工作台 · 事件状态与阅读视图 · 2026-11-21

阅读视图现从本地捕获的 Temporal 原始事件提取公开字段。首绿场景 #1 显示仓库、工作分支、目标分支与会话指纹，#19 显示 PR #42 的候选通过 CI 且 head 一致，#35 显示模拟合并提交及其调度 #33 和启动 #34。回执丢失场景的 #25 可读到反馈收件会话、失败候选、模拟发送 1 次及回执丢失。历史事件有原件和来源时间，重启观察按自身记录展示发送次数。仅有归档时展示当时保存的步骤或业务摘要。[首绿场景](http://127.0.0.1:4328/xieshu/experiments/?run=8a194c297bfb567e1ca844d4c6b3901c&scenario=publish-green) · [反馈回执丢失场景](http://127.0.0.1:4328/xieshu/experiments/?run=8a194c297bfb567e1ca844d4c6b3901c&scenario=publish-ambiguous)

候选 `7edc957f5570b4466c88bcd03367a315e0661c3e` 通过 85 项测试。与基准 `ed92b41bbc444334f13694b263a61bad37c8fc3e` 在轮次 `2026-11-21T11-43-13-652Z-5da12f81` 两侧各跑完四个固定场景，四项业务轨迹的首次差异均为 `null`。

本地候选 `59d7ec0f36452a09d1f58b0e53b199066aeacdc5` 通过 82 项测试。以 `8f3582477ebd3790aa831af4890df8bb3e7c18d4` 为基准，轮次 `2026-11-21T11-29-20-219Z-2bee1a39` 两侧各跑完四个固定场景，四项业务轨迹的首次差异均为 `null`。在 DSH 工作台选中首绿场景候选 #35，原事件行右侧显示「已收到回执」。阅读视图展示模拟合并的输入、判断和输出，可跳回同侧调度 #33。切到 Agent 视图可回读 #35 的完整投影和原始 Temporal 事件。[本轮首绿场景](http://127.0.0.1:4328/xieshu/experiments/?run=772a5b8ef372df44cd3269fe98676f2b&scenario=publish-green)

回执丢失场景的 #25 记录发送 Activity 失败。列表末尾的试验观察分别显示重启后「需核对」、原会话缺少匹配消息时「需核对」、找回原回执后「已完成」。两次核对的模拟传输次数均为 1 → 1。[本轮回执丢失场景](http://127.0.0.1:4328/xieshu/experiments/?run=772a5b8ef372df44cd3269fe98676f2b&scenario=publish-ambiguous)

## 现行单 PR 入口签收 · Claude 实际交付 · 2026-11-21

**层次筛选。** 试点 PR #4 的 62 条轨迹中，模式层 4 条、领域层 13 条、引擎层 45 条。勾选「只看签收重点」后分别为 1、4、4 条。已在浏览器验证从领域层重点 #46 跳到引擎层调度 #44，再后退恢复原来的 4 条领域层重点和 #46 详情。复制的事件链接保留层次与重点筛选。[领域层合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&layer=domain&view=highlights&event=46)

**三栏工作台。** 上方保留本单的会话绑定、候选、CI 和合并信息。下方的任务、事件轨迹、事件详情分别占一栏。试点 62 条记录均已核对行首编号、所属层和靠右的状态。9 个签收重点按三个验收环节呈现，与首版 `4a661ca` 逐项比对的 58 个事件字段值全部一致。完整历史的右栏还显示输入、判断、输出和关联事件，可展开事件投影 JSON。已在浏览器从领域层 #46 的合并回执跳回引擎层 #44 的合并调度。[三个验收环节](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&view=highlights) · [合并回执详情](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46)

三栏候选 `24f216e62cb5ef5adcd13c3d8aac7052294f7069` 通过 80 项测试。以完整时间线版 `9149a0b60ab461360ed5cd688f976020934008e3` 为基准，轮次 `2026-11-21T11-06-26-981Z-dbdfd44b` 在两侧各完成四个固定场景，业务轨迹的首次差异均为 `null`。[本轮固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=c00f8788850fe208bf9bd7f2a38dbeed&scenario=publish-green)

**整笔交付时间线。** 从左侧选择试点 PR #4，默认可回看 62 条记录。51 个 Temporal 历史事件全部可展开，原有 9 个签收重点可单独筛选。另有 3 个 Orca 节点和 8 个 GitHub 节点，覆盖工作树创建、候选回报、必需检查及其 5 个实际步骤、PR 合入。60 条有来源时间，Orca 会话启动回执与候选回报只留存了事实，列入「时间未记录」。本机 DSH 已逐条回读全部 62 项详情。[完整时间线](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01) · [实际 CI 测试步骤](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=github-check-step-3) · [合并调度 #44](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=44) · [GitHub 合并记录](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=github-merged)

时间线候选 `8fc250f80674c6f999974d052e97a00d8ae3a116` 通过 77 项测试。以首版只读工作台 `3e8275fbc272f178f0e08789c495541eb4345298` 为基准，轮次 `2026-11-21T10-01-29-647Z-98dd4e7b` 在两侧各运行四个固定场景。全部通过，四场景的业务轨迹首次差异均为 `null`。[本轮固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=aed43ac65359cdfef06b97a83ee6edc5&scenario=publish-green)

**工作台回看。** 在「真实交付」打开试点 PR #4，可以看到 Claude 会话指纹 `3c97e964e9c8`、工作树指纹 `0119d0c09abe` 和候选的 CI。工作台已从本地 51 个 Temporal 历史事件中逐个核对索引引用的 9 个节点。批准事件给出仓库、PR 和完整候选 SHA，合并回执关联调度 #44，Workflow 终态与单独归档的 GitHub 回读一致。GitHub 记录的合并时间为 `2026-11-21T06:10:01Z`。[会话绑定 #1](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=1) · [合并批准 #37](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=37) · [合并回执 #46](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46) · [终态 #51](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=51)

本地工作台候选 `4a661ca2fd6c1711a436c90aafed69c8a15644ee` 通过 69 项测试，含真实宿主卸载重装、只有索引时的回读及原件不符时的拒绝用例。固定场景以主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 为基准，在轮次 `2026-11-21T07-01-42-186Z-4fa53230` 两侧各执行四个场景，全部通过。四项业务轨迹的 `firstDifference` 均为 `null`。[固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=7539ad60ba5e4ab6b317c976a9fa268d&scenario=publish-green)

控制端从主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 运行 `npm run task`，使用 `profiles/pilot.json`。任务 `v2-claude-sum-iterable-01` 绑定一棵从试点仓库 `main` 创建的 Orca 工作树和一个 Claude 结构化会话。Claude 在原会话回报完整候选 SHA，为可迭代数值序列实现 `sumIterable` 并补充三个用例。[运行索引及原始证据摘要](history/claude-task-signoff.json) · [实际试点 PR #4](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/4)

同一个 `autoSinglePr` 执行取得候选 `349b0227e705acd7011f00e5f9feccafdc9d2d4d`（#7），发布 PR（#13），回读绿灯（#30）。用户针对该仓库、PR 和 SHA 明确批准后，操作员通过 `npm run delivery -- approve` 提交决定。Workflow 接受 Update（#37），再次确认该 SHA 的检查通过（#40），随后 `mergeCandidate` 返回 GitHub 的合并回执（#46）。Update 完成（#50）及 Workflow 终态 `merged`（#51）均记录相同合并 SHA。[候选检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44874141803) · [GitHub 合并提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/b68732cd78fd4b5c5c685d0206f745e7d4dabc2a)

合入试点仓库的文件树与批准的候选一致。导出合并提交后，6 项测试全部通过；从主线代码离线重放全部 51 个 Temporal 历史事件通过。本轮覆盖首绿路径。控制端本地 `.xieshu/signoff/v2-claude-sum-iterable-01/` 保存 Orca 原生回执、原会话候选回报、操作员批准、完整 Temporal 历史及 GitHub 最终回读。

## 首批产品基线 · 2026-11-21

五个产品 PR 已依次合入 `wug7077-boop/xieshu-v2` 的 `main`，逐次核对过合入文件树与批准的候选。最后一项合入后的产品基线为 `36b967b2ab09c13a4f6bb16c4e64197d5291e1d7`。[基线提交](https://github.com/wug7077-boop/xieshu-v2/commit/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7)

| 已完成 | 验收证据 |
|---|---|
| 提取候选与授权规则，建立 V1 影子回放及 Temporal 历史重放 | r004、r007 的处置逐步可查；真实试点 PR #1 经人工批准后按 H2 合并，78 个历史事件可离线重放。[产品 PR #1](https://github.com/wug7077-boop/xieshu-v2/pull/1) · [首个试点及回放数据](history/single-pr-pilot.md) |
| 用 Orca 会话发现候选、投递 CI 反馈，由 Temporal 驱动单 PR | 两个独立的真实试点分别走到首绿待批准、红灯后原会话修复再待批准。截至本次基线两项 PR 均开放。[产品 PR #3](https://github.com/wug7077-boop/xieshu-v2/pull/3) · [首绿试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/2) · [返修试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3) |
| 以项目清单配置仓库、允许路径和必需检查 | 在第二个仓库交付了 V2 自身的工单 #2，产品 PR #4 已合入，工单已关闭。[产品 PR #4](https://github.com/wug7077-boop/xieshu-v2/pull/4) · [工单 #2](https://github.com/wug7077-boop/xieshu-v2/issues/2) |
| 每次迭代运行两版对照，用 DSH 插件查看三层轨迹 | 固定场景覆盖首绿、返修、重复候选、反馈写入结果不确定。人和 agent 可读取同一份步骤投影，按层定位首处分叉。[试验与归档 PR #5](https://github.com/wug7077-boop/xieshu-v2/pull/5) · [工作台 PR #6](https://github.com/wug7077-boop/xieshu-v2/pull/6) |

基线通过 59 项自动化测试。推入 `main` 后，GitHub 用推送前后的提交对照，四个场景的业务步骤及结果一致。GitHub 自动将报告追加到 `experiment-history`；归档的 manifest 和 HTML 已逐字节与 Actions 产物核对。工作台从归档回读到返修场景的 64 个事件和 22 个内部步骤。[基线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44864990159) · [自动归档运行](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44865077325) · [永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/9eb45007ea021e0d50c0787c86ae83a04f92ce23/runs/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7/44864990159-1)

## 主线验收 · 反馈回执丢失 · 2026-11-21

PR #8 的候选 `0c919abda57dbace1d1e523eada66be4d32d6ad9` 通过 60 项检查及四场景对照，经批准合入 `main`。合并提交 `dbb860a70ea753c9aebeb64b43eefacb11edb932` 的文件树与获批候选完全一致。[PR #8](https://github.com/wug7077-boop/xieshu-v2/pull/8) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44870959174) · [候选试验归档](https://github.com/wug7077-boop/xieshu-v2/tree/22c8808edd1a73e7e3a04e52a217b2129abf1bd1/runs/0c919abda57dbace1d1e523eada66be4d32d6ad9/44870959181-1)

主线轮次 `2026-11-21T05-30-17-006Z-52733085` 比较推送前的 `82c5658` 与合入后的 `dbb860a`。两版各四个场景通过，业务轨迹均一致。已逐字节核对归档的 manifest 和 HTML 与本次 Actions 产物。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871151399) · [主线永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/f55ed2b3a38ea20aa8f6fc790b1e65f2178f9673/runs/dbb860a70ea753c9aebeb64b43eefacb11edb932/44871151399-1)

### 本地候选验收

本轮以 PR #7 合入后的 `82c5658e13f5cc1e5147109ced82eca98ca82e7b` 为基准，候选与试验驱动均为 `16f40e42aa5fa9ba4e80877f5aa94d1b70239153`。本地 `npm test` 通过 60 项。对照轮次 `2026-11-21T05-13-48-955Z-0bf988dd` 在两个版本各执行四个场景，全部通过。[基准归档](https://github.com/wug7077-boop/xieshu-v2/blob/f0f5a8a1c592b6d10aac5fbcf9b4e2ed24d5aa09/runs/82c5658e13f5cc1e5147109ced82eca98ca82e7b/44866675465-1/manifest.json) · [本地工作台 · 结果待核对 · 模式层](http://127.0.0.1:4328/xieshu/experiments/?run=bcfe4fe7a2281cceee79b71d7d7e4a85&scenario=publish-ambiguous&layer=pattern)

| 在工作台展开 | 本轮候选侧的观察 |
|---|---|
| 模式层「发送反馈终态」 | 第 1 次候选检查失败。#23 调度 `sendFeedback`，PR 为 42，失败 SHA 为 `eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`。实际收件会话与任务绑定会话的指纹均为 `dd7df1164681`。模拟传输接受消息后丢失回执，计数为 1，操作指纹为 `e3d06d17610f`。适配器保存已尝试的 `pending` 记录，原 Worker 通过 #25 报告 Activity 失败。 |
| 引擎层「重启 Worker 并回放原执行」 | 原 Worker 在反馈 Activity 上报结果前开始停机。替换 Worker 在同一队列接手同一执行，#28 带有新 Worker 的身份，#29 返回业务状态 `reconciliation-required`。原历史只有一次反馈调度。 |
| 模式层「沿原操作键核对反馈回执」 | 夹具显式使用原输入和原键调用适配器。适配器从磁盘读到原发送意图，从绑定会话读到相同正文及消息 ID，并将本地回执写成 `complete`。模拟传输次数在核对前后均为 1。原工作流保留 #29 的终态。此核对是独立的试验观察，可从步骤内回读 #23、#25、#28 和 #29。 |

**首次差异。** 两版运行同一驱动，四场景的业务步骤、终态及三层对照均一致，业务 `firstDifference` 均为 `null`。与旧归档 `44866675465-1` 的候选侧比较，首绿的模式层一致；返修、重复候选和结果待核对的模式层都在第 1 次候选的反馈终态 #25 首次出现取证粒度差异。旧归档使用模拟 Activity，新轮次运行真实反馈适配器并计数。实际传输和原会话历史均由本地 Orca 夹具提供。[本轮记录接口](http://127.0.0.1:4328/xieshu/experiments/api/runs/bcfe4fe7a2281cceee79b71d7d7e4a85)

完整记录保存在共享 Git 目录下的 `experiments/2026-11-21T05-13-48-955Z-0bf988dd/`。版本及摘要见 `manifest.json`；两侧的 `base/publish-ambiguous.json` 和 `candidate/publish-ambiguous.json` 保存 Temporal 历史、适配器观察和重启核对结果。默认端口的 DSH 工作台已逐项展开候选步骤并回读四个关联事件。

## 主线验收 · 原会话暂时缺少匹配反馈 · 2026-11-21

PR #9 的候选 `8a060b024d69cf1e359f14ce66aeba84cf133c15` 通过 61 项测试，四个固定场景在基准与候选侧全部通过。已在工作台回读该候选的 CI 产物，两次核对使用同一会话和操作指纹。原消息不可见时本地回执保持 `pending`，找回原消息后回执转为 `complete`，模拟传输次数始终为 1。[PR #9](https://github.com/wug7077-boop/xieshu-v2/pull/9) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871800201) · [候选试验归档](https://github.com/wug7077-boop/xieshu-v2/tree/351b8b5aae47a10752fb9433efa0ee4ce08ccbad/runs/8a060b024d69cf1e359f14ce66aeba84cf133c15/44871800213-1)

获批候选合入 `main` 后，已核对合并提交 `0c228f189c44025b47a3230757710f53c89d2fb3` 的文件树与候选一致。主线轮次 `2026-11-21T05-40-29-966Z-da85246e` 以推送前的 `dbb860a` 为基准，四个场景均无业务轨迹差异。归档的 manifest 和 HTML 已逐字节与 Actions 产物核对。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871952034) · [永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/6067fa211eedcb4f368c33eb818305012f0d2f92/runs/0c228f189c44025b47a3230757710f53c89d2fb3/44871952034-1) · [主线工作台](http://127.0.0.1:4328/xieshu/experiments/?run=5780bc26965dc38df2bbd7b4d839881f&scenario=publish-ambiguous&layer=pattern)

### 本地候选验收

基准为已合入的 `dbb860a70ea753c9aebeb64b43eefacb11edb932`，候选为 `d707fee2096deeaec814bd31b41dd860796ea1dd`。`npm test` 通过 61 项。对照轮次 `2026-11-21T05-32-14-416Z-b93f111b` 用同一试验驱动运行两版，各四个场景全部通过，业务轨迹和三层对照均一致。[本地工作台 · 结果待核对](http://127.0.0.1:4328/xieshu/experiments/?run=62cb854d9c4cbee21d873e49b283325c&scenario=publish-ambiguous&layer=pattern)

与主线归档轮次 `44871151399-1` 比较，首次差异是「结果待核对」场景模式层第 3 个可见步骤「原会话缺少匹配的反馈消息」。工作流处于 #29 的待核对终态。夹具沿同一操作键显式回读两次，只改变该消息在模拟会话历史中的可见性。

| 回读原会话 | 适配器结果 | 模拟传输总数（核对前 → 后） |
|---|---|---|
| 可见历史中只有候选回报，缺少匹配反馈正文 | 返回结果未决，原操作的磁盘回执保持 `pending` | 1 → 1 |
| 原反馈正文与消息 ID 可见 | 找回先前投递的消息，同一操作回执转为 `complete` | 1 → 1 |

两次核对共用会话指纹 `dd7df1164681` 和操作指纹 `e3d06d17610f`。工作台已回读原调度 #23、失败 #25、新 Worker 的任务 #28 和终态 #29。共享 Git 目录下的 `experiments/2026-11-21T05-32-14-416Z-b93f111b/candidate/publish-ambiguous.json` 保存原始历史和两次独立的核对观察。

## 试验能说明什么

当前四场景实际运行 Temporal，并覆盖受测版本的 Orca 候选读取与反馈发送适配器及合并门禁。Git、Orca、GitHub 的外部响应及人工批准输入使用本地夹具。真实返修试点另有独立的 GitHub 证据。旧的精简归档只展示当时保存的业务摘要。调试模块最初提出的流程定义静态对比仍是设计资料；已交付的工作台聚焦实际执行轨迹。[试验夹具](../test/integration/measured-activities.mjs) · [调试模块原评估](history/flow-debug-assessment.md) · [工作台使用方法](../README.md#试验可视化工作台)

## 下一步建议

多切片并发、跨主题工作区写入排他、lead 更换，以及 V1 在途任务排空与退役，仍按原提案的阶段出口单独验收。继续复用 Orca；首个实际任务确需脱离 Orca 运行时，再评估 ACP 接入。[四阶段迁移方案](history/redesign-proposal.md#从现在切到-v2)
