# 交付流程与三层协作边界

本页说明协枢 V2 的单守护进程微编排运行时、4 类可插拔流程、合并前重测、幂等外写、外部 IM 连接器与主会话自动续办。另见 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md)、[微编排内核设计说明](../explanation/design/micro-orchestrator-kernel.md)、[组件职责](architecture.md) 和 [外部操作的裁决与恢复](architecture.md#外部操作的裁决与恢复)。

## 三层怎样协作

单 PR 流程只接受明确的 CI 成功状态。缺少结论或状态未知时，调度器记录失败并关闭等待项，确认会话结束后释放锁。只有 `completed` 结果可推进下游，未知执行状态按步骤失败处理。流程需要恢复时须显式声明补偿、重排步骤或等待等动作。重测与合并从原 Run 的已裁决 `approval` 等待项核对授权，已发起的动作只按原操作键回读。重测核对原运行及准确的下一轮次，合并核对 PR 编号、候选与合并 SHA。[异常与恢复回归](../../test/orchestrator-p0.test.mjs)

| 接缝 | 交付约定 |
|---|---|
| 任务上下文进入会话 | 简报提供任务 ID 和候选回报格式。控制端从项目清单和 Orca 回执固定仓库、工作树与会话；适配器回读原生身份、分支和 HEAD。 |
| [从立项预览发布工单](../how-to/workbenches.md#发布-github-工单) | 守护进程逐步核对发布操作，重启时只恢复已授权且未结束的发布记录。回执未知时仅回读原操作，不重发。发布结果停在待定稿，不能据此启动交付流程。 |
| 以已有 GitHub Issue 开工 | `xieshu task` / `xieshu run start` 向 `xieshu-daemon`（4330）提交创建 Run 请求。守护进程在单库短事务中核对项目登记、工单准入与冻结 `config_snapshot`，申请 `worktree:<path>` 独占锁并推进 `single-pr-delivery` 流程。 |
| 多 Agent 并行协作 | `parent-multi-agent` 流程由 Lead 生成计划产物后，经 `Fork`/`Join` 原语并行派发 N 个子 Run（可写子 Agent 独占各自 `worktree:*` 锁，只读调研/审查免写锁）。静态和动态计划在创建首个子任务前校验所有后代的仓库。只有内核可按绑定的子 Run 实际状态结算汇聚。跨 Agent 交接须通过 `run_artifacts` 与内核事件星型路由，禁止兄弟直聊。子 Agent 上报 `stuck` 时应触发 `Escalate`。父 Run 取消时级联回收会话与锁。 |
| 普通工单候选独立审查 | 受管单 PR 在发布前[按候选验收](#按候选验收)。关闭 `review.dispatchEnabled` 仅暂停新派审，已有会话和回执不明的启动继续沿原操作键核对。 |
| 工作树与部署环境互斥锁 | `resource_locks` 表统一管理 `worktree:<realpath>` 物理写锁与 `env:<repo>:<stage>` 部署环境锁；同时结合源仓 `writer-claims.sqlite` 保障跨进程与 Git Hook 的只读互斥。锁释放时调度器立即唤醒排队等待同一资源的 Run。 |
| 自动部署与验收验证 | `deploy-verify` 获取环境锁后部署并记录验收证据。生产审批绑定仓库、候选与环境。拒绝后禁止生产发布，调度器在安排补偿的同一事务中把待执行的正向步骤标为 `skipped`。 |
| 需求澄清 A 与 A→B | `clarification` 流程与项目开关 `clarification.enabled` 配合：A 产出规格草稿并开 `approval` Wait（看板审批卡与原主会话共用同一 `wait_id`），审批绑定仓库、主题、草稿版本与范围摘要。卡片展示实际简报。批准后 `Fork` 只读调查子 Run B，派发前再核对原审批与项目开关，完成后将调查产物回写 A。[需求澄清操作指南](../how-to/requirement-clarification.md) |
| 主 Agent 与用户的沟通事件 | 沟通与编排合并在同一个 `xieshu-daemon`（4330）进程内运行，共用 `registry.sqlite`（`journal_mode=DELETE`）。工作台与原主会话各持独立凭据并发收发；4330 按角色强制隔离权限，执行 Agent 凭证调用人工 Wait 裁决或取消 Run 一律返回 `403`。[任务对话指南](../how-to/operator-communication.md) |
| 敏感路径与任务范围 | 普通交付与委托允许跨目录修改，保留平台保护和容器拒绝项。历史切片按收集时冻结的允许路径核对。L1 本地 Hook（提交前与交卷 Stop）只读数据库拦阻越界；推送前 Git 适配器再次校验净 diff 与提交历史，命中违规阻断发布并向原会话回传结构化明细。 |
| 候选漂移与失败反馈 | 首轮 CI 和合并前重测时发现新候选，退回独立审查，撤销旧等待并清除旧版作者回报、风险决定和合并授权。等待批准期间需改代码时可打回原会话。 |
| 合并前重测与精确 SHA 合并 | 人工批准强绑定 `{ repository, pr, sha }`。批准后触发最新 `baseSha` 的合并前重测，通过后向 GitHub Merge API 传入精确 40 位 `sha` 并回读 `merge_commit_sha`。 |

相关源码：[纯微编排内核](../../src/domain/orchestrator-kernel.mjs) · [调度器](../../src/control/orchestrator/scheduler.mjs) · [单 PR 交付流](../../src/control/orchestrator/flows/single-pr-delivery.mjs) · [多 Agent 协作流](../../src/control/orchestrator/flows/parent-multi-agent.mjs) · [Orca 会话适配器](../../src/control/orchestrator/adapters/orca-session.mjs)

### 按候选验收

交付阶段记录外部动作、授权和恢复点。实施者如何探索、选工具、安排分工及实现，由其在授权边界内自行决定。预期文件用于定位，发布门禁继续检查保护路径、容器拒绝项和实际变更历史。

- 新受管任务的实施和审查共用开工时冻结的[工单](../agents/issue-tracker.md#启用开工检查时的工单写法)。正文中的围栏示例保留为材料，不生成段落或编号。独立审查可核对同一 SHA 的作者回报，最多带入 12,000 字符，截断会注明。原卡和作者回报只作待核实材料，工作台不下发这两份私有副本。
- [审查回报](../how-to/operator-communication-delegation.md#候选独立审查)绑定原会话和完整 SHA。每个验收编号恰好出现一次，顺序不限，未编号正文整体按 AC1 验收。每项须有非空证据。全部为 `pass` 且没有阻塞发现才算通过。`advisory` 是建议，未注明严重度的发现按阻塞处理。
- `fail` 或 `unknown` 必须有阻塞发现，触发返修。只有有效报告才计入审查轮次。达到 `maxReviewRounds`（默认 3）且仍有阻塞项时，进入 `review_risk`。操作员可打回、取消或显式接受当前候选的风险。接受风险记为 `waived`，保留原结论、裁决人、理由和决定 ID。历史跳过审查另标 `skipped`。两者均不替代 CI、合并批准和重测。
- 无效报告或异常退出记为协议故障，`review` 产物标为 `pending`，记录累计 `failureCount`，不增加轮次。连续故障最多自动补派一次，换候选或人工重试不重置连续故障次数。发现协议冲突或再次失败时进入 [`review_protocol_error`](../how-to/delivery-cli.md#处理审查协议故障)。旧版未决的 `review_risk` 若有 `binding.reason` 且无 `binding.round`，也按故障处理。旧运行若已接受风险但没有有效阻塞证据，继续核对已发出的操作，禁止新的发布或合并。
- `review` 产物沿用现有存储。看板按 Run 和完整 SHA 取最新版本，展示预期编号、逐项证据、阻塞与建议。历史任务缺少冻结卡或旧回执缺少候选绑定时，标明待核实，沿原快照恢复，不从当前 Issue 猜测旧版内容。

### 独立审查工作树

[审查会话适配器](../../src/control/orchestrator/adapters/review-session.mjs)按工单、实施树、候选 SHA 和操作键创建[独立工作树](../../src/agents/review-worktree.mjs)，在单 PR 容器登记[只读绑定](architecture-guards-and-hooks.md#强制护栏与工作树角色)，保留实施树原有写权。建树、派发和回收前分别持久化 `run_steps.pending_op_key`。回执不明时只回读原操作。每次结算只增加有效轮次或累计故障次数，两者与运行号、SHA 共同确定下次派审的操作键。同一次运行中交接写者保留审查计数。

只采信原审查会话结束时的末条助手回复。派审及采信报告前核对实施者写权、两棵树的干净度和完整 SHA。释放会话前复核报告、唯一挂载、树身份和只读绑定。末条含开发者交卷标记、会话或委托与派发不符、报告被撤回或结论已变时，直接报告 `review-protocol-conflict`，不自动补派。

释放审查会话后，`review.cleanup-queued` 记录待回收项。守护进程启动时及此后每分钟最多巡检 10 项。只有归属明确、无子树、无会话或终端挂载、工作树干净且没有被忽略文件时，才请求安全移除。确认 Orca 完整清单中已无该树，且工作树路径和 Git 管理目录均已消失后，释放只读登记并记录 `review.cleanup-completed`。无法确认时保留只读登记，回收核对异常见 `review.cleanup-pending`。回收完成不保证分支已删除。

### 执行阻塞与换版

受管单 PR 原会话报告阻塞后，工作台读取同一个开放等待项。结构化反例可附原假设、复现依据、影响项与修订建议。普通原因按通用阻塞处理。报告只提供事实，人工决定必须匹配等待号、仓库、执行、原会话、冻结版本及所选动作。补查保留原约定，反馈回执迟到沿原操作键核对。

普通根单 PR 可交回原工单修订。核实新版定稿后，单独提交新版版本号和批准决定 ID 才能授权开工。核对仓库策略、工作树、写入者与锁后，在同一事务关闭旧执行并登记后继执行，保留双向关联。旧证据与批准仅供追溯。父子任务与质量整改不开放此换版动作。

交接要求用户明确选择接手方。核对原会话已脱离、同树没有其他会话后才释放写入权。接手沿原任务版本和工作树进行，遇到未知启动结果只回读原操作。已停止会话不能继续补查，需先处理交接。详见[阻塞裁决](../../src/control/orchestrator/flows/coding-decisions.mjs)、[写入权交接](../../src/control/orchestrator/adapters/coding-handoff.mjs)和[回归测试](../../test/orchestrator-coding-decisions.test.mjs)。

### 调度与异常收口

调度器同步选取并登记本轮任务，再异步等待本轮结果。其他轮次可使用剩余运行名额，同一任务不会同时执行两次。Agent 步骤在进入异步调用前预留全局名额，已启动会话和启动回执未明的操作占用名额，恢复观察时沿用原名额。返修留言由执行会话在取得名额后发送，排队期间不重做发布或重测。

调查回执必须明确提供 `findings` 数组。无发现返回 `[]`，每项须有标题或摘要，并明确给出 `pass`、`fail`、`pending` 或 `waived`。子任务阻塞会记录 `run.escalated`，并在直接父任务记录关联子任务的 `child.escalated`。提交产物或派发子流程时若发生异常，内核回滚这次事务，再独立记录失败，保留原操作键并按会话回收规则收口。[推进与恢复回归](../../test/orchestrator-progress.test.mjs)

### 取消与会话回收

取消时，内核关闭等待项，跳过未完成步骤。没有在途操作和活跃会话的任务可以立即取消。其余任务以 `cancelling` 保留会话和锁，父任务等待子任务回收。正常结项或失败也经同一回收流程保存预期终态。宿主调用始终在事务外执行。

启动回执不明时按原操作键找回会话。提供 `releaseSession` 的传输须返回 `{ ok: true }`，若带会话 ID 则必须与目标一致。停止前持久化 `pending_op_key`，未确认时仅回读。默认 Orca 聊天沿原会话 ID 查询本轮结束或退出状态。回执不明时记录 `session.release-pending` 并退避重查，重启后继续回收。确认后才释放工作树写锁并唤醒等待者。[协作与回收回归](../../test/orchestrator-coordination.test.mjs)

### 部署与验收回执

`deploy-verify` 使用运行环境提供的部署器。预发和生产按相同规则执行。调用 `deploy` 或 `rollback` 前，流程在 SQLite 步骤中提交 `pending_op_key`，再把 `opKey`、`action`、`repository`、`environment`、`runId` 和完整 `targetSha` 传给部署器。部署器应按操作键保留结果。

| 时点 | 部署器须提供的证据 | 流程如何处理 |
|---|---|---|
| 写入返回 | `ok: true`，部署返回实际 `deployedSha`，回滚返回实际 `restoredSha` | 实际版本须等于目标。回执中给出的仓库、环境、任务、操作和版本信息必须一致。结果不明或冲突时不推断写入成功，也不自动覆盖环境 |
| 超时或重启 | `readOperation` 接收上述六个字段，最终回执还须返回原 `opKey` | 暂无结果可返回 `null` 或 `{ status: 'pending' }`。流程退避后继续回读，不重发写入。缺少回读能力时保留原键并以 `deployment-receipt-unknown` 结束 |
| 健康检查 | `verify` 接收仓库、环境、任务、目标版本和 `phase`（`deploy` 或 `rollback`），须明确返回 `ok: true`。可附标准 `items` 清单，条目仅允许通过或已豁免 | 失败、待定或格式错误的条目均阻断放行。确认恢复版本后持久化该结果，健康检查超时只重试检查。检查通过才写入回滚产物和验收清单 |

[部署回执与重启回归](../../test/orchestrator-deployment.test.mjs)

### 部署回滚的版本归属

部署器在 `deploy` 时记录传入的 `runId` 和实际部署的完整 SHA。预发验收后释放锁，其他任务可在等待生产裁决时发布。回滚重新取得锁后，流程通过 `readDeployment({ repository, environment })` 读取当前 `{ runId, deployedSha }`。归属或 SHA 不匹配、缺少读取能力或返回空结果时，流程以 `rollback-ownership-conflict` 结束，保留冲突信息且不写回滚成功产物。

持续持有原部署锁时可直接补偿。所有 `rollback` 调用均携带 `expectedRunId`、`failedSha` 和要恢复的 `targetSha`。部署器须在写入时原子核对前两项，若环境已变化则拒绝写入，以覆盖外部发布发生在回读与回滚之间的情况。[部署回归](../../test/orchestrator-e2e.test.mjs)

### 合并前重测

微编排 GitHub 适配器校验回执中的仓库、PR、候选、目标分支、基点、作业名、运行号和尝试次数。作业名由可信适配器配置，默认 `delivery-checks`。重测还须匹配原操作键。合并使用只读 `prepareMerge`，流程保存操作键后才调用返回的写入函数。旧适配器缺少预检能力时停止办理。

新交付在开工配置中固定 `verifyForMerge`。合并批准通过 `POST /api/waits/:waitId/resolve` 提交并核对 `{ repository, pr, sha }` 强绑定。批准后流程请求同一 Actions run 的下一轮完整验证（`run_attempt > 1`），CI 在 runner 内显式拉取远端最新目标分支与已批准的固定候选提交做本地合并（冲突直接失败）并执行完整检查，不依赖可能滞后的 `refs/pull/<PR>/merge`。GitHub 适配器核对仓库、PR、分支、指定 job、候选及目标分支实时提交（`GET branches/<base>`）；若主线在重测后继续前移，过期结果阻止合入并要求按最新基线复核。托管端分支保护或合并队列兜底读写之间的并发主线更新。[触发、回执和项目接入](../../README.md#交付验证)

重测在第一次外部请求之前读取目标分支基点。读失败可安全重试。准备写入时同时保留原操作键、CI 运行号、预期尝试和基点。重启后只读原运行和尝试，拒绝缺失或错配的旧记录。合并前再次检查批准和基点，基点变化时停止本次交付。已有合并意图时只回读原 PR 与候选，无法确认时保留待核对状态。重测或合并被明确拒绝后结束该次运行，保留记录供排查。

### 分离式门禁 SPI

纯领域门禁契约位于 [orchestrator-kernel.mjs](../../src/domain/orchestrator-kernel.mjs) 与 [merge-receipt.mjs](../../src/domain/merge-receipt.mjs)，负责无副作用地判定候选范围、敏感路径、审查严重度、CI 检查与合并回执。

在 ADR-0004 切入纯 Node.js 微编排内核后，原跨进程 `gate_intents` 多态表与 Temporal 桥接执行器已整体退场，外部不可逆写操作收敛为**天然幂等写前查 + `run_steps.pending_op_key`**：

1. **写入前登记**：步骤写入 `pending_op_key` 与 `pending_op_meta`（短同步 SQLite 事务）。
2. **写前幂等查证**：重试或进程冷重启时，若 `pending_op_key` 非空，适配器先只读回查远端事实（如按 `head=<branch>` 查开放 PR、按 PR 号查是否已 `merged`、按 Orca `requestId`/`runId` 查是否已送达），确认已生效直接复用回执，绝不重复外写。
3. **显式退避与人工升级**：瞬态网络/读取失败由调度器按 `next_retry_at` 指数退避；远端明确冲突或超轮次上限转 `waiting` 生成统一 `decision_card` 交人工裁决。

[GitHub 交付适配器](../../src/control/orchestrator/adapters/github-delivery.mjs) · [编排仓储](../../src/control/store/orchestrator-store.mjs)

### 工单控制进程

旧版每工单动态生成并自毁 systemd unit 的控制进程模型（`issue-controller.mjs`、`issue-task-controller.mjs`）已按 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) 彻底退场。

现行运行时仅维护**唯一静态常驻守护进程 `xieshu-daemon`**（监听 `127.0.0.1:4330`，可通过 `xieshu daemon` 启动或 `xieshu daemon-unit` 生成单一静态 systemd user unit 托管）：

- 可选的[常驻质量巡检](../how-to/quality-sync.md#配置常驻巡检)默认关闭。启用后按登记库旁的本机策略调度单轮子进程，只读活跃名册。巡检不生成交付 Run，不向项目和远端写入，不依赖工作台。
- [巡检整改](quality-remediation-spec.md)由本机操作员单独确认。CLI 核对定稿要求，在登记库旁预留操作键，通过 `POST /api/quality-remediation/v1/runs` 按确定的运行号提交给原有澄清或单 PR 流程。旧版守护进程没有此入口，不能代为受理。受理事务按仓库、工单和在途问题排重。回执不明时只读核对。受管实施和审查共用固定工单卡，工作台不展示该私有副本。合并回读提供验收依据，测试中心再核对发起轮次及合入后的主线复测。
- 合并原 4330 沟通 HTTP/SSE 服务、微编排调度循环与轻量唤醒网关，是 `registry.sqlite` 的唯一常驻写库进程（单事务 <2ms，慢 I/O 全部异步限流池化）。
- 启动时，[编排仓储](../../src/control/store/orchestrator-store.mjs)查出所有含 `running` 步骤的排队、运行或等待任务，逐个在同一事务内重置中断步骤、唤醒任务并记录 `run.recovered`，保留原操作键和元数据用于对账。处于 `cancelling` 的任务仅唤醒回收。恢复和级联取消均独立于看板分页，恢复后的执行仍受调度并发上限约束。[规模边界回归](../../test/orchestrator-progress.test.mjs)
- 所有 `xieshu run`、`xieshu task` 与 4328 DSH 看板页面通过本机回环 HTTP + SSE 与守护进程交互；L1 本地 Hook 继续只读直连 `registry.sqlite`（`journal_mode=DELETE`），不依赖守护进程在线。

[守护进程入口](../../src/control/orchestrator/daemon.mjs) · [统一编排 CLI](../../src/control/orchestrator/cli.mjs) · [历史调研归档](../explanation/research/issue-controller-supervision.md)

### 独立外部 IM 连接器

4330 以纯 ESM 独立运行。可选的 `bin/im-connector.mjs` 与 `src/adapters/channels/` 在另一低权进程运行，通过固定回环 origin 和事项级 `source` Bearer 授权查询及提交普通留言。签名、租户、外部主体、目标绑定和行为许可均在接入端核对。连接器进程仅需自己的配置与数据目录权限，独立启停。[部署与 webhook 协议](../how-to/operator-communication-operations.md#独立外部-im-连接器)

连接器用 `Last-Event-ID` 消费 4330 的变更流，将增量游标和 `channel_outbox` 意图写入同一短同步事务。出站派发与原键核对均在事务外完成。外部已读只更新连接器自己的出站行；`wake_outbox`、沟通已读位置和业务审批由 `xieshu-daemon` 统一办理。[两条出站路径](../explanation/design/thin-kernel-event-bus-spi.md#事件总线与两条出站路径)

### 工单主会话自动续办

人工等待开启、裁决或 Agent 阻塞上报时，`xieshu-daemon` 为同仓库仍有效的绑定线程在同一 SQLite 事务中写入 `run_events`、`communication_events` 和 `wake_outbox`。看板读取编排事件，主会话经发件箱异步接收提醒。内部汇聚和资源锁等待不发提醒。

- 登记库用 `communication_threads_active_session` 部分唯一索引约束 `released_at IS NULL` 的主会话独占绑定；确认终态且无待答请求时在同一事务内释放占位，保留历史事件与只读回看。
- 精简后的 [wake-gateway.mjs](../../src/control/wake-gateway.mjs) 负责发件终端健康探测、同线程待办合批投递、认领超时按到期时间分组告警及操作员手动补发，健康核验短暂等待期间沿用可用状态，持续阻塞 8 秒后撤销可用状态，恢复时重新核对终端。
- [唤醒发件箱](../../src/control/wake-outbox.mjs) 用 `batchKey` 关联同封邮件的回执，用 `alertKey` 关联同一批次内同时到期的待办。旧告警沿用原批次键。补发只替代所选告警内尚未认领的待办。异步查询返回后，网关在事务内逐项核对投递尝试和当前状态，跳过已处理项。[重启、补发与并发回归](../../test/wake-batch.test.mjs)
- [Orca 唤醒适配器](../../src/agents/issue-continuation-orca.mjs) 拒绝空白工作区身份。原生回执中的收件会话、标题、正文与消息 ID 都通过核对后才确认送达。发件箱保存发送实例和恢复核对时间，重启后在回读前记录核对机会已使用。探测期间入队的新操作键按线程清除旧退避，健康查询不改投递状态。空闲时默认间隔 15 秒探测发件端。工作区冲突在投递前按待办记录原因，恢复绑定后沿原键继续投递。[回执、计时与退避回归](../../test/wake-delivery.test.mjs)

#### 主 Agent 的合法交接点

领域函数 [mainAgentDrive](../../src/domain/main-agent-drive.mjs) 按本地事实判定合法交接点：未读留言/答复、待核收报告、就绪待办触发 `RUNNABLE`；终态进入 `TERMINAL`；待答请求、调查审批、PR 合并批准、审查协议故障与审查停损裁决进入 `WAITING_HUMAN`；活跃 Worker/审查/CI 证据触发 `WAITING_EXTERNAL`；其余空闲停靠。[操作与恢复](../how-to/operator-communication-delegation.md#工单主会话自动续办)

## 整改准入边界

本机 CLI 先核对工单与主线，向登记库旁的私有文件写入有时限的操作预留。守护进程按运行号读取预留，由独立子进程重新核对来源、主线、工单和请求摘要。默认编排器装配整改准入策略，通用调度器在创建运行的同一事务内调用同步检查。调度器无需加载工作台或解析质量清单。核对失败、预留过期和重复请求都不能产生第二次派工。
