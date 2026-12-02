# 统一唤醒网关、全事件触发覆盖与解除单 Wake 锁死

## 用户、场景与当前困难
当前并存三套割裂唤醒链路（4330 的 investigationWakes、4330 的 communicationMessageWakes、以及 Temporal 工单进程侧的 issueContinuation），存在三大顽疾：1) 脱离 Orca 终端的 systemd 工单控制进程裸调 orca orchestration send 报 no_active_sender_terminal 永久卡死，且 investigationWakes 也漏传 fromTerminal: true、两套 4330 轮询均未先验终端存活即消耗发件机会；2) issue-continuation.ts 单 wake 未认领且强依赖 orca-mail.mjs 纯文本信封匹配，永久锁死后续所有唤醒；3) 主会话休眠时 worker.reported 无人调用 collect-reports 入库、独立审查结论不写事件也不在 main-agent-drive.mjs 投影为 RUNNABLE、窄版 STARTUP_CONTINUATION_PLAN 漏覆盖 CI/审查/终态变化。

## 产品目标
建立 4330 单发件身份统一唤醒网关（SQLite 事务发件箱 wake_outbox + 单一唤醒调度器）+ 全事件覆盖 + 认领超时（SLA）告警升级。量化指标：1) 脱离 Orca 终端的 systemd 工单控制进程经 4330 网关触发唤醒时 no_active_sender_terminal 失败率 = 0%；2) 事项休眠态下 6 类事件（工作台普通留言 message.recorded、用户答复 input.resolved、调查批准 investigation.approved、Worker 报告 worker.reported、独立审查结论到达、交付候选/CI/终态变化）触发唤醒覆盖率 = 100% 且同线程并发事件合批不轰炸；3) 唤醒 delivered 后超过 claimTimeoutMs（默认 300s）仍未认领/消费时自动转 claim-overdue 并在任务对话生成告警事件成功率 = 100%，期间同一唤醒键重复发件次数 = 0，不再永久锁死新到达事件。

