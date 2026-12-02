# 统一唤醒网关只读调查发现（investigation-66de7bab-7d4f-4b6f-95a2-febe334c505c）

## 调查身份与边界

- 草稿：`92cd400bff5d1f4a9caf162af0e1c84bc2056970:.scratch/unified-wake-gateway/spec.md`，blob `09c80efe11da3cc950d86427db775e20b612c764`（两次 `git rev-parse` 核对一致，62 行，整版已读）。
- 适用代码基准：`origin/main` = 工作树 HEAD = `9b172523fb521758ce28339a274b1b55a9613fc5`；工作树只读，未修改仓库文件，未运行构建/测试/写操作，未访问网络。
- 已答问题编号：I1、I2、I3、I4（含草稿中的反例、排除项与结果分叉）。
- 方法：全仓 `git grep` + `Read` 静态取证；证据目录 `/tmp/uwg-66de7bab/`（`ls-files.txt`、本文件）。本机无 `node_modules`（`ls node_modules/@temporalio` 退出码 1），Temporal SDK 源码细节未作臆断。

## I1 —— 重放边界（issue-continuation.ts / issue-intake.ts / replay-history.test.mjs）

### 现状
- `src/engine/issue-continuation.ts:1` 未导入 `patched`；全文件没有补丁标记。唯一相关补丁在 `src/engine/issue-intake.ts:144`：`patched('settle-terminal-candidate-continuation-v1')` 保护 `settleTerminalCandidate`。
- `test/replay-history.test.mjs:10-58` 共 5 个历史夹具：`single-pr-78-events.json`、`idle-poll-before-watch.json`、`awaiting-repair-poll-before-watch.json`、`feedback-closed-before-reconciliation.json`、`pre-publish-review-before-candidate-rediscovery.json`；全部是 `workflow.ts` / `auto-workflow.ts`，**零个**覆盖 `issueTaskIntake` / `issueContinuation`。草稿反例（“补录旧版 intake/continuation 历史 100% 通过”）目前无夹具可复现，正式 Issue 需新增夹具与通过证据。
- 活动代理：`issue-continuation.ts:41-45`（read 15s/30s/1 次、write 2min/1 次、watch 4min/25s 心跳/`WAIT_CANCELLATION_COMPLETED`/1 次）；`issue-intake.ts:29-38`（reads 3 次、writes 3min、acceptanceWatch 12min/25s）。

### 重放风险点
1. **settle 规则改动必须 patched 包裹**：`issue-continuation.ts:121-130` 的强门禁 `delivered && observedAt && idle && taken` 是纯状态判断，但 `wake` 置为 `settled/undefined` 会改变后续 `dispatch()`（:134-136）是否再次调度 `sendIssueContinuation`（命令序列变化→重放分歧）。新 cleanup/re-nudge 若改这个判断或 `wake` 生命周期，必须以新 `patched(...)` ID 分支，沿用现有引擎补丁全都带 `-v1` 后缀的命名先例（`git grep -h 'patched(' -- src/engine` 去重得到 26 个 ID，如 `settle-terminal-candidate-continuation-v1`、`initial-base-drift-recovery-v1`）。
2. **claimTimeoutMs 两种实现取舍**：
   - 工作流内 `sleep(timer)`：命令级精确、过期唤醒检测即时，但每个 wake 新增 2~3 个 Timer 历史事件；存量在途 Run 没有对应 Timer 历史，重放必炸，必须 patched 后用新代码路径。
   - `refresh()` 内比较 `wake.at`/`deliveredAt` 与 `timestamp()`（:51 的 `new Date()`，Temporal 沙箱下确定性）：零新增历史命令、天然可重放；检测延迟受既有 `watchIssueContinuation` 120s 上限 + 3.5s 轮询约束（`issue-continuation-activities.mjs:241-252`）。草稿若要求“精确计时”，应选择前者并接受事件膨胀+补丁；若要求“存量安全”，选择后者并明确延迟上界。本机未安装依赖，未验证 SDK 对 Date 的改写与 `nondeterminismAsWorkflowFailure` 默认值；建议用新增夹具实测。
