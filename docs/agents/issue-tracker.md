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

定稿只查清两件事：现行主线已有哪些能力，哪些未知会改变交付范围、契约、切片或验收；只影响内部实现的细节留给开工后的执行者。

1. **对齐基准**：主 Agent 运行 `git fetch origin main` 并固定 `origin/main` 的 40 位 SHA，后续核对均以该提交为准。
2. **初判与查证**：单文件且改法明确的需求由主 Agent 直接核对成稿；跨模块、需切片或现状不明的需求交给只读子 Agent，使用[只读初判提示词与冒烟流程](../how-to/issue-pre-finalization.md#只读初判提示词)。读代码、测试、配置或文档能确认的事实须当场查清并附 `路径:行号`，不反问维护者；确需实跑基线或最小复现时，仅交回冒烟验证单，由主 Agent 按[临时冒烟树](../how-to/issue-pre-finalization.md#临时冒烟树)取证。
3. **批准**：主 Agent 整理 Issue 草稿，按[定稿简报](../how-to/issue-pre-finalization.md#定稿简报)交维护者批准后再发布正式 Issue。

### 修订、定稿与首次开工核对

以下子命令均以 `npm run project --` 为前缀：

1. 更新 GitHub Issue 后运行 `issue-preview <owner/repo> <编号>`，确认解析为 `ready` 后交维护者审阅（独立方案随卡固定提交、路径和 blob）。
2. 维护者可运行 `issue-approve <owner/repo> <编号> "$reviewed_revision" "$decision_id"` 批准审阅过的 `card.revision`（`source.type` 为 `project-cli`），或在工作台「项目接入」页的「工单定稿」区审阅 `ready` 预览后点击批准（经 4330 `POST /v1/projects/issue-approval` 写入，`source.type` 为 `workbench` 并记录批准人，同时按 `issueTaskId` 显式推进对应任务对话的 `thread.finalization`）。重试沿用同一决定 ID，批准新版使用新 ID；回读当前决定用 `issue-readback <owner/repo> <编号>`。
3. 启用修订核对的仓库在登记前若与获批版本有差异或字段解析失败，运行 `issue-diff <owner/repo> <编号>` 查看差异并回到预览重审；已取得预留的任务继续沿原始输入办理。

按仓启用方法见[单 PR 自动交付指南](../how-to/delivery-cli.md#从已有-github-issue-开工)。双切片遵循项目通用工单准入策略；PR 合并另按仓库、PR 和完整候选 SHA 批准。

事实依赖型未知可使用仓级 `requirement-clarification`（A 保存并回读草稿，操作员核对 `preview` 并批准，A→B 在独立 Orca 树只读调查），完整流程见[需求澄清操作指南](../how-to/requirement-clarification.md)。它不替代旧 A→D/EF/O 流程或工单定稿与开工批准。

## 交给协枢执行

正式需求经上述需求澄清与定稿前核查确认后，发布到 GitHub Issue 并按[修订、定稿与首次开工核对](#修订定稿与首次开工核对)完成预览与批准，再交由协枢单 PR 自动交付流程办理实现、测试、评审、PR 与合并。需要独立跟踪的拆分工作可使用 GitHub 子工单并维护阻塞依赖（大改动可按需选用外部拆单规程）；同一工单内的并行切片由执行计划记录。

操作员用[现有 Issue 开工入口](../how-to/delivery-cli.md#从已有-github-issue-开工)选择工单。工单状态由 GitHub 持有，交付状态和合并回执从对应 Workflow 与 PR 回读。单工作树实施取证与停报见[任务卡要求](task-card.md)和[#65 单工作树试点](https://github.com/wug7077-boop/xieshu-v2/issues/65)。

### 启用开工检查时的工单写法

| 内容 | Markdown 标题 |
| --- | --- |
| 目标（必填） | `目标`、`Problem Statement`、`Goal` |
| 范围（必填） | `范围`、`Implementation Decisions`、`Scope` |
| 排除 / 非目标（可选） | `排除`、`排除（…）`、`非目标`、`Out of Scope`、`Excluded` |
| 验收条件（必填） | `验收条件`、`Testing Decisions`、`Acceptance Criteria` |
| 正文短方案 | `方案`、`Solution` |
| 独立方案链接 | `方案文档`、`Design Document` |

- 在 `## 范围` 下保留 `### 纳入` 与 `### 排除`，两节内容随 `scope` 写入任务卡。`### 纳入` 按工单选一档。
  - **硬允许**用于并行切片、窄热修和纯文档任务，逐个列出 `strict` 白名单中的文件。
  - **预期范围**用于常规工单，列出模块目录与主要文件。同模块内合理的拆分与补测试不算越界。
- `### 排除` 写明硬性禁碰边界。路径禁区对应 `guardFloor.deny` 或敏感路径规则，生效策略由可信控制端配置和操作员确认的切片计划固定。
- 独立的非空「排除 / 非目标」段落会写入任务卡的 `excluded` 字段并透传给实施任务卡、观察者摘要与独立审查简报；未填写时省略该键以兼容既有快照。
- 立项前的主题草稿放 `.scratch/<feature-slug>/`；正式 Issue 需要引用长方案时，从「方案文档」段链接该主题 `spec.md` 的完整提交版本（见[固定目录](../document-governance.md#固定目录)）。
- 验收项写成 `- AC1: …` 单行；需随任务卡交给执行者的证据链接或复核命令须写在同一行（双切片简报只带分配到的单行，续行会丢失）。
- 开启通用格式准入前先跑 `npm run project -- issue-preview <owner/repo> <编号>` 校验为 `ready`，再由操作员运行 `npm run project -- issue-policy <owner/repo> required`；启用后仅约束新登记，已登记任务沿原快照续办。
