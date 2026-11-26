# 01 共享定稿指引与初判提示词

- **Status** 候选已提交，待合入
- **Blocked by** 无
- **对应验收** AC1
- **Comments** 2026-11-26：定稿指引与 `B` 提示词写入 `docs/agents/issue-tracker.md`。两条路径演练通过，提示词经首轮演练修正两处。见[演练记录](../research/standing-guide-rehearsal.md#ac1-定稿指引)。

在 `docs/agents/issue-tracker.md`（按需辅以 `.github/ISSUE_TEMPLATE/delivery.md` 注释提示）补共享定稿指引与 `B · 只读初判子 Agent` 提示词入口：覆盖 `origin/main` 基准 SHA 对齐、反事实假设翻转测试、`C1` 只读查证闭环、主 Agent 开启并回收 `C2` 临时冒烟树派 Worker 取证的边界、维护者「结果、判断依据、待批准事项（≤3 项）」简报样例，以及单行 `AC<n>:` 证据链接写法。修改时严格保持 `document-governance` 要求的 `/to-spec` + `implement-spec` 强约束句与 `.scratch/<feature-slug>/` + `spec.md` + `完整提交` 单行同现规则，避免模板注释外出现重复映射标题。用范围明确（走 `C1` 不建树）和有关键未知（由主 Agent 开 `C2` 临时树实测并回收）的两条路径完成演练，并通过 `npm test` 与 `node bin/project.mjs governance-local`（`blocked: false`、`changes: []`）。

- **交付边界** `docs/agents/issue-tracker.md` 起草指引、`B` 初判提示词引用、简报样例和两路径本地演练记录。
- **依据** [规格](../spec.md) · [设计](../design.md) · [HTML 流程图](../flow-diagram.html) · [提示词实践](../research/subagent-triage-prompt-in-practice.md) · [冒烟与复核报告](../research/intake-and-evidence-smoke.md)
