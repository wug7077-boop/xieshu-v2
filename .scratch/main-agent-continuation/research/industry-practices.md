# 主 Agent 提前结束后，外部流程怎样接续

2026-11-28。本文回答 [工单主 Agent 自动续办](../spec.md) 的设计问题。依据上游规范、官方操作文档和本仓现有代码。上游机制未在本机安装或试跑。

## 上游做法与适用范围

| 实践 | 怎样继续 | 协枢可借鉴的部分 |
| --- | --- | --- |
| OpenAI Symphony | 一轮正常结束后，重读工单状态和派工条件。仍可办时在同一工作区、同一存活线程继续，并限制连续轮数。进程正常退出后也会安排一次短延时复查。服务重启后重新轮询工单并复用工作区，存活线程和内存里的重试计时器不保证恢复。 | **把结束回合当成复查时点。** #105 的下一步可能在会话结束前就已可做。协枢还需用已登记的下一步和原授权判断可办性，仅凭总单开放不足以决定动作。 [状态机与退出处理](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#7-orchestration-state-machine) · [重启边界](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#143-partial-state-recovery-restart) |
| Paperclip | 成功回合应留下完成、取消、有明确承接方的评审或阻塞、已委派后续或显式续办记录。若任务仍在进行、缺少处置记录且无人已接手，调度器额外叫醒同一 Agent 一次，仍无结果则交给恢复负责人。另有指定条件触发的唤醒，例如所有直接子单进入终态时通知父单负责人。 | **退出时核对谁接下一步。** 已有合法等待就保留等待。缺项可做一次有上限的补核对，无法确认授权时交给维护者。上游父单触发看直接子单整体状态，协枢草稿以登记的指定子单和约定终点为准。 [成功回合的续办规则](https://github.com/paperclipai/paperclip-docs/blob/17e4d6b1e60047671cdf6496b5a989b288a95845/docs/how-to/debug-stuck-heartbeat.md#7-run-succeeds-task-stays-in-progress-then-the-agent-wakes-itself-again) · [父单唤醒源码](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/server/src/routes/issues.ts#L17172-L17202) |
| Orchestrator.inc | 按已认领的 GitHub PR 定位负责会话。发现新的失败检查后，把名称、链接和 PR 身份送回该会话。周期检查发现失败列表未变时去重。自动投递不可用时，文档给出手动发送途径。 | **把业务事件投给原负责人。** 可借鉴绑定和去重。该文档验证的是 CI 失败返修的投递路径，候选 CI 通过后的独立验收以及后续授权仍需协枢定义。 [官方 CI 恢复指南](https://docs.orchestrator.inc/guides/ci-recovery/) |
| Claude Code | 同步 Stop Hook 在主 Agent 回答完成时触发，可要求当场继续。后台 `asyncRewake` Hook 在会话仍运行时，能在特定退出码出现后唤醒空闲的 Claude。官方文档把异步结果交付限定在会话生命周期内。 | **Hook 可以补末尾检查，某些运行时也支持空闲唤醒。** 跨会话退出和服务重启的待办仍需独立保存。首版可直接复用 Orca 的目标会话能力，实际能恢复到哪种状态需要探测。 [Stop](https://code.claude.com/docs/en/hooks#stop) · [异步 Hook](https://code.claude.com/docs/en/hooks#run-hooks-in-the-background) |
| Temporal | Workflow 历史记录收到的消息、计时器和 Activity 结果，Worker 重启后可重放。Signal 可异步写入；业务层需给重复 Signal 带稳定键并去重。Update 的服务端去重有单 Run 边界。 | **用原流程持有可恢复的等待和接续进度。** 外部投递、原会话接手与实际业务结果各自留证。Workflow 能重放自己的历史；Orca 会话能否恢复取决于 Orca 的原生回执。 [持久执行](https://docs.temporal.io/durable-execution) · [消息处理和去重](https://docs.temporal.io/encyclopedia/workflow-message-passing/handling-messages) |

## 唤醒能否集中到一个模块

- **Paperclip 的实际代码有统一入口。** 工单路由从指派、评论和子单完成等业务变化构造带事项 ID 的请求，再调用 Heartbeat；Heartbeat 将入队交给 `heartbeat/queue.ts`。队列处理接纳、已在运行时延后或合并，并回写请求记录。运行时执行另外交给适配层。它的队列管理范围覆盖整个产品，协枢可以只把已登记工单的续办纳入此类接口。 [事件来源](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/server/src/routes/issues.ts#L17172-L17218) · [Heartbeat 委托队列](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/server/src/services/heartbeat.ts#L1345-L1418) · [队列接纳与合并](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/server/src/services/heartbeat/queue.ts#L4936-L4955)
- **Symphony 按执行阶段分责。** 进程退出后的对账和重试集中在 `Orchestrator`，需要用户输入时保留阻塞。进程仍存活时，`AgentRunner` 通过 `AppServer` 继续同一会话里的下一轮。源码支持统一持有调度决策的思路，也展示了现存回合继续和退出后接续可以有不同实现。 [退出处理](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L207-L224) · [同会话续轮](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/agent_runner.ex#L101-L125)

对协枢而言，一个模块统一接纳、查重和投递回读有公开实现可参照。原 Workflow 持有工单待办、授权与终点，续办模块办理接手与回执，Orca 适配器负责实际会话操作。把模块放在现有 Worker 内是结合协枢已有 Temporal 持久状态的设计判断。上游实现没有验证本机 Orca 的原会话恢复能力。 [Temporal 历史重放](https://docs.temporal.io/durable-execution#how-durable-execution-preserves-progress) · [协枢反馈回执](../../../src/agents/orca.mjs#L289-L335)

## 对本次方案的建议

1. **在两个时点核对同一条待办。** 业务回执到达时读工作流、当前候选与主会话状态。主会话由运行转为空闲时也做一次核对。启动后对尚未结清的待办做补查。这样覆盖 #81 的「先结束，后出结果」与 #105 的「事项已可办，随后结束」。轻量补查只读既有证据，避免漏掉回执或依赖某一次 Hook。GitHub 官方也明确失败的 webhook 投递不会自动重送。 [Symphony 调度与对账](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#8-polling-scheduling-and-reconciliation) · [GitHub 失败投递](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries)
2. **按待办版本定向唤醒。** 先核对已登记的下一步、原会话、匹配的业务回执和授权。运行中保留待办；空闲可达时，把待办标识、原 Run、触发证据和下一步送回原会话；状态不明时保留原因并沿同一请求核对。业务范围变化时按现行版本重核。待人工决定一直由当前授权入口处理。 [本仓交付约束](../../../docs/reference/architecture.md) · [本仓任务对话](../../../docs/how-to/operator-communication.md)
3. **以业务进展验收。** 区分保存请求、Orca 投递、原会话接手、下一步办理结果。#81 的通过证据是出现绑定原候选的验收回执或具体验收阻塞。#105 的通过证据是指定后续事项留下实际办理回执。已有反馈发送在回执不明时按稳定操作键查原会话，可作为续办适配的起点。 [本仓 Orca 反馈适配](../../../src/agents/orca.mjs) · [原 Workflow 的反馈接续](../../../src/engine/auto-workflow.ts)

另一个可借鉴的设计是 Paperclip 把普通事件唤醒与可选 Watchdog 分开。Watchdog 对整个工单子树停下来且没有有效接续路径的状态另做审查。协枢已有 #109 观察者方案，本次首版可以直接通过已知条件推进，无须为每次唤醒增加一轮观察者判断。 [Paperclip Watchdog 的触发规则](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/doc/TASK-WATCHDOG.md#how-a-scan-works) · [协枢 #109 的核对时点](https://github.com/wug7077-boop/xieshu-v2/issues/109)

## 落地前先验证的接口

- 用选定的 Orca 真实试点验证四种会话状态。空闲但仍可接收、忙、休眠或不可达、宿主重启后原会话恢复。分别记下识别证据、发送结果与实际原会话是否开新轮。不同会话形态的能力以实测为准。
- 同时核对原会话身份是否保持。Paperclip 按任务复用会话，恢复失败时允许适配器尝试新会话。协枢草稿要求沿原主会话接续，因此试点需要用会话身份和本轮办理回执共同取证。 [Paperclip 会话恢复约定](https://github.com/paperclipai/paperclip/blob/9c1fd24642b7a3315070a123dd5f5a2696995d24/doc/spec/agents-runtime.md#4-session-resume-behavior)
- 同一待办分别让业务回执和空闲通知先到，并插入投递应答丢失、重复事件和人工先接手。核对稳定请求键、同一原会话及唯一有效业务操作。
- 澄清业务 Workflow 已终结、协调义务仍在途时的归属。#105 的父单待办应随父单保存；已经终结的交付子 Run 可作证据。Temporal 同一个 Run 的恢复要求该 Run 保持开放。 [Temporal Workflow 已终结的恢复边界](https://docs.temporal.io/durable-execution#permanent-failures)