3. **解除 wake.observedAt 唯一强门禁**：`issue-continuation.ts:119` 的 `observedAt` 只由 `current.mail.observed` 赋值（:117-120），而 `observed` 来自 `orca-mail.mjs` 的信封匹配（`test/issue-continuation.test.mjs` 断言 `{messageId:'msg_original', observed:true}`）。放宽此门禁可解决“回执丢失永久锁死”，但同时会让 `uncertain`/`deferred` 的 `wake` 提前 settle、不再 re-nudge；必须以 `patched` 或新状态字段（重放时缺失需有默认值）保证旧历史可重放。
4. **uncertain 是锁死根源**：`dispatch()` 在 `wake.status !== 'deferred'` 时直接返回（:135-136）；`sendIssueContinuation` 抛错即置 `uncertain`（:147-150），从此不再发。现有集成回归 `test/integration/issue-continuation.mjs:278-325` 明确断言 uncertain→回执到达→settled 且**只发一次**（`sends.length===1`）；`draining.wakes` deepEqual `[]`（:409）、`final.wakes.length===1`（:429）。新 re-nudge 必须同步修改这些断言，并明确“原唤醒请求核对”与“新 nudge”的幂等边界（原 `operationKey` 保留还是新键）。
5. **全新 Signal/Update 名的重放安全性**：`setHandler` 新增全新名称（如 `renudgeIssueContinuation`）在旧历史中不存在，重放安全；但在途 Run 绑定的 Worker 仍是发布时的旧代码（systemd unit `ExecStart` 指向安装目录，`issue-controller.mjs:49`），无法受理新 Update。必须把“控制服务切版/Worker 重启”列为 rollout 前置，且新 handler 缺位时前端要降级为只读提示。
6. **planDigest 与冻结的 plan**：`issue-continuation-activities.mjs:116-118` 的 `attachIssueConversation` 与 :79-81 的 `registerIssueContinuation` 都校验 `sha256(JSON.stringify(plan))`；`issue-continuation.ts:55-56` 的 `scope.plan` 来自 Activity 结果 payload，冻结在历史里。若“统一网关”改变 `STARTUP_CONTINUATION_PLAN`（`src/domain/issue-continuation-plan.mjs`，单步 `verify-candidate`）形状，在途 Run 的 attach 重执行与再登记都会被 planDigest 拒绝；新 Run 才生效，除非 patched 重新解释历史 plan。
7. **wakes 数组膨胀**：`issue-continuation.ts:65` 的 `wakes` 永不裁剪，整体进入 `status()`（:73-74），被 query、`register`/`setMode` update 结果与最终 result（`issue-intake.ts:54,153`）携带；re-nudge 会增加该数组与历史体积，建议设上限或只暴露摘要（改变 status 形状要有重放兼容默认值）。
8. **现有重放先例可借鉴**：`test/replay-history.test.mjs:23-35` 注释明确“改动前录制的旧历史…新代码必须按原路径重放，不能因为换成了观察 Activity 而重放失败”；仓库 Worker 创建处未设置 `nondeterminism`/`buildId` 选项，分歧的后果是 workflow task 失败或 Run 卡死。

## I2 —— SQLite wake_outbox 与休眠态收件（4330 控制端）

