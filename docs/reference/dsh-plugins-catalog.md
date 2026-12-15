# DSH 插件目录与路由契约

本页维护各独立 DSH bundle 的路由、profile、代理接口与宿主边界；请求总览、装配规范与全量验收命令见[DSH 插件开发架构](dsh-plugins.md)，护栏与 Hook 运行机制见[强制护栏与运行时 Hook](architecture-guards-and-hooks.md)。

## 编排与验收看板

独立的 `@xieshu-v2/orchestration-board` bundle 注入本机 `webServer`，在 `/xieshu/orchestration/` 提供零流程硬编码的编排与验收可视化看板（`observe`/`experiment` 默认装配，独立 profile：`--profile orchestration` 或 `--orchestration`；默认代理 `http://127.0.0.1:4330`）。[看板插件](../../packages/orchestration-board/src/index.mjs) · [独立 profile](../../profiles/dsh/orchestration.json) · [4330 编排接口](../../src/control/orchestrator/http.mjs)

- **通用接口与零特判渲染**：页面仅消费 `GET /api/runs`、`GET /api/runs/:runId`、`GET /api/events`（SSE）与同源 JSON `POST /api/waits/:waitId/resolve` / `POST /api/runs/:runId/cancel`，按 `run_artifacts.kind` 自动渲染 6 种标准视图（`checklist` 逐项 AC 证据矩阵、`pr`、`review`、`deploy`、`media`/`log`、`decision_card` 统一裁决卡），并实时呈现多 Agent 运行树与 `resource_locks` 占用。新增任意编排 Flow 无需修改看板前端。
- **鉴权与卸载边界**：通过 `@xieshu-v2/daemon-client` 附加工作台凭据转发，不向浏览器暴露凭据或本地文件系统绝对路径；卸载只关闭路由、SSE 代理与导航，不中断 `xieshu-daemon` 在途运行。验收命令：`npm run workbench -- --profile orchestration --dump-config`、`node --test test/orchestration-board.test.mjs`。

## 项目接入与注入健康

独立的 `@xieshu-v2/project-admin` bundle 注入本机 `webServer`，在 `/xieshu/projects/` 提供页面和路由（独立 profile：`--profile project-admin`，或 `--project-admin` 组合装配）。宿主为 `xieshu-v2-project-admin` 配置可信协枢控制树的绝对 `repository` 路径；可选 `statePath` 须与 `XIESHU_PROJECT_STATE` 指向同一登记，`temporalAddress` 与交付入口共用。

