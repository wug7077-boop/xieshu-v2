[正式工单 #65](https://github.com/wug7077-boop/xieshu-v2/issues/65)

## Problem Statement

维护者在 Issue 定稿前需要知道现行主线已有哪些能力，以及哪些未知会改变交付范围、契约、切片或验收。交付时，还需要能够从一条验收项追到最终候选上的实际结果。协枢已有 Issue 版本、任务卡、候选提交和 PR 检查的关联。定稿前的基准/冒烟核查边界与交付时的逐项验收证据目前尚缺统一约定。

## Solution

建立一套单工作树可执行的常驻指引。起草前先对齐最新 `origin/main`：由只读子 Agent 按统一提示词完成现状快核与关键假设反事实判断（`B + C1`）；确需实跑基线测试、最小复现或跨模型独立复核时，统一由主 Agent 开启并回收临时冒烟树派 Worker 执行（`C2`），向维护者提交结论、依据和待批准事项。正式 Issue 留下已定范围、单行 `AC<n>:` 验收项和证据入口。开工后在唯一正式交付树内完成实现与复验，逐项记录 AC 编号、候选完整 SHA、实际结果和可复核证据，并用一张真实工单验证链路。

## User Stories

1. 作为维护者，我希望已明确的小任务能直接核对目标文件后整理成 Issue，并能一次看到定稿所需的结果与建议。
2. 作为维护者，我希望跨模块任务的现状基线与会改变范围或验收的关键未知先被查证，仍需产品取舍时能看到不超过 3 项的选项、影响和推荐。
3. 作为执行者，我希望任务卡带入固定 Issue 版本、验收项和相关证据入口，在唯一正式交付树内先核验起点测试与反例，再自主选择实现与验证路径。
4. 作为评审者，我希望在最终 PR 候选上逐条核对实际验收结果，并能结合平台门禁视图重新打开对应证据。

## Implementation Decisions

- 实施基准为 `origin/main` 的 `e154201330e43bd2f2ea4a124de74036010b00a5`（已完成 336 项单测、`governance-local` 零漂移与 3 组 Temporal 隔离集成核验）。现有准入、快照、Orca 派工、`open` 路径模式、CI、门禁管理三视图与合并批准直接复用。 [基准调查](research/current-baseline.md) · [流程图 HTML](flow-diagram.html)
- 为 A–E 补可复用的定稿指引与 `B · 只读初判子 Agent` 提示词（落入 `docs/agents/issue-tracker.md`，保持 `document-governance` 要求的 `/to-spec` + `implement-spec` 强约束句及 `.scratch/<feature-slug>/` + `spec.md` + `完整提交` 同行句式）。主 Agent 先 `git fetch` 对齐最新 `origin/main` 40 位 SHA：简单单文件改动直核目标文件；跨模块、需切片或现状不明的需求委派只读子 Agent 执行现状快核与反事实翻转测试，静态可查事实在 `C1` 当场附 `path:line` 闭环，不反问维护者。 [提示词调研与模板](research/subagent-triage-prompt-in-practice.md)
- 需要实跑基线测试、改代码做最小复现或跨模型独立复核时，子 Agent 仅返回 `C2` 冒烟验证单，统一由**主 Agent** 基于 `origin/main` 开启临时树（`<topic>-smoke` 或 `/tmp` 隔离 worktree，不使用 `xieshu/issue-<N>-...` 分支名且不挂 `xieshu-issue-intake` 标记），派 Worker 或绑定该树的执行子 Agent 取回结果与反例证据，落盘至 `D` 后由主 Agent 销毁临时树；代码不推 PR、不合入。
- 维护者在 `E` 只看实际结果、判断依据和最多 3 项带推荐的产品取舍，负责批准定稿。短规格写入 Issue 正文，需随任务卡交接的证据必须写在同一条 `AC<n>:` 单行内（避免双切片解析丢弃续行）；独立长方案在 `Design Document` 段链接同仓完整提交。真实试点开工前先跑只读 `issue-preview`，并对目标仓启用 `npm run project -- issue-policy <owner/repo> required`。
- 开工后沿 `F -> G -> H` 在唯一正式交付树内推进，实施 Agent 进树首步顺手核验相关基线单测与原始反例。为 I–M 和 Q 在 `docs/agents/task-card.md` 补逐 AC 四列回报与回读约定（AC 编号、完整候选 SHA、实际结果、证据链接），保留末行裸文本 `XIESHU_CANDIDATE <workflowId> <40位SHA>`（末行后禁跟任何字符或反引号）。写清 `autoSinglePr` 现行边界：自动换版 `X -> Y` 发生在本地回报前或敏感路径/CI 失败触发的 `awaiting-repair-candidate` 阶段；进入 `awaiting-approval` 后同 SHA 缺非代码证据走 `W` 补齐，平台侧发布/CI/批准/合并事件直接从「真实交付」与「门禁管理 · 交付检查」视图回读。
- 为 R 补人工处置指引。发现已确认的契约、范围或 AC 前提失效（或 `awaiting-approval` 阶段发现需改契约/代码的缺陷）时，原交付树停止回报新候选并带证据回到 `B` 重审；净室对照复用主 Agent 管理的 `C2` 临时树。原 Run 保留原快照；变更已冻结依据时，先确认原任务写入收口和新工单/新授权。
- 工单承载与试点目标已确认：`#65` 单工作树一次交付常驻规范（合并切片 `01 + 02`：起草指引、`B` 初判提示词、任务卡四列验收表及演练记录）；切片 `03` 在本仓 `wug7077-boop/xieshu-v2` 启用 `issue-policy required` 后，以「DSH 插件跨包私有 `src/*` 导入与 ESM `exports` 解析门禁」另立独立真实试点工单（直接消费 `C2` 已产出的双反例），跑完端到端后将证据回链 `#65` 结项。

## Testing Decisions

- AC1: 用一条范围清楚的短需求和一条会改变交付的关键未知各演练一次。核对 `B` 只读子 Agent 提示词对准 `origin/main` SHA：前者通过 `C1` 直接形成 Issue 草稿且不开临时树；后者先输出 `C2` 冒烟验证单，由主 Agent 开启并回收临时树完成实测，给出结果、证据和待确认事项。更新后的起草指引通过 `npm test` 与 `node bin/project.mjs governance-local`（`blocked: false` 且 `changes` 为空）。 [提示词与样例](research/subagent-triage-prompt-in-practice.md)
- AC2: 核对启用准入后的任务卡可回读固定 Issue 版本、单行 `AC<n>:` 和证据链接。结合 `readCandidate` 与 `autoSinglePr` 状态机边界演练候选变更（本地回报前或返修阶段 `X -> Y` 将旧 SHA 标为作废）及 `awaiting-approval` 同 SHA 补证据边界，确认原末行读取协议保持兼容；演练在途前提失效（`R`），确认原 Run 保留原快照且执行者暂停回报新候选；更新后的任务卡指引通过 `governance-local` 校验。 [冒烟与复核报告](research/intake-and-evidence-smoke.md)
- AC3: 在目标仓通过 `issue-preview` 并启用 `issue-policy required` 后，用一张操作员授权的真实单工作树工单验证目标流程。试点记录能从关键假设和原始反例追到定稿 Issue 的单行 AC、登记版本和 Orca 任务卡，再追到同一个最终候选完整 SHA 的反例复跑结果、PR CI、门禁管理/真实交付视图事件、人工批准和 GitHub 合并回执，注明人工核对位置及发现的缺口。

## Out of Scope

机器化逐 AC 门禁、修改在途 Run 快照、`awaiting-approval` 人工退回信号、新审批阶段、自动开工、同题多树和 Wayfinder 调度。DSH 门禁功能本身的需求与实现由独立试点工单记录。

## Further Notes

`e154201` 干净临时树已完成全量 336 单测、`governance-local`、3 组 Temporal 隔离集成、候选四列表换版夹具与 DSH 门禁双反例核验。真实工单上的端到端 PR 与合并回执由 AC3 验证。 [现有工单约定](https://github.com/wug7077-boop/xieshu-v2/blob/e154201330e43bd2f2ea4a124de74036010b00a5/docs/agents/issue-tracker.md) · [现有任务卡](https://github.com/wug7077-boop/xieshu-v2/blob/e154201330e43bd2f2ea4a124de74036010b00a5/docs/agents/task-card.md)
