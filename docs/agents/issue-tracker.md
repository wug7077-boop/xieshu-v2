# Issue tracker: GitHub

协枢 V2 的 Spec、任务票和依赖由 `wug7077-boop/xieshu-v2` 的 GitHub Issues 持有。项目维护者变更 tracker 或工单关系的用法时更新本页。

**PRs as a request surface: no.**

## 发布、读取和关联工单

- 创建前核对目标仓库。在任意工作树运行 `gh` 时用 `--repo wug7077-boop/xieshu-v2` 指定本仓。发布用 `gh issue create --title <标题> --body-file <正文文件>`。
- 读取用 `gh issue view <编号> --json number,title,body,labels,comments,state,url`。工单列表用 `gh issue list`，按状态和[分诊标签](triage-labels.md)筛选。
- 需要独立跟踪的任务用 GitHub 子工单，通过 `gh issue edit <父编号> --add-sub-issue <子编号>` 关联。确有先后依赖时，用 `gh issue edit <子编号> --add-blocked-by <阻塞编号>` 记录。开工前核对阻塞工单的状态。
- 分诊结论用 `gh issue comment <编号> --body-file <正文文件>` 留在原工单。标签用 `gh issue edit` 应用。由维护者关闭明确拒绝的工单。
- 用 Wayfinder 时，地图是一张带 `wayfinder:map` 标签的父工单，决策票作为子工单。决策正文写在子工单，父工单保存计划和已定事项的简短链接。按阻塞关系核对可开始的决策票。

## 定稿前核查

定稿要查清两件事：现行主线已有哪些能力，哪些未知会改变交付范围、契约、切片或验收。只影响内部实现的细节留给开工后的执行者。

