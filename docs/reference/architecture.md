# 三层职责和迁移边界

本页维护 V2 架构约定与可复用的 V1 规则。职责或实现边界改变时，随代码更新对应条目。平台化决策与分层取舍见 [ADR-0001](../adr/0001-thin-kernel-event-bus-spi.md) 和[配套设计](../explanation/design/thin-kernel-event-bus-spi.md)。早期选型依据见[重设计原提案](../history/redesign-proposal.md)。

## 技术栈与架构约束

V2 的交付路径采用 **Orca 执行会话、独立领域模块、Temporal Workflow 与 Activity**。**DSH 与 Cordis** 为需要宿主的能力装配插件。新增能力按下表确定归属，同一任务由一个 Workflow 推进。

运行环境采用 Node.js 和 npm workspaces。CLI、适配器及领域模块使用 JavaScript ES 模块，Workflow 使用 TypeScript 和 Temporal TypeScript SDK。根包要求 Node.js 24 及以上，工作台插件要求 24.9 及以上。依赖版本以包清单和锁文件为准，DSH 宿主兼容版本以插件包的 `engines.dsh` 和 peer 依赖为准。[根包清单](../../package.json) · [依赖锁](../../package-lock.json) · [工作台插件清单](../../packages/experiment-workbench/package.json)

| 层 | 谁持有事实 | 协枢的职责 |
|---|---|---|
| 模式 | Orca 持有工作树、结构化会话及消息投递回执 | 任务绑定一个工作树和一个会话。从原会话读取候选，将失败候选及检查证据送回同一会话 |
| 领域 | Git、GitHub Actions、人工决定和可信检查分别持有外部事实 | 领域模块根据显式输入判断业务动作。合并授权必须匹配仓库、PR 和完整候选 SHA，候选变化时重新核对检查与批准 |
| 引擎 | Temporal 持有 Workflow 历史、运行阶段、等待与恢复 | Workflow 根据领域判断推进任务。Activity 及其适配器执行外部读写。写入回执不明时，沿原操作键核对 |

选型优先复用满足验收条件的已有组件。许可证随上游来源记录，候选范围包括 Apache-2.0 及其他许可证的实现。

当前复用 Orca，首个实际任务确需脱离 Orca 运行时再评估 ACP。产品仓库维护一套构建和 CI。v1 继续服务已有任务，本仓库独立发布；每个任务只有一个控制写入的工作流。

每次合并均以仓库、PR 和候选对应的人工决定为准。运行 `npm test` 会重放脱敏的 78 事件历史，验证既有工作流的兼容性。[回归测试](../../test/replay-history.test.mjs) · [首轮验收记录](../history/single-pr-pilot.md)

## 三层怎样协作

