# 02 候选验收证据交接

- **Status** 候选已提交，待合入
- **Blocked by** [01 共享定稿指引与初判提示词](01-intake-and-evidence-guidance.md)
- **对应验收** AC2
- **Comments** 2026-11-26：逐 AC 四列回报、换版与补证据、前提失效处置写入 `docs/agents/task-card.md`。见[演练记录](../research/standing-guide-rehearsal.md#ac2-任务卡回读与候选验收)。

在 `docs/agents/task-card.md` 补候选四列逐 AC 验收表（AC 编号 | 候选完整 SHA | 实际结果 | 证据）、末行裸文本 `XIESHU_CANDIDATE <workflowId> <40位SHA>` 书写禁令（末行后禁跟任何字符、闭合代码围栏或反引号），以及结合原会话、PR 与「真实交付 / 门禁管理 · 交付检查」视图回读平台事件（发布、CI、批准 `decisionId`、合并 `mergeSha`）的指引。

结合 `readCandidate(input, previousSha)` 与 `autoSinglePr` 状态机真实边界演练三类情况：① 本地回报前或敏感路径/CI 失败触发 `awaiting-repair-candidate` 时的候选换版 `X -> Y`（将 `X` 证据标为旧候选，`Y` 缺项留待补齐）；② 候选通过 CI 进入 `awaiting-approval` 后同 SHA 补齐非代码证据（`W`）的边界说明；③ 登记后发现已定契约或验收前提失效（`R`）时，保留原 Run 快照、暂停回报新候选并带证据回 `B` 重审。完成后通过 `npm test` 与 `node bin/project.mjs governance-local`。

- **交付边界** `docs/agents/task-card.md` 模板与回读指引、契约夹具校验与演练记录。
- **依据** [规格](../spec.md) · [设计](../design.md) · [基准调查](../research/current-baseline.md) · [冒烟与复核报告](../research/intake-and-evidence-smoke.md)
