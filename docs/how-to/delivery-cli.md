# 交付 CLI 与迭代试验操作指南

本页回答：如何从已有 GitHub Issue 发起单 PR 自动交付、只读验收、工作树交接、双切片收集与发布，以及如何运行本地迭代试验与平台化隔离基线。项目总览与交付验证见[README](../../README.md)。

## 单 PR 自动交付

### 从已有 GitHub Issue 开工

操作员可在控制仓为已登记项目保存本机控制端使用的 Temporal 地址。

```sh
npm run project -- temporal-address owner/repo 127.0.0.1:7233
```

省略地址即可回读配置，使用 `off` 可清除配置。在目标仓库运行 `xieshu task 17` 开始指定开放工单。首次开工可用环境变量 `TEMPORAL_ADDRESS` 为本次运行指定地址，已登记工单沿用原地址。

Linux 上，`xieshu task` 为每个工单启用一个 systemd 用户服务，回执包含单元名、任务 ID、状态目录、Temporal 地址、批准文件路径和 `starterContinuation`。`starterContinuation` 报告冻结发起会话的续办状态，状态为 `occupied` 或 `missing` 时 CLI 也会向 stderr 输出非 `eligible` 的原因。发起会话须位于目标仓库的 Orca 工作树内，跨仓库开工时 `starterContinuation` 为 `missing`，里程碑只写入任务对话时间线，不唤醒任何会话。启动器在安装单元前校验 `TEMPORAL_ADDRESS`，例如 `localhost:7233` 或 `[::1]:7233`。地址格式错误可在修正后直接重试开工。可在首次开工时用 `XIESHU_STATE_DIR` 指定状态目录。退出发起会话后服务继续轮询，用户管理器再次启动时接回未结工单。无人登录时启动用户管理器取决于主机的 linger 设置。

