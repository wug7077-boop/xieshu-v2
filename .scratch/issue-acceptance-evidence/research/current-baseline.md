# 完整交付流程的基准和功能差距

本报告以 PR #66 合入后的远端 `main` 提交 `e154201330e43bd2f2ea4a124de74036010b00a5` 为准核对目标流程 A–Q（该基准已包含 PR #60 门禁阶段词表、PR #62 普通工单 `open` 路径模式与治理计划外改动记录、PR #64 门禁管理三视图及 PR #66 主题资料）。

| 目标环节 | `e154201` 基准已提供 | 首轮缺口与实施注意点 |
| --- | --- | --- |
| A–E 需求到定稿（含 `B / C1 / C2`） | `/to-spec`、GitHub Issue 与 `previewIssue` 可校验必填段落和 `Design Document` 固定提交链接。文档治理 `planDocumentGovernance` 校验固定目录与规则句式。 | 在 `docs/agents/issue-tracker.md` 补共享定稿指引与 `B · 只读初判子 Agent` 提示词入口；修改时须保留含「须/必须/统一」的 `/to-spec` + `implement-spec` 行，并保持 `.scratch/<feature-slug>/`、`spec.md`、`完整提交` 在同一行同现。`C2` 临时树统一由主 Agent 开启与销毁。 [工单约定](../../../docs/agents/issue-tracker.md) · [文档治理规则](../../../src/domain/document-governance.mjs#L327) · [提示词实践](subagent-triage-prompt-in-practice.md) |
| F–H 登记及派工 | 操作员触发登记。`mode === 'required'` 时先校验并固定 Issue 版本与独立方案 `blob` SHA，再写登记占位；建树自动核对 `origin/main` 40 位基准 SHA，普通工单默认 `pathMode: 'open'`。 | 控制端 `.git/xieshu-v2/projects/registry.sqlite` 中现有项目的 `issuePolicy` 当前均为未设置（即 `'off'`）；真实试点开工前须先跑只读 `issue-preview`，再执行 `npm run project -- issue-policy <owner/repo> required`，避免 `'off'` 模式下先写 `reserved` 占位再解卡。需透传双切片的证据链接须写在同一条 `AC<n>:` 单行内。 [准入模式](../../../src/control/project-admission.mjs#L11) · [单树登记](../../../src/control/run-issue-task.mjs#L37) · [工单卡解析](../../../src/domain/issue-card.mjs#L76) |
| R 发现已定前提有误 | 更新 GitHub Issue 不会修改在途 Run 快照，也不会自动停止原 Run。同一工单 `issueTaskId` 在 Temporal 采用 `REJECT_DUPLICATE`。 | 补人工处置指引：执行者停止回报新候选并带证据回 `B` 重审；净室对照复走主 Agent 管理的 `C2` 临时树。变更已冻结依据时，先核清原任务写入权收口与新工单/新授权。 [登记与续办](../../../src/control/run-issue-task.mjs#L43) |
| I–M 本地验收、候选与 PR | `readCandidate(input, previousSha)` 按 `previousSha` 去重并校验末行裸文本 `XIESHU_CANDIDATE <workflowId> <40位SHA>` 与工作树 `HEAD` 一致；`autoSinglePr` 在 `discovering-candidate` 和 `awaiting-repair-candidate`（敏感路径拦截或 CI 失败，默认 `maxRepairs = 1`）轮询新候选。 | 在 `docs/agents/task-card.md`（无治理行数或正则限制）补四列逐 AC 验收表及末行裸文本禁令（末行后禁跟任何字符、闭合围栏或反引号）。写清现行状态机边界：候选 `X` 一旦通过 CI 进入 `awaiting-approval` 即停止轮询新候选，同 SHA 缺非代码证据走 `W` 补齐后批准，而自动换版 `X -> Y` 发生在本地回报前或 `awaiting-repair-candidate` 返修阶段。 [候选读取](../../../src/agents/orca.mjs#L195) · [Workflow 轮询边界](../../../src/engine/auto-workflow.ts#L450) |
| O–Q 批准、复核和合并 | Workflow 强制绑定仓库、PR 和 40 位候选 SHA 批准并在合并前复核 CI；PR #64 合入后，`deliveryGateEvidence` 与门禁管理「交付检查」视图已串联同一 Run 的 `pathMode`、发布、CI、批准 `decisionId` 与合并 `mergeSha` 事件号。 | 直接复用「真实交付」页与「门禁管理 · 交付检查」视图作为平台侧门禁回读入口，在同一 PR 上对照最终候选 SHA 人工核对四列逐 AC 验收表，跑通实单证据链。 [批准](../../../src/engine/auto-workflow.ts#L417) · [交付门禁投影](../../../packages/experiment-records/src/delivery-gates.mjs#L108) · [门禁管理回读](../../../packages/precommit-workbench/src/delivery-readback.mjs#L49) |

## 实施边界

首轮实现共享定稿指引（含 `B` 只读初判提示词及 `C1 / C2` 分工边界）、候选四列验收证据交接和真实单树试点。`M` 的逐项 AC 结果由评审人工核对，平台继续强制候选 SHA、敏感路径、PR CI 和合并前复核。仅当真实试点暴露人工核对遗漏或挂错候选等问题时，再依据试点证据评估机器化采集；在途动态换快照与 `awaiting-approval` 人工退回信号属独立工作流改造，不在本单范围。

## `e154201` 干净临时树全量基线验证

主 Agent 基于 `e154201330e43bd2f2ea4a124de74036010b00a5` 创建分离头指针 `C2` 临时树 `/tmp/xieshu-65-e154201-c2-smoke`（取证后已销毁），实跑结果如下（原始日志位于 `/tmp/xieshu-65-e154201-c2-logs/`）：

1. `npm ci --ignore-scripts`、`npm run check:architecture`（155 模块 / 494 依赖，`violations: 0`）、`npm test`（**336/336 通过**）全部退出码 `0`。
2. `node bin/project.mjs governance-local` 扫描确认 **`blocked: false`、`checks: []`、`changes: []`、`patch: ""`**（零治理漂移）。
3. 复用固定版本 Temporal CLI（`1.10.1`）实跑 3 组隔离集成：`issue-intake.mjs`（默认与 `XIESHU_PATH_POLICY_TRIAL=ordinary`）和 `slice-collection.mjs` 全部 `status: "passed"`。 [冒烟与反例复核](intake-and-evidence-smoke.md) · [子 Agent 判断提示词实践](subagent-triage-prompt-in-practice.md)