## 调查边界
- 范围内：4330 统一唤醒网关（SQLite wake_outbox 事务发件箱 + 单一调度器），统一负责先验 ORCA_TERMINAL_HANDLE 存活、Orca 会话定位（locate）、空闲等待、同线程合批去重、唯一一次投递（{fromTerminal: true}）、崩溃恢复先查 request-show 与已消费状态、回执核对与认领超时检测（claim-overdue）。
- 范围内（已定 Q1）：新增最小权限 role=controller（仅允许唤醒提交/查询、轻量交付快照/审查事件同步、只读健康检查，禁止 messages/bind/grant/approval），由 startIssueController 签发并向 systemd unit 补转发 XIESHU_COMMUNICATION_HOME；/v1/service 发件健康字段（明确区分 session-busy / sender-unavailable / session-unavailable）仅对 operator/controller 返回以零破坏工作台契约；xieshu doctor 新增 4330 发件身份只读检查项并标记 blocking: false。
- 范围内（已定 Q2）：生产路径（Temporal sendIssueContinuation 与 run-issue-task）强制走 4330 唤醒网关提交带幂等键的唤醒请求，4330 不可达或 sender-unavailable 时保留原操作键置 deferred 或返回明确错误，绝不隐式回退直发 orca.send；离线 16 场景 npm run experiment 与隔离单测保留显式依赖注入 wakeGateway/transport 夹具，不依赖 4330。
- 范围内（已定 Q3）：全事件覆盖与 src/domain/main-agent-drive.mjs 对齐：4330 后台轮询对活跃委托只读执行收件核对（collectIssueWorkerMail）自动落库 worker.reported 与独立审查结论事件（交付审查亦可经 role=controller 同步），并在 main-agent-drive.mjs 中将未核收独立审查结论投影为 RUNNABLE 待办，使 6 类事件在主会话休眠时均经 wake_outbox 按线程合批唤醒。
- 范围内（已定 Q4）：改造 src/engine/issue-continuation.ts（全部新增分支使用 patched(...) 保护重放）：wake 超过 claimTimeoutMs（默认 300s）转 claim-overdue 并在任务对话写入告警事件（绝不自动循环重发）；主会话实际 claim/ack/回复即消费并 settled（不再强依赖 orca-mail.mjs 信封匹配）；提供控制端 HTTP + CLI（xieshu communication / project 子命令）的显式 re-nudge 入口，并在工作台任务对话（packages/communication/）补齐 claim-overdue 告警卡渲染分支与「手动重发一次（re-nudge）」操作按钮及交接提示。
- 范围内：补录旧版 issueTaskIntake / issueContinuation 历史 fixture 纳入 test/replay-history.test.mjs，确保 78 事件单 PR 历史与存量长历史重放 100% 通过、跨夜等待历史事件增速无劣化。
- 范围内：逐项评估并产出 5 项退役候选结论/清理：1) communication-message-wake.mjs 与 communication-cli.mjs 独立调度（退役并迁移未结行）；2) investigation-wake.mjs 重复 locate/send/receipt 轮询（并入网关，保留第 54-59 行 30s 派发回执核对与审批卡 wake.reason 投影）；3) issue-continuation-orca.mjs 剥离 ORCA_* 直发路径（保留只读 locate 与网关发件，退役工单进程直发）；4) issue-continuation-plan.mjs 窄版 STARTUP_CONTINUATION_PLAN 与 XIESHU_MANUAL_CONTINUATION=1（升级全事件订阅并兼容在途 planDigest，同步处理 test/integration/issue-intake.mjs 夹具）；5) orca-mail.mjs 的 findOrcaStatusMessage 唯一强门禁（不可删文件因 orca.mjs 复用，降级为辅助观测）。
- 范围外：不修改 Orca 上游软件本身；不新增 Node 侧 Orca 发件终端托管/重启守护进程（沿用宿主机 systemd 专属终端包装）；不实现主会话换绑交接（归 P0-5）或自动重启用户会话窗口。
- 范围外：不改变既有 Temporal Workflow 类型名、Update/Signal 名与 Activity 名（sendIssueContinuation），不破坏 npm run task / npm run experiment 脱离 DSH 宿主独立运行。

## 关键例子
- 正例 1（AC1）：脱离 Orca 终端的 systemd 工单控制进程在候选/CI/审查/终态到达时，以 role=controller 凭据向 4330 网关提交带幂等键唤醒请求 -> 4330 经专属终端向空闲主会话投递唯一一次唤醒，零 no_active_sender_terminal，同操作键重试零重复发送。
- 正例 2（AC2）：主会话处于休眠态，6 类事件（工作台普通留言、用户答复、调查批准、Worker 报告自动收件入库、独立审查结论自动入库/同步、交付候选/CI/终态）均经同一 wake_outbox 触发唤醒；同线程并发到达多事件合并为单条唤醒不轰炸。
- 正例 3（AC3）：模拟一次唤醒 delivered 后主会话未响应 -> 超过 claimTimeoutMs（300s）自动转 claim-overdue 并在任务对话生成告警卡，期间零自动重发且不锁死新事件；主会话恢复后执行 ack/claim 即解除阻塞并消费全部最新待办，或操作员通过 CLI/工作台按钮显式 re-nudge 补发一次。
- 正例 4（AC4）：4330 缺少有效 ORCA_TERMINAL_HANDLE 或终端失活时 -> /v1/service（operator/controller 视角）与 xieshu doctor（blocking: false）明确报告 sender-unavailable（区别于 session-busy / session-unavailable），网关先验失败不耗发件机会、保持 deferred 且原操作键不变，终端恢复后自动续投。
- 反例 1（AC5）：回放 78 事件单 PR 历史及补录的旧版 issueTaskIntake / issueContinuation 历史 -> patched(...) 保护使重放 100% 通过且跨夜等待无额外事件膨胀。
- 反例 2（Q2 离线边界）：未启动 4330 时运行 npm run experiment（16 场景） -> 通过显式注入夹具完整通过；生产路径缺少 4330 时绝不静默回退直发 orca.send。