首次创建工单服务时，启动器会保留当前终端的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY` 和 `NO_PROXY`，也识别对应的小写变量。代理地址支持 HTTP、HTTPS、SOCKS5 和 SOCKS5H，仅保存无认证、无路径参数的端点。需要认证时请通过本机代理转发，避免将密码写入持久化服务配置。再次开工沿用已有单元的设置。

在 systemd 255 上，瞬态故障按 10 秒起步、最长 120 秒退避重启，10 分钟内最多启动 6 次。不可恢复的配置或登记错误以退出码 `78` 停止自动重启并取消自动启用。控制进程连接 Temporal 前，会校验地址格式，并核对生效的登记库、Temporal 地址和状态目录是否符合安装单元的签名。按原登记修正故障后重跑 `xieshu task <编号>` 可立即清除失败计数并接回原登记。重入保留既有启动配置，只有已退场的 `XIESHU_DELIVERY_ENGINE=v1` 会被剔除，只有显式指定不同的 `XIESHU_COMMUNICATION_HOME` 才会更新凭据目录。旧版首次开工若已留下签入非法地址的失败单元，维护者可核对并留存 `FragmentPath` 对应文件，移出该文件后重新加载用户管理器，再用正确地址开工。

工单结束后，控制进程取消自动启用并删除归属核验通过的 unit 文件。仍可用 `journalctl --user -u <单元名>` 查看此前日志，并在工作台回读登记。再次开工若发现原 Run 已终结，将同步终态后退出。前台 CLI 重入因取消、终止、失败或超时而结束的只读验收或父单协调 Run 时，仍以 `1` 退出。删除 unit 后重新启用时，启动配置依据调用方当前环境和原登记生成。已有原登记时，发起会话以登记中冻结的值为准。凭据文件仍保留在原目录。[控制进程恢复](../reference/architecture-delivery-flow.md#工单控制进程)

服务核对 GitHub 返回的仓库、工单类型和状态。Temporal 按仓库与工单号登记任务，然后 Orca 在独立分支创建关联该 Issue 的工作树，以建树计划固定的 Agent、模型和思维强度启动结构化聊天会话。[Agent 配置](workbenches.md#agent-配置)用于设置交付和验收角色。登记记录本机 `refs/remotes/origin/<目标分支>` 的 SHA。Orca 在创建时刷新该分支后，控制端核对 Git 分支创建记录，使用实际创建时的基准。若分支发生非快进移动则保留待核对。

已有进程管理器或需要前台执行时，可在可信控制树设置 `TEMPORAL_ADDRESS` 和 `XIESHU_STATE_DIR`，运行 `npm run task -- --issue 17 profiles/pilot.json`。该入口输出登记和交付任务 ID，并在命令运行期间服务本单的 Worker。其他平台的 `xieshu task` 沿用前台入口。

Orca 1.4.290 起，后台派工和派审默认使用 4330 的专属 Orca 发件终端。可在首次启动控制服务前设置 `XIESHU_ORCA_COORDINATOR_HANDLE` 指定在线终端。[后台派工的 Orca 协调终端](operator-communication-delegation.md#后台派工的-orca-协调终端)

普通单 PR 工单要求项目已接入本地登记库，由 `deliveryCoreV2` 办理。已登记的 V2 工单沿原 Run 恢复。旧交付引擎已退场，原登记和试验归档供回读。后续交付由操作员另开工单。[交付引擎退场决定](../adr/0002-retire-v1-delivery-engine.md)

v2 开工回执的 `registration` 是 `npm run delivery -- get`、`npm run delivery -- approve` 与 `npm run delivery -- accept-review-risk` 使用的登记 Workflow ID，形如 `<任务 ID>-intake`。`xieshu approval-path` 返回批准文件路径，文件内的 `workflowId` 填任务 ID 本身（无 `-intake` 后缀）。`approve` 回执确认接单，最终合并提交从该 Run 的状态读取。[原 Run 裁决](../reference/architecture-delivery-flow.md#52-版本隔离与原-run-裁决)

新建工作树的 Orca 显示名采用 `#编号 Issue 标题`，例如 `#17 修复候选检查`。显示名取自工单登记，在建树确认后尝试设置。Worker 委托树、澄清主题树和文档治理树同样命名，分别用本次委托已确认的角色、主题标题和治理任务。设置失败时 CLI 记录告警并继续开工，待补状态及原因记入登记库；存量树的归属回读与补名见[工作树盘点与补名](workbenches.md#工作树盘点与补名)。

