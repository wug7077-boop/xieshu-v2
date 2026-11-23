# 协枢 V2 仓库约定

本约定适用于本仓全部目录。开发入口是当前 V2 Git 工作树。V1 的 `task:workflow`、主题主树交接和 `delivery:workflow` 属于旧仓流程。V2 的 `npm run task` 用于用户指定的真实交付。普通仓库开发直接在 V2 分支实施。

## 接手任务

- 开工时核对当前分支、HEAD 与已有改动。判断任务范围读 [README 的项目目标与边界](README.md#项目目标与边界)。接续实施读[进度与已验收基线](docs/progress.md)。`docs/history/` 保存当时的提案和试点记录，现状以当前代码及对应版本的证据为准。
- 改交班、工作树绑定、候选检查、批准或续办时，先查[三层职责与 V1 规则索引](docs/architecture.md)。优先复用原有实现或带上原规则的拒绝用例。需要 Orca 之外的执行环境时，以首个真实任务为依据评估 ACP。
- 改 DSH 服务、路由、页面或 profile 时，按[插件开发约定](docs/dsh-plugins.md)确定落点。试验前端的功能须直接服务于某层的流程步骤、版本对照或证据回读。
- 查找或落盘任务资料、调研、决策与验收证据时，读[资料落点与维护规则](docs/document-governance.md)。
- 需要定位实现时，若仓库已有 `.codegraph/`，先用 CodeGraph 查询符号和调用路径，其余情况直接用 `rg`。

## 改动与交付

- 让同一任务由一个 Workflow 推进。领域判断使用显式输入，外部读写放在 Activity 或其适配器中。写入回执不明时沿原操作键核对，再决定下一步。
- 实际合并前核对目标仓库、PR、目标分支、当前完整 head SHA、该候选的检查和用户的明确批准。候选变化须取得对应决定。PR 合入、部署完成与目标环境验收分别取证。
- 改流程行为时运行 `npm test`，用已提交的基准与候选跑[迭代试验](README.md#每次迭代的流程试验)。说明受影响的场景、预期与实际差异，并给出相应轮次或事件。历史兼容性用重放验证，插件生命周期用真实宿主验证。报告中区分真实交付、实际执行的规则及模拟的外部响应。
- 责任边界改变时更新相应架构文档。里程碑验收后把提交、检查和归档链接记入[实施进度](docs/progress.md)。跨层文档引用同一份运行证据。

## Agent skills

### Issue tracker

需求、验收条件和任务依赖由 [GitHub Issue](docs/agents/issue-tracker.md) 维护。

### Triage labels

使用[分诊标签映射](docs/agents/triage-labels.md)。由操作员确认开工。

### Domain docs

协枢采用[单上下文的术语和决策布局](docs/agents/domain.md)。
