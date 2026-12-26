# 协枢 v2

协枢 V2 帮助仓库维护者把交给编码 agent 的任务推进到可核验的 PR。执行者在绑定的工作树提交候选，维护者能看到正在等待什么、哪次检查覆盖哪个提交，并决定是否合并这个 SHA。

三端 Agent Hook 与流程、治理、质量技能通过[用户级注入](docs/how-to/project-onboarding.md#受管项目注入)集中管理。项目保留独立策略和 Git 钩子。CLI、工作台和守护进程默认共用 `~/.local/state/xieshu/projects/registry.sqlite`。

从工作台的[新任务](docs/how-to/workbenches.md#新任务与规划稿)输入一句需求，就能在建立 Issue 之前找回主会话、讨论和历次方案。输入已关联的工单编号（如 `#123`）或 GitHub Issue 链接可以回到原任务。只输入工单会打开对应记录，带上明确问题可以继续问原主 Agent。可在原会话把一段规划整理成[实施 Spec 预览](docs/how-to/workbenches.md#实施-spec-预览)，从分层目录跳到章节或验收项，逐项回看依据和差异。再从同一份 Spec [预览立项](docs/how-to/workbenches.md#立项预览)，核对工单正文、前置依赖和验收分工。在原任务核对清单后可[发布 GitHub 工单](docs/how-to/workbenches.md#发布-github-工单)，查看回执和关系差异。发布、定稿与开工分别授权。

## 项目目标与边界

协枢用[任务卡](docs/agents/task-card.md)固定目标、边界和可验证的结果。Agent 自主选择探索顺序、工具、分工与实现路径。已有信息足够时可以直接成稿或按授权开工。发现影响目标、边界或验收的反例时，把证据和待决定的取舍交给维护者。

**首个交付单元是一个任务、一个绑定的 Orca 执行会话和一个 PR。** 从可信项目清单和工作区回执出发，发现候选、发布 PR、回读 CI。普通工单和候选委托可以跨目录修改关联文件，按实际差异验收。发布前仍检查平台保护路径和容器明确拒绝的路径。红灯时把失败证据送回原会话，绿灯时等待对该候选的人工批准，合并后向 GitHub 回读结果。守护进程[启动恢复与级联取消](docs/reference/architecture-delivery-flow.md#工单控制进程)覆盖列表分页之外的任务。工作流恢复后须能解释最后一个已确认动作。外部写入结果不明时保留原操作供核对。

| 范围 | 验收时要能回答的问题 |
|---|---|
| 真实交付 | 哪个任务、工作区和会话产生了这个候选？哪项检查覆盖它？谁批准了哪个 PR 的哪个 SHA？托管端最后确认了什么？ |
| 产品迭代 | 用同一组场景运行两个已提交的产品版本，模式层、领域层或引擎层的哪一步最先不同？人和 agent 能否从同一记录核对输入、判断、输出与事件号？ |
| 工作台 | [事件流与待我处理](docs/how-to/workbenches.md#项目工作台)汇总授权仓库的任务、消息、审批和处理回执。可直接答复原问题，从决定进入对应任务核对候选再批准。[多端接口](docs/reference/workbench-activity.md)用快照、分页和 SSE 接续。项目维护与平台配置按需打开。 |

本仓维护 V2 产品和试验插件。真实 GitHub 副作用的验收使用明确选定的目标仓库。独立试点在 [xieshu-v2-pilot](https://github.com/wug7077-boop/xieshu-v2-pilot)。V1 的业务规则、反例和试验归档供历史回读。S12 已覆盖本机同一工作树的写入排他。多任务协作可用[父子任务](docs/how-to/delivery-cli.md#多任务协作)按需分工。当前单 PR 的交付终点是托管端确认合入，部署与业务生效各需另取环境证据。使用 [部署流程](docs/how-to/delivery-cli.md#生产发布裁决与回滚)时，批准须匹配目标环境。部署与回滚回执丢失时只按原操作键核对。回滚前须确认版本归属，回滚后须核实恢复版本并通过健康检查。[组件职责与编排路径](docs/reference/architecture.md#组件职责与编排路径) · [失败后怎样恢复](docs/reference/architecture.md#外部操作的裁决与恢复)

[多任务协作](docs/how-to/delivery-cli.md#调查审批子任务与取消)限定在父任务仓库。调查审批绑定草稿版本和实际简报，子任务由内核汇聚。派发和返修共用并发名额，阻塞原因可在父任务中查看。取消时要等原会话结束并确认写锁已释放，才能让下一位写者进入同一工作树。

同一封唤醒邮件里的待办可分时告警。[手动补发](docs/how-to/operator-communication-operations.md)只处理所选告警中尚未认领的待办，并按各项原有时限重新计时。工作区绑定不一致时，可通过待办状态查看暂停投递的原因。

使用 `xieshu daemon` 启动统一控制端，使用[多任务协作](docs/how-to/delivery-cli.md#多任务协作)拆分父任务。文档治理位于仓库治理中心。[兼容范围与退出条件](docs/reference/architecture.md#兼容范围与退出条件)

## 方案与进度

- [按时机规划门禁](docs/how-to/project-onboarding.md#按时机规划门禁)在 `dsh-tunnel-view` 观察档试点。治理中心可切换本机验收、PR 与批准后重测、合并队列，逐项核对范围、前置和实际回执。
- 父任务通过 [多任务协作](docs/how-to/delivery-cli.md#多任务协作) 汇聚子任务。使用 `xieshu run show <runId>` 回读，再向 GitHub 核对 PR 与完整合并 SHA。任务对话保留历史记录，合并批准、审查风险裁决和故障恢复统一在编排看板或 `xieshu run resolve` 办理。
- 新会话从[仓库协作约定](AGENTS.md)开始。设计插件时参照[DSH 开发架构](docs/reference/dsh-plugins.md)。
- [ADR-0004](docs/adr/0004-micro-orchestrator-kernel.md)记录单守护进程 `xieshu-daemon`、6 原语微编排内核、4 类可插拔 Flow 与零 Temporal 架构重构；[ADR-0001](docs/adr/0001-thin-kernel-event-bus-spi.md)与[ADR-0002](docs/adr/0002-retire-v1-delivery-engine.md)记录早期事件总线与 V1 退场边界。
- [技术栈与架构约束](docs/reference/architecture.md#技术栈与架构约束)规定运行环境、三层职责、模块依赖门禁与专题索引。
- [三层重设计原提案](docs/history/redesign-proposal.md)、[首个单 PR 试点](docs/history/single-pr-pilot.md)、[流程调试模块评估](docs/history/flow-debug-assessment.md)与[V1 业务规则对照](docs/history/v1-reusable-rules.md)归档早期选型与迁移证据。

## 开发与验证

Node.js 24（零 Temporal 外部依赖）。运行 `npm ci --ignore-scripts`、`npm run check:gates`（串行执行 `check:architecture`、`check:arch-docs`、禁 `.only` 卫生、锁文件完整性、静态 JS/TS 语法与零依赖代码治理验真并产出 `.xieshu/reports/gate-report.json`）、`npm test`、`npm run test:integration` 与 `npm run experiment`。代码治理契约登记在 [docs/code-governance.json](docs/code-governance.json)。纯领域规则与微编排内核位于 `src/domain`，`xieshu-daemon` 调度器与 4 类可插拔流程（`single-pr-delivery`、`parent-multi-agent`、`clarification`、`deploy-verify`）位于 `src/control/orchestrator`，GitHub 副作用由 `src/github` 实现，统一 CLI 入口为 `bin/xieshu.mjs`（`xieshu daemon` / `xieshu run` / `xieshu task`）。组件拓扑与实时代码事实见自动生成并经漂移门禁校验的[协枢组件架构](docs/explanation/design/协枢组件架构.html)。

真实试点的原始运行、工作区绑定和人工决定保存在操作员本机。首版基线源自[旧仓固定提交](https://github.com/wug7077-boop/dsh-xieshu/commit/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595)，试点候选审批后由 GitHub 按完整 SHA 合并（[试点 PR](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)）。

在已登记的协枢仓库运行 `xieshu governance run-gates --timing local-ci` 可按[执行计划](docs/gate-plan.json)一次完成静态检查、全量单测与集成回归，用 `xieshu governance verify` 核验本轮回执。在[治理中心](docs/how-to/workbenches.md#多仓治理中心)查看项目生命周期和接入结构目录。

### 交付验证

`xieshu daemon` 默认通过本机 Orca 与 GitHub 办理已登记项目的单 PR 工单。首轮 CI 与合并前重测都必须明确通过。未安排恢复的步骤失败会终止 Run。外部写入回执不明时，只回读原操作。[开工与查看结果](docs/how-to/delivery-cli.md#从已有-github-issue-开工)

受管单 PR 在发布前使用独立只读工作树，按[冻结工单和完整候选 SHA](docs/reference/architecture-delivery-flow.md#按候选验收)逐项审查。只有全项有据通过且没有阻塞发现，才能记为独立审查通过。[审查协议故障](docs/how-to/delivery-cli.md#处理审查协议故障)只能重新派审或取消交付。只有有效报告中的阻塞项达到停损条件，才能裁决是否接受风险。接受风险仍需通过 CI 并另行批准合并。

| 何时 | 协枢产品仓实际执行 | 通过条件 |
| --- | --- | --- |
| PR 创建、恢复或候选更新 | 在候选与目标分支的合并快照上经前置 `check:gates` 静态门禁与计划分流，多 runner 并行分片执行全量单测并按变更路径并行跑对应集成（纯文档、设计快照及静态隔离的工作台/单测/非交付集成模块跳过集成，其他改动按矩阵并行跑完整集成），最后由单一 `delivery-checks` 门禁校验全部上游结果、执行零依赖代码治理静态验真并上传 `delivery-verification-*` 与 `gate-report-*` 回执 | 指定 job 成功，回执对应当前候选、目标分支和实际检出的提交 |
| 操作员批准合并 | 请求 GitHub 重新执行同一 Actions run。新一轮即使只改文档也跑完整集成 | 等到原 run 的下一次 attempt 通过，合并前再次回读版本、批准和结果 |
| 仓库使用 GitHub 合并队列 | 收到 `merge_group` 后对队列实际组合提交跑全量单测和完整集成 | GitHub 按队列的必需检查办理合入 |

运行摘要和 artifact 记录所测版本、所选套件和结果。重测时 CI 不再依赖可能滞后的 `refs/pull/<PR>/merge`，而是在 runner 内显式拉取远端当前目标分支与已批准的固定候选提交并本地合并（遇到合并冲突直接失败），再执行完整检查，允许目标分支在首验后前进。如果目标在重测后再次前进，过期结果会阻止合入，需要按当前版本重新验证。新的真实任务使用此流程，已启动的旧 Run 按登记时的行为续办。按验收项从实际入口取证的要求见[任务卡](docs/agents/task-card.md#候选逐项验收)。本地多轮局部返修可按[本地验证分层](docs/agents/task-card.md#本地验证分层)执行分层验证并说明跳过项，但绝不替代或放松托管端 PR CI、批准后重测与合并队列门禁。

托管端部署时，控制端凭据需有当前仓库 Actions 写权限。已有自定义 CI 的仓库应让指定 job 在测试成功后上传回执，维护者审核并合入 CI 后，从 `doctor` 的接入检查取得目标文件的 `workflowBlob`，用真实开放 PR 运行 `npm run project -- verify <仓库> <PR> <完整候选 SHA> --workflow-blob <已审核的 blob SHA>`。相同版本的 workflow 和该 PR 的回执均通过核对后才会更新登记。回执名称为 `delivery-verification-<run_id>-<run_attempt>-<候选SHA>-<目标SHA>-<实际检出SHA>`，目标与实测 SHA 来自本次实际检出的合并快照。PR 合并快照的两个父提交依次为目标和候选；重跑（`run_attempt > 1`）应在 runner 内显式拉取当前目标分支与固定候选提交，基于最新目标分支生成本地合并提交（`HEAD^1` 为最新目标分支、`HEAD^2` 为候选，冲突即失败），再执行项目完整测试。控制端始终以目标分支实时提交（`GET branches/<base>`）核对回执目标 SHA；重测本地合并提交不在远端时，在其余强约束与远端目标/候选提交均核对通过后放行，若该提交存在于远端则仍校验其双父提交。协枢生成的 Node 接入模板自带此步骤。[本仓工作流](.github/workflows/check.yml)

GitHub 的直接合并 API 只接收候选 SHA。要在托管端也挡住最后一次回读之后的并发主线更新，目标分支需要把指定检查设为必需，并要求分支更新到最新。使用合并队列的仓库由队列办理合入。[GitHub 分支保护](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [GitHub 合并队列](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)

## 操作指南与工作台入口

执行策略使用全局、项目和容器三级配置，[Agent 角色配置](docs/how-to/workbenches.md#agent-配置)分别管理默认值、多 Agent 协调、单工单实施、审查、调查和观察者的 Agent、模型与强度。工作台提供「项目配置」「Agent 管理」「工作树」和「调查研究」。新登记库直接采用现行 Schema。已切权并完成验收的宿主库可在升级后，经维护者单独批准退役冻结旧表。[配置退役决策](docs/adr/0003-retire-flow-plugins-for-container-config.md)

| 任务 | 指南入口 |
|---|---|
| 单 PR 自动交付、工作树交接、多任务协作与迭代试验 | [交付 CLI 与迭代试验操作指南](docs/how-to/delivery-cli.md) |
| 基础项目与单 PR 项目接入、巡检、工单准入、暂停/卸载、容器配置、登记库退役、受管注入与文档治理 | [项目接入、注入与文档治理操作指南](docs/how-to/project-onboarding.md) |
| [治理中心门禁执行图](docs/how-to/workbenches.md#多仓治理中心)、试验可视化与真实交付、工作树盘点、门禁诊断、任务对话、Agent 配置与观察者工作台 | [工作台使用与运维指南](docs/how-to/workbenches.md) |
| 工作台与主会话并行收发、调查审批、委托、Worker 报告与运行告警、独立审查、自动续办、IM 连接器与排障 | [任务对话操作指南](docs/how-to/operator-communication.md) · [派审 Run 创建回执核对](docs/how-to/operator-communication-delegation.md#后台派工的-orca-协调终端) |
| 需求澄清 A 与 A→B 调查 | [需求澄清操作指南](docs/how-to/requirement-clarification.md) |
| 资料落点与文档治理总图 | [资料落点与维护规则](docs/document-governance.md) |
| 跨项目质量接入与复测建议 | [协枢自身采集](docs/how-to/quality-sync.md#协枢自身采集) · [受管名册与持续巡检](docs/how-to/quality-sync.md#从受管名册生成接入配置) · [常驻巡检服务](docs/how-to/quality-sync.md#配置常驻巡检) · [巡检整改与 Agent 编排](docs/how-to/quality-remediation.md) · [真实项目验收](docs/reference/quality-remediation-spec.md#225-真实项目验收) · [试点保护基线](docs/how-to/quality-onboarding.md#协枢试点仓的保护基线) · [存量技术回归](docs/how-to/quality-onboarding.md#协枢存量回归) · [CLI、MCP 与项目接入 Skill](docs/how-to/quality-onboarding.md) · [历史修复及保护复核](docs/how-to/quality-review.md) · [设计说明](docs/explanation/design/quality-center.md) · [测试中心实施 Spec](docs/reference/quality-center-spec.md) |
| [多项目持续核对与 CI 取证](docs/how-to/quality-onboarding.md#多项目持续核对)、[远程主线与轮次分类](docs/how-to/quality-center.md#远程主线与轮次分类)、[按 Issue 跟踪开发测试与主线复核](docs/how-to/quality-center.md#按-issue-跟踪开发测试候选差异与主线复核)、[测试中心与治理中心互查](docs/how-to/quality-center.md#两个中心互查)、业务功能保护与退化定位、历史缺陷与回归用例、功能树与组件矩阵、自动登记与持续巡检、接口与装配、跨项目整改 | [生成快照与使用测试中心](docs/how-to/quality-center.md) · [双项目采集](docs/how-to/quality-pilot.md) · [独立保护基线试验](docs/how-to/quality-baseline.md) |
