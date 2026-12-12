# 任务卡要求

本页维护开工简报应包含的信息，以及单工作树工单的执行取证、候选回报与评审回读约定。工单修订准入（工单 #75）与旧预留缺启动快照的历史兼容说明见[工单 #75 兼容归档](../history/issue-75-legacy-compatibility.md)。

- 任务卡引用原 Issue、登记时固定的工单版本、目标、执行范围和负责的验收项。范围沿用工单的 `### 纳入` 和 `### 排除`。
  - **硬允许**用于并行切片、窄热修和纯文档任务，逐个列出 `strict` 白名单中的文件。
  - **预期范围**用于常规工单，列出模块目录与主要文件。同模块内合理的拆分与补测试不算越界。
  - **禁碰边界**写在 `### 排除` 下，始终按硬约束执行。路径禁区对应 `guardFloor.deny` 或敏感路径规则。
- 独立方案同时记录完整提交和文件路径；双切片共用父工单和方案版本，各自携带分配的验收项。
- 单工作树首条实施简报带上登记基准的完整提交 SHA；Orca 建树前若快进了目标引用，另记实际建树起点，按登记基准复核原反例。
- 续办沿原 Run、工作树与会话；候选提交、PR、CI 和合并回执由交付记录关联。定稿批准、开工授权、PR 合并批准分别办理。

## 实施与取证

实施 Agent 自主安排探索、实现、复现和验证顺序。修复交卷时，关联登记基准上的原反例、同一输入在候选上的结果及相关回归；原反例与登记记载有差异时，先核对版本、夹具和环境并记下受影响验收项。纯新增能力提供对应验收项的行为证据。取证走工单实际入口，记录命令或操作、可见结果、外部替身和未验证项（例如改了续办，应从原任务发起一次续办）。

### 本地验证分层

多轮审查局部返修按本轮增量与整单改动范围共同判定本地验证层级（边界不明或无法确定是否影响交付主流程核心时一律按 T3 执行）。

