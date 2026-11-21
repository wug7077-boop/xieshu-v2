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

## DSH 插件装配

V2 以 DSH profile 作为产品插件的装配入口。首个 profile 位于 `profiles/dsh/experiment.json`。每个可装配包在自己的 `package.json` 声明 `dsh.bundle.patch`、宿主版本和依赖；开发仓用 npm workspaces 连接这些包。宿主通过 Cordis 注入服务并管理路由的生命周期。

| 归属 | 试验工作台中的实际职责 |
| --- | --- |
| `@xieshu-v2/experiment-records` | 提供 `ctx.experimentRecords`。读取试验 manifest、已有 Git 归档和本地捕获，按轮次和历史事件编号提供证据。复用本地试验 CLI 启动当前版本的对照，向页面提供运行状态。 |
| `@xieshu-v2/experiment-workbench` | 注入记录服务和 DSH 的 `webServer`，装配中文试验页面、轨迹查询和同源的本地试验启动入口。停用页面后，其他插件仍可调用记录服务。 |
| `@xieshu-v2/experiment-trace` | 普通 JS 库。CLI 和记录服务复用同一份轨迹投影、跨版本比较及首处分叉判定。 |

三层职责沿用现有边界。Orca 持有模式层会话；领域层核对候选、证据和批准；Temporal 持有可重放的工作流历史。需要在宿主中发现、独立启停或替换的能力通过 DSH 服务公开。纯规则通过普通库共享。Temporal Workflow 只依赖可重放逻辑，外部交互通过 Activity。现有单 PR 交付和试验 CLI 都可独立运行。

新增插件时先确定事实所有者，再决定复用已有服务、共享库或增加 bundle。插件声明必需服务，profile 负责组合与配置。用真实 Cordis 宿主验证挂载、卸载、重新装配及对使用方的影响。[DSH 服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service) · [DSH 组合包与 profile](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)

试验工作台面向三层交付流程。模式层定位候选回报与返修反馈，领域层定位发布、验收与合并，引擎层定位调度、计时、批准 Update 和终态。每个可回读的步骤关联同次运行的事件号。新试验额外把候选适配器和合并门禁的受测结果绑定到 Temporal Activity；历史缺证据的位置保留其可见粒度。

## 旧仓仍可复用的业务规则

V1 保存了已经在交付中使用的规则和对应测试。表中旧仓链接固定到单 PR 试点提交 `31836ad6`，便于从 V2 独立回查。新增能力时先核对原规则的输入、拒绝条件和证据，再决定直接迁入纯函数、沿用适配器，或只复用验收用例。

| 业务问题 | V1 可以复用什么 | V2 已覆盖什么，哪里还需要它 |
|---|---|---|
| 计划改版后，原批准还适用吗？ | 方案与任务卡用 tracker 提交和内容摘要固定。办理动作前核对决定的阶段、范围及候选。[方案规范](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/plan-spec.md) · [决定测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-decision.test.mjs) | V2 已固定项目清单摘要，影子回放可判定计划拒绝后等待新决定。完整的计划修订、逐卡授权和工单回链仍可沿用 V1 规则。[项目清单](../src/domain/project.mjs) · [影子规则](../src/domain/shadow.mjs) |
| 交班后谁有权继续？ | 协调者派发、lead 接管。应用动作前由当前身份回读，核对动作与授权范围。[编排规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/orchestration.mjs) · [编排回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-orchestration.test.mjs) | [V1 影子规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/shadow.mjs)及其[拒绝用例](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-v2-policy.test.mjs)已迁入 V2，在影子模式检查旧摘要、角色和派发代际。现行产品交付使用一个绑定的执行会话。扩展到 lead 更换和多切片时，可从 V1 的拒绝路径提取验收例。[策略回归](../test/policy.test.mjs) |
| 两个任务能否写同一棵工作树？ | 准备阶段核对原生身份、父树与目标提交；执行侧保留工作区写入归属信息。[工作区准备](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-workspaces/src/prepare.mjs) · [写入占用测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/writer-claims.test.mjs) | V2 在单 PR 路径上回读仓库、分支、HEAD、工作区和会话绑定。跨主题资源端的原子排他与接管仍是多切片阶段的验收项。[候选适配器](../src/agents/orca.mjs) |
| 新提交能否沿用旧 CI 或合并许可？ | PR 门禁将检查、人工决定与候选对应；处理前回读目标。[旧 PR 门禁](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/scripts/delivery-pr-gate.mjs) · [门禁回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/pr-gate.test.mjs) | V2 已实现仓库、PR、精确 SHA、检查和批准一致才准入，合并时传期望 SHA。扩展 review 或其他托管端时可继续复用旧门禁用例。[候选规则](../src/domain/shadow.mjs) · [GitHub 活动](../src/github/activities.mjs) |
| 哪份“通过”可以作为证据？ | 验证器绑定 PR、head/base 和受信配置，验收用例覆盖来源漂移与伪造通过回执。[固定验证器](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/twin-quality/src/native-gate.mjs) · [验证器回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/native-gate.test.mjs) | V2 已核对 GitHub workflow、候选 SHA、PR、分支和指定 job。需要本地可信检查时，复用旧仓的验证器版本和回执来源校验。[现行 CI 核对](../src/github/activities.mjs) |
| 外部写入丢了响应，是否可以重发？ | 保存原操作与待办，按原身份核对结果。重启恢复和并发认领都有现成用例。[旧续办实现](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/continuations/src/runtime.mjs) · [续办回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-continuation.test.mjs) | V2 反馈发送已使用稳定操作键，结果不明时转待核对。固定四场景目前仍模拟发送；接入真实适配器时，优先复用重复投递、错身份和重启用例。[Orca 发送](../src/agents/orca.mjs) · [工作流处置](../src/engine/auto-workflow.ts) |
| PR 合并后，什么能证明验收完成？ | 按任务卡逐项核对 AC 与证据；分别记录 PR 合入、目标环境生效和用户收口。[旧交付约定](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/delivery-flow.md) · [验收保存测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/task-acceptance-save.test.mjs) · [外部观察测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-observations.test.mjs) | 当前 V2 单 PR 工作流可确认 `merged`。产品需要宣称部署、生效或跨切片验收时，应接入相应环境及 AC 的证据来源。[工作流](../src/engine/auto-workflow.ts) |

迁移一条规则时，将对应的 V1 实例和反例带入 V2 试验，给出预期处置、实际返回及证据位置。工作流状态和等待交给 Temporal；Orca、Git 和 GitHub 继续持有各自的外部事实。这样可以复用旧仓积累的业务判断，同时让 V2 保持一个推进同一任务的写入者。
