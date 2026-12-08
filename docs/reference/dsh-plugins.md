# DSH 插件开发架构

V2 通过 DSH profile 装配需要在宿主中使用的产品能力，通过 Cordis 服务连接插件。CLI、纯领域规则和 Temporal Workflow 保持各自的执行入口。宿主与交付流程的职责归属见[技术栈与架构约束](architecture.md#技术栈与架构约束)。首个可运行实例是本地试验工作台。新增能力优先沿用下面已经验证的接口。

真实交付记录服务从交付启动历史或签收索引投影 Issue 编号，页面按已核对的仓库生成工单链接。Linux 的受管单工单由独立的用户服务登记、创建工作树并接续，服务可在 DSH 宿主关闭期间运行。观察器按登记与子交付各自的 Workflow 类型、队列与 Run 区分事件，再把两段执行归到同一任务。[工单控制进程](architecture.md#工单控制进程)

4330 沟通服务以纯 ESM 运行。外部 IM 可用独立低权连接器，只通过回环 4330 访问授权线程。它的启停独立于 4328 宿主、4330 和交付进程。 [ADR-0001](../adr/0001-thin-kernel-event-bus-spi.md) · [连接器边界](architecture.md#独立外部-im-连接器)

## 一个请求怎样走过工作台

| 从哪里到哪里 | 谁负责什么 |
|---|---|
| 浏览器 → `experiment-workbench` | 工作台通过 DSH 的 `webServer` 注册 `/xieshu/experiments/`。页面选择轮次、基准或候选、场景和层，HTTP 处理器将查询交给记录服务。[路由注册](../../packages/experiment-workbench/src/index.mjs) · [HTTP 入口](../../packages/experiment-workbench/src/http.mjs) |
| 工作台 → `ctx.experimentRecords` | Cordis 注入记录服务。它从本地捕获或 Git 归档读取证据，提供轮次、事件、分层轨迹和比较。较早的归档只返回当时留存的摘要。[服务实现](../../packages/experiment-records/src/index.mjs) |
| 「真实交付」→ `ctx.deliveryRecords` | 服务合并本地签收索引与指定 Temporal 服务的真实交付，提供列表、状态、详情和事件查询。它使用记录 bundle 原有的仓库、签收原件目录和可选 Temporal 地址，并在 bundle 卸载时释放客户端连接。观察器按 Workflow 类型、任务队列与启动绑定识别交付，按 Run ID 查询状态与历史。服务验证来源及其与本单的关联，合成包含所有 Temporal 事件的交付时间线，索引中的编号标记签收重点。页面与只读 API 共用排序和事件标识，缺失原件与缺失时间分别呈现。[服务实现](../../packages/experiment-records/src/delivery-records.mjs) · [签收目录](../../packages/experiment-records/src/deliveries.mjs) · [Temporal 事件](../../packages/experiment-records/src/delivery-event.mjs) · [Orca 与 GitHub 记录](../../packages/experiment-records/src/delivery-source-timeline.mjs) |
| 「真实交付」项目筛选 → `project-admin` 的 `GET /xieshu/projects/api/repositories` | 同源接口只读原有登记，返回仓库全名字符串数组。交付页合并已登记仓库与交付记录里的仓库作为左栏选项。名单路由缺席时使用交付记录中的仓库，链接指定的有效仓库也会保留。仓库全名写入 `repo` 查询参数，任务和事件链接、浏览器前进后退共用该参数。链接指向别的项目的任务时清空任务、Run 和事件。[HTTP 入口](../../packages/project-admin/src/http.mjs) · [交付页脚本](../../packages/experiment-workbench/client/deliveries.js) |
| 试验 CLI 和记录服务 → `experiment-trace` | 两个入口复用同一普通 JS 包生成业务轨迹及分层步骤。CLI 将投影随运行保存。页面可按步骤和事件号回读，投影库可独立测试。[分层投影](../../packages/experiment-trace/layers.mjs) · [试验 CLI](../../bin/experiment.mjs) |
| 「运行本版试验」→ 可选的 `experimentRunner` → 本地试验 CLI | 唯一的启动操作复用 `bin/experiment.mjs`，对照当前已提交版本与其父提交，运行固定场景。同一宿主和配置仓库内，重复点击复用正在运行的轮次。停用启动器会拒绝新请求。已启动的 CLI 完成归档后结束，卸载期间重新装配可接续查看该轮。仓库路径来自宿主配置，页面提交空 JSON。真实 PR 的发布、反馈和批准走交付入口。[本地启动器](../../packages/experiment-runner/package.json) · [单 PR 入口](../../bin/run-task.mjs) |
| 「CI 全景」→ `gh` CLI | CI 全景插件注册 `/xieshu/ci/`，服务端用 `gh` 读取各项目的 Actions 工作流与运行，按运行页推算首跑时间（历史超过一页才额外读取最早一页）并推导失败后的重跑状态，短缓存后以一个概览端点供给页面轮询；概览端点拒绝浏览器标记为跨站的请求，防止外部页面驱动刷新被动消耗 GitHub 额度。项目清单在页面上增删，持久化到宿主配置给定的状态文件，职责说明以配置为准；插件只读取 GitHub，不写入任何仓库。gh 执行器可在测试中注入。[聚合投影](../../packages/ci-panorama/src/collect.mjs) · [HTTP 入口](../../packages/ci-panorama/src/http.mjs) |
| 「门禁诊断」→ `gate-diagnostics` → 固定的控制端命令 | 插件在 `webServer` 注册 `/xieshu/gate-diagnostics/`，规则目录、健康与冒烟路由由已加载的 provider 目录生成。HTTP 处理器只接受仓库全名、工作树 identity 和门禁 ID，交给控制器在子进程中运行 `gate-diagnose`。登记文件只读打开；冒烟只在临时夹具与替身传输中执行。[路由注册](../../packages/gate-diagnostics/src/index.mjs) · [HTTP 入口](../../packages/gate-diagnostics/src/http.mjs) · [控制器](../../packages/gate-diagnostics/src/controller.mjs) · [控制端入口](../../bin/project.mjs) |
| 「流程插件」→ `flow-plugins` → 受限控制端命令 | 插件在 `webServer` 注册 `/xieshu/flow-plugins/`，通过 `@xieshu-v2/project-console` 调用 `bin/project.mjs flow-plugins` 读取内置声明式目录及控制端共享 SQLite 中的启停状态；启停及候选审查设置经本机回环与同源 JSON 校验后转到 4330 的写接口。页面以卡片呈现插件名称、适用阶段、生效方式（协枢内置钩子、控制端准入门禁或会话 Hook 注入 Agent）、说明、当前状态、最近变更时间与启停按钮；列表查询只读，不创建空登记文件。[路由注册](../../packages/flow-plugins/src/index.mjs) · [HTTP 入口](../../packages/flow-plugins/src/http.mjs) · [控制器](../../packages/flow-plugins/src/controller.mjs) · [流程插件目录](../../src/control/flow-plugins.mjs) |
| 「工作树」→ `worktrees` → 只读控制端命令 | `/xieshu/worktrees/` 通过 `project-console` 调用 `worktree-inventory`。页面读取 Orca 工作树的来源、父子关系、绑定及命名状态，可按来源和命名状态筛选。 [HTTP 入口](../../packages/worktrees/src/http.mjs) |
| 「调查详情」→ `investigations` → 只读控制端命令 | `/xieshu/investigations/` 通过 `project-console` 调用 `clarification-review`，读取清单、整版草稿和批准及派发回执。 [HTTP 入口](../../packages/investigations/src/http.mjs) |
| 「Agent 配置」→ `agent-profiles` → 4330 | `/xieshu/agents/` 只经同源代理查询服务、角色目录、模型和生效配置。保存或恢复继承使用带操作键的写命令。新版和旧候选审查入口共同更新仓级审查设置。 [路由注册](../../packages/agent-profiles/src/index.mjs) · [控制端用例](../../src/control/agent-profiles.mjs) |
| 「任务对话」→ `communication` → 控制端沟通接口 | 插件在 `webServer` 注册 `/xieshu/communication/`，页面经同源代理读事件、发消息、提交答复和批准调查。代理只放行这几条读写，把浏览器的身份一律换成工作台的用户入口再转给独立的控制端接口，由控制端按当前管控模式核对；接口未启动时返回 503 与启动提示。宿主与接口各自运行，卸载插件只关闭路由和导航。[路由注册](../../packages/communication/src/index.mjs) · [HTTP 入口](../../packages/communication/src/http.mjs) · [控制端接口](../../src/control/communication-http.mjs) |

工作台页面共用 `@xieshu-v2/workbench-shell`。各插件在装配时登记本页入口，卸载时释放；每次返回 HTML 时读取该宿主当前的入口。各页在自己的前缀下提供共享样式。

工作台只监听本机回环地址。其职责是呈现三层的步骤、差异和取证范围。页面上的“试验通过”描述这一轮试验。判断真实交付是否合入仍须核对托管端的对应 PR 与 SHA。

## 新能力放在哪里

| 需求 | 在 V2 的落点 |
|---|---|
| 已有宿主能力，例如提供 HTTP 服务 | 消费方声明所需服务，通过 `ctx` 使用它。WebServer 的监听和关闭由提供方管理。 |
| 现有插件已拥有相关事实，例如给试验步骤增加查询 | 扩展该服务的接口，消费方通过服务取数。源码投影与旧归档的兼容处理留在记录和投影模块。 |
| 多个入口共用的计算，例如候选准入或事件投影 | 单一业务规则放在对应领域模块，多入口共享的投影可提取普通 npm 包。纯函数接受显式事实，CLI 和测试可直接调用。 |
| 能力需要由 profile 独立选择、替换或启停 | 单独提供 DSH bundle，声明所需服务及公开接口。是否拆包取决于是否存在这个独立的装配需求。 |
| 要向 Orca 或 GitHub 写入，或等待批准、超时和恢复 | 改对应的 Activity、适配器或 Temporal Workflow。一个交付实例只有一个流程决定下一步。插件卸载只结束它在宿主中持有的资源。 |

协枢工作树的显示名由流程插件 `orca-issue-display-name`（默认启用、全局生效）控制，覆盖单工单交付树、Worker 委托树、澄清主题树和文档治理树。四个建树入口都在确认新树后经 Orca 适配器按原生 identity、建树标记和分支核对并设置显示名，控制端把结果按原工作树身份和操作键记入共享登记库；工作台只从登记库与 Orca 回读。停用后新开工的操作跳过自动命名，不影响在途或历史 Run 重放。交付 CLI 仍在 `planIssueWorkspace` 阶段读取流程插件状态并固定到建树计划。常驻治理 Worker 为每次新建操作读取当前开关。[命名规则、待补记录与存量补名](architecture.md#项目接入和退出) · [流程插件目录](../../src/control/flow-plugins.mjs) · [建树适配器](../../src/agents/issue-worktree.mjs)

工作台页面和 HTTP 路由通过注入的 `ctx.deliveryRecords` 观察真实交付，事件详情调用 `deliveryRecords.event`。固定试验由 `ctx.experimentRecords` 回读归档，运行操作通过可选的 `experimentRunner.start()` 调用，由请求当时的服务装配决定是否开放。批准和发布由交付 CLI 与原 Workflow 处理。PR 的依赖检查（`npm run check:architecture`）常驻拦截工作台或插件导入交付实现的路径、巡航范围内跨包导入其他 workspace 包未由 `package.json#exports` 公开的文件（`workspace-package-exports-only`）以及无法解析的导入边（`no-unresolved-imports`，含包名私有子路径与依赖导出失配），插件的装配和资源释放则由宿主测试验收。[模块依赖约束](architecture.md#模块依赖约束) · [路由实现](../../packages/experiment-workbench/src/http.mjs)

独立的 `@xieshu-v2/project-admin` bundle 只注入本机 `webServer`，在 `/xieshu/projects/` 提供页面和路由。可用 `--profile project-admin` 启动独立宿主，也可在试验 profile 加 `--project-admin` 共享原监听器。嵌入其他 DSH profile 时，宿主提供 WebServer，并为 `xieshu-v2-project-admin` 配置可信协枢控制树的绝对 `repository` 路径。可选的 `statePath` 必须与交付 CLI 的 `XIESHU_PROJECT_STATE` 指向同一登记，`temporalAddress` 与交付入口共用。已有页面和 API 的兼容路由归新插件管理。

暂停接单（`action: "pause"`）由宿主通过 `@xieshu-v2/daemon-client` 请求 `POST /v1/projects/pause`。接入、验收、巡检、注入及退出仍由固定的 `bin/project.mjs` 命令办理。写操作由同源页面提交明确确认及目标仓库，控制端核对仓库和完整计划 ID；验收使用开放 PR 编号和完整 SHA。维护者在 GitHub 审核合并管理 PR。卸载插件关闭路由并等待已接收的控制端命令结束。项目登记、计划回执及在途 Workflow 留在原有来源，重装会读回同一份状态。[项目管理插件](../../packages/project-admin/src/index.mjs) · [独立 profile](../../profiles/dsh/project-admin.json) · [控制端入口](../../bin/project.mjs)[管理入口](../../bin/project.mjs)

「协枢注入健康」通过 `POST /xieshu/projects/api/projects` 的 `injection-status`、`injection-plan` 和 `injection-apply` 操作。控制器只允许 `project` 或 `user` 作用域，经 `project-console` 调用可信控制树的 `injection status|plan|apply`。请求须来自本机回环连接，匹配 Host 和同源 Origin，并使用 JSON。执行另需 `confirmed: true` 及预览的完整 `planId`。已接受请求的过期、共享引用拒绝和逐项执行失败从控制端结构化回执读取，页面以 `readback` 刷新。底座入口可在没有选中项目时独立使用。CI 和文档治理保留各自的 PR 流程。[路由](../../packages/project-admin/src/http.mjs) · [固定命令](../../packages/project-admin/src/controller.mjs) · [操作说明](../../README.md#受管项目注入)

健康清单为已配置的会话 Hook 显示运行时状态。Codex 仓级和用户级分别显示就绪、待信任、待重新信任、停用或待核实。登记路径为链接工作树时，页面还显示仓级授权对应的主检出加载路径。普通仓使用目录别名时，加载路径显示 Codex 用来登记处理器授权的别名。JSON 处理器标记停用但 Codex 仍信任时，页面分别显示配置停用和运行时已信任。同一文件中的已知事件格式有误、文件编码损坏、位置授权表无法解析，或生效的启动配置无法加载时，运行时显示待核实。项目卡和详情按所选项目的工作区开关显示用户级 Hook。独立共享底座窗口显示用户默认值。Claude Code 和 Antigravity 的会话 Hook 显示配置已就绪且运行时待核实。授权状态由控制端只读回读，页面使用现有安装和卸载计划办理配置变更。安装或卸载影响 Codex 已停用的处理器位置，或移动其他处理器的授权时，计划显示跳过原因。共享卸载遇到 Codex 无法加载的用户声明时，页面指出配置文件并保留启动器，修复声明后可重试。用户 TOML 或其他客户端配置中仍有第三方调用时，跳过原因显示引用所在的文件。检查覆盖 shell 变量赋值和参数默认值。默认值可以写绝对路径，也可以写通过 PATH 查找的命令名。两者即使使用其他文件名，只要找到的可执行文件是指向共享启动器的软链，卸载就会保留启动器。第三方命令也可能通过其他程序间接启动 Hook，例如切换目录后让 `timeout` 从相对 PATH 查找命令。第三方命令切换目录后，`$PWD/tools` 取决于 Hook 运行时的目录。卸载检查无法确定该目录下的程序是否依赖启动器时，会保留启动器。经确认的系统 `basename` 或 `dirname` 只取路径文字，即使参数是启动器的绝对软链，单独这项调用也允许清理启动器。名为 `basename` 的软链若实际执行 `cat`，参数会作为文件读取，页面按文件依赖显示卸载结果。对于存放在变量中的命令，未加引号的展开可能给出程序名和多个参数。检查能确定第三方仍会调用启动器，或无法确定依赖关系时，卸载计划保留启动器并显示声明所在的文件。仓级 Codex 声明含重复字段时，即使文件未受 Git 跟踪，卸载预览也会显示配置冲突并保留原文。 [页面清单](../../packages/project-admin/client/injection.js)

### 门禁管理

可选的 `@xieshu-v2/precommit-workbench` bundle 注入本机 `webServer`，在 `/xieshu/precommit/` 提供门禁管理页面。页面以所选交付 Run 为主对象：顶部选择接入项目，「交付检查」按执行时机列出全部规则并给出当前阶段与第一条阻断或等待，「项目规则」平级展示项目级规则及当前配置，该视图顶部的「项目级 Git 钩子」卡片显示源仓、钩子目录与 `core.hooksPath` 的当前取值，并提供刷新状态、安装或恢复、卸载。每条规则标注配置归属：项目级按接入项目保存与安装，切换交付 Run 不变；工作树级在 Agent 结束回合时按所在工作树核对，不改项目设置；当前候选跟随当前 PR 与完整候选 SHA。两个视图由页面内同一份规则索引生成；没有专用证据的规则按声明显示，无证据不标通过，新增规则不需要专用页面。profile 可独立装配，也可通过 `--precommit` 加到现有工作台。项目接入和门禁管理通过固定的控制端命令读取同一项目登记。项目级 Git 钩子的安装与卸载经原确认流程办理，只改源仓 Git 公共目录。诊断页面由独立的诊断插件提供，宿主登记 `gate-diagnostics` 时导航才展示 `/xieshu/gate-diagnostics/`。

项目级 Git 钩子每个项目一套，安装在源仓 Git 公共目录，对源仓内的所有检出生效，但只拦带任务绑定的受管任务树（单工单、候选委托、切片与文档治理）。绑定的角色、建树基准与路径策略在派工登记 writer claim 时写入，钩子只读本仓 claims：严格白名单下清单外的路径阻断提交，一般路径模式下敏感路径只提示，空白问题和冲突标记阻断提交；受管树内的普通 `git push` 在 pre-push 被拒绝且远端零写入，平台受控发布读取源仓公共目录的令牌（`<源仓 Git 公共目录>/xieshu-v2/git-hooks/push-token`）经环境变量放行，令牌不显示在页面上。工作树私有目录不写钩子脚本、令牌、路径快照或 `config.worktree`。源仓已有外部 hook 或外部 `core.hooksPath` 时拒绝安装并说明原因，页面只报告，不接管。「管理项目路径白名单」按所选项目查看、编辑和启停实际清单，无需选择工作树：每行一个仓库内精确相对文件路径，可为尚不存在的新文件，启用时须非空。名单与开关经 `api/gate-allowlist` 在同一次项目登记更新中保存，非法输入被拒且原配置不变，只影响之后登记的新工单。规则卡同时展示项目当前设置、工单开工时固定的设置、所选 Run 的实际路径模式和本单范围。敏感路径规则与例外的配置入口仍为可信控制端 CLI，本页不提供其编辑面板。发布阻断由 Git Activity 独立执行，候选树中的文件和工作台插件启停均无法修改登记快照。 [项目级 Git 钩子](../explanation/design/precommit-smoke.md)

`api/gate-context` 读取项目当前配置（敏感路径策略、路径白名单）和登记内固定的普通工单策略。`api/gate-allowlist` 是页面唯一的路径白名单写入口，只接受同源 JSON 与显式确认，由宿主请求 `POST /v1/projects/path-allowlist`，将开关和清单同时保存。`api/git-hooks` 的 GET 回读所选项目的钩子状态；POST 只接受同源 JSON 与显式确认，请求体只含仓库、动作（`install` 或 `uninstall`）与确认位，调用控制端的 `git-hooks install|uninstall <owner/repo>`。`api/gate-deliveries` 列出项目的交付 Run；`api/gate-run` 消费宿主可选的 `deliveryRecords` 服务，按仓库、Workflow ID、Run ID 读取发布证据、启动时固定的路径模式、当前阶段（`phase`）和实际执行状态（`executionStatus`，与 API 可读状态分开）。同一响应只给出原 Run 绑定的分支与工作树指纹；`api/gate-trees` 列出本项目的 Orca 工作树，并按同一算法为每棵树给出工作树指纹，页面据此在本项目列表里按分支与指纹唯一比对，历史证据不足或树已清理时保持空选。原交付或原始历史缺失时说明可读范围。项目级 Git 钩子没有持久化执行日志。

停用门禁插件会关闭自己的路由、撤下导航，并等待已经接收的命令完成。已安装的项目级 Git 钩子属于源仓，仍随 `git commit` 与 `git push` 执行。重装插件读取原状态。钩子的安装与卸载通过控制端的仓级操作完成；页面只把显式确认过的操作用同源 JSON 交给控制端。 [门禁插件](../../packages/precommit-workbench/src/index.mjs) · [独立 profile](../../profiles/dsh/precommit.json) · [项目级 Git 钩子](../explanation/design/precommit-smoke.md)

### 流程插件

「交付验证」卡片在所有仓库显示为常驻启用。候选更新、批准后的完整重测和合并队列检查由交付 Workflow 与托管 CI 推进。选中仓库后可从卡片进入「真实交付」，核对该次运行的检查证据。控制端对停用请求返回错误。[触发与证据](../../README.md#交付验证)

历史双候选的选择、委托和候选结果可经原记录回读。V2 普通工单的候选审查由交付门禁派发。 [普通工单委托](../how-to/operator-communication.md#普通工单委托)

独立的 `@xieshu-v2/flow-plugins` bundle 只注入本机 `webServer`，依赖 `@xieshu-v2/workbench-shell`、`@xieshu-v2/project-console` 与 `@xieshu-v2/daemon-client`，在 `/xieshu/flow-plugins/` 提供流程插件配置页面与配置 API。在自定义 DSH profile 中可单独装配该 bundle。

宿主为 `xieshu-v2-flow-plugins` 配置可信协枢控制树的绝对 `repository` 路径，可选的 `statePath` 与交付 CLI 的 `XIESHU_PROJECT_STATE` 指向同一共享 SQLite 登记。写接口（`POST /xieshu/flow-plugins/api/plugins`）须满足本机回环地址、同源 `Origin` 与 `application/json`，启停请求由宿主转到 `POST /v1/flow-plugins/state`，候选审查设置转到 `POST /v1/flow-plugins/configure`。卸载插件会关闭路由、撤下「流程插件」导航并等待在途命令完成，重装后自动读回已保存的流程插件状态。[流程插件管理](../../packages/flow-plugins/src/index.mjs) · [独立 profile](../../profiles/dsh/flow-plugins.json) · [流程插件目录](../../src/control/flow-plugins.mjs)

`issue-review` 按仓默认开启。插件卡可选 Claude（默认）、Codex 或 Antigravity。切换 Agent 会重置为 Orca 默认模型，并经只读 `api/review-models?repository=<仓库>&agent=<agent>` 和 `flow-plugins models issue-review --repository <仓库> --agent <agent>` 查询对应目录。控制端通过随 Orca 安装的运行时客户端读取 `agentSession.modelCatalog`，只回传模型 ID 和标签。Linux 安装默认从 `/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js` 加载客户端，其他安装位置可在控制端环境中用 `XIESHU_ORCA_RUNTIME_CLIENT` 指定绝对路径。Claude 目录暂不可用时卡片显示 Sonnet、Opus 和 Haiku 常用别名，默认模型和自定义 ID 始终可选。

旧 DSH 路由 `POST /xieshu/flow-plugins/api/plugins` 的审查设置字段只有 `agent` 和 `model`。正文含 `id`、`repository` 和至少一项设置，设置与 `enabled` 互斥。思维强度可在 4330 上直接通过 `POST /v1/flow-plugins/configure` 或 `POST /v1/agents/profiles` 配置，也可使用 `flow-plugins configure issue-review`、`agents configure review` 或独立 DSH「Agent 配置」页（`/xieshu/agents/`）。已有显式模型时可单独更新 `effort`，或指定空串清除强度。

单独切换 Agent 会清空旧模型和强度，单独更新模型会沿用当前 Agent 并清空旧强度。每笔新审查委托固定当时的执行配置。插件卡可暂停、恢复派审，暂停期间待审 SHA 保持待发。

交付 Workflow 锁定候选后，从共享登记只读核对该 SHA 的审查结论，并检查本地 Git HEAD。插件卡的暂停与恢复仍作用于该待审候选。已派审的结论可在交付会话面板关闭后收取。参见[发布前审查与候选读取](architecture.md#三层怎样协作)。

`issue-revision-admission` 是仓库级流程插件，由首次单树登记的控制端逻辑消费；DSH 页面只管理插件状态，不持有定稿决定或决定其是否匹配。维护者批准指定任务卡版本后，可信控制端保存按仓库、Issue、版本与 `decisionId` 绑定的决定，并提供回读。登记预留提交前再次核对批准、当前卡片和插件状态；拒绝时返回差异及定稿记录，不能创建登记预留、Workflow、Orca 工作树或会话。`issue-policy` 的项目通用格式校验与本插件互相独立；双切片继续沿原策略。旧 Run 续办不读取新批准，沿原任务卡快照恢复。

`requirement-clarification` 也是仓级流程插件，「流程插件」管理按仓启停。A 阶段由用户显式启动。控制端 `clarification start` 把当前主 Agent 会话与主题关联（一会话一个在途主题）。会话 Hook（`.claude/settings.json`、`.codex/hooks.json` 的 `UserPromptSubmit` 与 `.agents/hooks.json` 的 `PreInvocation` 调用 [`bin/clarification-hook.mjs`](../../bin/clarification-hook.mjs)）只读共享 SQLite 中的开关与在途主题，以及主题树 `.scratch/<主题>/` 的 Git 状态，只为有当前主题的会话（本会话启动的主题，或主题工作树内的会话）注入角色行「协枢主 Agent · 需求澄清」、当前主题与 `grilling` 指引（自动排除正式交付分支、活跃写入占用树、冒烟树与受派调查 worker 会话，开关变更即时生效），普通聊天不注入也不另开主题。Hook 将草稿保存状态 `hasDraft` 和主题目录的未提交资料状态 `hasDirtyTopicFiles` 纳入指纹，按会话轨迹去重。未保存草稿时提醒落盘，有未提交资料（含被忽略的文件，空目录不计）时提醒提交，草稿已保存且目录干净时给出收口指引。

A→B 阶段由控制端 `clarification` CLI 和领域门禁核对。A 通过 `save` 与 `record` 分别保存草稿和调查记录，每次仅提交对应文件，相同内容重入时复用已有提交。A→B 在独立 Orca 树按已批准的固定版本调查，可复用已有树或按需创建临时树。调查审批卡显示执行方式，选择宿主权限实跑时同时回读可能触及的资源。控制端用同一预览版本批准，并把授权写入原派发简报。全局 `workbench-control` 默认开启。开启且主题已关联任务对话时，批准在「任务对话」的审批卡上办理（见[任务对话](#任务对话)）；关闭后，或主题尚未关联对话而没有审批卡时，待批准的调查改由主 Agent 在会话收到明确同意后通过 `clarification approve` 记录并派发。页面与 CLI 使用同一份开关和决定记录。可访问本机任务对话批准接口的进程共享该权限，部署需由受托操作员控制宿主、控制树及状态库。主题资料交付沿用同一开关。控制端按主题清单登记资料来源和去向，在 SQLite 写事务外只读核对文档 PR、固定引用及读者入口。结项时汇总同版凭据。未指定归档引用时，在写事务外重读已核实的同仓目标引用，写入前校验核对编号，再按主题 HEAD 的可达性和本地唯一副本判断是否留树。该能力不改变旧 A→D/EF/O 路径。操作命令、Hook 安装、审批与恢复流程见[需求澄清操作指南](../how-to/requirement-clarification.md)。

`project-git-hooks` 是默认启用的仓库级流程插件，控制项目级 Git 钩子：注入按它在源仓 Git 公共目录安装或移除钩子，派工按它在登记 writer claim 时写入任务绑定。停用后新派工登记的 claim 不带绑定，提交与直推不拦，由发布门禁兜底；已登记的绑定在钩子卸载前仍然生效。开关在建树计划里固定，不影响在途或历史 Run 重放。工作台的流程开关和 CLI 共用同一登记。[项目级 Git 钩子](../explanation/design/precommit-smoke.md)

`agent-stop-guard` 是默认启用的仓级流程插件。工作台及 `npm run project -- flow-plugins enable|disable agent-stop-guard --repository <owner/repo>` 管理开关，下一次实际执行自检时会只读同一登记库。协枢仓已内置三端便携配置。其他受管仓可从稳定的协枢控制树运行 `npm run project -- stop-guard-hooks install --user`，一次安装到 `~/.claude/settings.json`、`~/.codex/hooks.json` 和 `~/.gemini/config/hooks.json`，无需修改业务仓。用户级安装生成带 `--scope user` 的命令，重复安装会原位升级受管条目。

将 `--user` 换成工作树根路径，可安装到该树的 `.claude/settings.json`、`.codex/hooks.json` 和 `.agents/hooks.json`。用户级自检仅在同一 Agent 的仓级 Stop 已启用、带 `: xieshu-stop-guard-hook;` 标记且命令可执行时让位。Codex 还会核对项目与处理器的信任，以及仓级命令实际使用的登记库。两级使用同一个库时由仓级自检。登记库不同或无法核实时，由用户级检查其绑定的任务。链接工作树按 Codex 生效的项目配置层核对。仓级配置缺失、无法解析、对应条目未获信任，或 Antigravity 的 `xieshu-stop-guard.enabled` 为 `false` 时，由用户级钩子执行自检。旧命令省略作用域时沿用仓级执行方式，同一会话的重复阻断按状态指纹去重。

`agent-pretool-guard` 是默认启用的仓级流程插件，工作台及 `npm run project -- flow-plugins enable|disable agent-pretool-guard --repository <owner/repo>` 管理开关。Claude Code 与 Codex CLI 的用户级 `PreToolUse` 由 `npm run project -- pretool-guard-hooks status|install|uninstall --user` 管理，一次安装到两端配置，按 `Bash|Read|Write|Edit|NotebookEdit` 与 `Bash|apply_patch` 分组，重复安装原位升级并检出 matcher 漂移：matcher 与目标不一致的组只移除本 Hook，另建带目标 matcher 的受管组；原组混有其他处理器时保留原 matcher 与这些处理器，纯受管组变空即删除，卸载后不留空组。控制端只读核对受管工作树的活跃任务绑定与项目开关，按本次实际登记库推导保护路径，按 R1–R4 拒绝绕过 Git 钩子、读写控制面凭据、直接托管端写操作和工作树外敏感写入，命令替换嵌套超过 32 层无法在执行前完成判定时同样拒绝；间接执行与未枚举的写文件方式不在一期判定范围，规则口径与延迟复取步骤见[项目接入和退出](architecture.md#项目接入和退出)。若链接工作树的写者库不可读，护栏先核对 GitHub origin、项目登记和仓级开关。无有效 origin、登记库缺失、项目未登记或已移除、对应护栏已停用时静默透传。已登记且启用时，或登记库也不可读时，护栏以 `guard-state-unavailable` 拒绝本次调用。已绑定任务的登记库不可读时同样拒绝。通过检查的调用输出 `{}`，由客户端继续原生审批与沙箱检查。主树、澄清树、Reviewer、无绑定存量任务和未登记仓库静默透传。Codex 的新增事件按 `/hooks` 提示授权，诊断按事件、`matcher` 与处理器指纹核对；工作台不新增独立诊断卡片。 [护栏入口](../../bin/pretool-guard-hook.mjs) · [规则验收](../../test/pretool-guard-hook.test.mjs)

同一作用域可用 `status` 回读安装状态、用 `uninstall` 移除自检条目。两种安装均保留 Orca 的 Stop 状态上报和澄清钩子。若交付 CLI 使用自定义 `XIESHU_PROJECT_STATE`，在安装时传入同一绝对路径。未登记及已退出的仓库直接放行。运行时自检与 DSH 宿主生命周期独立。 [自检入口](../../bin/stop-guard-hook.mjs) · [隔离工作树验收](../../test/stop-guard-hook.test.mjs)

控制端 `project injection` 管理澄清、工具执行前护栏、交卷自检和任务通信四类用户级 Hook、两个启动器及三端 Skill。四类 Hook 都经 `~/.local/bin/xieshu-hook` 调用当前发布。任务通信覆盖 Claude、Codex 和 Antigravity，独立的 `communication install-hooks <工作树>` 继续管理仓级通信配置。Antigravity 的工具前事件按 `schedule` 匹配器登记，注入清单可逐事件核对和装卸。用户级通信 Hook 按 Agent 和事件核对仓级配置。对应仓级 Hook 活跃时，用户级调用静默返回 `{}`。对 Codex，项目和对应处理器还须均已获信任，否则由用户级 Hook 办理。`project doctor` 和注入健康清单均展示 Codex 授权告警，记录区分具体事件、组和处理器序号。操作员在 Codex 的 `/hooks` 完成授权。工作台的流程开关和 CLI 共用同一登记。 [注入操作说明](../../README.md#受管项目注入) · [任务通信安装与授权](../how-to/operator-communication.md#走通一次往返)

控制端命令入口为 `npm run project -- flow-plugins enable|disable issue-revision-admission --repository <owner/repo>`、`npm run project -- issue-approve <owner/repo> <Issue 编号> <64 位预览版本> <决定 ID>`、`issue-readback <owner/repo> <Issue 编号>` 和 `issue-diff <owner/repo> <Issue 编号>`。批准需显式传入审阅过的版本；完整参数和输出以 [`bin/project.mjs`](../../bin/project.mjs) 为准。在绑定的原会话里运行时，`issue-approve` 核对回执属于本事项、当前生效且与审阅版本一致后，把该事项的任务对话入口切换到工作台并返回直达链接，见[工单的事项入口](../how-to/operator-communication.md#工单的事项入口)。批准同一决定的重试应幂等；相同 ID 绑定不同内容需拒绝，旧决定重试不得覆盖新决定。此定稿批准与开工授权、PR 合并批准分离。

### 工作树与调查详情

`@xieshu-v2/worktrees` 和 `@xieshu-v2/investigations` 各自注入回环 `webServer`。宿主为两包配置可信控制树的绝对 `repository` 路径，可选 `statePath` 或继承 `XIESHU_PROJECT_STATE`。卸载时各自撤下导航和路由，等待已接受的只读命令完成。两包可独立装卸，`observe` 与 `experiment` 默认装配两包。`--profile flow-plugins` 和 `--flow-plugins` 保留配置页与两个只读页的组合。

「工作树」的 `GET/HEAD /xieshu/worktrees/api/worktrees` 经固定控制端命令 `worktree-inventory` 盘点，接口不接受查询参数，写方法返回 405。页面保留来源待确认的树及原名，查不到 Orca 时显示原因并保留上一份结果。命名待补的树由操作员用 `worktree-name backfill --apply` 或 `worktree-name retry <工作树 identity>` 办理。

「调查详情」通过 `GET /xieshu/investigations/api/repositories` 读仓库清单，通过 `GET /xieshu/investigations/api/channel` 读全局 `workbench-control` 对应的 `channel`。同源 JSON `POST /xieshu/investigations/api/investigations/{list,review}` 只读登记库，单份预览在读快照内核对版本、绑定、固定草稿和回执。批准接口返回 403，审批沿任务对话或原主会话办理。任务对话的调查详情链接指向 `/xieshu/investigations/`。

各只读包在装配时注册自己的旧页面入口，卸载时释放该入口。`/xieshu/flow-plugins/worktrees` 和 `/xieshu/flow-plugins/investigations` 的 GET/HEAD 返回 307，直接带上请求中的原始查询串。单独安装目标包也可使用旧书签。目标缺席时旧页面返回 404，其他方法和旧 API 路径没有此跳转。

### 任务对话

`@xieshu-v2/communication` bundle 只注入本机 `webServer`，通过 `@xieshu-v2/workbench-shell` 注册导航和页面壳，在 `/xieshu/communication/` 提供任务对话页面。插件的服务端路由通过 `@xieshu-v2/daemon-client` 访问控制端沟通接口。主工作台 profile（`observe` 与 `experiment`）默认包含该 bundle，也可用 `--profile communication` 单独启动或加 `--communication` 与其他独立 profile 组合。宿主为 `xieshu-v2-communication` 配置可选的 `api`，即控制端沟通接口的本机回环地址，默认 `http://127.0.0.1:4330`；启动器取环境变量 `XIESHU_COMMUNICATION_API`。[独立 profile](../../profiles/dsh/communication.json) · [工作台启动器](../../bin/workbench.mjs)

沟通事件、事项绑定与幂等由控制端的 `communication serve` 持有。宿主停用后，原主会话仍可经命令行和会话 Hook 往返。页面经 `api/` 下的同源代理读取服务信息、事项线程和事件，发送消息、草稿条目修改提议、答复和调查批准。请求须满足本机回环地址、同源 `Origin` 与 `application/json`（不超过 64 KiB）。代理附加工作台的用户入口身份。提交草稿、提问、撤回和确认已读由获授的原主会话办理，独立任务的绑定由操作端办理。控制端不可达时页面保留，读写都带回启动命令。

原主会话可以在受管 Git 工作树使用 `xieshu communication show <工单号>` 或 `xieshu communication read <工单号>`。启动器由当前仓库的 Git origin 确定项目，控制端沿任务对话凭据核对实际会话与工单。

页面按仓库列出事项对话。受管项目的新单工作树工单在派发确认后显示启动事件。首版草稿提交后显示版本、已定事项和未决问题。接入受阻时，「真实交付」显示原登记的「等待接入任务对话」阶段。工单在定稿回执经原会话确认或开工接入之前，页面提示本事项尚未定稿，留言和答复由原会话受理，调查审批卡照常办理。定稿确认或开工接入后，活跃事项按全局管控受理留言和答复。工作台管控开启时，用户可从最新版本的指定条目发起修改提议，形成指向原草稿及条目的消息；原会话提交的修订可链回该消息。请求和答复的状态取自控制端的投影，依次为待答复、答复已保存、任务主 Agent 已读、已回传结果或已关闭。交付消息展示原业务回执的可打开链接。主题已关联对话时，需求澄清的预览在所属对话里生成调查审批卡：管控开启时用户在卡上直接点「批准调查」，独立沟通控制端登记待办并自动唤醒绑定的任务会话。原会话在预览固定的 Orca Run 中启动调查。等待会话、派发和调查结果都回到这张卡。自定义宿主在同一 profile 装配 `@xieshu-v2/investigations` 后，任务对话从「调查详情」导航识别 `/xieshu/investigations/`，并在卡上生成指向该决定的链接。页面可见时每 3 秒刷新，重建时间线时保留未提交的输入，回执不明的提交沿用原操作键。卸载插件关闭路由、撤下「任务对话」导航，记录仍由控制端持有。[任务对话插件](../../packages/communication/src/index.mjs) · [控制端接口](../../src/control/communication-http.mjs) · [操作指南](../how-to/operator-communication.md)

沟通控制端从该工单的原登记 Run 核实合并终态。确认后，任务对话显示「已合并」与 GitHub 回执，并拒绝新的用户留言。已释放且未合并的事项始终显示「本事项已释放主会话，历史仍可查看，留言已关闭。」并禁用留言框，包括工作台管控开启时。历史事件仍可读取，已受理的留言沿原操作键取回原回执。

任务对话的用户留言按原主会话的已读位置显示「待主 Agent 读取」或「任务主 Agent 已读」。待读计数排除控制端自动事件。调查详情页的全局管控提示取自工作台开关，各份调查按自己的批准入口给出指引。调查结果沿原决定记录后，清单的调查进展显示「已记录」，原派发回执仍可在详情读取。

工作台经独立沟通服务提交用户留言、答复与调查批准。任务对话时间线也展示 Worker 报告、审查结论、交付状态与认领超时告警。告警列出送达时间和到期的待办。主会话部分认领后，卡片显示剩余待办并保留重发按钮。主会话写入普通办理结果后，尚待派发的独立调查仍保留在告警里。操作员在当前工作台入口点「手动重发一次」经同一网关补发，重复点击沿告警操作键核对。线程释放后，告警仍可查看，重发按钮隐藏，普通旧通知停止投递。控制端重启后由 SQLite 恢复尝试记录。工作台的服务状态只返回该角色所需的信息。

`src/business/acceptance/` 的实例与单 PR 实例可并列出现在同一 Issue 下。控制端为通信线程、容器与实例投影 `businessType` 和 `capabilities`。「任务对话」标出只读验收、能力摘要及报告事件，合并回执与写入操作由业务能力控制。「真实交付」按原登记 Run 回读 `readOnlyAcceptance`、`issueCoordination` 和历史 `issueTaskIntake` 记录。超时卡生成的 `communication read` 命令保留 `--project-id`、`--container` 与 `--instance`。观察者下拉框的选项、直达链接与配置保存以 `threadId` 为键。装卸 `xieshu-v2-communication` 与 `xieshu-v2-flow-plugins` 只影响 DSH 路由，两个业务的在途状态、工作树绑定和对话仍可回读。[业务定义](../../src/business/acceptance/definition.mjs) · [宿主装卸验证](../../test/communication-workbench.test.mjs)

页面代理使用控制端的登记与对话读模型。登记库 `registry.sqlite` 使用 DELETE rollback，非 root 冷启动可从 `0500` 与 `0555` 目录只读连接。冷启动的 WAL 需要写入 sidecar，在这两种权限下报 SQLite `1544/14`。源仓 `writer-claims.sqlite` 也保持 DELETE，Git Hook 读取和写者短事务在并发矩阵中无 `SQLITE_BUSY`。两库的写入以同步短事务提交，宿主网络等待留在事务外。[日志模式定夺](architecture.md#项目接入和退出) · [实测矩阵](../../test/sqlite-journal-matrix.test.mjs)

原会话安装独立的沟通 Hook。三端在 SessionStart 投递任务上下文并保留读点。同次启动内，Claude Code、Codex 的首条 UserPromptSubmit 和 Antigravity 的首条 PreInvocation 仅在待办或摘要变化时再次注入。恢复会话时的一次性观察提示单独投递。Stop 后下一回合恢复正常投递；Stop 提示累计确认前会展示确认范围内的未读事件，内容未展示完整时提示回读。原会话实际收到后显式确认并关联回传。Stop 从同一 4330 控制端的本地只读投影取得推进态。Claude Code 和 Codex 的 SessionEnd、Claude Code 的 StopFailure 和 Codex 的 Interrupt 接续记录原生退出或中断。工作树不可用时，显式 Orca 会话 ID 或终端回执仍可确认原会话。控制端按机器凭据核对仓库、事项及原生会话。核验通过后，任务上下文投递、原生主会话输入归档和停止守门照常执行。按工作树查找会话需要有效的 Git 检出。`SessionEnd`、`Interrupt` 和 `StopFailure` 的宿主时限为 3 秒。这三类目录级 Hook 已有显式 Orca 会话 ID 或终端句柄时，直接核验会话身份和机器凭据。仓级交接按需探测工作树，探测总预算为 1 秒。常规 Stop 按解析出的工作树核对已确认的交付 Writer。工作台代理单独获授用户入口权限，扩展可用事项级只读凭据按稳定决定键回读同一原请求和答复。[接入与取证](../how-to/operator-communication.md) · [Claude Code Hooks](https://code.claude.com/docs/en/hooks) · [Codex Hooks](https://developers.openai.com/codex/hooks)

已登记自动续办的工单同样按 `driveState` 守门。待办在会话内触发 Stop 纠偏，停靠后的投递由 4330 网关办理。任务对话头部展示当前推进态及等待原因，异常停止时列表高亮并可从头部定位到时间线中的 `agent.stopped` 事件。`agent.paused` 卡保留主 Agent 向用户申报的原因。续办控制命令通过独立沟通接口鉴权，工作台代理沿当前用户入口提交答复。装配时让 Worker、沟通控制端与 Hook 使用同一候选版本，并在原工作树重跑 `communication install-hooks` 接入原生结束事件。工作台宿主生命周期与续办 Worker 独立。 [停靠与告警](../how-to/operator-communication.md#主-agent-停靠与异常报告)

受管普通单 PR 工单使用 `deliveryCoreV2`。工作台从任务对话查看绑定和启动事件，4330 按游标投影原 Run 写入本地登记库的跃迁和唤醒。试验工作台可打开 `experiment-history` 中的 V1 归档。 [原 Run 裁决](architecture.md#52-版本隔离与原-run-裁决) · [V1 退场决定](../adr/0002-retire-v1-delivery-engine.md)

单工作树首发简报由正式开工入口生成。实施会话沿原会话回报逐项证据或阻塞，主 Agent 沿既有任务对话和定稿入口办理需维护者决定的行为。证据按原 Run 和候选完整 SHA 回读。 [任务卡约定](../agents/task-card.md)

历史选择请求、答复和委托由工作台沿原任务对话回读。 [普通工单委托](../how-to/operator-communication.md#普通工单委托)

Worker 报告由控制端在原主会话取件时从原 Orca Run 邮箱核对并记入本工单。页面经现有的线程读取接口显示报告、产物、主 Agent 核收与业务交付回执。用户问题和交付通知仍由原主会话经当前沟通入口发出。宿主卸载后，原主会话可继续收件和处置，受权读者可按委托回读。 [Worker 报告操作](../how-to/operator-communication.md#worker-报告与主-agent-核收)

受管普通工单的交付候选由原登记 Run 自动派发独立审查，并从原 Orca 派发邮箱核收结论。工单控制进程沿自己的 Orca 调用身份派工，控制端按原工单和 SHA 核对回执。真实交付页从子 Workflow 展示「等待独立审查」阶段。候选、派发及结论由控制端保存，审查正文仅在原主会话的委托回执可见。交付 Worker 独立于 DSH 宿主运行。 [审查设置和操作](../how-to/operator-communication.md#候选独立审查)

### Agent 配置

`@xieshu-v2/agent-profiles` 挂载 `/xieshu/agents/`，注入本机 `webServer` 并登记「Agent 配置」导航。默认随 `observe` 和 `experiment` 装配。用 `--profile agent-profiles` 装配独立页面，或用 `--agent-profiles` 与其他页面组合。宿主从 `XIESHU_COMMUNICATION_API` 和 `XIESHU_WORKBENCH_CREDENTIAL` 读取控制端地址及凭据路径。 [插件入口](../../packages/agent-profiles/src/index.mjs) · [独立 profile](../../profiles/dsh/agent-profiles.json)

代理仅放行 `GET service`、`GET agents/catalog`、`GET agents/models`、`GET agents/profiles` 和同源 JSON `POST agents/profiles`。4330 只允许 `workbench` 或 `operator` 凭据读取与修改 Agent 配置。仓库范围要求仓已登记且凭据授权覆盖该仓，全局范围要求凭据授权覆盖所有已登记仓库。页面在控制端回执待核对时为同一改动保留操作键。同键异载荷返回 409。插件卸载撤下路由和导航，并取消在途代理连接。配置保存在控制端登记库，重新装配后读回。

角色卡标明实际生效的来源、可选 Agent 和限制。选择 Agent 后读取 Orca 的模型目录，刷新可绕过短缓存。跟随默认时由执行端选模型，自定义模型可在目录不可用时保存。思维强度随模型联动，只有支持 Chat 档位的角色会提供该类选项。切换 Agent 或模型后清除之前的强度选择，恢复继承时删除所选范围的角色覆盖。

验收可运行 `npm run workbench -- --profile agent-profiles --dump-config`、`npm run workbench -- --profile observer --agent-profiles --dump-config` 与 `node --test test/agent-profiles.test.mjs test/workbench-navigation.test.mjs`。用隔离宿主确认两个范围的角色卡和回读来源，核对只读角色可选项、模型刷新、自定义 ID、强度联动、保存、恢复继承及卸载后的路由。

### 容器配置

`@xieshu-v2/container-config` 通过本机 `webServer` 挂载 `/xieshu/config/` 并登记导航。独立 profile 为 `container-config`，也可用 `--container-config` 与其他页面组合。`observe` 与 `experiment` 默认装配。页面从当前导航读取「Agent 配置」入口，单独装配时显示办理说明。旧「流程插件」页可继续管理旧权威配置。 [插件入口](../../packages/container-config/src/index.mjs) · [独立 profile](../../profiles/dsh/container-config.json)

宿主使用 `@xieshu-v2/daemon-client` 和已有的 `XIESHU_COMMUNICATION_API`、`XIESHU_WORKBENCH_CREDENTIAL` 代理仓库列表、三层配置和 SSE。保存请求通过本机同源 JSON 校验后发送到 4330。页面按容器呈现编排、护栏、项目澄清与平台偏好，显示解析后的只读 Floor。旧权威阶段显示只读状态。收到配置变更或快照时重读当前视图，卸载时撤下路由与导航并终止代理连接。

4330 暂时不可用时，SSE 代理返回可重试的短事件流，浏览器沿原 `Last-Event-ID` 自动重连。游标落后于保留窗口时，页面收到授权快照并重读配置，随后继续接收增量事件。

宿主的仓级凭据可读取并修改获授权仓库的项目与容器配置。要使用页面的「平台偏好」，在受信任操作端为同一宿主凭据执行 `npm run project -- communication grant global --role workbench`。全局权限缺失时，平台偏好区会显示权限提示，仓级页面仍可使用。[工作台授权步骤](../how-to/operator-communication.md#走通一次往返)

### 观察者情报

`@xieshu-v2/issue-observer` 在 `/xieshu/observer/` 挂载页面，随 `observe` 和 `experiment` profile 装配，也可用 `--profile observer` 独立装配。插件共用 `@xieshu-v2/workbench-shell/control-page` 页面壳，并通过 `@xieshu-v2/daemon-client` 使用本机认证代理；它不依赖 `@xieshu-v2/communication`。页面提供仓库、已绑定 Issue、观察者配置和核对记录的读回，以及同源的配置保存。关闭页面或卸载插件后，配置和既有历史仍由沟通控制端保存，原主会话继续沿原入口办理。

控制端沿已绑定会话的唯一 Orca 位置核对仓库与工作树。原会话在同仓项目主树提交草稿时，沿该主树枚举类型。工单工作树须与 Issue 对应。类型列表取自 `orca agent installed --worktree <selector> --json`。本机的只读运行支持 Codex 和 Claude，页面列出 Orca 返回的全部类型并标注当前可用性。缺少工作树、列表为空或读取失败时，页面仍回读已保存配置与历史。恢复和拟交付准备由沟通控制端调用，观察结果只进入原主会话的私有收件和情报页回看。

观察者启用状态按事项保存。没有事项覆盖时使用「Agent 配置」中的仓级或全局设置。事项配置接口允许选择 Agent、模型和支持的思维强度，核对认领后沿该次快照运行。

验收运行 `npm run workbench -- --profile observer --dump-config` 与 `node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs`。隔离测试覆盖两种默认 profile 的入口、装卸、浏览和保存零触发、主树绑定、历史类型保留、两个调用点和无 Worker 工单。 [控制端操作和现场复测](../how-to/operator-communication.md#观察者核对)

### 文档治理

独立的 `@xieshu-v2/document-governance` bundle 注入本机 WebServer，在 `/xieshu/governance/` 提供资料全景图、项目选择、计划预览、确认派发和进度查询。全景图来自仓库治理规则，进入页面即可展开。预览会列出接入项目缺失的共用规则。已有共用段出现差异时，派工简报附上本次规范，供 agent 核对差异并保留项目细则。使用 `--profile document-governance` 单独启动，或加 `--document-governance` 与其他页面组合。与项目接入同时装配时，旧治理标签链接保留仓库参数并转到新页面。两个插件通过普通包 `@xieshu-v2/project-console` 调用同一控制树的固定命令，使用同一登记和 Temporal 地址。工作台启动器管理 `governance-worker` 进程；自定义宿主可单独运行该 CLI，并将 `XIESHU_PROJECT_STATE` 和 `TEMPORAL_ADDRESS` 对齐插件配置。页面轮询只读进度，其中列出本地候选的实际改动路径，迁移计划之外的改动连同差异一并展示，留待维护者审阅。插件卸载释放路由并等待已接受命令结束。[文档治理插件](../../packages/document-governance/src/index.mjs) · [治理全景图来源](../document-governance.md#固定目录) · [治理命令](../../README.md#文档治理检查与补齐)

返修试验夹具记录模拟 Orca 传输的会话和发送次数，并模拟回执丢失。引擎层沿原门禁键核对反馈，步骤引用原 Workflow 的事件号。 [V2 试验驱动](../../test/integration/delivery-core-v2-experiment.mjs)

S12 的固定试验把本机资源账本、CLI 回执和 Orca 传输记录交给记录服务。工作台按来源展示事件号，可从持有者或拒绝步骤回读原始记录。工单登记中的写入权回执也带资源事件号。写入权的申请、核对与释放由交付端办理。

S13 运行记录在同一父任务下展示两个切片。固定试验可打开派发、接受候选、重启和拒绝回报的事件。真实交付使用配置的 Temporal 地址回读父任务与各切片的证据。父任务的启动、恢复和候选判断由交付端办理。

S14a 和 S14b 回读发布父任务与单 PR 子 Workflow。固定试验归档保留父子 Run 的来源链接、模拟传输与批准记录。真实交付记录服务从 Temporal 回读发布父和各子任务的 PR、SHA、CI 和合并证据。

## 如何装配

0. **共用工作台外壳与代理客户端。** 普通包 `@xieshu-v2/workbench-shell` 导出导航入口、`withNavigation()`、`readShellCss()`，以及服务端专用 `./control-page` 子入口。页面壳负责同源 HTTP 校验、安全响应头、静态资源和受限 JSON 正文解析，不读取机器凭据或请求控制端。普通 ESM 包 `@xieshu-v2/daemon-client` 负责回环控制端校验、机器凭据绑定和受限代理；它不依赖 DSH/Cordis。`communication` 与 `issue-observer` 分别组合这两个包和各自路由，不互相依赖。
1. **声明包和配置层。** 仓库用 npm workspaces 管理 `packages/*`。可装配包在 `package.json` 指定入口、`dsh.bundle.patch`、`engines.dsh` 和宿主 peer 依赖。`files` 包含入口、patch 和所需静态资源。普通库只声明 npm 导出。跨包依赖须经 `package.json#exports` 公开入口，未公开包内文件与无法解析的导入均由 `npm run check:architecture` 常驻门禁拦截。依赖版本以包清单和锁文件为准。[工作台包清单](../../packages/experiment-workbench/package.json) · [普通库清单](../../packages/experiment-trace/package.json)
2. **组合 profile。** bundle 的 `cordis.patch.yml` 用稳定的插件 ID 和包名插入配置。观察 profile 在 `dsh.profile.bundles` 列出记录和工作台，试验 profile 额外列出启动器。工作台的 patch 同时装配官方 WebServer。启动器将模板放入临时 DSH profile，再覆盖本机仓库、报告目录和端口。`profiles/product.json` 等交付清单另行约束目标仓库、允许路径及必需检查。[观察 profile](../../profiles/dsh/observe.json) · [试验 profile](../../profiles/dsh/experiment.json) · [工作台 patch](../../packages/experiment-workbench/cordis.patch.yml) · [启动器](../../bin/workbench.mjs)
3. **显式提供与消费服务。** 记录 bundle 同时提供 `experimentRecords` 和 `deliveryRecords`，分别供轮次查询和真实交付查询使用。`experimentRecords.deliveries` 保留为同一个真实交付服务的兼容入口。工作台以 `inject = ['experimentRecords', 'deliveryRecords', 'webServer']` 声明依赖，在 `apply(ctx)` 中注册路由。把注册返回的释放函数交给 `ctx.effect`，确保停用后可重新装配。其他插件通过公开服务协作。[DSH 服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service) · [DSH 组合包与 profile](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)

## 工作台普通配置写入

流程插件启停、候选审查设置、项目暂停和路径白名单分别调用 4330 的 `POST /v1/flow-plugins/state`、`POST /v1/flow-plugins/configure`、`POST /v1/projects/pause` 和 `POST /v1/projects/path-allowlist`。宿主读取 `XIESHU_COMMUNICATION_API`（默认 `http://127.0.0.1:4330`）和 `XIESHU_WORKBENCH_CREDENTIAL` 配置 `api` 和 `credentialFile`。为目标仓授予工作台凭据，并让控制端和工作台查询命令使用同一登记库。凭据留在宿主，浏览器只访问同源页面。配置错误、控制端不可达或超时返回 HTTP 503、错误码和本次 `operationKey`。提交结果待核对时沿用原键。控制端确认同键异载荷时返回 409。 [凭据配置](../how-to/operator-communication.md)

高权限本机操作 `injection apply`、`git-hooks`、`smoke`，以及涉及 GitHub 或 Temporal 的 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 继续通过本机 CLI 办理。

## 如何验收

从 V2 仓库根目录执行。宿主版本和安装方式见[工作台使用说明](../../README.md#试验可视化工作台)。

```sh
npm ci --ignore-scripts
npm run workbench -- --profile observe --dump-config
npm run workbench -- --profile experiment --dump-config
npm run workbench -- --profile project-admin --dump-config
npm run workbench -- --profile precommit --dump-config
npm run workbench -- --profile flow-plugins --dump-config
npm run workbench -- --profile container-config --dump-config
npm run workbench -- --profile observer --container-config --dump-config
node --test test/container-config-host.test.mjs test/workbench-navigation.test.mjs
npm run workbench -- --profile communication --flow-plugins --dump-config
npm run workbench -- --profile communication --dump-config
npm run workbench -- --profile observer --dump-config
npm run workbench -- --profile document-governance --dump-config
npm run workbench -- --project-admin --document-governance --dump-config
node --test test/workbench-host.test.mjs test/project-admin-host.test.mjs test/flow-plugins-host.test.mjs test/readonly-pages-host.test.mjs test/live-delivery-http.test.mjs
node --test test/communication-workbench.test.mjs test/communication-client.test.mjs test/communication.test.mjs test/communication-http.test.mjs
node --test test/business-acceptance.test.mjs test/sqlite-journal-matrix.test.mjs test/browser-credentials.test.mjs
node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs test/daemon-client.test.mjs
node --test test/precommit-workbench-host.test.mjs test/workbench-navigation.test.mjs test/delivery-gates.test.mjs
node --test test/gate-rules.test.mjs test/gate-location.test.mjs test/delivery-readback.test.mjs
```

仅试验配置应列出 `xieshu-v2-experiment-runner`。`observe` 与 `experiment` 都应包含 `xieshu-v2-flow-plugins`、`xieshu-v2-worktrees`、`xieshu-v2-investigations` 和 `xieshu-v2-communication`。`--profile flow-plugins` 装配监听器、配置页与两个只读页。`--profile communication` 装配监听器和任务对话，加 `--flow-plugins` 时装配上述三页。宿主测试核对独立装卸与重装、导航去重、旧页面跳转及冷库预览。任务对话测试回读新调查详情链接及原会话的批准回执。

## 门禁诊断插件验收

可选的 `@xieshu-v2/gate-diagnostics` bundle 注入本机 `webServer`，在 `/xieshu/gate-diagnostics/` 提供规则目录、真实项目健康和隔离冒烟。用 `--profile gate-diagnostics` 单独启动，或加 `--gate-diagnostics` 与其他页面组合；装配时登记「门禁诊断」导航。宿主为 `xieshu-v2-gate-diagnostics` 配置可信协枢控制树的绝对 `repository` 路径，可选的 `statePath` 与 `temporalAddress` 和交付入口对齐。页面和通用路由不认识具体门禁：加载内置 provider 目录及可信控制端环境变量 `XIESHU_GATE_PROVIDER_DIRS` 列出的目录，新增声明和实现即可接入，加载失败的条目标为不可用。内置目录覆盖交卷自检、敏感路径与路径范围三个门禁，只在交卷前和候选推送前两个时机有条目；提交前的检查由项目级 Git 钩子执行，诊断不覆盖；未启用严格白名单的工单在健康里把路径范围检查报告为按本单配置关闭，不计入总状态。停用诊断插件关闭路由、撤下导航并等待已经接收的命令结束；诊断不持有安装状态，卸载不改变工作树。 [诊断插件](../../packages/gate-diagnostics/src/index.mjs) · [独立 profile](../../profiles/dsh/gate-diagnostics.json) · [provider 注册与证据判定](../explanation/design/gate-diagnostics.md)

```sh
npm run workbench -- --profile gate-diagnostics --dump-config
npm run workbench -- --profile precommit --gate-diagnostics --dump-config
node --test test/gate-diagnostics-host.test.mjs test/gate-providers.test.mjs test/gate-health.test.mjs test/gate-publication-probe.test.mjs
```

两种诊断配置都应列出 `xieshu-v2-gate-diagnostics`。宿主测试验证挂载时页面与只读 API 可访问，目录包含追加目录中的扩展 provider，健康与冒烟前后登记文件和夹具配置不变，卸载后路由消失且在途命令收尾，重新装配后路由恢复。改页面或装配后，在真实浏览器核对独立与组合装配、两页导航、真实健康与隔离冒烟。[诊断宿主测试](../../test/gate-diagnostics-host.test.mjs) · [诊断设计与复测](../explanation/design/gate-diagnostics.md)

在门禁诊断、门禁管理与项目接入页选取同一仓库和工作树，核对「Agent 交卷自检」的状态与原因。独立诊断页还可选择该规则并执行隔离冒烟。三页均通过可信控制树查询 provider，项目登记和用户级 Hook 路径应与交付使用的环境一致。
