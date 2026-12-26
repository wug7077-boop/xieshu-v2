# DSH 插件目录与路由契约

本页维护各独立 DSH bundle 的路由、profile、代理接口与宿主边界；请求总览、装配规范与全量验收命令见[DSH 插件开发架构](dsh-plugins.md)，护栏与 Hook 运行机制见[强制护栏与运行时 Hook](architecture-guards-and-hooks.md)。

## 编排与验收看板

独立的 `@xieshu-v2/orchestration-board` bundle 注入本机 `webServer`，在 `/xieshu/orchestration/` 提供编排与验收看板（`observe`/`experiment` 默认装配，独立 profile：`--profile orchestration` 或 `--orchestration`；默认代理 `http://127.0.0.1:4330`）。[看板插件](../../packages/orchestration-board/src/index.mjs) · [独立 profile](../../profiles/dsh/orchestration.json) · [4330 编排接口](../../src/control/orchestrator/http.mjs)

- **通用接口与产物渲染** 页面定期回读执行列表和详情，按版本匹配已定稿工单。通过同源 JSON `POST /api/waits/:waitId/resolve` / `POST /api/runs/:runId/cancel`，按 `run_artifacts.kind` 自动渲染 6 种标准视图（`checklist` 逐项 AC 证据矩阵、`pr`、`review`、`deploy`、`media`/`log`、`decision_card` 统一裁决卡），并实时呈现多 Agent 运行树与 `resource_locks` 占用。同一运行和完整候选 SHA 的最新审查展示逐项证据与风险决定，旧记录只供追溯。通用清单沿用自身条目状态。
- **鉴权与卸载边界**：通过 `@xieshu-v2/daemon-client` 附加工作台凭据转发，不向浏览器暴露凭据或本地文件系统绝对路径；卸载只关闭路由、SSE 代理与导航，不中断 `xieshu-daemon` 在途运行。验收命令：`npm run workbench -- --profile orchestration --dump-config`、`node --test test/orchestration-board.test.mjs`。

## 测试中心

[整改任务](../how-to/quality-remediation.md)在同一 records 接口读取经白名单校验的任务进度，按仓库和原始问题回到发起轮次。分组和验收使用在线与离线共用的只读投影。无委派、批准或工单写接口。

可选 bundle `@xieshu-v2/quality-center` 只注入回环 `webServer`。通过独立 `--profile quality` 或追加 `--quality` 装配。宿主将配置 `directory` 固定为当前协枢检出的 `.xieshu/reports/engineering-quality/center` 绝对路径。

