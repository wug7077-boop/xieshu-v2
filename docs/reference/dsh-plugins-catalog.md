# DSH 插件目录与路由契约

本页维护各独立 DSH bundle 的路由、profile、代理接口与宿主边界；请求总览、装配规范与全量验收命令见[DSH 插件开发架构](dsh-plugins.md)，护栏与 Hook 运行机制见[强制护栏与运行时 Hook](architecture-guards-and-hooks.md)。

## 项目接入与注入健康

独立的 `@xieshu-v2/project-admin` bundle 注入本机 `webServer`，在 `/xieshu/projects/` 提供页面和路由（独立 profile：`--profile project-admin`，或 `--project-admin` 组合装配）。宿主为 `xieshu-v2-project-admin` 配置可信协枢控制树的绝对 `repository` 路径；可选 `statePath` 须与 `XIESHU_PROJECT_STATE` 指向同一登记，`temporalAddress` 与交付入口共用。

- 暂停接单（`action: "pause"`）通过 `@xieshu-v2/daemon-client` 请求 `POST /v1/projects/pause`；接入、验收、巡检、注入与退出经 `project-console` 调用固定 `bin/project.mjs` 命令。写操作须同源确认及目标仓库与完整计划 ID；卸载关闭路由并等待在途命令完成，重装读回原状态。[项目管理插件](../../packages/project-admin/src/index.mjs) · [独立 profile](../../profiles/dsh/project-admin.json) · [控制端入口](../../bin/project.mjs)
- **协枢注入健康**：通过 `POST /xieshu/projects/api/projects` 的 `injection-status` / `injection-plan` / `injection-apply` 办理（限定 `project` 或 `user` 作用域、本机回环、同源 JSON、`confirmed: true` 与完整 `planId`）。页面回读三端会话 Hook 配置与运行时授权状态；共享底座可在未选项目时独立管理。保护其他处理器授权与第三方启动器依赖的判定逻辑以源码与单测为准。[路由](../../packages/project-admin/src/http.mjs) · [页面清单](../../packages/project-admin/client/injection.js) · [项目注入架构](architecture-plugins-and-config.md#项目注入与共享底座) · [操作说明](../how-to/project-onboarding.md#受管项目注入)

## 门禁管理

可选的 `@xieshu-v2/precommit-workbench` bundle 注入本机 `webServer`，在 `/xieshu/precommit/` 提供门禁管理页（独立 profile：`--profile precommit`，或 `--precommit` 组合装配）。

- 页面以所选交付 Run 为主对象，由同一份规则索引驱动「交付检查」（按提交前/推送前/合并前展示原 Run 执行证据，无证据不标通过）与「项目规则」（展示源仓「项目级 Git 钩子」卡片与项目路径白名单表单）。诊断页面由独立 `gate-diagnostics` 插件提供。
- `api/gate-context` 回读当前配置与固定策略；`api/gate-allowlist`（唯一白名单写入口，同源 JSON 显式确认）转发至 `POST /v1/projects/path-allowlist`；`api/git-hooks` 的 GET/POST 回读或执行控制端 `git-hooks install|uninstall`；`api/gate-deliveries` / `api/gate-run` / `api/gate-trees` 消费宿主可选 `deliveryRecords` 与工作树指纹比对。停用插件只撤路由与导航，已安装的源仓 Git 钩子不受影响。[门禁插件](../../packages/precommit-workbench/src/index.mjs) · [独立 profile](../../profiles/dsh/precommit.json) · [L1 共享 Git 钩子](architecture-guards-and-hooks.md#l1-共享-git-钩子) · [设计与复测](../explanation/design/precommit-smoke.md)

## 流程插件

独立的 `@xieshu-v2/flow-plugins` bundle 注入本机 `webServer`，依赖 `@xieshu-v2/workbench-shell`、`@xieshu-v2/project-console` 与 `@xieshu-v2/daemon-client`，在 `/xieshu/flow-plugins/` 提供流程插件配置页与 API（支持 `--profile flow-plugins` 独立装配）。

- 宿主配置可信控制树绝对 `repository` 路径与共享 `statePath`。写接口在 `legacy` / `shadow` 阶段经回环同源 JSON 校验转至 4330 的 `POST /v1/flow-plugins/state`（启停）或 `POST /v1/flow-plugins/configure`（候选审查设置）。切权后旧写入被冻结，启停使用三层配置，Agent 配置使用 Agent Profiles API，审查停损轮次可在「容器配置」的项目和容器编排区设置，也可通过配置 CLI/API 写入。[流程插件管理](../../packages/flow-plugins/src/index.mjs) · [独立 profile](../../profiles/dsh/flow-plugins.json) · [流程插件目录](../../src/control/flow-plugins.mjs)
- **目录内核心插件与主落点**：
  - `交付验证`：所有仓库常驻启用，停用请求报错；[触发与证据](../../README.md#交付验证)。
  - `orca-issue-display-name`：默认启用（全局作用域），控制四类协枢工作树自动显示名；[命名规则](architecture-onboarding.md#工作树显示名与盘点)。
  - `issue-review`：按仓默认开启，支持 Claude（默认）/ Codex / Antigravity、Orca 模型目录查询（Linux 默认读 `/opt/Orca/resources/app.asar.unpacked/out/cli/runtime/client.js`，可用 `XIESHU_ORCA_RUNTIME_CLIENT` 覆盖）与自定义模型 ID；切换 Agent 清空模型与强度，切换模型清空强度，每笔派审固定快照；[审查操作](../how-to/operator-communication-delegation.md#候选独立审查)。
  - `issue-revision-admission`：仓级定稿修订准入，DSH 只管理开关不持有决定；命令以 [`bin/project.mjs`](../../bin/project.mjs) 为准，[工单定稿核对](../agents/issue-tracker.md#修订定稿与首次开工核对)。
  - `requirement-clarification`：仓级需求澄清与 A→B 调查开关；旧权威阶段本地 Hook 沿用此旧开关，切权后本地 Hook 读取项目配置 `clarification.enabled` 和全局 `interaction.operatorChannel`。控制端审批入口仍使用旧开关。Hook 注入、审批卡与结项核对见[需求澄清操作指南](../how-to/requirement-clarification.md)。
  - `project-git-hooks`、`agent-stop-guard`：旧权威阶段的兼容开关；切权后项目注入与 Hook 分别使用 C0 `gitHooks.installationRequested` 和 `guards.stop.enabled` 配置，详细语义见[强制护栏与运行时 Hook](architecture-guards-and-hooks.md)。
  - `agent-pretool-guard`：旧权威阶段控制 PreTool 护栏；切权后受管写角色的 `pretool-r1-r4` 为不可停用的平台 Floor。项目注入将其呈现为只读条目，空闲时不阻止卸载用户级 Hook。

## 工作树与调查详情

`@xieshu-v2/worktrees` 与 `@xieshu-v2/investigations` 各自注入回环 `webServer`（`observe`、`experiment` 与 `--profile flow-plugins` 默认装配，支持独立装卸）。

- 「工作树」的 `GET/HEAD /xieshu/worktrees/api/worktrees` 经 `worktree-inventory` 只读盘点（不接受查询参数，写方法返回 405），显示来源、绑定与命名待补状态；改名由 CLI `worktree-name backfill --apply` / `retry` 办理。
- 「调查详情」提供 `GET /xieshu/investigations/api/{repositories,channel}` 与同源 JSON `POST /xieshu/investigations/api/investigations/{list,review}` 只读回读；批准接口返回 403，审批沿任务对话或原主会话办理。
- 两包各自注册旧地址 `/xieshu/flow-plugins/{worktrees,investigations}` 的 GET/HEAD 307 跳转（保留原始查询串），卸载时同步释放。

## 任务对话

`@xieshu-v2/communication` bundle 注入本机 `webServer`，经 `@xieshu-v2/workbench-shell` 与 `@xieshu-v2/daemon-client` 在 `/xieshu/communication/` 提供任务对话页面（`observe`/`experiment` 默认装配，独立 profile：`--profile communication`；宿主读 `XIESHU_COMMUNICATION_API`，默认 `http://127.0.0.1:4330`）。[独立 profile](../../profiles/dsh/communication.json) · [插件入口](../../packages/communication/src/index.mjs) · [控制端接口](../../src/control/communication-http.mjs)

- **代理与鉴权边界**：页面经 `api/` 同源代理访问 4330（限定本机回环、同源 Origin、`application/json` 且 ≤ 64 KiB），代理自动附加工作台用户入口身份；提交草稿、提问、撤回与确认已读仍由获授原主会话办理，控制端不可达时页面保留并提示启动命令。卸载只关路由与导航，事件与绑定留在控制端。
- **页面呈现范围**：按仓库列出事项线程，展示启动事件、草稿版本与修改提议、请求状态、合并终态、Worker 报告、审查结论、推进态头部与异常停止卡（`agent.stopped`/`agent.paused`）、认领超时告警与「手动重发一次」，以及需求澄清的调查审批卡（同时装配 `@xieshu-v2/investigations` 时自动链接 `/xieshu/investigations/`）。定稿确认或开工接入后，活跃事项按全局管控受理留言和答复；已释放且未合并的事项始终显示「本事项已释放主会话，历史仍可查看，留言已关闭。」并禁用留言框，同时隐藏告警重发按钮并停止普通旧通知投递（历史仍可查，已受理同键重试返回原回执）。`src/business/acceptance/` 只读验收实例与单 PR 实例可并列展示，按 `businessType` 与 `capabilities` 区分操作。页面可见时每 3 秒刷新并保留未提交输入，回执不明沿原操作键重试。
- 端到端往返步骤、Hook 装卸、自动续办、Worker 报告与接口一览见[任务对话操作指南](../how-to/operator-communication.md)与[委托、审查与续办指南](../how-to/operator-communication-delegation.md)；DELETE 日志模式定夺见[存储模型](architecture-onboarding.md#项目接入和退出)。

## Agent 配置

`@xieshu-v2/agent-profiles` 挂载 `/xieshu/agents/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile agent-profiles` 或 `--agent-profiles`；读 `XIESHU_COMMUNICATION_API` 与 `XIESHU_WORKBENCH_CREDENTIAL`）。[插件入口](../../packages/agent-profiles/src/index.mjs) · [独立 profile](../../profiles/dsh/agent-profiles.json)

- 代理仅放行 `GET service`、`GET agents/{catalog,models,profiles}` 与同源 JSON `POST agents/profiles`，4330 校验 `workbench`/`operator` 权限（全局范围须覆盖全部已登记仓库）。回执待核对保留原操作键，同键异载荷返回 409；卸载释放路由、导航并取消在途代理。
- 角色卡标明生效来源、可选 Agent、模型目录刷新、自定义模型 ID、思维强度联动与恢复继承。验收命令：`npm run workbench -- --profile agent-profiles --dump-config`、`npm run workbench -- --profile observer --agent-profiles --dump-config`、`node --test test/agent-profiles.test.mjs test/workbench-navigation.test.mjs`。

## 容器配置

`@xieshu-v2/container-config` 挂载 `/xieshu/config/` 并登记导航（`observe`/`experiment` 默认装配，支持 `--profile container-config` 或 `--container-config`）。[插件入口](../../packages/container-config/src/index.mjs) · [独立 profile](../../profiles/dsh/container-config.json)

- 通过 `@xieshu-v2/daemon-client` 代理仓库列表、三层配置与 SSE；按容器呈现编排、护栏、项目澄清、平台偏好与只读 Floor，旧权威阶段呈只读状态，卸载释放路由与代理。4330 暂不可用时 SSE 返回可重试短流，浏览器沿 `Last-Event-ID` 重连并在游标落后时按授权快照重读。
- 使用「平台偏好」需先在操作端执行 `npm run project -- communication grant global --role workbench`。[工作台授权步骤](../how-to/operator-communication.md#走通一次往返)

## 观察者情报

`@xieshu-v2/issue-observer` 挂载 `/xieshu/observer/`（`observe`/`experiment` 默认装配，支持 `--profile observer`），共用 `@xieshu-v2/workbench-shell/control-page` 与 `@xieshu-v2/daemon-client`，**不依赖 `@xieshu-v2/communication`**。

- 页面提供仓库、已绑定 Issue、观察者配置（可继承全局/仓级设置或按事项覆盖 Agent/模型/强度）与历史核对记录回读；关闭或卸载后恢复 Hook 与拟交付准备入口仍由控制端独立运行。类型列表经 `orca agent installed --worktree <selector> --json` 获取，本机只读运行支持 Codex 与 Claude。
- 验收命令：`npm run workbench -- --profile observer --dump-config` 与 `node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs`。[控制端操作与现场复测](../how-to/operator-communication-delegation.md#观察者核对)

## 文档治理

独立的 `@xieshu-v2/document-governance` bundle 注入本机 `webServer`，在 `/xieshu/governance/` 提供资料全景图、项目选择、计划预览、只读上下文体检、确认派发和进度查询（支持 `--profile document-governance` 或 `--document-governance`）。与项目接入同宿主装配时，旧治理标签链接保留仓库参数跳转至本页。

- 通过 `@xieshu-v2/project-console` 调用控制端固定命令，共用登记库与 Temporal 地址；工作台启动器管理 `governance-worker`，自定义宿主可独立运行该 CLI。检查报告随带非阻断的 `audit` 体检结果（活文档体积/行数清点、预算与 100 KB 读取上限告警、相对链接与锚点核对），页面在「上下文体检」卡呈现并支持复制只读四分类体检提示词。页面轮询只读进度，列出本地候选实际改动路径及计划外改动差异供维护者审阅；卸载释放路由并等待在途命令结束。[文档治理插件](../../packages/document-governance/src/index.mjs) · [治理全景图来源](../document-governance.md#固定目录) · [治理命令](../how-to/project-onboarding.md#文档治理检查与补齐)
- **固定试验回读（S12–S14）**：返修试验夹具记录模拟 Orca 传输与回执丢失，S12 回读资源端 SQLite 账本与写入权回执，S13/S14a/S14b 在同一父任务下展示双切片收集与分开/合成子交付 Run 的 Temporal 与外部证据。[V2 试验驱动](../../test/integration/delivery-core-v2-experiment.mjs)
