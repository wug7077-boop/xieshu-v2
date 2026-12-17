# 任务对话 · 委托、审查、自动续办与观察者指南

本页承接[任务对话操作指南](operator-communication.md)中的后台派工、Worker 报告核收、候选独立审查、工单主会话自动续办、主 Agent 停靠与观察者核对操作；基础往返与并行受理见[任务对话操作指南](operator-communication.md)，外部 IM 连接器、排障表与 HTTP 接口一览见[连接器、排障与接口参考](operator-communication-operations.md)。

## 普通工单委托

V1 手动 `delegate`、`withdraw-delegation` 和双候选轮次的开工入口均已退场。原主会话可用 `delegations` 回读委托和历史轮次，按操作 ID 与报告序号读取 `worker-reports`。普通单 PR 工单的独立审查由 V2 候选门禁派发。[V1 退场决定](../adr/0002-retire-v1-delivery-engine.md) · [候选独立审查](#候选独立审查)

```sh
C delegations "$REPO" --issue "$ISSUE"
C worker-reports "$REPO" --issue "$ISSUE" --delegation "$DELEGATION_ID"
```

### 后台派工的 Orca 协调终端

使用 Orca 1.4.290 或更高版本时，后台控制端用事项级 `controller` 凭据读取 4330 的 `GET /v1/service`，并校验 `senderHealth.coordinatorHandle` 对应的专属发件终端仍连接且可写。首次启动控制服务时可设置 `XIESHU_ORCA_COORDINATOR_HANDLE=term_…` 指定另一个在线终端。指定的终端优先，Orca 前台聊天则可沿用当前会话身份。终端派发用 `run-create` 为每条委托创建独立 Run，回执核对和 Worker 收件都沿原 `run:<Run ID>` 办理。

4330 启动时先核对专属发件终端，再开放 HTTP 监听并执行收件和调查回读。没有待投递唤醒且发件状态为 `ready` 时，默认每隔至少 15 秒重新核对终端。实际发送前仍会复查发件端，发现失联后下一轮就会重新探测。接口沿用最近一次确认的状态，最多保留 25 秒。单个线程的邮箱读取、目标会话查询或回执核对挂起满 8 秒时，接口撤回句柄，直到完成新的核对。逐线程收件有进展时，8 秒从下一次邮箱读取重新计时。

受管控制服务使用事项凭据发现协调终端。若自动派审显示 `read-unavailable` 并提示协调终端不可用，可通过 `xieshu doctor` 核对 4330 的发件状态或检查显式指定的终端。终端恢复后，原交付 Run 沿同一门禁意图继续核对派发回执。

若提示 `run-create` 回执待核对，保留原委托。控制端会用创建请求号查询 `request-show`。协调终端关闭后，`run-list` 和 `run-show` 里的 `coordinator_handle` 可能变为 `null`，原创建回执仍能证明当时的协调终端和目标。`pending`、`absent` 或回执不符时，先检查原 Orca 服务是否可读，勿重新创建 Run 或手动派工。只有缺少请求号的委托才按原终端和完整目标从清单中查找唯一匹配。

## Worker 报告与主 Agent 核收

受托 Worker 沿原生派发提示的 `orchestration send` 参数投递。保留该提示里的 `--from`、`--task-id`、`--dispatch-id`，使用原委托的 `run:<Run ID>` 邮箱，设置 `--subject '协枢 Worker 报告'` 和 `--body-file -`。阶段进展用 `status`，需要输入可以用 `question`，受阻可以用 `escalation`。交卷沿用 `worker_done --outcome succeeded`。原生提示与 `ORCA_AGENT_SESSION_ID` 提供 Orca 会话身份，终端会话可从对应工作树的 `agent list` 核对。

```json
{
  "key": "verification-checkpoint-1",
  "delegationId": "<委托操作 ID>",
  "report": {
    "sessionId": "<Worker 的 Orca 会话 UUID>",
    "state": "checkpoint",
    "note": "已核对首组回归场景，剩余两项待验证。",
    "outputs": [{"kind":"artifact","reference":"<完整 SHA>:docs/report.md","label":"回归记录"}]
  }
}
```

四种状态分别是 `checkpoint`、`needs_input`、`stuck` 和 `done`，都须有说明。产物引用可选，支持 `artifact`、`pr_created` 和 `pr_reviewed`。请提供能在工作树退出后定位的引用，例如已保存的回执链接、完整提交加文件路径或 Git blob。候选 Worker 在最终答复的末行保留 `XIESHU_CANDIDATE <原工单任务 ID> <完整 SHA>`，并把同一行放入交卷 JSON 的顶层 `candidate`。同一报告以原 `key` 重投，内容变化使用新 `key`。

### 收件、回读和处置

交付流程核实发布前审查通过后，4330 会在下一轮收件时提前检查对应的审查邮箱，其他委托保留原退避。若报告暂时取不到，CI 和待批准卡片可显示原门禁放行时间。这个时间只说明门禁已放行，报告详情仍取自原邮件。

原主会话的沟通 Hook 取件时会补收。控制端只读 Orca 原 Run 邮箱，核对 Run、Task、Dispatch、原派发的发送身份及本单会话，并在同一线程记录报告。已有委托缺少发送身份快照时，按原 Task 回读派发回执。普通 `worker_done` 邮件也可按原回执收件，成功记作 `done`，未完成记作 `stuck`，保留邮件说明及随附的 `reportPath`。收件后，任务对话显示四种状态、候选轮次角色、说明、出处及产物。Worker 报告与主 Agent 的核收各有事件。原业务流程继续核对候选、合并和部署回执。

4330 的自动收件跳过已退出项目。对活跃委托，原 Run 邮箱空读或读取失败后从 15 秒起逐次翻倍等待，封顶 5 分钟。线程已合并、结项、取消、执行失败或超时后，自动收件跳过候选委托，未收齐的审查、测试和调查依次等待 15 秒、60 秒、5 分钟，之后每隔至少 30 分钟补收。对同一委托归属，更新的全量审查会取代旧全量审查，即使更新的审查已撤回。定向审查继续按自己的委托收取。收到新报告、待收委托变化或服务重启会重置退避。原主会话随时可用 `collect-reports` 回查原委托并重置自动收件间隔。

```sh
C collect-reports "$REPO" --issue "$ISSUE" --message-id "$ORCA_MESSAGE_ID"
C worker-reports "$REPO" --issue "$ISSUE" --delegation "$DELEGATION_ID"
C receive-report "$REPO" --issue "$ISSUE" --sequence "$REPORT_SEQUENCE" --text '已核对产物，按原验收项继续验证'
```

补收回执的 `received` 是新增收件数，`duplicates` 是沿原件的重投数。精确邮件 ID 已收件时直接从登记库回执。当前 Orca 的只读 `inbox` 提供条数上限，未提供邮件 ID 查找及翻页。控制端从 200 条逐级请求至 3200 条。原端停在满窗、扩大读取失败或触及本地上限时，批量补收保留已核对的报告并返回 `incomplete`，精确补收尚未读到目标时返回 `worker-mail-incomplete`。原生接口暂不可达时可沿同一 ID 回查。记录保留在登记库，团队退出后仍可查询核收、产物及相关用户通知。

### 查看 Orca 运行告警

在任务对话时间线或 `C show "$REPO" --issue "$ISSUE"` 中查看 `worker.alerted`。例如，独立审查期间出现「模型服务响应失败」时，可展开「查看告警来源」核对原委托、派发和邮件 ID。卡片顶部是收件时间，另列 Orca 提供的有效发生时间。告警只记录当时的异常，审查是否完成以正式结论为准。

4330 沿原 Run 收取未使用协枢报告主题的 `escalation`。同一邮件重复读取、同一委托派发收到多封同类告警，时间线都只显示第一次。补收回执单独用 `alerts` 和 `alertDuplicates` 统计新增和重复告警。按邮件 ID 补收已记录的告警可从登记库核对。原始主题、正文和错误详情不进入任务对话。

告警不进入 `worker-reports` 或待读列表，无须核收，不唤醒主会话，也不重派。使用「协枢 Worker 报告」主题提交的结构化 `escalation` 仍按原报告规则办理。

### 由原主 Agent 通知用户

阶段进展、待输入、受阻和单个候选交卷首先记入工单，由主 Agent 核实影响并决定是否需要联系用户。`notify-report` 将以下三种情况写入已有的用户沟通线程。请把 `--sequence` 指向相关报告。

| `reason` | `notice.json` 的其它字段 | 用户入口事件 |
| --- | --- | --- |
| `user-decision` | `question`，有候选项时附 `options` | 原主 Agent 的待答问题，答复沿同一请求记录 |
| `commitment-at-risk` | `commitment` 和 `impact` | 原主 Agent 说明哪项交付承诺受影响及具体影响 |
| `issue-ready` | `text` 和 `receipts`，回执含 `kind`（`merge` 或 `deployment`）和 `url` | 原主 Agent 核对整单的交付条件与业务回执后发出交付结果 |

```sh
C notify-report "$REPO" --issue "$ISSUE" --sequence "$REPORT_SEQUENCE" <<'JSON'
{"reason":"user-decision","question":"采用哪项验收口径？","options":["沿原口径复验","采用新增样例"]}
JSON
```

新通知的 `notice.channel` 为 `parallel`。问题、承诺风险和整单交付通知写入同一条「任务对话」，原主 Agent 同时在本会话呈现。任一端答复后，另一端沿原请求回读结果。重试沿原报告和原因回读同一通知，整单交付在同一工单只记一次。需要把决定交回 Worker 时，主 Agent 沿对应报告的原生邮件办理。双候选扩展可用工单级 `reader` 凭据，分别按 A、B 的操作 ID 执行 `worker-reports --role reader --delegation <ID>`，以返回的事件 ID 和产物引用汇总。回读没有写入，轮次归集和恢复由 [#113](https://github.com/wug7077-boop/xieshu-v2/issues/113) 办理。

### AO 格式和隔离验证

本单适配 AO `224d5f4d9ed2765825e65bb32df7b01fdf384a5d` 的带状态报告与三种产物引用。协枢补充原委托和幂等键，按 Orca 会话与派发身份验证。实际 SQLite、HTTP 和会话 Hook 的隔离验收使用模拟原生邮箱，覆盖四种状态、三种产物、错单、错发送面板、错会话以及重复投递。A 已交卷、B 在验证时用户对话只有工单进展，三种通知均由原主会话另行办理。合并和部署链接使用模拟输入，回执与 Worker 交卷、主 Agent 核收可分别读取。另用 #110 留存的实际原生 `worker_done` 与派发回执做只读回放，补收只写隔离登记库。未启动 AO 宿主。[报告与收件回归](../../test/issue-worker-report.test.mjs) · [AO 内容校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213) · [AO 报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818)

## 候选独立审查

受管普通工单的交付会话用 `XIESHU_CANDIDATE` 交卷后，原登记 Run 按交卷的完整 SHA 按仓库设置派发独立审查 Agent。工作流收取原派发邮箱中经核对的完整结论，再发布这个 SHA。返工或整合产生新 SHA 时，沿同一工单重新审查。工作台在「等待独立审查」显示当前候选；暂停派审期间候选继续等待，恢复后自动接续。

在「Agent 配置」选中仓库和审查角色，维护 Agent、模型与强度。页面从 Orca 读取模型目录，也支持手动填入模型 ID。可通过 `POST /v1/agents/profiles` 或 `project agents configure` 保存。编排在新建审查会话时读取 `review` 配置，修改不影响已经启动的会话。停损轮次在「容器配置」的项目及单 PR 容器编排区设置，字段为 `review.maxReviewRounds`。

```sh
npm run project -- agents configure review --repository owner/repo --agent claude --model sonnet
```

Reviewer 在独立工作树固定 SHA，按委托简报读出从任务基准到候选的 Git 差异以及该版的调用者、保护条件和测试。委托简报除登记时固定的验收条件外，同步透传工单冻结的「范围」与「排除（非目标）」（存在时引用输出，超长按上限受控截断）；Reviewer 须以此为红线，不得对工单显式排除的边界项提出要求扩面的 `blocking` finding。缺陷定位在改动行，说明触发条件、实际影响、复现或调用链及反证核对结果，并按真实运行威胁模型标注严重度 `severity`（`blocking` 或 `advisory`，省略默认 `blocking`）：`v3` 审查门禁仅在存在至少一条 `blocking` 发现时阻断发布并退回返修，`advisory` 保留在原审查委托结论中但不阻断发布（存活的旧 `v1`/`v2` Run 沿用全量 `findings` 打回口径）。改动涉及对外用法、模块职责、插件边界或架构约束时，同时核对 `README.md`、`docs/how-to/`、`docs/reference/` 等活文档是否同步，并核对新增文档规则是否重复已有主落点或应下沉为测试、架构检查与 Hook（单纯行文膨胀一般标为 `advisory`）；`.scratch/` 与 `docs/history/` 是历史过程快照，不要求修改。可被保护排除的怀疑写进 `dismissed`，无发现时提交空 `findings` 和逐项 `checks`。这沿用 AO 固定版本的缺陷核对准则，协枢使用 Orca 原派发邮箱收回结论。[AO Reviewer 准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L98-L104)

Reviewer 须通过协枢本地强校验命令 `communication submit-review`（`--delegation`、`--sha`、`--session`、`--to`、`--from`、`--task-id`、`--dispatch-id`、`--type worker_done|status`、`--body-file <path|->`）向原 Run 邮箱交卷，正文格式见委托简报；发件前本地跑 C0 `normalizeReviewConclusion`，校验不通过时输出精确字段路径与原因并直接非零退出，绝不发送 `worker_done` 或提前终结派发。控制端自动核收交付候选的结论。原主 Agent 可经 `delegations` 在对应委托的 `reviewReceipt` 读取 Reviewer 会话、原派发、所审 SHA、证据和发现。审查正文仅原主会话可回读。交付工作流收到同 SHA 的有效结论后继续发布，随后办理 CI 和维护者批准。

结论的每个文本字段都有上限：criterion 300 字符，result、evidence、path、trigger、impact、counterevidence、suspicion 各 1000 字符，checks 为 1 至 30 项，findings 和 dismissed 各 30 项以内；`side` 仅允许 `base` 或 `candidate`（非法时报 `invalid-review-side` 与 `findings[i].side`），`severity` 仅允许 `blocking` 或 `advisory`。委托简报写明全部上限、强校验命令和压缩提示；批量收件的 `rejected` 保留 `messageId`、`type`、`code`、`error`、`field`、`limit`、`actual`。原派发已结束、`worker_done` 被上游拒发时，Reviewer 可用 `submit-review --type status` 沿同一委托补交修正后的完整结论（主题仍为「协枢 Reviewer 结论」，不新建委托记录）。若自动审查出现被拒收的畸形 `worker_done` 或终端确认退出/失败且无结论，新版交付核对同一候选最多按确定性键自动补派 1 次独立审查（简报附上次失败摘要），超限则转为 `block-for-human` 并生成续办待办唤醒主会话与工作台。

审查受阻时，在工作台查看原 Run 的门禁原因与原派审回执。项目暂停时先恢复接单。派审停用时，在「容器配置」核对原工单容器的有效 `review.dispatchEnabled`，恢复项目默认值或容器覆盖，使原 Run 继续核对同一候选。终端不可用时恢复协调终端，并沿原派审意图接续。在「Agent 配置」维护审查角色。后续派审采用新配置，已派发委托保留原设置。需要换版时，由交付会话提交新候选的完整 SHA，原 Run 重新评估并派审。普通 V2 工单可用 `delegations` 和 `worker-reports` 只读回查委托。

已有 PR 时，CI 和等待批准阶段继续核对该 PR 的当前候选 SHA。暂停派审时，当前必审候选进入待审并保留 PR 与 SHA。恢复后，原 Run 对同一 PR 复核 CI，再开放人工批准。

### 隔离验收

本仓历史样例的父版、缺陷版和修复版分别保留 1、0、1 条首轮答复。缺陷版在同一会话的两轮 Stop 倒序到达时只核对最后一条轮次收据，晚到的首轮 Stop 因轮次不一致而失去匹配。三版对同轮、同文重投均只存一条提问，原有查重可排除重复提问的怀疑。[缺陷版定位](https://github.com/wug7077-boop/xieshu-v2/blob/ac5a659ac10949cef756349358bb14b88fc62bc4/src/control/communication-native-turn.mjs#L22-L41) · [修复版定位](https://github.com/wug7077-boop/xieshu-v2/blob/c724b43721799351be735d7aeb744f9816823686/src/control/communication-native-turn.mjs#L60)

```sh
node --test test/issue-delegation.test.mjs test/agent-profiles.test.mjs
XIESHU_ISSUE_CORE_V2_TRIAL=1 TEMPORAL_CLI=/path/to/temporal \
  node test/integration/issue-intake.mjs /path/to/new-evidence-dir
```

试验运行真实的工单登记、交付 Workflow 和 SQLite 门禁意图。Orca 和 GitHub 使用隔离夹具，Git 发布到临时 bare 仓库。试验核对派审预留遇到 SQLite 竞争后重用原意图、只建一次 PR，以及 Worker 重启后沿原 Run 恢复。`delivery-history.json` 保存原 Run 历史，`transport.json` 保存模拟的外部响应。

## 工单主会话自动续办

在可信控制树启动任务 Worker 和沟通接口。受管项目用 `xieshu task <工单号>` 普通开工时，原派发回执确认后接入任务对话。控制端复用已绑定的主会话，或为新线程绑定原发起的本仓 Orca 结构化主会话并授予事项凭据。线程已绑定原主会话时，交付 Worker 不是该会话，不会获得沟通授权；开工提示不要求它访问任务对话，进展、阻塞和结果写进收尾报告，由原主会话或控制端转述。授权不可用时提示与错误只允许一次补核对，不连续重试。可核对的独立主会话在交付启动前自动登记候选完整 SHA 的只读核对及任务对话答复续办。没有可接续的独立主会话时，新线程仍可绑定获派发的会话，交付状态会注明续办未登记的原因。接入受阻时，从原登记的「等待接入任务对话」读原因，恢复后沿原命令和 Temporal 地址续办。

绑定的主 Agent 用 `communication message` 发送进展、阻塞和结果，用 `communication ask` 提出待答问题，再核对返回的事件序号。普通工单的待办由交付跃迁生成。只有协调职责的父单使用 `npm run task -- --coordinate <父单编号> <项目清单>`，操作端用 `XIESHU_OPERATOR_CREDENTIAL` 登记协调计划。

父单用独立的本仓 Orca 主会话。前台 `--coordinate` 不经过普通工单的服务安装步骤，操作端需先绑定该会话，并给父单控制进程授予事项级唤醒凭据。以下命令在可信控制树执行，`SESSION` 是父单会话的实际 UUID，`PROFILE` 是已登记项目清单路径。沿用该项目的登记库、状态目录和 Temporal 地址。

```sh
npm run project -- communication bind "$REPO" --issue "$PARENT" --session "$SESSION"
npm run project -- communication grant "$REPO" --role agent --issue "$PARENT" --session "$SESSION"
npm run project -- communication grant "$REPO" --role controller --issue "$PARENT"
npm run task -- --coordinate "$PARENT" "$PROFILE"
```

保持父单进程运行。在另一操作终端取得子单原 Run ID 后，执行 `npm run project -- communication continuation-register "$REPO" --issue "$PARENT" < plan.json`。父单只核对计划指定的 Run。子单合入后，等父单认领并回传结果，再由操作端结项。

父单的每项计划填写 `when: "child-terminal"`、`childIssue`、原单 PR 交付的 `childRunId`、`phase`、`action` 及具体 `next`。终点可选 `merged`、`repair-budget-exhausted` 或 `reconciliation-required`。一般只读核对用 `action: "verify"`，按 `next` 逐项核实。部署用 `deployment`，后续开工用 `start-issue` 并填写 `targetIssue`。两者各需 `authorization: {"requestId":"<父单原选择请求 ID>","option":"<准确选项>"}`。操作端把明确针对该动作的原请求写入计划，答复匹配后才可接手，实际部署或开工仍在原授权入口办理。缺少这项授权的待办显示为待决定。计划按原 Run 固定，登记回执不明时提交同一计划核对。

**核对子单合入。** 原主会话先用 `communication continuation` 查看待办。只要求核对 PR 合入时，登记 `phase: "merged"` 和 `action: "verify-merge"`。非答复类的纯续办唤醒省略多余的 `communication read`，并与会话 Hook、回读指引统一输出带 `XIESHU_PROJECT_STATE` 和 `--api` 的直连命令；仅剩 `verify-merge` 待办时直接给出 `continuation-verify`，一次完成认领、只读核对和回传。以下示例的步骤键为 `verify`。

```sh
npm run project -- communication continuation-verify "$REPO" --issue "$PARENT" --item child:verify
```

命令用子单原 Run 的目标分支、PR 和两个完整 SHA 核对 GitHub，校验仓库、分支、流程标记与实际合并状态。成功时按 `claim.operationKey` 登记一条摘要并回传结果序号。无需复制 SHA、指定操作键或另发消息。回执不明时重跑同一命令，已写入的摘要会按原键找回，已办结时返回原结果。核对不符时保留待办。原键已有其他正文时先核对原事件，勿换键重发。

若计划另有验收要求或旧记录缺少目标分支，沿原认领和回传步骤逐项核实。手动办理时用认领响应的 `claim.operationKey` 关联消息和结果。唤醒键仅用于投递核对。

父单结项或普通 V2 子单完成并经项目健康检查归档后，原主会话和操作端仍可用 `communication continuation` 回看原 Run 的结果，父单也仍可沿归档子单的原 Run 核对合入。归档不会重新开放认领、回传、写入或模式切换。

`replies` 默认为 `true`。接入时尚未回答的请求和接入后提交的请求可被续办。只验证答复链路可以登记 `{"replies":true}`。两端提交的答复都沿原请求续办，重复回读不会新增答复。

主会话收到唤醒后，按邮件中的命令读 `continuation`，核对本单 Run、待办、原证据和等待原因。逐项用 `continuation-claim --item <待办 ID>` 认领。返回已认领时，按原 `operationKey` 查实际业务回执，再决定是否还有动作待办。处理答复时先按任务对话 `read`，用 `ack --sequence <原答复序号>` 确认已读。随后用 `message --operation-key <认领键> --text <实际结果或具体阻塞>` 回传，处理答复时加 `--reply-to <原答复序号>`。将返回的结果事件序号交给 `continuation-result --item <待办 ID> --operation-key <认领键> --sequence <结果事件序号> --outcome completed|blocked`。投递、认领与业务结果分开回读。

父单操作端用 `continuation-mode --mode paused|active|closed` 暂停、恢复或结项。会话不可达时保留原绑定，原 Orca 会话恢复后继续观察。Worker 重启沿原命令、登记库与 Temporal 地址办理。投递回执不明时沿原唤醒键核对。[职责及边界](../reference/architecture-delivery-flow.md#工单主会话自动续办)

### 受管项目的 V2 工单

普通工单的续办待办由原 `deliveryCoreV2` Run 的跃迁生成。用 `continuation`、`continuation-claim` 和 `continuation-result` 回读、认领和回传。认领后用原认领键发送结果消息，随后传回该消息的实际序号。即使旧线程已释放主会话，原主会话仍可在原 Run 的回传窗口内用该键提交尚未结清的结果，并在 Run 退出后回读裁决。网络中断时以相同参数重发。若原 Run 已拒绝某条命令，修正结果序号后用新的 `--command-key` 提交，`--operation-key` 仍传原认领键。

任务对话时间线记录交付关键里程碑：已发现候选进入门禁评估、PR 已就绪正在检查 CI、候选已打回等待返修、需同步最新主线、审查停损等待人工裁决、等待人工合并批准、已合入主线，以及交付已取消、交付已结项和交付执行失败，可查看 PR、完整候选 SHA 和合并提交。门禁评估、CI 检查、返修与同步主线固定只写时间线，不产生唤醒或待办。只有续办已登记且可核对为独立主协调会话时，待批准、审查停损、合入与终态通知才发送一次；线程绑定交付执行会话、缺少续办登记或执行会话身份无法核对时，仅保留时间线记录。主协调会话收到待批准或审查停损通知后用 `communication read` 回读。收到合入、取消、结项或失败通知后用 `communication show` 指定原事项回读，即使原会话席位已释放也可办理。回读后用 `communication ack --sequence <事件序号>` 确认已读，推进态收敛到等待人工办理或终态。

4330 停机时交付 Run 继续写本地登记库。恢复后 4330 依序投影已保存的跃迁和唤醒。原 Run 取消后，同键重试回读已保存的回执或终态裁决。操作端可用原开工回执的 `registration` 查询 Workflow 状态和 `publishedSequence`。[分离式门禁与原 Run 裁决](../reference/architecture-delivery-flow.md#分离式门禁-spi)

## 主 Agent 停靠与异常报告

开工后的原主会话在 Stop 时回读本地推进态。有待办时，本轮继续并看到事件序号、待办 ID 和办理命令。例如用 `communication ack` 确认实际回读、用 `receive-report` 核收原报告、用 `continuation-claim` 领办，或沿原认领键登记结果。已有续办登记的线程也执行这一检查。等用户答复、审批、定稿、合并批准，或等 Worker、独立审查、调查、CI 时，会话可以停靠。空闲和已结束的事项也会放行。

Antigravity 主会话只剩等 Worker 或独立审查的回信时，在最终回复中写明等待对象并结束本轮。回信到得早会排在输入框上方，回合正常结束后由 Orca 送入下一轮；会话已空闲时由回信直接唤醒。受管通信 Hook 在 `schedule` 执行前核对本会话绑定工单的推进态。直接委托和调查按登记的等待对象核对；交付阶段还要求有效快照显示原续办处于 `active`。命中时拒绝这次工具调用，提示结束本轮。只等 CI、续办已暂停、会话未绑定或控制端不可达时放行。

原主会话确实需要用户解除阻塞时，可以在仍活跃的绑定事项发出申报。已释放事项的新申报返回 `409 thread-released`。阻塞原因会出现在任务对话和线程头部。用户下一次留言或答复后自动恢复推进。操作员另用 `continuation-mode` 控制原 Run 的异步续办。

```sh
npm run project -- communication pause owner/repo --issue 81 --reason '等待用户提供验收环境'
npm run project -- communication show owner/repo --issue 81 --after 0
```

两次不同待办指纹被阻断后，若第三次 Stop 仍有待办，退出前会在 4330 保存一条异常停止报告。同一回合由本 Hook 拉起且持续无推进时也有两次阻断的上限。运行时发来的 SessionEnd、Interrupt 或 StopFailure 若仍有待办，会直接保存报告。工作台的异常卡会保留未办项、阶段、停止原因和最近已回传摘要。处理原待办或申报阻塞后，历史卡仍可回读，线程显示当前状态。停止报告按原操作键核对回执。原生运行时未发出任何钩子事件时，Hook 缺少当时的退出证据。

| 旧机制 | 处置 |
| --- | --- |
| 续办登记后 Stop 让位（#117 AC5） | 已删除。`continuationManaged` 供接手时回读指引，Stop 由推进态守门。 |
| `native_stop_wakes` 和 `claimWake(eventId)` | 新安装只创建推进阻断表，已删除旧表的创建和写入。旧 SQLite 库原表原样保留，可以直接升级。 |
| `delivery.pending.at(-1)` 与 `crossEntry` 的 Stop 文案 | 已删除。纠偏命令由推进态的待办类型、序号和原业务键生成。 |

安装或更新 Hook 先用 `xieshu injection plan --user` 核对共享底座，确认后执行对应的 `apply`。可在独立登记库中通过 `test/communication-http.test.mjs` 回读实际 Stop、暂停和异常回执，观察任务对话页的头部与时间线，另用 `test/integration/issue-continuation.mjs` 从固定工单 Run 启动原 Worker 核对续办。[控制端与状态投影](../reference/architecture-delivery-flow.md#主-agent-的合法交接点)

当 Orca 设置 `ORCA_STRUCTURED_SESSION=1` 且未提供会话 ID 或终端句柄时，协枢按目标工作树的规范 Git 根目录查询 Orca。仅当本机有唯一匹配的 `working` 聊天会话且其 ID 有效时，才使用该会话。远端宿主、历史会话和文件夹会话不参与匹配。单行路径收到 `ENOENT` 或 `ENOTDIR` 时跳过该行。其他查询错误、列表截断或结果不唯一时，协枢无法确认主会话。

跨仓执行 `xieshu` 时，以调用目录的 GitHub origin 选择登记项目。继承的 `INIT_CWD` 属于同一 GitHub 仓时沿用该目录，其他情况使用调用目录。用户级 Hook 优先使用载荷 `cwd` 所属的有效 Git 检出。Git 越过内嵌 `.git` 标记后返回外层仓库时，工作树归属视为未知。仅当 `cwd` 缺失或确定在 Git 检出外时，才从 `workspacePaths` 收集去重后的规范 Git 根目录。确认恰有一个根目录时采用该目录。出现多个根目录、工作树归属未知或 Git 探测失败时，停止按工作树查找会话。沟通 Hook 仍可用显式 Orca 会话 ID 或终端回执确认原会话，并凭机器凭据投递任务上下文、归档原生主会话输入和处理停止事件。Provider 优先取非空的 `ORCA_SHARED_TOOL_PROCESS_PROVIDER`，其次取 Hook 的 `--agent`，例如 `antigravity` 或 `claude`。两处均未给出提示时，工作树上的所有 Provider 一起参与唯一性检查。

## 观察者核对

在「观察者情报」选择已绑定原主会话的仓库与 Issue，保存 Orca 返回的类型。原主会话可从工单工作树或同仓主树承接。一次性核对用本机的 Codex、Claude 或 Antigravity 登录运行，只输入本单任务卡或草稿、未结事项和原业务回执。页面在 4328 的 `/xieshu/observer/`，单独启动用 `npm run workbench -- --profile observer`。工作台与 `communication serve` 使用同一 `XIESHU_COMMUNICATION_API` 和已有工作台凭据。

可先在「Agent 配置」为 `observer` 角色设定仓级或全局默认值。没有事项覆盖时，可在页面以「继承配置」启用观察者。也可通过 `PUT /v1/threads/<事项 ID>/observer/config` 发送 `{"enabled":true}` 以当前配置启用。提供 `agentId`、`model` 或 `effort` 会保存事项级执行配置。停用时提交 `{"enabled":false}`，保留已有选择。控制端在每次核对登记时固定本次的 Agent、模型与强度。[Agent 配置](workbenches.md#agent-配置)

- 原主会话中断后，在 Orca 恢复该会话。现有沟通 Hook 收到 `SessionStart` 的 `source=resume` 时登记核对，给原主会话回读命令。用 `communication observations <owner/repo> --issue <编号>` 查看结论、未结事项和原回执。
- 原主会话通过 `deliver` 准备发送整单报告时，若已启用观察者，会收到 `observer-review` 和核对 ID。沿同一命令或 `observations` 回读。确认要发送时，对原消息沿用同一操作键，加 `--observer-receipt <核对 ID>`。检查仍在进行时返回原核对。补到新回执时，按更新后的拟交付报告重新准备。已有 Worker 报告的 `notify-report` 也在 `issue-ready` 时走这一步，确认时沿用原报告序号和正文。
- 枚举失败或所选类型不可用时，记录失败来源和可回读的本单证据。主 Agent 读回后决定是否继续。页面里的「停用」保留选择和历史，之后可以直接沿既有入口交付。

现场复测可在独立 `XIESHU_PROJECT_STATE` 登记库和 `XIESHU_COMMUNICATION_HOME` 凭据目录启动控制端，给工作台和同一 Orca 工单的原主会话分别授权。选择一张从未派 Worker 的 Issue，在草稿已定条目写明部署完成才算交付。保存 Codex 后关闭页面，恢复原会话并回读。切换到 Claude，再关闭页面，准备一条只有合并回执的整单交付。

```sh
C observations "$REPO" --issue "$ISSUE"
C deliver "$REPO" --issue "$ISSUE" --operation-key observer-verify --text "准备报告整单交付" \
  --receipt "merge:$MERGE_RECEIPT_URL"
C observations "$REPO" --issue "$ISSUE"
```

核对实际承办类型、合并证据与待核的部署回执。页面历史保留前一轮 Codex 的承办回执。再停用观察者，确认普通办理可继续。准备阶段保留原用户读点和业务回执。