- 治理中心同宿主装配时通过 `GET/HEAD /xieshu/quality/api/projects` 取各仓的分类数量、远程主线核对记录、匹配轮次的提交/采集时间/检出状态/基线可用性以及可选的脱敏 `tracking` 口径（开发中、失败候选、待主线复核、本地主线同步状态与时点）。缺证时保留原因，不借用开发或历史结果，正式质量结论仍仅采信当前远程主线。单仓使用 `GET/HEAD /xieshu/quality/api/summary?repository=owner%2Frepo`，仅接受一个合法仓库标识。两者不返回用例正文，共用原始记录校验。单仓摘要可附规则版本、关联数量和工单证据引用，禁止发送复核人身份和执行器原文。可归属故障按项目隔离，未定位的故障保留目录提示。项目没有报告时不回退到其他仓库。卸载后不再生成入口，质量结果不参与治理批准。
- 同宿主装配工单管理、编排看板、交付审批或交付记录插件时，测试中心 HTML 通过 `data-{governance,orchestration,issues,approvals,deliveries}-url` 动态开放只读上下文跳转；卸载对应插件或生成离线单页后自动隐藏内部链接并保留完整可核对标识。
- 同源 `GET/HEAD /xieshu/quality/api/patrol` 只查脱敏的服务状态和上轮摘要时间，不加载项目回执，不接受参数。未配置时省略服务字段。启停只经本机 CLI，页面没有服务写入口。
- 同源 `GET/HEAD /xieshu/quality/api/records` 读取限定目录的快照、独立版本的业务基线、按完整提交匹配的独立核对、基线故障试验、按版本区分的断言与接口验证摘要。无数据返回空集合，单份无效报告隔离并提示，目录读取失败返回 503。接口拒绝查询参数、跨站和写方法。卸载释放路由与导航，原报告保留。
- 有可用业务基线时优先展示业务功能验证与缺口，按同仓更早回执核对退化。缺陷与回归用例可双向查询，修复前后提交来自业务基线，当前结果取自所选轮次。隔离故障试验不作为项目回执导入。浏览器根据稳定 ID 对比版本，`tree.js` 提供功能、组件和依赖三种浏览路径。功能树和组件树在组件下汇集组件信息、宿主与装配、依赖和测试用例。`impact.js` 和 `governance.js` 与独立 CLI 共用复测、登记规划、分类巡检和跨仓汇总。登记规划 JSON 在浏览器本地导出。持续巡检使用快照中的文件级选择器摘要，未登记的选择器名称与一次性登记草案留在项目内。宿主只读已导入快照，临时装配核对和实包回执校验由独立工具完成。`portfolio.js` 区分配置、成员状态和观测证据。Git 对象读取、Node 与 Python 采集、Orca 帮助观测、CI 回执汇总、只读 MCP 查询和独立保护演练均由工作台之外的本地命令执行。[使用与取证](../how-to/quality-center.md) · [插件入口](../../packages/quality-center/src/index.mjs) · [独立配置](../../profiles/dsh/quality.json)

## 项目接入与注入健康

组合装配时，`/xieshu/projects/home` 和 `/xieshu/projects/approvals` 共享事件页面，分别展示动态和开放事项。任务入口可携带 `#run=<runId>&wait=<waitId>`，进入页面只定位，不作决定。旧插件路由仍可访问。

独立的 `@xieshu-v2/project-admin` bundle 注入本机 `webServer`，在 `/xieshu/projects/` 提供页面和路由（独立 profile：`--profile project-admin`，或 `--project-admin` 组合装配）。宿主为 `xieshu-v2-project-admin` 配置可信协枢控制树的绝对 `repository` 路径；可选 `statePath` 须与 `XIESHU_PROJECT_STATE` 指向同一登记。项目列表与巡检使用 `--summary`，待处理记录只返回任务标识、类型和状态。旧版巡检中已退役的检查项不参与就绪判断，旧快照标为过期。基础项目恢复时使用 `verify` 和 `basic: true`，控制端按登记清单核对项目类型。

