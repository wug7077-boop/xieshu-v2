# 完整交付流程的基准和功能差距

本报告用远端 `main` 的 `01fca7296b691c11828f2208cd1c95f200348603` 核对目标流程的 A–Q。该提交为 PR #64 的合并提交。验证工作树额外包含 #66 的文档，源码和测试来自该基准。

| 目标环节 | 基准已提供 | 首轮缺口 |
| --- | --- | --- |
| A–E 需求到定稿（含 `B / C1 / C2`） | `/to-spec` 和 GitHub Issue 是现有入口。准入校验文档结构，可预览工单。预览不产生人工定稿回执，也不自动对齐 `origin/main` 核查现状与隐性假设。 | 补共享定稿指引与 `B` 只读初判子 Agent 提示词：先 `git fetch` 对准最新 `origin/main`，静态现状与可查事实在 `C1` 闭环；需实跑基线单测、最小复现或跨模型复核时，由主 Agent 开启并回收 `C2` 临时冒烟树派 Worker 取证；产品取舍整理选项后由维护者在 `E` 定稿。 [工单约定](../../../docs/agents/issue-tracker.md) · [预览与准入](../../../src/control/issue-admission.mjs) · [提示词调研](subagent-triage-prompt-in-practice.md) |
| F–H 登记及派工 | 操作员触发登记。启用准入的项目固定 Issue 版本及可选的长规格，建树时自动核对 `origin/main` 基准 SHA，任务卡带目标、范围和验收。续办沿原 Run 和原快照。 | 复用现有路径。登记前确认项目已开启工单准入，相关反例与基准证据随 AC 传递；实施 Agent 进正式交付树（`G -> H`）后首步顺手核验相关基线测试与原始反例。 [工单登记](../../../src/control/run-issue-task.mjs) · [建树基准校验](../../../src/agents/issue-worktree.mjs#L13) · [任务卡解析和简报](../../../src/domain/issue-card.mjs) |
| R 发现已定前提有误 | 更新 GitHub Issue 不会更新在途 Run 的快照，也不会自动让原 Run 停止。 | 补人工处置路径。执行者停止回报新候选并带证据回到 `B` 重审；如需排除在途改动干扰在干净 `origin/main` 对照核实新假设，走主 Agent 管理的 `C2` 临时冒烟树。涉及已冻结依据的变更时，先核清原写入权及新授权。 [登记与续办](../../../src/control/run-issue-task.mjs) |
| I–M 本地验收、候选与 PR | 原会话的末行绑定任务和 SHA，适配器交叉核对工作树 HEAD。Workflow 按 PR 候选读 CI，失败时向原会话反馈，通过时进入待批准。 | 补逐 AC 的回报格式和可回读入口，记录编号、完整 SHA、实际结果、证据链接。人工区分缺证据与验收失败，候选更新后重新核对。 [候选读取](../../../src/agents/orca.mjs#L175) · [CI 与返修](../../../src/engine/auto-workflow.ts#L525) |
| O–Q 批准、复核和合并 | Workflow 核对批准对应仓库、PR 和完整 SHA，合并前再查 CI，记录服务已有发布、CI、批准和合并回执。 | 在同一 PR 上回读验收表并关联最终候选，跑通实单证据链。 [批准](../../../src/engine/auto-workflow.ts#L417) · [交付证据投影](../../../packages/experiment-records/src/delivery-gates.mjs#L108) |

## 实施边界

首轮实现共享定稿指引（含 `B` 只读初判提示词及 `C1 / C2` 分工边界）、候选验收证据交接和真实试点。`C2` 临时冒烟树统一由主 Agent 开启与销毁，不绑定正式工单、不推 PR、不合入。M 的逐项验收由人核对，现有 CI 和 SHA 批准继续由平台强制。仅当试点暴露证据挂错候选、难以回读或遗漏照常合并等问题，再根据实际证据决定是否立项做结构化采集和门禁。动态换版需要独立设计，涉及在途快照、任务写入权和重放。

## 基准验证

在该基准代码上运行 `npm ci --ignore-scripts`，随后运行工单准入、工作树、工单预览、交付时间线、门禁投影和 Workflow 重放的六个现有测试文件，23/23 通过。原始日志位于验证主机的 `/tmp/xieshu-65-baseline.grYFw4/baseline.log`。此轮核对当前能力，真实整链尚待 AC3。 [历史冒烟](intake-and-evidence-smoke.md) · [子 Agent 判断提示词调研](subagent-triage-prompt-in-practice.md)
