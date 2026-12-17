# 项目接入、注入与文档治理操作指南

本页回答：如何接入/巡检/暂停/卸载受管项目，如何管理工单准入、三层容器配置、登记库退役、受管项目注入与文档治理检查补齐。项目总览见[README](../../README.md)，存储与注册表架构见[项目接入、存储模型与退出边界](../reference/architecture-onboarding.md)。

如果仅需登记组件与用例、采集结果或生成复测建议，使用[项目质量接入](quality-onboarding.md)。独立的 `xieshu quality` 不创建交付登记、容器或运行时 Hook。

## 项目接入、巡检与卸载

在「项目列表」选择「接入项目」。默认接入单 PR 交付。只需登记仓库和目标分支时，选择「基础项目」，确认计划后即可接单。基础项目暂停后可直接核对仓库和目标分支恢复接单，CLI 对应 `npm run project -- verify owner/repo`。

「刷新列表」读取已保存的状态。「巡检筛选结果」只检查筛选范围。资源占用和预留按登记标识与内核运行记录核对，未匹配时保留原记录，不能据此推断任务运行中或可删除。检查文件版本变化时，先核对登记与巡检版本的差异，再决定是否重新验收。「立即巡检」或 `doctor` 重新检查项目接入、GitHub 访问与 Orca，并保存结果。旧版巡检记录会提示过期。守护进程、唤醒发件身份、最近一次 CI 和依赖检查只提供提示。守护进程探测依次使用 `XIESHU_DAEMON_API`、`XIESHU_COMMUNICATION_API` 和 `http://127.0.0.1:4330`。`status` 和 `doctor` 加 `--summary` 可省略待处理工单正文和历史计划文件。

基础项目清单只需 `repository` 和 `baseBranch`。接入单 PR 交付时，还需配置 `workflow`、`job` 和 `allowedPaths`。这些字段可沿用原有根级格式，也可放入 `containers["single-pr"]`。计划会优先复用清单选中的现有 CI。缺少 workflow 时，`--node-version` 可为已有 `npm test` 和锁文件的 npm 仓库生成引导 CI。另指定 `--control-repo` 和 `--control-branch` 可将清单作为独立 PR 登记在控制仓的 `profiles/managed/`，否则登记在本机可信控制端。

```bash
npm run project -- plan onboard /path/to/draft.json --node-version 24
npm run project -- apply <完整计划ID>
npm run project -- verify owner/repo <接入验证PR编号> <完整候选SHA>
npm run project -- doctor owner/repo
npm run project -- watch --interval 300
```

单 PR 项目的 `plan` 只读 GitHub，显示将提交的文件内容。确认完整计划 ID 后，`apply` 创建或找回同一组管理 PR。维护者在 GitHub 审核合并，合入后可用另一条目标仓内的真实开放 PR 做 `verify`。它核对目标分支的 workflow、PR 的完整候选 SHA、指定 job 的成功结果以及 GitHub 和 Orca 的接入状态。输出的 `profilePath` 可直接传给 `npm run task`。使用 `--dependency-workflow <文件名>` 可额外回读目标分支的依赖检查结果。巡检同时显示最近一条同仓 PR 的指定 job 结论，并报告已知的 GitHub 权限、合并方法和分支保护冲突。

受管仓库每次接新任务前实时核对就绪条件。已登记的任务可用原清单和原命令续办。在途候选仍按当前 workflow 和候选自身的 CI 取证；候选失败沿用原返修流程。登记库默认为 `~/.local/state/xieshu/projects/registry.sqlite`。控制端不扫描 Git 目录选库。同一控制端的管理 CLI、交付 CLI 和工作台应共用该状态，也可统一用 `XIESHU_PROJECT_STATE` 指定可信控制树上的绝对路径。`npm run project -- profile owner/repo` 可重新取得当前登记的清单快照路径。

协枢 V2 自身作为受管项目时，目标是 `wug7077-boop/xieshu-v2` 的 `main`，必需检查使用 `.github/workflows/check.yml` 中的 `delivery-checks`。从工单开工前，用 `npm run project -- profile wug7077-boop/xieshu-v2` 获取当前登记的产品仓清单，再在「项目接入」中核对本轮允许修改的路径。