### 精确挂载点
- 表定义：`src/control/project-store.mjs:44` `investigation_decisions(decision_id TEXT PRIMARY KEY, data TEXT)`；:49-51 `communication_events(..., UNIQUE(thread_id, operation_key))`；:52 `communication_message_wakes(event_id TEXT PRIMARY KEY, done INTEGER, data TEXT)`；:54 `issue_continuation_attempts(operation_id TEXT PRIMARY KEY, data TEXT)`。`wake_outbox` 应新增于此 DDL 块，读路径必须沿用现有只读仓库的 `hasTable` 守卫（旧库升级场景）。
- 轮询槽：`src/control/communication-cli.mjs:18-19` 导入两个轮询器；:125 `communicationMessageWakes(store, storePath, {api, refreshMergedDelivery})`；`investigationWakes` 也在同一 `serve()` 内以 3500ms 双轮询驱动。EADDRINUSE 时 operator 凭据 1000ms 探测 `/service` 复用。统一网关只能占用这一个进程槽；`/v1/service` 新健康字段必须来自缓存快照，不能每次触发新的 SQLite 读。
- 六类休眠态事件的当前产源逐点：
  1. 用户消息：`src/control/communication.mjs:576-579` `message()` 落 `communication_message_wakes` 行（经 `communication-message-wake.mjs` 发唤醒）。
  2. 调查批准：`investigation-decisions.wake` 是业务状态（`investigation-release.mjs:125-138,205-228`、`investigation-dispatch.mjs:1-125`、`investigation-events.mjs:114`），携带 `operationKey/sessionId/claimedAt/reason`，驱动审批卡 `waitingReason` 与 `awaiting-session` 状态；迁移必须原样保留这些字段。
  3. Worker 报告：`communication.mjs:465-479` `collectWorkerReports` 仅 agent 来源，`communication-hook.mjs:104-107` 在 Hook 内补收。
  4. 审查结论：`recordIssueReview`（`issue-review.mjs:72-92`）只写 `delegation.reviewReceipt`，不写事件；`communication-drive.mjs:37` 过滤 `!reviewReceipt` 的委托。若网关要覆盖此类休眠态收件，必须新增产源或驱动侧改投影（`main-agent-drive.mjs:110-112` 目前靠 delegations 输出 WAITING_EXTERNAL）。
  5. 用户答复：`communication.mjs` 只存 answer 事件，不落 wake；不新增产源则 systemd 裸发续办必失败（`no_active_sender_terminal`，`docs/other/progress.md` #27/#28 实证）。
  6. 续办认领/结果：现有唯一路径是 `issue-continuation-client.mjs` 的 HTTP→Temporal 桥（allowed 角色 operator/agent，四个 `executeUpdate`）。

### 幂等键与崩溃恢复先例
- `communication_events` 的 `UNIQUE(thread_id, operation_key)` 是天然幂等键先例；`communication.mjs` 的 worker-report 使用 `sha256(operationId+identity)`；`issue-continuation-activities.mjs` 的 attempt 先落 `issue_continuation_attempts` 再发信、按原 `requestId` 核对回执（:254-285）。`wake_outbox` 应以 `(operationKey, eventType)` 或等价复合键唯一，复用“原投递记录核对、不重发”的约定（AGENTS.md 关键约定）。
- 崩溃恢复：投回收到不明时沿原操作键核对（`docs/how-to/operator-communication.md:380-415`）；4330 重启保持键可用（progress.md实测）。新网关的 outbox 消费状态（`done`/`claimedAt`）必须是持久行状态而非进程内存，Worker 重启后按未 settled 行重放。
- 迁移边界：`docs/how-to/operator-communication.md:380-415` 的旧机制处置表明确 `native_stop_wakes`/`claimWake(eventId)` “新安装只创建推进阻断表，已删除旧表的创建和写入。旧 SQLite 库原表原样保留，可以直接升级”——`wake_outbox` 应沿用此模式：旧表不删不改写，双读/双写在切换期保留，避免既有 78 事件/593 事件历史（progress.md #123）失效。

## I3 —— role=controller 与前端契约

