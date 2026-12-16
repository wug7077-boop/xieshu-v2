# 交付 CLI 与迭代试验操作指南

本页回答：如何从已有 GitHub Issue 发起单 PR 自动交付、只读验收、工作树交接、双切片收集与发布，以及如何运行本地迭代试验与平台化隔离基线。项目总览与交付验证见[README](../../README.md)。

## 单 PR 自动交付

### 从已有 GitHub Issue 开工

在可信控制树运行 `xieshu daemon`，或使用已安装的同一守护进程。默认监听回环地址 4330。守护进程需要访问登记库、本机 Orca、Git 和已登录的 GitHub CLI。先确认项目状态为 active、已登记 CI 工作流和必需 job，并且对应源仓能通过 Orca 唯一定位。

操作员确认开工后，在目标仓运行 `xieshu task 17`。此操作会创建真实 Run。保留回执中的 `runId`，后续用 `xieshu run show <runId>` 查看进度。普通开工命令重复提交可能创建另一个 Run。来自[巡检整改](quality-remediation.md)的任务按原确认值回读，受理时会核对同仓工单是否已有在途办理。

默认单 PR 流程从登记库读取仓库和路径策略，按工单号核对开放的 GitHub Issue，创建独立工作树并启动执行会话。交卷需要回报任务标记和与工作树 HEAD 一致的完整 SHA。发布和合并由守护进程办理。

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

守护进程重启后按原 Run 继续。即使列表第一页看不到任务，也可以用 `xieshu run show <runId>` 核对中断步骤的 `run.recovered` 事件。重测和合并请求回执不明时只回读，不重复提交。按步骤的 `pendingOpKey` 回读原工作树、会话或 GitHub 回执。不要为补回执再次派工。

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

用 `xieshu run show <runId>` 查看任务、步骤和等待项。独立审查回执格式错误或会话异常退出时，系统最多补派一次，再次异常进入 `review_risk` 等待。维护者可以在编排看板裁决，或使用 `xieshu run resolve <waitId> <裁决.json>`。接受风险须提供原因和对应候选 SHA。

在 `approval` 等待项核对仓库、PR 和完整候选 SHA。获得明确合并授权后，使用上述裁决命令提交含 `action`（值为 `approve`）、`repository`、`pr`、`sha` 和唯一 `decisionId` 的 JSON。控制端从 SQLite 回读已裁决的等待项，重测原 Actions 运行并在合并前核对最新目标分支。候选变化后原批准失效。

首轮 CI 和重测均只接受 `passed`。`pending` 等待后重查，`failed` 反馈给作者，缺失或未知的状态以 `invalid-ci-status` 停止流程。步骤返回值缺失或状态未知时记为 `invalid-step-result`。未声明恢复动作的失败步骤会结束 Run 并释放内核锁，可从 `run.failed` 事件查看原因。

遇到“原重测操作”或基点变化的拒绝，先核对原仓库、PR、候选、基点、CI 运行号和尝试次数。外部写入回执不明时沿原操作键只读核对，不手动重发。对已变化的候选重新取得授权，重测须针对实际目标基点。详见[重测恢复](../reference/architecture-delivery-flow.md#合并前重测)。

运行 `npm run test:integration` 验证临时 SQLite、4330 路由、DSH 看板、冷重启恢复和多流程调度。Orca 与 GitHub 使用隔离响应。

### 调查审批、子任务与取消

在编排看板核对主题、草稿版本和只读调查简报。通过 `xieshu run resolve` 批准或拒绝时，从当前等待项的 `binding` 原样复制 `repository`、`topic`、`draftVersion`、`scopeDigest`，并提供 `action` 和唯一的 `decisionId`。绑定不符会返回 409。旧版调查卡缺少绑定时，取消原任务并重新发起调查。项目必须在派发时开启 `clarification.enabled`。

调查回复中须提供 `findings` 数组。无发现时填写 `[]`，有发现时每项填写 `title` 和 `status`。缺少状态或格式无效会导致调查失败。在 `xieshu run show <runId>` 中查看 `child.escalated` 定位阻塞的子任务，再查看其步骤与错误。人工审批的开启和裁决会通知已绑定的原主会话。

并行计划的所有子任务都应使用父任务的仓库，可以省略子任务的 `repository`。内核根据子任务状态处理 `children_join`，根据锁的实际归属处理 `resource_lock`。两者不接受人工裁决。

执行 `xieshu run cancel <runId>` 后，`cancelledRunIds` 列出已取消的任务，`cancellingRunIds` 列出仍在回收的任务。存在待回收任务时接口返回 202。使用 `xieshu run show <runId>` 核对原会话和锁。普通 Orca 聊天仍在工作时，守护进程会等待该轮结束。需要提前中止时，在 Orca 核对原会话并停止该轮，等待守护进程确认。出现 `session-release-unconfirmed` 时保留工作树与原始回执，避免另起写者。

### 生产发布裁决与回滚

使用已接入部署器的 `deploy-verify` 流程时，从编排看板核对生产环境与候选。看板会随批准或拒绝回传绑定的 `environment`。使用 `xieshu run resolve <waitId> <裁决.json>` 时，带上等待项中的 `repository`、完整 `sha` 和原样的 `environment`，并设置唯一 `decisionId` 和 `action`（`approve` 或 `reject`）。环境缺失或不匹配会返回 409，原等待项保留。单 PR 合并审批无需填写环境。

拒绝后不发布生产。提供了 `previousSha` 时，流程尝试回滚预发。若出现 `rollback-ownership-conflict`，先用 `xieshu run show <runId>` 查看环境、预期版本和回读结果，再核对当前发布任务，避免覆盖后续发布。[部署器约定](../reference/architecture-delivery-flow.md#部署回滚的版本归属)

部署或回滚超时后，用 `xieshu run show <runId>` 查看步骤的 `pendingOpKey`。流程沿该键回读，期间不要重新发起发布。若出现 `deployment-receipt-unknown`，用原键在部署端查明执行结果。若出现 `deployment-target-mismatch`，核对错误中的 `field`、`expected` 和 `observed`。回滚时同时查看 `rollback_<环境>` 和 `verify_rollback_<环境>` 两份产物，分别确认恢复版本和健康检查。[回执要求](../reference/architecture-delivery-flow.md#部署与验收回执)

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

先提交本地候选，再运行 `npm run experiment`。默认记录 HEAD 与其父提交，结果写入 `manifest.json` 和 `report.html`。试验执行当前控制树的微编排内核、交付和看板测试，包括 CI 非法回执、审查补派、失败收尾以及默认守护进程的外部回执恢复。外部操作使用替身。基线提交仅作为版本记录，试验不会另行检出基线运行。

本地记录默认位于 `$(git rev-parse --path-format=absolute --git-common-dir)/experiments/`，同仓库的工作树共享。需要指定位置时传 `--out <新目录>`。候选须为当前检出的 HEAD。运行 `node bin/product-flows.mjs --manifest <清单路径>` 可预览本轮流程表。

GitHub Actions 将仓库、运行号和尝试次数写入本轮清单。主线归档先核对这些绑定、完整候选 SHA 和各场景的通过证据，再生成流程表。证据包随 Actions 运行保留 90 天，归档工作流按提交与轮次写入 `experiment-history` 分支。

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
