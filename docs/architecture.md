# 三层职责和迁移边界

本页维护 V2 架构约定与可复用的 V1 规则。职责或实现边界改变时，随代码更新对应条目。验收结果和待办由[实施进度](progress.md)维护，早期选型依据见[重设计原提案](history/redesign-proposal.md)。

| 层 | 谁持有事实 | 协枢的职责 |
|---|---|---|
| 模式 | Orca 持有工作树、结构化会话及消息投递回执 | 绑定已派发的工作区和会话，将提交回报及失败反馈关联到原任务 |
| 领域 | Git、GitHub Actions、人工决定和可信检查分别持有外部事实 | 核对仓库、PR、候选 SHA、验收范围及授权。检查过 H1 不授予 H2 的合并权 |
| 引擎 | Temporal 持有 Workflow 历史、运行阶段、等待与恢复 | 在 Workflow 中决定下一步，通过 Activity 执行外部读写，保留原操作的稳定标识 |

选型优先复用满足验收条件的已有组件。许可证随上游来源记录，候选范围包括 Apache-2.0 及其他许可证的实现。

当前复用 Orca，直到第一个实际任务需要在没有 Orca 的主机上运行时再接入 ACP。产品仓库维护一套构建和 CI。v1 继续服务已有任务，本仓库独立发布；每个任务只有一个控制写入的工作流。

每次合并均以仓库、PR 和候选对应的人工决定为准。运行 `npm test` 会重放脱敏的 78 事件历史，验证既有工作流的兼容性。[回归测试](../test/replay-history.test.mjs) · [首轮验收记录](history/single-pr-pilot.md)

## 三层怎样协作

| 接缝 | 单 PR 路径上的约定 |
|---|---|
| 任务上下文进入会话 | 简报提供任务 ID 和候选回报格式。控制端从项目清单和 Orca 回执固定仓库、工作树与会话；适配器回读原生身份、分支和 HEAD。 |
| 执行者回报候选 | 原会话的最终回报带任务 ID 与完整 SHA。适配器与 Git 交叉核对后，领域规则据当前候选和检查作判断。Workflow 保存阶段并决定何时再读。 |
| 失败反馈进入下一轮 | 把失败候选和检查证据定向送回原会话。写入结果不明时保留操作键和回执以便核对。新候选进入下一轮后，检查和批准重新按该 SHA 匹配。 |

这三处接缝可沿单 PR 工作流逐步核对。切片派发代际、lead 交接及通用信箱契约的目标设计保存在原提案中。[会话适配器](../src/agents/orca.mjs) · [单 PR 工作流](../src/engine/auto-workflow.ts) · [重设计原提案](history/redesign-proposal.md)

## DSH 插件装配

DSH 负责装配宿主能力。Orca 提供执行会话，领域模块判断业务动作，Temporal 持有任务的等待与恢复状态。交付 CLI 和试验 CLI 均可独立运行。插件怎样选择落点、注入服务、释放资源和验证配置，见 [DSH 开发架构](dsh-plugins.md)。

## 旧仓仍可复用的业务规则

V1 保存了已经在交付中使用的规则和对应测试。表中旧仓链接固定到单 PR 试点提交 `31836ad6`，便于从 V2 独立回查。新增能力时先核对原规则的输入、拒绝条件和证据，再决定直接迁入纯函数、沿用适配器，或只复用验收用例。

| 业务问题 | V1 可以复用什么 | V2 已覆盖什么，哪里还需要它 |
|---|---|---|
| 计划改版后，原批准还适用吗？ | 方案与任务卡用 tracker 提交和内容摘要固定。办理动作前核对决定的阶段、范围及候选。[方案规范](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/plan-spec.md) · [决定测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-decision.test.mjs) | V2 已固定项目清单摘要，影子回放可判定计划拒绝后等待新决定。完整的计划修订、逐卡授权和工单回链仍可沿用 V1 规则。[项目清单](../src/domain/project.mjs) · [影子规则](../src/domain/shadow.mjs) |
| 交班后谁有权继续？ | 协调者派发、lead 接管。应用动作前由当前身份回读，核对动作与授权范围。[编排规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/orchestration.mjs) · [编排回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-orchestration.test.mjs) | [V1 影子规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/shadow.mjs)及其[拒绝用例](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-v2-policy.test.mjs)已迁入 V2，在影子模式检查旧摘要、角色和派发代际。现行产品交付使用一个绑定的执行会话。扩展到 lead 更换和多切片时，可从 V1 的拒绝路径提取验收例。[策略回归](../test/policy.test.mjs) |
| 两个任务能否写同一棵工作树？ | 准备阶段核对原生身份、父树与目标提交；执行侧保留工作区写入归属信息。[工作区准备](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-workspaces/src/prepare.mjs) · [写入占用测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/writer-claims.test.mjs) | V2 在单 PR 路径上回读仓库、分支、HEAD、工作区和会话绑定。跨主题资源端的原子排他与接管仍是多切片阶段的验收项。[候选适配器](../src/agents/orca.mjs) |
| 新提交能否沿用旧 CI 或合并许可？ | PR 门禁将检查、人工决定与候选对应；处理前回读目标。[旧 PR 门禁](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/scripts/delivery-pr-gate.mjs) · [门禁回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/pr-gate.test.mjs) | V2 已实现仓库、PR、精确 SHA、检查和批准一致才准入，合并时传期望 SHA。扩展 review 或其他托管端时可继续复用旧门禁用例。[候选规则](../src/domain/shadow.mjs) · [GitHub 活动](../src/github/activities.mjs) |
| 哪份“通过”可以作为证据？ | 验证器绑定 PR、head/base 和受信配置，验收用例覆盖来源漂移与伪造通过回执。[固定验证器](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/twin-quality/src/native-gate.mjs) · [验证器回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/native-gate.test.mjs) | V2 已核对 GitHub workflow、候选 SHA、PR、分支和指定 job。需要本地可信检查时，复用旧仓的验证器版本和回执来源校验。[现行 CI 核对](../src/github/activities.mjs) |
| 外部写入丢了响应，是否可以重发？ | 保存原操作与待办，按原身份核对结果。重启恢复和并发认领都有现成用例。[旧续办实现](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/continuations/src/runtime.mjs) · [续办回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-continuation.test.mjs) | V2 反馈发送已使用稳定操作键，结果不明时转待核对。在反馈回执丢失的固定场景中，夹具运行此适配器，记录模拟传输次数，重启 Worker 后查询状态并沿原操作键回读原会话。[Orca 发送](../src/agents/orca.mjs) · [工作流处置](../src/engine/auto-workflow.ts) |
| PR 合并后，什么能证明验收完成？ | 按任务卡逐项核对 AC 与证据；分别记录 PR 合入、目标环境生效和用户收口。[旧交付约定](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/delivery-flow.md) · [验收保存测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/task-acceptance-save.test.mjs) · [外部观察测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-observations.test.mjs) | 当前 V2 单 PR 工作流可确认 `merged`。产品需要宣称部署、生效或跨切片验收时，应接入相应环境及 AC 的证据来源。[工作流](../src/engine/auto-workflow.ts) |

迁移一条规则时，将对应的 V1 实例和反例带入 V2 试验，给出预期处置、实际返回及证据位置。工作流状态和等待交给 Temporal；Orca、Git 和 GitHub 继续持有各自的外部事实。这样可以复用旧仓积累的业务判断，同时让 V2 保持一个推进同一任务的写入者。