- 角色签发：`src/control/communication-access.mjs:19` `writeGrant` 白名单 `['operator','workbench','agent','reader','source']`，须加 `controller`；:11 `credentialPath` 用 `XIESHU_COMMUNICATION_HOME` 或 `~/.config/xieshu/communication`，非 agent 角色文件名就是 `controller.json`（每机一份），:45 的 scopes 跨仓累积，故 HTTP 层必须 `permits()` + 登记绑定（reservation/intakeRunId）双重校验，不能只看角色。
- 签发时机：`src/control/issue-controller.mjs` 的 `startIssueController`（:90、:129）是自然挂点，但 `test/issue-controller.test.mjs:42,97,110,113,130` 的 env 没有 `XIESHU_COMMUNICATION_HOME`，且有 unit 文件逐字节不变断言与 `/fixture-token|ORCA_AGENT_SESSION_SPAWN_TOKEN/` 负面断言——签发必须隔离到临时凭据目录且不得把 token 写入 unit 文本。
- 转发：`issue-controller.mjs:10-13` `forwardedSettings` 没有 `XIESHU_COMMUNICATION_HOME`，须补入；但只影响新装 unit，存量 unit 不随之改写（byte-identical 断言维持）。
- `/v1/service`：`src/control/communication-http.mjs:92-98` 剥掉 `repositories/store` 后仅 operator 可见 `store`；新增健康字段不得泄漏 store，且 `test/communication-workbench.test.mjs:58-60` 对 workbench 角色 `/service` 有 exact deepEqual 断言，新增字段必须对该角色保持不可见或同步更新断言；响应必须轻量（不拖慢 `/service`）。
- continuation 路由：`communication-http.mjs:141-147` 现仅允许 operator/agent 且 `entry` 为空；`issue-continuation-client.mjs` allowed 角色表同。工作台 re-nudge 需同时扩：`packages/communication/src/http.mjs:15-24` 代理 routes 白名单、控制端 continuation 角色表、`bin/xieshu.mjs:28` 的 communicationActions 白名单；写操作已有 origin 校验（:63）与凭据目录绑定校验（:68）。
- 告警卡新事件：`src/domain/communication.mjs:8-10` 的 `COMMUNICATION_EVENT_TYPES`（13 种）与 `payloadOf`（`src/control/communication.mjs:50-60`）、`packages/communication/client/communication.js:306-427` 的 `renderEvent` 分支、:428-470 的签名门控与 renderedDrive 缓存均要同步；`buildCommunicationContext` 的 ack 目标取 `pending.at(-1).sequence`（:305-370），新事件若进 pending 会改变 ack 目标，需明确是否排除。`main-agent-drive.mjs:24-38,83` 的 continuationPending 与 pending 投影、`test/main-agent-drive.test.mjs:34-37,53` 的状态断言会受影响。
- xieshu doctor：`src/control/project-health.mjs:160-161` 有 `blocking:false` 先例（项目 CI/项目依赖）；`isReadinessBlocker`（:11）决定 `bin/project.mjs:163-165` 退出码，故新检查项标 `blocking:false` 不影响 admission（`project-admission.mjs:130`）、lifecycle（:358）、injection remoteChecks（:31-36，未知名被忽略）、`packages/project-admin/client/projects.js:209` 通用渲染。
- 测试/依赖约束：`test/architecture.test.mjs:106-115` 钉死 packages/communication 不得引控制端实现；`.dependency-cruiser.cjs` 的 `workflow-activity-boundary`、`project-tools-use-controller-command` 禁止 engine 直接引网关客户端；`test/communication-client.test.mjs` 的 DOM 替身 `classList` 仅 `add`、`matches` 选择器有限、fetch 按固定路由表应答、setInterval 被捕获——新按钮/轮询需扩替身，否则单测假失败。

## I4 —— 五项退役候选的引用图谱与最小替换

1. **`src/control/communication-message-wake.mjs`**（93 行）：`communication-cli.mjs:19,125` 挂载；默认 transport `issueContinuationOrca(undefined,{fromTerminal:true})`（:25）；`test/communication-message-wake.test.mjs:6,7,39,40` 同时验证 fromTerminal 与缺省两种发送。统一网关接管后删除轮询器，但需保留 fromTerminal 发件能力给新网关。
2. **`src/control/investigation-wake.mjs`**（102 行）：`communication-cli.mjs:18` 挂载；:41 默认 `issueContinuationOrca()` **未传** `fromTerminal:true`；`test/investigation-wake.test.mjs:6,18` 独立夹具。2c00d32（2026-11-30）引入 `fromTerminal` 后该处遗漏，静态证实草稿对“调查唤醒失去发件终端”的指控；统一网关必须补上该参数，否则继续复现 `no_active_sender_terminal`。
3. **`src/agents/issue-continuation-orca.mjs`**（74 行）：被 communication-message-wake、investigation-wake、`issue-continuation-activities.mjs:6,32`、`issue-controller.mjs:6,90`、`run-issue-task.mjs:14,212`、多个测试引用；不能直接删除，但可从“五处轮询入口”收缩为“唯一发件实现”。
4. **`src/domain/issue-continuation-plan.mjs`**（53 行）：被 `issue-continuation-activities.mjs:9`、`issue-continuation-client.mjs:3`、`test/integration/idle-watch.mjs:20`、`test/integration/base-drift-recovery.mjs:18` 引用；两处 planDigest 校验（I1.6）决定其形状不可随意改，最小替换是保留 plan 结构、只换执行通道。
5. **`XIESHU_MANUAL_CONTINUATION=1`**：`issue-controller.mjs:12,129`（starter=null）、`run-issue-task.mjs:214`（options 空）、`test/issue-controller.test.mjs:42`、`test/integration/issue-intake.mjs:472`（`XIESHU_MANUAL_CONTINUATION:1` + `XIESHU_COMMUNICATION_API:http://127.0.0.1:1` + 各隔离 `XIESHU_COMMUNICATION_HOME`）。它是 DSH 未启动/离线试验的旁路开关，AGENTS.md 要求 `npm run task`/`experiment` 脱离 DSH 独立运行，不可简单退役；最小方案是保留环境变量语义，仅把默认投递目标从直发换成 outbox，且保证显式注入失效时生产路径绝不静默回退直发（草稿反例）。
   - `src/agents/orca-mail.mjs` 单列：虽在退役讨论中，但 `issue-continuation-orca.mjs:2` 与 `src/agents/orca.mjs:1`（`readFeedbackResult` :266 复用 `findOrcaStatusMessage`）仍依赖，信封格式还被 `clarification-hook.mjs:109` 与测试夹具引用——**不可删**，只能降级为辅助观测。

