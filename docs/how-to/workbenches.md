# 工作台使用与运维指南

本页回答：如何启动和使用协枢 V2 的各类工作台页面（门禁管理、试验可视化与真实交付、工作树盘点与补名、门禁诊断、任务对话、容器配置、Agent 配置、观察者情报、多仓治理）。项目总览见[README](../../README.md)，插件装配与验收见[DSH 插件开发架构](../reference/dsh-plugins.md)。

## 项目工作台

在 4328 的组合装配中，打开 <http://127.0.0.1:4328/> 即可查看待办、接入异常和近期交付。未装配的插件不显示入口。全部项目用于汇总，涉及写入时核对具体仓库、对象、版本及确认提示。任务汇总最多读取 500 条运行记录，来源失败或超出范围时页面会提示。

| 分组 | 操作 |
|---|---|
| 项目管理 | 从「项目列表」接入、筛选和巡检项目。「健康检查」查看巡检证据，「项目保护」检查本项目防护和共享底座异常，「接入与资源」查看接入配置、历史计划和资源预留。「项目配置」查看生效规则和覆盖项。 |
| 需求与执行 | 从「工单管理」查 GitHub 工单、定稿和关联任务，进入「任务看板」「调查研究」「任务对话」或「工作树」。工单观察者保留详情入口。 |
| 交付管理 | 从「交付记录」按同一次运行查看门禁。「审批与验收」汇总需答复、审核和确认的事项，链接回原操作页。「CI 运行」按项目查 Actions。 |
| 质量与治理 | 「测试中心」「治理中心」「门禁管理」分别核对测试证据、策略与交付门禁。 |
| 系统管理 | 从「平台配置」「Agent 管理」「运行与诊断」「流程试验」管理平台偏好、角色和共享注入，或查看诊断与试验记录。观察模式下不能启动试验。 |

首页「需巡检项目」统计尚未巡检、结果过期或存在阻塞检查的在管项目。点击数字可进入同口径的项目列表；已选仓库时直接打开该仓库的健康检查。组合工作台在窄屏下用「工作台菜单」展开分组入口。Agent 管理选择「全局默认」时修改平台默认配置，平台页面上的「返回项目」仅记录离开该页后的仓库上下文。

用项目选择器切换仓库，旧工单、对话和交付详情随之清空。「复制链接」保留当前页面地址和筛选。进入平台页面时保留返回项目的上下文，平台设置仍对全局生效。平台偏好需要独立的全局授权，项目授权无法代替。旧的门禁诊断、观察者和交付记录直链仍可访问。

工单完成定稿后，有在途任务时可直接进入对应看板；本浏览器留有启动记录时，可用「核对上次启动回执」查原运行。任务清单完整且项目符合准入条件时，页面提供「启动单 PR 交付」。在任务看板办理裁决前，按卡片列出的绑定核对仓库、候选、发布环境或调查版本，再确认具体动作。

## 测试中心

