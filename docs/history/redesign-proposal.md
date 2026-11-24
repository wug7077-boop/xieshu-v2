# 协枢 v2 三层重设计方案

> 历史提案，迁自 V1 工作区的 `docs/research/2026-11-21-xieshu-v2-architecture.md`。下文保留当时的取舍、拟议接口和四阶段出口。旧仓代码链接固定在试点提交 `31836ad6`。该提交保存了提案正文，工作区版另补了 r007 记录的引用。[V1 提案存档](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/research/2026-11-21-xieshu-v2-architecture.md)。当前产品边界和交付证据见[架构](../reference/architecture.md)与[实施进度](../other/progress.md)。

2026-11-21 · 架构提案。取样基线为本地 `main@93971e167` 和当前工作区内的 P1/P2 演练修订。文中的 v2 接口都是拟议契约。

## 选型结论

建议把协枢做成**可换执行器的仓库交付系统**。用 TypeScript 实现交付规则，用 Temporal 执行流程，继续用 Orca 管理执行会话和工作树，用 GitHub 和现有门禁取得交付事实。这个选择假定仍需支持本机 Orca、Claude/Codex 混用，以及跨天、可追溯的人工决定。如果首要目标变成安装一套通用并行编码工具，直接采用完整的 Agent Orchestrator 或 Kandev 就值得先试。

| 层 | 首版直接复用 | 协枢自己负责 | 稳定边界 |
|---|---|---|---|
| 模式层 | Orca 的主会话、工作会话和 ask/reply/worker_done。轻量辅助用执行器自带 subagent | 任务简报、角色可见的上下文、谁能请求什么动作、回报送往哪个任务和轮次 | 角色、任务、派发、反馈和证据引用。会话可重连或依授权更换 |
| 领域层 | Orca worktree、Git、现有 tracker 与 PR 门禁、GitHub PR/Checks、Octokit | 派发绑定、当前候选、验收条件、反馈轮次、决定的适用范围、未知外部结果的核对 | 只接收带来源的事实，对明确仓库、任务、候选提出下一动作 |
| 引擎层 | Temporal Server、TypeScript SDK、Task Queue、Activity、Signal/Update、Timer 与历史重放 | 编写交付 Workflow 和少量消息处理函数，声明哪种失败允许重试 | 每个主题一个持久流程，按稳定业务 ID 寻址；流程拥有当前阶段、等待条件和执行代际 |

