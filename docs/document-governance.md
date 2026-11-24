# 资料落点与维护规则

本页规定协枢 V2 的任务资料、知识、进度与证据各由哪里维护。资料职责或路径调整时，同步更新本表和受影响的查阅入口。

| 要查什么 | 主落点 | 什么时候写 |
| --- | --- | --- |
| 需求、验收和任务依赖 | [GitHub Issue](agents/issue-tracker.md) | 工单记录需求，独立跟踪的任务用子工单。Orca 任务卡引用工单，记录具体执行。 |
| 用法、稳定架构和插件边界 | [README](../README.md)、[架构](reference/architecture.md)、[DSH 插件约定](reference/dsh-plugins.md) | 使用方式、职责或约束改变时，随对应改动更新。现行行为以当前代码和对应版本的证据为准。 |
| 术语和长期决策 | `GLOSSARY.md`、`docs/adr/` | 出现需要统一的术语时补定义。重要取舍正式确认后按 [ADR 维护约定](agents/domain.md#adr-维护)记录，链接相关工单或研究。 |
| 独立方案、调研及明确拒绝的提案 | `docs/explanation/design/`、`docs/explanation/research/`、`.out-of-scope/` | 方案由工单链接完整提交。调研记问题、结论和来源。明确拒绝的功能按概念归档，附原工单、理由及重议条件。 |
| 当前进度和验收基线 | [实施进度](other/progress.md) | 阶段变化时更新当前进度。验收后追加结论及原始证据链接，保留历史验收。 |
| 场景覆盖和流程债 | [产品流程清单](reference/product-flows.md) | 维护[场景和待开发项登记](reference/product-flows.json)，依据试验归档生成 Markdown。 |
| 已结档的提案和试点 | [历史](history/) | 结档时保留当时的版本、结论和证据，注明现行入口。 |
| 运行与交付证据 | GitHub、Temporal、试验归档和本地 `.xieshu/reports/` | 由对应动作生成，按[工作台入口](../README.md#试验可视化工作台)回读。 |

## 维护规则

- 先查主落点，再更新已有记录。其他文档需要同一事实时，写简短摘要并链接主记录。按实际资料创建文件。
- 受管项目采用下方固定目录。既有资料迁入对应路径，无法归入其他目录的文档迁入 `docs/other/`。

### 文档用途

新增或实质改写文档时，在开头说明它回答什么问题。教程带读者完成一次学习目标，操作指南给出完成具体工作的步骤，参考说明列出接口或约束，解释说明设计的原因。实施进度按当前基线和历史验收维护。 [Diátaxis](https://diataxis.fr/)

### 证据引用

长期规则、决策和验收摘要用 Markdown 随仓库版本维护。GitHub、Temporal 和试验归档保存原始记录。验收摘要应能定位到仓库、完整候选 SHA，以及相关 PR、试验轮次或 Run ID。有具体判断事件时附事件号。确认合并时附合并回执或合并提交。各层文档引用同一份原件。长期回读优先使用固定到提交的归档链接，工作台链接用于定位场景和事件。 [GitHub 固定版本链接](https://docs.github.com/en/repositories/working-with-files/using-files/getting-permanent-links-to-files)

## 固定目录

- AGENTS.md · Agent 入口
- README.md · 项目目标、边界与用法
- GLOSSARY.md · 领域术语
- .out-of-scope · 明确拒绝的提案
- docs/agents · 技能与交付规则
- docs/agents/issue-tracker.md · 工单、方案与 Matt 技能
- docs/agents/task-card.md · 任务卡要求
- docs/agents/triage-labels.md · 分诊标签
- docs/agents/domain.md · 术语与 ADR 约定
- docs/adr · 长期决策
- docs/tutorials · 教程
- docs/how-to · 操作指南
- docs/reference · 接口、约束与登记
- docs/explanation · 解释与设计取舍
- docs/explanation/design · 独立方案
- docs/explanation/research · 跨任务调研
- docs/history · 历史归档
- docs/other · 其他文档
- .github/ISSUE_TEMPLATE · GitHub Issue 模板
- .scratch · 本地 tracker

每个项目使用一个 tracker。GitHub 项目把方案、任务票和 Wayfinder 地图存入 Issue；本地 Markdown 项目把任务资料随仓库提交到 .scratch/。

固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。

先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的 Temporal Run 和事件号。生成文件与生成命令一起迁移。
