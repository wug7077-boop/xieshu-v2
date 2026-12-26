# 工作台使用与运维指南

本页回答：如何启动和使用协枢 V2 的各类工作台页面（试验可视化与真实交付、工作树盘点与补名、门禁诊断、任务对话、容器配置、Agent 配置、观察者情报、多仓治理）。项目总览见[README](../../README.md)，插件装配与验收见[DSH 插件开发架构](../reference/dsh-plugins.md)。

## 项目工作台

已有守护进程和工作台授权时，运行 `npm run workbench -- --profile observe --project-admin`，打开 <http://127.0.0.1:4328/>。默认聚合工作台有权读取的仓库，项目选择器可缩小范围。独立插件只显示已装配的能力。

| 日常入口 | 可见内容和操作 |
|---|---|
| 新任务 | 选择项目后输入需求，按任务卡找回主会话和规划稿。已有项目上下文会自动带入。 |
| 事件流 | 按仓库、任务、事件类别或关键词筛选，查看任务进展、消息、待决事项与决定回执。点开查看来源，按需加载更早记录。 |
| 待我处理 | 完整待办独立于历史分页。可以直接提交文字或选项答复。审批、风险、阻塞和调查进入原事项核对再处理。另一端办理后，已关闭的事项退出待办。 |
| 全部任务 | 查找执行中的任务和历史执行。详情的概览、约定与验收、交付回执、动态与对话围绕所选任务展开。技术步骤、资源锁及会话位于执行与诊断。 |
| 项目 | 查看项目列表、健康检查、项目保护、接入与资源，选择项目后再操作。 |

在「任务工具 → 工单管理」按编号核对已有工单、授权开工。启动回执不明时使用原启动记录核对。已在途的任务直接打开对应执行。任务列表最多读取 500 条运行记录，事件流的开放事项从登记库独立查询。

事件列表的「未读」使用本浏览器最近 2500 个已读标记，搜索与批量标记只覆盖已加载且符合筛选的记录。标记已读不会答复或批准。开启桌面提醒后，在浏览器允许且工作台页面保持后台运行时，新待办会触发不含业务正文的提醒。断线期间可在重连后回看记录。查看[接入契约和恢复规则](../reference/workbench-activity.md)。