- 暂停接单（`action: "pause"`）通过 `@xieshu-v2/daemon-client` 请求 `POST /v1/projects/pause`；接入、验收、巡检、注入与退出经 `project-console` 调用固定 `bin/project.mjs` 命令。写操作须同源确认及目标仓库与完整计划 ID；卸载关闭路由并等待在途命令完成，重装读回原状态。[项目管理插件](../../packages/project-admin/src/index.mjs) · [独立 profile](../../profiles/dsh/project-admin.json) · [控制端入口](../../bin/project.mjs)
- **工单定稿只读区**：通过 `POST /xieshu/projects/api/projects` 的只读 action `issue-preview` / `issue-diff` / `issue-readback`（仅接受有效 `owner/repo` 与正整数 `issue`，非法输入直接返回 400 且不启动 CLI）经 `project-console` 调用对应 `bin/project.mjs` 命令。三条命令显式剔除全部 `ORCA_*` 环境变量（回读不附带宿主会话 `conversation`）；`issue-preview` 不读取或创建项目登记库，未接入仓库也可使用。页面展示预览结果、逐字段差异、当前定稿决定，以及该项目 `issuePolicy` 与 `admission.requireApprovedRevision` 的生效值和来源；后者只读，与 `@xieshu-v2/container-config` 同宿主装配时链接 `/xieshu/config/`，修订准入开关只在项目配置修改。「工单管理」另通过 `issue-list` 分页读取已登记仓库的工单，`confirm-revision` 需显式确认并核对具体修订。[定稿面板](../../packages/project-admin/client/issue-finalization.js)
- **协枢注入健康**：通过 `POST /xieshu/projects/api/projects` 的 `injection-status` / `injection-plan` / `injection-apply` 办理（限定 `project` 或 `user` 作用域、本机回环、同源 JSON、`confirmed: true` 与完整 `planId`）。页面回读三端会话 Hook 配置与运行时授权状态；共享底座可在未选项目时独立管理。保护其他处理器授权与第三方启动器依赖的判定逻辑以源码与单测为准。[路由](../../packages/project-admin/src/http.mjs) · [页面清单](../../packages/project-admin/client/injection.js) · [项目注入架构](architecture-plugins-and-config.md#项目注入与共享底座) · [操作说明](../how-to/project-onboarding.md#受管项目注入)

## 工作树与调查详情

`@xieshu-v2/worktrees` 与 `@xieshu-v2/investigations` 各自注入回环 `webServer`（`observe` 和 `experiment` 默认装配，支持独立装卸）。

- 「工作树」的 `GET/HEAD /xieshu/worktrees/api/worktrees` 经 `worktree-inventory` 只读盘点（不接受查询参数，写方法返回 405），显示来源、绑定与命名待补状态；改名由 CLI `worktree-name backfill --apply` / `retry` 办理。
- 「调查研究」提供 `GET /xieshu/investigations/api/{repositories,channel}` 与同源 JSON `POST /xieshu/investigations/api/investigations/{list,review}` 只读回读；批准接口返回 403，审批沿任务对话或原主会话办理。

## 任务对话

主任务页在同一插件的 `planning` 路径。工作台可读取和创建 `api/planning`，按任务标识读取指定文稿及轮次，提交 `messages`、`resume` 或 `phase`。浏览器通过 `api/events?task=…` 接收变更提示，使用消息序号增量读取。控制端按仓库授权，订阅中持续复核凭据。仅原主会话可直接向控制端 `POST /v1/planning/tool` 提交规划操作，最大请求 5 MiB，单稿上限 4 MiB。工作台代理不开放此写入口。用 `document=spec%2F<id>` 和可选的 `revision` 回读独立 Spec、上一轮和逐项依据。消息可附 `view` 指明该任务的文稿与轮次。Spec 写入限原主会话，草稿及来源合计最多 1 MiB。

该插件为组合工作台提供 `api/activity` 与 `api/activity/stream`。后者由独立的 SSE 代理处理，插件卸载时断开订阅。历史摘要与待办从同一授权快照生成，答复仍提交到原问题。见[多端接口](workbench-activity.md)。独立项目管理页在未装配此插件时标明缺失来源。

`@xieshu-v2/communication` bundle 注入本机 `webServer`，经 `@xieshu-v2/workbench-shell` 与 `@xieshu-v2/daemon-client` 在 `/xieshu/communication/` 提供任务对话页面（`observe`/`experiment` 默认装配，独立 profile：`--profile communication`；宿主读 `XIESHU_COMMUNICATION_API`，默认 `http://127.0.0.1:4330`）。[独立 profile](../../profiles/dsh/communication.json) · [插件入口](../../packages/communication/src/index.mjs) · [控制端接口](../../src/control/communication-http.mjs)

- [立项预览](../how-to/workbenches.md#立项预览)在主任务阅读区展示拟发正文、分工和核验步骤。选择范围只预填原会话消息，预览写入沿用主会话授权。
- [工单发布](../how-to/workbenches.md#发布-github-工单)经同源代理 `POST api/planning/<任务>/publication` 提交预检、确认或核对请求。控制端只接受已获该仓库授权的工作台或操作员身份。浏览器不接收 GitHub 凭据，主 Agent 的预览工具只能读取发布记录。
- **代理与鉴权边界**：页面经 `api/` 同源代理访问 4330（限定本机回环、同源 Origin、`application/json` 且 ≤ 64 KiB），代理放行服务查询、线程与事件回读、留言、超时重发、答复、调查批准（超时 195 秒），自动附加工作台用户入口身份；提交草稿、提问、撤回与确认已读仍由获授原主会话办理，控制端不可达时页面保留并提示启动命令。卸载只关路由与导航，事件与绑定留在控制端。
- **页面呈现范围**：按仓库列出事项线程，展示启动事件、草稿版本与修改提议、请求状态、合并终态、Worker 报告、审查结论、推进态头部与异常停止卡（`agent.stopped`/`agent.paused`）、认领超时告警与「手动重发一次」，以及需求澄清的调查审批卡（同时装配 `@xieshu-v2/investigations` 时自动链接 `/xieshu/investigations/`）。从绑定起，工作台和原主会话并行受理留言、答复和调查审批；已释放且未合并的事项始终显示「本事项已释放主会话，历史仍可查看，留言已关闭。」并禁用留言框，同时隐藏告警重发按钮并停止普通旧通知投递（历史仍可查，已受理同键重试返回原回执）。历史只读验收实例与单 PR 实例可并列展示。页面按 4330 的 `capabilityLabels`、`waitingLabels` 和 `availableActions` 展示能力、等待项和可执行操作。默认守护进程按已绑定线程、仓库、工单和候选核对唯一在途 Run 的开放等待，已读状态不影响裁决。对具备权限的交付裁决下发 `decisionTarget: "orchestration"`，展示完整候选 SHA 和编排看板入口。合并批准同时展示目标 PR、匹配候选的门禁摘要与治理冲突。守护进程的旧裁决写入接口返回 410，工作台不再代理写入。页面可见时每 3 秒刷新并保留未提交输入，回执不明沿原操作键重试。
- 时间线中的 **Worker 与独立审查运行告警**（`worker.alerted`）由 4330 核对。页面只读呈现原因和来源，不提供认领或重发操作。[查看 Orca 运行告警](../how-to/operator-communication-delegation.md#查看-orca-运行告警)
- 端到端往返步骤、Hook 装卸、自动续办、Worker 报告与接口一览见[任务对话操作指南](../how-to/operator-communication.md)与[委托、审查与续办指南](../how-to/operator-communication-delegation.md)；DELETE 日志模式定夺见[存储模型](architecture-onboarding.md#项目接入和退出)。

## Agent 配置

`@xieshu-v2/agent-profiles` 挂载 `/xieshu/agents/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile agent-profiles` 或 `--agent-profiles`；读 `XIESHU_COMMUNICATION_API` 与 `XIESHU_WORKBENCH_CREDENTIAL`）。[插件入口](../../packages/agent-profiles/src/index.mjs) · [独立 profile](../../profiles/dsh/agent-profiles.json)

- 代理仅放行 `GET service`、`GET agents/{catalog,models,profiles}` 与同源 JSON `POST agents/profiles`，4330 校验 `workbench`/`operator` 权限（全局范围须覆盖全部已登记仓库）。回执待核对保留原操作键，同键异载荷返回 409；卸载释放路由、导航并取消在途代理。
- 角色卡由共享目录生成，展示默认、协调、实施、审查、调查和观察者配置，标明生效来源、可选 Agent、模型目录刷新、自定义模型 ID、思维强度联动与恢复继承。验收命令：`npm run workbench -- --profile agent-profiles --dump-config`、`npm run workbench -- --profile observer --agent-profiles --dump-config`、`node --test test/agent-profiles.test.mjs test/workbench-navigation.test.mjs`。

## 容器配置

`@xieshu-v2/container-config` 挂载 `/xieshu/config/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile container-config` 或 `--container-config`）。[插件入口](../../packages/container-config/src/index.mjs) · [独立 profile](../../profiles/dsh/container-config.json)

- 通过 `@xieshu-v2/daemon-client` 代理仓库列表、三层配置与 SSE；页面按 4330 读视图随附的 `fields`（名称、`kind`、范围、分组与可编辑标记）通用渲染编排、护栏、项目澄清、平台偏好与只读 Floor，不再在前端硬编码配置路径与范围；4330 未返回 `fields` 时显示明确降级提示且不抛异常；卸载释放路由与代理。4330 暂不可用时 SSE 返回可重试短流，浏览器沿 `Last-Event-ID` 重连并在游标落后时按授权快照重读。
- 历史双候选设置仅供回读。执行配置包括默认启用的 `orca.worktreeDisplayName` 与 `review.dispatchEnabled`、定稿准入 `admission.requireApprovedRevision`、澄清 `clarification.enabled`、项目 Git Hook `gitHooks.installationRequested` 和 Stop `guards.stop.enabled`。审查停损轮次由项目或单 PR 容器的 `review.maxReviewRounds` 管理，审查 Agent 在「Agent 管理」办理。受管写角色的 `pretool-r1-r4` 是只读平台 Floor。[三层配置与本地 CLI](../how-to/project-onboarding.md#容器配置工作台与本地-cli)
- 使用「平台偏好」需先在操作端执行 `npm run project -- communication grant global --role workbench`。[工作台授权步骤](../how-to/operator-communication.md#走通一次往返)

## 观察者情报

`@xieshu-v2/issue-observer` 挂载 `/xieshu/observer/`（`observe`/`experiment` 默认装配，支持 `--profile observer`），共用 `@xieshu-v2/workbench-shell/control-page` 与 `@xieshu-v2/daemon-client`，**不依赖 `@xieshu-v2/communication`**。

- 页面提供仓库、已绑定 Issue、观察者配置（可继承全局/仓级设置或按事项覆盖 Agent/模型/强度）与历史核对记录回读；关闭或卸载后恢复 Hook 与拟交付准备入口仍由控制端独立运行。类型列表经 `orca agent installed --worktree <selector> --json` 获取，本机只读运行支持 Codex、Claude 与 Antigravity。
- 验收命令：`npm run workbench -- --profile observer --dump-config` 与 `node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs`。[控制端操作与现场复测](../how-to/operator-communication-delegation.md#观察者核对)

## 文档治理

治理中心 `@xieshu-v2/repo-governance` 负责文档治理和旧地址 `/xieshu/governance/` 到 `/xieshu/repo-governance/` 的 308 跳转。旧启动参数只作为别名，不装配独立插件。

- **后端体检与兼容边界**：`src/domain/document-audit.mjs`、`src/domain/document-governance.mjs` 与 `src/control/document-governance.mjs` 排除冻结 `docs/history/` 出 160 份待核对硬上限，跨仓读取优先复用本机 Orca 源仓对象库，补齐 `docs/explanation/` 45 KB 预算与 `docs/other/` 积压统计，接通 `forbiddenLinks`（引用已停用文档触发 `forbidden-target`），并提供 5 分区只读台账与文档类注入状态投影。纯 Node 微编排试验入口见[试验入口](../../bin/experiment.mjs)。

## 多仓治理中心

项目生命周期与接入结构目录复用只读详情。`gateFlow.entryFiles` 只投影相关仓内路径、存在性和角色，`gatePlans` 提供首轮或重测次数、独立观测项与条件选集。未部署或未实际进入合并队列时不能用 PR 回执代替验收。

「门禁执行图」复用单仓详情的 `gateFlow`、治理清单和核验项，支持全仓入口切换与 7 类治理逐项追踪。仅在读取详情时解析工作流的 PR 和合并队列声明、npm 入口、清单编排关系及 JS 直接导入，不向浏览器传递源码和工作流正文，不执行项目代码。启用计划的仓库另从 `gatePlans` 显示三种时机的依赖、手动专项和逐项回执，缺少快照时仍可按类查看已有核验依据。浏览器不接收执行环境和日志正文。

治理页在同宿主可用时读取测试名册与按仓摘要。切仓作废旧详情，筛选隐藏的已选项阻止批量办理。派工接口 `POST /xieshu/repo-governance/api/orca-launch` 需要确认过的完整 `commitSha`，仅在唯一匹配源仓工作树且提交仍一致时发起。已存在同范围会话时先按原会话核对。策略和豁免控制请求按仓库及决策对象保存待核对的原操作键和载荷。

独立的 `@xieshu-v2/repo-governance` bundle 注入本机 `webServer`，在 `/xieshu/repo-governance/` 提供统一「治理中心」工作台（`observe`/`experiment` 默认装配，侧边栏唯一入口「治理中心」，支持 `--profile repo-governance` 或 `--repo-governance`，并自带 `/xieshu/governance/` 308 兼容跳转）。[插件入口](../../packages/repo-governance/src/index.mjs) · [独立 profile](../../profiles/dsh/repo-governance.json) · [缓存模块](../../src/control/code-governance-cache.mjs)

- **前置边界与缓存**：100% 仅面向 `registry.sqlite` 已接入受管仓，未接入仓不进入总览或单仓详情。云端 CI `gate-report.json` Artifact 按不可变 `(repository, commitSha)` 在本机持久化只读缓存，命中后零重复拉取，未命中后台异步补拉不阻塞首屏。
- **4 维接管健康总览、Tab 1「7 大机械治理清单」与 Tab 2「文档治理台账」**：首屏呈现 ① 交付通道 / ② 规则与护栏注入（L1 按开关核验）/ ③ 文档治理 / ④ 代码治理的 5 档总态、核验时间与提交 SHA（无首轮实证标 `pending-verification`，不可达标 `unknown`）。单仓 Tab 1 提供 7 格速览卡、7 大落点分组（三端 Hook / L1 `pre-push` / 高危黑名单 / `xieshu` CLI 归入 ⑤ Hook 与护栏，`xieshu-delivery.yml` 归入 ⑦ CI 与合并门禁）、来源筛选芯片（全部 / 协枢注入 / 模板要求 / 项目追加 / 缺口）与「按 7 大落点 ⇄ 按 6 执行时机泳道」视角切换；Tab 2 提供顶部文档类协枢注入状态条（`xieshu-flow` / `xieshu-governance` 技能、共用治理规则段与入口/模板对齐）、最近合入治理提交摘要、5 分区真实台账（常驻入口 / 治理与规则 / 活文档 / 冻结与草稿 / 待治理与异常）、预算进度条、断链直定位，并与入口 ② GitHub 预填治理工单及入口 ③ 唤起本仓原生 Orca 会话联动。
- **策略、豁免与 3+1 入口**：策略绑定与豁免审批/驳回/撤回经 `@xieshu-v2/daemon-client` 同源代理 4330（保留 `operationKey` 幂等与 409 冲突反馈）；本机确定性修复与只读聚合经 `@xieshu-v2/project-console` 最小环境子进程（`allowGitHub: false`、`allowOperatorCredential: false`）执行；入口 ② 纯函数生成 GitHub 原生 `/issues/new?...` 预填链接，工作台服务端零 GitHub 写凭据；入口 ③ 按 `(repository, selectionDigest)` 防重唤起本仓原生 Orca 会话；第 ④ 类外部/环境冲突（外部 `core.hooksPath`、GitHub 设置、4330 未启动）展示精确原因与外链，绝不强覆盖。卸载释放路由、导航与在途请求。
