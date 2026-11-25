# Issue 定稿与候选验收的衔接设计

本文说明怎样用现有协枢入口完成首轮单工作树试点，并明确 `B` 只读初判、`C1` 静态基准核查、`C2` 临时冒烟验证树与 `G` 正式交付树的职责边界。交付范围和 AC 见[规格](spec.md)，独立可浏览图版见[HTML 流程图](flow-diagram.html)，实测与提示词依据见[冒烟报告](research/intake-and-evidence-smoke.md)与[子 Agent 判断提示词实践](research/subagent-triage-prompt-in-practice.md)。

## 目标流程

```mermaid
flowchart TD
    subgraph PRE["A–E · 需求澄清与 Issue 定稿"]
        direction TD
        A["A · 提出需求，主 Agent 对齐最新 origin/main 起草初步目标、范围和 AC"]
        B{"B · 只读子 Agent 初判：现状未明，或假设错了会改范围、契约、切片或验收吗？"}
        C{"C · 查证分流：只读够用，还是需实跑基线测试 / 动手复现 / 独立复核？"}
        C1["C1 · 只读子 Agent 直接查证（不建树）：按基准 SHA 读代码、文档与既有证据"]
        C2["C2 · 主 Agent 开启并回收临时冒烟树（*-smoke）：派 Worker 跑基线测试或最小复现，只取证据不合入"]
        D["D · 主 Agent 核对结论，整理关键决定、切片和 AC（附证据入口）"]
        E{"E · 维护者看结果、判断和待批准事项，确认 Issue 定稿？"}

        A --> B
        B -->|"不会（实现细节留给 H）"| D
        B -->|"会，纯产品取舍"| D
        B -->|"会，事实可查（含主线现状基准）"| C
        C -->|"只读够用"| C1
        C -->|"需跑测试 / 改码复现 / 跨模型复核"| C2
        C1 --> D
        C2 -->|"回报结果与反例，主 Agent 销毁临时树"| D
        D -->|"有取舍时附 ≤3 项选项、影响和推荐"| E
        E -->|"需修改或补冒烟证据"| A
    end

    subgraph BUILD["F–J · 协枢开工与候选验证"]
        direction TD
        F["F · 操作员确认开工，协枢固定 Issue 和规格版本"]
        G["G · Orca 派发任务卡，绑定唯一正式交付工作树与会话"]
        H["H · AI 进树先核验相关基线测试与反例，再自主探索、实现和验证"]
        R["R · 停报新候选，带证据回到 Issue 重审"]
        I["I · 逐项核对本地可验证的 AC，重跑 C 留下的反例和回归"]
        L{"L · 本地验收通过？"}
        J["J · 提交并回报完整候选 SHA，关联逐项本地验收证据"]

        F --> G --> H --> I --> L
        L -->|"否，继续修正"| H
        L -->|"是"| J
        H -. "发现已定范围、契约或验收前提失效" .-> R
    end

    subgraph SHIP["K–Q · PR 检查、批准与合入"]
        direction TD
        K["K · 协枢核对候选，发布或更新 PR"]
        M{"M · 当前候选的检查和验收证据齐全并通过？"}
        N["N · 将失败证据发回原交付树会话"]
        W["W · 等待检查或针对该候选 SHA 补跑验收"]
        O["O · 人工批准指定仓库、PR 和完整候选 SHA"]
        P{"P · 合并前复核：仍是获批 SHA，检查仍通过？"}
        Q["Q · 合并并保存回执，关联 Issue、获批候选和验收证据"]

        K --> M
        M -->|"失败"| N
        M -->|"待定或缺证据"| W
        W --> M
        M -->|"通过"| O --> P
        P -->|"通过"| Q
        P -->|"候选或检查状态变化"| M
    end

    E -->|"批准定稿"| F
    R --> B
    J --> K
    N --> H

    classDef agent fill:#fff0d9,stroke:#a85d00,color:#332000
    classDef smoke fill:#e8f8ee,stroke:#16a34a,color:#123820,stroke-dasharray: 5 3
    classDef approval fill:#e7f0ff,stroke:#3464a0,color:#172e50
    classDef delivery fill:#f3edff,stroke:#6d28d9,color:#271152
    class B,C,C1 agent
    class C2 smoke
    class E,F,O approval
    class G delivery
```