试点项目可在可信控制端的项目清单增加 `"issueAdmission": "required"`。新登记在建树和派发前检查工单正文的目标、范围和验收条件。短方案可写在「方案」段落。独立方案在「方案文档」段落贴本项目的 GitHub 文件永久链接，含完整提交 SHA。支持的工单段落见[工单写法](../agents/issue-tracker.md#启用开工检查时的工单写法)。登记事件 #1 保存实际采用的工单版本和独立方案位置，Orca 首发简报引用同一版本。续办沿用原登记。

若维护者需要在开工前固定已审阅的版本，可为已登记仓库设置 `admission.requireApprovedRevision`。该字段默认关闭，可在项目或单 PR 容器配置。启用后，即使通用 `issue-policy` 为 `off`，首次单工作树登记也会核对完整任务卡。控制端 CLI 可独立于 DSH 宿主运行。

`requirement-clarification` 是另一项默认关闭的能力，用于 A 草稿澄清和经操作员批准的 A→B 调查。通过项目配置 `clarification.enabled` 启用，绑定对话后工作台和原主会话均可批准同一版调查。调查默认只读，整版批准可授权 Worker 使用当前宿主权限实跑。A 由用户经 `xieshu-flow` 显式启动，会话 Hook 只为有当前主题的会话注入引导。草稿、工作台审批、独立 Orca 验证树与恢复步骤见[需求澄清操作指南](requirement-clarification.md)。既有 A→D/EF/O 流程不变。

```sh
npm run project -- config show --repository owner/repo --json
# 用回读的 revision 代入下行，为本次修改分配操作键
npm run project -- config set --repository owner/repo --expected-revision "$revision" --operation-key "$operation_key" admission.requireApprovedRevision=true
npm run project -- issue-preview owner/repo 18
npm run project -- issue-approve owner/repo 18 "$reviewed_revision" "$decision_id"
npm run project -- issue-readback owner/repo 18
```

`reviewed_revision` 取维护者实际审阅的 `card.revision`，`decision_id` 标识该次决定。收到开工授权后，用目标仓库的项目清单运行上文的单树开工命令。若版本变化，用 `npm run project -- issue-diff owner/repo 18` 查看差异，重新预览并批准新版。双切片仍按通用工单策略登记，已开工任务沿原 Run 续办。[修订与定稿](../agents/issue-tracker.md#修订定稿与首次开工核对)

在同一 Temporal 服务、操作主机和状态目录，用同一清单重复运行命令会接回该登记。CLI 中断后也用原命令接手。普通 V2 工单在计划冻结后、尚未发起 `worktree create` 前若遇 `orca repo list` 或建树前 Git 查询暂态失败，会保持 `launching`（`verdict: "read-unavailable"`）并自动退避复用原计划恢复；若看到 `awaiting-worktree-reconciliation`，表示已跨过创建边界、身份/分支冲突或缺少写前证据，重入只用原操作键核对，不重复建树。工作台「任务对话」从登记库投影绑定与交付跃迁。开工回执中的 `registration` 用于下文的状态和批准命令。

### 只读验收

用 `--accept read-only` 为指定工单启动只读验收。已接入的项目可以直接使用原清单。只做验收的项目清单可写成 `{"repository":"owner/repo","baseBranch":"main"}`，也可显式配置 `containers.acceptance`。用 `npm run project -- plan onboard <清单>` 生成计划，再用 `npm run project -- apply <完整计划 ID>` 确认接入。基础项目重新启用接单时运行 `npm run project -- verify owner/repo`。本机源仓和会话 Hook 按项目注入文档装配。[项目注入](project-onboarding.md#受管项目注入)

```sh
npm run task -- --issue 25 profiles/pilot.json --accept read-only
```

同一 Issue 的只读验收与单 PR 交付各用自己的工作树、会话和任务对话。新验收由 `readOnlyAcceptance` 办理建树、绑定会话和结案回读。验收会话按简报中的实例坐标发送逐条结论，控制端回读到报告后返回 `phase: "closed"` 和回执事件序号。「任务对话」显示只读验收能力和报告，「真实交付」可回读原验收 Run。会话仍附着时保留工作树的只读保护。关闭或分离原 Orca 会话后，沿原命令重跑即可复核并释放保护。既有只读验收沿原登记续办。[只读工作树与回执](../reference/architecture-guards-and-hooks.md#强制护栏与工作树角色)

### 在已有工作树启动或交接 Claude

先用 `orca worktree show` 取得目标工作树的原生 `identity.key`。在可信控制树运行以下命令。每次逻辑派发使用一个稳定的操作 ID，重启时沿用相同的任务、切片、操作 ID 和简报。

```sh
npm run task -- writer start profiles/pilot.json "$workspace_identity" "$workflow_id" "$slice_id" "$operation_id" brief.txt
npm run task -- writer status profiles/pilot.json "$workspace_identity"
npm run task -- writer release profiles/pilot.json "$workspace_identity" "$workflow_id" "$slice_id" "$operation_id"
```

`start` 在拉起 Claude 前登记写入权，返回申请者、当前持有者和资源账本事件号。另一切片申请同一棵树时会读到 `busy`；不同工作树可以并行。启动结果不明时，再次执行原命令只读核对会话与最初的简报，证据不足时保留 `pending`。工单入口自动执行相同的登记，切片 ID 为 `delivery`。新版工单入口及 `writer start` 受这项约束。直接在 Orca 或终端手动启动进程仍由操作者管理。

交接时先在 Orca 关闭原会话，再用原操作 ID 执行 `release`。仅当原会话已脱离、工作树上也没有其他会话时，才释放已确认的写入权。完成一次回答（`done`）后仍挂在树上的会话会继续占用。下一位执行者使用自己的操作 ID 再次请求；已释放的旧操作只能回读自己的终态。账本保存在原仓库的 Git 共享管理目录，切换终端或任务状态目录后仍可核对。

### 查看与批准单 PR 交付

若原 Run 显示 `worker-session-stopped`，检查绑定工作树与会话的最后一轮错误，在原会话继续完成交卷。若显示 `reconcile-required`，保留原键等待回读。若显示 `block-for-human`，先核对具体拒绝或冲突原因。[恢复条件与回执](../reference/architecture.md#外部操作的裁决与恢复)

交付管理命令保留 `get`、`approve` 与 `accept-review-risk`。原 V1 手动信号 `event candidate|ci` 和 `stop-base-sync`、`reconcile-feedback`、`reconcile-publication`、`reconcile-merge` 已退场。V2 自动发现候选、观察 CI 并沿原操作键对账。[退场决定](../adr/0002-retire-v1-delivery-engine.md)

用 `npm run delivery -- get <任务 ID>-intake` 查看原 Run。首次推送、创建 PR、返修反馈、重测和合并均先保存门禁意图。外部回执不明时，原 Run 沿原门禁操作键核对并继续等待。用状态的 `stage`、`gateId`、`verdict`、`reason` 和 `target` 定位实际等待原因和受影响的仓库、PR、分支及候选。

普通单 PR 工单默认启用 3 轮发布前审查停损熔断。在「容器配置」的项目和单 PR 容器编排区设置 `review.maxReviewRounds`，也可用 `project config set` 写入整数或用 `project config unset` 恢复继承。每个新登记的 Run 固定本次有效轮次。前 `maxReviewRounds - 1` 次发布前审查打回通过 `author-feedback@v3` 附带紧凑历史失败记忆与重复失败软停损引导返回原会话；达到第 `maxReviewRounds` 轮时原 Run 停止自动返修并进入 `phase: "awaiting-review-risk-decision"`（`reason: "review-round-limit-reached"`）。若维护者核对未清阻塞发现后确认按风险接受放行，受管单 PR 可直接在工作台「任务对话」页填写风险接受理由并点击「按风险放行」（4330 经 `POST /v1/threads/{thread}/review-risk-acceptances` 回读原 Run 实况确认处于 `awaiting-review-risk-decision` 且完整候选 SHA 匹配后，以确定性 `updateId` 发送 `acceptReviewRisk` Update 并落本地回执；只读验收与切片子交付不走该入口，主会话不得代录），或在命令行提交 `npm run delivery -- accept-review-risk <任务 ID>-intake '{"repository":"owner/repo","sha":"<完整40位SHA>","decisionId":"<单行决定ID>","reason":"<风险接受理由>"}'`（同 `decisionId` 幂等，换 SHA 自动失效）。放行后原 Run 在同一候选上重新执行 `pre-publish`（`candidate-base`、`push-initial-candidate`、`publish-candidate` 照常执行，`candidate-review@v4` 核验放行决定）并在后续 `pre-merge` 的 `merge-review@v4` 与合并前复核中一致认可。

收到对仓库、PR、完整 SHA 的明确决定后，受管单 PR 可直接在工作台「任务对话」页点击「批准合并」（4330 经 `POST /v1/threads/{thread}/merge-approvals` 回读原 Run 实况、原子写入同格式 `approval.json` 并向原 Run 发送确定性 `approve` Update，无需回命令行；只读验收与切片子交付不走该入口，主会话不得代录），或由操作员在命令行运行 `xieshu approval-path <工单号>` 回读原登记的批准文件位置并保存原件。文件包含 `action=merge`、`workflowId`、`repository`、`pr`、`sha`、`decisionId` 和 `source`，其中 `workflowId` 填任务 ID。用 `npm run delivery -- approve <任务 ID>-intake '<决定 JSON>'` 提交 `repository`、`pr`、`sha`、`decisionId` 和 `source`，沿用开工回执中的 `TEMPORAL_ADDRESS`。

CLI 依次使用命令末尾的 `--approval-file <路径>`、环境变量 `PILOT_APPROVAL_FILE` 或原登记的受管单 PR 状态目录定位批准文件。定位到文件路径后，CLI 先只读核对上述七项绑定，PR 编号须为 JSON 数字。文件缺失、不可读、JSON 无效或字段失配时，命令在连接 Temporal 前以非零状态退出，并提示预期文件路径和 JSON 结构。操作员核对并保存原件后可重试命令。

收到 `accepted` 后，原 Run 继续重测、复核及合并。运行端在重测前再次核对批准原件，即使 CLI 无法解析本地路径也需要此项证据。原件暂不可用时，门禁保留原操作键等待重试，恢复原件后可继续。原件与批准绑定冲突时门禁阻断。用 `get` 查最终 `phase: "merged"` 与 `mergeSha`。[分离式门禁与原 Run](../reference/architecture-delivery-flow.md#52-版本隔离与原-run-裁决)

在 PATH 中提供 Temporal CLI 后运行 `npm run test:integration`，也可用 `TEMPORAL_CLI` 指定可执行文件。全量入口通过 `scripts/run-integration.mjs` 并行执行四套回归：独立只读验收、父单协调与唤醒网关、V2 交付核（含恢复场景）、工单及切片发布入口（可用 `XIESHU_INTEGRATION_CONCURRENCY`、`XIESHU_ENTRYPOINTS_CONCURRENCY` 调整并发度，CI 矩阵也支持通过 `<套件>:1/2` 对工单入口分片并通过 `scripts/run-unit-shard.mjs` 对全量单测分片）。测试启动隔离 Temporal，使用临时 SQLite、Git 工作树和 Orca、GitHub 响应夹具。正式迭代试验另按 16 个固定场景对照基线与候选。[迭代试验](#每次迭代的流程试验)

工单入口回归在回环端口 4328 和 4330 均无监听时验证受管工单默认开工、发布和原 Run 续办。若本机正在运行这两个服务，可在私有回环网络运行集成回归。

## 何时用 strict、何时用 open

| 场景 | 路径模式 | 范围与检查 |
| --- | --- | --- |
| 常规 T2/T3 工单 | `open` + `guardFloor.deny` | 工单写预期模块目录与主要文件。`open` 不逐文件核对允许清单，候选验收时按实际 diff 说明差异。 |
| 并行切片、T1 纯文档、窄返修 | `strict` | 逐个列出允许修改的文件，包括本单需新增的文件。切片使用执行计划的 `allowedPaths`，严格白名单按精确文件路径匹配。 |

两种模式都执行 `guardFloor.deny` 和敏感路径规则。已安装的提交钩子会阻断 `guardFloor.deny` 命中和 `strict` 清单外的路径。其他敏感路径在本地提交时提示，发布前按候选 diff 和引入的提交历史执行阻断。[护栏下界](../reference/architecture-guards-and-hooks.md#强制护栏与工作树角色) · [敏感路径门禁](../explanation/design/precommit-smoke.md#普通工单路径门禁)

单工单在开工登记时固定项目路径白名单的启停状态和有效护栏。项目白名单启用时使用 `strict`，停用时使用 `open`；若有效 `guardFloor.allow` 已固定白名单，仍使用 `strict`。工单的「纳入」与「排除」写法见[工单模板](../agents/issue-tracker.md#启用开工检查时的工单写法)。

## 并行收集两个切片的候选

在 Orca 准备两棵独立工作树和分支，取得各树的原生 `identity.key` 和准备开工时的完整 HEAD。操作员在可信控制树保存项目清单和任务计划。两份文件都放在候选树之外。设置 `TEMPORAL_ADDRESS`，用相同的计划启动或恢复同一父任务。

```sh
npm run task -- --slices <父任务ID> <计划.json> <项目清单.json>
```

计划的 `slices` 包含两条记录。每条记录填写 `id`、`workspaceIdentity`、`baseSha`、`allowedPaths` 和 `brief`。切片路径必须在项目清单的范围内。项目清单中的 `src/foo/` 可授权切片使用 `src/foo/test/` 或 `src/foo/index.mjs`。操作员确认工作树位于各自的基线，且工作区干净，再启动收集。会话按派发简报在末行回报 `XIESHU_CANDIDATE <父任务ID>/<切片ID> <完整SHA>`。

目录前缀切片的拆分 PR 返修依赖源收集 Run 的本地登记和原 writer 策略。两份证据核对一致后，返修观察和推送前均按原严格白名单及 Floor 检查。Floor 缺失或与源 Run 失配时拒绝继续。

父 Workflow 等待两个切片的候选。在各自的工作树、执行会话和写入权均已确认后，协枢才接受归属正确、与当前 Git HEAD 一致、继承原基线且变更在该切片范围内的提交。同一会话中的错归属与重复回报保留 Temporal 事件。候选收齐后，状态为 `ready-for-integration`（待整合），操作员可在「真实交付」查看父任务及两个切片的回读证据。

### 从一张 GitHub Issue 开工两个切片

GitHub 上登记一张 Issue，两条切片写在同一份执行计划里，各有工作树和执行会话。用同一项目清单和上述计划格式。操作员先确认两块可以并行，允许路径互不重叠。`src/foo/` 与 `src/foo/test/` 或 `src/foo/index.mjs` 均有重叠。`src/foobar/` 则可以独立派发。每条 `brief` 写清本切片承担的工单验收项和验证方式。

```sh
npm run task -- --issue 17 --slices <计划.json> <项目清单.json>
```

协枢核对目标仓的开放 Issue，固定工单标题与正文的摘要、两条切片计划及工作树绑定。单 PR 和双切片共用仓库与工单号的登记键，首次登记后沿原入口和原计划续办。两条执行简报都链接同一张父工单，执行以各自已确认的切片简报和范围为准。

启用开工检查后，父工单可以把验收项写成 `- AC1：…`、`- AC2：…`。每条切片计划加 `"acceptanceIds": ["AC1"]` 这类引用。两张简报各带所负责的验收项，共同指向父工单和同一份方案版本。

收齐后，用命令返回的父任务 ID 和 Run ID 发布。父工单会显示在「真实交付」，生成的切片 PR 正文也会以普通引用关联该工单。待所选发布方式的合并回执齐全、整体验收通过后，由操作员关闭工单。

### 发布已收齐的两个切片

取父任务的 ID 和已经进入「待整合」的收集 Run ID。保持原项目清单，并由操作员在命令里指定交付方式。

```sh
npm run task -- --publish-slices <父任务ID> <收集RunID> split <项目清单.json>
npm run task -- --publish-slices <父任务ID> <收集RunID> combined <项目清单.json> <整合树identity> <整合基线完整SHA>
```

- `split` 用原来的切片分支和已验收 SHA 各发一个 PR。两条交付分别等待各自的 CI 和人工决定。
- `combined` 在一棵独立、干净且没有执行会话的 Orca 工作树整合两个候选。这棵树从要交付的目标分支基线开出。整合保留两个原候选作为 Git 祖先，PR 正文记录两份来源。若 Git 给出冲突，父任务显示冲突路径。目标分支仍受 GitHub 交付门禁保护。

同一个收集 Run 的发布方式和初始候选在首次启动后固定。新 V2 发布进程中断时可以用原命令接回。旧 V1（`autoSinglePr`）切片发布已停止接回，历史可在工作台只读回看。启动结果列出发布父 Workflow `slicePrDelivery` 和各 `deliveryCoreV2` 子交付的 ID。用 `npm run delivery -- get <Workflow ID>` 查父发布或子交付。每个子 Run 在自己的状态目录保存门禁意图、跃迁及人工决定，可以在 4330 未运行时独立推进。批准前写入该目录的 `approval.json`，文件的 `workflowId` 填子交付 ID。用 `approve <子交付 ID> '<决定 JSON>' --approval-file <路径>` 提交批准，CLI 按[单 PR 批准](#查看与批准单-pr-交付)所述核对原件。收到 `accepted` 后，子 Run 先请求并核对合并前重测，再执行合并。所有子 Run 合并后，父 Run 才返回合并完成。

分开发布时，如果原收集回执保存了切片允许路径，子 Run 支持一次 CI 返修。失败反馈发回原 Orca 会话，候选回报继续使用原切片标记。修复提交须包含失败 SHA 和当前目标分支的历史，并且相对目标分支只改该切片允许的路径。子 Run 更新原 PR，检查通过后等待对新 SHA 的批准。第二次 CI 失败、合成候选的 CI 失败，以及缺少切片路径证据时的 CI 失败，均保留失败证据并转人工处理。工作台同时提供历史 V1 切片交付的只读回读。

## 每次迭代的流程试验

在 Linux x64 上运行 `npm run experiment:setup` 安装固定版本的 Temporal CLI。执行 `npm run experiment` 后打开输出目录里的 `report.html`，或让 agent 读取同目录的 `manifest.json`。默认用当前提交和它的第一父提交作对照。也可以指定两个已提交的版本。

```bash
npm run experiment -- --base <基线提交> --candidate <候选提交>
```

16 个场景组成以 `deliveryCoreV2` 为交付核的试验矩阵。S01–S10 直接运行一条单 PR 交付，S11 从受管工单默认入口运行一条交付，切片发布用该交付核运行子任务。清单的 `workflow` 记录为 `deliveryCoreV2`，工作台仍可回读以 `autoSinglePr` 归档的旧轮次。

S11 在临时项目登记库上，从已有 Issue 并发启动两个 CLI 进程。模拟 Orca 建树并启动会话后丢失回执。原 Run 进入待核对，两个进程停止。相同命令重启后沿原操作找回工作树与会话、接入任务对话、读取候选并核对关联工单的 PR。取证时原 Run 等待 CI。

S12 在真实临时 Git 工作树上启动独立的交付 CLI 进程。试验在模拟 Orca 收到启动请求后终止持有者进程，核对竞争、只读恢复、明确释放与旧操作重放。可从工作台回读申请者、持有者、拒绝原因、CLI 回执与模拟传输次数。

S13 用本地 Temporal 和真实 Git 工作树运行父 Workflow。A 的候选先通过，B 的会话送回错归属的回报。重启 Worker 后用原 Run 等待 B，回读重复和越界拒绝，确认 B 的合法候选后进入待整合。工作台关联两棵树、两份候选与 Temporal 原始事件。

S14a 和 S14b 分别以 `split` 和 `combined` 发布一组已验收的切片。两轮都在等待批准时重启发布 Worker，并使用临时 Git 远端与模拟 GitHub 核对 PR 数量、串错批准被拒及合并结果。

每次试验从 Git 导出两版源码，为每一版安装锁定的依赖，再用同一份试验驱动启动独立的本地 Temporal。S01–S10 使用真实的分离式门禁执行器、独立临时 SQLite、临时 Git 远端及 GitHub Activity。覆盖首绿、CI 失败返修、同一失败 SHA 重复回报、作者反馈回执丢失、返修推送回执丢失、合并回执丢失、首次建 PR 回执丢失、首次推送回执丢失、已知 PR 详情暂不可读，以及获批候选的重测暂时待定。回执丢失场景重启 Worker 后沿原 SQLite 意图键回读，核对反馈外发、Git 推送或模拟 GitHub 请求次数。返修推送已生效而 PR 详情仍返回旧 SHA 时，原 Run 等待 PR HEAD 确认后才检查修复候选。合并证据关联原仓库、PR、完整候选 SHA、人工批准和重测轮次。两侧分别保存 Temporal 历史、最终采样状态、意图及传输记录。Orca、GitHub 和人工决定使用本地夹具，合并仅更新临时远端。

报告列出产品提交、工作流及依赖锁摘要、试验驱动版本、Worker 构建、业务步骤与对应历史事件。归档清单保留业务步骤和关联事件摘要，完整历史随取证包保留。先看各场景的首处分叉，再用事件编号核对原始记录。缺少可比较历史时会显示原因。一侧已有工作流但场景失败，命令返回非零并保留已取得的证据。基线还没有该工作流时可以为候选建立首份记录。

本地可用 `node bin/product-flows.mjs --manifest <试验目录>/manifest.json` 预览通过的流程表。传入 `--out <文件>` 可另存预览。

本地记录默认位于 `$(git rev-parse --path-format=absolute --git-common-dir)/experiments/`，同仓库的工作树共享，重跑产生独立目录。需要指定位置时传 `--out <新目录>`。其他平台可用 `TEMPORAL_CLI` 指向现有的兼容 CLI。运行未提交的流程改动前，请先提交一个本地候选，报告会精确绑定该提交。

GitHub 在触及交付核心、试验驱动或集成路径的 PR 更新、推入 main 或手工触发时运行这组对照。新建或重新打开 PR 时与目标分支比较，随后每次更新优先与该 PR 的上一个候选比较。先前的提交通常可从 Git 历史取得；若强推后无法取得，使用目标分支并在 manifest 记录原因。main 推送使用推送前后的两个提交。完整证据包随 Actions 运行保留 90 天。默认分支启用归档工作流后，每次本仓 PR 或 main 试验的精简报告会追加到 `experiment-history` 分支，按提交、运行号与重试次数索引。

### 平台化隔离基线

```bash
node scripts/baseline-4449faf.mjs --smoke
node scripts/baseline-4449faf.mjs --samples 120
node scripts/baseline-4449faf.mjs --independence-only
node --test test/integration/baseline-4449faf-hooks.test.mjs
```

基线脚本将 JSON 摘要及 S11 回读证据写入临时目录，摘要中的 `reportPath` 和 `evidenceDir` 指向文件位置。正式采样每组默认 120 次，冒烟每组 1 次。冷路径从独立 Node 进程启动，热路径预加载后预热 8 次，报告 nearest-rank p50、p95、p99 和判定次数。锁竞争在两份夹具库上分别持有 60ms 的 SQLite `IMMEDIATE` 与 `EXCLUSIVE` 写事务，并采样四类 Hook 和第二个写者。每组的 `overlapped` 统计在持锁窗口内开始的观察调用，`missedOverlap` 统计错失窗口的次数。每个样本最多尝试 5 次，连续错失则退出并报错。

在默认 `npm test` 中，基线单测只验证 CLI 参数和工作区来源字段。上面的独立 Hook 集成测试执行真实冒烟采样，核对冷热路径、锁竞争统计和错失持锁窗口的处理。

只采样 Hook 可加 `--hooks-only`。独立性探针需要 Linux、Bubblewrap（`bwrap`）和 Temporal CLI，可用 `TEMPORAL_CLI` 选择二进制。探针在私有回环网络中复用 S11，核验 4328 在运行前后均无监听，通过 `npm run task -- --issue 17` 真实启动本地 Temporal 工单和交付 Run，使用 Orca、GitHub 替身及临时 Git 远端。两种探针都使用隔离配置。用 `--product <已安装依赖的检出目录>` 可采样另一个提交，例如 `4449faf`。默认要求产品检出干净，报告记录 `revision` 和 `dirty: false`。如需测量含未提交改动的检出，显式传入 `--allow-dirty`，此时报告以 `dirty: true` 标注工作区来源。