出现反例时，可查看原假设、证据、影响与建议。选择保留约定补查，或返回工单修订。新版定稿、核对和开工授权分开办理。执行交接先核对原会话和写入权，等待回执期间不能重复派发。详见[执行阻塞处理](../reference/architecture-delivery-flow.md#执行阻塞与换版)。

「任务工具」保留工单、调查、任务对话、交付记录和工作树。「项目与质量」提供配置、CI、测试与治理。「平台管理」提供平台配置、Agent、运行与诊断、流程试验。通过「工作台菜单」可在窄屏打开导航。切换仓库清空旧选择，复制链接可分享当前可核对的事项，访问者仍需独立授权。

看板的「当前候选审查」按运行号和完整 SHA 显示最新结论。逐项核对证据、缺项、阻塞与建议。派审暂停时等待恢复。人工豁免会保留原问题、理由、裁决人和决定 ID，跳过审查另标未审。历史记录和缺少候选绑定的旧清单不能证明本版通过。[按候选验收](../reference/architecture-delivery-flow.md#按候选验收)

## 新任务与规划稿

在启用任务对话插件的本机工作台打开[新任务](http://127.0.0.1:4328/xieshu/communication/planning)。在同一页的「我的任务」找回讨论。工作台与控制端需要同版本，工作台机器凭据要有对应仓库权限。主 Agent 继承项目的默认配置，可在 Agent 管理中覆盖。会话需启用[通信 Hook](operator-communication.md)。

1. 输入想法或同仓库的 GitHub Issue 链接。首次发送先登记任务，再建专属 Orca 主树和聊天会话。相同工单已有主任务时直接打开，已有旧线程则沿用历史对话链接。
2. 从左栏继续讨论。右栏顶部「文档目录」按标题层级列出章节。点箭头展开或收起分支，点标题跳到原文。滚动时目录标出当前章节，收起后仍显示所在位置。实施 Spec 的「验收条件」下可直接定位各项 AC。手机可在会话与稿件间切换。
   默认比较相邻两轮，新增用绿色下划线，删除用红色删除线。目录只列所选轮次的标题。阅读位置按任务、文稿和轮次分别保存。
3. 对主 Agent 说「把刚才那段连同表格完整入稿」或「只定稿第一节」。保存成功且正文有变化才会增加轮次。已确认范围不可直接覆盖。明确同意变更后，受影响的部分回到讨论状态，原定稿保留在历史轮次。定稿和结束讨论均不会创建工单或触发交付。
4. 结束讨论后仍可查看成果，恢复时沿用原会话。「历史对话」可查旧工单的留言与审批。启动或发送回执不明时选择「核对原任务」，避免新建第二张卡。

首次接入旧讨论由控制端按仓库和原会话身份一次性迁入，工作台没有跨会话绑定接口。讨论和方案只存用户级登记库。Orca 最近消息窗口有限，界面会标出无法确认连续性的记录。断开时仍可查看已归档内容，原生附加工具和附件可回 Orca 查看。

### 主 Agent 的规划命令

在绑定会话中使用 `xieshu plan read --outline` 查看目录、版本、消息编号和确认记录。用 `xieshu plan capture` 标记本轮即将给出的首稿，Stop Hook 取得最终答复后保存。结束回执缺席时，控制端核对已完成的同轮 Orca 回复和消息原文后补存。新一轮提问不继承上轮的采集请求。普通提问保持原稿。其余命令的 `-` 从标准输入接收 JSON。

```sh
printf '%s' '{"section":"all","document":"main"}' | xieshu plan read -
printf '%s' '{"baseRevision":1,"operationKey":"append-example","sourceMessageId":12}' | xieshu plan append -
printf '%s' '{"baseRevision":2,"operationKey":"revise-example","before":"旧句","text":"新句","preview":true}' | xieshu plan update -
printf '%s' '{"baseRevision":2,"operationKey":"revise-example","before":"旧句","text":"新句"}' | xieshu plan update -
printf '%s' '{"baseRevision":3,"operationKey":"confirm-example","section":"章节编号","confirmationMessageId":15}' | xieshu plan finalize -
```

示例中的轮次、消息和章节编号须换成当前任务的实际值。引用原答复时使用本任务的助手消息编号。多处修改可用 `edits` 组织在同一请求中。如需调整定稿范围，用户明确同意后，修改请求带上新的用户消息编号 `changeConfirmationMessageId`。用 `plan history` 回读，`plan cancel -` 取消预览。操作回执不明时沿原键、原内容重试。选择具体文稿时传 `document`，默认 `main`。

### 实施 Spec 预览

在任务里直接对主 Agent 说「只把第一个场景整理成实施 Spec，先不建单」。也可以在规划稿中选一段文字，点「用选段起草 Spec」，检查输入框里的范围再发送。无需另开会话。同一任务可以有多份 Spec，各自保留轮次。

- 右栏切到「实施 Spec」，选择稿件与轮次。点 AC 编号下的来源，查看原句、主 Agent 的判断、约束、反例及核查证据。定位规划原文后可以回到刚才的验收项。
- 点「改写」只会预填消息。也可直接说「只改 AC2，补上失败场景」。普通提问不会自动改稿。工作台会把发言时的文稿名和轮次作为定位信息传给主会话。
- 规划更新后，原句、所在行或定稿状态有变化的项目提示核对。程序不能判断所有语义影响，仍由主 Agent 核对范围和证据。讨论中的来源可用于预览。
- 「导出正文」下载当前轮次的 Markdown，含目标、范围、可选方案、排除项和验收条件。内部核查与来源留在协枢。保存、查看和导出都不会修改规划、创建工单或启动交付。

主 Agent 先用 `xieshu plan read --outline` 查来源，再用 `xieshu spec help` 查看字段。下例中的文稿、轮次和原句须替换为当前任务的真实内容。

```sh
xieshu spec list
printf '%s' '{"id":"entry","operationKey":"entry-1","baseRevision":0,"title":"登记","goal":"能找回讨论","scope":"首次发送","items":[{"text":"可从列表找回任务","sources":[{"document":"main","revision":1,"quote":"保留任务入口"}]}]}' | xieshu spec create -
printf '%s' '{"id":"entry","operationKey":"entry-2","baseRevision":1,"items":[{"id":"AC1","text":"重新打开列表后可以找回任务"}]}' | xieshu spec update -
printf '%s' '{"id":"entry","ac":"AC1"}' | xieshu spec sources -
printf '%s' '{"id":"entry"}' | xieshu spec check -
printf '%s' '{"id":"entry"}' | xieshu spec history -
printf '%s' '{"id":"entry","revision":1}' | xieshu spec read -
```

写入可带 `preview:true` 做无保存预检，提交时去掉此字段。每项至少一条原文依据，规划原句重复时可加 `section` 或扩大选段，引用讨论用 `{messageId,quote}`。新增项省略编号，局部更新按编号合并，删除用 `remove:["AC2"]`。有变化才增加轮次，已删除的编号不会复用。回执不明时沿原操作键和内容核对，版本冲突则先读最新轮次。

### 立项预览

在当前任务的「实施 Spec」选择稿件，点击「准备立项预览」。可按已定稿的规划章节或单条验收要求选择范围。检查预填消息后发送给原主 Agent，也可以直接说「只为 AC1 和 AC3 预览拆分，先不建单」。讨论中来源保留提示。若已经有预览，从「立项预览」打开，点「调整范围」重新选择。

- 「工单安排」展示独立工单或父子工单。点标题看拟发正文，点「为什么这样安排」看拆分理由和精确前置关系。依赖分层只说明前置条件，执行顺序留待开工时决定。
- 「AC 关联」里点验收项看分工、子工单内的验收编号和整体核验步骤。点责任点查看工单，再从工单回到相应 AC。圆点表示有人承接，验收结论需要交付证据。
- 继续在原会话里说「把 C 和 D 合并，其他内容不变」。保存后右栏标出相邻轮次的变化，右上角可回看旧稿。来源变化、漏项、越界或依赖成环时查看范围检查。「预演与发布」先展示原任务后续如何关联，查看预演不会写入 GitHub 或 Orca。
- 主 Agent 用 `xieshu launch help` 查看格式。按 Spec 标识调用 `launch list|read|history|check|create|update`，写入须带最新 `specRevision`、预览的 `baseRevision` 和独立操作键。可先传 `preview:true` 预检。一次修订只替换显式传入的字段，列表整体替换。确认范围、正式建单、定稿和开工仍需分别处理。

### 发布 GitHub 工单

1. 在最新一轮「立项预览」打开「预演与发布」，点「准备发布」。若看不到该按钮，检查任务是否仍在讨论、是否已有发布记录、范围检查是否通过。旧轮次、来源变动和未处理的范围问题需要先由主 Agent 核对。
2. 每张工单默认新建。要复用时输入同仓库的 Issue 编号，已有工单必须开放、标题和正文相符、归属与依赖无冲突。协枢不会覆盖正文、抢占父级或移除已有关系。
3. 点「核对发布内容」，逐张展开拟发正文。核对仓库、预览和 Spec 轮次、未定稿提示、前置方向与复用对象。新工单正文末尾含用于恢复的隐藏标识。勾选确认后点击「确认发布到 GitHub」才会写入。规划、对话、核查记录与 AC 分工表留在原任务。
4. 「发布记录」展示工单链接及每一步的回读结果。关页后可从原任务重新打开，主 Agent 也可以用 `launch read` 查看。单份 Spec 只对应一组发布记录，修订预览不会自动改写已发布内容。工单核实后仍待定稿，发布不会改树、创建子树或启动交付。

**授权有效期为 24 小时**。每次新写入前都会核对原批准人的仓库权限、启用状态、GitHub 仓库身份和清单版本。超时或权限失效时，可先回读已发出的操作。仍有未执行步骤时，获授权的操作者可在原记录点「重新核对并批准剩余步骤」。只能续办未变化的原清单。

**断线或出现差异时**，回到同一份记录点「核对并接续」。系统先查已发出的操作，找到唯一匹配结果才继续未尝试步骤。零个或多个候选、正文或关系不符时保留已办部分，需核对 GitHub 侧的实际结果。不要另起一份预览重发。发布结束后可点「重新核对 GitHub」查看漂移，已删的关系不会自动补回。

## 测试中心

总览默认对齐[远程主线](quality-center.md#远程主线与轮次分类)。先核对远端分支、提交和核对时间。开发、PR、试验和未分类报告可以单独查阅。

运行 `npm run workbench -- --profile quality` 单独装配，或在既有启动命令追加 `--quality`。打开 <http://127.0.0.1:4328/xieshu/quality/>，从「项目全景」切换功能树、组件树或依赖树，查看复测建议和本机快照。接口观测归入消费组件，跨项目可从依赖反查使用方。页面不触发外部探测、测试运行和交付写操作。生成数据和离线阅读见[测试中心指南](quality-center.md)。

需要核对[巡检整改任务](quality-remediation.md)时可用 `npm run workbench -- --profile orchestration --quality`。从「巡检整改 → 整改任务 → Agent 进度」进入同一宿主的编排看板，核对仓库、原运行号和审批内容。跳转只读，裁决仍由原看板办理。

需要同时核对治理与业务保护时，运行 `npm run workbench -- --profile repo-governance --quality`。治理总览对照两份名册，单仓详情读取业务摘要。可从测试中心的「查看治理要求」返回对应仓库的测试类别。详见[两个中心互查](quality-center.md#两个中心互查)。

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
npm run workbench -- --profile project-admin --gate-diagnostics
```

打开 <http://127.0.0.1:4328/xieshu/gate-diagnostics/>。「规则目录」按执行时机列出每条规则的英文 · 中文名称、作用、命中后果和记录落点。「真实项目健康」选择登记项目与工作树后给出各门禁的状态、读取时间和来源，证据不足时显示待验证。「隔离冒烟」可对单条或全部支持的门禁执行，逐条报告预期与实际。

不用工作台时可直接调用 CLI：

```sh
node bin/project.mjs gate-diagnose catalog
node bin/project.mjs gate-diagnose health <owner/repo> <工作树 identity>
node bin/project.mjs gate-diagnose smoke [<门禁 ID>]
```

新增门禁只需在 provider 目录增加声明和实现，目录、页面和路由随之生成。[设计与复测](../explanation/design/gate-diagnostics.md)

## 任务对话工作台

任务对话可回看历史报告。当前任务的开放裁决和对应候选证据从任务看板核对，消息已读不改变裁决。

4330 沟通服务独立于 Cordis/DSH。可选的 `node bin/im-connector.mjs --config <path>` 用低权 `source` 凭据接入外部 IM，只提供查询和普通留言。连接器独立持有通知队列，停机时 4330、4328 和交付流程继续运行。[连接器操作指南](operator-communication-operations.md#独立外部-im-连接器)

每个已绑定的工单或独立任务有一位任务主 Agent。用户与它在同一条对话里留言、提问和答复，并能分辨答复是「已保存」「任务主 Agent 已读」还是「已回传结果」。沟通事件由独立的控制端进程保存，工作台只是入口之一：停用工作台宿主后，任务主会话仍可经命令行和会话 Hook 往返。

```sh
xieshu daemon                      # 控制端沟通接口，默认 127.0.0.1:4330
npm run workbench                                           # 主工作台，导航含「任务对话」
npm run workbench -- --profile communication --port 4329     # 只启动任务对话页
```

打开 <http://127.0.0.1:4328/xieshu/communication/>，按仓库选择事项。单 PR 开工时可关联同仓同工单已绑定的主线程。唯一在途 Run 的开放裁决会显示候选和编排看板入口，确认消息已读不会关闭裁决。未绑定或归属不唯一时，直接从编排看板核对 Run。原主 Agent 提交首版草稿后，右栏展示版本、已定事项和未决问题。从绑定起，工作台与原主会话并行受理留言和答复。定稿前也可以对草稿条目提议修改或在请求卡里答复。提交答复后状态依次变为「答复已保存」「任务主 Agent 已读」「已回传结果」。交付结果可附合并或部署的原始回执。页面可见时每 3 秒刷新，提交结果不明时沿用原操作键重试，不会重复记录。

工作台与原会话分别取得机器授权。会话 Hook 自动取件，原主会话在实际收到后显式确认已读，再关联原答复回传结果。「项目配置」只读展示多端并行。原会话确认定稿回执时拿到直达该事项的链接。命令行、接口与排障见[操作指南](operator-communication.md)，装配与验收见[任务对话插件](../reference/dsh-plugins-catalog.md#任务对话)。

## 容器配置

保存后若看到「回执待核对」，保留页面和原修改再次保存。同一目标、修订号和内容会沿用原操作键。收到有效修订号与覆盖内容后，页面才会显示保存成功。遇到修订冲突时重新读取配置再调整。

「项目配置」位于 `/xieshu/config/`，可查看项目与容器编排、护栏和澄清设置。全局偏好位于「平台配置」(`/xieshu/config/platform`)。它随 `observe` 和 `experiment` 装配，也可用 `--profile container-config` 单独启动。编辑前让工作台和 4330 使用同一登记库，并配置宿主凭据。[容器配置工作台与本地 CLI](project-onboarding.md#容器配置工作台与本地-cli)

## Agent 配置

「Agent 管理」页在 `/xieshu/agents/` 展示全局和已登记仓库的配置。它随 `observe`、`experiment` 装配，也可用 `--profile agent-profiles` 独立启动，或以 `--agent-profiles` 与其他页面组合。先运行 `xieshu daemon`，按授权范围为宿主配置工作台凭据。全局配置要求凭据覆盖全部已登记仓库。[装配与接口](../reference/dsh-plugins-catalog.md#agent-配置)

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
- **策略与 3+1 入口**：模板/特征/档位绑定与豁免审批/驳回/撤回经 4330 代理（保留 `operationKey` 幂等与 409 冲突反馈）。入口 ① 就地同步本机确定性注入或 L1 Git Hook（计划过期、阻断或失败会明确提示）；入口 ② 将核验基准和勾选项写入工单范围，每项生成独立验收编号。GitHub 预填链接过长时只填提示，请用「复制完整正文」粘贴后核对。工作台不持有 GitHub 写凭据。入口 ③ 按 `(repository, selectionDigest)` 防重唤起本仓原生 Orca 会话；第 ④ 类外部/环境冲突（外部 `core.hooksPath`、PATH 缺失、GitHub 分支设置、4330 未启动）仅展示精确原因与外链，绝不强覆盖。[插件装配](../reference/dsh-plugins-catalog.md#多仓治理中心) · [控制端 CLI](project-onboarding.md#受管项目注入)
