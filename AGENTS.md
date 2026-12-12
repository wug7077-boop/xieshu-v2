# 协枢 V2 仓库约定

## 命令

| 任务 | 命令 |
|---|---|
| 安装依赖（Node.js ≥ 24） | `npm ci --ignore-scripts` |
| 全量单测 | `npm test` |
| 单个测试文件 | `node --test test/<名称>.test.mjs` |
| 模块依赖检查 | `npm run check:architecture` |
| 集成回归 | `npm run test:integration` |
| 安装固定版本 Temporal CLI（Linux x64） | `npm run experiment:setup` |
| 迭代试验 | `npm run experiment` |
| 工作台 | `npm run workbench` |
| 真实交付 | `npm run task`、`npm run delivery`、`npm run project` |

`npm run test:integration` 和 `npm run experiment` 需要 Temporal CLI，可用 `TEMPORAL_CLI` 指定。
PR 的 `delivery-checks` 必跑架构检查和全量单测，按变更路径选择集成回归。批准后重测与合并队列均执行完整集成回归。[触发与证据](README.md#交付验证)

## 外部参考

| 什么时候读 | 文件 |
|---|---|
| 判断任务范围 | `README.md#项目目标与边界` |
| 查架构总览、依赖边界与专题索引 | `docs/reference/architecture.md` |
| 改交付流程、门禁 SPI、控制进程或自动续办 | `docs/reference/architecture-delivery-flow.md` |
| 改项目接入、存储、护栏或运行时 Hook | `docs/reference/architecture-onboarding.md`、`docs/reference/architecture-guards-and-hooks.md` |
| 改 DSH 服务、路由、页面、验收或 profile | `docs/reference/dsh-plugins.md`、`docs/reference/dsh-plugins-catalog.md` |
| 操作交付、切片、项目管理 CLI 或跑迭代试验 | `docs/how-to/delivery-cli.md`、`docs/how-to/project-onboarding.md` |
| 使用或修改工作台 | `docs/how-to/workbenches.md` |
| 查产品流程与待开发项 | `docs/reference/product-flows.md` |
| 查早期选型依据、V1 对照与试点记录 | `docs/history/` |
| 查找或落盘任务资料、调研、决策与验收证据 | [资料落点与维护规则](docs/document-governance.md) |

## 关键约定

### 架构约束
- 同一任务由一个 Workflow 推进，每个任务只有一个控制写入的 Workflow。
- 外部写入的回执不明时，沿原操作键核对，不重发。
- 合并授权必须匹配仓库、PR 和完整候选 SHA；候选变化后重新核对检查与批准。
- 存活 Workflow 沿用原类型和 Activity 名称，保证既有实例可重放。V1 交付引擎及旧入口已退场，历史归档和登记兼容边界见 [ADR-0002](docs/adr/0002-retire-v1-delivery-engine.md)。
- `npm run task` 和 `npm run experiment` 须能在 DSH 宿主未启动时独立运行。
- 工作台只呈现三层的步骤、差异和取证范围；真实交付是否合入以托管端的 PR 与 SHA 为准。
- 模块依赖与跨包引用的规则见[模块依赖约束](docs/reference/architecture.md#模块依赖约束)，依赖方向由 `npm run check:architecture` 强制。
- 涉及 V1 已有的规则时，先核对原规则的输入、拒绝条件和证据，再把原实例与反例带入 V2 试验。
- 当前复用 Orca；首个真实任务确需脱离 Orca 时再评估 ACP。

### 真实交付

- Orca 主 Agent 派发 Worker 或独立审查后，若回信会投递到原主会话且当前只剩等待，在最终回复中写明工单和等待对象，结束本轮。避免用 `schedule` 或循环查状态占住回合。回信启动下一轮后，先核对所属工单、委托和候选，再接续办理。
- `npm run task`、`npm run delivery`、`npm run project` 会产生真实的 Orca、Temporal 和 GitHub 写入，只在用户明确要求时运行。
- 真实 GitHub 副作用的验收只使用明确选定的目标仓库。
- 被派发任务时，每轮本地提交后在最终回复末行写 `XIESHU_CANDIDATE <任务 ID> <完整 SHA>`。
- 推送和创建 PR 由平台办理，被派发的会话不自行推送。

### 验证与文档
- 涉及交付流程核心改动（T3）时，必跑 `npm run check:architecture`、`npm test`、`npm run test:integration` 与先提交本地候选后的 `npm run experiment`；非流程核心局部返修（T1/T2）可按[本地验证分层](docs/agents/task-card.md#本地验证分层)执行本地验证并在验收表注明跳过项，但绝不放松 PR CI、批准后重测与合并队列全量兜底。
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

交付执行按 [任务卡要求](docs/agents/task-card.md)。