橙色 `B / C / C1` 由只读子 Agent 执行；绿色虚线 `C2` 由主 Agent 统一开启与回收临时冒烟树，派 Worker 或执行子 Agent 在树内取证；紫色 `G` 是协枢唯一正式交付树；蓝色 `E / F / O` 分别确认 Issue 定稿、开工和合并。首轮试点的 `M` 由评审人工核对逐项验收证据。

## 定稿前：基准核查、子 Agent 初判与临时冒烟树边界

主 Agent 在 `A` 先运行 `git fetch origin main` 获取最新 40 位基准 SHA，避免本地 `main` 落后或脏改动误导判断。单文件明确改动直接核对目标文件；跨模块、需拆切片或现状不明的需求，将草稿与基准 SHA 交给 `B` 只读初判子 Agent，按四条规则执行（完整提示词模板见[子 Agent 判断提示词实践](research/subagent-triage-prompt-in-practice.md#可复用的-b--只读初判与基准核查-提示词模板)）：

1. **严格只读且对准基准 SHA。** 子 Agent 不改任何文件、不自建工作树；工作区与基准不一致时通过 `git show <baseSha>:<path>` / `git grep` 读取 `origin/main` 事实并附 `path:line`。
2. **反事实翻转区分双向门与单向门。** 只影响内部函数或文件组织的留给 `H` 实施阶段；若假设相反会改变范围、对外契约、切片拆分或 AC 判据，必须先查清。
3. **两档查证复用 `C1 / C2`，不另建第二套临时树。** 静态读代码能确认的现状与假设在 `C1` 当场闭环，禁止反问维护者；确需在干净 `origin/main` 上实跑基线单测、改动代码构造最小复现或跨模型独立复核时，子 Agent 返回 `C2` 冒烟验证单，由**主 Agent** 开启临时树（`<topic>-smoke` 或 `/tmp` 隔离树，不使用 `xieshu/issue-<N>-...` 分支名且不挂 `xieshu-issue-intake` 标记），派 Worker 执行取证后由主 Agent 统一销毁，代码不推 PR、不合入。
4. **收口维护者负担。** 纯产品取舍整理进 `D`，最多保留 3 项高影响待决问题，每项附选项、影响和推荐方案。

维护者在 `E` 确认后，主 Agent 将已定范围、切片和可验证结果写进正式 Issue，影响验收的反例写成单行 `AC1: … [基线证据](…)`。开工后若在 `H` 发现已定契约或验收前提失效，执行者走 `R` 停止回报新候选并带证据回到 `B`；如需排除在途改动干扰在干净基线上核实新假设，同样走主 Agent 管理的 `C2` 临时树。原 Run 保留原快照；变更已冻结依据时，先核对原任务写入收口与新授权。

## 开工和验收

操作员在 `F` 确认开工后，协枢登记固定 Issue 版本并在 `G` 绑定唯一正式交付树（自动校验 `origin/main` 创建基准 SHA）。实施 Agent 在 `H` 进树首步顺手核验相关基线测试与原始反例，再自主决定实现路径；本地复验通过后沿用 `XIESHU_CANDIDATE` 末行回报候选，需要 PR 或 CI 的证据在对应候选的 PR 补齐。

| AC 编号 | 候选完整 SHA | 实际结果 | 证据 |
| --- | --- | --- | --- |
| AC1 | 最终候选的 40 位 SHA | 原反例复跑的退出状态与观察到的输出 | 可回读的命令记录、测试结果或 CI 日志链接 |

评审在现有合并批准前对照 PR 的候选 SHA 检查表格。候选变更时，评审核对每条证据适用性，受影响的验收重新运行。合并授权继续以现有仓库、PR 和完整候选 SHA 为准。

## 分工

- [01 共享定稿指引与初判提示词](issues/01-intake-and-evidence-guidance.md)
- [02 候选验收证据交接](issues/02-candidate-evidence-handoff.md)
- [03 单工作树真实试点](issues/03-single-worktree-pilot.md)