| 接缝 | 交付约定 |
|---|---|
| 任务上下文进入会话 | 简报提供任务 ID 和候选回报格式。控制端从项目清单和 Orca 回执固定仓库、工作树与会话；适配器回读原生身份、分支和 HEAD。 |
| 以已有 GitHub Issue 开工 | 控制端核对项目清单与开放工单。每个仓库和编号对应一个 Temporal 工单登记。登记 Workflow 先保存 Orca 操作标记和起始 SHA，再调度一次工作树创建。回执不明时通过原生操作或唯一匹配的树、会话与创建基准核对。绑定确认后启动原有单 PR 子 Workflow，父登记跟随它到终态。 |
| 普通工单委托 | 独立沟通控制端鉴权后向原工单登记 Run 发出派工 Update，Activity 核对已绑定主会话和开工授权，在同一登记库保存本单委托及候选数量决定。单笔委托经 Orca 独立树和原生 Worker 办理，建树意图和工作树写入权分别限制各自的外部写入。回执不明时读取原操作标记、任务、派发和承办会话。调查、测试、候选 A/B 和受托审查共用此入口。双候选扩展负责本轮计划及证据，交付仍由原流程核对。 [派工入口和验收](../how-to/operator-communication.md#普通工单委托) |
| 普通工单双候选 | 用户明确选双后，仓级 `dual-candidate` 插件在原登记 Activity 中固定 A、B 计划、同一基线和验收目标。各候选沿原单笔委托记录操作键、工作树和 Orca 回执，原报告用于归集状态及产物。停用只约束新计划。在途计划保存在原轮次，回读和接续沿原决定。主 Agent 经同一 Activity 交回所选 SHA 与来源，审查与发布走既有入口。 [双候选入口和验收](../how-to/operator-communication.md#双候选轮次) |
| 普通工单 Worker 报告 | 沟通控制端只读核对 Orca Run 收件箱和已确认的原委托，并按报告身份在事项线程中幂等记录。原主 Agent 单独核收并经当前用户入口办理需要用户决定、原交付承诺受影响和整单可交付三种通知。产物按委托回读，原交付 Workflow 继续持有发布、批准和合并的业务状态。 [收件与处置](../how-to/operator-communication.md#worker-报告与主-agent-核收) |
| 普通工单候选独立审查 | 子 Workflow 读到受管交付会话的有效交卷后，按完整 SHA 等待审查，向原登记 Run 请求派审或核收。首次派审时，登记 Run 重读原交卷和工作树，固定本次候选和当时生效的审查配置，再经原委托派发。审查简报要求独立审查者对照本次 diff 核对活文档（`README.md`、`docs/how-to/`、`docs/reference/` 等）是否随对外用法、模块职责、插件边界或架构约束的变化同步，并把 `.scratch/`、`docs/history/` 的历史过程快照排除在外。控制服务沿经 Orca 校验的实际调用会话发起派工，委托绑定工单主会话和交卷 SHA。回执不明时沿原操作核对。控制端从独立审查的收件箱按原 Run、Task、Dispatch、会话和 SHA 验证结构化结论后落库，原主会话可回读正文。每个新交卷 SHA 各自审查；同 SHA 的当前完整预派审委托若与配置的 Agent、模型、思维强度、差异基准和路径范围相符，可沿用原委托。暂停时保留待审，恢复后自动续办。初次发布和返修发布都在完整结论确认后进行；已发布的候选沿同一 PR 和 SHA 复核审查回执、CI 及批准，合并写入前再次核对。既有 Workflow 历史沿原 Activity 和分支重放。 [审查入口和验收](../how-to/operator-communication.md#候选独立审查) |
| 工作树上的可写会话 | 在本机 Orca 启动执行会话前，资源适配器在经核对的 Git 共享管理目录用 SQLite 事务取得写入权。原生工作树身份和物理 Git 工作树各自最多有一位持有者。写入权绑定任务、切片、操作和首发简报摘要。先记录启动意图再调用 Orca；重启时只读核对原会话。释放已确认的操作前，回读原会话的位置和工作树上的执行者，按原操作和观察到的状态释放。工作树占用独立于进程、Temporal Worker、DSH profile 和任务状态目录。 |
| 一个父任务并行收集两个候选 | 操作员计划绑定切片、物理工作树、基线和允许的变更路径。父 Workflow 并行调度两个切片，持有每个切片的派发操作、会话和候选。派发 Activity 以登记预留固定的切片配置，通过同一工作树写入权适配器启动会话，候选 Activity 核对原会话、工作树和 Git。切片先完成时父 Workflow 继续等另一切片，收齐后进入待整合。 |
| 以同一工单开两个切片 | 控制端在相同的仓库与工单号登记键上选择双切片模式，确认两份范围互不重叠，固定开放工单内容的摘要及操作员的切片计划。后继发布从已完成的原 Run 取得工单绑定。生成的切片 PR 以普通引用关联父工单，由操作员在整体验收后关闭。 |
| 工单准入与方案版本 | 控制端可只读预览 GitHub 工单及可选的独立方案，预览使用与开工相同的段落校验。受管项目可在本地登记启停，开工预留事务复核所用模式。领域层核对必填段落及切片验收引用，Temporal 保留原任务卡，Orca 简报引用该版本。准入设置只作用于新工单登记，续办从原历史取任务卡与方案位置，交付绑定仍用现有项目摘要。 |
| 工单修订准入与定稿决定 | 流程插件 `issue-revision-admission` 按仓库作用域启停，独立于通用 `issue-policy`。可信控制端为仓库、Issue 与完整任务卡版本保存维护者的定稿决定；首次单树登记在预留前核对当前版本，通过后让登记与首发简报共用同一卡片。未批准、版本漂移或决定绑定不匹配时拒绝新预留并返回差异/回读信息。恢复时优先回读原 Run；查无 Run 时只用预留内的启动快照。试点仓的旧预留缺失快照时，控制端返回待核对，操作员沿原操作键查启动回执。双切片不纳入首期。定稿批准、开工授权、PR 合并批准分别办理。 |
| 单工作树候选证据与重审 | 开工规划将固定任务卡、登记基准和逐项证据约定交给原实施会话。候选读取沿现有末行和完整 HEAD SHA 核对。原会话可用阻塞末行回报冲突证据，由主 Agent 沿原定稿入口提请维护者重审。原登记快照继续固定，待批准时补证据仍引用原候选。 [任务卡约定](../agents/task-card.md) |
| 需求澄清 A 与 A→B | 仓级流程插件 `requirement-clarification` 默认关闭，A 与 A→B 共用一个开关。启用后由用户经 `xieshu-flow` 显式启动：控制端 `clarification start` 把当前主 Agent 会话与主题关联，一会话一个在途主题，不接管其他会话启动的主题。会话 Hook（Claude / Codex 的 `UserPromptSubmit`、Antigravity 的 `PreInvocation`）只读状态库和主题树 `.scratch/<主题>/` 的 Git 状态，只为有当前主题的会话（本会话启动的主题，或主题工作树内的会话）注入角色提示、`grilling` 指引与当前主题，并自动跳过正式交付树、写入占用树、临时冒烟树及受派调查 worker 会话；普通聊天不另开主题。主题是否已保存草稿、主题目录是否有未提交资料（含被忽略的文件，空目录不计）纳入去重指纹：未落盘、有未提交资料时各给一条提醒，已落盘且干净时给出按资料类型归档的收口指引。A 是主题草稿及研究资料的唯一协调写入者；`save` 与 `record` 写盘后在主题树各自完成单文件提交，不夹带暂存区的其他文件，内容与 `HEAD` 相同则跳过，`preview` 冻结草稿时复用该提交；A→B 在独立 Orca 树按固定草稿、代码基准和获准执行方式调查，可复用现有树或由主 Agent 按需创建临时树。调查默认只读。草稿选择宿主权限实跑时，整版预览与决定绑定该模式及范围，首条 Worker 简报按本次批准使用当前宿主已有权限。续办沿冻结的原简报和操作键。批准入口按调查自己的对话绑定选择。全局 `workbench-control` 开启且主题已关联任务对话时，由操作员在所属任务对话的审批卡上批准整版 preview；主题尚未关联对话或开关停用时，在主 Agent 会话确认，由主 Agent 记录并派发。控制端在同一事务核对当前入口、决定 ID 和版本，保存审批来源与时间；从任务对话提交时先核对对话与决定的绑定及当前预览，在同一事务持久化批准、绑定会话的待办和派发操作键。独立沟通服务等待原会话空闲，沿已登记的投递尝试发出 Orca 通知。原会话核对预览固定的原生 Run，再用自己的身份领取并派发。回执关联回原审批事件，「调查详情」只读回查。派发前再次核对固定草稿、调查范围和目标树。边界变化返回 A 修订并重新批准；原操作状态不明时沿同一决定和派发键核对。主题资料交付沿用同一开关。控制端按主题清单登记资料来源和去向，在 SQLite 写事务外只读核对文档 PR、固定引用及读者入口。结项时汇总同版凭据。未指定归档引用时，在写事务外重读已核实的同仓目标引用，写入前校验核对编号，再按主题 HEAD 的可达性和本地唯一副本判断是否留树。既有 A→D/EF/O 流程保持不变。完整操作与恢复见[需求澄清指南](../how-to/requirement-clarification.md)。 |
| 主 Agent 与用户的沟通事件 | 受管项目的新单工作树工单在原登记确认 Orca 派发回执后，先接入任务对话，再启动交付子流程。规划先核对可见线程和会话已获授的事项。由交付会话承接时，登记库在同一事务预留该工单；规划重试沿用预留，其他会话无法抢绑或预授。可信控制端沿规划时确定的归属办理接入，在同一事务内复核绑定、登记事项级 Agent 授权并写入启动事件。启动事件供入口和推进态判断工单已经开工，用户待办投影跳过该事件。线程已绑定原主会话时，交付 Worker 不是该会话，开工提示不要求它访问任务对话：进展、阻塞和结果写入收尾报告，由原主会话或控制端转述；授权不可用时的提示和错误限定一次补核对，不连续重试。接入失败时，原登记等待核对并沿同一派发回执续办。原主会话提交首版草稿也可沿既有机器授权创建绑定。提交前的讨论留在原会话。后续每版草稿、消息、待答问题、答复和关闭原因共用事项事件序列。Issue 与它启动的交付任务共用一条对话，独立任务分别绑定。每条对话只绑定一个主会话，每个主会话同时只承接一个事项。工作台与原主会话各持独立凭据，经独立于工作台宿主的 HTTP + JSON 接口收发。每次写入在事务内核对绑定、主体操作键与用户入口，重试沿原回执，一个请求只受理一次终结结果。草稿修订核对当前版本，可关联原用户事件。扩展用同一线程内的决定键回读原主会话、请求与答复，原主 Agent 决定是否提问。全局 `workbench-control` 决定用户入口，旧入口的新增写入被拒。工单另有事项入口：定稿回执经原会话确认或开工接入之前，普通留言和答复由原会话受理，工作台只办理调查审批卡。`issue-approve` 在原会话运行时核对回执属于本事项、当前生效且与审阅版本一致，在同一事务记下确认并返回直达该事项的工作台链接；回执被取代、版本不符或属于其他事项时不切换，原会话继续受理。答复由原会话在运行或恢复时确认已读并回传结果。交付消息可链接合并或部署的原业务回执，合并等业务动作和批准仍由所属业务域办理。需求澄清的调查在管控开启时由用户从审批卡的专用动作提交：沟通控制端核对当前入口、对话与决定的绑定和当前预览，再交调查控制端登记放行及原会话待办。批准、等待会话、派发和结果作为回执事件关联回原审批事件。固定于正式决定的请求在该决定失效时关闭。完整操作见[任务对话指南](../how-to/operator-communication.md)。 |
| 普通工单的 diff 审查和敏感路径门禁 | 每个新建单工单保留目标、范围和验收条件。登记预留固定敏感路径策略（项目规则与本任务例外）和路径白名单模式，工单与交付 Run 固定同一摘要并回读模式。一般路径模式下首发省略项目通用路径清单，不逐文件核对。提交前 hook 提示命中的敏感路径。Git Activity 在推送前核对实际候选的净 diff 和将发布的提交历史，发现敏感变更时阻断发布并沿原会话反馈。PR 审查负责判断相关性。模式引入前的登记沿用原判断，切片沿用冻结计划的精确允许路径，返修沿用原 PR 与候选祖先绑定。 |
| 普通工单可选路径白名单 | 每个项目在登记内单独保存开关和实际清单，不改项目清单摘要和接入身份。受信任控制端经项目 CLI 或门禁管理页在同一次登记更新中原子保存：每行一个仓库内精确相对文件路径，可以是尚不存在的新文件，复用项目路径校验并去重排序；启用时清单须非空，非法输入不覆盖原配置。未配置的项目以接入清单为初始内容，开关关闭。设置只影响之后登记的新工单：登记预留固定当时的开关和清单，编辑清单、切换开关、返修或重启 Worker 都不改变已登记范围。启用严格白名单的工单在推送前另按固定清单逐文件核对，敏感路径检查照常先执行。 |
| 为已收齐的切片发布 PR | 操作员为一个已完成的收集 Run 明确选择分开或合成。发布父 Workflow `slicePrDelivery` 绑定原 Run 和每个完整候选 SHA。分开时为每个切片启动一个 `deliveryCoreV2`。合成时先在独立工作树生成包含两个切片的整合提交，再把整合 SHA 和报告标识交给一个 `deliveryCoreV2`。每个子交付独立核对 CI、仓库、PR、完整候选 SHA 和人工决定。只有所有子 Run 返回合并回执，父 Run 才返回 `merged`。 |
| 执行者回报候选 | 原会话的最终回报带任务 ID 与完整 SHA。候选读取核对 Orca 工作树身份、仓库、路径、分支与 Git HEAD，并拒绝截断的会话列表、其他活跃会话或指向其他工作树的面板。有面板时，通常要求面板与原会话历史都已完成。若唯一绑定面板仍为 working，可从已完成的原会话历史取证：最后一条记录须为 assistant 消息，末行候选标记须匹配本任务和当前 HEAD。面板关闭时，只读核对同仓 `writer-claims.sqlite` 中已确认的仓库、工作树身份、Git 管理目录键、Workflow 与会话，再从已完成的原会话历史读取末行。反馈投递仍要求有绑定到原工作树的面板。 |
| 发布前等待独立审查 | Workflow 锁定候选的完整 SHA 和报告 ID。观察 Activity 复用控制端审查登记，同时读取本地 Git HEAD。当前 SHA 的独立审查完成且 HEAD 仍与锁定值一致，才进入发布。HEAD 漂移或派审返回 `candidate-changed` 时清除锁定值，重新读取交卷并按最新报告派审。首次派审仍核对原交卷，已派审的结论按原独立审查委托收取。`pre-publish-review-read-v1` 和 `pre-publish-review-candidate-changed-v1` 保留旧历史的候选读取和观察顺序。 |
| 只读验收 | 操作员从现有工单入口用 `--accept read-only` 显式选择只读验收，登记要求已接入项目并登记任务对话，不满足时在建树前拒绝。建树和会话派发完成后不启动交付子 Run；原主会话把逐条验收结论作为一条任务对话消息发出，控制端回读到登记后原主会话的第一条消息即结案，返回该事件序号；工作台把这次回读列为登记 Run 的重点事件，只带该序号。等待回读用带心跳的观察 Activity。派发简报要求不修改文件、不提交、不推送，最终回复不写候选标记，且只读验收不受理派工。默认入口仍是单 PR 交付，须等待有效候选。 |
| 候选与审查的空闲等待 | 候选、审查和 CI 没有变化时，等待放在带心跳的观察 Activity 内：一段最多五分钟，读到与原值不同的结果即返回，整段只向历史写入一组事件，不再按五秒轮询的次数增长。Workflow 收到变化后再做一次一次性读取，并按这次读取的结果判断。观察内读取一旦出错也立即返回，由 Workflow 自己读取：失败照原样记入历史并按原间隔重试，被拒绝的返修候选不会留在观察里无人知晓。活动失去心跳即视为原 Worker 失联，Workflow 立即换一个 Worker 重新观察；始终没有 Worker 接单时按一分钟上限退避。批准和复核请求取消进行中的观察，Workflow 立即继续，不等观察回执（取消可能落在尚未开始的 Activity 上）。观察只做读取，遗留的一段观察不影响结论。换轮尚未启用，等待跨夜的工单每五分钟左右只增加一组事件；上限前的旧历史沿用原五秒轮询。 |
| 失败反馈进入下一轮 | 把失败候选和检查证据定向送回原会话。发送回执不明时，Temporal 保留原反馈参数并等待失败候选 SHA 匹配的核对请求。只读 Orca Activity 核对原会话和持久化的原操作，确认回执后 Workflow 恢复等待返修。新候选进入下一轮后，检查和批准重新按该 SHA 匹配。 |
| 首次发布前的读取受阻 | 首次推送 Activity 在写入前的步骤只读远端：目标分支、同源 PR 列表和远端分支。这些读取失败时远端尚无写入，Activity 以 `InitialReadUnavailable` 说明；同源 PR 被占用、绑定不符、路径门禁或目标分支历史改写仍是确定结论，照原路径处理。Workflow 不立即转入人工核对，留在原 Run 里显示「等待远端读取恢复」，按十秒、二十秒、四十秒退避重试。读取恢复后沿原候选继续，推送和建 PR 各只有一次；三次仍读不到就保留候选报告并返回待核对，原工单据此生成只读核对待办。 |
| 首次推送前主线前移 | 受管单工单在首次推送前（`prCreation === 'not-started'` 且尚未执行推送）若目标分支快进（开工基准是最新目标提交的祖先、候选未包含最新目标提交），`pushInitialCandidate` 先只读核实同源 PR 列表与远端候选分支均为空（读取不完整归 `InitialReadUnavailable` 退避，已有远端对象或历史改写转 `reconciliation-required`），确认零写入后以 `BaseBranchDiverged` 返回原 Run。首次自动派发独立审查前，Workflow 另经 `checkPreReviewBaseDrift`（`pre-review-base-drift-check-v1`）做同规则只读预检：确认零远端写入且主线已快进时直接转入主线同步，避免浪费首轮审查；预检受阻或遇非可恢复冲突时安全回落到既有审查与 `pushInitialCandidate` 严格门禁。Workflow 记录前移历史、拉黑旧 SHA 并向原绑定会话发送同步与复验反馈，不消耗 CI 返修额度，复用带心跳的 `watchCandidate` 进入「等待同步最新主线」（`awaiting-base-sync`）。若发送反馈在创建意图前即确定原会话/面板不可达或失去写权（`FeedbackTargetUnavailable`），直接停在人工核对并保留候选报告，不挂死在反馈回执核对。操作员可通过 `stopBaseSync` Update（或 `delivery stop-base-sync`）停止等待并拒绝迟到回报。原会话在原树同步后回报新 SHA 时，按现行规则重新完成该 SHA 的独立审查（若启用）及完整发布门禁；派发独立审查前在原树核验最新远端基线是开工基准的后代且为新候选的祖先（`review-synced-base-v1`），核验通过时将审查 `diffBaseSha` 对齐至已同步基线，避免差异混入主线前移提交。再由同一 Run 完成首次推送与建 PR。既有历史通过 `patched(...)` 保持可重放。 |
| 首次推送回执 | Temporal 把首次推送和创建 PR 分别记为两个写 Activity，每个最多一次。只要建 PR 活动尚未调度，原 Run 可在只读核对确认受信任远端分支为原候选 SHA 后继续创建。缺少证据时等待，其他 SHA 转人工。创建前重新检查工作树、范围、同源 PR 与远端 ref。创建活动调度后的回执歧义进入下一行的 PR 找回流程。旧历史沿用原发布活动。 |
| 首次建 PR 回执 | GitHub 返回可信编号时，创建 Activity 先把编号返回给 Temporal；后续独立的只读 Activity 始终按该编号取详情并核对原远端 ref。原 Run 保存编号与候选绑定，等待和 Worker 重启后仍核对同一对象。PR 编号未知时，原 Workflow 保留仓库、源与目标分支及候选 SHA。只读 Activity 分页列出同源 PR、按编号取详情，并查远端 Git ref。领域规则核对唯一开放 PR 的归属、流程标记、PR head 和远端分支的完整候选 SHA。证据不足时保持等待，冲突转人工；确认编号后才调度 CI。 |
| 返修候选发布回执 | Workflow 保存原 PR、失败 SHA 和修复 SHA。GitHub 发布 Activity 在已绑定返修写入后回读原 PR。回执不明时，Temporal 在同一 Run 等待操作员核对。只读 Activity 核对受信任仓库、原 PR、远端分支及候选范围。两处都确认修复 SHA 才进入 CI，冲突留证后转人工。 |
| 批准后的 CI 复核 | 已接受的批准 Update 持有仓库、PR、完整 SHA 与决定 ID。读到同一候选的 CI 仍待定，Temporal 用观察 Activity 等待变化后再只读复核。若合并适配器在发送 PUT 前再次读到待定，它向 Workflow 返回明确的写入前结果，也走这条等待路径。CI 失败或候选变化使原批准转人工。 |
| 合并回执不明 | 原 Run 保存已接受的决定 ID、仓库、目标分支、PR 和完整候选 SHA。合并 Activity 禁用自动重试。只有适配器明确报告检查待定且尚未发送 PUT 时，才可在复核通过后再次调度。PUT 回执不明时，通过只读 Activity 核对原 PR。证据不足时保持等待，绑定一致且已合并时以 GitHub 的合并 SHA 完成原批准请求，冲突转人工。 |

这些接缝可沿单 PR 工作流逐步核对。切片派发代际、lead 交接及通用信箱契约的目标设计保存在原提案中。[会话适配器](../../src/agents/orca.mjs) · [单 PR 工作流](../../src/engine/auto-workflow.ts) · [重设计原提案](../history/redesign-proposal.md)

切片子 Run 持有固定版本的门禁清单。它依次执行首次推送、发布、PR 回读、候选验证、人工批准、合并前重测、重测验证和合并。带原切片允许路径的分开发布额外启用一次返修反馈。首轮 CI 失败时，反馈用原门禁操作键发回原工作树的持有会话。反馈阶段即开始观察返修。候选观察核对原会话、写入权、干净工作树、失败 SHA 的祖先关系，以及相对当前目标分支的路径范围。如反馈回执不明时已观察到有效返修，原反馈意图保留原键并停止核对。唯一有效返修更新原 PR，复查 CI 并等待对新 SHA 的批准。固定候选或返修后的候选未通过 CI 时，子 Run 返回 `block-for-human` 裁决。

每个切片子 Run 通过 `deliveryCoreActivities` 将门禁意图和跃迁写入受信任状态目录下的 `<子 Workflow ID>/delivery-core.sqlite`。该库使用 DELETE 日志模式，批准文件与库同目录。原命令按父子 Run 和门禁操作键接回新 `deliveryCoreV2` 切片发布，独立切片发布可以在 4330 未启动时运行。旧 V1 `autoSinglePr` 切片发布已停止接回，其历史由工作台只读回读。

### 合并前重测

新交付绑定在启动输入中固定 `verifyForMerge`。工作流保存当前候选的 Actions run 与 attempt。批准后只请求一次同一 run 的下一轮完整验证。请求回执不明时，观察活动按原 run 与预期 attempt 回读。工作流查询 `state.verification` 区分候选首验与合并前重测。重测（`run_attempt > 1`）时，CI 在 runner 内显式拉取远端最新目标分支和已批准的固定候选提交做本地合并（冲突直接失败）并执行完整检查，不依赖可能滞后的 `refs/pull/<PR>/merge`。GitHub 适配器核对仓库、PR、分支、指定 job、候选及目标分支实时提交（`GET branches/<base>`），不再因滞后的 `pulls/<pr>.base.sha` 误判；首次验证（`attempt === 1`）及远端存在的 `testedSha` 均严格校验远端双父合并提交 `(baseSha, sha)`，重测（`attempt > 1`）在 runner 本地生成的合并提交不在远端时，须在 run、attempt、必需 job、唯一回执及远端目标/候选提交均匹配时才放行，再进入原批准合并入口。托管端的严格分支保护负责读写之间的并发更新。[触发、回执和项目接入](../../README.md#交付验证)

重测 POST 前，GitHub 读取运行身份和初次验证凭据。读取重试用尽后，Activity 返回 `VerificationRerunReadUnavailable`，并记录请求尚未发送。原 Workflow 结束这次批准并转人工核对。只有 POST 已调用且回执不明时，`VerificationRerunUncertain` 才进入原运行下一次 attempt 的只读核对。已经观察到的绑定变化、基线校验失败和明确的 POST 拒绝沿原失败路径处理。

### 分离式门禁 SPI

5.1 提供纯契约和控制端执行器，5.2 在 `deliveryCoreV2` 装配分离式门禁，5.3 将其设为受管普通工单的默认交付核。旧 Workflow 类型和 Activity 名称永久保留注册，既有任务按原历史重放。

`parseGateManifest` 按声明顺序冻结条目的 `timing`、唯一 `id`、`kind`、`implementationVersion` 和 `paramsDigest`，对字段顺序固定的投影计算 `manifestDigest`。阶段执行按 `timing` 选取门禁，先核对固定摘要、实现版本和参数摘要，再按清单顺序逐项推进。适配器按门禁 ID 注册。只读适配器的 `evaluate(context)` 与可选的 `watch(context)` 只读取证据。每项业务裁决携带 `repository`、`pr`、`branch`、`sha`、`baseSha`、`policyDigest`、`evidenceId` 和可选的 `expiresAt`。尚无 PR 时显式传 `null`。任一绑定变化或达到过期时间都会使证据失效。

阶段裁决依次区分 `reconcile-required`（外写效果待核对）、`read-unavailable`（证据无法读取或已失效）、`block-for-human`、`reject-to-author`、`wait` 和 `pass`。合并已知裁决时按此优先级，同级取清单中的首项。执行器在首个非 `pass` 处停止推进，只读查找后续副作用门禁在当前目标与轮次的 `dispatched` 和 `reconcile-required` 记录，并把它们纳入阶段裁决。其余未执行门禁返回 `wait`。`evaluateGateAdmission` 核对固定清单和目标绑定，`evaluateCandidatePublication` 和 `evaluateMergeReadback` 根据调用方提供的远端观察做纯判断。 [纯契约](../../src/platform/contracts/delivery-gates.mjs)

副作用适配器提供单次发送的 `dispatch(operationKey, context)` 和只读的 `reconcile(operationKey, context)`。每个阶段的副作用适配器使用各自稳定的 `provider` 标识。操作键由实例、阶段、`provider`、仓库、PR、分支、候选 SHA、目标基线 SHA、策略摘要和轮次确定。`registry.sqlite` 的 `gate_intents` 以原键保存绑定、状态和回执，支持按实例、阶段及候选 SHA 查找。

1. `ensureIntent` 在短同步 `BEGIN IMMEDIATE` 事务中登记 `intent-recorded`，同键返回原记录。
2. `dispatchOnce` 只允许成功把 `intent-recorded` 改为 `dispatched` 的调用者发出外写。事务提交后才调用适配器。`applied` 与可序列化回执形成 `confirmed`，明确的 `rejected` 形成 `failed`，其余回执不明或传输异常进入 `reconcile-required`。
3. `reconcileByOriginalKey` 对 `dispatched` 或 `reconcile-required` 沿原键在事务外查询。查询证实 `applied` 后以短事务保存回执并确认。查询失败返回 `read-unavailable`，继续保留待核对状态。`not-found` 或 `not-applied` 作为观察结果返回，仍沿原键核对，以容纳读回与首次派发并发的窗口。

重试整个阶段时，已确认门禁复用回执，明确失败交人工，待核对门禁只调用读取接口。目标任一绑定字段或轮次变化都会产生新键。 [控制端执行器](../../src/control/separated-gate-executor.mjs) · [登记库](../../src/control/project-store.mjs)

### 5.2 版本隔离与原 Run 裁决

v2 首次登记将 `engineVersion: 'v2'`、有序门禁清单和摘要固定在本地预留与 Temporal 启动输入里。`deliveryCoreV2` 使用原 `<任务 ID>-intake` Run 持有工作树、候选、批准和续办。`npm run delivery -- get` 和 `npm run delivery -- approve` 使用该登记 Workflow ID，`approval.json` 的 `workflowId` 使用 `<任务 ID>`。启动回执不明时使用原预留的版本与输入，已有 Run 时按原历史恢复。

v2 Workflow 在 Temporal 沙箱内用纯规则核对门禁清单与目标。Activity 按清单里的实现版本及参数摘要选适配器。目标变化会取消旧观察，使用缓存观察前会核对目标、复核轮次和证据有效期。外写回执不明时，原 Run 保留该门禁的操作键。派审恢复沿原标记只读核对工作树和派发回执，确认子阶段尚未发送后，由派发入口核对项目状态、原 Run、候选 HEAD、基线和写入权。委托授权和审查开关在标记已尝试启动前核对。暂停派审时保留原预留，重新启用后继续核对。`VerificationRerunReadUnavailable` 表示重测前读取失败，等待重新取得证据。`VerificationRerunUncertain` 表示需沿原重测运行和 attempt 核对。

发布前，候选的新会话报告可触发重新派审。发布后，如果当前候选已有报告，且仓库、PR、分支、候选 SHA、基线和策略摘要均匹配已发布候选，替换报告只推进观察游标。工作区离开后回到原候选时，首份有效报告恢复评估。等待批准时清除未认领的就绪续办项，由工作台显示人工合并批准。外写回执的原键核对从 5 秒退避至 60 秒，收到 `recheckIssueWorktree` 信号即重检。目标变化时保留已确认的外写回执。受管交付确认发布回执时立即绑定 PR，最后一道合并门禁确认有效的合并 SHA 后以原目标收口。

Workflow 的跃迁以任务 ID 为 stream、原 Run ID 为 epoch，按连续序号写入控制端本地 `workflow_transition_events`。Activity 确认 SQLite 提交后才推进 `publishedSequence`。同序号同载荷返回原回执，绑定或载荷冲突显式失败。4330 恢复后按原 v2 预留和游标逐条补投影，遇到缺号暂停该流。每条投影用一个短同步事务推进游标、更新推进态并通过现有触发器写入 SSE 变更，必要时登记唤醒。v2 工单只由这一入口写推进态，无需每 Run 3.5 秒续办或唤醒观察。登记库只加新表，新旧进程可使用同一库。

4330 先保存 `continuation_commands` 和关联的规范化载荷，启动或轮询时恢复待办命令，随后用稳定的 Temporal Update ID 将 `claimContinuation` 或 `finishContinuation` 提交给原 Run。原 Run 核对固定会话、认领键和线程里真实的结果事件序号，再记录裁决。重发相同命令复用回执，同键异载荷返回 409。网关送达记录供通知核对，办结依据是原 Run 核验的业务结果。门禁裁决或办事要求变化会更新待办标识并结清对应的旧唤醒。

交付结束后停止发放待办，原 Run 为已认领工作保留有界的回传窗口。退出前，原 Run 从本地库核对已经提交的待办结命令与结果事件。首次办结的裁决和跃迁在同一事务提交，等价命令复用原办结结果，剩余认领明确记录为已放弃。Worker 在核实同一 Run 已异常退出后补写终态，4330 据此结清原唤醒。4330 核对原 Run 的完整终态历史，成功的 Update 回读原回执，未完成或已记载失败的 Update 沿已核实的终态结清。暂时读取失败时保留命令供重试。旧协调 Run 按子单预留的引擎版本回读其原交付 Run。

### 5.3 受管工单默认交付引擎

本地登记库已接入项目时，首次普通单 PR 工单默认启动 `deliveryCoreV2`，设置 `XIESHU_DELIVERY_ENGINE=v1` 即改用 `issueTaskIntake` → `autoSinglePr`。已有预留或 Run 按原登记恢复。仅使用试点清单的独立工单默认沿 v1，显式指定 `v2` 时要求本地项目登记。切片沿自己的登记入口办理。手动派工 Update 与双候选轮次由 v1 登记 Run 受理。[派工入口和验收](../how-to/operator-communication.md#普通工单委托)

新登记的只读验收（`--accept read-only`）和父单协调（`--coordinate`）分别启动 `readOnlyAcceptance` 与 `issueCoordination`。Worker 加载 [`src/engine/issue-non-delivery.ts`](../../src/engine/issue-non-delivery.ts) 独立 bundle，两条流程与单 PR 交付核解耦。本地仍用 `operations.type = 'issueTaskIntake'` 和原 `<任务 ID>-intake` 标识。续办按 Temporal 原启动类型和输入选择 bundle，历史 `issueTaskIntake` 的两种模式继续使用原 Workflow 和 Activity 名称。

### 工单控制进程

Linux 的受管单工单入口 `xieshu task` 读取项目清单和可核对的 Orca 发起会话。systemd 用户管理器按稳定的工单 ID 启用独立服务，再由该服务登记和轮询。单元固定 Temporal 地址、共享登记库、状态目录及启动时的可信控制端。既有登记沿原状态目录办理。重复开工和启动回执不明时核对同一单元的来源、配置和运行状态。

Temporal 默认地址保存在本机项目登记中，供首次开工读取。环境变量可为新工单指定单次地址，既有登记继续使用它固定的地址。启动回执和 `xieshu approval-path` 使用同一批准文件路径规则，后者只按工单原登记的状态目录回读。

用户服务随用户管理器启动，进程异常退出后由 systemd 重启。每次启动沿工单的原登记接回同一组 Run，并复用已有操作键。登记正常返回终态后取消单元的自动启用。通过 `systemctl --user status <单元名>` 和 `journalctl --user -u <单元名>` 回读宿主进程，通过真实交付记录核对 Workflow 与候选进展。自动启动取证以用户管理器已启动且 Temporal 可达为前提。[调研与来源](../explanation/research/issue-controller-supervision.md)

### 独立外部 IM 连接器

4330 以纯 ESM 独立运行。可选的 `bin/im-connector.mjs` 与 `src/adapters/channels/` 在另一低权进程运行，通过固定回环 origin 和事项级 `source` Bearer 授权查询及提交普通留言。签名、租户、外部主体、目标绑定和行为许可均在接入端核对。连接器进程仅需自己的配置与数据目录权限，独立启停。 [部署与 webhook 协议](../how-to/operator-communication.md#独立外部-im-连接器)

连接器用 `Last-Event-ID` 消费 4330 的变更流，将增量游标和 `channel_outbox` 意图写入同一短同步事务。快照分批暂存，水位和发布标记同事务提交。出站派发与原键核对均在事务外完成。外部已读只更新连接器自己的出站行。`wake_outbox`、沟通已读位置、续办认领和业务审批继续由 4330 与原 Run 按各自流程办理。 [两条出站路径](../explanation/design/thin-kernel-event-bus-spi.md#事件总线与两条出站路径)

### 工单主会话自动续办

受管项目普通开工时，原登记优先沿用任务对话中已绑定的主会话。登记固定可核对的本仓 Orca 结构化发起会话及其工作树身份。建树规划在源仓验证通过后、冻结简报前，通过 SQLite 写事务回读已有绑定或抢占空闲的发起会话。同一会话并发开工时，后占工单由其交付会话在派发接入时承接。开工提示按实际授权分支生成：线程已绑定原主会话时不要求交付 Worker 访问任务对话，进展资料经收尾报告由原主会话或控制端转述。接入 Activity 在派发回执确认后为独立主会话登记候选完整 SHA 的只读核对和任务对话答复续办，再启动交付子 Run。同一操作重试沿原预留和回执办理。已固定的发起会话暂不可达时，原登记等待接入恢复。缺少可接续的独立主会话时，任务对话沿原接入规则工作，交付状态给出续办未登记原因。

v1 普通工单的 `issueTaskIntake` 持有续办待办，候选和 CI 事实来自它已绑定的 `autoSinglePr` 子 Run。自定义计划和只有协调职责的父工单由操作端显式登记。父单的 `issueCoordination` 复用 `issueContinuation` 办理登记、认领、回传和结项，沿指定子工单的完整交付 Run ID 读取终态及原合并回执。父单的义务在子 Run 结束后仍可办理，直到父单结项。普通交付子 Run 终结时，登记仍等待已受理的派工处理器排空。原工作流类型、派工与交付 Activity 名称保持兼容。

首次发布进入待核对且 PR 创建未开始时，交付 Run 在最终回执中保存 Worker 的报告编号及完整候选 SHA。原登记 Run 先保留已登记的候选核对待办，再沿原续办入口唤醒原主会话。该待办只读核对候选和实际阻塞。登记在收到对应的办理回执或操作端明确结项后关闭。

原登记 Workflow 持有续办条件、证据和认领结果。观察 Activity 继续读取绑定的交付、子 Run 与通信读点。投递 Activity 沿原操作键请求独立沟通服务（4330），后台工单控制进程持有事项级 `controller` 凭据。HTTP 同时核对角色、事项授权和原登记 Run。启动控制端时若显式指定的凭据目录与既有受管 unit 不同，核对单元归属后更新目录并重新加载服务。令牌保存在工单的凭据文件中。

Orca 1.4.290 起，后台派工、自动派审与候选反馈投递（`author-feedback` / `sendFeedback`）均用可写的 Orca 终端作为协调者。`GET /v1/service` 仅向 `operator` 和 `controller` 返回 `senderHealth`，专属发件终端可用时附带 `coordinatorHandle`。控制端可通过 `XIESHU_ORCA_COORDINATOR_HANDLE` 指定终端，也可用事项凭据读取 4330 的终端句柄，两种来源都在投递或派工前用 `terminal show` 核对。控制端用 `run-create` 为每条终端委托创建独立 Run，在 writer 标记 `attempted` 前保存协调终端与 Run ID。终端不可用或创建 Run / 反馈发送前明确拒发且无原生回执时，v2 派审与 `author-feedback` 返回 `read-unavailable`（清理本次新建未发出意图，不落入永久待核对），v1 派审和手动委托保留 `pending-reconciliation`；v2 在 `feedback` 阶段进入 `reconcile-required` 后，若作者已提交更新的候选 SHA 或新报告（`delivery-core-v2-feedback-drift-v1`），控制流跳出旧反馈核对并改评新候选。派工回执不明时沿已保存的 Run 核对原派发，审查结果从该 Run 的邮箱收取。 [操作与恢复](../how-to/operator-communication.md#后台派工的-orca-协调终端)

Run 创建意图在调用 Orca 前保存。确认本次调用未发出或未生效且无回执时，控制端清除该意图以便重试。回执不明时按冻结目标和原协调终端从 Run 清单恢复，查无唯一记录时保留待核对状态。writer 仍为 `reserved` 时，控制端可替换已失联的协调终端及其 Run。只有本次 `worker-start` 明确返回无副作用且未提供任何原生回执标识时，才能将同一写入权恢复为 `reserved`。手动续办的控制服务同样使用事项凭据发现协调终端。

4330 每 3.5 秒从 SQLite 查询尚未收齐报告的 `assigned` 委托，自动收件跳过已退出项目。有合入回执或原交付 Run 已确认终结时，跳过该线程的候选委托。尚未收齐的审查、测试和调查委托立即补收一次。未收得新报告时在内存中按 15 秒、60 秒、5 分钟、30 分钟退避，后续间隔封顶 30 分钟。收到新报告或待收委托有变化时重置退避。原主会话的显式回查随时可用。

交付终态快照与原登记 Run 核对。V1 控制进程在同一事务写入已核对的终态并补齐原登记的 Run ID。旧库中无续办绑定且登记缺少 Run ID 时，匹配的交付登记与其已核对的终态快照可共同确认原交付已结束。活跃调查和协调工作沿原 Run、派发和发件会话继续收件。Worker 报告 `stuck` 后可继续提交恢复和交卷报告。

4330 在业务事件的 SQLite 事务内登记 `wake_outbox`。控制进程同步已绑定交付的候选、检查及终态变化。同线程事件在投递前合批。错开到达的续办请求按待办 ID 核对已有通知，若主会话在续办请求到达前确认已读，网关仍用该答复的已送达回执核对同一待办。网关对可用且空闲的发件终端每隔至少 15 秒重新探测，保留上次核对结果最多 25 秒。单个线程的邮箱读取或一次目标查询挂起满 8 秒即撤回句柄。逐线程收件有进展时重新计阻塞时长，发件状态的 25 秒有效期仍独立生效。两个时限使用单调时钟，撤回后须经新的发件探测才能恢复。网关为待投递唤醒先核对发件终端，查询目标会话后再次核对，持久化唯一发送意图后以专属终端身份发件。遇到不明回执，先查已消费待办和原 Orca 请求。每条已送达待办按自己的认领时限（默认 300 秒）进入 `claim-overdue`。同一次核对中到期的同批成员共用一张告警卡，告警与状态在同一事务写入。认领、已读和对应回复均可提供消费证据。旧 Workflow 按补丁标记重放，超时比较复用既有观察周期。

暂停、绑定失效和会话暂不可达都保留待办及可回读原因。候选换版保留旧证据。合并、部署和开工各沿原授权办理。 [操作与恢复](../how-to/operator-communication.md#工单主会话自动续办)

#### 主 Agent 的合法交接点

任务对话由领域函数 `mainAgentDrive` 从本地事实投影推进态。未读用户留言或答复、未核收的 Worker 报告、未读的独立审查结论与交付变化、待派发或待核对的已批准调查、就绪或已认领且未结项的续办触发 `RUNNABLE`。已结束的事项进入 `TERMINAL`。主 Agent 申报阻塞后进入 `WAITING_HUMAN`，后续真实用户留言、答复或批准解除申报。待答请求、调查审批、E 定稿和 PR 合并批准也属于人工交接。存在 Worker、审查、调查或 CI 运行证据且没有优先事项时，状态为 `WAITING_EXTERNAL`，同时给出等待对象。没有显式待办或等待证据时按空闲停靠。

续办观察 Activity 在原 3.5 秒检查循环中，将当前交付 Run、续办条件和认领结果写进独立的 `thread_drive_snapshots`。快照与沟通读点分别写入，操作员的续办模式和已确认的认领及办结回执按原 Run 关联。交付或子单观察超过 20 秒后失去等待依据。未登记续办的线程沿事件、活跃委托、调查登记和控制端保存的终态投影。在 4330，事件、详情、线程摘要与 Stop 都使用同一投影。 [本地快照与投影](../../src/control/communication-drive.mjs) · [领域函数](../../src/domain/main-agent-drive.mjs)

Stop 在原会话内推进未完成项，合法停靠后的跨空闲投递仍由原异步入口办理。Hook 通过一次鉴权的回环 GET 取得本地事实，旧有原生真人回复归档和停止事件各沿自己的写入入口办理。重复阻断以原生会话和线程分隔，指纹由阶段、候选和待办组成。确认有推进或到达合法停靠点后清零。到达重试上限、原生会话结束、回合中断或 API 失败时，如果原待办仍可办，控制端在写事务内复核指纹并保存 `agent.stopped`。回执不明时保留原操作键。 [Stop 与告警取证](../how-to/operator-communication.md#主-agent-停靠与异常报告)

## 项目接入和退出

项目管理属于可信控制端。单个控制端在共享的 SQLite 注册表中保存经操作员确认的计划、项目清单版本和接单记录，按 GitHub 仓库身份核对外部写入。目标仓引导和可选控制仓清单分别发布普通管理 PR，由维护者审核。计划和文件范围固定，管理分支以原计划派生，GitHub 回执丢失时先按同源分支与标记找回。合并和生效分别回读。

注册表保留旧进程读写的两列 `projects(repository, data)`。新进程调用 `save(project)`（原入口 `put`）时，在同一同步事务内按仓库更新项目资料、维护独立的 `project_identities` 身份根，并按项目配置登记业务容器。基础项目只需 `repository` 与 `baseBranch`，只有配置了单 PR 业务的项目才需要默认单 PR 容器。旧进程仍可执行 `INSERT OR REPLACE INTO projects VALUES(?,?)`。仓库已分配的 `project_id` 在资料更新后保持稳定。

基础项目的接入计划按 GitHub 仓库 ID 和目标分支提交确认，确认计划后即可接单。项目从接入验收或暂停恢复到 `active` 时，在保存状态的同一个短事务核对登记库的 `injection_leases`。项目可能共用同一 Git 公共目录或用户级 Hook，登记库中存在 `active` 或 `recovery-required` 卸载租约时，新的需求者须等原卸载或恢复确认后再激活。

每个项目可拥有多个命名配置（`containers`），每个容器可拥有多个业务实例（`instances`），实例的外部资源登记在 `resource_bindings`。三层父子引用使用 `ON DELETE RESTRICT`，实例和资源绑定以包含父级身份的复合键确定归属。删除父项前须先处理子项。`lifecycle_tombstones` 记录待清理与已完成的墓碑。工作流与沟通线程的旧键在各项目内唯一，反查时须同时提供项目身份。默认单 PR 工单沿用原工单线程键。显式指定项目、容器与实例时，三者共同确定线程；独立任务的默认线程键包含仓库作用域。已登记的裸任务键仍可按原仓库读回。

第二业务 `src/business/acceptance/` 声明 `read-only-workspace`、`communication-thread`、`acceptance-report`。配置 `containers.acceptance` 可在项目接入时创建容器，基础清单也可在首次验收准入时创建。验收实例以项目、验收容器和 Issue 实例键生成独立线程与 Workflow ID，同一 Issue 的单 PR 交付继续使用原键。新验收由 `readOnlyAcceptance` 调用原建树、任务对话接入和报告回读 Activity。验收由绑定会话的报告事件结案，工作树登记只读保护，控制端在核实会话分离后释放保护。通信读模型和工作台按实例与容器的能力选择页面内容。[业务定义](../../src/business/acceptance/definition.mjs)

控制端调用 `drainContainer` 或 `drainInstance` 时，登记库在短写事务内将目标置为 `draining` 并提升代际，此后新准入、实例、资源和线程绑定受该作用域约束。引擎在事务外调用只读 Temporal 探针并核对源仓写权库；探针须返回在途 Run 数组，缺少探针、查询失败或源仓写权库不可读均留下 blocker。登记库同时核对未办结操作、子实例、待发唤醒与未释放的绑定。结清后，第二个短写事务复核代际和本地记录，原子保存目标状态及 `pending` 墓碑。受管元数据收尾钩子在事务外按墓碑 ID 幂等执行，完成后记为 `completed`。中断后上层可用同一 ID 调用 `resumeLifecycleTombstone` 接续；共享仓库、队列、会话和数据库均保留。 [删前栅栏](../../src/control/lifecycle-drain.mjs)

`openProjectStore` 的每个连接均启用 `PRAGMA foreign_keys = ON`。可写打开先查询目标表、索引和旧记录的回填状态，发现缺项或漂移才取得写事务并复核。已迁移的库在另一连接持有 RESERVED 写锁时仍可按默认模式打开查询。显式运行 `backfillProjectIdentity(filename)` 可在旧进程写入后再次对齐；对同一工作流的所有操作，仅当全部完成才将实例记为关闭。调用 `foreignKeyCheck(filename)` 只读执行 `PRAGMA foreign_key_check`，结果为空数组表示没有外键违例。

部署态 `registry.sqlite` 和源仓 `writer-claims.sqlite` 均使用 `journal_mode=delete`（rollback journal）。只读验收的资源绑定和源仓标记经 `ATTACH` 在同一同步事务提交。非 root 的实测矩阵中，干净关闭后的 DELETE 库在 `0700`、`0500`、`0555` 目录首次只读连接均成功；没有现成 WAL/SHM 文件时，WAL 在两个只读目录返回 SQLite `1544`（部分环境报 `14`）。两种模式均在短写锁竞争下完成并发读取和写入，并在 SIGKILL 后恢复已提交数据。rollback 库存在热日志时，只读连接拒绝读取，可信写端恢复后方可读回。源仓写权库的并发申请、释放与 Git Hook 读取无 `SQLITE_BUSY`。生产连接按实际库状态恢复，事务中不跨异步操作。[日志模式矩阵](../../test/sqlite-journal-matrix.test.mjs)

沟通写命令在登记库的同一短同步写事务（`BEGIN IMMEDIATE`）中核对操作键、执行领域变更并写入 `command_receipts`。回执按作用域、调用主体和操作键唯一标识，保存命令类型、规范化载荷的摘要及原回执。同键重试先核对类型和摘要，匹配时取回原结果，即使对象版本已经推进也不会重复追加事件。类型或摘要变化返回 HTTP 409（`idempotency-payload-mismatch`）。新操作继续核对其版本前提和待答状态。

4328 通过服务端 `@xieshu-v2/daemon-client` 请求 4330 的四个写入口 `POST /v1/flow-plugins/state`、`POST /v1/flow-plugins/configure`、`POST /v1/projects/pause` 和 `POST /v1/projects/path-allowlist`。沟通控制端在 CLI 装配时注入处理器，只受理 `workbench`、`operator` 凭据。仓级命令在写事务内核对授权与登记，再回放或写入回执。仓库未登记或已退出时返回 403。全局插件启停要求凭据覆盖所有未退出的登记仓库，且至少有一个可授权仓库。状态、变更序列和操作键回执在同一短同步事务内提交。载荷冲突返回 409。控制端配置错误、不可达或超时时，4328 返回带错误码和操作键的 503。

高权限本机操作 `injection apply`、`git-hooks`、`smoke`，以及涉及 GitHub 或 Temporal 的 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 沿用本机 CLI。插件目录、审查模型目录及项目巡检等继续使用只读命令。

登记库用 `change_stream.change_seq` 为项目、容器、实例与线程等订阅读模型的变更统一排序。变更记录与源数据在同一事务提交，本地 CLI 与 4330 共享这条序列。4330 的 `GET /v1/events` 从 SQLite 分页轮询，每个 `change` 帧以该条的 `change_seq` 为 SSE ID，并按写入时保存的载荷回放。验收报告随写入报告的 `instance.updated` 帧发送，也可通过当前快照读回。客户端可按 `repository`、`threadId` 限定范围，服务按授权过滤每条记录。`Last-Event-ID` 优先于 `afterSeq`，两者均表示已消费的非负整数游标。登记库的 `pruneChanges(keepLast)` 按全库最近的变更条数裁剪，传入零可清空增量历史。裁剪后无法补齐增量时，服务在一个读事务中取得授权快照及其水位，以该水位为 `snapshot` 帧 ID；后续只发送水位之后的变更。轮询间隔和网络发送均在事务外，断连即结束该连接的轮询。

文档治理页面由独立 DSH 插件提供，经固定项目 CLI 读取计划、确认派发和查询进度。工作台启动器管理治理 Worker，独立执行也可由 `governance-worker` 轮询原队列。页面的装卸和查询均不触发 Worker 启停。文档治理派发用已确认的目录迁移计划登记一个 Workflow。计划标识包含控制仓治理规范的共用段，派工简报和候选复查使用该计划固定的原文。回执丢失时按原分支、操作标记和基线核对独立 Orca 工作树。脚本把无冲突的变更暂存，已执行的补丁可用暂存路径和反向检查回读。Claude 复用工作树写入权与首发简报回执。候选须从原会话回报，完整 SHA 与工作树 HEAD 一致，工作树干净且只含受支持文件类型的改动，治理复查没有待处理项。迁移计划之外的文档改动不再拦截候选，路径和差异随本地候选记录，供维护者在派发进度中审阅。该 Workflow 在本地候选核对后结束。

所有受管仓库的新交付和手动写入权申请在原入口登记；暂停接单与登记共用事务。原登记保留清单摘要、CI 文件版本、Temporal 地址和 Workflow ID，接回时继续使用原绑定。退出前，控制端从 Temporal 读回在途或已收齐待发布的 Run，从仓库写入权数据库检查仍有效的占用。从源码导出的试验和未登记的旧项目沿用原入口。项目就绪与候选 CI 共用按 PR、分支和完整 SHA 找回检查的规则，项目管理调用和定期巡检属于控制端，各交付 Workflow 持有自己的步骤和决定。可单独装卸的 DSH 项目管理插件提供页面和受限命令入口，共用原登记与交付规则。

协枢工作树的 Orca 显示名由流程插件 `orca-issue-display-name`（内置声明式目录，默认启用，全局作用域）控制，覆盖单工单交付树、Worker 委托树、澄清主题树和文档治理树四个建树入口。启停状态保存在控制端共享 SQLite 登记中（`flow_plugins` 表），不依赖 DSH 宿主；交付 CLI 在 `planIssueWorkspace` 阶段读取该状态并固定到建树计划，停用后四个入口的新建操作都跳过自动命名，不影响在途或历史 Run 重放。常驻治理 Worker 为每次新建操作读取当前开关。名称规则是纯函数：交付树用 `#编号 工单标题`，Worker 树用工单号加本次委托已确认的角色，澄清树用 `澄清 · 主题标题`，治理树用 `文档治理 · 基准分支 · 计划前缀`。新树通过身份与基准核对后，Orca 适配器按原生 identity 先回读现值，至多写入一次，再沿同一身份回读；回读的身份、建树标记或分支与原操作不符时不写入。超时、被拒绝或回读不到目标值都交回待补，不重发。每次结果按「仓库 + 原生身份 + 原操作键」记入登记库的 `worktree_names` 表，状态为已确认、待补、已跳过或保留原名并附原因；交付树的命名结果在建树后、执行会话启动前就经控制端注入的回调落库，之后的启动待核对或进程中断不会丢掉这次尝试；记录失败只告警，不阻塞开工或派工。计划名称在首次记录时固定，续办既有树只回读现值并归入原记录，不改名；回读仍是初始名称时沿用已记下的待补原因。用既有树做切片或整合时只在 `worktree_bindings` 表记下绑定，调查沿用调查决定中的工作树绑定，显示名不变。控制端 `worktree-inventory` 盘点同一 Orca 环境的全部工作树和目录工作区：协枢树通过命名记录、工作树绑定或写者声明核对原生身份和原操作，建树标记及分支用于交叉核对。父树已移除时从单树详情回读历史父子关系；其他树、主工作树与目录工作区沿用各自名称，证据不足的标为「来源待确认」。`worktree-name backfill` 默认只试算，加 `--apply` 才写入：只改来源已核实且仍沿用协枢初始名称的协枢树，没有角色证据的 Worker 树只用已核实的类别名。实际写入前重读现值，保留盘点后发生的人工改名。`worktree-name retry <identity>` 按原身份续办一棵树，每次续办先核对 Orca 现值，已生效的回读结果确认完成。[命名规则](../../src/domain/worktree-naming.mjs) · [显示名适配器](../../src/agents/worktree-name.mjs) · [命名与绑定记录](../../src/control/worktree-naming.mjs) · [盘点与补名](../../src/control/worktree-inventory.mjs) · [流程插件目录](../../src/control/flow-plugins.mjs) · [建树适配器](../../src/agents/issue-worktree.mjs)

## DSH 插件装配

DSH 负责装配宿主能力。profile 选择 bundle，Cordis 注入服务。插件在卸载时释放自己注册的路由和资源。Orca 提供执行会话，领域模块判断业务动作，Temporal 持有任务的等待与恢复状态。插件落点、服务注入、资源释放和配置验证见 [DSH 开发架构](dsh-plugins.md)。

交付 CLI（`npm run task`）和试验 CLI（`npm run experiment`）必须能在 DSH 宿主未启动时独立运行。交付 CLI 连接 Temporal 并注册交付 Activity，试验 CLI 启动本地 Temporal 并运行固定场景。工作台通过 `experimentRecords` 回读固定试验的捕获和归档。试验配置额外注入可选的启动服务，复用试验 CLI 运行固定场景。[交付入口](../../bin/run-task.mjs) · [试验入口](../../bin/experiment.mjs) · [工作台启动试验](../../packages/experiment-runner/package.json)

16 个固定场景以 `deliveryCoreV2` 为交付核。S01–S10 直接装配 `deliveryCoreActivities`、分离式门禁执行器及临时项目登记库。S11 通过受管工单的默认入口，在一个 Run 中找回原工作树和会话、接入任务对话并核对 PR。S12 执行写入权争用，S13 执行切片候选归集，切片发布父 Workflow 委托 `deliveryCoreV2` 子 Run。试验保存真实 Temporal 事件、分离式门禁意图及本地替身的反馈和传输账本。回执不明时，轨迹关联首次派发与沿原键进行的只读核对。工作台按清单中的交付核显示本轮证据，也可只读打开 `autoSinglePr` 历史归档。

工作台通过独立的 `deliveryRecords` 查询真实交付。该服务持有可选的 Temporal 只读连接，并读取签收索引及 Orca、Temporal、GitHub 留存的原件，在时间线上标明每条记录的来源。签收记录可在交付 Worker、Temporal 和 Orca 会话结束后回读。两个记录服务由现有记录 bundle 装配。批准与合并由绑定任务的 Workflow 处理。[真实交付观察入口](../../README.md#试验可视化工作台)

项目管理插件通过只读控制端命令从同一份项目登记取得仓库全名，并以同源 HTTP 接口供交付页筛选任务。交付页将名单与历史交付仓库合并，项目详情和管理操作沿用项目管理 API。流程插件管理由独立 DSH bundle `@xieshu-v2/flow-plugins` 提供，默认随主工作台 profile 装配并支持独立装卸，经项目 CLI 查询共享 SQLite 中的流程插件状态，启停请求交给 4330 写接口，卸载时释放路由与导航且不改变已保存状态。同一 bundle 的「工作树」页经只读控制端命令 `worktree-inventory` 盘点 Orca 环境，回读每棵树的显示名、归属、绑定和命名待补原因，不提供改名的写入口。[项目筛选接口](dsh-plugins.md#一个请求怎样走过工作台) · [流程插件装配](dsh-plugins.md#流程插件)

「Agent 配置」由独立 DSH bundle `@xieshu-v2/agent-profiles` 提供。页面通过同源代理查询 4330 的角色、模型和配置，经带操作键的命令保存或重置。宿主凭据和 Orca 查询留在服务端，页面卸载时释放路由、导航和代理连接。控制 CLI 与派工可以独立于 DSH 运行。 [页面装配](dsh-plugins.md#agent-配置)

任务对话由独立 DSH bundle `@xieshu-v2/communication` 提供，默认随主工作台 profile 装配并支持独立装卸。页面只经同源代理以工作台的用户入口接入控制端沟通接口（`communication serve`），不导入控制端实现，也不持有事件与绑定；接口、命令行和会话 Hook 在 DSH 宿主未启动时独立运行。[任务对话装配](dsh-plugins.md#任务对话)

项目接入页通过 `project-console` 读取控制端 `project injection` 与 `project doctor` 共用的清单。清单回读接入、CI、项目级 Git 钩子、仓级开关及用户级触发入口。本地告警在「需关注」显示，接单状态沿用接入检查。页面提交经显式确认的计划 ID。`injection apply` 通过登记库中的单行 SQLite 租约串行办理各项目及共享用户配置的注入。卸载预留与任务预留使用同一登记库的短写事务互锁。租约持有者存活期间持续持有，进程死亡后，安装可以幂等接续，卸载则持续阻断准入，直到操作员在相同作用域显式恢复并完成重装回读。重建计划和回读时短时打开登记库，复核作用域、在途任务、writer claims 与计划 ID，外部查询与安装均在登记库事务外执行。变化的计划返回拒绝回执与当前清单，供重新预览。项目卸载只处理该仓；独立的共享底座卸载要求引用归零，引用由项目开关及写入占用决定。全局启动器按当前 Git origin 解析登记，再调用原控制端入口，工单开工仍进入原 Temporal 工作流。派工本身只登记带任务绑定的 writer claim，不安装钩子。 [项目注入清单](../../src/control/project-injection.mjs) · [操作说明](../../README.md#受管项目注入)

用户级澄清、工具执行前护栏、交卷自检和任务通信共享固定的 `~/.local/bin/xieshu-hook`。共享底座先安装该文件，再登记受管命令。启动器绑定控制树和登记库，用 POSIX `exec` 将原参数和标准输入交给选定的 Node 脚本。换发布目录只更新 CLI 与 Hook 启动器，三端配置沿用已审阅的命令。Codex 的授权检查按配置文件路径、事件、组序号及处理器序号定位 `[hooks.state]`，只读比较实际命令定义。`PreToolUse`、`SessionStart`、`SessionEnd` 的授权身份还包含 `matcher`；`additionalContextLimit` 在默认 2500 时不进入指纹。 [启动器](../../src/control/global-trigger.mjs) · [Codex 授权诊断](../../src/control/codex-hook-trust.mjs)

项目注入清单对已配置的会话 Hook 回读配置与运行时状态。仓级 Codex 核对工作区信任和实际加载的 Hook 定义。链接工作树的授权回读与会话 Hook 的让位判断共用同一个主检出定位规则。普通仓保留调用目录的别名作为位置授权键。用户级独立核对命令授权。启动器在绑定用户登记库前记录会话传入的登记库。用户级 Codex 澄清和 Stop Hook 根据这两个值及仓级入口的实际位置核对是否让位。便携脚本从启动 Hook 的 shell 所在检出定位，任务上下文从事件所指工作树读取。仓级命令按会话 PATH 查找 Node，保留软链与后续 `..` 的文件系统解析顺序。控制端通过文件身份或逐字节比对识别与当前 Node 相同的可执行文件。遇到启动脚本时，它还会检查 shebang 中的解释器，按会话 shell 的查找行为处理失效入口。其他 Node 构建或未核实的启动脚本会显示运行时待核实，由用户级 Stop 用绑定的 Node 执行自检。旧启动器若无法确定仓级命令使用的库，用户级继续处理。项目卡按各项目的调用环境汇总运行时状态。健康检查按调用目录的真实路径和登记别名核对工作区信任，逐层合并 Codex 功能键，再解析旧名。控制端检查工作区信任表和整张位置授权表，按原始字节读取 Hook 声明。TOML 内联事件和 hooks.json 共用事件结构校验。控制端确认没有系统配置且仅有新旧两个 Hook 布尔开关时可直接判断。存在系统级默认配置、管理配置或策略文件时，由本机 Codex 核对生效值。其他功能设置的合法性和字段间约束由客户端校验。配置需要客户端校验时，控制端核对会话选择的 Codex 与本机安装的客户端，再在对应目录用只读隔离的 `codex features list` 读取生效的 Hook 开关。诊断按会话 PATH 选择应用入口。对 npm 脚本，先核对 shebang 和会话中选定的 Node，再将已确认的镜像传入隔离环境。原生客户端直接使用已打开的可执行文件。读取失败时记录待核实。配置维护保留 JSON 的停用标记，运行时停用读取 TOML。仓级澄清与 Stop 检查各自使用会话入口的登记库选择规则，优先核对环境指定的绝对路径，再核对入口默认库。Codex 仓级会按入口脚本的真实路径核对登记库，并识别指向同一脚本和登记库的绝对路径别名。Claude Code 和 Antigravity 的运行时状态标为待核实。安装和卸载的计划 ID 由本地拟执行变更及其依赖生成。Codex 安装和卸载保护已停用的位置与其他处理器已有的授权位置，并在写入前再次读取授权文件。改写 Hook 声明时保留其他处理器的数值原文，以维持其授权指纹。维护仓级或用户级声明之前会核验原始文件能否无损改写，写入前再次逐字节比对。位置保护会暂缓整次卸载，保留关联的共享启动器。共享卸载还会检查各客户端用户 JSON 以及 Codex 用户 TOML 中的内联命令。共享卸载按第三方命令的调用方式核对 PATH 中的可执行文件。系统 `cat`、`head` 等程序可以从 Hook 的工作目录读取裸文件名。卸载检查先核对可执行文件的物理身份，再判断参数用途。相对文件所在的工作目录无法确定时保留启动器，绝对文件按实际目标核对。`basename` 和 `dirname` 的路径操作数用作文本。系统 timeout 可能越过解释器已丢失的脚本继续搜索。控制端先按 shell 词法移除未引用或双引号内有效的反斜杠续行，再识别赋值、命令、参数和重定向。单引号内的换行保留为字面值，成对的反斜杠表示字面反斜杠，词首注释在物理行末结束。只有空格、制表符和未引用的换行分隔命令词，未引用路径里的全角空格属于文件名。跟踪命令目标时还要保留变量赋值的效果，例如 dash 冒号命令的前缀赋值，以及 Bash 通过 `printf -v` 写入后续要调用的路径。遇到 `BASH_CMDS` 等带特殊赋值行为的变量时，普通赋值、参数初始化和 `printf -v` 均按无法核实处理。Bash 的 `$_` 从上一条简单命令展开后的最后一个实参取值。对于路径中的字面花括号列表，按 shell 的引号和转义规则识别分隔符，保留目录名和列表项中的 Unicode 等文件名字符。共享卸载分别核对 Bash 展开列表后和 shell 按字面传参时调用的目标。无法确定命令是否使用共享启动器时，计划保留启动器并指出来源文件。执行移除前再次回读引用。 [注入清单](../../src/control/project-injection.mjs)

工具执行前护栏按仓级插件 `agent-pretool-guard` 生效，由 Claude Code（`Bash|Read|Write|Edit|NotebookEdit`）和 Codex CLI（`Bash|apply_patch`）的用户级 `PreToolUse` 在工具执行前调用。领域层零 I/O：按 Shell 词法切分命令，词首 `#` 注释和 here-doc 正文不参与判定，重定向操作符与目标分记，`sh -c`、`bash -c` 携带的脚本逐层展开，命令替换里的命令与本层同等判定；命令替换嵌套超过 32 层时无法在执行前完成判定，按拒绝输出。识别 R1 绕过项目级 Git 钩子（提交 `-n`、`--no-verify` 及其唯一前缀缩写、`-c core.hooksPath=...` 与配置写入，保留推送 `-n/--dry-run`）、R2 读写项目凭据与改写控制面状态（写目标含输出重定向、`tee` 与 `mv` 的每个操作数、其余改写命令的末位操作数、`sed -i` 和 `git config --file` 指向的文件；读保护只认保护文件与目录本身及其子路径）、R3 直接托管端写操作（`gh pr/issue/release` 写子命令和 `gh api` 的有效写方法：`-X`、`--method` 的粘连、等号与分开写法等价，以最后一次为准，没有显式方法而带 `-f`、`-F`、`--input` 等参数或请求体时按 POST）、R4 工作树外敏感路径写入与用户 Agent 配置目录写入。引号内文本、只读查询、系统临时目录夹具和本树正常开发静默透传；`sudo`、`eval`、`xargs`、Git 别名和 here-doc 喂给解释器这类间接执行，以及 `dd`、`ln` 等未枚举的写文件方式不在一期判定范围。拒绝输出 `exit 0` 与 `hookSpecificOutput.permissionDecision="deny"`，其余一律输出 `{}`，绝不返回强制 allow。OS 沙箱与 GitHub 分支保护仍执行各自原有职责。延迟证据按仓内步骤复取：把 `XIESHU_PRETOOL_LATENCY_REPORT` 设为夹具目录之外的绝对路径后运行 `node --test test/pretool-guard-hook.test.mjs`，经 `xieshu-hook` 的受管调用、非受管调用与无 Hook 对照的样本数、P50、P95 写入该文件；只记录实测，不设阈值。

控制端按工作树真实 Git 私有目录指纹，只读查源仓公共目录的 `writer-claims.sqlite`：活跃期 `reserved`、`attempted`、`confirmed` 且带 `writer_bindings` 的 `delivery`、`slice`、`governance` 才进入判定；再核对 origin、claim 仓库、项目登记和护栏开关。保护路径按本次实际使用的 `registry.sqlite` 推导，覆盖同目录的 `clarification-authorities/`、按登记库位置推导的任务状态根、`XIESHU_STATE_DIR` 指定的控制状态根，以及源仓公共目录的 `git-hooks/`、`push-token`、`writer-claims.sqlite*`；用户级入口无条件按任务身份执行单次判定，仓内已有配置文件不改变这一口径。只读覆盖回读区分未受管工作树、无活跃 claim、缺绑定、角色未覆盖、仓库不符、未登记、开关停用及状态库读取失败。三个会话 Hook 读取写者库时默认最多等锁 2 秒，读取登记库时默认最多等锁 5.5 秒，项目登记与开关在同一只读快照中核对。链接工作树的写者库不可读时，Stop 与 PreTool 先核对 GitHub origin、项目登记和各自的仓级开关。无有效 origin、登记库缺失、项目未登记或已移除、对应插件已停用时放行。已登记且启用或登记库也不可读时报告 `claims-unreadable`；已绑定任务的登记库不可读时报告 `registry-unreadable`。Stop 在更新连续阻断计数之前返回 `block`，PreTool 按 `guard-state-unavailable` 拒绝，澄清 Hook 跳过注入。用户级清单用 `pretool-guard-hooks status|install|uninstall --user` 单独管理，接入 `project injection`、`project doctor` 与工作台注入健康回读。`project injection` 的三端 matcher 漂移和安装状态与启动器、Codex 授权一起回读。 [领域判定](../../src/domain/pretool-guard-hook.mjs) · [控制端入口](../../src/control/pretool-guard-hook.mjs) · [验收](../../test/pretool-guard-hook.test.mjs)

任务通信在写入本地轮次或访问控制端前，按工作树核对当前 Agent 和事件。三端在原生会话的本地回执中保存启动投递摘要，首请求消费该回执，摘要相同时省去重复提示。Stop 清除此回执，后续回合继续投递未读事件。Antigravity 通过 `PreInvocation` 接收上下文，`Stop` 根据同一推进态决定能否结束当前回合。执行 `schedule` 前，通信 Hook 读取已绑定主会话的等待对象；只剩等 Worker 回信时拒绝本次调度。Orca 负责在回合交接后投递队列卡片。已启用的仓级受管命令可执行时，用户级调用返回 `{}`。Codex 0.172.0 的 linked worktree 存在项目配置层时，从主检出目录取仓级 Hook 定义；项目和对应处理器均已获信任才会让位。其余情况由用户级通信 Hook 沿原凭据和线程办理。 [通信 Hook](../../src/control/communication-hook.mjs) · [操作指南](../how-to/operator-communication.md)

观察者由原沟通控制端在两个节点调用。绑定会话的恢复 Hook 以原生恢复边界为操作键。整单交付准备以本次消息的操作键和内容为准。同一键回读已有核对，当时所选类型和承办回执保存在本单独立记录。核对输入来自冻结任务卡或本单草稿、待办、业务回执及原交付 Run 的只读投影。原主会话可在项目主树讨论，原交付 Run 按仓库、Issue、Workflow ID 和 Run ID 引用。观察者只收到这份投影，在专用临时目录使用所选类型的一次性无工具运行。

核对结果保存在观察者记录，原主会话经私有入口取回。整单报告由绑定会话核读后沿原命令发送，原 Workflow 持有审批、发布和合并权。DSH 独立情报页提供本单配置和历史回读，宿主卸载后恢复 Hook 与原交付准备入口仍可用。 [观察者控制端](../../src/control/issue-observer.mjs) · [情报页装配](dsh-plugins.md#观察者情报)

### Agent 角色与派工快照

L0 的角色目录声明可选 Agent、作用域和可用强度。每层配置给出完整的 Agent、模型和强度组合。L1 的 Orca 目录适配器核对源仓库，读取安装状态和实时模型元数据，成功查询短缓存并可强制刷新。目录发现失败时，控制端仍可读取和保存手动配置的模型 ID。 [角色契约](../../src/platform/contracts/agent-profiles.mjs) · [Orca 目录适配器](../../src/agents/agent-catalog.mjs)

控制端从 SQLite 的 `agent_profiles` 按作用域和角色查询。在同一角色下依次取观察者事项覆盖、仓库覆盖、旧审查设置和全局覆盖，其后取仓库和全局的 `default`，最后检查 `XIESHU_ORCA_AGENT` 并回退内置 Claude。只读验收和观察者跳过不适用的默认 Agent。仓级审查设置在同一事务镜像到 `flow_plugins`，保留原启停状态。`change_stream` 的快照与增量仅向有对应范围授权的 `workbench` 或 `operator` 发布 `agent-profile` 数据。 [控制端用例](../../src/control/agent-profiles.mjs) · [登记库](../../src/control/project-store.mjs)

单工单实施与只读验收在建树计划中固定配置，委托、审查和调查使用各自的原委托或批准快照。派审复用预派记录时同时核对 Agent、模型、强度和候选绑定。受管切片和治理在登记预留中固定配置，观察者在本次核对认领时保存所选配置。回执待核对时使用原快照和原操作键。既有工作流和 Activity 名称沿用原历史。 [单工单开工](../../src/control/run-issue-task.mjs) · [委托](../../src/control/issue-delegation.mjs) · [登记准入](../../src/control/project-admission.mjs)

## 模块依赖约束

| 归属 | 允许的调用和事实 | 应在评审中拒绝的例子 | 验证方法 |
|---|---|---|---|
| 领域规则 | 控制端读取可信项目清单，领域函数接收项目值、候选、CI 和批准，计算准入结果 | 在 `allowsChangedPaths` 中读配置文件，或为确认 SHA 启动 `gh` | 直接传入旧 SHA 的批准，核对 `candidateMergeGate` 的拒绝结果 |
| 流程推进 | 每个任务由绑定的 Temporal Workflow 持有等待和恢复状态。Workflow 经 Activity 请求外部操作，写入回执不明时沿原操作键核对 | Workflow 导入 GitHub 发布实现，或在 Worker 重启后只凭超时重发反馈 | 重放旧历史，在「反馈回执不明」场景核对原会话、操作键和外部发送次数 |
| 跨模块复用 | workspace 包通过包名及 `exports` 公开接口协作。工作台和 agent API 通过记录服务回读同一事件 | 跨包相对引用另一包的私有实现、按包名导入未导出子路径、引入无法解析的导入或包间循环依赖，或由页面自行推断批准状态 | `npm run check:architecture` 常驻拦截跨包私有导入与无法解析的导入；评审公开接口及循环依赖，核对同一事件的编号、来源和 SHA |
| 交付、试验与观察 | 两个 CLI 可脱离 DSH 运行。观察配置只装配读取与展示能力，试验配置可经启动服务运行固定试验。真实交付的写操作由绑定任务的 Workflow 执行 | 在真实交付事件路由接受批准、重发或合并 | 直接运行 CLI，离线回读已签收事件，验证事件路由对 POST 返回 405 |
| DSH 插件 | 需用 profile 独立选择、替换或启停的能力由插件提供。共享的轨迹投影留在普通包，页面折叠留在前端 | 为一个只供页面使用的显示函数注册常驻服务，或在插件卸载时改变真实任务状态 | 在宿主中装配、释放并重新装配，核对路由与资源生命周期 |

可信清单读取器解析配置和目标工作树的真实路径，并验证二者隔离，再把文件内容交给 `parseProject`。领域规则单独加载时只需要显式数据和确定性计算，如 `projectDigest` 的 SHA-256。[控制端读取器](../../src/control/read-project.mjs) · [领域规则](../../src/domain/project.mjs)

### 强制护栏与工作树角色

平台和项目分别给出护栏下界（Floor）。拒绝集取并，严格允许集取交。容器的 `guardFloor` 可省略 `deny`、`allow`、`nodes` 继承下界；显式给出的拒绝清单必须包含所有继承项，严格允许清单必须是非空子集。交付、切片和治理在工具调用、提交、推送、交付验证阶段分别固定 `pretool-r1-r4`、`path-policy`、`block-direct-push`、`delivery-verification`。放宽覆盖或关闭适用的强制节点返回 HTTP 422，错误码为 `guard-floor-violation`。普通工单、切片收集和文档治理在准入时固定同一容器的有效路径下界。切片绑定再与本切片的允许路径取交，治理绑定也受固定下界约束。已识别受管绑定的策略缺失或摘要损坏时，Git 提交、推送与工具调用拒绝执行。[领域规则](../../src/domain/guard-floor.mjs)

| 工作树 | 身份与权限 |
|---|---|
| 交付、切片、治理 | 在源仓的 `writer-claims.sqlite` 登记 writer。切片和治理将固定 Floor 写入 `writer_bindings` 供共享钩子核对，并按它检查候选实际改动和提交历史，其中包含 Git 配置可能隐藏的子模块路径。切片沿用登记时的简报以匹配原写权操作摘要。治理脚本的暂存路径也受固定 Floor 限制。 |
| 只读验收 | 启动会话前在 `registry.sqlite` 的 `resource_bindings` 登记 `readonly-workspace`，同一事务在源仓 `readonly_workspaces` 写入 Git 私有目录摘要。只允许有 PreToolUse 护栏的 Claude 和 Codex 启动验收。Git Hook 拒绝提交和推送，PreTool 拒绝编辑及 `git diff/log/show --output` 等写入，writer 申请在资源侧被拒绝。调用 Orca 前先持久化 `awaitingReceipt` 和稳定操作键，回执待核对时沿原工作树、原启动简报或 Orca 的重试键接回。结案或取消后，控制端确认 Orca 工作树没有附着会话，并核对已知会话的位置。启动回执未返回时，以完整且为空的 Orca 工作树会话清单为证。在释放两端登记的事务内再次核对启动记录。 |
| 澄清 | 保存草稿、固定调查版本和记录调查事实均按独立传入的主题校验提交路径，仅能提交 `.scratch/<topic>/` 内的文件。PreTool 和 Stop 继续跳过澄清分支。 |

### L1 共享 Git 钩子

安装面按源仓实际的 Git 公共目录归并。每个活跃容器继承仓级 `project-git-hooks` 设置，也可独立设置安装需求；无容器的旧项目按项目计。卸载计划按登记库重算需求者，实际卸载在公共目录锁内再次核对。从取得卸载租约到物理卸载结束，仓级和容器级启用请求返回冲突。仓级停用时，活跃容器的显式需求可独立触发安装或修复。此时新 writer 的申请返回 busy，已越过锁检查的申请先完成短事务，卸载者再读取活跃清单。其余需求者、在途实例或活跃 writer 仍在时返回 `retained`、需求者清单和阻断原因。多个登记源的目录无法核对时也保留安装。最后一个需求方退出后，按安装时记录的 manifest SHA-256 与托管路径核对文件，只撤销对应的本地 Git 配置值；用户的外部路径及默认 hooks 目录中的文件保留。[安装与卸载](../../src/control/project-git-hooks.mjs)

项目级 Git 钩子由仓级流程插件 `project-git-hooks` 控制，控制端在源仓 Git 公共目录安装：自包含的 `pre-commit` 与 `pre-push`、检查器闭包与 `0600` 放行令牌，`core.hooksPath` 取该目录的绝对路径；源仓已有外部 hook 或外部 `core.hooksPath` 时拒绝安装。钩子只读源仓公共目录的 `writer-claims.sqlite`，按 Git 管理目录指纹找活跃且带任务绑定的 claim，其余检出直接放行。绑定随派工登记 claim 首次写入：单工单与候选委托为 `delivery`，切片为 `slice`，文档治理为 `governance`，连同建树基准与该任务的路径策略；主检出、澄清树、审查树、手动 writer 树与没有绑定的存量 claim 不受管。`pre-commit` 按 Git 本次提交的索引核对：严格白名单下清单外的路径阻断，一般路径模式下敏感路径只提示，行尾空白与冲突标记阻断；`pre-push` 拒绝受管树内的直接推送，只认平台经环境变量传入的、与源仓公共目录 `push-token` 一致的值。claims 库只读打开，忙时等 10 秒，仍不可读时拒绝本次操作并提示重试。两条规则都在客户端执行，可用 `--no-verify` 跳过，平台的发布阻断与合并门禁不依赖它们。门禁管理工作台从项目登记回读当前及固定配置，从源仓回读钩子状态，从可选的真实交付记录服务回读发布、CI 和批准证据。 [项目级 Git 钩子](../../src/control/project-git-hooks.mjs) · [钩子检查器](../../src/agents/git-hook-check.mjs) · [设计与复测](../explanation/design/precommit-smoke.md) · [门禁管理装配](dsh-plugins.md#门禁管理)

Agent 运行时 Stop 自检在受管交付、切片和文档治理会话结束前执行。领域模块核对干净度、建树基准和候选末行的任务 ID 与完整 HEAD SHA，并按 Claude Code、Codex CLI 或 Antigravity 的协议给出放行或续办结果。用户级调用从工作树根目录只读检查同一 Agent 的仓级配置。发现启用的受管 Stop 条目时直接放行，把自检交给仓级钩子，并跳过会话计数。控制端从共享 Git 目录的 `writer-claims.sqlite` 按 Git 管理目录指纹匹配活跃的已确认持有者；有任务绑定的 claim 取绑定里的角色与建树基准，与项目级 Git 钩子读同一份绑定，没有绑定的 claim 沿用按切片 ID 推断的角色。缺少建树基准的存量 claim 跳过零提交检查。主树、澄清分支、确认未绑定的树、仓级插件停用或登记库缺失时放行。无法读取写者库时按上文复核项目与开关；需要自检但无法核实状态时暂缓交卷。

前提失效时，执行会话可在末行写 `XIESHU_BLOCKED <expectedId> <具体原因>`。自检在 Git 私有目录的 `0600` 会话文件中保存连续阻断次数，以及最近一次阻断的 HEAD、Git porcelain 状态和交卷末行的 SHA-256 指纹。相同指纹重复触发时仍返回阻断，沿用原计数。累计两次阻断后，再遇到不同指纹的违规状态时放行并向 stderr 报告结构化告警。合规交卷或报告阻塞会清除计数。来自其他 Stop 钩子的续办若没有本钩子的记录，则直接放行。候选发现仍由原 Workflow 从原会话读取。功能测试只核对只读与拒绝语义；单次调用 P95 低于 200 毫秒的指标只在负载可控的运行器（CI，或设置 `XIESHU_STOP_GUARD_LATENCY=1`）上重复五轮取中位数测量。 [领域判定](../../src/domain/stop-guard-hook.mjs) · [运行时采集和安装](../../src/control/stop-guard-hook.mjs) · [开关与安装方式](dsh-plugins.md#流程插件)

每个 PR 运行 `npm run check:architecture`，从 `src/`、`bin/` 和 `packages/` 解析静态导入。越界报告给出起点引用的行号、规则名及到目标的依赖路径。

| 规则 | 受检边界 |
|---|---|
| `domain-explicit-input`（C0） | 领域规则与 `src/platform/contracts/` 接收显式输入，禁止经依赖链访问 Node I/O、外部客户端、引擎、控制端、`bin/`、`packages/`、DSH/Cordis 或 Temporal。 |
| `workflow-activity-boundary`（C1） | `src/engine/` 内的 Workflow 经 Activity 请求外部操作，禁止触达 I/O、交付适配器和命令、外部客户端、`packages/`、DSH/Cordis 或 Workflow SDK 以外的 Temporal 包。 |
| `backend-no-workbench`（C2） | `src/` 和非工作台入口（`project`、`delivery`、`run-task`、`issue-task-controller`、`governance-worker-process`、`xieshu` 及 `*-hook`）禁止触达 DSH/Cordis 或 4328 工作台 bundle。 |
| `business-isolation-<业务目录名>`（C2） | `src/business/<A>/` 只能访问本业务的内部模块。跨业务协作经共享契约。 |
| `browser-client-boundary`（C3） | 任一 `packages/*/client/` 浏览器入口均禁止触达任何包的 `src/`、`daemon-client`、`workbench-shell` 和 `project-console` 的服务端模块、仓库 `src/`、`bin/` 或 Node I/O。 |
| `hook-lightweight-dependencies`（C4） | Stop、PreTool、Git 检查器、澄清与任务通信五个 Hook 的传递导入链禁止触达 DSH/Cordis、`@temporalio/*`、`@octokit/*`、`marked`、`yaml` 或 `packages/`。 |
| `git-hook-no-npm`（C4） | `src/agents/git-hook-check.mjs` 及其依赖链只使用本地模块与 Node 内置模块。 |
| `hook-reviewed-closure`（C4） | 检查器按入口核对[已审闭包清单](../../scripts/hook-closure-baseline.json)，允许删除依赖。新增本地文件、内置模块或 npm 模块须经审查并更新相应清单。 |
| `records-read-only` | 记录服务禁止触达试验启动器和交付写入入口。 |
| `workbench-observes-delivery` | 工作台经注入的服务观察记录或启动固定试验，禁止触达交付适配器、引擎与服务实现。 |
| `ci-panorama-read-only` | CI 全景插件禁止触达交付适配器、外部客户端、受限工作台包及试验或交付入口。 |
| `project-tools-use-controller-command` | 项目管理类插件与任务对话页面禁止触达交付实现、控制端命令、外部客户端、引擎或试验服务实现。 |
| `daemon-client-boundary` | 服务端代理库禁止触达 agents、GitHub、控制端、引擎、CLI、外部客户端或 DSH/Cordis。 |
| `issue-observer-no-communication` | 工单观察插件禁止触达任务对话插件。两者复用页面壳与代理库。 |
| `workspace-package-exports-only` | 跨包导入的目标必须由目标 workspace 包的 `package.json#exports` 公开。 |
| `no-unresolved-imports` | 所有导入都必须可解析，含按包名导入的私有子路径。 |

五个 Hook 的清单按登记基准 `671e688` 冻结。含入口的本地模块上限依次为 Stop 22、PreTool 13、Git 检查器 4、澄清 22、任务通信 30。检查器同时核对各入口可用的内置模块，以及允许使用 `smol-toml` 的入口可达的包内文件。闭包违例报告标出引入未审模块的源文件行号和从 Hook 入口到该模块的路径。

契约、Workflow、后端与浏览器的检查会继续解析第三方包中的静态导入。Workflow 将受支持的 `@temporalio/workflow` SDK 作为沙箱边界。既有 `src/domain/` 规则沿仓库内导入链审计到第三方包入口。

检查按 ESM 运行时导出解析（`exportsFields: ['exports']`，条件为 `import`、`require`、`node`、`default`）。运行时拼接的模块名、全局调用、模块内部行为及包间循环依赖仍由评审和行为测试核对。 [依赖规则](../../.dependency-cruiser.cjs) · [检查入口](../../scripts/check-architecture.mjs) · [越界反例](../../test/architecture.test.mjs) · [浏览器凭据检查](../../test/browser-credentials.test.mjs)

## 旧仓仍可复用的业务规则

V1 保存了已经在交付中使用的规则和对应测试。表中旧仓链接固定到单 PR 试点提交 `31836ad6`，便于从 V2 独立回查。新增能力时先核对原规则的输入、拒绝条件和证据，再决定直接迁入纯函数、沿用适配器，或只复用验收用例。

| 业务问题 | V1 可以复用什么 | V2 已覆盖什么，哪里还需要它 |
|---|---|---|
| 计划改版后，原批准还适用吗？ | 方案与任务卡用 tracker 提交和内容摘要固定。办理动作前核对决定的阶段、范围及候选。[方案规范](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/plan-spec.md) · [决定测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-decision.test.mjs) | V2 已固定项目清单摘要，影子回放可判定计划拒绝后等待新决定。完整的计划修订、逐卡授权和工单回链仍可沿用 V1 规则。[项目清单](../../src/domain/project.mjs) · [影子规则](../../src/domain/shadow.mjs) |
| 交班后谁有权继续？ | 协调者派发、lead 接管。应用动作前由当前身份回读，核对动作与授权范围。[编排规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/orchestration.mjs) · [编排回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-orchestration.test.mjs) | [V1 影子规则](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/delivery-flow/src/shadow.mjs)及其[拒绝用例](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-v2-policy.test.mjs)已迁入 V2，在影子模式检查旧摘要、角色和派发代际。现行产品交付使用一个绑定的执行会话。扩展到 lead 更换和多切片时，可从 V1 的拒绝路径提取验收例。[策略回归](../../test/policy.test.mjs) |
| 两个任务能否写同一棵工作树？ | 准备阶段核对原生身份、父树与目标提交；执行侧保留工作区写入归属信息。[工作区准备](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/orca-workspaces/src/prepare.mjs) · [写入占用测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/writer-claims.test.mjs) | V2 在单 PR 路径上回读仓库、分支、HEAD、工作区和会话绑定。跨主题资源端的原子排他与接管仍是多切片阶段的验收项。[候选适配器](../../src/agents/orca.mjs) |
| 新提交能否沿用旧 CI 或合并许可？ | PR 门禁将检查、人工决定与候选对应；处理前回读目标。[旧 PR 门禁](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/scripts/delivery-pr-gate.mjs) · [门禁回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/pr-gate.test.mjs) | V2 已实现仓库、PR、精确 SHA、检查和批准一致才准入，合并时传期望 SHA。扩展 review 或其他托管端时可继续复用旧门禁用例。[候选规则](../../src/domain/shadow.mjs) · [GitHub 活动](../../src/github/activities.mjs) |
| 哪份“通过”可以作为证据？ | 验证器绑定 PR、head/base 和受信配置，验收用例覆盖来源漂移与伪造通过回执。[固定验证器](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/twin-quality/src/native-gate.mjs) · [验证器回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/native-gate.test.mjs) | V2 已核对 GitHub workflow、候选 SHA、PR、分支和指定 job。需要本地可信检查时，复用旧仓的验证器版本和回执来源校验。[现行 CI 核对](../../src/github/activities.mjs) |
| 外部写入丢了响应，是否可以重发？ | 保存原操作与待办，按原身份核对结果。重启恢复和并发认领都有现成用例。[旧续办实现](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/packages/continuations/src/runtime.mjs) · [续办回归](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-continuation.test.mjs) | V2 反馈发送已使用稳定操作键，结果不明时转待核对。在反馈回执丢失的固定场景中，夹具运行此适配器，记录模拟传输次数，重启 Worker 后查询状态并沿原操作键回读原会话。[Orca 发送](../../src/agents/orca.mjs) · [工作流处置](../../src/engine/auto-workflow.ts) |
| PR 合并后，什么能证明验收完成？ | 按任务卡逐项核对 AC 与证据；分别记录 PR 合入、目标环境生效和用户收口。[旧交付约定](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/development/delivery-flow.md) · [验收保存测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/task-acceptance-save.test.mjs) · [外部观察测试](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/tests/delivery-observations.test.mjs) | 当前 V2 单 PR 工作流可确认 `merged`。产品需要宣称部署、生效或跨切片验收时，应接入相应环境及 AC 的证据来源。[工作流](../../src/engine/auto-workflow.ts) |

迁移一条规则时，将对应的 V1 实例和反例带入 V2 试验，给出预期处置、实际返回及证据位置。工作流状态和等待交给 Temporal；Orca、Git 和 GitHub 继续持有各自的外部事实。这样可以复用旧仓积累的业务判断，同时让 V2 保持一个推进同一任务的写入者。

## 门禁诊断

门禁诊断插件通过固定的只读控制端命令 `gate-diagnose` 读取同一份项目登记、Orca 工作树和原交付 Workflow 的历史。诊断不持有安装状态，卸载不改变工作树。内置 provider 覆盖交卷自检、敏感路径与路径范围三个门禁；提交前的检查由项目级 Git 钩子执行，诊断不覆盖。未启用严格白名单的工单把路径范围检查报告为按本单配置关闭，不计入总状态。发布阶段的证据只来自原交付 Run 的 `pushInitialCandidate` 与 `publishCandidate` 活动。隔离冒烟在子进程中复用生产发布入口与 Stop 自检，外部调用只经过替身。[诊断插件](../../packages/gate-diagnostics/src/index.mjs) · [诊断设计与复测](../explanation/design/gate-diagnostics.md)

交卷前的 `agent-stop-guard` provider 在可信控制端只读核对项目开关、三端两个作用域的 Hook 安装与当前树的任务身份。诊断、门禁管理和项目接入页共用该判定。隔离探针使用临时用户目录、项目登记和 Git 工作树启动生产 Stop 入口。交卷诊断不持有写入权。