| 层级 | 适用范围 | 本地必跑 | 本地可免跑 |
| --- | --- | --- | --- |
| T1（纯文档与规则文案返修） | 本轮变更仅涉及 `README.md`、`docs/`、`AGENTS.md` 等纯文档文件，未改任何代码、脚本或配置；若整单此前含代码改动，上一候选须已通过对应层级的完整本地验证 | 纯说明文档至少跑 `git diff --check`；若触及 `AGENTS.md`、`docs/agents/`、`docs/document-governance.md` 或被单测读取的规范/任务卡文档，另须跑 `npm run check:architecture` 与全量单测 `npm test` | `npm run test:integration`、16 场景本地 `npm run experiment` |
| T2（非流程核心的局部代码返修） | 本轮返修仅修改未触及交付流程核心的代码（如工作台只读/展示层、独立插件 UI/客户端、参数校验/格式化、独立辅助工具、纯单测或文档治理等），且**未触及**下方任一 T3 流程核心路径；若整单此前含 T3 改动，上一候选须已通过完整 T3 验证 | `npm run check:architecture`、全量单测 `npm test`（含 `test/replay-history.test.mjs`）、对应受影响子系统的定向单测或单套受影响集成回归；若改动 DSH 插件装配或生命周期，仍须按[插件验收](../reference/dsh-plugins.md#如何验收)验证 | 无关套数的完整 `npm run test:integration`、16 场景本地 `npm run experiment` |
| T3（交付流程核心改动或触及核心路径的返修） | 首轮或任一返修轮次触及下方任一 T3 路径，**绝不降级** | `npm run check:architecture`、全量单测 `npm test`、完整 `npm run test:integration`（若本机 4328/4330 端口正在监听，按[单 PR 集成回归说明](../how-to/delivery-cli.md#查看与批准单-pr-交付)在私有回环网络执行完整 `npm run test:integration`；若受环境限制仍未能运行 `test/integration/delivery-entrypoints.mjs`，须显式记为 **T3 未完成/未验证项**，不可视为已通过完整 T3，见下方留痕约束），以及先提交本地候选后运行 16 场景对照试验 `npm run experiment -- --base <登记基准> --candidate HEAD` | 无 |

**T3 交付流程核心路径（首轮或任一返修命中以下任一项即须完整执行 T3）：**

- Temporal Workflow：`src/engine/`（含 `delivery-core-v2.ts` 等全部 Workflow）。
- 交付核、Workflow 依赖领域模块与门禁执行：`src/domain/delivery-core.mjs`、`src/domain/author-feedback.mjs`、`src/domain/issue-continuation.mjs`、`src/domain/slice-delivery.mjs`（及其他被 `src/engine/` 直接导入的领域模块）、`src/control/issue-delivery-core.mjs`、`src/control/separated-gate-executor.mjs`、`src/control/delivery-core-activities.mjs`、`src/control/delivery-transition-consumer.mjs`。
- Workflow / 写者启动入口、续办/唤醒与切片发布：`src/control/run-issue-task.mjs`、`src/control/run-slice-pr-delivery.mjs`、`src/control/run-slices.mjs`、`src/control/run-writer.mjs`、`src/control/issue-continuation*`、`src/control/slice-pr*`、`src/control/issue-controller*`、`src/control/issue-delegation.mjs`、`src/control/issue-review.mjs`、`src/control/wake-*`。
- 外部副作用与资源锁适配器：`src/agents/orca.mjs`、`src/agents/issue-worktree.mjs`、`src/agents/workspace-writer.mjs`、`src/agents/writer-claims.mjs`、`src/agents/delivery-writer-binding.mjs`、`src/github/`。
- 跨层追踪/试验契约与 CI 验证脚本：`packages/experiment-trace/`、`scripts/delivery-verification.mjs`、`.github/workflows/check.yml`。

**留痕与兜底约束：**

- 采用 T1 或 T2 跳过本地 `npm run test:integration` 或 `npm run experiment` 时，须在最终回复的候选验收表或未验证项中显式写明：采用的层级、本轮增量改动路径为何未命中 T3、本地跳过的具体命令，以及（若整单此前已通过 T3）所沿用的最近一次通过完整 T3 的 40 位候选 SHA。
- 若因本机 4328/4330 端口占用等环境限制仍未能运行 `test/integration/delivery-entrypoints.mjs`，必须显式记为 **T3 未完成/未验证项**，**不可**据此视为已通过完整 T3 或将后续返修降级为 T1/T2，仍须由具备干净回环的环境或托管端 CI 补齐。
- 本地验证分层仅用于优化本地多轮返修周转，绝不替代也不放松托管端 `delivery-checks`、操作员批准后的 `run_attempt > 1` 完整集成重测与合并队列 `merge_group` 校验，见[交付验证](../../README.md#交付验证)。

## 候选逐项验收

本地验收通过后，在最终回复里逐条写出验收项在该候选上的实际结果，再写候选标记行。

| AC 编号 | 候选完整 SHA | 实际结果 | 证据 | 实际改动文件与预期范围的差异及原因 |
| --- | --- | --- | --- | --- |
| AC1 | 取得该结果时的 40 位提交 SHA | 该候选的退出状态、关键输出和回归结果 | 可回读的命令记录、基准反例、候选测试或 CI 链接 | 按候选 diff 记录与预期范围的差异及原因，吻合时填「无差异」 |

- AC 编号沿用任务卡带入的编号，候选完整 SHA 写取得该结果时的提交；换版后重核受影响项，旧 SHA 行在实际结果标为作废。
- 范围差异列供只读核对，不作为阻断条件。使用任务扩窗时列出授权条目和对应实际改动，供评审核对。
- 采用[本地验证分层](#本地验证分层)的 T1 或 T2 跳过本地 `npm run test:integration` 或 `npm run experiment` 时，须在验收表或未验证项中显式写明：采用的层级、本轮增量改动路径为何未命中 T3、跳过的具体命令，以及整单最近一次通过完整 T3 的 40 位候选 SHA（整单未触及 T3 时注明无）。
- 实施 Agent 回报本地候选及逐项证据；发布后由评审从平台按同一候选 SHA 回读 PR、CI 和补充证据，逐条核对。
- **末行候选标记**：最终回复末行必须为裸文本 `XIESHU_CANDIDATE <workflowId> <40位SHA>`，与工作树 `HEAD` 一致；末行之后不跟任何字符、代码围栏或反引号，标记行本身也不加反引号或放入代码围栏（仓级 Stop 自检强制校验）。

## 换版与补证据

协枢只在两个阶段读取会话最后一条已完成回答末行的新候选：

- **首次发现候选、本地回报被读取之前**：尚未发布，回报新 SHA 即以它为准。
- **敏感路径拦截或 CI 失败之后**：失败证据发回原会话，Run 进入 `awaiting-repair-candidate`。仍可满足已定稿契约时在同一 Run、工作树和会话继续，回报新 SHA 完成换版 `X -> Y`，原 PR 随新 SHA 复查 CI；被敏感路径拦截的 SHA 不再发布；返修用尽后进入 `repair-budget-exhausted` 转人工。

候选通过 CI 进入 `awaiting-approval` 后，Run 不再读取新候选。若缺少非代码证据，按原 PR 对应同一 SHA 补齐再批准（批准、合并前复核与合并回执均绑定仓库、PR 与该完整 SHA）。此时若需改代码或冻结依据，停止回报新候选，按[前提失效](#前提失效)收口。

发布、CI、批准 `decisionId` 和合并 `mergeSha` 从「真实交付」与「门禁管理 · 交付检查」按同一 Run 回读（见[工作台指南](../how-to/workbenches.md)）；验收表证据列引用这些记录，不手抄平台状态。

## 前提失效

可复现证据表明必须变更已定稿的目标、范围、对外契约或验收条件时，沿原会话交回重审：

1. 在原会话写明登记基准、可复现输入、命令及实际结果、冲突的定稿条目和待决定行为；最终回复裸文本末行写 `XIESHU_BLOCKED <workflowId> <具体原因>`，停止回报新候选。
2. 主 Agent 带证据回到[定稿前核查](issue-tracker.md#定稿前核查)请维护者重审；需隔离在途改动时按[临时冒烟树](../how-to/issue-pre-finalization.md#临时冒烟树)核实；启用修订准入的仓库沿[修订、定稿与首次开工核对](issue-tracker.md#修订定稿与首次开工核对)办理。
3. 原 Run 保留登记时的工单版本与方案快照，更新 Issue 不会改变它，同一工单也不能再次登记。操作员按[交接说明](../how-to/delivery-cli.md#在已有工作树启动或交接-claude)核对并收口原任务写入权，再用新工单或新授权续办。
