# 单张 Issue 的主 Agent、团队与用户沟通

范围草稿，2026-11-28 修订。[总工单 #105](https://github.com/wug7077-boop/xieshu-v2/issues/105) 先以一张 Issue 完成从讨论方案到交付的全过程。已有任务对话和审批以[协枢主线 8ffff08](https://github.com/wug7077-boop/xieshu-v2/tree/8ffff08a1b53a706541f47352433a74c12213778) 为基础。本版规定角色、阶段目标和可观察结果。

## 本次目标与用户边界

| 什么时候 | 谁对接谁 | 能观察到的结果 |
| --- | --- | --- |
| 讨论方案 | 用户直接与本单主 Agent 讨论目标、方向和验收 | 方向议定后，主 Agent 提交一版可回读的草稿 |
| 草稿提交后 | 主 Agent 提交草稿后，沿已有授权将本单和原主会话绑定到沟通事件插件，用户无需单独确认绑定。由插件收发，主 Agent 决定问什么、如何答复和推进 | 工作台管控开启时在 4328 办理，关闭时在原主会话办理。同一事项的提问、答复和结果可回读，用户只需作答一次 |
| 团队办理 | Worker 向主 Agent 报告进展和阻塞，Reviewer 向它报告指定候选的缺陷，可选观察者也只向它报告异常 | 主 Agent 核实证据、组织返工或交付。普通进展留在工单供用户查看。需要用户决定、原交付承诺受影响或整单可交付时，由本单主 Agent 经绑定插件主动通知用户 |
| 收尾 | 主 Agent 对用户交付，核清在途操作，接收或交接团队成果后结束本单团队 | 原工单保存沟通与业务回执，团队退出后仍可回查。调查批准、合并、部署沿现有入口分别取证 |

**已议定的工作台起点。** 工作台从本单已提交的草稿开始展示。用户能辨认草稿版本、已定事项和仍待决定的问题。提交前的逐轮讨论只保留在原主会话。绑定后的用户可见往来逐条记入本单，后续修改可沿同一 Issue 回到原主 Agent。开工批准仍沿现有流程办理。

工作台插件承载入口和呈现，按现有权限转交操作。会话身份、业务决定和外部写入沿用现有控制端、Orca 与交付工作流。团队办理基于本单已有授权。遇到超出授权的资源需求，主 Agent 可向用户说明影响，不能以本单名义占用另一单的资源。[既有任务对话](../../docs/how-to/operator-communication.md) · [DSH 插件边界](../../docs/reference/dsh-plugins.md#新能力放在哪里)

## 候选数量由用户决定

当主 Agent 准备派 Worker 制作候选时，经本单当前沟通入口询问用户本轮选择单候选（默认）、双候选或更多候选。选择更多时由用户给出具体数量。用户已经在本轮指令中明确数量时，直接沿该决定办理。需要用户选择而尚未答复时，保留待答；默认项不会自动提交。主 Agent 可以说明比较候选的理由，决定权在用户。

每个获选候选对应可区分的委托。同一委托重试沿原记录办理。想从单候选扩为双候选，或提高已选数量，须先取得用户对新数量的明确决定。此项约定适用于制作独立候选，普通调查、测试和审查沿本单已有派工边界办理。

## 工单进展与主动通知

Worker 只向本单主 Agent 报告。普通进展和单个候选的交卷状态留在对应工单，用户可随时查看。主 Agent 通过本单当前沟通入口主动通知用户的情形有三种。

- 需要用户作决定时，说明待决定的问题和选项。
- 原交付承诺受影响时，说明哪项承诺受影响、影响是什么。
- 整单达到约定的交付条件时，给出结果和对应证据。

例如双候选中 A 已交卷、B 仍在验证，只要没有触发上述条件，就只更新工单进展。若 B 受阻并影响已承诺的日期，由主 Agent 通知用户。同一报告重复投递不会重复通知。

## Reviewer 的完整审查对象

多候选时，主 Agent 先按同一组验收条件比较，再选出或整合出拟交付版本。默认只完整审查拟交付版本。若直接选中 A，Reviewer 的结论绑定 A 的完整 SHA；若由 A、B 整合出 C，则绑定 C 的完整 SHA。候选之间影响取舍的具体差异可以单独核对。换版后，旧结论保留其原 SHA，受影响的部分在新 SHA 上复核。

## 可选观察者的两个核对时点

首版启用观察者后，只在以下两个时点读取本单状态与业务回执。

1. **工单中断后恢复时**，核对上次中断前的办理记录，指出仍未完成的事项及最后一条可核实的回执，交给本单主 Agent 接续。
2. **主 Agent 准备报告整单可交付时**，按本单约定的交付终点逐项核对已有证据。例如约定部署，而当前只有合并回执，观察者将已核实的合并事实和待核对的部署回执报告给本单主 Agent。

普通进展和单个候选交卷本身均不触发核对。观察者只向本单主 Agent 提供事实与证据；是否处置、联系用户或结项仍由原办理者按既有规则决定。关闭观察者时工单照常交付。

## 4328 观察者情报页

首版在 4328 增加「观察者情报」页面。用户选定仓库与 Issue，可查看观察者启用状态，为本单选择观察者 Agent，并回看最近一次核对的触发时点、实际承办 Agent、核对结果及原始证据。尚未发生核对时，页面显示当前配置和待核对状态。

Agent 选项按该单绑定的 Orca 工作树从 Orca 动态获取。页面展示 Orca 返回的名称，保存对应的 Agent 类型 ID。维护者可以把本单观察者从 Codex 改为 Claude。保存后重新打开可回读选择，从下一次约定的核对时点生效。打开页面、刷新列表或保存配置，只办理查看和配置，不额外启动 Agent。历史记录保留当时实际承办的 Agent。

Orca 列表为空、读取失败，或先前选定的类型已不可用时，页面分别说明原因并保留已有配置和核对记录。不能以另一种 Agent 静默代办。配置的作用域是当前 Issue，观察者依旧只向本单主 Agent 报告，业务审批与结项沿原流程办理。

**已核实的数据来源。** 本轮实测 `orca agent installed --worktree path:/home/wuguoqiang/xieshu-v2 --json`，返回 `result.agents[]` 中的 `id`、`name` 和 `default`。该工作树当时返回 Claude、Claude Agent Teams、Codex、Antigravity、DeepSeek Harness、ZCode；这份实测清单只作核对依据。运行中的会话由另一条命令 `orca agent list` 查询。本轮已验证候选类型枚举，由所选 Agent 办理真实核对留待 #109 实施验收。

## 五条工单与依赖

| 功能切片 | 前置 | 验收边界 |
| --- | --- | --- |
| [#107 主 Agent 与用户沟通](https://github.com/wug7077-boop/xieshu-v2/issues/107) | 可先行 | 用户议定方向，原主 Agent 提交草稿、绑定插件并经当前入口交付。无需先派成员。 |
| [#110 Worker 派工](https://github.com/wug7077-boop/xieshu-v2/issues/110) | [#107](https://github.com/wug7077-boop/xieshu-v2/issues/107) | 主 Agent 派 Worker 做候选前确认用户所选数量，默认单候选。各候选分别派工，重复办理返回原委托。 |
| [#111 Worker 报告](https://github.com/wug7077-boop/xieshu-v2/issues/111) | [#110](https://github.com/wug7077-boop/xieshu-v2/issues/110) | 四种内部报告与产物可追到委托，仅由本单主 Agent 接收。 |
| [#112 Reviewer 独立审查](https://github.com/wug7077-boop/xieshu-v2/issues/112) | [#110](https://github.com/wug7077-boop/xieshu-v2/issues/110) | 另一位受托成员独立审查拟交付版本，给出绑定完整 SHA 的可核实发现或无发现结论。可直接用已有候选验收。 |
| [#109 观察者情报页与可选核对](https://github.com/wug7077-boop/xieshu-v2/issues/109) | [#107](https://github.com/wug7077-boop/xieshu-v2/issues/107) | 在 4328 从目标工作树的 Orca 列表配置本单观察者 Agent，回看核对证据。启用后只在两个已定时点办理，只向本单主 Agent 报告。 |

五项按功能拆单，同一主 Agent 对用户负责。派工完成后，报告和审查可并行。DSH 沿用已有工作台入口，沟通、内部委托、报告、审查意见、观察提示各有独立的验收结果。

[#106 项目协调 Agent](https://github.com/wug7077-boop/xieshu-v2/issues/106) 与 [#108 项目长期记忆](https://github.com/wug7077-boop/xieshu-v2/issues/108) 单独保留在后续任务列表。跨 Issue 资源分配、测试和验证排期留给项目协调任务。

## 基线已有与本次增量

- **沿用**单 Issue 主会话、沟通插件与工作台开关、Orca Worker、候选回报、CI 和人工批准。主 Agent 与 Worker 都已有对应执行能力。
- **调整**草稿提交后的绑定时机、本单派工前查重和已有评审过程。本单主 Agent 接收团队内部问题，再决定是否需要用户作答。
- **新增**普通 Issue 的委托归属和内部报告收件，以及按需承担的独立 Reviewer 职责。审查者可由另一位现有成员担任，向本单主 Agent 提交对应候选 SHA 的结论。
- **可选后续**是 #109 的异常报告。已有观察页面可供读取。项目协调者及其长期记忆另行排期。

上述结论逐项列出了协枢基线、AO 来源、无法照搬的规则和待实测部分。[单张 Issue 首期基线与增量](../../docs/explanation/research/project-and-issue-agent-responsibilities.md#单张-issue-首期基线与增量)

## 指定复用的三项上游材料

核对对象为 Agent Orchestrator 提交 `224d5f4d9ed2765825e65bb32df7b01fdf384a5d`。下表区分已取得的证据与协枢接入时仍须验证的部分。[上游复用调研](../../docs/explanation/research/project-and-issue-agent-responsibilities.md#上游角色材料的复用边界)

| 上游材料 | 负责切片及目标 | 当前证据与适用边界 |
| --- | --- | --- |
| 派工规则 | 本次由 #110 在工单内采用派工前查重。项目级查重留给后续 #106 | 已核源码。可摘用查重准则。上游默认由项目协调者增派 Worker，要求普通 Worker 避免自行派子代理，这条与协枢的 Issue 带队目标不相容。AO 原生命令依赖其宿主，协枢侧行为待验证。[协调者规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L257-L275) · [Worker 增援规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350) |
| Worker 报告格式 | 本次由 #111 复用阶段进展 `checkpoint`、待输入 `needs_input`、受阻 `stuck`、已交卷 `done` 及产物引用 | 上游两份报告结构已有离线样例，本轮又按固定源码执行了 12 项正反例。带状态的报告还有业务校验。协枢内投递和归属仍待验证。`done` 只表达 Worker 自报交卷。[报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818) · [内容校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213) |
| Reviewer 审查准则 | 本次由 #112 复用对改动位置、触发条件、实际影响与反证的核查。结论归原候选 | 已定位上游准则，尚待协枢的候选审查验证。Reviewer 的判断与维护者批准、观察者巡检各有边界。[审查准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L98-L104) |

三项上游复用结果分别记入派工、报告和 Reviewer 工单，由 #105 汇总。上游示例会话名 `project-orchestrator` 在离线核对中未通过协枢会话校验，不能直接用作绑定身份。#109 只读原工单回执。验证不可用或只能部分复用时，在对应子工单记录上游版本与条目、预期、实测或源码证据、影响和可用范围，并在父工单汇总。尚未经协枢场景验证的材料标为待验证。提出替代做法时另记取舍，使维护者能分辨原样复用、适配和替代。[上游许可证](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/LICENSE)

## 本次验收目标

以一张实际 Issue 核对两个时点：先在工作台从已提交的草稿查到版本、已定事项和未决问题，再由用户针对草稿的一项内容提出修改，核对原主会话的答复及后续交付回执。提交前的讨论保留在原主会话。团队成员的问题由主 Agent 接收并处置。工作台开关沿既有入口生效，主 Agent 在当前入口联系用户。另核对观察者在恢复时指出未结事项、在交付报告前指出缺失回执；验证普通进展不触发核对，以及关闭观察者时工单照常交付。
