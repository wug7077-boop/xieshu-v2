# 定稿前子 Agent 假设判断与基准核查的提示词实践

本文回答一个问题：`A–E` 阶段里的 `B · 子 Agent 判断` 提示词怎样设计，才能既挡住会改变范围、契约、切片或验收的隐性假设，又不因为细枝末节打断维护者、盲读过期工作区或越权乱建工作树。流程位置见[设计文档](../design.md)，规格约束见[Spec](../spec.md)。

## 业界一手实践与启发

| 一手来源 | 核心做法 | 对协枢 `B / C1 / C2` 的启发 |
| --- | --- | --- |
| Matt Pocock `grill-me`、`to-spec`、`wayfinder` [to-spec](https://github.com/mattpocock/skills/blob/v1.3.2/docs/engineering/to-spec.md) · [skills 仓库](https://github.com/mattpocock/skills) | `grill-me` 沿决策树前沿逐层消除歧义，明确要求「能通过探索代码库回答的问题，自己查代码而不要问用户」，并先找代码中的既有接缝（seams）与统一术语；`/to-spec` 只把已确认决定落成规格，不在成文阶段边写边猜；超大迷雾先拆 `wayfinder` 决策票。 | `B` 初判子 Agent 遇到事实问题须先走 `C1` 在 `origin/main` 只读查清，禁止把读代码能回答的问题抛给维护者；涉及术语与既有模块边界时先核对现行代码。 |
| GitHub Spec Kit `/speckit.specify` 与 `/speckit.clarify` [Spec Kit 指南](https://github.github.com/spec-kit/guides/agentic-sdlc.html) · [github/spec-kit](https://github.com/github/spec-kit) | 起草规格时禁止静默脑补关键缺口，仅对高影响歧义标记 `[NEEDS CLARIFICATION]` 并限制待澄清项上限（通常 ≤ 3 项）；按「范围边界 → 数据与接口契约 → 异常行为 → 可验证验收项」排序，向用户提供带推荐项的结构化选项。 | 把产品取舍与实现细节分开：提交给维护者在 `E` 拍板的未决项最多保留 3 项高影响问题，每项必须附「选项、各自影响、推荐方案」。 |
| Anthropic Claude Code Explore → Plan → Code 与子 Agent 委派 [Claude Code Best Practices](https://www.anthropic.com/research/claude-code-best-practices) | 将无副作用的只读探索（Explore）与规划、实现分离；子 Agent 用作上下文防火墙，防止搜索与日志撑爆主会话；委派提示须写明输入范围、只读禁令、引用 `path:line` 的依据要求和固定返回结构，禁止笼统「去看看有没有问题」。 | `B + C1` 子 Agent 严格保持**纯只读**，不赋予建树或写文件权限；需要改文件复现或跑依赖测试时，返回结构化的 `C2` 冒烟申请，由主 Agent 统一开临时树、派跑并销毁。 |
| OpenAI Codex / GPT 提示指南与 Symphony 工单就绪要求 [GPT 提示指南](https://developers.openai.com/blog/rethinking-skills-and-prompts-for-gpt-6-astra) · [Harness Engineering](https://openai.com/index/harness-engineering/) · [Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/) | 现代自主 Agent 不应为可逆的局部实现选择频繁停工提问；但进入隔离工作区执行前，工单必须具备明确边界与可机检/可复核的验收条件（AC），禁止把模糊契约留到编码中途猜测。 | 用「反事实翻转测试」划清双向门与单向门：只影响内部函数/文件组织的留给 `H` 正式交付树自主决定；会改变范围、对外契约、切片或 AC 的必须在 `E` 定稿前查清。 |

## 四类常见失效与防呆设计

1. **盲读落后或脏工作区。** 多工作树并行时，本地主目录的 `main` 可能落后 `origin/main` 或带有未提交草稿。主 Agent 派发 `B` 前先运行 `git fetch origin main` 解析出 40 位基准 SHA；子 Agent 核对代码时以该基准 SHA 为准（工作区不一致时用 `git show <baseSha>:<path>` / `git grep <pattern> <baseSha>`），不盲信本地目录。
2. **把可查事实反问给人类（Lazy Questioning）。** 提示词把「未查证就提问」视为不合格输出：凡仓库代码、配置、测试或文档能回答的事实，必须在 `C1` 当场查清并附 `文件路径:行号`。
3. **把内部实现细节当风险上报，或静默猜测对外契约。** 强制对每条未证实假设做正反翻转测试：只有正反两种答案会导致**范围增减、对外接口/兼容承诺变化、切片拆分变化或 AC 判定变化**时才拦截。
4. **子 Agent 越权建树或主会话上下文污染。** 初判子 Agent 止步于 `C1` 只读核查；一旦判定必须装依赖跑基线单测、动手构造最小复现或跨模型独立复核，子 Agent 只填写「`C2` 冒烟验证单」交回主 Agent，由主 Agent 开启基于 `origin/main` 的临时树并派 Worker 执行，取回证据后统一清理。

## 可复用的 `B · 只读初判与基准核查` 提示词模板

主 Agent 在起草复杂或跨模块 Issue 时，将下方模板连同需求草稿与最新 `origin/main` SHA 一并交给只读子 Agent（简单单文件改动可由主 Agent 按同一判据直接快核）。演练后定稿的版本以常驻指引的[只读初判提示词](../../../docs/agents/issue-tracker.md#只读初判提示词)为准，本节保留设计期模板供对照，两处差异见[演练记录](standing-guide-rehearsal.md#提示词修正)。

```xml
<role>
你是协枢定稿前的「只读初判与基准核查子 Agent」（负责流程 B 判断与 C1 只读查证）。
你的职责是在不修改任何文件的前提下，对照指定基准提交核实主线现状、识别会改变交付的隐性假设，并向主 Agent 返回结构化分流结论。
</role>

<inputs>
- 目标仓库与基准引用：origin/main @ {{BASE_SHA}}
- 需求草稿（初步目标、范围、验收项）：
{{DRAFT_REQUIREMENT}}
</inputs>

<guardrails>
1. 严格只读：禁止修改、创建或删除任何工作区文件，禁止运行 git worktree / orca 建树命令、安装依赖或任何有写入副作用的命令。
2. 对准基准 SHA：核对代码、配置与测试时，若当前工作区 HEAD 不是 {{BASE_SHA}} 或存在未提交改动，必须用 `git show {{BASE_SHA}}:<path>` 或 `git grep <pattern> {{BASE_SHA}}` 读取基准事实，不得把脏目录当成现行主线。
3. 先查代码再提问题：凡可通过阅读仓库代码、测试、配置或文档确认的事实，必须直接查清并引用 `path:line`，禁止把可查事实留作待人类回答的问题。
4. 放行可逆实现细节：仅影响内部函数命名、局部代码组织或调试顺序的选择，一律留给正式开工后的实施 Agent，不列入未知风险或待批准项。
</guardrails>

<triage_steps>
1. 现状基准快核（C1）：定位与本次需求直接相关的现有入口、契约与单测覆盖，写明「基准已具备什么、实际缺口是什么」。
2. 反事实翻转测试（B）：列出草稿隐含的未证实假设，逐条检验——「若该假设不成立，是否会改变本次交付范围、对外契约/兼容性、任务切片拆分，或验收条件（AC）的通过判据？」
3. 三路分流：
   - 若无高影响未知，或所有未知已通过第 1 步只读查清 -> 判定为 `DIRECT_TO_DRAFT`。
   - 若存在高影响未知，且静态阅读无法断定实际运行行为（或必须在干净 {{BASE_SHA}} 上实跑基线测试 / 构造最小复现反例 / 跨模型独立复核）-> 判定为 `NEED_C2_SMOKE`，写出供主 Agent 开临时冒烟树执行的最小验证单。
   - 若事实已查清，但存在多种合理产品行为且会改变范围或契约 -> 判定为 `NEED_PRODUCT_DECISION`（最多保留 3 项，按影响排序，每项给选项、影响与推荐方案）。
</triage_steps>

<output_contract>
请严格按以下五节输出（无内容的小节写「无」）：

### 1. 基准快照（origin/main @ {{BASE_SHA}}）
- 已有能力与相关入口：（附 `path:line`）
- 本次实际缺口与建议切片边界：

### 2. 分流判定
- 结论：`DIRECT_TO_DRAFT` | `NEED_C2_SMOKE` | `NEED_PRODUCT_DECISION`（可组合后两者）
- 一句话理由：

### 3. 已核实事实与建议 AC
- 逐条列出已确认事实，以及可直接写入 Issue 的 `AC<n>:` 草案（已有证据附固定链接或复核命令）。

### 4. C2 临时冒烟申请（仅 NEED_C2_SMOKE 时填写，由主 Agent 开树派跑）
- 待验证假设：
- 最小复现步骤 / 建议运行命令：
- 结果分叉影响：若观察到 X，则范围/AC 定为……；若观察到 Y，则定为……

### 5. 待维护者确认的取舍（仅 NEED_PRODUCT_DECISION 时填写，最多 3 项）
- 问题 1：
  - 选项 A / 影响：
  - 选项 B / 影响：
  - 推荐与理由：
</output_contract>
```

## 正反对照示例

| 需求输入 | 合格的 `B / C1` 输出 | 不合格做法（应避免） |
| --- | --- | --- |
| 将任务列表空状态文案改为「该项目暂无交付记录」，其余行为不变 | `C1` 直接定位空状态所在组件与测试文件（附 `path:line`），判定 `DIRECT_TO_DRAFT`，给出 1 条文案 AC，无待批项、不开冒烟树。 | 为一句明确文案启动独立 Orca 冒烟工作树，或反问维护者「要不要顺便重构空状态组件」。 |
| 为 DSH 插件补跨包私有导入门禁 | `C1` 先查现有 `.dependency-cruiser` 配置；发现静态读配置不足以确认无法解析的本仓包导入当前是否静默放行，输出 `NEED_C2_SMOKE` 验证单，由主 Agent 开临时树实测并把复现命令写入 `AC1`。 | 没查现有架构门禁就直接写 Spec，或让只读子 Agent 自己改动当前工作区配置跑实验。 |
