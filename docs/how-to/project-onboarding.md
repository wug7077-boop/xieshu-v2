# 项目接入、注入与文档治理操作指南

本页回答：如何接入/巡检/暂停/卸载受管项目，如何管理工单准入、三层容器配置、配置切权演练、受管项目注入与文档治理检查补齐。项目总览见[README](../../README.md)，存储与注册表架构见[项目接入、存储模型与退出边界](../reference/architecture-onboarding.md)。

## 项目接入、巡检与卸载

基础项目清单只需 `repository` 和 `baseBranch`。接入单 PR 交付时，还需配置 `workflow`、`job` 和 `allowedPaths`。这些字段可沿用原有根级格式，也可放入 `containers["single-pr"]`。计划会优先复用清单选中的现有 CI。缺少 workflow 时，`--node-version` 可为已有 `npm test` 和锁文件的 npm 仓库生成引导 CI。另指定 `--control-repo` 和 `--control-branch` 可将清单作为独立 PR 登记在控制仓的 `profiles/managed/`，否则登记在本机可信控制端。

```bash
npm run project -- plan onboard /path/to/draft.json --node-version 24
npm run project -- apply <完整计划ID>
npm run project -- verify owner/repo <接入验证PR编号> <完整候选SHA>
npm run project -- doctor owner/repo
npm run project -- watch --interval 300
```

`plan` 只读 GitHub，显示将提交的文件内容。确认完整计划 ID 后，`apply` 创建或找回同一组管理 PR。维护者在 GitHub 审核合并，合入后可用另一条目标仓内的真实开放 PR 做 `verify`。它核对目标分支的 workflow、PR 的完整候选 SHA、指定 job 的成功结果以及 GitHub、Temporal 和 Orca 的接入状态。输出的 `profilePath` 可直接传给 `npm run task`。使用 `--dependency-workflow <文件名>` 可额外回读目标分支的依赖检查结果。巡检同时显示最近一条同仓 PR 的指定 job 结论，并报告已知的 GitHub 权限、合并方法和分支保护冲突。

受管仓库每次接新任务前实时核对就绪条件。已登记的任务可用原清单和原命令续办。在途候选仍按当前 workflow 和候选自身的 CI 取证；候选失败沿用原返修流程。状态文件默认为 Git 共享目录下的 `xieshu-v2/projects/registry.sqlite`。同一控制端的管理 CLI、交付 CLI 和工作台应共用该状态，也可统一用 `XIESHU_PROJECT_STATE` 指定可信控制树上的绝对路径。`npm run project -- profile owner/repo` 可重新取得当前登记的清单快照路径。

协枢 V2 自身作为受管项目时，目标是 `wug7077-boop/xieshu-v2` 的 `main`，必需检查使用 `.github/workflows/check.yml` 中的 `delivery-checks`。从工单开工前，用 `npm run project -- profile wug7077-boop/xieshu-v2` 获取当前登记的产品仓清单，再在「项目接入」中核对本轮允许修改的路径。

### 预览和切换工单准入

```sh
npm run project -- issue-preview owner/repo 18
npm run project -- issue-policy owner/repo required
npm run project -- issue-policy owner/repo off
```

预览可在接入前运行，读取开放或已关闭 GitHub Issue 的正文和可选方案。返回 `ready` 或 `needs-attention`，可据工单现有写法核对原因。已关闭工单可用来确认格式，新开工仍要求工单开放。预览只读 GitHub，准入模式的切换只写控制端项目登记。

项目通过接入验收后可设置 `required` 或 `off`。设置优先于项目清单里的 `issueAdmission`，同时适用于单 Issue 和双切片开工。`required` 在新登记前检查内容，`off` 关闭这一项检查。两种模式都遵循项目的暂停、退出和已有交付门禁。已经登记的任务沿原 Run 和任务卡续办。卸载仍须排空在途工作，历史保留，重接时由新接入配置决定准入模式。

### 暂停与卸载

退出时先暂停接单，再用 `doctor` 核对在途任务、待核对启动和工作树写入占用。切片写入由原收集 Workflow 续办。待发布的已完成收集 Run 可以继续发布，候选合并仍须核对登记的 CI 版本。发布未合并时保留原收集记录，也可使用 `discard-slices <仓库> <Workflow ID> <Run ID>` 明确放弃发布。等待写入占用按原操作释放后，再生成清理计划。

```bash
npm run project -- pause owner/repo
npm run project -- plan offboard owner/repo
npm run project -- apply <清理计划ID>
```

