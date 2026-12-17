# 项目接入、存储模型与退出边界

本页维护协枢 V2 受管项目的注册表、容器与实例模型、SQLite 日志模式、配置读写、文档治理派发及工作树命名约定；总览见[三层职责和迁移边界](architecture.md)。

## 项目接入和退出

项目管理属于可信控制端。单个控制端在共享的 SQLite 注册表中保存经操作员确认的计划、项目清单版本和接单记录，按 GitHub 仓库身份核对外部写入。目标仓引导和可选控制仓清单分别发布普通管理 PR，由维护者审核。计划和文件范围固定，管理分支以原计划派生，GitHub 回执丢失时先按同源分支与标记找回。合并和生效分别回读。

注册表保留旧进程读写的两列 `projects(repository, data)`。新进程调用 `save(project)`（原入口 `put`）时，在同一同步事务内按仓库更新项目资料、维护独立的 `project_identities` 身份根，并按项目配置登记业务容器。基础项目只需 `repository` 与 `baseBranch`，只有配置了单 PR 业务的项目才需要默认单 PR 容器。旧进程仍可执行 `INSERT OR REPLACE INTO projects VALUES(?,?)`。仓库已分配的 `project_id` 在资料更新后保持稳定。

基础项目的接入计划按 GitHub 仓库 ID 和目标分支提交确认，确认计划后即可接单。项目从接入验收或暂停恢复到 `active` 时，在保存状态的同一个短事务核对登记库的 `injection_leases`。项目可能共用同一 Git 公共目录或用户级 Hook，登记库中存在 `active` 或 `recovery-required` 卸载租约时，新的需求者须等原卸载或恢复确认后再激活。

每个项目可拥有多个命名配置（`containers`），每个容器可拥有多个业务实例（`instances`），实例的外部资源登记在 `resource_bindings`。三层父子引用使用 `ON DELETE RESTRICT`，实例和资源绑定以包含父级身份的复合键确定归属。删除父项前须先处理子项。`lifecycle_tombstones` 记录待清理与已完成的墓碑。工作流与沟通线程的旧键在各项目内唯一，反查时须同时提供项目身份。默认单 PR 工单沿用原工单线程键。显式指定项目、容器与实例时，三者共同确定线程；独立任务的默认线程键包含仓库作用域。已登记的裸任务键仍可按原仓库读回。

容器声明支持按 `businessType` 与能力集合区分单 PR 交付、多 Agent 协作与只读调查等场景（旧 `src/business/acceptance/` Temporal 只读验收 Workflow 已按 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) 退场，由微编排内核的只读子 Run 统一承接）。通信读模型和工作台按实例与容器的能力选择页面内容。[容器配置契约](../../src/platform/contracts/container-config.mjs)

控制端调用 `drainContainer` 或 `drainInstance` 时，登记库在短写事务内将目标置为 `draining` 并提升代际，此后新准入、实例、资源和线程绑定受该作用域约束。引擎在事务外调用只读在途 Run 探针并核对源仓写权库；探针须返回在途 Run 数组，缺少探针、查询失败或源仓写权库不可读均留下 blocker。登记库同时核对未办结操作、子实例、待发唤醒与未释放的绑定。结清后，第二个短写事务复核代际和本地记录，原子保存目标状态及 `pending` 墓碑。受管元数据收尾钩子在事务外按墓碑 ID 幂等执行，完成后记为 `completed`。中断后上层可用同一 ID 调用 `resumeLifecycleTombstone` 接续；共享仓库、队列、会话和数据库均保留。[删前栅栏](../../src/control/lifecycle-drain.mjs)

[登记库选择](../../src/agents/registry-location.mjs)默认使用 `~/.local/state/xieshu/projects/registry.sqlite`。可信控制端可用 `XIESHU_PROJECT_STATE` 指定绝对路径。工作台向记录插件显式传入选定的路径，代码治理从登记的工作树和显式检出查找证据。

