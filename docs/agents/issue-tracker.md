# Issue tracker: GitHub

协枢 V2 的 Spec、任务票和依赖由 `wug7077-boop/xieshu-v2` 的 GitHub Issues 持有。项目维护者变更 tracker 或工单关系的用法时更新本页。

**PRs as a request surface: no.**

## 发布、读取和关联工单

- 创建前核对目标仓库。在任意工作树运行 `gh` 时用 `--repo wug7077-boop/xieshu-v2` 指定本仓。发布用 `gh issue create --title <标题> --body-file <正文文件>`。
- 读取用 `gh issue view <编号> --json number,title,body,labels,comments,state,url`。工单列表用 `gh issue list`，按状态和[分诊标签](triage-labels.md)筛选。
- 需要独立跟踪的任务用 GitHub 子工单，通过 `gh issue edit <父编号> --add-sub-issue <子编号>` 关联。确有先后依赖时，用 `gh issue edit <子编号> --add-blocked-by <阻塞编号>` 记录。开工前核对阻塞工单的状态。
- 分诊结论用 `gh issue comment <编号> --body-file <正文文件>` 留在原工单。标签用 `gh issue edit` 应用。由维护者关闭明确拒绝的工单。
- 用 Wayfinder 时，地图是一张带 `wayfinder:map` 标签的父工单，决策票作为子工单。决策正文写在子工单，父工单保存计划和已定事项的简短链接。按阻塞关系核对可开始的决策票。

## 交给协枢执行

正式方案须使用 Matt Pocock 的 `/to-spec` 发布需求和验收条件。方案确认后，须用 `$mattpocock-skills:implement-spec` 推进实现、测试与评审。`/to-tickets` 发布需要独立跟踪的子工单。同一工单内的并行切片由执行计划记录。

操作员用[现有 Issue 开工入口](../../README.md#从已有-github-issue-开工)选择工单。Orca 任务卡引用工单号或链接，记录执行范围和会话。工单状态由 GitHub 持有，交付状态和合并回执从对应 Workflow 与 PR 回读。

Issue 定稿前的按需查证与候选逐项验收在 [#65 单工作树试点](https://github.com/wug7077-boop/xieshu-v2/issues/65) 验证。目标路径与通过条件见[流程清单](../reference/product-flows.md#待开发的流程产品债)。

### 启用开工检查时的工单写法

| 内容 | Markdown 标题 |
| --- | --- |
| 目标 | `目标`、`Problem Statement`、`Goal` |
| 范围 | `范围`、`Implementation Decisions`、`Scope` |
| 验收条件 | `验收条件`、`Testing Decisions`、`Acceptance Criteria` |
| 正文短方案 | `方案`、`Solution` |
| 独立方案链接 | `方案文档`、`Design Document` |

前三项必填。同一工单有两个切片时，为分配给切片的验收项加编号。立项前的主题草稿放 `.scratch/<feature-slug>/`。正式 Issue 需要引用长方案时，从「方案文档」段链接该主题 `spec.md` 的完整提交版本。[主题结构](../document-governance.md#固定目录)登记时核对文件可读并记录工单版本、提交、路径和文件 SHA。执行范围与允许路径继续由可信项目清单和操作员确认的切片计划决定。