维护者合入清理 PR 后，重复原 `apply` 回读目标分支并完成卸载。复用的 CI、引导后被维护者改动的文件及历史回执会保留。只暂停时可用 `verify` 重新验收并恢复接单；需要登记一个不同版本的 workflow 时先完成原项目的退出，再生成新计划。

项目管理由独立的 `@xieshu-v2/project-admin` DSH 插件提供。仅启动项目管理时运行：

```bash
npm run workbench -- --profile project-admin --temporal-address localhost:7233
```

在 <http://127.0.0.1:4328/xieshu/projects/> 打开页面。需要和试验工作台同屏时，使用 `--profile observe --project-admin`。原项目页面链接会保留仓库选择并跳转到新入口。

真实交付页从同源的 `GET /xieshu/projects/api/repositories` 读取登记中的仓库全名数组。项目详情和管理操作继续使用 `/xieshu/projects/api/projects`。

工作台经服务端请求 4330 保存流程插件启停（`POST /v1/flow-plugins/state`）、候选审查设置（`POST /v1/flow-plugins/configure`）、Agent 配置（`POST /v1/agents/profiles`）、项目暂停（`POST /v1/projects/pause`）和路径白名单（`POST /v1/projects/path-allowlist`）。启动器用 `XIESHU_COMMUNICATION_API` 和 `XIESHU_WORKBENCH_CREDENTIAL` 配置控制端地址与宿主凭据。遇到 HTTP 503 时保留 `operationKey` 核对回执。`injection apply`、`git-hooks`、`smoke` 及 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 沿用本机 CLI。[工作台写入与凭据](../reference/dsh-plugins.md#工作台普通配置写入)

### 容器配置工作台与本地 CLI

用 `npm run workbench -- --profile container-config` 打开 <http://127.0.0.1:4328/xieshu/config/>。随 `observe` 和 `experiment` 装配时也可从左侧导航进入，其他 profile 可加 `--container-config`。在容器页查看编排策略、容器与项目护栏、项目澄清、平台偏好和只读 Floor。Agent 模型在「Agent 配置」办理。在 `legacy`、`shadow` 阶段，通过 `/xieshu/flow-plugins/` 管理旧配置。切权后，本地 Hook 与注入用三层配置和平台 Floor。

本地 CLI 直连控制端登记库，在 4328 和 4330 均关闭时仍可用。用 `--state <path>` 指定登记库，`--json` 输出紧凑 JSON。

```sh
npm run --silent project -- config show --global --json
npm run --silent project -- config show --repository owner/repo --container single-pr-default --json
npm run --silent project -- config set --repository owner/repo --expected-revision 0 --operation-key clarification-1 clarification.enabled=true
npm run --silent project -- config unset --repository owner/repo --expected-revision 1 --operation-key clarification-2 clarification.enabled
```

`legacy` 与 `shadow` 阶段的三层视图只读，修改返回 `config-authority-legacy`。本地 CLI 先只读核对权威阶段，旧库上的拒写不会建表、回填身份或写入变更流。上述写入示例适用于 `cutover-frozen` 和 `retired`。显式设置 `false` 会保存覆盖，`unset` 恢复继承。写入前读取当前 `revision`，重试同一载荷时沿用操作键。使用工作台管理全局偏好时，操作员可执行 `npm run project -- communication grant global --role workbench` 授权宿主凭据。仓级授权仍按目标仓库办理。[DSH 配置代理](../reference/dsh-plugins-catalog.md#容器配置)

### 配置盘点与影子迁移

在宿主机用 `npm run --silent project -- config inspect [--state <path>]` 盘点配置切权前的登记库。省略路径时沿用 `XIESHU_PROJECT_STATE` 或默认登记库。JSON 报告来自同一次只读事务，包含配置行分布、审查设置双源差异、容器护栏声明、三条读路的有效值和在途计数。缺表旧库按现存表报告。文件缺失时返回 `status: "missing"`。登记库使用 DELETE 日志模式，意外遇到需要 WAL 侧文件的库时返回 `status: "unreadable"`，保留原库现场。

使用 `npm run --silent project -- config shadow-migrate --state <副本路径> --dry-run` 先检查影子迁移方案。移除 `--dry-run` 后在提供的登记库副本写入影子配置与缺失的审查角色配置。省略 `--state` 时，普通演练使用默认库的一次性 SQLite 一致性副本，`--dry-run` 则直接只读分析默认库。回填的审查角色行仅用于影子对账。现有 Agent Profiles 入口仍显示原审查配置及其来源，订阅快照和增量也排除影子审查角色。影子配置回填不增加订阅事件或推进水位。对同一副本再次运行，应得到 `changed: false`。迁移堵塞时 JSON 报告列出未分类行、冲突和有效值差异，CLI 返回非零状态。旧容器覆盖若超出其 C0 白名单，例如只读验收容器的 Git Hook 开关，演练会报告 `unsupported-container-override` 并保留原库，须在切权前人工清理该行。普通继承默认值的只读 `acceptance` 容器按新契约不请求 Git Hook，其旧需求 `true → false` 会列作预期切权差异；只有全仓旧需求均来自此类容器时，项目汇总变化也按预期差异解释。可写容器声明差异仍会阻断演练。普通可写开库会补表并运行既有身份回填，可能更新项目身份、容器声明和实例登记。需要保留原始证据时，先用只读盘点或 `--dry-run`，或直接制作一致性备份再演练。普通开库不会执行影子迁移或切权。旧权威阶段的运行时继续读取旧配置。

`flowPlugins.unclassifiedCount` 按行统计无法映射到现行配置的记录，涵盖未知 ID、无法解析为对象的配置、未知作用域、非规范作用域和目录作用域不匹配。孤立作用域与未消费的容器覆盖各有单独计数。审查设置扫描把只存启停状态的旧行标为 `enabled-only`，便于核对重置后保留的开关。

`changeSequence` 使用订阅读路的已分配水位，`retainedChangeSequence` 记录当前保留行的最大序号。`guardFloors` 比较声明与容器的原始存储字段，运行时从 profile 继承的限制不会补入存储侧。容器缺失、存储限制宽于声明、声明来源不明或业务类型不匹配时标出冲突。profile 中的对应组件须显式声明 `guardFloor`，才能将存储侧更严格的 Floor 判为独立收紧。澄清 Hook 的任一必读记录无法解析时，该 Hook 的开关和交互频道一起标为不可读。

可解析的非对象配置仍计入形状异常，三条读路的有效值各自按现行规则计算。Git Hook 的 `gitHookDemand.demandsHook` 使用登记库的现行需求读取器。项目条目显示全仓是否有需求，容器条目显示各自是否有需求。项目的 `injection.active` 仍表示注入巡检的仓级开关状态。身份、容器或其他必读数据不可用时，需求读数为 `null`。

容器覆盖按现行消费者能否读取精确键判定。Git Hook 需求读取器先解析登记项目的存储容器覆盖，再核对生命周期。墓碑化容器和已移除项目保留的存储容器都可能有 `orphanScope`，其覆盖仍会被读取，解析失败时整仓需求为 `null`。默认键读路无需存储容器行，未登记项目的独立切片也会读取 `single-pr-default` 对应的 Git Hook 覆盖。这类覆盖仍可被消费。

项目 Git Hook 条目的 `defaultContainerSwitch` 按 `single-pr-default` 键显示工作树绑定所读到的开关及来源，旧项目也会显示这项读数。`facade` 对应普通单工单交付、切片和未注入登记库的治理读路，`governance` 对应注入登记库后的治理读路。候选审查条目的 `reviewDispatch` 显示实际派审开关，`facade` 保留配置门面的显示值。

### 维护窗口切权与验收

先在登记库的一致性副本演练。对宿主库执行时，操作员在维护窗口停止登记库的全部写入，并保留切权前的一致性备份。第一条命令只读预检。旧版影子记录缺少字段来源，若容器覆盖与最终旧值冲突，预检会保留覆盖并阻断。核对冲突、未分类记录和未解释差异后，第二条命令执行放行点一。

```sh
npm run --silent project -- config cutover --state <登记库路径> --json
npm run --silent project -- config cutover --state <登记库路径> --apply --json
npm run --silent project -- config verify-cutover --state <登记库路径> --json
```

第三条命令是放行点二。在恢复服务前确认 `status: "ok"`，验收会核对阶段、数据库完整性与外键、冻结触发器、归档摘要及切权时的目标配置摘要。恢复服务前保留这份验收回执。冻结后用三层配置修改执行策略，用 Agent 配置修改审查角色。项目和单 PR 容器均可设置 `review.maxReviewRounds`，默认 3，支持 1 至 20。

### 受管项目注入

在「项目接入」选择已验收的仓库，展开「协枢注入健康」核对项目防护、共享底座与只读接入项。缺失、漂移和冲突进入「需关注」，仓库的接单状态继续单独显示。「一键注入」和「一键卸载」先展示变更、跳过原因及等价 CLI，确认后显示执行回执和回读结果。项目卸载保留共享底座。通过页首「管理本机共享底座」可单独注入或卸载，预览列出仍需底座的仓库与原因。

从稳定的协枢控制树操作。若已有自定义登记库，在安装时设置同一个绝对 `XIESHU_PROJECT_STATE`。用户级 Hook 和启动器沿用该登记路径。

```sh
npm run --silent project -- injection status owner/repo
npm run --silent project -- injection plan owner/repo
npm run --silent project -- injection apply owner/repo
```

`status` 回读远端接入与 CI、项目配置和开关、项目级 Git 钩子、历史仓级 Hook，以及用户级 Hook、CLI 和 Skill。各项使用 `pass / missing / drifted / conflict / disabled / unknown`。同一清单在 `project doctor` 的 `injection` 字段回读，`injectionWarnings` 给出修复指引。Doctor 的接入检查按原规则决定退出码。`plan` 列出目标作用域、拟执行变更、跳过原因与 `planId`。`apply` 按当前配置重新核对并执行，输出执行结果和 `readback`。网页确认时传入预览的 `planId`，等价 CLI 使用 `--plan-id <完整计划 ID>`；本地计划变化后需重新预览。CI 和文档治理通过 PR 调整。

已配置的会话 Hook 另有 `configurationStatus` 和 `runtimeStatus`。Codex 仓级和用户级分别核对信任，并按默认会话的配置层读取 `features.hooks` 及旧名 `features.codex_hooks`。存在系统级配置或需客户端校验的启动设置时，Linux 控制端通过 Bubblewrap 隔离运行本机 `codex features list`；无法确认客户端或配置加载失败时显示待核实。Claude Code 和 Antigravity 的会话 Hook 配置通过时显示运行时待核实。安装/卸载保护 Codex 已停用的处理器位置和其他处理器授权指纹，无法无损改写或存在未核清的第三方启动器依赖时保留原文与共享启动器（完整边界见[项目注入与共享底座](../reference/architecture-plugins-and-config.md#项目注入与共享底座)）。

旧权威阶段，默认安装启用澄清、项目级 Git 钩子、Stop 和工具执行前护栏四项开关。切权后，注入管理项目配置中的 `clarification.enabled`、`gitHooks.installationRequested` 和 `guards.stop.enabled`，工具执行前护栏显示为不可停用的平台 Floor。R1–R4 对受管写角色生效，只读验收继续使用自己的护栏。

项目级 Git Hook 有安装需求时，在源仓 Git 公共目录安装一套 `pre-commit` 与 `pre-push`，覆盖带任务绑定的受管任务树。切权后的需求由项目和可写容器有效配置决定，只读验收容器不要求安装。源仓已有外部 hook 或外部 `core.hooksPath` 时，清单会报告冲突。

在已登记仓库的任意 Git 子目录中可运行以下命令。将 `~/.local/bin` 加入 `PATH`，也可直接使用 `~/.local/bin/xieshu`。三端可显式调用 `xieshu-flow` Skill。Codex 会话按客户端的 `/hooks` 提示审阅新装或变更的 Hook。

```sh
xieshu status
xieshu doctor
xieshu injection status
xieshu clarification start my-topic
xieshu clarification open my-topic
xieshu issue-preview 96
TEMPORAL_ADDRESS=localhost:7233 xieshu task 96
```

项目卸载先用 `xieshu injection plan --uninstall` 预览，再运行 `xieshu injection apply --uninstall`。有在途任务或 writer claim 时卸载拒绝。项目卸载关闭澄清、项目级 Git 钩子和 Stop 的项目开关，并清理可安全移除的托管项。旧权威阶段同时关闭工具执行前护栏开关，切权后该条目为只读 Floor。共享 Git 公共目录还有其他需求者时，钩子条目返回 `retained` 和剩余清单。最后一个需求者退出后按安装指纹卸载。共享底座和原工单准入策略保留。重新注入会恢复该阶段可切换的开关。

卸载期间，登记库会拒绝对应作用域的新任务。若卸载进程意外退出或在写入阶段失败，后续准入和普通注入持续报告 `uninstall-recovery-required`。操作员须先确认原进程已退出、源仓没有仍在执行的 Git 子进程或钩子写入，再从控制端运行 `npm run project -- injection apply owner/repo --recover-stale-lease`。共享底座卸载中断时，用 `--user` 替代仓名。命令会在原作用域恢复并回读托管项，项目级恢复也会清理遗留的 `git-hooks.lock`。切权后无 Git Hook 需求时，完成核验后的清理。有共享需求时，核对保留状态。

项目卸载在删除文件前按安装指纹核验并记录逐文件摘要，恢复时用原回执与该记录核对剩余文件，包括旧版安装。即使钩子文件和令牌已经全部移除，恢复也会核验并清理残留回执和托管空目录。若安装已部分删除且只剩旧空标记，续卸载要求当前完整清单匹配原安装指纹。否则须从可信的原安装版本恢复完整文件，使安装指纹重新可核验，再运行显式恢复。恢复与回读成功后重新开放准入。

全局卸载用 `xieshu injection plan --user --uninstall` 及 `xieshu injection apply --user --uninstall`，需要 `sharedDependencies.count` 为零。已关闭可切换开关且没有容器 Git Hook 需求、在途任务或 writer claim 的项目可以保留 active 登记。暂停项目仍按上述证据计算引用。

### 文档治理检查与补齐

用 `npm run workbench -- --profile document-governance` 单独启动治理页面；或用 `npm run workbench -- --project-admin --document-governance` 同时装配试验工作台、项目接入和文档治理。打开 `/xieshu/governance/`，选择已登记的仓库并点击「检查文档」。组合装配时也可从项目详情直接进入。按目标分支的完整 SHA 查看固定目录、现行规则及迁移计划，并在「上下文体检」卡查看非阻断的活文档体积清点、超预算/超 100 KB 告警与失效相对链接，按需点击「复制只读体检提示词」在外部会话执行四分类只读审计。选择节点可查看原路径、目标路径和内容。完整 Agent 提示词始终可以查看和复制。检查前附有协枢的共用治理规范，检查后使用该计划固定的规范，并填入目标提交、冲突和迁移清单。治理改造会先建立固定目录，方案、调研和 ADR 按实际任务写入。另一种 tracker 的目录无需处理。旧的自定义落点配置作为历史资料迁入 `docs/other/`。

检查出改动后，点击「派 Agent 改造」并确认本次计划处理的文件。协枢核对仓库、完整基线和计划，在独立 Orca 工作树暂存可确定的改动，再由预留时固定的治理 Agent 处理冲突并提交本地候选。「改造进度」实时显示工作树、会话、候选和对应步骤，并列出本地候选的实际改动路径；计划外的改动连同差异一并列出，留待审阅。再次派同一计划会回读原 Run。派发需要本机 Orca 和 Temporal。工作台启动器在启用治理时管理同一队列的 Worker，重启后恢复轮询。自行嵌入 DSH 宿主时，独立运行 `npm run project -- governance-worker`，用 `governance-dispatch` 与 `governance-progress` 派发和回读。

原治理会话保留供审阅。若要卸载项目，先结束原会话，再用既有 `writer release` 核对释放。参数中的切片 ID 为 `governance`，操作 ID 为迁移计划 ID，Workflow ID 和工作树 identity 可从 `governance-progress` 回读。

```sh
npm run project -- governance owner/repo
npm run project -- governance-apply owner/repo /path/to/worktree <完整计划ID>
npm run project -- governance-local /path/to/worktree
```

第一条命令只读。维护者确认计划后，用第二条在目标提交的干净独立工作树执行迁移、改写可识别的 Markdown 引用和生成缺失规则。执行前重验项目、基线和计划 ID。计划有冲突时，从面板复制 Agent 任务，核对重名文件、复杂链接和生成入口。第三条读取工作树已提交的 HEAD，适用于迁移 PR 合并前复核。合并之后再核对主线目录。

项目的规则放在 `docs/document-governance.md`，任务卡、工单、分诊和领域规则放在 `docs/agents/`。无对应落点的旧文档迁入 `docs/other/`。正式方案用 Matt Pocock 的 `/to-spec` 写入所选 tracker，确认后按 `$mattpocock-skills:implement-spec` 推进实施与验收。工作台可核对 GitHub 模板或本地 `.scratch/` 布局。协枢真实交付沿既有 GitHub Issue 流程登记、派发和办理 PR。[目录与维护规则](../document-governance.md)

在「项目接入」可以搜索仓库、按状态筛选。项目详情列出当前步骤、目标分支与基线、可信清单摘要、精确路径、管理 PR 与候选 SHA，以及验证和运行依赖证据。「巡检筛选结果」刷新当前筛选中各页仍受管的项目。页面支持逐仓库确认接入、停用接单、生成并提交卸载计划，及输入开放 PR 编号和完整 SHA 验收接入。管理 PR 由维护者在 GitHub 合并，页面随后可核对回执。页面操作与上述 CLI 共用同一份状态。