`openProjectStore` 的每个连接均启用 `PRAGMA foreign_keys = ON`。可写打开先查询目标表、索引和旧记录的回填状态，发现缺项或漂移才取得写事务并复核。已迁移的库在另一连接持有 RESERVED 写锁时仍可按默认模式打开查询。显式运行 `backfillProjectIdentity(filename)` 可在旧进程写入后再次对齐；对同一工作流的所有操作，仅当全部完成才将实例记为关闭。调用 `foreignKeyCheck(filename)` 只读执行 `PRAGMA foreign_key_check`，结果为空数组表示没有外键违例。

部署态 `registry.sqlite` 和源仓 `writer-claims.sqlite` 均使用 `journal_mode=delete`（rollback journal）。只读验收的资源绑定和源仓标记经 `ATTACH` 在同一同步事务提交。非 root 的实测矩阵中，干净关闭后的 DELETE 库在 `0700`、`0500`、`0555` 目录首次只读连接均成功；没有现成 WAL/SHM 文件时，WAL 在两个只读目录返回 SQLite `1544`（部分环境报 `14`）。两种模式均在短写锁竞争下完成并发读取和写入，并在 SIGKILL 后恢复已提交数据。rollback 库存在热日志时，只读连接拒绝读取，可信写端恢复后方可读回。源仓写权库的并发申请、释放与 Git Hook 读取无 `SQLITE_BUSY`。生产连接按实际库状态恢复，事务中不跨异步操作。[日志模式矩阵](../../test/sqlite-journal-matrix.test.mjs)

沟通写命令在登记库的同一短同步写事务（`BEGIN IMMEDIATE`）中核对操作键、执行领域变更并写入 `command_receipts`。回执按作用域、调用主体和操作键唯一标识，保存命令类型、规范化载荷的摘要及原回执。同键重试先核对类型和摘要，匹配时取回原结果，即使对象版本已经推进也不会重复追加事件。类型或摘要变化返回 HTTP 409（`idempotency-payload-mismatch`）。新操作继续核对其版本前提和待答状态。

4328 通过服务端 `@xieshu-v2/daemon-client` 请求 4330 的配置、Agent 和项目暂停的写入口。沟通控制端在 CLI 装配时注入处理器，只受理 `workbench`、`operator` 凭据。仓级命令在写事务内核对授权与登记，再回放或写入回执。仓库未登记或已退出时返回 403。状态、变更序列和操作键回执在同一短同步事务内提交。载荷冲突返回 409。控制端配置错误、不可达或超时时，4328 返回带错误码和操作键的 503。

高权限本机操作 `injection apply`、`git-hooks`、`smoke`，以及涉及 GitHub 的 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 沿用本机 CLI。审查模型目录及项目巡检提供只读入口。

登记库用 `change_stream.change_seq` 为项目、容器、实例与线程等订阅读模型的变更统一排序。变更记录与源数据在同一事务提交，本地 CLI 与 4330 共享这条序列。4330 的 `GET /v1/events` 从 SQLite 分页轮询，每个 `change` 帧以该条的 `change_seq` 为 SSE ID，并按写入时保存的载荷回放。验收报告随写入报告的 `instance.updated` 帧发送，也可通过当前快照读回。客户端可按 `repository`、`threadId` 限定范围，服务按授权过滤每条记录。`Last-Event-ID` 优先于 `afterSeq`，两者均表示已消费的非负整数游标。登记库的 `pruneChanges(keepLast)` 按全库最近的变更条数裁剪，传入零可清空增量历史。裁剪后无法补齐增量时，服务在一个读事务中取得授权快照及其水位，以该水位为 `snapshot` 帧 ID；后续只发送水位之后的变更。轮询间隔和网络发送均在事务外，断连即结束该连接的轮询。

4330 的 `GET /v1/config/{global,project,container}` 与本地 `project config show` 共用控制端读用例。项目和容器请求带 `repository`，容器请求还带 `containerId`。返回值包括声明、覆盖、有效值、来源、覆盖修订号及仅含当前作用域或业务类型适用项的字段说明 `fields`（含 `path`、`label`、`kind`、`group`、`scopes` 等元数据）。有效修订号仍是解析后的值、来源和 Floor 的摘要；写回执与 `command_receipts` 不含 `fields`。项目视图也列出可配置容器。仓级请求要求 `workbench` 或 `operator` 的登记仓授权。全局请求要求同类凭据有显式 `global` 授权。