保留 DSH/Cordis 作为装配和已有工作台入口。首版只需一个 v2 流程及其 Worker、一个在工作区所在主机运行的 Activity Worker，以及现有 UI 到流程的命令/查询适配。同机时两个 Worker 可同进程。角色、门禁和事件类型先做普通 TS 模块，需要独立替换的执行器与托管端再做 Provider。[现有插件归属与状态所有权](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/architecture/plugin-design.md#新增功能的插件归属评审) · [Temporal Worker 定向队列源码](https://github.com/temporalio/samples-typescript/blob/f2c095d8ca5437d1a74148f2deef030341478be1/worker-specific-task-queues/src/workflows.ts#L5)

一次正式派发经过以下路径。图中的 Worker 指执行 Activity 的宿主进程，工作会话指执行编码任务的 agent。

```mermaid
flowchart LR
  U[用户或 lead 会话] -->|命令与决定| W[Temporal 中的主题 Workflow]
  W -->|调用| P[交付规则]
  P -->|下一动作与等待条件| W
  W -->|工作区所在主机的 Activity| O[Orca 工作树与工作会话]
  O -->|worker_done 与证据引用| W
  W -->|托管端 Activity| G[GitHub 与可信检查]
  G -->|Webhook 或对账事实| W
  V[DSH 工作台] -->|查询进度与证据| W
```

## 模式层如何实现

**按任务选择协作方式。** 只读调研允许一个会话直接返回带来源的报告。单 PR 默认一个执行者。跨切片交付由一个 lead 分配任务和整合结果，需要并行写入时每个切片取得自己的工作树。coordinator 的常规分流与派发可以是程序，只有拆分、解释失败、修订计划等需要判断的工作才调用模型。这样，同一个交付可在只有一个 agent 时正常运行。

三个接缝足以覆盖第一版。表内字段是最小语义示例，所有动作先从已认证入口解析实际调用者。

| 接缝 | 最小载荷 | 谁核对什么 |
|---|---|---|
| 派发简报 | 任务与切片 ID、派发代际、工作区引用、起始 SHA、验收条件版本、允许的动作、回报地址 | 领域适配器核对仓库、工作区、写入占用和授权，模式适配器建立或接续对应会话 |
| 执行回报 | 派发引用、事件 ID、执行会话、提交 SHA、PR 引用、证据位置 | `worker_done` 触发核对；可信验证器回读提交、检查与 AC。正文里写“已完成”只作为说明 |
| 反馈与问答 | 原切片和轮次、候选 SHA、CI run 或 review/comment ID、问题及回复关联 ID | 同一轮同一反馈只注入一次。worker 失联时保留待处理反馈，接管后的执行者从证据和简报恢复 |

Orca 内由原生信箱递送消息，跨层只发布与交付相关的事件和证据引用。闲聊和逐 token 输出留在会话系统。lead 可以决定把 CI 失败交给原 worker 修，写入许可仍由领域入口核验。会话上下文窗口、Git 工作树、操作系统进程及其权限各自独立；需要限制不可信代码时，工作区执行器还须提供容器或等价沙箱。[现有执行动作与重启核对](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-executions/src/worker-actions.mjs) · [现有工作区占用约束](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-executions/src/writer-claims.mjs)

**执行后端选型已确定。** 当前继续复用 Orca 的工作树、会话身份和信箱，Claude 与 Codex 均沿现有 Orca 链路执行。ACP（Agent Client Protocol）列为备选。等第一个确实需要脱离 Orca 运行的实际任务出现，再针对该任务接入 ACP。

届时可用 Git 创建工作树，把目录交给现成的 Codex 或 Claude ACP 适配器，通过 ACP 创建会话、发送任务和接收事件，并按执行器能力恢复会话。工作树归属、反馈路由、候选 SHA 验收和跨天推进仍由工作区后端、领域规则和 Temporal 分别负责。所查 SDK 和适配器采用 Apache-2.0 许可。[ACP SDK](https://github.com/agentclientprotocol/typescript-sdk/blob/1db9118228d8a04abde1773b1d7a2f483aba2e5d/src/v1/acp.ts) · [Codex 会话实现](https://github.com/agentclientprotocol/codex-acp/blob/e49d438a57841436e2f71129dc231ed5359979f8/src/CodexAcpServer.ts#L1914) · [Claude 恢复实现](https://github.com/agentclientprotocol/claude-agent-acp/blob/184b7df993c0c64df593188f15bb0e5206f3e6fb/src/resumed-session.ts#L58)

若确实需要模型自主选专家，可在一次有界任务内复用 LangChain 的 subagent-as-tool 或 Agents SDK 的 handoff。前者让主 agent 汇总返回值，后者把当前对话的控制权交给下一 agent。正式切片始终保有独立的交付 ID。Claude Code agent teams 可用于 Claude 会话内的短协作。官方明确区分同一会话中重新唤起已停止的 in-process teammate，以及恢复 lead 后无法还原这些 teammates；不能一概说“只有两边始终活着才能发消息”。[LangChain 的工具式子代理示例](https://docs.langchain.com/oss/javascript/langchain/multi-agent/subagents) · [Temporal 官方 handoff 源码](https://github.com/temporalio/samples-typescript/blob/f2c095d8ca5437d1a74148f2deef030341478be1/openai-agents/src/handoffs/workflows.ts#L19) · [Claude Code agent teams 限制](https://code.claude.com/docs/en/agent-teams#limitations)

## 领域层如何实现

保留一个可独立测试的决策函数。输入为已授权的计划版本、当前切片、已验证事实和收到的命令，输出为接受或拒绝命令、下一业务动作和等待条件。它不读时钟、磁盘或网络。现有 `nextDeliveryAction` 和 `prepareRunAuthorization` 已把许多门禁条件写成可检查代码，适合移植满足业务需要的分支及对应测试。旧 CLI 同时采集事实、检查摘要和操作外部系统，这些职责分别交给 Activity、决策函数和适配器。[现有领域规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/orchestration.mjs) · [现有 inspect/apply 入口](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/scripts/delivery-orchestration.mjs)

| 对象 | 权威来源 | v2 持久保存什么 |
|---|---|---|
| 计划、切片和 AC 定义 | 所选 tracker 或版本化计划 | 任务引用和已批准的计划版本 |
| 工作树与运行中的会话 | 执行主机上的 Orca | 主机、原生 identity、派发代际、外部操作键和回执 |
| 提交、PR、托管 CI 与合并 | Git 和托管平台 | 仓库、PR 号、准确 SHA、check run、观察时间及来源 |
| 人工决定和验收 | 已认证用户的决定、可信验证器的输出 | 决定人、动作范围、计划版本或候选 SHA、AC 逐项证据引用 |
| 谁正在等待、下一步能否办理 | 主题 Workflow 运行领域规则 | 阶段、业务版本、在途动作、已消费事件及结果。工作台从这里和上述来源重建视图 |

**工作区。** 首版让现有 P03 在 Orca 中创建，沿同一原生请求核对工作树身份、父关联与起始提交。P04 的同工作区单写约束服务于所有主题，不能只靠单个 Workflow 串行来实现。若要无 Orca 部署，可将资源管理换成 Git worktree 或上游 workspace 插件，仍要实现工作树归属、接管和回收。Symphony 的 `create_for_issue`、只在首次创建时运行的 hook、以及独立的 tracker 对账循环，提供了可读的整套实现参照。[OrcaPreparation](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-workspaces/src/prepare.mjs) · [Symphony 工作区源码](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/workspace.ex#L15) · [Symphony 对账源码](https://github.com/openai/symphony/blob/be10a1b79df723d6d7612b5651c8522704dafb2e/elixir/lib/symphony_elixir/orchestrator.ex#L259)

**交付与反馈。** 首版将 tracker、可信验证器和已有 PR 门禁包成 Activity。GitHub App 入口复用 Octokit 验签，记录 delivery ID，成功持久投递后再确认。Webhook 提示流程回读 PR、Checks 和 review 在目标 SHA 的状态。对有待办的 PR 安排有界对账，启动时也可补读。GitHub 不保证自动重投失败的 webhook。新提交让旧候选的检查与合并授权失效；若规则要求最新 base 或 merge queue，还须核对其专属候选和检查。直接合并时传期望 head SHA，随后回读合并结果。把“已合入”“已部署”“目标环境已验收”分别呈现。[现有候选门禁](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/scripts/delivery-pr-gate.mjs) · [Octokit 验签入口](https://github.com/octokit/webhooks.js) · [GitHub 失败投递](https://docs.github.com/en/webhooks/using-webhooks/handling-failed-webhook-deliveries) · [GitHub 合并 API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)

**一个完整的返修例子。** worker 提交 H1，PR 的 CI 失败。领域层回读 H1 的检查结果，lead 把失败项和日志引用送回原切片。worker 提交 H2 后，晚到的 H1 绿灯只记为历史。可信检查覆盖 H2、审批范围匹配 H2 后，Workflow 才调合并 Activity。如果执行前 PR 已推进到 H3，服务端的 SHA 前置条件应阻止这次合并，流程重新核对 H3。CI 多次失败超过该任务设定的修复预算，转 lead 或人工处理。

## 引擎层如何实现

按 `repoId/topicId` 派生稳定 Workflow ID。简单交付全程一个 Workflow。需要独立取消、并行和回收的切片才开 Child Workflow。进程重启沿同一实例恢复，显式重做另发业务代际。原生 Orca Run/Task/Dispatch 与 Temporal 的标识分别存储并关联。

| 业务操作 | Temporal 原语 | 实施约束 |
|---|---|---|
| 发起、审批、撤销或修订 | client start / Update，带 command ID 和预期业务版本 | 用户与角色由入口认证。工作流按当前状态原子检查并推进；有 await 的 handler 只排队，主循环串行办理 |
| 收到 CI、review、worker 回报 | Signal，载荷带来源和业务事件 ID | 先去重再核对代际，回读外部事实。Signal 服务端接收、worker 实际处理、业务动作完成各有回执 |
| 等人、等事件、等外部系统 | `condition`，有真实期限时加 Timer | 拒绝后允许修订的任务只等显式新决定。取消或完成后关闭。未知外部结果只核对原请求 |
| 创建工作树、派发会话、开 PR、合并 | Activity，执行实际 I/O | 同一业务动作的重试使用稳定 operation ID。只读有界重试；不可幂等写先登记意图，超时后按外部引用核对，无法判断则等待认领 |
| 重启、升级与可观察性 | 历史重放、Worker 版本策略、Query/历史 | 部署前重放老历史；长流程按需 Continue-As-New，同时带过去重和未决动作。实际日志及完整附件留在制品系统 |

每个外部动作使用稳定的逻辑键，包含仓库、切片、动作与必要代际或候选。同一次逻辑写不能因为 Activity attempt、进程或 Temporal Run ID 改变而换键。目标端有原生幂等接口时直接用；没有时先写意图，接着调用，再按相关标记回读。若原调用可能仍在执行，短时“没查到”不足以再次创建。跨主题写同一资源仍需资源端排他。Temporal 的重试、业务新鲜度校验和外部副作用幂等各解决一个不同问题。[Temporal Activity 语义](https://docs.temporal.io/activities) · [消息去重与并发](https://github.com/temporalio/documentation/blob/main/docs/encyclopedia/workflow-message-passing/handling-messages.mdx) · [安全 handler 示例](https://github.com/temporalio/samples-typescript/blob/f2c095d8ca5437d1a74148f2deef030341478be1/message-passing/safe-message-handlers/src/workflows.ts#L24)

工作区指令投到稳定的主机队列，主机重启后同身份重新注册。Orca 本机休眠时，在线的 Temporal 服务可以接收外部 Signal 并保留待办，操作本机文件要等主机恢复。若整套服务都在笔记本上，关机期间还需可补读的外部事件来源。生产部署单独预算给持久存储、备份、升级、Worker 监控和恢复演习，CLI 的开发服务器仅用于实验。[Temporal 部署边界](https://docs.temporal.io/production-deployment) · [TS 流程版本管理](https://docs.temporal.io/develop/typescript/workflows/versioning)

## 上游代码可复用到什么程度

| 候选 | 核实到的边界 | 在本方案中的用法 |
|---|---|---|
| Agent Orchestrator | 所查提交的 worktree、SCM 端口和 GitHub CI 归约位于 Go 的 `backend/internal`，仓库根许可 Apache-2.0。PR 适配器按当前 commit 的最新检查和 review 聚合结果，对取消、空结果和重跑有具体处理。代码还包含带发送会话身份的消息结构 | 可整套作为替代产品试用。保留协枢门禁时，借鉴其 CI 归约测试场景；TS 直接调用 GitHub API。其内部包不构成公共 TS 库。[工作区接口](https://github.com/OrchestratorInc/agent-orchestrator/blob/7919c965293d778d3831ff1a1b0eafef8e743d7f/backend/internal/ports/outbound.go#L407) · [PR/CI 归约](https://github.com/OrchestratorInc/agent-orchestrator/blob/7919c965293d778d3831ff1a1b0eafef8e743d7f/backend/internal/adapters/scm/github/doc.go#L40) · [会话消息](https://github.com/OrchestratorInc/agent-orchestrator/blob/7919c965293d778d3831ff1a1b0eafef8e743d7f/backend/internal/ports/chat.go#L484) |
| Kandev | executor 拥有任务工作区。插件通过宿主 API、子进程或 UI 接入，已发布的 `@kdlbs/plugin-sdk` 带 Kandev 宿主契约。主仓和 SDK 标注 AGPL，Bitbucket 示例插件标注 MIT | 如果采用 Kandev 界面与执行模型，可以开发它的插件；继续使用协枢宿主时，可参考它如何把分支 push、PR、review 与 CI 串起来。分发时按采用的实际组件核对许可。[Executor](https://github.com/kdlbs/kandev/blob/9c169e5d22a09772c2890f2eec0c9d445113620c/docs/public/executors.md#L6) · [插件宿主](https://github.com/kdlbs/kandev/blob/9c169e5d22a09772c2890f2eec0c9d445113620c/docs/public/plugins-authoring.md#L124) · [Bitbucket 插件](https://github.com/kdlbs/kandev-plugin-bitbucket/blob/24a2c34762a2abecc687b72d002b1b6dee18c598/README.md#L3) |
| Temporal | Server 采用 MIT 许可，TS SDK 有持久消息、条件等待、Activity 重试、定向 Worker、版本化和重放的现成实现。有自己的服务和运维成本 | 作为正式交付唯一的流程引擎。完整 AO/Kandev 适配如果也能自主推进同一任务，应在独立任务上评估，由其中一方拥有该任务的派发和反馈循环。[许可](https://github.com/temporalio/temporal/blob/main/LICENSE) · [官方 TS 样例](https://github.com/temporalio/samples-typescript/tree/f2c095d8ca5437d1a74148f2deef030341478be1) |
| Restate | TypeScript SDK 为 MIT，所查服务端版本为 BSL 1.1，额外授权对公开托管 Restate 平台服务有限制。`ctx.run` 记录步骤结果，具备重试和终止策略 | 若服务端许可和部署形态合适，可拿同一套失败场景与 Temporal 对测。要求整个引擎采用宽松开源许可时，Temporal 更贴近要求。[持久步骤](https://docs.restate.dev/develop/ts/durable-steps) · [SDK](https://github.com/restatedev/sdk-typescript) · [Server 许可](https://github.com/restatedev/restate/blob/main/LICENSE) |
| DBOS TypeScript | MIT；工作流库利用 PostgreSQL 持久化，部署边界与独立 Temporal Service 不同 | 若已有运维良好的 PostgreSQL，且团队希望少运营一套服务，可优先做同题对测。要验证本地 Orca 主机离线后的任务路由、去重与升级恢复。[实现与部署模型](https://github.com/dbos-inc/dbos-transact-ts) |

LangGraph 适合在一个 agent 工作单元内实现有分支的推理。若选 Temporal 持有交付实例，则 LangGraph 的 checkpoint 只覆盖该单元的内部上下文。现有 Superagent/Autoloop 也按照这一原则处理；整包接管的任务有独立 scope，不能与 v2 同时派发或重投。[LangGraph 的 thread 和 checkpoint](https://docs.langchain.com/oss/javascript/langgraph/thinking-in-langgraph) · [仓库已有后端对照](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/architecture/plugin-design.md#三种执行控制路线逐个运行互斥)

## 本次实际验证

在仓库外的临时目录运行 Node 24.19.0、Temporal TS SDK 1.26.0、CLI 1.10.1 所带 Server 1.32.2。服务监听本机临时端口，历史保存在临时 SQLite 文件。正式外部服务由一个支持唯一操作键的模拟 PR 目标代替。

1. 创建主题。第一次 Activity 在模拟目标端写入 PR 后主动抛错，模拟“写入成功、回执丢失”。第二次 Activity 使用同一操作键。
2. 流程进入等待后强制结束 Worker。向仍在线的 Temporal 服务依次发送一条旧代际回报、两条相同的有效回报和一条结束信号，四条均获服务端接收。
3. 正常停止并使用原历史库重启 Temporal 服务，启动新的 Worker，以原 Workflow ID 取结果。
4. 实测 Activity 执行 **2 次**，模拟 PR **1 条**。应用处理器拒绝旧代际 **1 条**、识别重复回报 **1 条**、接受有效回报 **1 条**，流程完成。模拟目标使用唯一约束，去重来自应用和目标端。这里证明了引擎历史恢复与业务保护可以组合。该实验当时用模拟 PR 验证幂等。后续真实 Orca 与 GitHub 验证见下方第一阶段实施记录；生产数据库故障切换和跨版本重放仍待验证。

## 从现在切到 v2

| 阶段 | 实施范围 | 出口条件 |
|---|---|---|
| ① 提取业务规则，影子对照 | 从 P02/P06/P07/P08/P10 提取当前仍需要的 AC、候选和授权规则；把旧记录归一化后回放。P1/P2 使用已有 r004、r007 轨迹。影子模式只计算下一步 | 拒绝后等到新修订、旧角色/代际不能接管、未授权动作无法执行。每一处新旧差异可解释 |
| ② 一条真实单 PR | 新主题只归 v2。一个 Orca 工作区和执行者，完成提交→建 PR→CI 失败→回同一任务修复→人工批准新 SHA→受门禁合并。先用独立试验仓库，部署、生效另验 | 断线重连、重复 webhook、漏 webhook、旧 SHA 和外部写成功后响应丢失均可复验。最终只有一棵授权工作树、一个预期 PR、一条有效合并 |
| ③ 扩大到多切片 | 增加独立工作树与切片 Workflow，验证两个并发 worker、一个迟到回报和一次 lead 更换；同一工作区写锁由资源端排他。DSH 工作台显示各切片及可信证据 | 一个 worker 结束不误关整个主题；失联期间保留工作树；旧代际回报不覆盖新结果；人能在重启后解释下一步为什么可做 |
| ④ 切换与退役 | 新任务由入口按主题登记选择 v1 或 v2。旧主题在原执行器排空；回滚仅切新主题路由。在途切换需显式转移原决定、候选、外部身份、未决操作和唯一写入权 | 先退役已迁任务上的手写 park/定时复查，再退役 v1 推进入口。P09/P11 的资料研究、P12 的只读工作台独立接入。此阶段继续复用 Orca |

**P1 的验收指标**是用户拒绝某版计划后，定时器和自动重派数保持为零；同一主题提交新修订或新决定后仍能继续。业务取消则进入真正的关闭状态。**P2 的验收指标**是协调者的历史摘要、旧会话身份或旧派发代际即使重投也无法授权新动作，合格 lead 能取得当前版本并接管。保留证据摘要用于绑定被批准的内容。流程版本比较、身份认证和外部资源写入前置条件必须同时成立。[现有 P1/P2 演练记录](single-pr-pilot.md#旧演练的影子对照) · [工作区占用实现](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-executions/src/writer-claims.mjs)

**建议先投入阶段 ①–② 的单 PR 试点。**若保留 Orca 身份、候选级门禁和人工决定仍是产品要求，先用上述组合跑通真实单 PR。若现成产品可以按相同验收表完整通过，则采用整套产品并仅开发协枢门禁扩展。两条路径用同一组故障和交付证据作决定。

### 第一阶段实施记录

单 PR 试点已在独立私有仓库跑通同一执行会话的 H1 红灯反馈与 H2 修复。工作区活动、可信检查回读和服务端 SHA 前置条件由试点适配器负责，候选及授权规则并入 delivery-flow 普通模块。r004、r007 由只读命令回放。执行版本、验收证据、运行入口与合并办理情况见[单 PR 试点记录](single-pr-pilot.md)。
