# 项目协调 Agent 与 Issue 团队协作

方案草稿，2026-11-28。讨论范围为四个 DSH 功能块各自交付的结果、谁有权决定，以及哪些上游材料可以复用。原型、技术实现和上线安排留待各切片定稿。现状以 [协枢主线 8ffff08](https://github.com/wug7077-boop/xieshu-v2/tree/8ffff08a1b53a706541f47352433a74c12213778) 为基准。

总任务为[协枢 #105](https://github.com/wug7077-boop/xieshu-v2/issues/105)。下表链接原生子工单，交付依赖同步登记于 GitHub。

## 要达到的目标

维护者在 4328 看得到整个项目的优先级、负责人、资源和阻塞，沿任一 Issue 可找到负责澄清和交付的主 Agent。项目协调者可以换会话，工单团队可以解散。后来的负责人仍查得到决定的原因、交付证据和未结事项。工作台管控开启时从工作台交互，停用时沿对应主会话办理。[既有任务对话](../../docs/how-to/operator-communication.md)

## 谁对什么负责

| 角色 | 决定权 | 交付责任 |
| --- | --- | --- |
| 项目协调 Agent | 在维护者授权内排跨单优先级，指派工单负责人，分配名额与共享环境，解决跨单冲突 | 向用户说明项目进度，依据工单回执维护项目记录，能向下一任协调者交接 |
| Issue 主 Agent | 澄清本单目标与验收条件，在分到的资源内派 Worker，决定怎样验证、比较候选和返工 | 是该 Issue 的用户联系人，整合结果，办到约定的交付终点。扩大范围、争用其他工单资源时交给项目层取舍 |
| Worker 与 Reviewer | Worker 承接有边界的工作。Reviewer 针对指定候选独立审查，给出能核实的发现 | 向本单主 Agent 交卷。成果被接收且在途操作已核清后可以退出。合并、部署分别以原业务回执为准 |
| 可选观察者 | 只读巡检工单状态、运行事实与业务回执 | 报告异常、证据及联系人。常规结项沿既有验收和审批办理 |

例如两张工单争用唯一的验证环境，项目协调者决定先给谁。获得环境的 Issue 主 Agent 决定检验哪个候选、交给谁做。若本单已经有两个候选名额，在额度内安排第二个候选由本单主 Agent 决定。

## 四个 DSH 插件切片

每块均能单独装卸和验收，在 4328 组合使用。DSH 负责入口、呈现和获授权操作的转交。项目或工单的事实、授权和外部写入由原控制端、Orca 与 Temporal 交付流程持有。停用一个页面时，在办事项及已生效的决定仍可接续。切片的依赖表示交付先后，各页面按需装配。[DSH 插件边界](../../docs/reference/dsh-plugins.md#新能力放在哪里) · [交付与观察边界](../../docs/reference/architecture.md#模块依赖约束)

| 切片 | 独立价值与职责边界 | 可观察的完成结果 | 前置切片 |
| --- | --- | --- | --- |
| [S1 · #106](https://github.com/wug7077-boop/xieshu-v2/issues/106) 项目调度 | 面向整个项目安排优先级、指派负责人和调配共享资源。工单内如何办理由 S2 负责 | 两张工单争同一资源时能查到占用者、等待原因和责任人。协调会话恢复后可继续处理原决定 | 可独立先行 |
| [S2 · #107](https://github.com/wug7077-boop/xieshu-v2/issues/107) 工单团队 | 主 Agent 按本单额度派工、收报告、组织审查并对用户交付。团队入口与已有任务对话相联 | 同一 Issue 可比较两个候选，重复派工不会新增重复承办。Worker 自报交卷、业务验收与资源回收各自可查。用户由原主会话得到答复 | S1 提供归属和资源边界 |
| [S3 · #108](https://github.com/wug7077-boop/xieshu-v2/issues/108) 项目记忆与交接 | 维护经确认且跨工单有用的依赖、决策和经验。用户原话、尝试、PR、CI 和部署回执由原工单留存 | 团队退出或更换协调会话后，下一任能接回未结工作，循来源查到当时依据及已被替代的决定 | S2 提供工单交接结果 |
| [S4 · #109](https://github.com/wug7077-boop/xieshu-v2/issues/109) 只读项目观察 | 可选巡检，识别失联以及交付声明与所需回执不一致。工单 Reviewer 的候选审查归 S2 | 提示可追溯到来源与负责人。启停观察者不改变派工、绑定、审批、已读或结项事实 | S2 提供团队和交付事实，可与 S3 并行 |

跨插件使用可独立调用的控制端 HTTP 能力。各插件装配、卸载和恢复时，其入口、导航和原记录均可核对。接口路径、包名、存储、资源缺省值和巡检阈值由后续实施评估。四张子工单分批交付，整体由父工单核对。

## 指定复用的三项上游材料

核对对象为 Agent Orchestrator 提交 `224d5f4d9ed2765825e65bb32df7b01fdf384a5d`。下表区分已取得的证据与协枢接入时仍须验证的部分。[上游复用调研](../../docs/explanation/research/project-and-issue-agent-responsibilities.md#上游角色材料的复用边界)

| 上游材料 | 负责切片及目标 | 当前证据与适用边界 |
| --- | --- | --- |
| 派工规则 | S1 采用派工前查重、先核对在办任务。S2 保有本单额度内的派工权 | 已核源码。可摘用查重准则。上游默认由项目协调者增派 Worker，要求普通 Worker 避免自行派子代理，这条与协枢的 Issue 带队目标不相容。AO 原生命令依赖其宿主，协枢侧行为待验证。[协调者规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L257-L275) · [Worker 增援规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350) |
| Worker 报告格式 | S2 复用阶段进展 `checkpoint`、待输入 `needs_input`、受阻 `stuck`、已交卷 `done` 及产物引用 | 上游两份报告结构已用 6 个离线样例核对。带状态的报告还有业务校验。协枢内投递和归属仍待验证。`done` 只表达 Worker 自报交卷。[报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818) · [内容校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213) |
| Reviewer 审查准则 | S2 复用对改动位置、触发条件、实际影响与反证的核查。结论归原候选 | 已定位上游准则，尚待协枢的候选审查验证。Reviewer 的判断与维护者批准、观察者巡检各有边界。[审查准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L98-L104) |

S3、S4 读取已有回执，三项材料的复用验证由表内责任切片承担。验证不可用或只能部分复用时，在对应子工单记录上游版本与条目、预期、实测或源码证据、影响和可用范围，并在父工单汇总。尚未经协枢场景验证的材料标为待验证。提出替代做法时另记取舍，使维护者能分辨原样复用、适配和替代。[上游许可证](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/LICENSE)

## 整体验收目标

两张同项目工单争用资源，其中一单在额度内带队交付，另一单能接着办理。到达本单约定终点后，主 Agent 核清在途操作、接收或交接成果，团队退出、名额归还。新协调者能说明整个项目的状态并追到证据。可选观察者的提示与维护者的正式决定分别可查。产品功能、合并与 4328 部署分别取证。