总览默认对齐[远程主线](quality-center.md#远程主线与轮次分类)。先核对远端分支、提交和核对时间。开发、PR、试验和未分类报告可以单独查阅。

运行 `npm run workbench -- --profile quality` 单独装配，或在既有启动命令追加 `--quality`。打开 <http://127.0.0.1:4328/xieshu/quality/>，从「项目全景」切换功能树、组件树或依赖树，查看复测建议和本机快照。接口观测归入消费组件，跨项目可从依赖反查使用方。页面不触发外部探测、测试运行和交付写操作。生成数据和离线阅读见[测试中心指南](quality-center.md)。

需要核对[巡检整改任务](quality-remediation.md)时可用 `npm run workbench -- --profile orchestration --quality`。从「巡检整改 → 整改任务 → Agent 进度」进入同一宿主的编排看板，核对仓库、原运行号和审批内容。跳转只读，裁决仍由原看板办理。

需要同时核对治理与业务保护时，运行 `npm run workbench -- --profile repo-governance --quality`。治理总览对照两份名册，单仓详情读取业务摘要。可从测试中心的「查看治理要求」返回对应仓库的测试类别。详见[两个中心互查](quality-center.md#两个中心互查)。

## 门禁管理工作台

「门禁管理」按交付 Run 核对全部七条门禁。页面顶部选择接入项目，下面两个视图共用项目、视图和交付 Run（Workflow 与 Run）的地址参数；刷新、前进后退与深链接按这些参数恢复选择。工作树不写入地址：页面按交付记录里的分支和工作树指纹，在本项目工作树列表里唯一比对原工作树。

- 「交付检查」（默认）：首屏先给出所选 Run 的当前阶段和最先需要处理的门禁，再按提交前、候选推送前、合并前列出全部规则。每条规则用原 Run 的执行证据说明命中路径、候选与基线 SHA、CI 检查名和事件号；证据链接打开「交付记录」中同一 Run 的确切事件。签收记录缺少执行事件时不把任何规则标成通过。
- 「项目规则」：顶部「项目级 Git 钩子」卡片列出源仓、钩子目录与 `core.hooksPath` 的当前取值，可刷新状态、安装或恢复、卸载。项目级规则平级排列，摘要显示当前配置；展开可核对策略来源与命中处置。敏感路径规则和例外由可信控制端 CLI 管理（L1 钩子与黑名单已收口至治理中心 Tab 1）。

项目规则展示当前生效的设置。交付记录展示该 Run 开工时固定的敏感路径策略和适用的路径范围。

```sh
npm run workbench -- --profile precommit
npm run workbench -- --profile project-admin --precommit
npm run workbench -- --profile observe --precommit
```

独立启动时可核对项目当前设置、登记工单的固定策略和项目级 Git 钩子；观察 profile 提供真实交付回读，可选择具体 Run 核对发布历史、同一 PR 与完整候选 SHA 的 CI、批准与合并。宿主装配门禁诊断插件时，导航显示「门禁诊断」。

项目级 Git 钩子的安装、状态与卸载也可用 CLI：`npm run project -- git-hooks status|install|uninstall owner/repo`。它只读源仓公共目录里的 writer claims 判断哪些树受管，主检出、澄清树、审查树与手动 writer 树不受影响。

[插件装配](../reference/dsh-plugins-catalog.md#门禁管理) · [项目级 Git 钩子](../explanation/design/precommit-smoke.md)

## 试验可视化工作台

列表按归档提交分批读取清单，只缓存索引和标题。打开详情时按原 Git 对象读取完整清单。归档分支更新后，刷新列表即可重新建立索引。

在安装了 DSH CLI `0.2.2-rc.5` 的主机上执行以下命令。需要安装宿主时可运行 `npm install -g @deepseek-ai/dsh@0.2.2-rc.5`。

```bash
npm ci --ignore-scripts
npm run workbench
```

默认的 `experiment` 配置提供「运行本版试验」。只需验收或回看证据时，可使用观察配置。

```bash
npm run workbench -- --profile observe --port 4329
```

在 <http://127.0.0.1:4329/xieshu/experiments/> 可以打开相同的轮次、真实任务和事件直链。观察配置仅装配记录和工作台，页面隐藏运行按钮，服务端对 `api/experiment` 的启动和状态请求返回 404。显式选择试验配置可用 `--profile experiment`。

左侧导航的「CI 运行」打开 <http://127.0.0.1:4329/xieshu/ci/>：按仓库观察多个 GitHub 项目的 Actions 运行统计、触发链、时间线、workflow 明细与失败记录。数据由服务端经 `gh` CLI 读取并短缓存，页面按所选间隔轮询实时刷新。接入项目自动纳入，额外关注的仓库可在页面上添加或移除，保存在仓库根的 `.xieshu/ci-projects.json`，默认预填本仓与验证仓；workflow 职责说明以 profile 配置为准，重新装配即生效。新增观察仓库后会直接显示该仓库的 CI。失败记录中的「同分支后续运行成功」只说明该工作流在同一分支稍后有成功记录；验收某个候选时仍需核对完整 SHA。部分仓库读取失败时，页头标出已读取范围。该插件只读取 GitHub，不写入任何仓库。

打开 <http://127.0.0.1:4328/xieshu/experiments/>。点「运行本版试验」会执行当前候选的微编排场景，基线仅记录版本。清单按场景保存测试名和实际结论，可从 [试验归档](delivery-cli.md#每次迭代的流程试验) 核对运行证据。

对于保留双版本轨迹的历史试验，选择一次运行和一个场景，按模式层、领域层或引擎层查看两版流程的执行顺序、首次分叉和步骤详情。每行右侧的状态区分调度、返回、失败和待核对。选中步骤后，默认「阅读视图」用一句话说明这一步发生了什么。本地捕获还会从对应的 Temporal 事件中提取发生时间、仓库、分支、PR、SHA 或活动尝试等已记录字段。可点关联事件回看调度与启动，再核对步骤的输入、判断、输出和适配器操作。切到「Agent 视图」可查看同一步骤的投影 JSON，本地捕获还可展开原始事件。也可以选择另一轮历史候选作对照。层内对比会定位第一处步骤或子步骤差异。两侧证据粒度不同时，页面会提示原因。点击本地步骤可回读对应的 Temporal 历史事件；本版本产生的长期归档包含三层步骤投影；较早的精简归档仅展示当时保存的业务步骤。

固定试验的场景列表按当轮记录展示。S01–S13、S14a、S14b 是跨轮稳定的场景编号。Temporal 事件号归属于各自的 Run；S12 的账本事件号归属于资源端 SQLite 账本。每行同时列出试验结果和版本差异。两侧试验都通过时，业务步骤仍可能分叉。点击「第几步分叉」可展开两侧对应步骤，再分别点击事件号查看详情。切换历史候选后，列表随对照版本更新。旧轮次缺少某个场景时，对应侧显示「无记录」。

工作台默认读取仓库共享的 Git 试验目录、主工作树的 `.xieshu/reports` 和已获取的 `experiment-history` 分支。运行 `npm run workbench:sync` 后点击刷新，可看到远端新增记录。自定义报告根目录和端口可用 `npm run workbench -- --reports /path/to/reports --port 4329`。agent 可读取相同地址下的 `api/runs` 及 `api/runs/<key>`。

从左侧导航进入「交付记录」，上方保留所选任务的会话绑定、候选、CI 和 GitHub 合并信息。下方左栏在项目下拉框下选择任务，默认是「全部项目」；下拉框合并已接入项目与交付记录里的仓库，已接入但尚无交付的项目也会列出。选择仓库后只显示该项目的任务，没有记录时清空上一任务的摘要、事件轨迹和详情，并提示「该项目暂无交付记录」。选择写入链接的 `repo` 参数；任务、Run、事件直链、复制事件链接、刷新和浏览器前进后退都保留当前项目，旧的只含 `delivery`、`runId` 或 `event` 的链接仍按「全部项目」打开。没有装配项目接入插件时选项来自交付记录，浏览不受影响。中栏默认显示完整交付时间线，右栏展示所选事件详情。轨迹行首是事件号和层次，事件名称下方是说明，状态图标和文字靠右。旧版 Temporal 签收记录沿用 Workflow 历史编号；外部记录使用带 Orca 或 GitHub 前缀的工作台编号，GitHub 检查步骤沿用作业内步骤号。行间时间表示相邻记录的时间差，缺少时间的记录单列。「只看签收重点」按会话与候选、检查与批准、合并与终态三个环节列出相应事件。[试点 PR #4 的完整时间线](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01)

普通 PR 的门禁摘要按同一 Run 的门禁清单和候选展示发布、首轮检查、批准、批准后重测与合并证据。若存在匹配当前完整 40 位候选 SHA 的 `gate-report.json` 或控制端权威绑定冲突，门禁摘要同步只读展示分项通过数、跳过数、耗时、可展开 `gateId` 明细、冲突警示与 `/xieshu/repo-governance/` 直链；缺失回执或 SHA 不一致时保持原样，不展示旧绿灯。点击检查链接可直接查看对应的 Actions 轮次。关联信息不匹配时，工作台保留缺项，可回到原始事件查证。

在事件轨迹上选择「全部」「模式层」「领域层」或「引擎层」，也可以同时勾选「只看签收重点」。例如筛选领域层重点，可连续核对发布 PR、CI 通过、合并前复核与合并回执。点开其他层的关联事件会切到对应层，浏览器后退可恢复先前的筛选和事件。[试点 PR #4 的领域层签收重点](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&layer=domain&view=highlights)

选择一行后，右栏保留事件的来源、精确时间、类型和全部已公开字段。完整 Temporal 历史还可按输入、判断、输出回看步骤，点击关联事件核对前因后果。展开「查看事件投影 JSON」可核对页面使用的数据，复制事件链接可直达该事件及当前筛选。在窄屏上用「任务」「事件轨迹」「事件详情」切换。[试点 PR #4 的合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46)

观察正在交付的任务时，用 `XIESHU_PROJECT_STATE` 指向守护进程使用的登记库，组合装配项目接入页。

```sh
XIESHU_PROJECT_STATE=/path/to/registry.sqlite npm run workbench -- --profile observe --project-admin --port 4329
```

打开「交付记录」，刷新后可查看登记库中的协枢任务。任务详情随运行显示 PR、候选完整 SHA、CI 及当前等待状态。事件直链的 `runId` 和事件号共同标识一次执行中的事件。任务入口可查看最新执行。登记库不可读时仍可打开本地签收记录。

已签收的任务来自当前版本的 `docs/history/*-signoff.json`。同一 Workflow 在列表中占一行，同一 Run 已有归档时优先使用签收证据。签收新任务时按现有索引格式记录 Workflow ID、Run ID、会话指纹、候选、重点事件编号及原件的 SHA-256。主工作树的 `.xieshu/signoff/<workflowId>/` 可保留 Temporal 历史 `history-final.json`、Orca 原件 `orca-create.json` 和 `session-candidate.json`、GitHub 原件 `candidate-ci.json` 和 `github-final.json`。工作台核对文件摘要及其与本单的关联。缺少完整历史的机器仍可查看索引留下的签收摘要和本机留存的其他来源。agent 可以读取同一入口下的 `api/deliveries`、`api/deliveries/<workflowId>` 及 `api/deliveries/<workflowId>/events/<key>`。Temporal 使用事件编号，外部来源使用时间线返回的稳定标识，例如 `github-merged`。[签收索引示例](../history/claude-task-signoff.json)

`npm run workbench -- --dump-config` 可核对当前 DSH profile 的组合结果。[插件装配与三层职责](../reference/architecture-plugins-and-config.md#dsh-插件装配)

## 工作树盘点与补名

「工作树」页盘点同一 Orca 环境的工作树与目录工作区，回答每棵树是谁建的、绑定到哪次切片、整合、调查或会话、显示名是否已生效。协枢树按建树标记、分支、登记记录、写者声明和历史父子关系互证；手动创建、外部导入、主工作树和目录工作区沿用各自名称。证据不足的树显示「来源待确认」并保留原名，名称形似工单号或仅关联 Issue 的其他树同样要先核实。

```sh
npm run workbench                                   # 主工作台，导航含「工作树」
npm run workbench -- --profile observe              # 观察工作台，含「工作树」与「调查研究」
npm run project -- worktree-inventory               # 只读盘点
npm run project -- worktree-name backfill           # 存量补名试算，不改 Orca
npm run project -- worktree-name backfill --apply   # 按试算结果补名并记录
npm run project -- worktree-name retry <工作树 identity>
```

打开 <http://127.0.0.1:4328/xieshu/worktrees/>，按「协枢树」「来源待确认」或「命名待补」筛选，展开明细核对原生身份、建树标记与原操作键。页面只回读，不改显示名。

补名只处理来源已核实且仍沿用协枢初始名称的协枢树，人工命名一律保留。父树已移除的 Worker 树按历史父子关系与写者声明核实，没有角色证据时只用「工单 #编号 · Worker」。每次续办先读 Orca 核对现值，已生效的回读结果确认完成；Orca 拒绝、超时或回读不明时记为待补并保留原因，沿原身份再次续办，不重发。`--apply` 和 `retry` 会改 Orca 显示名并写登记库，由操作员确认后执行。[命名规则与记录](../reference/architecture-onboarding.md#工作树显示名与盘点) · [页面装配](../reference/dsh-plugins-catalog.md#工作树与调查详情)

## 门禁诊断工作台

诊断插件从同一个入口核对已装载的门禁，把两类证据分开呈现。「真实项目健康」只读查看已登记项目与绑定的 Orca 工作树上的安装状态和执行证据；「隔离冒烟」在临时 Git 夹具与替身传输里复测门禁是否仍按声明生效。探针不安装、启停、提交或推送，也不写入项目登记、GitHub 和现有交付 Run。

```sh
npm run workbench -- --profile gate-diagnostics
npm run workbench -- --profile precommit --gate-diagnostics
```

打开 <http://127.0.0.1:4328/xieshu/gate-diagnostics/>。「规则目录」按执行时机列出每条规则的英文 · 中文名称、作用、命中后果和记录落点。「真实项目健康」选择登记项目与工作树后给出各门禁的状态、读取时间和来源，证据不足时显示待验证；要读取发布前门禁的执行证据，按[试验可视化工作台](#试验可视化工作台)的方式提供 Temporal 地址。「隔离冒烟」可对单条或全部支持的门禁执行，逐条报告预期与实际。与门禁管理同宿主时，两页通过左侧导航互相进入。

不用工作台时可直接调用 CLI：

```sh
node bin/project.mjs gate-diagnose catalog
node bin/project.mjs gate-diagnose health <owner/repo> <工作树 identity>
node bin/project.mjs gate-diagnose smoke [<门禁 ID>]
```

新增门禁只需在 provider 目录增加声明和实现，目录、页面和路由随之生成。[设计与复测](../explanation/design/gate-diagnostics.md)

## 任务对话工作台

审查门禁与审查报告有各自的时间。若审批或 CI 卡片先于报告出现，卡片会显示已核对的发布前审查放行时间。报告送达后，按实际收件顺序展示发现明细。核对时以同一候选和基线为准。

4330 沟通服务独立于 Cordis/DSH。可选的 `node bin/im-connector.mjs --config <path>` 用低权 `source` 凭据接入外部 IM，只提供查询和普通留言。连接器独立持有通知队列，停机时 4330、4328 和交付流程继续运行。[连接器操作指南](operator-communication-operations.md#独立外部-im-连接器)

每个已绑定的工单或独立任务有一位任务主 Agent。用户与它在同一条对话里留言、提问和答复，并能分辨答复是「已保存」「任务主 Agent 已读」还是「已回传结果」。沟通事件由独立的控制端进程保存，工作台只是入口之一：停用工作台宿主后，任务主会话仍可经命令行和会话 Hook 往返。

```sh
npm run project -- communication serve                      # 控制端沟通接口，默认 127.0.0.1:4330
npm run workbench                                           # 主工作台，导航含「任务对话」
npm run workbench -- --profile communication --port 4329     # 只启动任务对话页
```

打开 <http://127.0.0.1:4328/xieshu/communication/>，按仓库选择事项。受管项目的新单工作树工单派发确认后自动接入任务对话，右栏先展示启动事件。原主 Agent 提交首版草稿后，右栏展示版本、已定事项和未决问题。从绑定起，工作台与原主会话并行受理留言和答复。定稿前也可以对草稿条目提议修改或在请求卡里答复。提交答复后状态依次变为「答复已保存」「任务主 Agent 已读」「已回传结果」。交付结果可附合并或部署的原始回执。页面可见时每 3 秒刷新，提交结果不明时沿用原操作键重试，不会重复记录。

工作台与原会话分别取得机器授权。会话 Hook 自动取件，原主会话在实际收到后显式确认已读，再关联原答复回传结果。「项目配置」只读展示多端并行。原会话确认定稿回执时拿到直达该事项的链接。命令行、接口与排障见[操作指南](operator-communication.md)，装配与验收见[任务对话插件](../reference/dsh-plugins-catalog.md#任务对话)。

## 容器配置

保存后若看到「回执待核对」，保留页面和原修改再次保存。同一目标、修订号和内容会沿用原操作键。收到有效修订号与覆盖内容后，页面才会显示保存成功。遇到修订冲突时重新读取配置再调整。

「项目配置」位于 `/xieshu/config/`，可查看项目与容器编排、护栏和澄清设置。全局偏好位于「平台配置」(`/xieshu/config/platform`)。它随 `observe` 和 `experiment` 装配，也可用 `--profile container-config` 单独启动。编辑前让工作台和 4330 使用同一登记库，并配置宿主凭据。[容器配置工作台与本地 CLI](project-onboarding.md#容器配置工作台与本地-cli)

## Agent 配置

「Agent 管理」页在 `/xieshu/agents/` 展示全局和已登记仓库的配置。它随 `observe`、`experiment` 装配，也可用 `--profile agent-profiles` 独立启动，或以 `--agent-profiles` 与其他页面组合。先运行 `npm run project -- communication serve`，按授权范围为宿主配置工作台凭据。全局配置要求凭据覆盖全部已登记仓库。[装配与接口](../reference/dsh-plugins-catalog.md#agent-配置)

```sh
npm run project -- agents catalog
npm run project -- agents models --agent codex --role review --repository owner/repo --refresh
npm run project -- agents list --repository owner/repo
npm run project -- agents configure lead --repository owner/repo --agent claude
npm run project -- agents configure review --repository owner/repo --agent codex --model '<模型ID>' --effort high
npm run project -- agents reset review --repository owner/repo
```

| 配置 | 使用时机 |
|---|---|
| `default` | 未指定角色配置时提供整组默认值 |
| `lead` | 多 Agent 父任务未预设子任务时，由协调会话拆解目标 |
| `delivery` | 单 PR 工单创建实施工作树与会话 |
| `review` | 为候选提交启动独立审查 |
| `investigation` | 按已批准的澄清范围派发调查 |
| `observer` | 在已开启观察者的事项中触发只读核对 |

协调与调查可分别选择模型。仅配置调查时，协调会话仍继承默认值。指定子任务的父任务会直接派发，各子任务按自己的流程选取角色。

角色显示「与继承值相同」时，可用「恢复继承」跟随上层后续变更。要固定当前选择则保留覆盖。配置或重置时省略 `--repository` 即修改该角色的全局配置。角色按仓库、全局角色、仓库 `default`、全局 `default`、`XIESHU_ORCA_AGENT`、内置 Claude 的顺序选择允许的配置。支持 Claude、Codex 和 Antigravity。观察者可在事项级覆盖，只接受本地执行可用的思维强度。

目录读不到时可输入自定义模型 ID。`--model ""` 和 `--effort ""` 分别清除显式模型和强度，交给 Orca 或只读客户端使用默认值。指定思维强度需要显式模型。切换 Agent 会清除旧模型和强度，切换模型会清除旧强度。用 `reset` 恢复整条配置的继承。已经固定执行配置的任务沿原快照办理。

## 观察者情报

打开 <http://127.0.0.1:4328/xieshu/observer/>，为已绑定原主会话的 Issue 选择观察者。类型和名称来自该会话所在的 Orca 工作树。本机 Codex 和 Claude 可执行只读核对，最近的记录保留当时的承办类型、结论和原回执链接。配置按 Issue 保存在沟通控制端，关闭页面后仍有效。

原主会话在中断后恢复、准备报告整单交付时收到核对回执。负责人可以回读已核事实和缺项，再沿当前入口办理交付。独立页面用 `npm run workbench -- --profile observer` 启动。[配置与复测](operator-communication-delegation.md#观察者核对)

## 多仓治理中心

「治理中心」位于 `/xieshu/repo-governance/`（旧 `/xieshu/governance/` 自动 308 跳转至此），治理统计与办理仅面向 `registry.sqlite` 已接入受管仓，提供多仓 4 维接管健康总览、单仓 Tab 1「7 大机械治理清单」、Tab 2「文档治理台账」、经 4330 的策略绑定与豁免审批以及 3+1 分类处理入口。它随 `observe` 与 `experiment` 默认装配（侧边栏仅保留单一「治理中心」导航），也支持独立启动或按 `--repo-governance` 与其他页面组合：

```sh
npm run workbench -- --profile repo-governance
npm run workbench -- --profile observe
npm run workbench -- --profile project-admin --repo-governance
```

从仓库行点「门禁执行图」。启用[执行计划](project-onboarding.md#按时机规划门禁)的仓库先按本机、PR 与批准后重测、合并队列查看检查范围和前置。展开检查可读入口、排查命令、实际耗时和已有的用例统计。上游阻塞、缺证和告警分开显示。手动专项另列，页面不执行项目命令。

在「门禁执行图」下切换「项目生命周期」与「接入结构目录」。生命周期依次显示编码、本地提交、本机验收、交卷与推送、创建 PR、批准后重测、合并队列、部署验收。从“查看 N 项”进入对应时机，地址栏保留所选视图或时机。发现钩子或工作流只代表配置存在。首轮和重测分别按最新回执的尝试次数判断，部署仍需独立环境证据。

接入结构按当前项目展示清单、计划、实际检查入口、工作流、公共模块和自测。折叠文件夹可聚焦某个目录，缺失文件和本机回执不提供 GitHub 链接。

展开「查看实际接入」可按触发方式、调度入口、检查脚本和底层模块查看全仓关系。切换命令可对照 `npm test` 和单项检查。展开云端工作流查看任务与命令，展开检查查看单项入口和引用。

要单独看某类治理，点 7 张速览卡上的「看执行图」，或在图上切换分类。选择治理项可核对清单时机、关联入口、检查内容和核验依据。「查看本类清单」回到原有操作区。可用 `?repository=owner%2Frepo&tab=flow&pillar=architecture` 分享本仓架构图，省略 `pillar` 查看全仓。

执行图读取本机工作树和 Git 生效目录的可执行钩子。L1 安装要求、清单时机和实际发现的配置分开显示。静态关系不能证明脚本已运行，条件分支和动态调用可能未显示，文件链接指向当前 HEAD。

可按仓名和状态缩小范围。切仓或核验失败时先等当前仓详情返回，再核对提交和待处理项。筛选后若有已隐藏选择，用「查看已选」找回或用「移除隐藏项」排除。确认窗口逐项列出实际操作范围。变更仓库、提交或项目内容后重新核验。缓存已取得但未通过验真时，先检查错误依据。

派工时控制端会再核对源仓工作树和完整提交，提交变化后请刷新重选。派工回执不明时，再次提交原勾选只会核对原工作树、会话和带操作键的首条简报。无法唯一匹配时保留待核对状态，不会重发。策略或豁免回执超时，可在当前页面切回原仓，点「核对原请求」使用原操作键核对。该页面仅在内存中保留未决请求。关闭或重新加载整个页面后，请先在控制端查证原结果。

- **首屏 4 维接管健康总览**：按 ① 交付通道 / ② 规则与护栏注入（L1 按项目开关核验）/ ③ 文档治理 / ④ 代码治理展示 5 档总态、核验时间与提交 SHA。云端 CI `gate-report.json` Artifact 按不可变 `(repository, commitSha)` 在本机持久化只读缓存（命中零重复拉取，未命中异步补拉不阻塞首屏）；尚未完成与当前 SHA 匹配的首轮实证标 `pending-verification`，本机或控制端不可达标 `unknown`。
- **单仓 Tab 1「7 大机械治理清单」**：顶部 7 格速览卡下按 7 大落点分组（三端 Hook / L1 `pre-push` / 高危黑名单 / `xieshu` CLI 归入 ⑤ Hook 与护栏，`xieshu-delivery.yml` 归入 ⑦ CI 与合并门禁），支持来源筛选芯片（全部 / 协枢注入 / 模板要求 / 项目追加 / 缺口）与「按 7 大落点 ⇄ 按 6 执行时机泳道」视角切换。
- **单仓 Tab 2「文档治理台账」**：顶部呈现文档类协枢注入状态条（`xieshu-flow` / `xieshu-governance` 技能、仓内共用治理规则段、入口与专题规则）与最近合入治理提交摘要，下方按 5 个治理分区（常驻入口 / 治理与规则 / 活文档 / 冻结与草稿 / 待治理与异常）呈现真实台账、预算进度条、断链直定位与 `docs/other/` 积压，并支持勾选待治项联动入口 ② GitHub 预填治理工单或入口 ③ 唤起本仓原生 Orca 会话。
- **策略与 3+1 入口**：模板/特征/档位绑定与豁免审批/驳回/撤回经 4330 代理（保留 `operationKey` 幂等与 409 冲突反馈）。入口 ① 就地同步本机确定性注入或 L1 Git Hook（计划过期、阻断或失败会明确提示）；入口 ② 预览标准工单并生成 GitHub 原生 `/issues/new?...` 预填链接，工作台服务端零 GitHub 写凭据；入口 ③ 按 `(repository, selectionDigest)` 防重唤起本仓原生 Orca 会话；第 ④ 类外部/环境冲突（外部 `core.hooksPath`、PATH 缺失、GitHub 分支设置、4330 未启动）仅展示精确原因与外链，绝不强覆盖。[插件装配](../reference/dsh-plugins-catalog.md#多仓治理中心) · [控制端 CLI](project-onboarding.md#受管项目注入)
