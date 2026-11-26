# 03 单工作树真实试点

- **Status** 待开工
- **Blocked by** [02 候选验收证据交接](02-candidate-evidence-handoff.md)
- **对应验收** AC3
- **Comments** 2026-11-26：`issue-preview` 与 `issue-policy required` 两项前置已核对。试点工单草稿和 2 项待批准取舍见[演练记录](../research/standing-guide-rehearsal.md#c2-实测)，批准后立项。

在本仓 `wug7077-boop/xieshu-v2` 另立独立真实试点工单（题目：DSH 插件跨包私有 `src/*` 导入与 ESM `exports` 解析门禁，直接消费 `C2` 已核实的 `2b/2c` 双反例，避免与 `#65` 自身单树 Workflow ID 冲突）。开工前先运行只读 `npm run project -- issue-preview wug7077-boop/xieshu-v2 <编号>` 确认 `ready`，并经操作员执行 `npm run project -- issue-policy wug7077-boop/xieshu-v2 required` 开启工单准入。验证绑定正式交付树后的任务卡完整携带固定版本、单行 `AC<n>:` 和原始证据入口；实施 Agent 进树首步核验相关基线测试与原始反例，完成后用最终候选重跑反例并提交四列验收表。

试点结项按四个交接点逐段回读同一条验收项并写回 #65 验收记录：

- **定稿时（E）**：从试点 Issue 的单行 `AC<n>:` 能打开原始 `C2` 反例及决定依据。
- **开工后（F–G）**：从 Temporal 登记事件 `#1` 与原会话首条简报能确认固定的 `issueRevision`、方案 `blob`（若有）及该 `AC`。
- **合入前（J–O）**：从原会话/PR 的四列验收表与「门禁管理 · 交付检查」视图能核对同一个最终候选 40 位 SHA 的反例复跑结果、PR CI 和人工批准 `decisionId`。
- **合入后（Q）**：GitHub 合并回执与 `mergeSha` 能关联回同一 PR、获批候选及逐项验收证据，并记录人工核对位置与实测暴露的缺口。

- **交付边界** 一张经操作员授权开工的独立真实单工作树工单，沿协枢现有发布、检查和合并授权执行。
- **依据** [规格](../spec.md) · [设计](../design.md) · [基准调查](../research/current-baseline.md) · [冒烟与复核报告](../research/intake-and-evidence-smoke.md)