### 回归映射
- `scripts/delivery-verification.mjs`：`issue-continuation*.mjs` 变更→continuation + idle-watch 集成；其余路径→全量。`bin/experiment.mjs` 16 场景中 S11（issue-worktree-intake）用 `packages/experiment-trace/issue-intake.mjs` 钉死 Activity 名与传输账本，夹具须经 env/`ORCA_CLI_COMMAND` 替身注入（`test/integration/issue-intake.mjs:1-135,440-600`）；改名 Activity 会同时打断 trace 校验与重放。

## 受影响条目（供正式 Issue 逐项覆盖）
`src/engine/issue-continuation.ts`、`src/engine/issue-intake.ts`、`test/replay-history.test.mjs`（新增 intake/continuation 历史夹具）；`src/control/project-store.mjs`、`src/control/communication-cli.mjs`、`src/control/communication.mjs`、`src/control/investigation-wake.mjs`、`src/control/communication-message-wake.mjs`、`src/control/investigation-release.mjs`、`src/control/investigation-dispatch.mjs`、`src/control/issue-review.mjs`、`src/control/communication-drive.mjs`、`src/control/issue-delegation.mjs`（:264,413-435 审查回执）、`src/control/run-bound-task.mjs`（:100 自动审查委托）；`src/control/communication-access.mjs`、`src/control/communication-http.mjs`、`src/control/issue-controller.mjs`、`src/control/issue-continuation-client.mjs`、`src/control/project-health.mjs`、`bin/project.mjs`、`bin/xieshu.mjs`、`src/domain/communication.mjs`、`src/domain/main-agent-drive.mjs`、`packages/communication/src/http.mjs`、`packages/communication/client/communication.js`、`packages/flow-plugins/client/investigations.js`（:127-132 waitingReason 渲染）、`src/agents/issue-continuation-orca.mjs`、`src/agents/orca-mail.mjs`、`src/domain/issue-continuation-plan.mjs`；测试：`test/issue-continuation.test.mjs`、`test/integration/issue-continuation.mjs`、`test/integration/issue-intake.mjs`、`test/integration/idle-watch.mjs`、`test/integration/base-drift-recovery.mjs`、`test/communication.test.mjs`、`test/communication-http.test.mjs`、`test/communication-workbench.test.mjs`、`test/communication-client.test.mjs`、`test/issue-controller.test.mjs`、`test/investigation-wake.test.mjs`、`test/communication-message-wake.test.mjs`、`test/main-agent-drive.test.mjs`、`test/architecture.test.mjs`；文档：`docs/reference/architecture.md`、`docs/reference/dsh-plugins.md`、`docs/how-to/operator-communication.md`、`docs/other/progress.md`。

## 留给产品取舍的分叉（不在本次定稿）
1. 计时方案：工作流 Timer（精确、事件膨胀、必须 patched）vs refresh 内截止比较（零新事件、≤120s+3.5s 延迟）。
2. observedAt 门禁：保留强门禁（回执丢锁死）vs 放宽（需重新定义“已送达/已接手”证据与幂等键）。
3. 统一网关覆盖范围：只收“消息+调查批准”两态，还是扩到用户答复/审查结论/Worker 报告六态（后者需新增产源与投影）。
4. controller 凭据生命周期：每机一份共享 token + 绑定校验 vs 每仓/每工作树独立凭据（影响 scopes 累积与签发时机）。
5. re-nudge 前端入口：工作台按钮走新 Update（需 Worker 切版）vs 仅命令行（避免前端替身与 ack 目标改动）。