### 预览和切换工单准入

```sh
npm run project -- issue-preview owner/repo 18
npm run project -- issue-policy owner/repo required
npm run project -- issue-policy owner/repo off
```

预览可在接入前运行，读取开放或已关闭 GitHub Issue 的正文和可选方案。返回 `ready` 或 `needs-attention`，可据工单现有写法核对原因。已关闭工单可用来确认格式，新开工仍要求工单开放。预览只读 GitHub，准入模式的切换只写控制端项目登记。

在「工单管理」按项目翻页、搜索本页或输入工单号，核对预览、相对已批准版本的逐字段差异及当前决定。页面回读不附带宿主会话。确认定稿绑定仓库、工单号和当前修订，内容变化后需要重新核对。「项目配置」管理修订准入。已启用定稿准入的单 PR 项目在接单、巡检有效且工单版本已经批准时，可从工单页确认启动真实交付。回执不明时先回读原请求。

项目通过接入验收后可设置 `required` 或 `off`。设置优先于项目清单里的 `issueAdmission`，同时适用于单 Issue 和双切片开工。`required` 在新登记前检查内容，`off` 关闭这一项检查。两种模式都遵循项目的暂停、退出和已有交付门禁。已经登记的任务沿原 Run 和任务卡续办。卸载仍须排空在途工作，历史保留，重接时由新接入配置决定准入模式。

### 暂停与卸载

退出时先暂停接单，再用 `doctor` 核对在途任务、待核对启动和工作树写入占用。切片写入由原收集 Workflow 续办。待发布的已完成收集 Run 可以继续发布，候选合并仍须核对登记的 CI 版本。发布未合并时保留原收集记录，也可使用 `discard-slices <仓库> <Workflow ID> <Run ID>` 明确放弃发布。等待写入占用按原操作释放后，再生成清理计划。

```bash
npm run project -- pause owner/repo
npm run project -- plan offboard owner/repo
npm run project -- apply <清理计划ID>
```

维护者合入清理 PR 后，重复原 `apply` 回读目标分支并完成卸载。复用的 CI、引导后被维护者改动的文件及历史回执会保留。只暂停时可用 `verify` 重新验收并恢复接单。已验收项目的 workflow 内容变化时，展开「接入与资源」里的「技术详情」核对登记与巡检 blob，先审核目标分支上的文件变更。确认后可用 `npm run project -- verify owner/repo <开放 PR 编号> <完整候选 SHA> --workflow-blob <已审核的文件 blob SHA>` 重新验收。只有对应 PR、候选与 CI 回执均核对通过才会更新登记。

项目管理由独立的 `@xieshu-v2/project-admin` DSH 插件提供。仅启动项目管理时运行：

```bash
npm run workbench -- --profile project-admin
```

在 <http://127.0.0.1:4328/xieshu/projects/> 打开页面。需要和试验工作台同屏时，使用 `--profile observe --project-admin`。原项目页面链接会保留仓库选择并跳转到新入口。

真实交付页从同源的 `GET /xieshu/projects/api/repositories` 读取登记中的仓库全名数组。项目详情和管理操作继续使用 `/xieshu/projects/api/projects`。

