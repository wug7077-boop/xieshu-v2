# 协枢 V2 仓库约定

## 命令

| 任务 | 命令 |
|---|---|
| 安装依赖（Node.js ≥ 24） | `npm ci --ignore-scripts` |
| 全量单测 | `npm test` |
| 单个测试文件 | `node --test test/<名称>.test.mjs` |
| 模块依赖检查 | `npm run check:architecture` |
| 集成回归 | `npm run test:integration` |
| 迭代试验 | `npm run experiment` |
| 工作台 | `npm run workbench` |
| 常驻守护进程与编排 CLI | `node bin/xieshu.mjs daemon`、`xieshu run`、`xieshu task` |
| 项目管理与交付 CLI | `npm run task`、`npm run delivery`、`npm run project` |

`npm run test:integration` 和 `npm run experiment` 运行在纯 Node 微编排内核上，无需 Temporal CLI。
PR 的 `delivery-checks` 必跑架构检查和全量单测，按变更路径选择集成回归。批准后重测与合并队列均执行完整集成回归。[触发与证据](README.md#交付验证)

## 外部参考

| 什么时候读 | 文件 |
|---|---|
| 判断任务范围 | `README.md#项目目标与边界` |
| 查架构总览、依赖边界与专题索引 | `docs/reference/architecture.md` |
| 改交付流程、门禁 SPI、控制进程或自动续办 | `docs/reference/architecture-delivery-flow.md` |
| 改项目接入、存储、护栏或运行时 Hook | `docs/reference/architecture-onboarding.md`、`docs/reference/architecture-guards-and-hooks.md` |
| 改 DSH 服务、路由、页面、验收或 profile | `docs/reference/dsh-plugins.md`、`docs/reference/dsh-plugins-catalog.md` |
| 操作单 PR 交付、多任务协作、项目管理 CLI 或跑迭代试验 | `docs/how-to/delivery-cli.md`、`docs/how-to/project-onboarding.md` |
| 使用或修改工作台 | `docs/how-to/workbenches.md` |
| 查已归档试验覆盖和待开发项 | `docs/reference/product-flows.md` |
| 仅追溯早期选型、V1 对照、试点与已退役流程图 | `docs/history/` |
| 查找或落盘任务资料、调研、决策与验收证据 | [资料落点与维护规则](docs/document-governance.md) |

## 关键约定

### 架构约束
- 编排由单一常驻守护进程 `xieshu-daemon` + 6 原语微编排内核推进，状态以 SQLite 7 张内核表为单一事实源，禁止重新引入 `@temporalio/*` 依赖，详见 [ADR-0004](docs/adr/0004-micro-orchestrator-kernel.md)。
- 外部写入前持久化 `pending_op_key`，回执不明时沿原操作键回读核对，不重发。
- 合并授权必须匹配仓库、PR 和完整候选 SHA；候选变化后自动作废旧审批并重测。
- `xieshu`、`npm run task` 和 `npm run experiment` 须能在 DSH 宿主未启动时独立运行。
- 工作台呈现候选、逐项证据、差异和裁决，浏览器零凭据；真实交付是否合入以托管端 PR 与 SHA 为准。
- 模块依赖与跨包引用的规则见[模块依赖约束](docs/reference/architecture.md#模块依赖约束)，依赖方向由 `npm run check:architecture` 强制。
- 当前复用 Orca；首个真实任务确需脱离 Orca 时再评估 ACP。

### 真实交付

- Orca 主 Agent 派发 Worker 或独立审查后，若回信会投递到原主会话且当前只剩等待，在最终回复中写明工单和等待对象，结束本轮。避免用 `schedule` 或循环查状态占住回合。回信启动下一轮后，先核对所属工单、委托和候选，再接续办理。
- `xieshu task`、`npm run task`、`npm run delivery`、`npm run project` 会产生真实的 Orca 和 GitHub 写入，只在用户明确要求时运行。
- 真实 GitHub 副作用的验收只使用明确选定的目标仓库。
- 被派发任务时，每轮本地提交后在最终回复末行写 `XIESHU_CANDIDATE <任务 ID> <完整 SHA>`。
- 推送和创建 PR 由平台办理，被派发的会话不自行推送。

### 验证与文档
- 涉及交付流程核心改动（T3）时，必跑 `npm run check:architecture`、`npm test`、`npm run test:integration` 与先提交本地候选后的 `npm run experiment`；非流程核心局部返修（T1/T2）可按[本地验证分层](docs/agents/task-card.md#本地验证分层)执行本地验证并注明跳过项，但绝不放松 PR CI、批准后重测与合并队列全量兜底。
- 试验与验收报告写明受影响场景、预期与实际差异及对应轮次/事件，区分真实交付、实际执行规则与模拟外部响应，跨层文档引用同一份运行证据。
- PR 合入、部署完成和目标环境验收分别取证。
- 改 DSH 插件的装配或生命周期后，按[插件验收](docs/reference/dsh-plugins.md#如何验收)验证。
- 职责、对外用法或实现边界改变时，同步更新 `README.md`、`docs/how-to/`、`docs/reference/architecture.md` 和 `docs/reference/dsh-plugins.md` 等活文档；`.scratch/` 与 `docs/history/` 作为过程快照冻结归档，不回头重写。
- 里程碑验收后，把提交、检查和归档链接留在对应 GitHub Issue、PR 或任务对话回执，不再维护 `docs/other/progress.md`。
- 遇到反复出现的 Agent 失败模式时，优先转化为测试、架构检查、Hook 或类型约束，不往规则文档末尾追加文字。

## Agent skills

### Issue tracker

需求、验收条件和任务依赖由 [GitHub Issue](docs/agents/issue-tracker.md) 维护。

### Triage labels

使用[分诊标签映射](docs/agents/triage-labels.md)。由操作员确认开工。

### Domain docs

协枢采用[单上下文的术语和决策布局](docs/agents/domain.md)。

按[任务卡](docs/agents/task-card.md)核对目标、边界和验收证据。Agent 在授权范围内自主选择探索顺序、工具和实现路径。