1. **对齐基准。** 主 Agent 运行 `git fetch origin main`，记下 `origin/main` 的 40 位 SHA，之后的核对都以该提交为准。
2. **初判。** 单文件且改法明确的需求，主 Agent 直接核对目标文件后成稿。跨模块、需要切片或现状不明的需求，把需求草稿和基准 SHA 交给只读子 Agent，使用[只读初判提示词](#只读初判提示词)。
3. **查证。** 读代码、测试、配置或文档能确认的事实，由子 Agent 当场查清并附 `路径:行号`，不反问维护者。需要实跑基线测试、改代码构造最小复现或跨模型独立复核时，子 Agent 只交回冒烟验证单，由主 Agent 按[临时冒烟树](#临时冒烟树)取证。
4. **批准。** 主 Agent 核对结论，把已定范围、切片和验收项整理成 Issue 草稿，按[定稿简报](#定稿简报)交给维护者。维护者批准后再发布正式 Issue。

### 修订、定稿与首次开工核对

主 Agent 完成 B–E 核查并更新 GitHub Issue 后，在可信控制端运行 `npm run project -- issue-preview owner/repo 18`，把完整卡片交给维护者审阅。独立方案随卡固定提交、路径和 blob。

1. 维护者用 `issue-approve owner/repo 18 "$reviewed_revision" "$decision_id"` 批准刚审阅的 `card.revision`。此处及下文的项目子命令均加前缀 `npm run project --`。控制端重读 Issue；若版本已变，回到预览。
2. 用 `issue-readback owner/repo 18` 回读当前决定的来源、时间、版本和任务卡。重试沿用同一决定 ID；再次批准新版时使用新 ID。
3. 对已启用核对的仓库，操作员取得单树开工授权后发起登记。若当前卡与批准卡有差异，用 `issue-diff owner/repo 18` 核对两个版本及具体字段（如 `acceptanceItems.AC1`），再交维护者重新定稿。若工单已读回但缺少验收段等必填内容，诊断会列出获批与当前版本、解析失败原因和已确认的字段变化。先修复正文，重新预览为 `ready` 后再批准审阅过的新版本。已取得预留的任务继续使用原始输入。

按仓启用方法见[从已有 Issue 开工](../../README.md#单-pr-自动交付)。双切片遵循项目的通用工单准入策略。PR 合并另按仓库、PR 和完整候选 SHA 批准。

需求中的事实依赖型未知可使用仓级 `requirement-clarification`：A 保存并回读整版草稿，操作员在当前管控入口核对 `preview` 并批准调查，A→B 在独立 Orca 树只读调查。可复用现有树，也可按需创建临时树。完整字段、恢复及资料归属见[需求澄清操作指南](../how-to/requirement-clarification.md)。它不替代旧 A→D/EF/O 流程或工单定稿与开工批准。

### 只读初判提示词

`B · 只读初判子 Agent` 负责判断哪些未知会改变交付，并在只读范围内查清现状。把 `<仓库路径>`、`{{BASE_SHA}}` 和 `{{DRAFT_REQUIREMENT}}` 替换成仓库路径、基准 SHA 和需求草稿，再交给只读子 Agent。

```xml
<role>
你是协枢定稿前的「只读初判与基准核查子 Agent」，负责流程 B 判断与 C1 只读查证。对照指定基准提交核实主线现状，找出会改变交付的隐性假设，向主 Agent 返回结构化结论。
</role>

<inputs>
- 目标仓库与基准：<仓库路径> 的 origin/main @ {{BASE_SHA}}
- 需求草稿（初步目标、范围和验收项）：
{{DRAFT_REQUIREMENT}}
</inputs>

<guardrails>
1. 严格只读。不修改、创建或删除文件，不运行 git worktree、orca 建树或安装依赖，不运行测试、基线检查或复现步骤。
2. 对准基准 SHA。工作区 HEAD 不是 {{BASE_SHA}} 或有未提交改动时，用 `git show {{BASE_SHA}}:<path>` 和 `git grep <pattern> {{BASE_SHA}}` 读取基准事实，不把当前目录当作主线。
3. 先查代码再提问题。读仓库代码、测试、配置或文档能确认的事实，当场查清并引用 `path:line`，不留给维护者回答。
4. 放行可逆的实现细节。只影响内部函数命名、局部代码组织或调试顺序的选择，留给开工后的实施 Agent，不列为未知或待批准项。
</guardrails>

<triage_steps>
1. 现状快核（C1）：定位与需求直接相关的入口、契约和单测，写明基准已具备什么、实际缺口是什么。
2. 反事实翻转（B）：列出草稿隐含的未证实假设，逐条判断假设不成立时，交付范围、对外契约或兼容性、切片拆分、验收项判据是否会改变。
3. 分流：
   - 没有高影响未知，或未知都已只读查清：`DIRECT_TO_DRAFT`。查清指读到了事实本身，如配置内容、默认选项取值或导入关系。
   - 由事实推演工具或依赖包的运行结果不算查清。验收项的写法依赖这类结果，仓库里又没有固定提交的实测归档时：`NEED_C2_SMOKE`，只交回冒烟验证单，不自行实跑。
   - 事实已查清，但有会改变范围或契约的产品行为选择：`NEED_PRODUCT_DECISION`，最多 3 项，按影响排序。
</triage_steps>

<output_contract>
按以下五节输出，没有内容的小节写「无」。

### 1. 基准快照（origin/main @ {{BASE_SHA}}）
- 已有能力与相关入口：（附 `path:line`）
- 实际缺口与建议的切片边界：

### 2. 分流判定
- 结论：`DIRECT_TO_DRAFT` | `NEED_C2_SMOKE` | `NEED_PRODUCT_DECISION`（后两者可同时出现）
- 理由：

### 3. 已核实事实与 Issue 草稿
- 已确认事实：（附 `path:line`）
- Issue 草稿：目标、范围和逐条 `AC<n>:` 验收项。验收项只列需求会改变的可判定结果，一条能覆盖的不拆。已有证据的验收项在同一行附固定链接或复核命令。

### 4. C2 冒烟验证单（仅 NEED_C2_SMOKE）
- 待验证假设：
- 最小复现步骤与命令：
- 结果分叉：观察到 X 时范围或验收项定为……，观察到 Y 时定为……
- 所需的基线测试、依赖或样本：

### 5. 待维护者确认的取舍（仅 NEED_PRODUCT_DECISION，最多 3 项）
- 问题：
  - 选项 A 与影响：
  - 选项 B 与影响：
  - 推荐与理由：
</output_contract>
```

### 临时冒烟树

子 Agent 判定需要实跑后，只交回冒烟验证单：待验证假设、最小复现步骤与命令、不同结果对范围和验收项的影响、所需的基线测试或依赖。其余步骤由主 Agent 办理：

1. 基于 `origin/main` 开启隔离的临时树，例如 `git worktree add --detach /tmp/<主题>-smoke <基准 SHA>`。目录或分支名用 `<主题>-smoke`，不使用 `xieshu/issue-<N>-...`，工作树说明不挂 `xieshu-issue-intake` 标记，以免与正式交付树混淆。
2. 派 Worker 或绑定该树的执行子 Agent 按验证单取证，取回结果和反例。原始输出先落在临时树之外。
3. 对照验证单的结果分叉逐条判定假设是否成立，把结论、复核命令和关键输出写入主题草稿的 `research/`，随完整提交固定，供维护者核对。
4. 销毁临时树，并确认 `git worktree list` 中已没有该树。临时树里的代码不推 PR、不合入。

### 定稿简报

简报让维护者只看结果、依据和待批准事项。需要实跑的核查按下例写；只读查清的省略命令一行。

```text
结论：可以定稿。范围是……，切片……，验收项 N 条；另有 N 项取舍待批准。
实际结果：在 <基准 SHA> 上执行……，退出状态……，关键输出……。
判断依据：假设 A 成立、假设 B 被推翻，因此验收项定为……。
待批准事项（最多 3 项，按影响排序）：
1. 问题……
   - 选项 A 与影响……
   - 选项 B 与影响……
   - 推荐……，理由……
```

## 交给协枢执行

正式方案须使用 Matt Pocock 的 `/to-spec` 发布需求和验收条件。方案确认后，须用 `$mattpocock-skills:implement-spec` 推进实现、测试与评审。`/to-tickets` 发布需要独立跟踪的子工单。同一工单内的并行切片由执行计划记录。

操作员用[现有 Issue 开工入口](../../README.md#从已有-github-issue-开工)选择工单。Orca 任务卡引用工单号或链接，记录执行范围和会话。工单状态由 GitHub 持有，交付状态和合并回执从对应 Workflow 与 PR 回读。

正式单工作树的实施者可自行安排复现、实现和验证，按同一候选完整 SHA 回报逐项证据。定稿依据互相冲突时，主 Agent 按原定稿入口带证据重审。见[单工作树任务卡约定](task-card.md)和[#65 单工作树试点](https://github.com/wug7077-boop/xieshu-v2/issues/65)。

### 启用开工检查时的工单写法

| 内容 | Markdown 标题 |
| --- | --- |
| 目标 | `目标`、`Problem Statement`、`Goal` |
| 范围 | `范围`、`Implementation Decisions`、`Scope` |
| 验收条件 | `验收条件`、`Testing Decisions`、`Acceptance Criteria` |
| 正文短方案 | `方案`、`Solution` |
| 独立方案链接 | `方案文档`、`Design Document` |

前三项必填。同一工单有两个切片时，为分配给切片的验收项加编号。立项前的主题草稿放 `.scratch/<feature-slug>/`。正式 Issue 需要引用长方案时，从「方案文档」段链接该主题 `spec.md` 的完整提交版本。[主题结构](../document-governance.md#固定目录)登记时核对文件可读并记录工单版本、提交、路径和文件 SHA。执行范围与允许路径继续由可信项目清单和操作员确认的切片计划决定。

验收项写成 `- AC1: …` 这样的单行。需要随任务卡交给执行者的证据链接或复核命令写在同一行：单工作树简报带上整段验收条件，双切片简报只带分配到的那一行，续行会丢失。

需要对单树与双切片统一启用通用格式检查时，先用 `npm run project -- issue-preview <owner/repo> <编号>` 确认 `ready`，再由操作员用 `npm run project -- issue-policy <owner/repo> required` 开启准入。启用后新登记在建树和派发前固定工单版本与独立方案；已登记的任务沿原快照续办。
