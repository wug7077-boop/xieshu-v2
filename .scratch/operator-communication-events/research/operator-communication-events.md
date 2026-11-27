# 操作员与主 Agent 的通信事件

本页保留调研时对五套公开规范的比较，以及对沟通、人工决定与续办的初步建议。本轮纳入哪些业务结果，以整体评审后的范围为准。[本轮交付边界](../options.md#本轮交付边界)

## 规范对照

| 来源 | 已定义的类型和语义 | 对协枢的启示 |
| --- | --- | --- |
| Microsoft Activity Protocol（前身为 Bot Framework Activity） | `message` 传递可展示内容，`replyToId` 指向同一会话中的原活动。`command` 请求执行操作，`commandResult` 回传处理结果，并沿用请求携带的 `commandId`。 | 会话回复和操作回执各有指向对象。[回复关联](https://github.com/microsoft/Agents/blob/main/specs/activity/protocol-activity.md#reply-to-id) · [消息](https://github.com/microsoft/Agents/blob/main/specs/activity/protocol-activity.md#message-activity) · [命令与结果关联](https://github.com/microsoft/Agents/blob/main/specs/activity/protocol-activity.md#command-result-value) |
| AG-UI | `TextMessageStart/Content/End` 共用 `messageId`。`RunStarted` 与 `RunFinished` 或 `RunError` 界定 Agent 运行。暂停用 `RunFinished` 的 `interrupt` 结果。客户端在同一 `threadId` 下开启新运行，以 `resume[].interruptId` 回答待处理项。明确拒绝属于已作答，放在 `resolved` 的载荷中。放弃用 `cancelled`。 | 会话、Agent 运行和待答请求分别关联。一次 Agent 运行结束可以意味着正在等人。[事件](https://docs.ag-ui.com/concepts/events) · [中断与恢复](https://docs.ag-ui.com/concepts/interrupts) |
| Temporal | Signal 是异步写入，历史记为 `WorkflowExecutionSignaled`。Query 只读且无历史记录。Update 通过验证后写入 `WorkflowExecutionUpdateAccepted`，处理结束后写入 `WorkflowExecutionUpdateCompleted`。历史重放用已记录的 Activity 结果恢复状态。 | 收到命令、通过入口验证、处理完成各有证据。操作员回答后由原交付 Workflow 续办。[消息传递](https://docs.temporal.io/develop/typescript/workflows/message-passing) · [事件枚举](https://github.com/temporalio/api/blob/master/temporal/api/enums/v1/event_type.proto) · [重放](https://docs.temporal.io/tasks) |
| CloudEvents 1.0.2 | `source` 与 `id` 共同标识单次事件，重复投递可复用该组合。`type` 由生产者定义，多条事件之间的关联需额外数据。 | 事件去重、会话聚合和请求追踪各用明确的键。[规范](https://github.com/cloudevents/spec/blob/ce%40v1.0.2/cloudevents/spec.md#required-attributes) · [事件关联说明](https://github.com/cloudevents/spec/blob/ce%40v1.0.2/cloudevents/primer.md#id) |
| GitHub PR Review | 评审提交可带 `commit_id`，操作包括 `APPROVE`、`REQUEST_CHANGES`、`COMMENT`。分支保护可在被审 diff 变化时撤销批准。 | 审批应绑定当时审阅的对象。协枢已有更明确的仓库、PR、完整候选 SHA 约束。[评审接口](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request) · [分支保护](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches#require-pull-request-reviews-before-merging) · [协枢架构](../../../docs/reference/architecture.md#技术栈与架构约束) |

## 仓库边界核对

- **远端基线 `ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9`。** 澄清 Hook 读取会话尾部标记和登记状态来生成提示。A→B 的工作台批准入口另收 `decisionId` 与 `revision`，在事务中复核当时绑定并写入 `operator-workbench` 决定。派发读取已登记的决定来源。聊天内容可以触发澄清提示，调查派发依赖结构化决定。[Hook](https://github.com/wug7077-boop/xieshu-v2/blob/ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9/src/control/clarification-hook.mjs#L198-L232) · [批准](https://github.com/wug7077-boop/xieshu-v2/blob/ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9/src/control/investigation-release.mjs#L129-L142) · [派发](https://github.com/wug7077-boop/xieshu-v2/blob/ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9/src/control/investigation-dispatch.mjs#L53-L64)
- **总开关候选 `754275d`，现已在主线。** 增加默认开启的全局 `workbench-control`。关闭后允许主 Agent 在用户明确确认整版调查后提交同样带 `decisionId` 与 `revision` 的结构化决定。控制端在读前和写入事务中都核对渠道，登记决定来源为 `operator-main-agent` 或 `operator-workbench`。[渠道设置](https://github.com/wug7077-boop/xieshu-v2/blob/754275d0b37d679850631f2262b3d3b1dce25e30/src/control/flow-plugins.mjs#L215-L217) · [批准事务](https://github.com/wug7077-boop/xieshu-v2/blob/754275d0b37d679850631f2262b3d3b1dce25e30/src/control/investigation-release.mjs#L137-L153) · [主 Agent 操作指南](https://github.com/wug7077-boop/xieshu-v2/blob/754275d0b37d679850631f2262b3d3b1dce25e30/docs/how-to/requirement-clarification.md#L117-L126)
- **回读位置。** 建议用会话事件重建消息与待答状态。A→B 决定和派发从现有控制端登记回读。交付 Workflow 的恢复使用 Temporal 历史，工作台按事件号投影历史并关联 Update 的接受与完成。现有离线重放测试覆盖交付 Workflow。[事件投影](https://github.com/wug7077-boop/xieshu-v2/blob/ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9/packages/experiment-records/src/delivery-event.mjs#L254-L262) · [重放测试](https://github.com/wug7077-boop/xieshu-v2/blob/ced0f2f20b2dc8a91c4c48d7bcb3c580a90885d9/test/replay-history.test.mjs#L14-L20)

## 协枢首轮建议

先用四种事件验证一个会话中的消息往返和一次人工等待。交付运行阶段及最终结果沿用现有 Temporal 历史、Activity 回执和 GitHub 证据。交付流程的阻塞请求答复后，原 Workflow 根据领域规则续办。[协枢架构](../../../docs/reference/architecture.md#三层怎样协作)

| 事件 | 成立条件和最少业务字段 |
| --- | --- |
| `message.recorded` | 用户或主 Agent 的完整消息已在来源处记录。带参与者身份、内容或来源引用，回复时携带同会话的 `replyToMessageId`。 |
| `input.requested` | 主 Agent 发出可追踪的澄清或批准请求。带 `requestId`、请求种类、提示、期待的结构化回答以及固定的操作对象。合并批准引用仓库、PR 和完整候选 SHA。 |
| `input.resolved` | 可信入口已核对答复人、待处理请求和答复内容。带 `requestId`、回答者和结构化答案。批准和明确拒绝都是有效答案。A→B 的批准引用原 `decisionId` 与 `revision`，合并批准保留原 `decisionId`。两类批准各用已有入口。 |
| `input.closed` | 待答请求因取消或候选更新而结束。带 `requestId` 和原因。新候选如需审批，发出新的请求并固定新的完整 SHA。 |

建议每条记录携带 `schemaVersion`、`source`、`eventId`、`type`、`threadId`，并保留可回读的 `sourceRef`。绑定交付后附 `taskId`，Temporal 来源定位到对应 Workflow、Run 和事件号。用 `source + eventId` 识别重复事件，用 `threadId` 聚合会话，用消息 ID 或 `requestId` 找到具体原件。回读采用来源提供的顺序，断点续读使用稳定游标。已提交的决定按原决定 ID 核对登记，外部操作按原操作键核对回执。合并状态以原 PR 的托管端回读为准。[CloudEvents 事件标识](https://github.com/cloudevents/spec/blob/ce%40v1.0.2/cloudevents/spec.md#id) · [协枢交付入口](../../../README.md#单-pr-自动交付)

## 首轮验证

1. **往返与回读。** 用户发消息，主 Agent 回复。断开后从游标回读，回复仍指向原消息。重复投递同一事件只显示一次。
2. **人工等待。** 挂起请求后重启进程，从同一个 `requestId` 恢复。普通文字「同意」保留为消息，结构化拒绝结束等待并保留原请求。重复提交同一决定仅产生一次状态变化。
3. **候选变化与回执丢失。** 候选变化后旧请求结束，旧批准无法用于新 SHA。新请求获批后，模拟合并响应丢失，沿原操作键回读，直到原 PR 提供可核对的合并回执。重放保留原决定和结果，模拟写入计数维持一次。[协枢架构](../../../docs/reference/architecture.md#三层怎样协作)

本次核对以公开规范和仓内现行文档为依据。事件命名、视图游标和上述三条验证仍需在实施中确认。
