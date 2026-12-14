# 交付流程与三层协作边界

本页维护协枢 V2 的交付接缝、分离式门禁 SPI、工单控制进程、外部 IM 连接器与主会话自动续办的架构约定；顶层分工与模块依赖检查见[三层职责和迁移边界](architecture.md)。

## 三层怎样协作

| 接缝 | 交付约定 |
|---|---|
| 任务上下文进入会话 | 简报提供任务 ID 和候选回报格式。控制端从项目清单和 Orca 回执固定仓库、工作树与会话；适配器回读原生身份、分支和 HEAD。 |
| 以已有 GitHub Issue 开工 | 控制端核对项目清单与开放工单。每个仓库和编号对应一个 Temporal 工单登记。登记 Workflow 先保存 Orca 操作标记和起始 SHA，再调度单次尝试的工作树创建。普通 `deliveryCoreV2` 在跨过 `worktree create` 写入边界前因 `repo list` 或建树前 Git 查询暂态失败并带回明确写前证据时，保持 `launching`（`read-unavailable`）退避复用原计划恢复；身份变化、分支冲突、只读验收、跨过创建边界、Activity 失联及无写前证据的 `pending` 只按原操作与创建基准核对。工作树绑定、候选检查、发布、批准和终态都由同一个 `deliveryCoreV2` Run 持有。 |
| 普通工单委托 | 旧手动委托经原登记回读。V2 的自动审查在有序门禁中派发，原委托的写入意图、承办身份和回执继续按同一键核对。 |
| 普通工单双候选 | 存量轮次按 A、B 候选和所选 SHA 回读。并行切片的候选收集由独立的切片 Workflow 办理。 |
| 普通工单 Worker 报告 | 沟通控制端只读核对 Orca Run 收件箱和已确认的原委托，并按报告身份在事项线程中幂等记录。原主 Agent 单独核收并经当前用户入口办理需要用户决定、原交付承诺受影响和整单可交付三种通知。产物按委托回读，原交付 Workflow 继续持有发布、批准和合并的业务状态。[收件与处置](../how-to/operator-communication-delegation.md#worker-报告与主-agent-核收) |
| Orca 运行告警 | 仅 4330 收件时启用原生 `escalation` 回调，沿 Run、Task、Dispatch 和发送身份核对。系统邮件缺少窗格时，发送句柄与载荷中的句柄、会话必须同时匹配原委托。按线程和邮件 ID 保存回执，按委托、派发与归一化原因合并为只读 `worker.alerted` 时间线事件。告警不触发唤醒、重派或门禁变化。离线审查只收正式结论。 |
| 普通工单候选独立审查 | 原交付 Run 读到有效交卷后，以完整 SHA 和报告固定派审门禁。首次派审重读工作树和交卷，固定仓级审查配置并经 Orca 派发。结论从原派发邮箱核收，每条发现按 `blocking` / `advisory` 严重度分级（缺省按 `blocking` 兜底），当前候选变更时按新的目标重评。 |
| 工作树上的可写会话 | 在本机 Orca 启动执行会话前，资源适配器在经核对的 Git 共享管理目录用 SQLite 事务取得写入权。原生工作树身份和物理 Git 工作树各自最多有一位持有者。写入权绑定任务、切片、操作和首发简报摘要。先记录启动意图再调用 Orca；重启时只读核对原会话。释放已确认的操作前，回读原会话的位置和工作树上的执行者，按原操作和观察到的状态释放。工作树占用独立于进程、Temporal Worker、DSH profile 和任务状态目录。 |
| 一个父任务并行收集两个候选 | 操作员计划绑定切片、物理工作树、基线和允许的变更路径。父 Workflow 并行调度两个切片，持有每个切片的派发操作、会话和候选。派发 Activity 以登记预留固定的切片配置，通过同一工作树写入权适配器启动会话，候选 Activity 核对原会话、工作树和 Git。切片先完成时父 Workflow 继续等另一切片，收齐后进入待整合。 |
| 以同一工单开两个切片 | 控制端在相同的仓库与工单号登记键上选择双切片模式，确认两份范围互不重叠，固定开放工单内容的摘要及操作员的切片计划。后继发布从已完成的原 Run 取得工单绑定。生成的切片 PR 以普通引用关联父工单，由操作员在整体验收后关闭。 |
| 工单准入与方案版本 | 控制端可只读预览 GitHub 工单及可选的独立方案，预览使用与开工相同的段落校验。受管项目可在本地登记启停，开工预留事务复核所用模式。领域层核对必填段落及切片验收引用，Temporal 保留原任务卡，Orca 简报引用该版本。准入设置只作用于新工单登记，续办从原历史取任务卡与方案位置，交付绑定仍用现有项目摘要。 |
| 工单修订准入与定稿决定 | 由项目默认与单 PR 容器覆盖合成 `admission.requireApprovedRevision`，该配置独立于通用 `issue-policy`。可信控制端保存维护者按仓库、Issue 与完整任务卡版本固定的定稿决定。首次单树登记在预留前核对当前版本，未批准或漂移时拒绝并返回差异。定稿批准、开工授权和 PR 合并批准分别办理。旧预留兼容细则见[工单 #75 兼容归档](../history/issue-75-legacy-compatibility.md)。 |
| 单工作树候选证据与重审 | 开工规划将固定任务卡、登记基准和逐项证据约定交给原实施会话。候选读取沿现有末行和完整 HEAD SHA 核对。原会话可用阻塞末行回报冲突证据，由主 Agent 沿原定稿入口提请维护者重审。原登记快照继续固定，待批准时补证据仍引用原候选。[任务卡约定](../agents/task-card.md) |
| 需求澄清 A 与 A→B | A 与 A→B 共用默认关闭的项目开关 `clarification.enabled`。A 是主题草稿（`.scratch/<topic>/spec.md`）与调查记录（`research/`）的唯一协调写入者，会话 Hook 按绑定注入指引。A→B 按整版预览决定在独立 Orca 树只读或受权调查。已绑定任务对话时，工作台审批卡与原主会话共用同一份批准回执。未绑定时由主会话办理。派发状态不明时沿原操作键核对。完整流程、Hook 注入与结项校验见[需求澄清操作指南](../how-to/requirement-clarification.md)。 |
| 主 Agent 与用户的沟通事件 | 受管项目新单工作树工单在派发回执确认后接入任务对话，每条对话只绑定一个主会话、每主会话同时只承接一个事项；工作台与原主会话各持独立凭据经 4330 HTTP + JSON 收发，从线程绑定起（含工单定稿前）多端并行，4330 统一回报 `parallel`。同一请求在写事务内首次有效答复即闭合，同主体同键重试沿用回执。已绑定调查按决定 ID 和预览版本原子记录首次批准来源和原 Run 派发待办。交付通知、待裁决提醒与回执沿同一条时间线回读。合并等业务动作由原业务域执行。完整操作、审批卡与接口契约见[任务对话指南](../how-to/operator-communication.md)。 |
| 普通工单的 diff 审查和敏感路径门禁 | 每个新建单工单保留目标、范围和验收条件。登记预留固定敏感路径策略（项目规则与本任务例外）和路径白名单模式，工单与交付 Run 固定同一摘要并回读模式。一般路径模式下首发省略项目通用路径清单，提交前 hook 提示命中敏感路径；Git Activity 在推送前核对净 diff 与提交历史，命中敏感变更时阻断发布并沿原会话反馈。 |
| 普通工单可选路径白名单 | 每个项目在登记内单独保存开关和实际清单（每行精确相对路径，启用须非空），不改项目清单摘要。设置只影响之后登记的新工单，登记预留固定当时的开关与清单，启用严格白名单的工单在推送前逐文件核对，敏感路径检查照常先执行。 |
| 为已收齐的切片发布 PR | 操作员为一个已完成的收集 Run 明确选择分开或合成。发布父 Workflow `slicePrDelivery` 绑定原 Run 和每个完整候选 SHA。分开时为每个切片启动一个 `deliveryCoreV2`；合成时先在独立工作树生成包含两个切片的整合提交再交给一个 `deliveryCoreV2`。所有子 Run 返回合并回执后父 Run 才返回 `merged`。 |
| 执行者回报候选 | 原会话最终回报带任务 ID 与完整 SHA。候选读取核对 Orca 工作树身份、仓库、路径、分支与 Git HEAD，拒绝截断列表、其他活跃会话或指向他树的面板；唯一绑定面板仍为 working 或已关闭时，按原会话已完成历史与源仓 `writer-claims.sqlite` 核对末行与当前 HEAD。反馈投递仍要求有绑定到原工作树的面板。 |
| 发布前等待独立审查 | 派审和候选审查是独立门禁。暂停派审时当前 SHA 保持待审。SHA 变化后重新评估，发布时再次核对候选和对应的完整审核结论。 |
| 只读验收 | 操作员用 `--accept read-only` 显式启动，登记要求已接入项目并登记任务对话。建树和会话派发完成后不启动交付子 Run；原主会话发回验收消息即结案，返回该事件序号。只读工作树保护与释放规则见[护栏与工作树角色](architecture-guards-and-hooks.md#强制护栏与工作树角色)。 |
| 候选与审查的空闲等待 | 候选和只读门禁通过观察 Activity 等待变化。目标变动或复核信号取消原观察，写入前重新核对目标和上游证据。 |
| 失败反馈进入下一轮 | 原 Run 把失败候选和结构化拒绝证据（审查发现块、CI 检查链接或敏感路径违规明细）交给反馈门禁。回执不明时沿原操作键回读发送证据。返修沿原 PR 办理，检查和批准匹配修复 SHA。 |
| 首次发布前的读取受阻 | 远端目标、同源 PR 与分支在写入前核对。读不到时保留门禁等待状态；绑定冲突、范围越界和目标历史改写留作明确拒绝证据。 |
| 首次推送前主线前移 | 候选基线门禁核对当前目标分支。主线前进时观察新的基线和候选，门禁按实际目标重新评估。 |
| 首次推送回执 | 推送与创建 PR 分别保存门禁意图。回执不明时沿原推送键只读核对远端分支；确认同一 SHA 后重新核对发布前门禁。 |
| 首次建 PR 回执 | 创建 PR 的回执关联候选和原操作键。确认该 PR 与远端候选绑定后，候选进入 CI 检查。 |
| 返修候选发布回执 | Workflow 以原 PR 和新候选 SHA 记录更新意图。读取证据与原目标一致时继续检查 CI，确认冲突后保留原因并交人工处理。 |
| 批准后的 CI 复核 | 已接受的批准更新持有仓库、PR、完整 SHA 与决定 ID。合并前请求并核对重测，目标变化时重新检查候选并等待对应批准。 |
| 合并回执不明 | 原 Run 沿合并门禁的原操作键只读核对 PR 及完整候选。确认合并后记录完整合并 SHA。 |

这些接缝可沿单 PR 工作流逐步核对。切片派发代际、lead 交接及通用信箱契约的目标设计保存在原提案中。[会话适配器](../../src/agents/orca.mjs) · [单 PR 工作流](../../src/engine/delivery-core-v2.ts) · [重设计原提案](../history/redesign-proposal.md)

切片子 Run 持有固定版本的门禁清单。它依次执行首次推送、发布、PR 回读、候选验证、人工批准、合并前重测、重测验证和合并。带原切片允许路径的分开发布额外启用一次返修反馈。首轮 CI 失败时，反馈用原门禁操作键发回原工作树的持有会话。反馈阶段即开始观察返修。候选观察核对原会话、写入权、干净工作树、失败 SHA 的祖先关系，以及相对当前目标分支的路径范围。如反馈回执不明时已观察到有效返修，原反馈意图保留原键并停止核对。唯一有效返修更新原 PR，复查 CI 并等待对新 SHA 的批准。固定候选或返修后的候选未通过 CI 时，子 Run 返回 `block-for-human` 裁决。

每个切片子 Run 通过 `deliveryCoreActivities` 将门禁意图和跃迁写入受信任状态目录下的 `<子 Workflow ID>/delivery-core.sqlite`。该库使用 DELETE 日志模式，批准文件与库同目录。原命令按父子 Run 和门禁操作键接回新 `deliveryCoreV2` 切片发布，独立切片发布可以在 4330 未启动时运行。旧 V1 `autoSinglePr` 切片发布已停止接回，其历史由工作台只读回读。

### 外部操作的裁决与恢复

普通交付与切片交付共用[推送、发布、重测及合并的发送和回读](../../src/control/delivery-effects.mjs)。普通工单负责独立审查与给作者的反馈，切片负责原子任务范围、原 PR 与返修绑定。适配器报告观察到的事实，执行器记录操作键与回执，Workflow 决定下一步。

| 观察到的事实 | 当前操作如何结束 | 恢复条件 |
|---|---|---|
| 写入前读取失败 | `read-unavailable`，保留失败阶段 | 原 Run 退避后重新读取，写前重新核对目标和授权 |
| Orca 直接调用确认未发送或未生效，无相反证据 | 只复位仍属于本次尝试、尚未撤回的意图 | 复用原计划或原委托。后续命名、存储或核对失败不能复位创建或派发 |
| GitHub 明确拒绝写入 | `GitHubWriteRejected`，持久化为 `failed`，交人工处理 | 同键调用返回已记录的原因。正文出现 HTTP 字样不能证明请求被拒绝 |
| 写入可能已发生，缺少确证 | `reconcile-required`，保留操作身份 | 只回读原操作。读不到、字段不足、暂未出现均不能授权重发 |
| 确认远端与目标冲突 | `block-for-human`，保存冲突原因 | 例如 PR 已关闭且未合并，或已越过要核对的重测轮次 |
| 确认远端与目标相符 | 持久化为 `confirmed` | 复用回执，继续后续门禁 |

[Orca 回执解析](../../src/agents/native-orca.mjs)供建树、建 Run、派工、反馈与唤醒共用。操作号、请求号、任务、会话或投递回执与「未发送」矛盾时，先核对原操作。恢复使用编排请求号，不能用 CLI 传输层的请求号替换。

普通交付在等候交卷或返修时，若绑定会话只有一个已结束的工作树面板，且完整历史最后一条明确为错误，原 Run 记录 `worker-session-stopped`。独立主会话可收到该轮的一条续办待办。恢复后撤下未认领提醒，继续在原会话收卷。已交卷的候选仍跟踪 HEAD 与基线，异常停止本身不能作为交卷或重派依据。

### 合并前重测

新交付绑定在启动输入中固定 `verifyForMerge`。工作流保存当前候选的 Actions run 与 attempt。批准后只请求一次同一 run 的下一轮完整验证。请求回执不明时，观察活动按原 run 与预期 attempt 回读。工作流查询 `state.verification` 区分候选首验与合并前重测。重测（`run_attempt > 1`）时，CI 在 runner 内显式拉取远端最新目标分支和已批准的固定候选提交做本地合并（冲突直接失败）并执行完整检查，不依赖可能滞后的 `refs/pull/<PR>/merge`。GitHub 适配器核对仓库、PR、分支、指定 job、候选及目标分支实时提交（`GET branches/<base>`），不再因滞后的 `pulls/<pr>.base.sha` 误判；首次验证（`attempt === 1`）及远端存在的 `testedSha` 均严格校验远端双父合并提交 `(baseSha, sha)`，重测（`attempt > 1`）在 runner 本地生成的合并提交不在远端时，须在 run、attempt、必需 job、唯一回执及远端目标/候选提交均匹配时才放行，再进入原批准合并入口。托管端的严格分支保护负责读写之间的并发更新。[触发、回执和项目接入](../../README.md#交付验证)

重测 POST 前，GitHub 读取运行身份和初次验证凭据。读取重试用尽后，Activity 返回 `VerificationRerunReadUnavailable`，并记录请求尚未发送。原 Workflow 按写前读取失败处理，重新核对目标和批准。只有 POST 已调用且回执不明时，`VerificationRerunUncertain` 才进入原运行下一次 attempt 的只读核对。只接受同一运行紧接的下一轮。尚未到达时继续等待，越过该轮或确认绑定冲突时交人工核对。

### 分离式门禁 SPI

5.1 提供纯契约和控制端执行器，5.2 在 `deliveryCoreV2` 装配分离式门禁，5.3 将其设为受管普通工单的默认交付核。V1 退场后，新旧 V2 Run 沿自身固定的门禁清单和实现版本办理。[ADR-0002](../adr/0002-retire-v1-delivery-engine.md)

`parseGateManifest` 按声明顺序冻结条目的 `timing`、唯一 `id`、`kind`、`implementationVersion` 和 `paramsDigest`，对字段顺序固定的投影计算 `manifestDigest`。阶段执行按 `timing` 选取门禁，先核对固定摘要、实现版本和参数摘要，再按清单顺序逐项推进。适配器按门禁 ID 注册。只读适配器的 `evaluate(context)` 与可选的 `watch(context)` 只读取证据。每项业务裁决携带 `repository`、`pr`、`branch`、`sha`、`baseSha`、`policyDigest`、`evidenceId` 和可选的 `expiresAt`。尚无 PR 时显式传 `null`。任一绑定变化或达到过期时间都会使证据失效。

阶段裁决依次区分 `reconcile-required`（外写效果待核对）、`read-unavailable`（证据无法读取或已失效）、`block-for-human`、`reject-to-author`、`wait` 和 `pass`。合并已知裁决时按此优先级，同级取清单中的首项。执行器在首个非 `pass` 处停止推进，只读查找后续副作用门禁在当前目标与轮次的 `dispatched` 和 `reconcile-required` 记录，并把它们纳入阶段裁决。其余未执行门禁返回 `wait`。`evaluateGateAdmission` 核对固定清单和目标绑定，`evaluateCandidatePublication` 和 `evaluateMergeReadback` 根据调用方提供的远端观察做纯判断。[纯契约](../../src/platform/contracts/delivery-gates.mjs)

副作用适配器提供单次发送的 `dispatch(operationKey, context)` 和只读的 `reconcile(operationKey, context)`。每个阶段的副作用适配器使用各自稳定的 `provider` 标识。操作键由实例、阶段、`provider`、仓库、PR、分支、候选 SHA、目标基线 SHA、策略摘要和轮次确定。`registry.sqlite` 的 `gate_intents` 以原键保存绑定、状态和回执，支持按实例、阶段及候选 SHA 查找。

1. `ensureIntent` 在短同步 `BEGIN IMMEDIATE` 事务中登记 `intent-recorded`，同键返回原记录。
2. `dispatchOnce` 只允许成功把 `intent-recorded` 改为 `dispatched` 的调用者发出外写。事务提交后才调用适配器。`applied` 与可序列化回执形成 `confirmed`，明确的 `rejected` 形成 `failed`，其余回执不明或传输异常进入 `reconcile-required`。
3. `reconcileByOriginalKey` 对 `dispatched` 或 `reconcile-required` 沿原键在事务外查询。查询证实 `applied` 后以短事务保存回执并确认。查询失败返回 `read-unavailable`，继续保留待核对状态。`not-found` 或 `not-applied` 作为观察结果返回，仍沿原键核对，以容纳读回与首次派发并发的窗口。

重试整个阶段时，已确认门禁复用回执，明确失败交人工，待核对门禁只调用读取接口。目标任一绑定字段或轮次变化都会产生新键。[控制端执行器](../../src/control/separated-gate-executor.mjs) · [登记库](../../src/control/project-store.mjs)

### 5.2 版本隔离与原 Run 裁决

v2 首次登记将 `engineVersion: 'v2'`、有序门禁清单和摘要以及普通单 PR 的发布前审查停损轮次上限 `maxReviewRounds`（按仓读取 `issue-review` 插件配置，未配置默认 `3`，范围 `1..20`，仅对新登记工单冻结，不影响在途 Run）固定在本地预留与 Temporal 启动输入里。`deliveryCoreV2` 使用原 `<任务 ID>-intake` Run 持有工作树、候选、批准和续办。`npm run delivery -- get`、`npm run delivery -- approve` 和 `npm run delivery -- accept-review-risk` 使用该登记 Workflow ID，`approval.json` 的 `workflowId` 使用 `<任务 ID>`。启动回执不明时使用原预留的版本与输入，已有 Run 时按原历史恢复。

v2 Workflow 在 Temporal 沙箱内用纯规则核对门禁清单与目标。Activity 按清单里的实现版本及参数摘要选适配器。普通工单新版拒绝门禁（`candidate-review@v4`、`merge-review@v4`、`push-initial-candidate@v2`、`publish-candidate@v2`、`candidate-verification@v2`、`verified-rerun@v3`）在 `reject-to-author` 终态附带有界结构化拒绝凭据（`review`、`verification`、`path-gate`），经分离式门禁执行器透传给 `author-feedback@v3` 消费并投递至原会话（包含审查发现块、CI 检查链接或敏感路径违规明细，并附带由 `deliveryCoreV2` 在轮间冻结的紧凑有界 `repairHistory` 与重复失败软停损提示）。其中 `candidate-review@v4` 与 `merge-review@v4` 继承 `v3` 的 `blocking` / `advisory` 严重度分级与离线只读审计凭据能力：仅当存在至少一条 `blocking`（或历史缺省 `severity`）发现时返回 `reject-to-author`，且仅将 `blocking` 发现送入有界反馈块并在 `advisoryFindings > 0` 时附非阻塞说明；`advisory` 不阻断发布或合并，完整结论保留在原审查委托结论中（常规由 4330 / `collect-reports` 落入 `reviewReceipt`，4330 离线期间只读门禁不写 SQLite，沿原 Orca Run 邮箱核对并在放行回执中记录 `delegationId`、`sha`、`advisoryFindings` 与 `persistedInStore` 标记）。在此基础上，`deliveryCoreV2` 对普通单 PR 交付启用受 `patched('delivery-core-v2-review-circuit-breaker-v1')` 保护的发布前审查停损熔断：前 `maxReviewRounds - 1` 次 `candidate-review` 打回沿 `author-feedback@v3` 返回并累积有界轮间失败记忆；第 `maxReviewRounds` 次打回（按 `sha + reportId` 去重计数）立即熔断，不再向作者发送冗余反馈，持久化 `delivery.review-circuit-broken` 跃迁并进入 `phase: 'awaiting-review-risk-decision'`（`verdict: 'block-for-human'`、`reason: 'review-round-limit-reached'`，附有界 `reviewCircuitBreaker` 摘要与续办待办，`mainAgentDrive` 在无更优先待办时投影为 `WAITING_HUMAN`）。维护者可通过 `npm run delivery -- accept-review-risk <任务 ID>-intake '<JSON>'` 提交严格匹配 `repository`、`sha`（完整 40 位 SHA）、单行 `decisionId` 与安全非空 `reason` 的风险接受决定（同 `decisionId` 幂等，不匹配或异 `decisionId` 重复提交抛 `InvalidReviewRiskAcceptance`）。Workflow 持久化 `delivery.review-risk-accepted` 后在同一候选上重跑 `pre-publish`（不跳过 `candidate-base`、`push-initial-candidate`、`publish-candidate`），由 `candidate-review@v4` 在核验 `sha`、`delegationId`、审查完成态与开关启用后返回 `kind: 'review-risk-accepted'` 放行回执；后续 `pre-merge` 同步透传同一 `reviewRiskAcceptance`，由 `merge-review@v4` 与 `merge-candidate` 写入前复核一致认可。若熔断等待或后续阶段作者提交新候选 SHA，原风险接受决定按 `(revision, sha)` 自动失效（新候选再次命中审查打回仍会立即熔断，不恢复无限循环）。全部历史 `v1`、`verified-rerun@v2`、`candidate-review@v2` / `merge-review@v2`、`author-feedback@v2` 以及 `candidate-review@v3` / `merge-review@v3` pin 继续完整保留（旧 `v1`/`v2`/`v3` Run 与 `author-feedback@v1`/`v2` 报文逐字节不变，旧历史与切片/预备目标不触发熔断补丁），以保证存活 Run 重放与旧反馈意图文件的原键逐字节对账。目标变化会取消旧观察，使用缓存观察前会核对目标、复核轮次和证据有效期。外写回执不明时，原 Run 保留该门禁的操作键。派审恢复沿原标记只读核对工作树和派发回执，确认子阶段尚未发送后，由派发入口核对项目状态、原 Run、候选 HEAD、基线和写入权。委托授权和审查开关在标记已尝试启动前核对。暂停派审时保留原预留，重新启用后继续核对。`VerificationRerunReadUnavailable` 表示重测前读取失败，等待重新取得证据。`VerificationRerunUncertain` 表示需沿原重测运行和 attempt 核对。

发布前，候选的新会话报告可触发重新派审。发布后，如果当前候选已有报告，且仓库、PR、分支、候选 SHA、基线和策略摘要均匹配已发布候选，替换报告只推进观察游标。工作区离开后回到原候选时，首份有效报告恢复评估。等待批准时清除未认领的就绪续办项，由工作台显示人工合并批准。普通工单完成 `openWorkspace` 后（原 `launchIssueWorkspace` / `recoverIssueWorkspace` 完整回执保留在历史中），后续周期性门禁与候选观察仅向 Activity 传递精简 `task` 载荷（剔除 `plan.prompt` 与冗余建树回执字段），阶段校验 `validateGateStage` 仅传 5 个必要绑定字段（`delivery-core-v2-compact-activity-task-v1`）。外写回执的原键核对从 5 秒退避至 60 秒；只读与副作用门禁连续 `read-unavailable`（含只读门禁 `reason` 交替变化，受 `delivery-core-v2-read-unavailable-backoff-v1` 保护）、普通工单候选观察 `watchDeliveryTarget` 读取失败（受 `delivery-core-v2-monitor-backoff-v1` 保护）以及切片返修观察 `waitForSliceRepair` 读取失败（受 `delivery-core-v2-slice-repair-backoff-v1` 保护）同样从 5 秒起指数退避至 60 秒，收到 `recheckIssueWorktree` 信号即立即重检并复位退避。当单 Run 历史事件数或体积逼近 Temporal 上限（`continueAsNewSuggested`、`>= 35,000` 事件或 `>= 35 MB`）时，原 Run 绝不 `continueAsNew` 或终止，而是通过门禁状态标记 `verdict: 'read-unavailable'`、`reason: 'history-budget-paused'`（外写核对受 `delivery-core-v2-reconcile-history-guard-v1` 保护），普通工单候选观察与切片返修观察在对应等待阶段（`discovering-candidate` / `awaiting-repair-candidate`）发布 `read-unavailable / history-budget-paused` 且不覆盖前台门禁裁决，停止定时重试并被动等待 `recheckIssueWorktree` 信号或新候选后沿原 Run 恢复并自动清理暂停态。目标变化时保留已确认的外写回执。受管交付确认发布回执时立即绑定 PR，最后一道合并门禁确认有效的合并 SHA 后以原目标收口。

Workflow 的跃迁以任务 ID 为 stream、原 Run ID 为 epoch，按连续序号写入控制端本地 `workflow_transition_events`。Activity 确认 SQLite 提交后才推进 `publishedSequence`。同序号同载荷返回原回执，绑定或载荷冲突显式失败。4330 恢复后按原 v2 预留和游标逐条补投影，遇到缺号暂停该流。每条投影用一个短同步事务推进游标、更新推进态并通过现有触发器写入 SSE 变更，必要时登记唤醒。v2 工单只由这一入口写推进态，无需每 Run 3.5 秒续办或唤醒观察。登记库只加新表，新旧进程可使用同一库。

普通单 PR 交付在 V2 Run 的单事务投影里按关键里程碑写入 `delivery.changed`，高频瞬态阶段与重复轮询不写事件。`evaluating-gates`（发现候选，进入门禁评估）与 `awaiting-repair-candidate`/`awaiting-base-sync`（候选打回返修、需同步主线）按原 Run、阶段与完整候选 SHA 幂等，`checking-ci`（PR 已就绪，正在检查 CI）按原 Run、阶段、PR 与 SHA 幂等；这四类过程里程碑固定 `timelineOnly: true`，只写时间线，不写 `wake_outbox`、不进入推进态 `pending`，也不阻断主 Agent Stop。`awaiting-approval` 按 Run、阶段、PR 与 SHA，`awaiting-review-risk-decision` 按 Run、阶段与 SHA（可带审查停损摘要），`merged` 按 Run、阶段、PR、SHA 与合并 SHA，非合并终态 `cancelled`/`closed`/`failed` 以 `state: 'ended'` 按 Run、阶段与候选 SHA 幂等落时间线。后四类只有在确认线程具备匹配本 Run 的有效 `continuation`、且候选报告 ID 中可核实的执行会话不同于 `thread.sessionId` 时才唤醒一次独立主协调会话；绑定执行会话本人或缺少可核实执行会话时降级 `timelineOnly: true`，绝不唤醒。时间线事件与游标、推进态和唤醒意图同事务提交。主协调会话确认已读后，推进态沿原交付事实停靠在等待人工批准、审查停损裁决或终态。

4330 先保存 `continuation_commands` 和关联的规范化载荷，启动或轮询时恢复待办命令，随后用稳定的 Temporal Update ID 将 `claimContinuation` 或 `finishContinuation` 提交给原 Run。原 Run 核对固定会话、认领键和线程里真实的结果事件序号，再记录裁决。重发相同命令复用回执，同键异载荷返回 409。网关送达记录供通知核对，办结依据是原 Run 核验的业务结果。门禁裁决或办事要求变化会更新待办标识并结清对应的旧唤醒。

交付结束后停止发放待办，原 Run 为已认领工作保留有界的回传窗口。线程释放后，控制端仍按原 Run 的跃迁核对未办结认领，允许原主会话用认领键回传结果消息或草稿。答复待办须关联已确认读取的原答复。退出前，原 Run 从本地库核对已经提交的待办结命令与结果事件。首次办结的裁决和跃迁在同一事务提交，等价命令复用原办结结果，剩余认领明确记录为已放弃。Worker 在核实同一 Run 已异常退出后补写终态，4330 据此结清原唤醒。4330 核对原 Run 的完整终态历史，成功的 Update 回读原回执，未完成或已记载失败的 Update 沿已核实的终态结清。暂时读取失败时保留命令供重试。旧协调 Run 按子单预留的引擎版本回读其原交付 Run。

### 5.3 受管工单默认交付引擎

普通单 PR 工单在已接入的项目上启动 `deliveryCoreV2`。`--accept read-only` 启动 `readOnlyAcceptance`，`--coordinate` 启动 `issueCoordination`。非交付 Worker 加载 `issue-non-delivery.ts`，协调流程复用 `issue-continuation.ts`。三种工单沿原登记键使用 `operations.type = 'issueTaskIntake'` 和 `<任务 ID>-intake`。续办先核对原 Workflow 类型、Run 和登记输入。遇到已退场的原 Run 或预留时返回退场错误，由操作员核对其历史并为后续交付使用新工单。[非交付 Workflow](../../src/engine/issue-non-delivery.ts) · [退场决定](../adr/0002-retire-v1-delivery-engine.md)

首次启动普通交付前，控制端在同一 Temporal 服务只读核对旧直绑任务键，避免存量记录缺失时重复启动。交付管理 CLI 保留 `get`、`approve` 与 `accept-review-risk`。V1 手动 Signal 和核对 Update 随引擎退场，V2 同一 Run 自动发现候选、观察 CI 和沿原键核对回执。[ADR-0002](../adr/0002-retire-v1-delivery-engine.md)

### 工单控制进程

Linux 的受管单工单入口 `xieshu task` 读取项目清单和可核对的 Orca 发起会话。systemd 用户管理器按稳定的工单 ID 启用独立服务，再由该服务登记和轮询。单元固定 Temporal 地址、共享登记库、状态目录及启动时的可信控制端。既有登记沿原状态目录办理。重复开工和启动回执不明时核对同一单元的来源、配置和运行状态。

Temporal 默认地址保存在本机项目登记中，供首次开工读取。环境变量可为新工单指定单次地址，既有登记继续使用它固定的地址。启动回执和 `xieshu approval-path` 使用同一批准文件路径规则，后者只按工单原登记的状态目录回读。

用户服务随用户管理器启动。systemd 255 对瞬态失败按 10 秒起步、4 步增加至 120 秒退避，每 600 秒最多允许启动 6 次。手动重入失败单元先执行 `reset-failed`。旧受管单元在未运行或等待自动重启时，按管理器报告的 `FragmentPath` 和原签名补齐监督配置。等待自动重启且 `NeedDaemonReload=yes` 时，人工重入会完成尚未加载的配置更新。重入保留既有 `Environment=` 和 `ExecStart=`，自动剔除退场的 `XIESHU_DELIVERY_ENGINE=v1`，并在显式指定不同的 `XIESHU_COMMUNICATION_HOME` 时更新目录。运行态单元需要修改启动配置时，先停进程，再原子替换、重新加载和启用。签名与配置均匹配的 `active` 单元只查询状态。

启动器在签名和安装单元前校验 `TEMPORAL_ADDRESS` 的主机和端口格式。已安装单元由控制进程在连接前再次校验地址格式，并按实际 `FragmentPath` 的签名核对生效的登记库、Temporal 地址和状态目录，同时校验登记库中解码后的项目清单。状态目录被普通文件占用等固定路径错误会在此阶段止停。每次启动沿工单的原登记接回同一个 Run，并复用已有操作键。发起 Temporal 启动前核对预留中的工作流 ID、状态、固定输入和项目清单摘要。缺失冻结启动输入的 V2 预留按登记损坏止停，原记录保留供核对。首次启动受管 V2 父 Run 需要冻结的路径门禁快照、摘要和模式，控制进程按仓库、工单及快照重算摘要。本地已记 `runId` 时，查询登记、读取历史、启动 Worker 前回读固定 Run 状态或读取终态结果若明确返回原 Run 不存在，控制进程止停。已退场的旧 V1 预留、不可恢复的启动配置、登记记录损坏和绑定错误均沿实际用户单元补齐止停配置、取消自动启用并以 `78` 退出，保留失败单元供核对。连接或读取的瞬态失败仍以 `1` 退出。

服务根据该工单 intake 的原登记恢复工作流类型，包括登记在同一工单 ID 上的父单协调和历史只读验收。继续执行或同步终态前，控制进程会将本地已有的冻结启动输入与 Temporal 原始启动事件逐项核对。重入已终结的 Run 时，控制进程同步终态观察及适用的只读工作区释放，不启动 Worker。`deliveryCoreV2`、已完成的非交付 Run 和受控服务重入均退出 `0`。前台 CLI 重入异常终态的只读验收或父单协调 Run 时，观察同步后仍退出 `1`。

正常结束时，进程按 cgroup 的实际单元和管理器报告的 `FragmentPath` 核验普通文件及签名，随后取消自动启用、校验删除并重新加载用户管理器。人工编辑过的文件保留并告警。若目录恰在最后一次核验后替换了单元文件，原子移出会拒绝并保留目录原路径。失败单元可用 `systemctl --user status <单元名>` 查看，完工删 unit 后仍可通过 `journalctl --user -u <单元名>` 回读日志，并从真实交付记录核对 Workflow 与候选。凭据文件保留在原目录，完工后重新启用使用调用方当前环境。自动启动取证以用户管理器已启动且 Temporal 可达为前提。[调研与来源](../explanation/research/issue-controller-supervision.md)

### 独立外部 IM 连接器

4330 以纯 ESM 独立运行。可选的 `bin/im-connector.mjs` 与 `src/adapters/channels/` 在另一低权进程运行，通过固定回环 origin 和事项级 `source` Bearer 授权查询及提交普通留言。签名、租户、外部主体、目标绑定和行为许可均在接入端核对。连接器进程仅需自己的配置与数据目录权限，独立启停。[部署与 webhook 协议](../how-to/operator-communication-operations.md#独立外部-im-连接器)

连接器用 `Last-Event-ID` 消费 4330 的变更流，将增量游标和 `channel_outbox` 意图写入同一短同步事务。快照分批暂存，水位和发布标记同事务提交。出站派发与原键核对均在事务外完成。外部已读只更新连接器自己的出站行。`wake_outbox`、沟通已读位置、续办认领和业务审批继续由 4330 与原 Run 按各自流程办理。[两条出站路径](../explanation/design/thin-kernel-event-bus-spi.md#事件总线与两条出站路径)

### 工单主会话自动续办

受管项目普通开工时，原登记优先沿用任务对话中已绑定的主会话。登记固定可核对的本仓 Orca 结构化发起会话及其工作树身份。建树规划在源仓验证通过后、冻结简报前，通过 SQLite 写事务回读已有绑定或抢占空闲的发起会话。同一会话并发开工时，后占工单由其交付会话在派发接入时承接。开工提示按实际授权分支生成：线程已绑定原主会话时不要求交付 Worker 访问任务对话，进展资料经收尾报告由原主会话或控制端转述。接入 Activity 在派发回执确认后绑定任务对话。原 `deliveryCoreV2` Run 继续发现候选、执行门禁并生成续办待办。同一操作重试沿原预留和回执办理。已固定的发起会话暂不可达时，原登记等待接入恢复。缺少可接续的独立主会话时，任务对话沿原接入规则工作，交付状态给出续办未登记原因。

登记库用 `communication_threads_active_session` 部分唯一索引约束 `released_at IS NULL` 的会话绑定。`released_at` 由线程数据里的 `releasedAt` 生成，兼容旧进程的四列写入。控制端确认终态且无待答请求时释放占位。新绑定或授权也可在同一写事务内释放满足条件的旧线程，保留原会话 ID、历史事件和读取授权。原主会话在释放后补录交付结果时，`delivery.receipts` 的每条链接均须指向本仓已记录的 `mergeSha` 对应的 GitHub 合并提交。新增普通交互、部署链接和不匹配的回执返回 `409 thread-released`，同键重试回读原回执。旧库首次可写打开时在事务内迁移线程表和变更流触发器，迁移前后均支持只读冷打开。

V2 以登记库中匹配原 Run 的终态跃迁为证据，合并跃迁须带 PR 编号、候选 SHA 和合并 SHA，终止和超时分别记录为取消和失败。终态入库时先检查有无待答请求，再在同一事务内释放线程。新开工可在沟通服务补投影前回读已入库的终态跃迁。

原生轮次收据同时保存入账线程 ID 和事件序号，Stop 在入账线程仍为当前事项时才归档。已释放线程保留历史调查详情，批准事务在写入批准和派发预留前核对线程是否仍在用。

`xieshu task` 启动回执的 `starterContinuation` 依据原登记或控制单元冻结的发起会话与只读登记库快照计算。`status` 为 `eligible`、`occupied` 或 `missing`，其余字段提供 `starterSessionId`、`occupiedByThreadId` 和 `reason`。已有冻结发起会话的工单若已为交付会话预留或绑定其他主会话，`occupiedByThreadId` 指向目标工单。非 `eligible` 时 CLI 在 stderr 提示原因。

普通工单的待办由 `deliveryCoreV2` 跃迁生成。父单计划由操作端显式登记，`issueCoordination` 复用 `issueContinuation` 办理登记、认领、回传和结项。父单用指定子工单的原交付 Run ID 回读终态及合并 SHA，子 Run 结束后仍由父单登记办理。

控制端只读回读存量的 V1 交付终态、已保存的续办结果和委托。V2 终态与跃迁游标按原 Run 核对。[原 Run 裁决](#52-版本隔离与原-run-裁决)

父单 Workflow 持有续办条件、证据和认领结果。观察 Activity 读取计划绑定的子 Run 与通信读点。投递 Activity 沿原操作键请求独立沟通服务（4330），后台工单控制进程持有事项级 `controller` 凭据。HTTP 同时核对角色、事项授权和原登记 Run。启动控制端时若显式指定的凭据目录与既有受管 unit 不同，核对单元归属后更新目录并重新加载服务。令牌保存在工单的凭据文件中。

Orca 1.4.290 起，V2 自动派审与候选反馈投递（`author-feedback`）均用可写的 Orca 终端作为协调者。`GET /v1/service` 仅向 `operator` 和 `controller` 返回 `senderHealth`，专属发件终端可用时附带 `coordinatorHandle`。控制端可通过 `XIESHU_ORCA_COORDINATOR_HANDLE` 指定终端，也可用事项凭据读取 4330 的终端句柄，两种来源都在投递或派工前用 `terminal show` 核对。控制端用 `run-create` 为每条终端委托创建独立 Run，在 writer 标记 `attempted` 前保存协调终端与 Run ID。终端不可用或创建 Run / 反馈发送前明确拒发且无原生回执时，v2 派审与 `author-feedback` 返回 `read-unavailable`（清理本次新建未发出意图，不落入永久待核对）。V2 在 `feedback` 阶段进入 `reconcile-required` 后，若作者已提交更新的候选 SHA 或新报告（`delivery-core-v2-feedback-drift-v1`），控制流跳出旧反馈核对并改评新候选。派审回执不明时沿已保存的 Orca 派发 Run 核对，审查结果从该派发邮箱收取。旧 V1 手动委托仅沿原登记只读回看。[操作与恢复](../how-to/operator-communication-delegation.md#后台派工的-orca-协调终端)

调用 Orca 前，控制端把协调终端和冻结目标写入委托的 `pendingRun`。确认调用未发出或未生效且无回执时，才清除意图以便重试。创建结果不明时，将 Orca 返回的请求号保存在 `pendingRun.requestId`，只用原调用身份查询 `request-show`。请求号、`orchestration.runCreate`、`completed` 和 `receipt.run` 的有效 ID、原终端及完整目标须一致。证据不足时保留原键。仅无请求号时按原终端和完整目标从 Run 清单中恢复唯一匹配。

确认创建后，控制端将请求号与 Run ID 一起固定在该委托上，与后续 `worker-start` 的请求号分开保存。确认原 Run 且 writer 仍为 `reserved` 时，控制端可替换已失联的协调终端及其 Run。只有本次 `worker-start` 明确返回无副作用且未提供任何原生回执标识时，才能将同一写入权恢复为 `reserved`。手动续办的控制服务同样使用事项凭据发现协调终端。

4330 每 3.5 秒从 SQLite 查询尚未收齐报告的 `assigned` 委托，自动收件跳过已退出项目。活跃委托按原 Orca Run 收件，空读或读取失败从 15 秒起逐次翻倍，封顶 5 分钟。收到新报告、待收委托变化、原主会话显式回查或服务重启时重置退避。同一委托归属下，只自动收取最新的全量审查，最新审查撤回后仍视为取代旧全量审查。定向审查及显式回查沿原委托办理。

收件与唤醒网关按同一份本地证据识别 `merged`、`closed`、`cancelled`、已结束的 `failed` 和 `timed_out`。`reconciliation-required` 继续等待原 Run 收敛。控制端在同一事务写入已核对的终态并补齐原登记的 Run ID。旧版控制端写入的 `delivery.changed` 沿原登记 Run 从终态事件索引回读，迟到的活跃观察不覆盖已记录的终态。旧库中无续办绑定且登记缺少 Run ID 时，匹配的交付登记与已保存的终态快照可共同确认原交付已结束。

终态线程跳过候选委托，未收齐的审查、测试和调查立即补收一次。空读或读取失败依次退避 15 秒、60 秒、5 分钟、30 分钟，封顶 30 分钟。活跃调查和协调工作沿原 Run、派发和发件会话继续收件。Worker 报告 `stuck` 后可继续提交恢复和交卷报告。

4330 在业务事件的 SQLite 事务内登记 `wake_outbox`。控制进程同步已绑定交付的候选、检查及终态变化。同线程事件在投递前合批。错开到达的续办请求按待办 ID 核对已有通知，主会话提前确认已读时复用原答复的送达回执。服务启动时先核对发件终端，再开放 HTTP 监听并执行收件和调查回读。空闲且健康状态为 `ready` 时，每隔至少 15 秒重新探测，最多保留上次核对结果 25 秒。发件状态为 `sender-unavailable` 时，每轮核对专属终端，待发通知按各自的退避时限投递。开始核对未明回执前，若健康状态已退出 `ready` 或探测已到期，当轮先探测发件端。单个线程的邮箱读取或一次目标查询挂起满 8 秒即撤回句柄。逐线程收件有进展时重新计阻塞时长，25 秒有效期独立生效。两个时限使用单调时钟，撤回后须经新探测才能恢复。投递前先核对发件终端及目标会话，再次验证发件端后持久化发送意图，以专属终端身份发件。

活跃线程的 `deferred` 遇到主会话忙碌、目标不可达或发件端不可用时继续退避。终态线程自动结清待发送的普通唤醒，`delivery.changed` 在原会话空闲时照常投递。原会话不可达时，在该行 JSON 中保存首次观察时间。持续不可达满 1 小时即以 `terminal-session-unavailable` 结清，服务重启继续使用同一宽限起点。只在本次发送明确未发出或未生效且没有回执时恢复为 `deferred`。其余未明回执沿原 Orca 请求和会话历史核对，24 小时后保留 `uncertain` 和原因。重启后可再核对一次，操作员可显式补发尚未消费的待办。

延后投递、未明回执和未收敛调查意图的重试间隔从 15 秒起逐次翻倍，封顶 5 分钟。退避表驻留内存，同线程新增唤醒操作键会当轮重置延后投递、尚待核对的回执批次和调查核对的退避。例行发件探测完成后回读待处理线程，探测期间入队的通知纳入本轮。每轮仍在 SQLite 核对消费和认领时限。已送达待办按各自的认领时限（默认 300 秒）进入 `claim-overdue`，同一次核对中到期的同批成员共用一张告警卡。告警与状态在同一事务写入。认领、已读和对应回复均可提供消费证据。旧 Workflow 按补丁标记重放，超时比较复用既有观察周期。

暂停保留续办待办。候选换版保留旧证据。合并、部署和开工各沿原授权办理。[操作与恢复](../how-to/operator-communication-delegation.md#工单主会话自动续办)

#### 主 Agent 的合法交接点

任务对话由领域函数 `mainAgentDrive` 从本地事实投影推进态。未读用户留言或答复、未核收的 Worker 报告、未读的独立审查结论与交付变化、待派发或待核对的已批准调查、就绪或已认领且未结项的续办触发 `RUNNABLE`。已结束的事项进入 `TERMINAL`。主 Agent 申报阻塞后进入 `WAITING_HUMAN`，后续真实用户留言、答复或批准解除申报。待答请求、调查审批、E 定稿、PR 合并批准和发布前审查停损待人工裁决（`awaiting-review-risk-decision`）也属于人工交接。存在 Worker、审查、调查或 CI 运行证据且没有优先事项时，状态为 `WAITING_EXTERNAL`，同时给出等待对象。没有显式待办或等待证据时按空闲停靠。

续办观察 Activity 在原 3.5 秒检查循环中，将当前交付 Run、续办条件和认领结果写进独立的 `thread_drive_snapshots`。快照与沟通读点分别写入，操作员的续办模式和已确认的认领及办结回执按原 Run 关联。交付或子单观察超过 20 秒后失去等待依据。未登记续办的线程沿事件、活跃委托、调查登记和控制端保存的终态投影。在 4330，事件、详情、线程摘要与 Stop 都使用同一投影。[本地快照与投影](../../src/control/communication-drive.mjs) · [领域函数](../../src/domain/main-agent-drive.mjs)

Stop 在原会话内推进未完成项，合法停靠后的跨空闲投递仍由原异步入口办理。Hook 通过一次鉴权的回环 GET 取得本地事实，旧有原生真人回复归档和停止事件各沿自己的写入入口办理。重复阻断以原生会话和线程分隔，指纹由阶段、候选和待办组成。确认有推进或到达合法停靠点后清零。到达重试上限、原生会话结束、回合中断或 API 失败时，如果原待办仍可办，控制端在写事务内复核指纹并保存 `agent.stopped`。回执不明时保留原操作键。[Stop 与告警取证](../how-to/operator-communication-delegation.md#主-agent-停靠与异常报告)
