# 任务卡要求

本页说明交付需要满足什么条件、如何核对候选和处理反例。登记时固定[工单版本](issue-tracker.md#启用开工检查时的工单写法)、基准完整 SHA 和已引用的独立方案版本。定稿、开工、合并分别授权。

| 交付约束 | 可以据此判断什么 |
| --- | --- |
| 目标 | 谁在什么场景下能得到什么结果，修复时原问题怎样出现。 |
| 边界 | 哪些工作纳入或排除，哪些契约、权限和保护路径必须遵守。普通工单的预期文件用于定位，可跨目录修改相关实现与测试。平台保护路径和容器拒绝项始终生效。 |
| 验收 | 每个可独立判定的结果及依据。多项建议按 `- AC1: …` 编号。未编号时，审查以 AC1 代表整段验收正文。 |

## 实施与取证

Agent 自主选择探索顺序、工具组合、实现路径与分工。已有事实足够时可以直接实施。发现更短路径或反例时，按目标与边界判断是否采用，说明影响验收的差异。仅改变实现方式无需修改工单。

证据应能从实际入口复核。修复给出登记基准和候选对同一输入的表现，新增能力给出可观察的行为。若建树时分支已快进，区分实际起点和登记基准。说明外部替身、环境限制及未验证项。合入、部署与目标环境验收各自取证。

### 本地验证分层

本仓按本轮变更的风险和整单已有证据确定验证范围。此前涉及更高层级时，只有上一候选已通过相应完整验证，局部返修才可降级。边界不明按 T3。已有同版完整检查覆盖定向用例时可直接引用结果。

| 层级 | 变更范围 | 本地验收依据 |
| --- | --- | --- |
| T1 | 仅说明文档 | `git diff --check`。涉及 `AGENTS.md`、`docs/agents/`、`docs/document-governance.md` 或测试读取的规则时，加 `npm run check:architecture` 与 `npm test`。 |
| T2 | 非核心局部改动，如展示、格式化、独立工具或测试 | `npm run check:architecture`、`npm test` 和受影响的定向用例或集成套件。改变 DSH 装配或生命周期时还要核对[插件验收](../reference/dsh-plugins.md#如何验收)。 |
| T3 | 交付核心改动，含返修 | `npm run check:architecture`、`npm test`、完整 `npm run test:integration` 和提交本地候选后的[内核场景](../../src/lab/kernel-scenarios.mjs)试验 `npm run experiment -- --base <登记基准> --candidate HEAD`。 |

T3 包括以下职责和路径。

- 编排、门禁与持久化包括 `src/control/orchestrator/`、`src/control/store/orchestrator-store.mjs`、`src/control/lifecycle-drain.mjs`、`src/control/store/identity.mjs`、`src/domain/orchestrator-kernel.mjs` 和 `src/control/gate-providers/`。
- 启动、委托、验收和唤醒包括 `bin/run-task.mjs`、`bin/xieshu.mjs`、`src/control/run-writer.mjs`、`src/control/issue-delegation.mjs`、`src/control/issue-review.mjs`、`src/domain/issue-card.mjs`、`src/domain/issue-review.mjs`、`src/control/communication-*.mjs` 和 `src/control/wake-*`。
- 外部操作和资源锁包括 `src/agents/native-orca.mjs`、`src/agents/issue-worktree.mjs`、`src/agents/workspace-writer.mjs`、`src/agents/writer-claims.mjs` 与 `src/github/`。
- 试验契约与 CI 包括 `packages/experiment-trace/`、`scripts/delivery-verification.mjs` 和 `.github/workflows/check.yml`。

T1/T2 省略本地完整集成或试验时说明层级、变更范围、跳过项，以及沿用的完整 T3 候选 SHA（如有）。必跑项受阻须标明未完成，不能据此降级。托管端 PR CI、批准后重测与合并队列仍按[交付验证](../../README.md#交付验证)执行。

## 候选逐项验收

交卷说明应让人能按完整候选 SHA 查到每项实际结果和依据，格式自选。实际改动超出预期文件时说明与目标的关联。相同证据可供多项引用。只在协枢派发的实施会话中，最终回复末行用裸文本 `XIESHU_CANDIDATE <workflowId> <40位SHA>` 关联工作树 HEAD。

发布前由独立审查核对同一版工单和候选。遗漏、重复、证据为空或未验证均不能算通过。接受风险、跳过审查和实际通过分别记录。发布后的 PR、CI、批准和合并回执从[任务看板](../how-to/workbenches.md)按原 Run 回读。[审查协议](../reference/architecture-delivery-flow.md#按候选验收)

## 换版与补证据

同一候选缺非代码证据时，可补充可回读记录。审查阻塞、路径违规或 CI 失败时，原会话收到依据后可继续返修。等待合并批准时需要改代码，可由操作员打回。新候选重新审查，旧版证据、豁免与批准不能替新版放行。

## 前提失效

反例表明必须改变目标、范围、对外契约或验收条件时，说明冲突条目、基准、可复现输入、实际结果和待决定的取舍。受派会话用裸文本末行 `XIESHU_BLOCKED <workflowId> <具体原因>` 交回[重审](issue-tracker.md#定稿前核查)，暂停交卷。需要隔离核实时可用[临时冒烟树](../how-to/issue-pre-finalization.md#临时冒烟树)。

修改 Issue 不会覆盖原 Run 的快照。变更授权前核对[原任务写入权](../how-to/delivery-cli.md#在已有工作树启动或交接-claude)，按[修订与定稿规则](issue-tracker.md#修订定稿与首次开工核对)处理新版。