## 澄清条目
### D1 · 已确认
4330 对 systemd 工单控制进程新增最小权限 role=controller（仅允许唤醒提交/查询、轻量交付快照/审查同步与只读健康，禁止 messages/bind/grant/approval），startIssueController 签发并补转发 XIESHU_COMMUNICATION_HOME；/v1/service 健康字段仅对 operator/controller 暴露以零破坏工作台契约；xieshu doctor 新增项标记 blocking: false。
类型：product
影响调查边界：是

### D2 · 已确认
生产路径强制经 4330 唤醒网关发件，绝不静默回退直发 orca.send；离线 16 场景 npm run experiment 与隔离单测通过显式依赖注入 wakeGateway/transport 夹具运行。
类型：product
影响调查边界：是

### D3 · 已确认
本单纳入休眠态 Worker 报告与独立审查结论的 4330 后台只读收件落库（及交付审查同步）与 main-agent-drive.mjs 未核收审查结论 RUNNABLE 投影，确保 6 类事件 100% 覆盖。
类型：product
影响调查边界：是

### D4 · 已确认
claim-overdue 超时升级完整包含控制端 HTTP + CLI 显式 re-nudge 入口，以及工作台任务对话告警卡渲染分支与「手动重发一次（re-nudge）」按钮与交接提示。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：在基准 origin/main @ 9b172523fb521758ce28339a274b1b55a9613fc5 上独立只读核查统一唤醒网关（wake_outbox）、休眠态 6 类事件收件与 Drive State 对齐、issue-continuation.ts patched 重放边界、role=controller 与前端契约影响，以及 5 项退役候选的精确替换与风险点，确保正式 Issue 的范围、验收条件与实施约束零盲区。
- 执行方式为只读。
- 权限：严格只读目标工作树源码、测试文件、夹具与文档（不修改文件、不运行构建或写操作、不访问外部网络）
- 待查问题：
- I1: src/engine/issue-continuation.ts、src/engine/issue-intake.ts 与 test/replay-history.test.mjs 的重放边界：引入 claimTimeoutMs 计时器、解除 wake.observedAt 唯一强门禁、re-nudge 信号/更新与 patched(...) 分支时，存量在途 issueTaskIntake（含长历史与在途 planDigest 校验）是否存在隐藏非确定性、历史膨胀或重放破坏风险？
- I2: 4330 SQLite wake_outbox 与休眠态后台收件（collectIssueWorkerMail 自动落库 worker.reported 与独立审查结论、main-agent-drive.mjs 未核收审查结论 RUNNABLE 投影）的精确挂载点、幂等键设计、4330 崩溃重启恢复步骤，以及与存量 communication_message_wakes / investigation_decisions.wake / issue_continuation_attempts 的兼容迁移边界是什么？
- I3: 新增 role=controller（签发时机、scope 校验、issue-controller.mjs 转发 XIESHU_COMMUNICATION_HOME）、/v1/service 分角色健康字段、xieshu doctor（blocking: false）以及工作台 packages/communication/ 渲染 claim-overdue 告警卡与 re-nudge 按钮，会触及哪些既有单测、前端 DOM 替身与 .dependency-cruiser.cjs 依赖规则？
- I4: 5 项退役候选（communication-message-wake.mjs、investigation-wake.mjs、issue-continuation-orca.mjs、issue-continuation-plan.mjs 与 XIESHU_MANUAL_CONTINUATION=1、orca-mail.mjs）在全仓源码、集成测试和 16 场景 experiment 中的完整引用图谱与最小安全替换方案分别是什么？

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
