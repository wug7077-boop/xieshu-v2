# Issue tracker: GitHub

协枢 V2 的 Spec、任务票和依赖由 `wug7077-boop/xieshu-v2` 的 GitHub Issues 持有。项目维护者变更 tracker 或工单关系的用法时更新本页。

**PRs as a request surface: no.**

## 发布、读取和关联工单

- 创建前核对目标仓库。在任意工作树运行 `gh` 时用 `--repo wug7077-boop/xieshu-v2` 指定本仓。发布用 `gh issue create --title <标题> --body-file <正文文件>`。
- 读取用 `gh issue view <编号> --json number,title,body,labels,comments,state,url`。列表用 `gh issue list`，按状态和[分诊标签](triage-labels.md)筛选。
- 需要独立跟踪的任务用 GitHub 子工单（`gh issue edit <父编号> --add-sub-issue <子编号>`）；确有先后依赖时用 `--add-blocked-by <阻塞编号>`，开工前核对阻塞状态。
- 分诊结论用 `gh issue comment <编号> --body-file <正文文件>` 留在原工单，标签用 `gh issue edit` 应用，由维护者关闭明确拒绝的工单。
- 用 Wayfinder 时，地图为带 `wayfinder:map` 标签的父工单，决策票为子工单；决策正文写子工单，父工单保存计划和已定事项简短链接。

## 定稿前核查

定稿时说清目标、交付边界和可验证的验收条件。核查结论须能追溯到 `origin/main` 的完整基准 SHA，说明已有能力、实际缺口，以及会改变范围、契约或验收的未知与反例。Agent 在授权范围内自主选择核查顺序、工具和分工，信息充分时可直接成稿。

可查事实由 Agent 核实。影响交付边界的产品取舍由维护者决定。正式发布 Issue 需维护者批准草稿。取证和隔离要求见[定稿前核查](../how-to/issue-pre-finalization.md)。

### 修订、定稿与首次开工核对

以下子命令均以 `npm run project --` 为前缀：

1. 更新 GitHub Issue 后运行 `issue-preview <owner/repo> <编号>`，确认解析为 `ready` 后交维护者审阅（独立方案随卡固定提交、路径和 blob）。
2. 维护者运行 `issue-approve <owner/repo> <编号> "$reviewed_revision" "$decision_id"` 批准审阅过的 `card.revision`；重试沿用同一决定 ID，批准新版使用新 ID。回读当前决定用 `issue-readback <owner/repo> <编号>`。
3. 启用修订核对的仓库在登记前若与获批版本有差异或字段解析失败，运行 `issue-diff <owner/repo> <编号>` 查看差异并回到预览重审；已取得预留的任务继续沿原始输入办理。

按仓启用方法见[单 PR 自动交付指南](../how-to/delivery-cli.md#从已有-github-issue-开工)。PR 合并另按仓库、PR 和完整候选 SHA 批准。

需要受管调查时可用 `xieshu clarification start`。操作员批准整版预览后，调查者在独立 Orca 树按固定版本和获批权限查证。默认只读，宿主权限实跑须明确获批。调查、工单定稿与开工分别授权，详见[需求澄清操作指南](../how-to/requirement-clarification.md)。

## 交给协枢执行

普通单 PR 始终核对目标、范围和验收条件。启用 `admission.requireApprovedRevision` 时还核对[已批准的工单版本](#修订定稿与首次开工核对)。需要独立跟踪的工作可使用 GitHub 子工单并维护阻塞依赖。

操作员用[现有 Issue 开工入口](../how-to/delivery-cli.md#从已有-github-issue-开工)选择工单。工单状态由 GitHub 持有，交付状态和合并回执从对应 Run 与 PR 回读。单工作树实施取证与停报见[任务卡要求](task-card.md)。

### 启用开工检查时的工单写法

| 内容 | Markdown 标题 |
| --- | --- |
| 目标（必填） | `目标`、`Problem Statement`、`Goal` |
| 范围（必填） | `范围`、`Implementation Decisions`、`Scope` |
| 排除 / 非目标（可选） | `排除`、`排除（…）`、`非目标`、`Out of Scope`、`Excluded` |
| 验收条件（必填） | `验收条件`、`Testing Decisions`、`Acceptance Criteria` |
| 正文短方案（可选） | `方案`、`Solution` |
| 独立方案链接 | `方案文档`、`Design Document` |

- `## 范围` 可用 `### 纳入` 与 `### 排除` 描述预期改动和禁碰边界，内容随 `scope` 写入任务卡。普通单 PR 可跨目录修改关联文件，按实际差异验收。工单中的文件清单不会自动生成路径白名单。
- 明确排除的工作不得扩入本单。路径门禁执行平台保护和控制端配置的 `guardFloor.deny`，工单文字不能替代路径策略。
- 独立的非空「排除 / 非目标」段落会写入任务卡的 `excluded` 字段并透传给实施任务卡、观察者摘要与独立审查简报；未填写时省略该键以兼容既有快照。
- 立项前的主题草稿放 `.scratch/<feature-slug>/`；正式 Issue 需要引用长方案时，从「方案文档」段链接该主题 `spec.md` 的完整提交版本（见[固定目录](../document-governance.md#固定目录)）。
- 建议给每个独立可判定的结果编号，如 `- AC1: …`。验收正文可附证据链接、复核命令与反例。代码块中的示例不产生验收项编号。整段无编号时，审查以 `AC1` 代表全部验收正文。
- 可用 `issue-preview` 核对解析结果。普通单 PR 的内容检查始终生效。[项目准入配置](../how-to/project-onboarding.md#预览和核对工单准入)