`POST /v1/config/{global,project,container}` 和本地 `project config set|unset` 复用同一写用例。在同一短同步事务内先核对授权和迁移阶段，然后按身份和 `operationKey` 回读 `command_receipts`。同键同载荷回放原回执，同键异载荷返回 409。新操作按 `expectedRevision` 提交，冲突返回 `revision-conflict` 及当前 `revision`。仓级写入同时复核仍在生命周期内的子容器覆盖，冲突返回 422 和具体容器，整笔回滚。墓碑容器保留历史覆盖，项目写入跳过这些覆盖。全局偏好独立解析与保存，无需读取仓库或容器配置。无变化的写入只登记操作回执。清除末项时保存规范空配置并递增修订号。仅 `cutover-frozen` 和 `retired` 阶段接受修改。

离线 CLI 在写锁内核对权威阶段，然后在同一事务中补齐登记结构与触发器。配置表经同事务触发器投影为 `global-config`、`project-config` 和 `container-config`。变更记录固化仓库、项目与容器授权维度，只包含身份、Schema 版本、修订号、时间和区块名。历史事件按写入时的归属过滤，授权快照使用相同维度恢复当前配置元数据。客户端收到相关事件或快照后重新查询配置视图。

新登记库初始化为 `retired`。已切权的 `cutover-frozen` 库保留冻结归档，普通开库只补齐现行登记结构。退役入口 `project config retire` 在只读预检中核对冻结触发器、归档摘要、当前有效配置和数据库完整性。切权后的合法配置修改可继续保留。显式 `--apply` 在一个短事务内删除旧触发器和归档表，保留 `source_digest`、记录 `retiredAt`，并复核外键再提交。已正确退役的库重复执行会返回幂等成功。[配置退役操作](../how-to/project-onboarding.md#配置盘点与退役)

执行入口解析三层配置和 `agent_profiles`。退役保留 `change_stream` 的历史增量及其原授权维度。旧游标落在裁剪范围时按当前授权快照恢复，快照只包含现行订阅读模型。容器既无声明 Floor 也无显式 Floor 覆盖时，路径绑定保持原项目策略。项目路径编辑在提交前检查子容器的有效 Floor。

文档治理台账已收口至 `@xieshu-v2/repo-governance` 的单仓 Tab 2（`/xieshu/repo-governance/`），旧 `@xieshu-v2/document-governance` 仅保留 `/xieshu/governance/` → `/xieshu/repo-governance/` 的 308 跳转，工作台启动器不再托管 `governance-worker`。文档体检核心将只读冻结的 `docs/history/` 排除出 160 份待核对硬上限，跨仓读取优先复用本机 Orca 源仓对象库，补齐 `docs/explanation/` 体积预算与 `docs/other/` 积压统计，并接通 `forbiddenLinks`（引用已停用文档触发 `forbidden-target`）。独立 CLI 派发（`governance-worker` / `governance-dispatch` / `governance-progress`）与历史 `documentGovernance` Temporal Workflow 重放定义保持兼容：计划标识包含控制仓治理规范共用段，脚本暂存无冲突变更，回执丢失时按原分支、操作标记和基线核对独立 Orca 工作树，计划外文档改动与差异随本地候选记录供审阅。

代码治理的权威策略绑定与豁免审批持久化在 `registry.sqlite` 的 `code_governance_bindings` 与 `code_governance_waivers` 两张表（外键级联至 `projects(repository)`，保持 `journal_mode=delete` 与 `PRAGMA foreign_keys = ON`）。写入经 `command_receipts` 实现同键幂等与 409 冲突保护，并在同一事务经触发器向 `change_stream` 投影 `code-governance-binding` 与 `code-governance-waiver` 变更。控制端通过 `npm run project -- code-governance` 与 4330 `/v1/code-governance/*` 管理绑定和审批（`approve`/`reject`/`revoke` 仅限 `workbench`/`operator`）；受管仓 Agent 通过 `xieshu governance` CLI 操作本分支 `docs/code-governance.json`、运行零入侵 `run-gates` 输出 `gate-report.json` 并提交 `pending` 豁免申请，所有合规判定复用 [代码治理领域模块](../../src/domain/code-governance.mjs)。待合并批准的「任务对话」线程与「真实交付」只读透传按完整 40 位候选 SHA 精确匹配的 `codeGovernanceSummary`（分项门禁统计、可展开 `gateId` 明细与直链 `/xieshu/repo-governance/`），并对照本机 `registry.sqlite` 权威绑定和已批豁免核对候选提交的 `docs/code-governance.json`，发现 `binding-mismatch` 或 `unapproved-waiver` 时在审批卡顶部红框警示；缺失回执或未绑定仓库平滑降级、不阻塞原有审批与合并合同。[代码治理控制端](../../src/control/code-governance.mjs) · [治理技能](../../skills/xieshu-governance/SKILL.md)

所有受管仓库的新交付和手动写入权申请在原入口登记；暂停接单与登记共用事务。原登记保留清单摘要、CI 文件版本和 Workflow ID。退出前，控制端从登记库的内核表核对 Run 状态，从仓库写入权数据库检查仍有效的占用。找不到对应 Run 的预留继续保留，等待核对。从源码导出的试验和未登记的旧项目沿用原入口。项目就绪与候选 CI 共用按 PR、分支和完整 SHA 找回检查的规则，项目管理调用和定期巡检属于控制端，各交付 Workflow 持有自己的步骤和决定。可单独装卸的 DSH 项目管理插件提供页面和受限命令入口，共用原登记与交付规则。

### 工作树显示名与盘点

协枢工作树的 Orca 显示名由全局开关控制，默认启用，覆盖单工单交付树、Worker 委托树、澄清主题树和文档治理树四个建树入口。控制端从共享登记库读取 `global_config` 中的 `orca.worktreeDisplayName`，在「容器配置」的全局偏好维护。交付 CLI 在 `planIssueWorkspace` 阶段读取该状态并固定到建树计划，停用后四个入口的新建操作都跳过自动命名，不影响在途或历史 Run 重放。常驻治理 Worker 为每次新建操作读取当前开关。名称规则是纯函数：交付树用 `#编号 工单标题`，Worker 树用工单号加本次委托已确认的角色，澄清树用 `澄清 · 主题标题`，治理树用 `文档治理 · 基准分支 · 计划前缀`。新树通过身份与基准核对后，Orca 适配器按原生 identity 先回读现值，至多写入一次，再沿同一身份回读；回读的身份、建树标记或分支与原操作不符时不写入。超时、被拒绝或回读不到目标值都交回待补，不重发。每次结果按「仓库 + 原生身份 + 原操作键」记入登记库的 `worktree_names` 表，状态为已确认、待补、已跳过或保留原名并附原因；交付树的命名结果在建树后、执行会话启动前就经控制端注入的回调落库，之后的启动待核对或进程中断不会丢掉这次尝试；记录失败只告警，不阻塞开工或派工。计划名称在首次记录时固定，续办既有树只回读现值并归入原记录，不改名；回读仍是初始名称时沿用已记下的待补原因。用既有树做切片或整合时只在 `worktree_bindings` 表记下绑定，调查沿用调查决定中的工作树绑定，显示名不变。控制端 `worktree-inventory` 盘点同一 Orca 环境的全部工作树和目录工作区：协枢树通过命名记录、工作树绑定或写者声明核对原生身份和原操作，建树标记及分支用于交叉核对。父树已移除时从单树详情回读历史父子关系；其他树、主工作树与目录工作区沿用各自名称，证据不足的标为「来源待确认」。`worktree-name backfill` 默认只试算，加 `--apply` 才写入：只改来源已核实且仍沿用协枢初始名称的协枢树，没有角色证据的 Worker 树只用已核实的类别名。实际写入前重读现值，保留盘点后发生的人工改名。`worktree-name retry <identity>` 按原身份续办一棵树，每次续办先核对 Orca 现值，已生效的回读结果确认完成。[命名规则](../../src/domain/worktree-naming.mjs) · [显示名适配器](../../src/agents/worktree-name.mjs) · [命名与绑定记录](../../src/control/worktree-naming.mjs) · [盘点与补名](../../src/control/worktree-inventory.mjs) · [建树适配器](../../src/agents/issue-worktree.mjs)
