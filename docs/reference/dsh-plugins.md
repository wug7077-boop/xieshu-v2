# DSH 插件开发架构

V2 通过 DSH profile 装配需要在宿主中使用的产品能力，通过 Cordis 服务连接插件。CLI、纯领域规则和微编排内核可脱离宿主运行。宿主与交付流程的职责归属见[技术栈与架构约束](architecture.md#技术栈与架构约束)。新增能力优先沿用下面已经验证的接口；各业务插件的详细路由、配置项与边界见[DSH 插件目录](dsh-plugins-catalog.md)。

真实交付记录服务从交付启动历史或签收索引投影 Issue 编号；单 PR 工单由常驻守护进程在 DSH 宿主关闭期间推进，编排看板回读步骤、失败事件和[同一候选的逐项证据](architecture-delivery-flow.md#按候选验收)，工单私有快照、作者原始回报、建树计划与本地工作树路径留在控制端（见[工单控制进程](architecture-delivery-flow.md#工单控制进程)）。4330 沟通服务以纯 ESM 运行，外部 IM 可用独立低权连接器经回环 4330 接入（见 [ADR-0001](../adr/0001-thin-kernel-event-bus-spi.md) · [连接器边界](architecture-delivery-flow.md#独立外部-im-连接器)）。

## 一个请求怎样走过工作台

`project-admin` 装配时将根入口引向 `/xieshu/projects/home`，并提供事件流、待我处理、项目列表、工单管理、运行与诊断。组合宿主经 `communication` 插件代理[多端事件接口](workbench-activity.md)。外壳按宿主登记的入口分组，观察者和门禁诊断分别作为工单管理和运行与诊断的详情页。各插件独立装配时保留原路径和必要入口。

记录服务通过 `@xieshu-v2/domain/project` 复用项目接入的仓库和分支规则，并通过 `@xieshu-v2/domain/code-governance` 复用代码治理门禁摘要与绑定对账纯规则。这两个公开入口位于 `src/domain` workspace，只导出对应纯领域模块。更新后在根目录安装锁定依赖，保留符号链接启动的旧版命令也能解析该包。记录服务仍需独立核对 Run、工作流类型、任务队列及证据身份。

| 路由 / 链路 | 职责与主入口 |
|---|---|
| 浏览器 → `orchestration-board` → 4330 | [编排看板](../../packages/orchestration-board/client/board.js)从等待项读取裁决绑定。独立审查分别展示有效轮次、协议故障次数和人工退回次数。协议故障卡只提供[按原仓库与完整 SHA 重新派审或取消交付](../how-to/delivery-cli.md#处理审查协议故障)。生产审批提交仓库、SHA 与环境。调查审批回传仓库、主题、草稿版本和范围摘要。控制端拒绝不匹配的裁决并保留等待项。 |
| 「测试中心」→ `quality-center` → 本地测试快照 | 总览只读显示[接入范围和巡检历史](../how-to/quality-center.md#核对项目是否持续接入)，浏览器不读取登记库和本机配置。[整改任务](../how-to/quality-remediation.md)只展示分组、进度和验收，允许导出本地草案。`api/patrol` 只读服务心跳、最近执行与上轮摘要时间。装卸插件不启停后台巡检。技术回归独立标注，工单复核按所选规则的用例范围展示。`/xieshu/quality/` 按[远程主线](../how-to/quality-center.md#远程主线与轮次分类)向同宿主治理中心提供只读名册、缺证原因和单仓摘要，核实映射后按规则与原工单追溯，页面展示项目总览、留存评估与当前重评、业务保护与退化、历史缺陷与回归用例、功能树、组件树、依赖树、组件矩阵、巡检整改、登记规划与跨轮变化、接口与装配、跨项目影响、复测建议、用例差异、基线试验和独立的断言与响应验证。[路由与数据边界](dsh-plugins-catalog.md#测试中心) |
| 浏览器 → `experiment-workbench` → `ctx.experimentRecords` / `ctx.deliveryRecords` / `experimentRunner` | `/xieshu/experiments/` 回读固定试验（微编排轮次记录逐场景测试，旧轮次保留原有轨迹）与真实交付时间线；可选 `experimentRunner` 复用 `bin/experiment.mjs` 运行固定场景，进程成功退出且清单标记为 `passed` 才显示通过。同宿主重复点击复用运行中轮次。[路由](../../packages/experiment-workbench/src/index.mjs) · [记录服务](../../packages/experiment-records/src/index.mjs) · [真实交付](../../packages/experiment-records/src/delivery-records.mjs) · [投影库](../../packages/experiment-trace/layers.mjs) |
| 「交付记录」项目筛选 → `project-admin` | 同源 `GET /xieshu/projects/api/repositories` 合并已登记仓库与历史交付记录，`repo` 查询参数贯穿列表、直链与前进后退。[HTTP 入口](../../packages/project-admin/src/http.mjs) |
| 「CI 运行」→ `ci-panorama` → `gh` CLI | `/xieshu/ci/` 只读聚合多仓库 Actions 状态与重跑链，拒绝跨站刷新，通过可选的 `workbenchProjects.repositories` 合并登记项目和 `.xieshu/ci-projects.json` 中的额外仓库。[聚合投影](../../packages/ci-panorama/src/collect.mjs) · [HTTP 入口](../../packages/ci-panorama/src/http.mjs) |
| 「门禁诊断」→ `gate-diagnostics` → `project-console` → `gate-diagnose` | `/xieshu/gate-diagnostics/` 由 provider 目录生成路由，经共享 `@xieshu-v2/project-console` 最小环境子进程（120s / 8 MiB，不透传 GitHub 或操作员凭据）只读查健康或在临时夹具跑隔离冒烟。[路由](../../packages/gate-diagnostics/src/index.mjs) · [控制端](../../bin/project.mjs) |
| 「工作树」/「调查研究」→ `worktrees` / `investigations` | `/xieshu/worktrees/` 与 `/xieshu/investigations/` 经 `project-console` 执行只读盘点与预览。[详述](dsh-plugins-catalog.md#工作树与调查详情) |
| 「Agent 管理」/「项目配置」/「观察者情报」/「任务对话」→ 4330 | 分别挂载 `/xieshu/{agents,config,observer,communication}/`，经 `@xieshu-v2/daemon-client` 同源代理访问 4330，凭据留在宿主服务端；Claude、Codex 与 Antigravity 三端均支持[六项角色配置](../how-to/workbenches.md#agent-配置)，页面使用控制端下发的目录。[详述](dsh-plugins-catalog.md#任务对话) |
| 「治理中心」→ `repo-governance` → `project-console` + `daemon-client` | `/xieshu/repo-governance/` 提供项目生命周期、接入结构目录和已接入仓 4 维接管健康总览、单仓 Tab 1「7 大机械治理清单」（来源筛选与 6 时机泳道切换）、[分时机执行计划与七类门禁执行图](../how-to/workbenches.md#多仓治理中心)、Tab 2「文档治理台账」（文档类注入状态条、最近治理提交、5 分区台账、预算进度与断链直定位）、经 4330 代理的策略与豁免操作，以及 3+1 分类处理入口（入口 ② 仅拼装 GitHub `/issues/new?...` 预填链接，零后端写凭据）。[详述](dsh-plugins-catalog.md#多仓治理中心) |

工作台页面共用 `@xieshu-v2/workbench-shell`，各插件装配时登记导航、卸载时释放。工作台只监听本机回环地址，按任务展示目标、边界、逐项验收、人工决定和回执。真实合入以托管端对应 PR 与 SHA 为准。

## 新能力放在哪里

| 需求 | 在 V2 的落点 |
|---|---|
| 已有宿主能力，例如提供 HTTP 服务 | 消费方声明所需服务，通过 `ctx` 使用；WebServer 监听与关闭由提供方管理 |
| 现有插件已拥有相关事实，例如扩展试验步骤查询 | 扩展该服务接口，源码投影与旧归档兼容留在记录和投影模块 |
| 多个入口共用的计算，例如候选准入或事件投影 | 单一业务规则放对应领域模块，共享投影提为普通 npm 包（纯函数接受显式事实） |
| 能力需由 profile 独立选择、替换或启停 | 单独提供 DSH bundle，声明所需服务及公开接口；按独立装配需求拆包 |
| 向 Orca / GitHub 写入，或等待批准、超时与恢复 | 改对应适配器或微编排流程；插件卸载只释放宿主资源 |

项目接入页展示用户级流程、治理和质量技能。会话 Hook 的安装、诊断和卸载统一由用户级注入办理。

按插件域查阅路由、profile 与接口细则：[项目接入与注入](dsh-plugins-catalog.md#项目接入与注入健康) · [工作树与调查详情](dsh-plugins-catalog.md#工作树与调查详情) · [任务对话](dsh-plugins-catalog.md#任务对话) · [Agent 配置](dsh-plugins-catalog.md#agent-配置) · [容器配置](dsh-plugins-catalog.md#容器配置) · [观察者情报](dsh-plugins-catalog.md#观察者情报) · [文档治理](dsh-plugins-catalog.md#文档治理)。

## 如何装配

0. **共用工作台外壳与代理客户端。** 普通包 `@xieshu-v2/workbench-shell` 导出导航入口、`withNavigation()`、`readShellCss()` 及服务端专用 `./control-page` 子入口（负责同源校验、安全响应头与受限 JSON 解析，不触碰凭据）。普通 ESM 包 `@xieshu-v2/daemon-client` 负责回环控制端校验、机器凭据绑定与受限代理，不依赖 DSH/Cordis。`communication` 与 `issue-observer` 分别组合这两个包，不互相依赖。
1. **声明包和配置层。** 仓库用 npm workspaces 管理 `packages/*`。可装配包在 `package.json` 指定入口、`dsh.bundle.patch`、`engines.dsh` 与宿主 peer 依赖，`files` 列出入口、patch 与静态资源。跨包依赖只能经 `package.json#exports` 公开入口，违规由 `npm run check:architecture` 拦截。[工作台包清单](../../packages/experiment-workbench/package.json) · [普通库清单](../../packages/experiment-trace/package.json)
2. **组合 profile。** bundle 的 `cordis.patch.yml` 用稳定插件 ID 与包名插入配置。观察 profile 在 `dsh.profile.bundles` 列出记录和工作台，试验 profile 额外列出启动器。启动器把模板放入临时 DSH profile 再覆盖本机仓库、报告目录和端口。[观察 profile](../../profiles/dsh/observe.json) · [试验 profile](../../profiles/dsh/experiment.json) · [工作台 patch](../../packages/experiment-workbench/cordis.patch.yml) · [启动器](../../bin/workbench.mjs)
3. **显式提供与消费服务。** 记录 bundle 提供 `experimentRecords` 与 `deliveryRecords`；工作台通过 `inject` 声明依赖，在 `apply(ctx)` 注册路由并将释放函数交给 `ctx.effect`，确保停用后可重新装配。[DSH 服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service) · [DSH 组合包与 profile](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)

## 工作台普通配置写入

`daemon-client` 收到无法解析的成功响应时向页面返回 HTTP 502 和 `bad-response`。上游已返回错误状态时保留其状态码。容器配置页还会核对 `revision` 与 `overrides`，回执不明时保留当前输入与原操作键。

容器配置、Agent 配置、项目暂停与多仓代码治理策略/豁免分别调用 4330 的 `POST /v1/config/{global,project,container}`、`POST /v1/agents/profiles`、`POST /v1/projects/pause`和 `POST /v1/code-governance/{bindings,waivers}`。宿主读取 `XIESHU_COMMUNICATION_API`（默认 `http://127.0.0.1:4330`）和 `XIESHU_WORKBENCH_CREDENTIAL` 配置 `api` 与 `credentialFile`，凭据留在宿主，浏览器只访问同源页面。配置错误、控制端不可达或超时返回 HTTP 503、错误码与本次 `operationKey`；回执待核对沿用原键，同键异载荷返回 409。[凭据配置](../how-to/operator-communication.md)

高权限本机操作 `injection apply`、`git-hooks`、`smoke`，以及涉及 GitHub 的 `onboard`、`offboard`、`apply`、`verify` 继续通过本机 CLI 办理。`project-admin`、`repo-governance`、`worktrees`、`investigations`、`gate-diagnostics` 统一复用 `@xieshu-v2/project-console` 执行可信子进程：服务端按精确白名单筛选环境变量并按命令与目标（项目级 vs `--user`）授予最小凭据，滤除推送/会话/发布等无关令牌（`repo-governance` 显式关闭 GitHub 与操作员写凭据，入口 ② 仅在服务端纯函数拼装浏览器预填链接）；诊断保留 120 秒与 8 MiB，`repo-governance` 保留 60 秒与 4 MiB，其余保留 60 秒与 2 MiB，卸载时立即停止接单并排干已受理在途任务；已走 4330 的配置写入绝不静默回退到本地 CLI。

执行策略在「项目配置」维护，项目编排和单 PR 容器编排均提供审查停损轮次设置，只计有效审查。审查模型在「Agent 管理」维护。登记库退役由维护者在本地执行 CLI。[登记库退役](../how-to/project-onboarding.md#配置盘点与退役)

### 新任务与规划稿

任务对话插件一同挂载 `/xieshu/communication/planning`，向工作台登记「新任务」。同一输入框接受工单编号和 GitHub 链接，按控制端核对结果打开原任务的发布记录或让用户选择目标。规划稿、实施 Spec 与立项预览共用主任务页、分层目录、同源代理和事件流。Spec 的起草和修订由原主会话办理。[正式发布工单](../how-to/workbenches.md#发布-github-工单)由操作者在原任务确认，插件展示控制端持久化的回执。卸载插件时取消订阅并撤销导航。历史对话保留原地址。具体接口见[任务对话](dsh-plugins-catalog.md#任务对话)。

## 如何验收

从 V2 仓库根目录执行。宿主版本和安装方式见[试验可视化工作台](../how-to/workbenches.md#试验可视化工作台)。

```sh
npm ci --ignore-scripts
npm run workbench -- --profile observe --dump-config
npm run workbench -- --profile experiment --dump-config
npm run workbench -- --profile project-admin --dump-config
npm run workbench -- --profile quality --dump-config
npm run workbench -- --profile observe --quality --dump-config
npm run workbench -- --profile repo-governance --quality --dump-config
node --test test/repo-governance-client.test.mjs test/quality-centers-link.test.mjs
node --test test/quality-*.test.mjs
npm run workbench -- --profile container-config --dump-config
npm run workbench -- --profile observer --container-config --dump-config
node --test test/container-config-host.test.mjs test/workbench-navigation.test.mjs
npm run workbench -- --profile communication --dump-config
npm run workbench -- --profile observer --dump-config
npm run workbench -- --profile document-governance --dump-config
npm run workbench -- --profile repo-governance --dump-config
npm run workbench -- --project-admin --document-governance --dump-config
node --test test/workbench-host.test.mjs test/project-admin-host.test.mjs test/readonly-pages-host.test.mjs test/live-delivery-http.test.mjs
node --test test/planning.test.mjs test/plan-outline.test.mjs test/communication-workbench.test.mjs test/communication-client.test.mjs test/communication.test.mjs test/communication-http.test.mjs
node --test test/orchestrator-e2e.test.mjs test/sqlite-journal-matrix.test.mjs test/browser-credentials.test.mjs
node --test test/issue-observer.test.mjs test/workbench-navigation.test.mjs test/daemon-client.test.mjs
node --test test/workbench-navigation.test.mjs test/delivery-gates.test.mjs
node --test test/repo-governance-host.test.mjs test/project-health.test.mjs
node --test test/gate-providers.test.mjs test/gate-health.test.mjs test/known-pr-readback-presentation.test.mjs
```

仅试验配置应列出 `xieshu-v2-experiment-runner`。`observe` 与 `experiment` 均应包含 `xieshu-v2-container-config`、`xieshu-v2-worktrees`、`xieshu-v2-investigations`、`xieshu-v2-agent-profiles`、`xieshu-v2-communication` 与 `xieshu-v2-repo-governance`。宿主测试核对独立装卸与重装、导航去重、退役页面的请求拒绝、冷库预览及任务对话审批回执。

## 门禁诊断插件验收

可选的 `@xieshu-v2/gate-diagnostics` bundle 注入本机 `webServer`，在 `/xieshu/gate-diagnostics/` 提供规则目录、真实项目健康与隔离冒烟（独立 profile：`--profile gate-diagnostics`，或 `--gate-diagnostics` 组合装配）。页面加载内置 provider 目录及 `XIESHU_GATE_PROVIDER_DIRS` 扩展目录，停用关闭路由与导航且不持有安装状态。[诊断插件](../../packages/gate-diagnostics/src/index.mjs) · [独立 profile](../../profiles/dsh/gate-diagnostics.json) · [设计与复测](../explanation/design/gate-diagnostics.md)

```sh
npm run workbench -- --profile gate-diagnostics --dump-config
npm run workbench -- --profile project-admin --gate-diagnostics --dump-config
node --test test/gate-diagnostics-host.test.mjs test/gate-providers.test.mjs test/gate-health.test.mjs test/gate-publication-probe.test.mjs
```

两种配置均应列出 `xieshu-v2-gate-diagnostics`。改页面或装配后，在真实浏览器核对独立与组合装配、两页导航、真实健康与隔离冒烟，并在门禁诊断与项目接入页对同一工作树核对「Agent 交卷自检」状态。[诊断宿主测试](../../test/gate-diagnostics-host.test.mjs)