工作台经服务端请求 4330 保存三层配置（`POST /v1/config/{global,project,container}`）、Agent 配置（`POST /v1/agents/profiles`）和项目暂停（`POST /v1/projects/pause`）。启动器用 `XIESHU_COMMUNICATION_API` 和 `XIESHU_WORKBENCH_CREDENTIAL` 配置控制端地址与宿主凭据。遇到 HTTP 503 时保留 `operationKey` 核对回执。`injection apply`、`git-hooks`、`smoke` 及 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 沿用本机 CLI。[工作台写入与凭据](../reference/dsh-plugins.md#工作台普通配置写入)

### 容器配置工作台与本地 CLI

用 `npm run workbench -- --profile container-config` 打开 <http://127.0.0.1:4328/xieshu/config/>。随 `observe` 和 `experiment` 装配时也可从左侧导航进入，其他 profile 可加 `--container-config`。在容器页查看编排策略、容器与项目护栏、项目澄清、平台偏好和只读 Floor。在[「Agent 管理」](workbenches.md#agent-配置)维护各角色的 Agent、模型和强度。升级前先备份用户级登记库并停止旧版写入。新版首次以可写方式初始化时自动移除 `worker`、`acceptance`、`slice`、`governance` 的角色配置，保留工单历史和只读验收护栏。本地 Hook 与注入使用三层配置和平台 Floor。

本地 CLI 直连控制端登记库，在 4328 和 4330 均关闭时仍可用。用 `--state <path>` 指定登记库，`--json` 输出紧凑 JSON。`config show --json` 在原有声明、覆盖、有效值、来源与修订号之外同时返回当前作用域或业务类型适用的字段说明 `fields`；`set` / `unset` 写回执不含 `fields`。

```sh
npm run --silent project -- config show --global --json
npm run --silent project -- config show --repository owner/repo --container single-pr-default --json
npm run --silent project -- config set --repository owner/repo --expected-revision 0 --operation-key clarification-1 clarification.enabled=true
npm run --silent project -- config unset --repository owner/repo --expected-revision 1 --operation-key clarification-2 clarification.enabled
```

`cutover-frozen` 和 `retired` 登记库接受写入。显式设置 `false` 会保存覆盖，`unset` 恢复继承。写入前读取当前 `revision`，重试同一载荷时沿用操作键。使用工作台管理全局偏好时，操作员可执行 `npm run project -- communication grant global --role workbench` 授权宿主凭据。仓级授权仍按目标仓库办理。[DSH 配置代理](../reference/dsh-plugins-catalog.md#容器配置)

### 配置盘点与退役

用 `npm run --silent project -- config inspect [--state <path>]` 从同一只读快照查看归档配置、容器声明和在途记录。切权后，盘点中的 `gitHookDemand` 使用当前项目与容器配置。用 `config show` 查看各配置范围的有效值和来源。省略路径时沿用 `XIESHU_PROJECT_STATE` 或默认登记库路径。

升级既有宿主前，确认登记库已完成两个切权放行点并在 `cutover-frozen` 稳定运行，或者已经退役。切权结果与阶段边界见 [ADR-0003](../adr/0003-retire-flow-plugins-for-container-config.md)。新登记库直接初始化为 `retired`。

在隔离的一致性副本上先运行预检，再演练写入及重复执行。真实宿主的退役须在本版本合入后，经维护者单独批准办理。维护窗口内停写并保留退役前的一致性备份。

```sh
npm run --silent project -- config retire --state <登记库路径> --json
npm run --silent project -- config retire --state <登记库路径> --apply --json
npm run --silent project -- config retire --state <登记库路径> --json
```

预检核对 DELETE 日志模式、数据库完整性、外键、冻结触发器、旧表归档摘要和当前有效配置。已切权后的合法配置修改可以保留。预检返回 `status: "ready"` 时可执行退役，存在冲突时按报告核对。带 `--apply` 的命令在同一事务内清理触发器与旧表，将阶段记为 `retired` 并记录 `retiredAt`。在同一库再次执行应得到 `status: "ok"`、`changed: false`。保留退役回执及切权时的验收回执。

### 受管项目注入

在「项目接入」选择已验收的仓库，展开「协枢注入健康」核对项目防护、共享底座与只读接入项。缺失、漂移和冲突进入「需关注」，仓库的接单状态继续单独显示。「一键注入」和「一键卸载」先展示变更、跳过原因及等价 CLI，确认后显示执行回执和回读结果。项目卸载保留共享底座。通过页首「管理本机共享底座」可单独注入或卸载，预览列出仍需底座的仓库与原因。

Agent Hook 只通过用户级入口安装。项目注入和运行时均跳过仓内 Agent Hook 配置。升级前核实用户级授权，备份后只移除旧文件中的协枢命令，保留第三方条目。Git 的提交与推送检查仍按源仓安装。

迁移登记库时，先核实没有在途任务，暂停全部写入方，备份整个 `projects` 目录并核对 SQLite 完整性。将目录整体移动到尚不存在的用户级目标，停用依赖旧路径的发布，核对旧链接目标后移除链接。同步更新守护进程、工作台、巡检和两个启动器的 `XIESHU_PROJECT_STATE`，核对项目、角色、授权及待办回读后再恢复接单。禁止同时运行两个可写副本。回退时停写并将最新目录移回，保留切换后的记录。

从稳定的协枢控制树操作。若已有自定义登记库，在安装时设置同一个绝对 `XIESHU_PROJECT_STATE`。用户级 Hook 和启动器沿用该登记路径。

```sh
npm run --silent project -- injection status owner/repo
npm run --silent project -- injection plan owner/repo
npm run --silent project -- injection apply owner/repo
```

`status` 回读远端接入与 CI、项目配置和开关、项目级 Git 钩子，以及用户级 Hook、CLI 和 Skill。各项使用 `pass / missing / drifted / conflict / disabled / unknown`。同一清单在 `project doctor` 的 `injection` 字段回读，`injectionWarnings` 给出修复指引。Doctor 的接入检查按原规则决定退出码。`plan` 列出目标作用域、拟执行变更、跳过原因与 `planId`。`apply` 按当前配置重新核对并执行，输出执行结果和 `readback`。网页确认时传入预览的 `planId`，等价 CLI 使用 `--plan-id <完整计划 ID>`；本地计划变化后需重新预览。CI 和文档治理通过 PR 调整。

已配置的会话 Hook 另有 `configurationStatus` 和 `runtimeStatus`。Codex 核对用户级处理器授权及工作区信任，并按默认会话的配置层读取 `features.hooks` 及旧名 `features.codex_hooks`。存在系统级配置或需客户端校验的启动设置时，Linux 控制端通过 Bubblewrap 隔离运行本机 `codex features list`；无法确认客户端或配置加载失败时显示待核实。Claude Code 和 Antigravity 的会话 Hook 配置通过时显示运行时待核实。安装/卸载保护 Codex 已停用的处理器位置和其他处理器授权指纹，无法无损改写或存在未核清的第三方启动器依赖时保留原文与共享启动器（完整边界见[项目注入与共享底座](../reference/architecture-plugins-and-config.md#项目注入与共享底座)）。

注入管理项目配置中的 `clarification.enabled`、`gitHooks.installationRequested` 和 `guards.stop.enabled`，工具执行前护栏显示为不可停用的平台 Floor。R1–R4 对受管写角色生效，只读验收继续使用自己的护栏。

项目级 Git Hook 有安装需求时，在源仓 Git 公共目录安装一套 `pre-commit` 与 `pre-push`，覆盖带任务绑定的受管任务树。需求由项目和可写容器有效配置决定，只读验收容器不要求安装。源仓已有外部 hook 或外部 `core.hooksPath` 时，清单会报告冲突。

在已登记仓库的任意 Git 子目录中可运行以下命令。将 `~/.local/bin` 加入 `PATH`，也可直接使用 `~/.local/bin/xieshu`。共享底座向三端同步注入 `xieshu-flow` 与 `xieshu-governance` 两个 Skill（后者条目 ID 为 `governance-skill-{claude,codex,antigravity}`，固化代码治理、新增门禁 5 步规范、解清单冲突走 `apply-manifest` 与文档治理命令）。Codex 会话按客户端的 `/hooks` 提示审阅新装或变更的 Hook。

```sh
xieshu status
xieshu doctor
xieshu injection status
xieshu clarification start my-topic
xieshu clarification open my-topic
xieshu issue-preview 96
xieshu governance inspect
xieshu governance plan-adapt
xieshu governance init
xieshu governance apply-manifest <draft.json|->
xieshu governance gate register|update|remove ...
xieshu governance waiver propose|list|sync ...
xieshu governance plan-gates [--timing local-ci|pr-ci|merge-queue]
xieshu governance run-gates [--mode local|ci]
xieshu governance verify [--ci]
xieshu governance docs check|apply|verify
xieshu task 96
```

控制端操作员使用 `npm run project -- code-governance`（脱离 DSH 宿主独立运行）管理权威策略绑定、多仓矩阵与豁免审批；受管仓内 Agent 侧 `xieshu governance` 禁止覆盖 `--state`/`--now`/`--cwd`/`--commit-sha` 等受控参数，且 `waiver propose` 仅生成 `pending` 待操作员审批：

```sh
npm run project -- code-governance bind owner/repo --template node-js-ts@1 --tier standard --protected-path docs/code-governance.json --operation-key bind-1
npm run project -- code-governance show owner/repo
npm run project -- code-governance matrix [owner/repo]
npm run project -- code-governance overview [--cache-dir <dir>] [--skip-remote]
npm run project -- code-governance detail owner/repo [--cache-dir <dir>] [--skip-remote]
npm run project -- code-governance cache-fetch owner/repo <commitSha> [--cache-dir <dir>]
npm run project -- code-governance launch-orca owner/repo < payload.json
npm run project -- code-governance waiver approve|reject|revoke <waiverId> --operation-key <key>
```

治理派工的 `payload.json` 需提供已核验的完整 `commitSha` 和非空 `itemIds`，可附带选中条目的 `items`。从同仓 `code-governance detail` 核对提交和范围。源仓提交已变化、未能唯一定位原工作树或已有不同版本的同范围会话时，先复查原目标和回执。

项目卸载先用 `xieshu injection plan --uninstall` 预览，再运行 `xieshu injection apply --uninstall`。有在途任务或 writer claim 时卸载拒绝。项目卸载关闭澄清、项目级 Git 钩子和 Stop 的项目开关，并清理可安全移除的托管项。工具执行前护栏是只读平台 Floor。共享 Git 公共目录还有其他需求者时，钩子条目返回 `retained` 和剩余清单。最后一个需求者退出后按安装指纹卸载。共享底座和原工单准入策略保留。重新注入会恢复这些项目开关。

卸载期间，登记库会拒绝对应作用域的新任务。若卸载进程意外退出或在写入阶段失败，后续准入和普通注入持续报告 `uninstall-recovery-required`。操作员须先确认原进程已退出、源仓没有仍在执行的 Git 子进程或钩子写入，再从控制端运行 `npm run project -- injection apply owner/repo --recover-stale-lease`。共享底座卸载中断时，用 `--user` 替代仓名。命令会在原作用域恢复并回读托管项，项目级恢复也会清理遗留的 `git-hooks.lock`。无 Git Hook 需求时，完成核验后的清理。有共享需求时，核对保留状态。

项目卸载在删除文件前按安装指纹核验并记录逐文件摘要，恢复时用原回执与该记录核对剩余文件，包括旧版安装。即使钩子文件和令牌已经全部移除，恢复也会核验并清理残留回执和托管空目录。若安装已部分删除且只剩旧空标记，续卸载要求当前完整清单匹配原安装指纹。否则须从可信的原安装版本恢复完整文件，使安装指纹重新可核验，再运行显式恢复。恢复与回读成功后重新开放准入。

全局卸载用 `xieshu injection plan --user --uninstall` 及 `xieshu injection apply --user --uninstall`，需要 `sharedDependencies.count` 为零。已关闭可切换开关且没有容器 Git Hook 需求、在途任务或 writer claim 的项目可以保留 active 登记。暂停项目仍按上述证据计算引用。

### 按时机规划门禁

在已启用执行计划的仓库中，先用 `plan-gates` 查看应跑项，`run-gates` 只启动一次本机总入口。单项排查可执行 `steps[].diagnostic` 指向的项目命令，避免用专项结果覆盖整轮回执。写场景目录等手动专项需自行准备隔离环境。编写、提交、交卷和推送沿用独立护栏。

```sh
xieshu governance plan-gates --timing local-ci
xieshu governance plan-gates --timing pr-ci
xieshu governance plan-gates --timing merge-queue
xieshu governance run-gates --timing local-ci
xieshu governance verify
```

`dsh-tunnel-view` 的本机和队列各有 10 项。PR 和批准后重测另查严格打包、依赖审计、隔离存储集成和 `01-packed-assembly`。审计仅告警。实包装配子集不能覆盖完整 E2E。工作台展开单测可查通过、失败和跳过数。手动触发的质量工作流不充当 PR 回执。

**接入其他项目**。先实现项目自己的逐项报告，再把 `docs/gate-plan.json` 加入治理清单的 `entrypoints`，通过 `xieshu governance apply-manifest <草稿文件>` 登记。未登记的仓库沿用原有逐项执行方式。v1 配置使用以下字段。

| 字段 | 含义 |
| --- | --- |
| `schemaVersion`、`orchestrator` | 版本为 1。指定一个已登记命令和覆盖项的本机总入口。CI 在对应的必选作业中引用同一个编排器 ID |
| `needs` | 按检查 ID 列出同入口内的直接前置。引用不存在、重复调度、依赖环或作业缺事件时停止规划 |
| `scopes` | 每个门禁 ID 对应一条检查范围，回执的 `scope` 必须一致 |
| `manual`、`advisory` | 独立手动专项和仅告警的项目追加项 ID 数组。不可将模板必选槽位或总入口子项降为手动或告警 |

运行器向 `XIESHU_GATE_REPORT` 写入 v1 JSON，保留原有 `repository`、`commitSha`、`mode`、`generatedAt` 和 `gates`。每项包含 `id`、`scope`、`status`、`skipped`、`durationMs`、`violations`。上游阻塞记 `skipped` 和 `skipReason=blocked:<前置 ID>`，审计失败记 `warn`。报告的 `execution` 包含 `version=1`、`timing`、`testedSha`、`planDigest`、`runId` 和 `attempt`。摘要为治理清单原始字节、一个零字节和计划文件原始字节拼接后的 SHA-256。本机使用 `XIESHU_REPOSITORY`、`XIESHU_GATE_RUN_ID` 和 `XIESHU_WORKTREE_DIGEST`，尝试次数为 1。云端记录实际基线 `baseSha` 和 Actions 运行信息。试点将本机报告 `.xieshu/gate-report.json` 加入忽略规则。

**单入口与多作业**。轻量仓库可用一次 Node 测试取证。例如 `xieshu-v2-pilot` 同时核对全量测试和三个具名治理断言，子项缺失、跳过或重复都不通过。协枢自身的[执行计划](../../docs/gate-plan.json)包含以下多作业扩展。

- `aggregateWorkflow` 指定同一工作流，`finalizer` 指定最终必选作业。各上游作业的检查项合起来应与本机总入口完全一致。汇聚作业只核对已调度项。协枢先跑七项静态检查，再并行执行四路单测和集成回归。内核加固用例已包含在单测内。
- `conditional` 仅适用于按路径选取的非必选专项。PR 首轮交付选集明确排除的作业记录在 `execution.unselected`，不计通过。重测、队列、本机均要求完整取证。独立的 `supplemental` 作业单列，不能替代必选检查。
- 同工作流只上传主报告。单独运行 `npm run check:gates` 生成快速静态报告，完整本机回执由 `xieshu governance run-gates --timing local-ci` 生成。

核对协枢自身的报告时，先用交付回执里的 `suites` 对照执行计划。纯文档 PR 首轮可以只收到 9 项结果，此时 `execution.unselected` 应明确列出 `test:integration`。没有选集说明的缺项需要补证。重测和队列都应核对完整 10 项，独立试验或质量观测不计入这个数字。多作业汇聚模式核验时只传主报告，省略下例中的 `--quality-report`。

**离线核验 CI 产物**。在候选提交的检出中，从交付回执取得本轮基线、受测 SHA、运行号和尝试次数。主流程与专项各上传含 `gate-report.json` 的 `gate-report-main-<运行号>-<次数>` 和 `gate-report-quality-<运行号>-<次数>`。批准后重测用同一轮的合并快照重新跑专项。队列改用 `--timing merge-queue` 并省略 `--quality-report`。

```sh
xieshu governance verify --ci --timing pr-ci --report main/gate-report.json \
  --quality-report quality/gate-report.json --base-sha "$BASE_SHA" --tested-sha "$TESTED_SHA" \
  --run-id "$RUN_ID" --attempt "$RUN_ATTEMPT"
```

观察档会保留失败记录。核对本轮执行看 `summary.executionVerified`，云端实证看 `summary.ciVerified`。本机验收不能代替托管端 CI 或合并授权。

### 文档治理检查与补齐

文档治理台账已正式收口至统一「治理中心」（`/xieshu/repo-governance/`）单仓 **Tab 2「文档治理台账」**；访问旧 `/xieshu/governance/` 时返回 308 跳转至 `/xieshu/repo-governance/`，前端已与 `governance-worker` 解绑。Tab 2 顶部呈现文档类协枢注入状态条（`xieshu-flow` / `xieshu-governance` 技能、仓内共用治理规则段、入口与专题规则）与最近合入治理提交摘要，下方按 5 个治理分区（常驻入口 / 治理与规则 / 活文档 / 冻结与草稿 / 待治理与异常）呈现真实台账、预算进度条（含 `docs/explanation/` 45 KB 预算）、断链直定位（接通停用文档 `forbidden-target`）与 `docs/other/` 积压，并将只读冻结的 `docs/history/` 排除出 160 份硬上限；勾选待治项可联动入口 ② 生成 GitHub 预填治理工单（零后端写凭据）或入口 ③ 按 `(repository, selectionDigest)` 防重唤起本仓原生 Orca 会话。

控制端仍保留独立 CLI 入口与历史 `documentGovernance` Workflow 重放兼容；如需通过 CLI 执行治理派发与回读，可独立运行 `npm run project -- governance-worker`，配合 `governance-dispatch` 与 `governance-progress` 办理（工作台启动器不再拉起 `governance-worker`）。

原治理会话保留供审阅。若要卸载项目，先结束原会话，再用既有 `writer release` 核对释放。参数中的切片 ID 为 `governance`，操作 ID 为迁移计划 ID，Workflow ID 和工作树 identity 可从 `governance-progress` 回读。

```sh
npm run project -- governance owner/repo
npm run project -- governance-apply owner/repo /path/to/worktree <完整计划ID>
npm run project -- governance-local /path/to/worktree
```

第一条命令只读。维护者确认计划后，用第二条在目标提交的干净独立工作树执行迁移、改写可识别的 Markdown 引用和生成缺失规则。执行前重验项目、基线和计划 ID。计划有冲突时，从面板复制 Agent 任务，核对重名文件、复杂链接和生成入口。第三条读取工作树已提交的 HEAD，适用于迁移 PR 合并前复核。合并之后再核对主线目录。

项目的规则放在 `docs/document-governance.md`，任务卡、工单、分诊和领域规则放在 `docs/agents/`。无对应落点的旧文档迁入 `docs/other/`。工作台可核对 GitHub 模板或本地 `.scratch/` 布局，同时保留既有仓库已有的工单说明文案。采用 GitHub tracker 时，需求经协枢需求澄清与工单定稿发布为 GitHub Issue，按工单预览与维护者批准后沿既有 GitHub Issue 单 PR 自动交付流程办理登记、派发、PR 与合并；采用本地 Markdown tracker 时，任务记录随仓库维护在 `.scratch/`，不经由 GitHub Issue 预览与登记入口。[目录与维护规则](../document-governance.md)

在「项目接入」可以搜索仓库、按状态筛选。项目详情列出当前步骤、目标分支与基线、可信清单摘要、精确路径、管理 PR 与候选 SHA，以及验证和运行依赖证据。「巡检筛选结果」刷新当前筛选中各页仍受管的项目。页面支持逐仓库确认接入、停用接单、生成并提交卸载计划，及输入开放 PR 编号和完整 SHA 验收接入。管理 PR 由维护者在 GitHub 合并，页面随后可核对回执。页面操作与上述 CLI 共用同一份状态。

用户级注入会核对 Magpie 分发的 `xieshu-flow`、`xieshu-governance` 和 `xieshu-quality`。每个客户端每种技能只能有一个入口，目录链接须直接指向当前用户的 `~/.config/magpie/library/skills/<技能名>`，且技能内容与当前版本一致。通过后仍由 Magpie 维护，协枢安装和卸载均保留该链接及文件。内容过期、多个同名入口或其他链接仍需人工核对。

文档治理会保留技能入口、测试夹具和诊断或验证脚本的配套说明，避免迁移后破坏按路径加载的资源。
