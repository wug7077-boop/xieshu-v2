# 项目协调 Agent 和 Issue 主 Agent 怎样分工

一个项目同时推进多个 Issue 时，谁安排先后、分配人手，谁对单个 Issue 的交付负责？执行会话退出以后，下一项任务还需要知道什么？本页核对公开项目如何安排这些职责，供协枢讨论。核对日期为 2026-11-28。

## 哪些做法最接近协枢的设想

**项目有人调度，具体工作有人交付。** 开源项目 Agent Orchestrator（Orchestrator.inc）的项目协调会话负责监督项目、查看各会话进度，把任务交给 Worker。每项任务有自己的会话，可关联 Issue 和 PR。需要代码复核时，另起 Reviewer。该产品把负责具体任务的角色称为 Worker。协枢设想中，Issue 主 Agent 还要和用户澄清、汇总自己派出的 Worker，这多了一层责任。[Agent Orchestrator 角色说明](https://docs.orchestrator.inc/guides/per-role-agents/) · [并行事项与工作区回收](https://docs.orchestrator.inc/guides/parallel-issues/)

**项目可以长期有人负责，模型按需运行。** Paperclip 的 Agent 有固定角色、上级和预算，按指派、定时等信号唤醒。每个 Issue 同一时间只有一个受派者，平台在开始办理时核对独占认领。项目可单列预算。Paperclip 的组织层级可覆盖多个项目。对协枢有参考价值的是角色连续性与工单的单一负责人。[角色、认领与唤醒](https://github.com/paperclipai/paperclip/blob/master/docs/start/core-concepts.md) · [项目预算](https://docs.paperclip.ing/guides/projects-workflow/projects/#budget-tab)

**一张工单内可以临时组队。** Claude Code 的实验性 Agent Teams 让一个 Lead 分派子任务、汇总结果，成员各有上下文。Lead 可以请求成员退出，成员可以完成手上的工作后退出，也可以说明仍有工作。把“已发出停止请求”和“成员已退出”分开记录，对工单收尾很有用。[Claude Code 团队协作与退出](https://code.claude.com/docs/en/agent-teams#shut-down-teammates)

## Gas Town 把跨项目派工和项目内巡检交给不同角色

Gas Town 用一个 Rig 容纳一个项目，一个 Town 可以有多个 Rig。常设的 Mayor 在整个 Town 安排优先级、向各 Rig 派工，处理 Witness 上报的问题。一项跨项目工作可以用 convoy 关联多个 Issue，集中查看进展。协枢设想的项目协调者可借鉴这种派工方式，管辖范围收在本项目。[角色与管辖范围](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/docs/design/architecture.md#agent-taxonomy) · [Mayor 角色定义](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/internal/templates/roles/mayor.md.tmpl#L184-L192) · [convoy 的跟踪对象](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/docs/concepts/convoy.md#concept)

每个 Rig 的 Witness 查看执行者 Polecat 的健康状况，能催办停滞的工作、处理退出与清理请求，也能向 Mayor 升级问题。Polecat 执行分给自己的 Issue，Refinery 验证变更并处理合并队列。这个案例中的观察者有明确的处置权，日常巡检覆盖整个 Rig。[Witness 的职责](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/internal/templates/roles/witness.md.tmpl#L58-L73) · [项目内角色](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/docs/design/architecture.md#rig-level-agents-per-project)

Polecat 的身份和履历可跨任务保留。同一任务的工作树可跨会话交接，直到交付后由 Witness 或 Refinery 清理。`gt done` 的实现会在成功交接后退出执行会话。本地审查模式、推送失败或合并请求提交失败时，会话会留给审查或恢复。[身份、工作树与会话的生命周期](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/docs/concepts/polecat-lifecycle.md#the-three-layers) · [会话退出条件](https://github.com/gastownhall/gastown/blob/94cc82289d2ead275a62e1db4ef1d4ada4a1f98e/internal/cmd/done.go#L96-L101)

## Symphony 用常驻调度服务协调逐个 Issue 启动的会话

OpenAI 的 Symphony 规范把轮询、调度和重试交给 orchestrator。它按跟踪器已有的优先级挑选 Issue，受总并发数和各状态并发数限制。官方 Elixir 参考实现用一个 GenServer 持有调度状态，再启动受监督的任务，让 Agent Runner 处理单个 Issue。项目如何选择优先事项，属于调度规则之前的决策。[规范的组件分工](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#31-main-components) · [候选排序与并发条件](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#82-candidate-selection-rules) · [参考实现的状态](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L1-L43) · [启动执行任务](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L950-L962)

同一调度实例用内存中的 `claimed` 记录已占用的 Issue，运行和排队重试期间都防止重复派工。Worker 正常退出后会短暂延时，再查询 Issue 是否还需要继续。异常退出采用指数退避。服务重启后从跟踪器和文件系统恢复工作。这里的占用保证限于单个调度实例。[占用与恢复规则](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#74-idempotency-and-recovery-rules) · [重试和释放条件](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#84-retry-and-backoff)

同一 Issue 的工作区可以跨次执行复用。运行期间，若跟踪器确认 Issue 进入终态，服务会停止 Worker 并清理工作区。若只是转为非活跃的非终态，服务停止 Worker，保留目录以便接续。规范要求提供结构化日志，状态展示界面可选。这给出了一个通过状态核对和日志观察进度的实例。[工作区复用](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#91-workspace-layout) · [按 Issue 状态核对运行](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#85-active-run-reconciliation) · [规范的可观测性目标](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/SPEC.md#21-goals)

## 协枢里谁对什么负责

下面是依据这些实践提出的分工，供讨论。建议每个项目有一个长期登记的协调角色，在新工单到达、依赖解除、资源冲突或工单结项时唤醒。会话重启后，它从项目记录恢复。项目协调 Agent 对跨工单的取舍负责，Issue 主 Agent 对该单的交付结果负责。

| 角色 | 可以决定或办理什么 | 向谁交代，何时交接 |
| --- | --- | --- |
| 项目协调 Agent | 在维护者授权范围内排优先级、处理跨单依赖和资源冲突，指定每张工单的主 Agent，分配并发名额并汇总项目进度 | 向维护者报告哪些事已交付、哪些被挡住、需要什么取舍。主 Agent 缺资源、遇到跨单冲突或失联时由它协调 |
| Issue 主 Agent | 作为该事项的用户联系人，澄清目标和验收条件，在分到的资源内拆分工作、选 Worker、整合候选和证据，办到约定的交付终点 | 在该工单对话里回答用户。需要调整项目优先级、借用其他工单资源或改变交付范围时，带着影响和选项提请决定 |
| 工单内的 Worker | 完成可独立验收的调查、实现或验证，返回结果、证据及遗留 | 向本单主 Agent 交卷。成果已接收、在途操作已核对后即可释放，其他 Worker 可继续工作 |
| 观察者（可选） | 读取工单、运行记录和业务回执，发现超时、负责人失联、任务声称完成却缺证据等异常 | 向相应负责人报告，跨工单或无人响应时升级给项目协调者。首轮可用已有记录和定时核对，异常需要解释时再调用模型 |

**资源分两级管。** 例如两个 Issue 同时需要唯一的验证环境，项目协调 Agent 决定先给谁、另一个何时再试。拿到环境的 Issue 主 Agent 决定本单先跑哪项验证。协调者能从工单回执汇总进度，每单的主 Agent 保持为用户答复的负责人。[协枢现有的工单对话约定](../../how-to/operator-communication.md#三个位置各自负责什么)

**观察和审批要分别授予权限。** Paperclip 同时提供只显示运行沉默的监测，以及可选的工单 watchdog。后者在工单子树停止时核对证据，可在限定范围内重开或升级。协枢可先选择只读报告，是否允许观察者主动恢复另行决定。现有协枢仍由每个任务自己的 Workflow 推进交付，维护者批准具体 PR 和候选 SHA，GitHub 回执确认合并。常规工单按已有的验收条件和业务回执结项，项目进度据此更新。协调者在跨单取舍和异常升级时介入。[Paperclip 的两类观察职责](https://docs.paperclip.ing/guides/projects-workflow/task-watchdogs/) · [协枢交付与观察边界](../../reference/architecture.md#模块依赖约束)

## 项目统一派工和 Issue 主 Agent 带队，哪种适合协枢

建议选 **Issue 主 Agent 在项目给定的资源范围内派工**。项目协调者决定各单可用多少资源和跨单优先级，主 Agent 决定本单交给谁、做到什么程度、交回后是否需要返工。两种方案都可以从同一工作台查看全项目的 Worker。上游 AO 默认由项目协调者增派 Worker，Claude Code 的实验性 Agent Teams 则提供由团队 Lead 分派并汇总的实例。[AO 增援规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350) · [Claude Code 团队职责](https://code.claude.com/docs/en/agent-teams#architecture)

| 情形 | 项目协调者逐项派工 | Issue 主 Agent 在额度内派工 |
| --- | --- | --- |
| 多数工单由一个执行者一次办完 | 角色少，与 AO 默认流程接近，上手成本较低 | 主 Agent 可独立完成，只有出现可拆分的工作才派 Worker |
| 同一张单反复调查、验证和返工 | 每次需要增援，项目协调者都要重新了解本单的上下文 | 主 Agent 可以直接指定要复核的候选、需要的证据及接收标准，结果回到同一负责人 |
| 两张单争用最后一个名额或同一验证环境 | 项目协调者可直接决定先后 | 控制端统一检查可用资源。需要扩额、抢占或调整跨单优先级时交给项目协调者 |

具体派发仍由该事项的受管 Workflow 通过 Orca 执行，记录所属 Issue、会话和资源占用。这样项目层能核对所有在途工作，主 Agent 也能在工单完成时逐项收回。本方案的额外成本是实现按工单授权和回收。若一期只需少量单执行者工单、目标是尽快沿用 AO，项目统一派工也有成本优势。[协枢已有的派发与写入权边界](../../reference/architecture.md#三层怎样协作)

以上是依据职责和现有任务形态作出的判断。两种模式在同一负载下的协调往返、排队耗时和资源消耗尚待对照测量。

## 工单结束后，项目记住什么

LangGraph 将线程内的工作状态和跨线程读取的持久记忆分别存放。Anthropic 的长期编码实验用进度文件、功能清单和 Git 提交，让新会话能核对上一会话做了什么。这两种做法都允许项目责任延续到下一次会话。[LangGraph 记忆作用域](https://docs.langchain.com/oss/python/concepts/memory#long-term-memory) · [Anthropic 长期运行实验](https://www.anthropic.com/research/effective-harnesses-for-long-running-agents)

| 资料 | 建议的归属及更新者 |
| --- | --- |
| 工单工作记录 | 用户原话、约束、候选、尝试与待决问题留在本单。主 Agent 维护交接摘要，重开该单时沿原记录恢复 |
| 项目长期记忆 | 项目目标、跨单依赖、已确认的架构决定、可复用经验。主 Agent 在交卷时提出值得保留的条目，项目协调者核实后维护，每条附上来源和适用范围。决定被取代时保留来由 |
| 可核对的交付事实 | 工单、PR、CI、批准和部署各自保留原始回执。项目摘要引用它们，新会话沿链接复核。协枢已有 GitHub tracker、ADR、进度文档和运行记录可承担这些职责。[资料落点](../../document-governance.md) · [Issue 与依赖](../../agents/issue-tracker.md) |

**以 #102 的验收回执演示这条边界。** 如果本单已分到两个候选名额，Issue 主 Agent 可以分别派给 Claude 和 Codex，收齐后组织比较与复验。如果只有一个名额，并行验证又要占用另一张单的资源，就由项目协调者决定是否调配。查明交错回复的归属、取得验证仓的往返回执，由 Issue 主 Agent 汇总负责。如果交付终点包括部署，主 Agent 要交回目标工作台的验证结果。项目协调者据此更新里程碑、释放名额，把对后续工单仍有用的结论写进项目记忆。这里用已发生的工作演示拟议分工，#102 当时的实际交付以回执为准。[#102 合并与正式部署回执](https://github.com/wug7077-boop/xieshu-v2/pull/104#issuecomment-7231679526)

## 绑定、退出和重开的边界

协枢已支持一条事项对话绑定一个 Orca 主会话。相同绑定可以重复确认，已绑事项换成另一 UUID 会收到冲突。若采用上述分工，建议在项目协调者确认“谁接哪张单”、控制端核实原生会话后办理绑定和授权。澄清阶段已有事项与负责人，就可在第一次向用户提问前办理。[现有绑定入口](../../how-to/operator-communication.md#走通一次往返) · [控制端绑定规则](../../../src/control/communication.mjs)

“解散”建议以工单约定的交付终点为界。主 Agent 交回结果、证据和遗留，核实本单 Worker 的运行和写入结果，然后释放会话、名额及符合清理条件的临时工作区。等待用户决定时可以挂起，保留负责人和待答问题。若工单重开且需要更换主会话，建议在原 Issue 上保存前后任、交接摘要和证据，再让新主会话接手。这是后续需要专门设计的交接能力。

## 上游角色材料的复用边界

Agent Orchestrator（AO）在提交 `224d5f4` 中按角色组装项目协调者和 Worker 的常驻指令。Reviewer 的启动器单独传入审查准则、当次任务和目标 SHA。协枢可以按下面的粒度取用。[协调者与 Worker 提示词的组装](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L96-L120) · [Reviewer 的启动输入](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/launcher.go#L322-L340)

| 协枢角色 | 可以摘用什么 | 接入时需要补什么 |
| --- | --- | --- |
| 项目协调 Agent | 派工前查看在办会话，避免两人接同一项工作。复杂协调先列简短计划。这两条可原样放进角色提示词 | 上游通过 `ao spawn` 派工，用 `ao send` 传话。沿用协枢的会话时，要换成协枢实际提供的派工和通信入口。[协调规则与命令](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L257-L275) |
| Issue 主 Agent 与工单内 Worker | 普通 Worker 可沿用上游的执行要求，先读相关代码和测试，限制改动范围，验证影响并报告阻塞 | 上游项目 Worker 的指令禁止用运行时子代理。CI 或审查跟进需要增援时，由项目协调者再派人。要让负责人在工单内派 Worker、接收结果并向用户交付，这部分须由协枢实现。[Worker 的任务与增援规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350) · [对子代理的限制](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L381-L391) |
| Reviewer | 可原样摘用第 98–104 行的审查准则。逐条查清变更行和调用路径、能到达该路径的触发条件、具体后果，再用已有防护或测试找反证 | 提交结果的段落另有宿主依赖。上游按排队时的目标 SHA 审查，向 GitHub 发评论，再用 `ao review submit` 登记结论。协枢需要为选定候选提供读取和回报入口。[可独立使用的审查准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L96-L106) · [固定审查目标](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L20-L33) · [发布与登记](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L64-L82) |

**Worker 报告有可以原样使用的数据结构。** 本次将上游 OpenAPI 的 `CreateReportRequest` 和 `ReportOutputRequest` 原样取出，保留两者的引用，用通用 JSON Schema 校验器在本地验证。带说明和产物引用的 `done` 报告通过，未知状态、未知产物类型、缺少 `sessionId` 和空产物引用均被拒绝。可以直接沿用四个状态值 `checkpoint`、`needs_input`、`stuck`、`done`，产物用 `kind`、`reference` 和可选的 `label` 表达。PR 产物区分 `pr_created` 和 `pr_reviewed`，离线复核中通用写法 `pr` 被原结构拒绝。[报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818) · [产物结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L26080-L26096)

业务校验和投递还要接宿主。序列化结构允许省略 `note`，AO 的业务代码另行要求带状态的报告给出非空说明。`ao report` 从 `AO_SESSION_ID` 读取 Worker 会话编号并把报告发往 AO 服务。`done` 表示 Worker 自报完成，协枢可据此启动验收，合并和部署仍由相应回执确认。[内容校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213) · [CLI 投递](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/cli/report.go#L115-L124) · [报告的含义](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/controllers/dto.go#L53-L63)

**整套协调器也能通过 HTTP 调用。** AO 的本机 Go 服务提供创建项目协调会话、派工和读取报告的接口。调用 `POST /api/v1/orchestrators/delegate` 会启动由 AO 管理的 Worker，它管理自己的会话与工作区。上游也能导入部分已有聊天，操作指南要求在原终端关闭对话后到 AO 中继续。选择这条路线需要把 AO 接成协枢的执行后端，明确每张单由哪一方建会话、派工和回收资源。[派工接口](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L5676-L5723) · [运行架构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/docs/architecture.md#L1-L12) · [导入已有聊天](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/skillassets/using-ao/commands/import.md#L3-L11)

本地离线核对中，协枢的会话格式校验拒绝了 AO 接口文档示例 `project-orchestrator`，也要求事项绑定提供 Issue 号或独立任务 ID。实际办理还要核对 Orca 原生身份。沿用协枢时，建议由原办理流程取得会话回执，再用现有沟通接口绑定。上游 Worker 报告进入工单内部，面向用户的问题和结果由原主 Agent 发出。[上游会话标识示例](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L5637-L5647) · [协枢事项与会话格式](../../../src/domain/communication.mjs) · [原生会话识别](../../../src/agents/communication-session.mjs) · [工单对话的归属](../../how-to/operator-communication.md)

**项目观察与长期记忆。** AO 自带独立的 PR 审查，也有采集代码托管与运行时状态的观察循环。协枢可借用观察方法，从现有 Workflow、CI 和部署回执读取事实。角色规则文件适合保存固定指引，跨 Issue 的项目决策、依据和替代关系仍需按本项目的资料规则维护。[上游观察循环](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/docs/architecture.md#L267-L280) · [按角色加载规则](https://docs.orchestrator.inc/guides/per-role-agents/#project-rules) · [协枢资料归属](../../document-governance.md)

建议首先引入协调者的派工检查、Worker 报告格式和 Reviewer 审查准则。项目名额分配、Issue 主 Agent 指挥本单 Worker，以及结项和重开时的交接，按照协枢现有的单任务 Workflow、人工批准和业务回执设计。若复制上游材料并随产品分发，附 Apache 2.0 许可证，保留适用的归属和 NOTICE 声明，并在改过的文件上标明改动。[协枢交付边界](../../reference/architecture.md#模块依赖约束) · [上游许可证第 2、4 条](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/LICENSE#L66-L122)

## 单张 Issue 首期基线与增量

本次对照协枢主线 `8ffff08a1b53a706541f47352433a74c12213778` 和 Agent Orchestrator（AO）`224d5f4d9ed2765825e65bb32df7b01fdf384a5d`。下列“新增”指目前在协枢主线的普通 Issue 入口尚未找到这项可验收的行为。Orca 能临时派人、人工可以邀请审查，都已计入现状。

| 功能或成员 | 协枢已有 | 本次调整或新增 | 上游参考和适用程度 |
| --- | --- | --- | --- |
| Issue 主 Agent 与沟通插件 | 一个事项一个主会话。操作员可显式绑定真实会话，既有插件实现工作台／原会话切换、用户答复与按事项回读；内部派工信封另有来源过滤 | **调整办理时机**。用户与原主 Agent 议定方向，提交可回读草稿，再沿已有授权入口完成绑定。验收草稿、Issue、原会话和后续对话的归属。自动触发方式留待实施评估 | 沿用协枢身份和入口。AO 示例会话名 `project-orchestrator` 已被协枢本地会话校验拒绝。[绑定入口](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/control/communication-cli.mjs#L145-L165) · [沟通语义与过滤](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/docs/how-to/operator-communication.md#L67-L78) |
| Worker 与派工 | 已能受管启动调查 Worker。调查决定可沿原操作核对、避免重复启动。另有固定双切片的工作树与范围校验 | **调整现有派工，补普通 Issue 的归属和查重**。主 Agent 在本单授权内派人，能看到同一工作已有谁承办，重复办理仍回到原委托。执行 Worker 沿用已有能力 | 摘用 AO 派工前查重。AO 默认由项目协调者增派 Worker，与本次权限设计不相容。[协枢调查派工](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/control/investigation-dispatch.mjs#L55-L87) · [双切片限制](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/domain/slice-plan.mjs#L7-L20) · [AO 派工](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L257-L275) · [AO 增援](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350) |
| Worker 内部报告 | 候选回报已有任务标识和完整 SHA，协枢核对原会话与工作树。用户沟通插件已有独立事件种类 | **新增普通 Issue 的成员报告与主 Agent 收件能力**。阶段进展、待输入、受阻、交卷四种报告及产物都能追到委托与收件人。保留原候选标记；需要用户决定时由主 Agent 另行提问 | 可复用 AO 四种状态和产物引用。投递、成员身份、收件人须适配协枢。交卷后由主 Agent 核收，合并、部署分别取证。[候选回报](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/agents/orca.mjs#L175-L210) · [用户事件种类](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/domain/communication.mjs#L4-L13) · [AO 报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818) |
| Reviewer | 已有候选逐项验收表、评审打开证据的要求、CI 与人工批准门禁 | **新增按需承担的独立审查职责，调整已有评审过程**。可由另一位现有执行成员担任。围绕指定完整 SHA 检查改动、触发条件、实际影响及反证，将发现或无发现的结论交给主 Agent。候选换版后按新版本复核 | 参考 AO 的审查准则。协枢真实候选上的发现质量待验证。审查意见和批准分别归属。[协枢逐项验收](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/docs/agents/task-card.md#L15-L26) · [合并门禁](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/src/domain/shadow.mjs#L50-L57) · [AO 审查准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L96-L106) |
| 工单观察者 | 已有 DSH 只读展示交付状态、运行历史和业务回执 | **可选新增**，放在 #107 之后的 #109。补“识别异常并只报本单主 Agent”的职责。先验证已有回执能发现什么，独立常驻进程由后续证据决定 | 三项 AO 材料均不要求引入观察者。现有读侧可作信息来源。[DSH 交付记录](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/docs/reference/dsh-plugins.md#L9-L15) |

项目协调 Agent、跨 Issue 资源与测试验证排期、项目长期记忆留在 #106、#108。首期所需成员是现有主 Agent、已有 Worker 和按需独立审查的成员。只有主 Agent 通过绑定插件与用户沟通。

**已执行的验证。** 在独立的固定基线工作树，使用 Node v24.19.0 执行 `node --test test/orca.test.mjs test/clarification-worker.test.mjs test/communication.test.mjs test/github-merge-recovery.test.mjs`，45 项通过。覆盖候选和原会话核对、调查 Worker、用户答复归属及合并回执核对。此次执行的是隔离测试。[Orca 回报测试](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/test/orca.test.mjs#L84-L117) · [任务对话测试](https://github.com/wug7077-boop/xieshu-v2/blob/8ffff08a1b53a706541f47352433a74c12213778/test/communication.test.mjs#L50-L187)

本轮以 AO 固定提交的 Git blob 核对四份源码，对报告与产物的原始 OpenAPI 结构离线运行 12 例，预期均符合。四种合法状态和三种合法产物类型被接受；未知状态、产物类型 `pr`、缺少会话和空产物引用被拒绝；有状态而缺说明可以通过结构校验，AO 业务层另要求非空说明，PR 类型产物还要核对链接。本轮验证到格式层。协枢内的真实 Worker 投递、Reviewer 在具体候选上的审查以及可选异常报告须在对应切片单独实证。失败或部分可用时，在责任工单记录版本、预期、实际、证据和影响，再回报父工单。[AO 产物结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L26080-L26096) · [AO 业务校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213)