- 暂停接单（`action: "pause"`）通过 `@xieshu-v2/daemon-client` 请求 `POST /v1/projects/pause`；接入、验收、巡检、注入与退出经 `project-console` 调用固定 `bin/project.mjs` 命令。写操作须同源确认及目标仓库与完整计划 ID；卸载关闭路由并等待在途命令完成，重装读回原状态。[项目管理插件](../../packages/project-admin/src/index.mjs) · [独立 profile](../../profiles/dsh/project-admin.json) · [控制端入口](../../bin/project.mjs)
- **工单定稿只读区**：通过 `POST /xieshu/projects/api/projects` 的只读 action `issue-preview` / `issue-diff` / `issue-readback`（仅接受有效 `owner/repo` 与正整数 `issue`，非法输入直接返回 400 且不启动 CLI）经 `project-console` 调用对应 `bin/project.mjs` 命令。三条命令显式剔除全部 `ORCA_*` 环境变量（回读不附带宿主会话 `conversation`）；`issue-preview` 不读取或创建项目登记库，未接入仓库也可使用。页面展示预览结果、逐字段差异、当前定稿决定，以及该项目 `issuePolicy` 与 `admission.requireApprovedRevision` 的生效值和来源；后者只读，与 `@xieshu-v2/container-config` 同宿主装配时链接 `/xieshu/config/`，页面不提供定稿批准或第二处修订准入开关。[定稿面板](../../packages/project-admin/client/issue-finalization.js)
- **协枢注入健康**：通过 `POST /xieshu/projects/api/projects` 的 `injection-status` / `injection-plan` / `injection-apply` 办理（限定 `project` 或 `user` 作用域、本机回环、同源 JSON、`confirmed: true` 与完整 `planId`）。页面回读三端会话 Hook 配置与运行时授权状态；共享底座可在未选项目时独立管理。保护其他处理器授权与第三方启动器依赖的判定逻辑以源码与单测为准。[路由](../../packages/project-admin/src/http.mjs) · [页面清单](../../packages/project-admin/client/injection.js) · [项目注入架构](architecture-plugins-and-config.md#项目注入与共享底座) · [操作说明](../how-to/project-onboarding.md#受管项目注入)

## 门禁管理

可选的 `@xieshu-v2/precommit-workbench` bundle 注入本机 `webServer`，在 `/xieshu/precommit/` 提供门禁管理页（独立 profile：`--profile precommit`，或 `--precommit` 组合装配）。

- 页面以所选交付 Run 为主对象，由同一份规则索引驱动「交付检查」（按提交前/推送前/合并前展示原 Run 执行证据，无证据不标通过）与「项目规则」（展示源仓「项目级 Git 钩子」卡片与项目路径白名单表单）。诊断页面由独立 `gate-diagnostics` 插件提供。
- `api/gate-context` 回读当前配置与固定策略；`api/gate-allowlist`（唯一白名单写入口，同源 JSON 显式确认）转发至 `POST /v1/projects/path-allowlist`；`api/git-hooks` 的 GET/POST 回读或执行控制端 `git-hooks install|uninstall`；`api/gate-deliveries` / `api/gate-run` / `api/gate-trees` 消费宿主可选 `deliveryRecords` 与工作树指纹比对。停用插件只撤路由与导航，已安装的源仓 Git 钩子不受影响。[门禁插件](../../packages/precommit-workbench/src/index.mjs) · [独立 profile](../../profiles/dsh/precommit.json) · [L1 共享 Git 钩子](architecture-guards-and-hooks.md#l1-共享-git-钩子) · [设计与复测](../explanation/design/precommit-smoke.md)

## 工作树与调查详情

`@xieshu-v2/worktrees` 与 `@xieshu-v2/investigations` 各自注入回环 `webServer`（`observe` 和 `experiment` 默认装配，支持独立装卸）。

- 「工作树」的 `GET/HEAD /xieshu/worktrees/api/worktrees` 经 `worktree-inventory` 只读盘点（不接受查询参数，写方法返回 405），显示来源、绑定与命名待补状态；改名由 CLI `worktree-name backfill --apply` / `retry` 办理。
- 「调查详情」提供 `GET /xieshu/investigations/api/{repositories,channel}` 与同源 JSON `POST /xieshu/investigations/api/investigations/{list,review}` 只读回读；批准接口返回 403，审批沿任务对话或原主会话办理。

## 任务对话

`@xieshu-v2/communication` bundle 注入本机 `webServer`，经 `@xieshu-v2/workbench-shell` 与 `@xieshu-v2/daemon-client` 在 `/xieshu/communication/` 提供任务对话页面（`observe`/`experiment` 默认装配，独立 profile：`--profile communication`；宿主读 `XIESHU_COMMUNICATION_API`，默认 `http://127.0.0.1:4330`）。[独立 profile](../../profiles/dsh/communication.json) · [插件入口](../../packages/communication/src/index.mjs) · [控制端接口](../../src/control/communication-http.mjs)

- **代理与鉴权边界**：页面经 `api/` 同源代理访问 4330（限定本机回环、同源 Origin、`application/json` 且 ≤ 64 KiB），代理放行服务查询、线程与事件回读、留言、超时重发、答复、调查批准（超时 195 秒）、合并批准（`POST threads/{thread}/merge-approvals`，超时 60 秒）与审查停损风险放行（`POST threads/{thread}/review-risk-acceptances`，超时 60 秒），自动附加工作台用户入口身份；提交草稿、提问、撤回与确认已读仍由获授原主会话办理，控制端不可达时页面保留并提示启动命令。卸载只关路由与导航，事件与绑定留在控制端。
- **页面呈现范围**：按仓库列出事项线程，展示启动事件、草稿版本与修改提议、请求状态、合并终态、Worker 报告、审查结论、推进态头部与异常停止卡（`agent.stopped`/`agent.paused`）、认领超时告警与「手动重发一次」，以及需求澄清的调查审批卡（同时装配 `@xieshu-v2/investigations` 时自动链接 `/xieshu/investigations/`）。从绑定起，工作台和原主会话并行受理留言、答复和调查审批；已释放且未合并的事项始终显示「本事项已释放主会话，历史仍可查看，留言已关闭。」并禁用留言框，同时隐藏告警重发按钮并停止普通旧通知投递（历史仍可查，已受理同键重试返回原回执）。`src/business/acceptance/` 只读验收实例与单 PR 实例可并列展示，按 `businessType` 与 `capabilities` 区分操作；线程元信息的能力展示名称直接取自 4330 下发的 `capabilityLabels`，待合并批准与待审查裁决的等待标签取自 4330 `service` 视图下发的 `waitingLabels`，头部操作区按 `availableActions` 驱动：含 `merge-approval` 时渲染目标 PR、完整候选 SHA 核对信息、「批准合并」按钮与回执状态（每次批准生成一次 `decisionId`，回执不明时重试沿用同一 ID）；含 `review-risk-acceptance` 时渲染熔断候选完整 SHA 核对信息、风险接受理由输入框、「按风险放行」按钮与回执状态（理由校验沿用 `validateReviewRiskAcceptance`，错误原因原样呈现，回执不明时锁定理由并沿用同一 `decisionId` 重试）。页面可见时每 3 秒刷新并保留未提交输入，回执不明沿原操作键重试。
- 时间线中的 **Worker 与独立审查运行告警**（`worker.alerted`）由 4330 核对。页面只读呈现原因和来源，不提供认领或重发操作。[查看 Orca 运行告警](../how-to/operator-communication-delegation.md#查看-orca-运行告警)
- 端到端往返步骤、Hook 装卸、自动续办、Worker 报告与接口一览见[任务对话操作指南](../how-to/operator-communication.md)与[委托、审查与续办指南](../how-to/operator-communication-delegation.md)；DELETE 日志模式定夺见[存储模型](architecture-onboarding.md#项目接入和退出)。

## Agent 配置

`@xieshu-v2/agent-profiles` 挂载 `/xieshu/agents/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile agent-profiles` 或 `--agent-profiles`；读 `XIESHU_COMMUNICATION_API` 与 `XIESHU_WORKBENCH_CREDENTIAL`）。[插件入口](../../packages/agent-profiles/src/index.mjs) · [独立 profile](../../profiles/dsh/agent-profiles.json)

- 代理仅放行 `GET service`、`GET agents/{catalog,models,profiles}` 与同源 JSON `POST agents/profiles`，4330 校验 `workbench`/`operator` 权限（全局范围须覆盖全部已登记仓库）。回执待核对保留原操作键，同键异载荷返回 409；卸载释放路由、导航并取消在途代理。
- 角色卡标明生效来源、可选 Agent、模型目录刷新、自定义模型 ID、思维强度联动与恢复继承。验收命令：`npm run workbench -- --profile agent-profiles --dump-config`、`npm run workbench -- --profile observer --agent-profiles --dump-config`、`node --test test/agent-profiles.test.mjs test/workbench-navigation.test.mjs`。

## 容器配置

`@xieshu-v2/container-config` 挂载 `/xieshu/config/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile container-config` 或 `--container-config`）。[插件入口](../../packages/container-config/src/index.mjs) · [独立 profile](../../profiles/dsh/container-config.json)

- 通过 `@xieshu-v2/daemon-client` 代理仓库列表、三层配置与 SSE；页面按 4330 读视图随附的 `fields`（名称、`kind`、范围、分组与可编辑标记）通用渲染编排、护栏、项目澄清、平台偏好与只读 Floor，不再在前端硬编码配置路径与范围；4330 未返回 `fields` 时显示明确降级提示且不抛异常；卸载释放路由与代理。4330 暂不可用时 SSE 返回可重试短流，浏览器沿 `Last-Event-ID` 重连并在游标落后时按授权快照重读。
- 执行配置包括默认启用的 `orca.worktreeDisplayName` 与 `review.dispatchEnabled`、定稿准入 `admission.requireApprovedRevision`、澄清 `clarification.enabled`、项目 Git Hook `gitHooks.installationRequested` 和 Stop `guards.stop.enabled`。审查停损轮次由项目或单 PR 容器的 `review.maxReviewRounds` 管理，审查 Agent 在「Agent 配置」办理。受管写角色的 `pretool-r1-r4` 是只读平台 Floor。[三层配置与本地 CLI](../how-to/project-onboarding.md#容器配置工作台与本地-cli)
- 使用「平台偏好」需先在操作端执行 `npm run project -- communication grant global --role workbench`。[工作台授权步骤](../how-to/operator-communication.md#走通一次往返)

## 观察者情报

`@xieshu-v2/issue-observer` 挂载 `/xieshu/observer/`（`observe`/`experiment` 默认装配，支持 `--profile observer`），共用 `@xieshu-v2/workbench-shell/control-page` 与 `@xieshu-v2/daemon-client`，**不依赖 `@xieshu-v2/communication`**。

- 页面提供仓库、已绑定 Issue、观察者配置（可继承全局/仓级设置或按事项覆盖 Agent/模型/强度）与历史核对记录回读；关闭或卸载后恢复 Hook 与拟交付准备入口仍由控制端独立运行。类型列表经 `orca agent installed --worktree <selector> --json` 获取，本机只读运行支持 Codex、Claude 与 Antigravity。
- 验收命令：`npm run workbench -- --profile observer --dump-config` 与 `node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs`。[控制端操作与现场复测](../how-to/operator-communication-delegation.md#观察者核对)

## 文档治理

独立的 `@xieshu-v2/document-governance` bundle 注入本机 `webServer`，在 `/xieshu/governance/` 提供资料全景图、项目选择、计划预览、只读上下文体检、确认派发和进度查询（支持 `--profile document-governance` 或 `--document-governance`）。与项目接入同宿主装配时，旧治理标签链接保留仓库参数跳转至本页。

- 通过 `@xieshu-v2/project-console` 调用控制端固定命令，共用登记库与 Temporal 地址；工作台启动器管理 `governance-worker`，自定义宿主可独立运行该 CLI。检查报告随带非阻断的 `audit` 体检结果（活文档体积/行数清点、预算与 100 KB 读取上限告警、相对链接与锚点核对），页面在「上下文体检」卡呈现并支持复制只读四分类体检提示词。页面轮询只读进度，列出本地候选实际改动路径及计划外改动差异供维护者审阅；卸载释放路由并等待在途命令结束。[文档治理插件](../../packages/document-governance/src/index.mjs) · [治理全景图来源](../document-governance.md#固定目录) · [治理命令](../how-to/project-onboarding.md#文档治理检查与补齐)
- **静态体检与治理边界**：原 Temporal 驱动的后台文档治理派发工作流已按 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) 退场（`governance-dispatch` 路由返回 `410`）；页面保留资料全景图、静态文档体检（`audit` 体积/行数与链接核对）及计划预览能力。纯 Node 微编排试验入口见[试验入口](../../bin/experiment.mjs)。
