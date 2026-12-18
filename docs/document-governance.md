# 资料落点与维护规则

本页规定协枢 V2 的任务资料、知识、进度与证据各由哪里维护。资料职责或路径调整时，同步更新本表和受影响的查阅入口。

| 要查什么 | 主落点 | 什么时候写 |
| --- | --- | --- |
| 需求、验收和任务依赖 | [GitHub Issue](agents/issue-tracker.md) | 工单记录需求，独立跟踪的任务用子工单。Orca 任务卡引用工单，记录具体执行。 |
| 用法、稳定架构和插件边界 | [README](../README.md)、[架构](reference/architecture.md)、[DSH 插件约定](reference/dsh-plugins.md) | 使用方式、职责或约束改变时，随对应改动更新。现行行为以当前代码和对应版本的证据为准。 |
| 术语和长期决策 | `GLOSSARY.md`、`docs/adr/` | 出现需要统一的术语时补定义。重要取舍正式确认后按 [ADR 维护约定](agents/domain.md#adr-维护)记录，链接相关工单或研究。 |
| 主题草稿、方案与配套材料 | `.scratch/<feature-slug>/` | 从 `spec.md` 进入。专题调研放 `research/`，详细设计按需放 `design.md`。使用 GitHub tracker 时，按需固定长方案供工单引用。 |
| 跨任务说明与调研、明确拒绝的提案 | `docs/explanation/`、`.out-of-scope/` | 跨任务资料按原落点维护。明确拒绝的功能按概念归档，附决定、理由及重议条件。 |
| 当前进度和验收基线 | 对应 GitHub Issue、PR 或任务对话回执 | 里程碑验收后将提交、检查与原始证据链接留在对应工单、PR 或回执，不再维护 `docs/other/progress.md`。 |
| 场景覆盖和流程债 | [产品流程清单](reference/product-flows.md) | 维护[场景和待开发项登记](reference/product-flows.json)，依据试验归档生成 Markdown。 |
| 平台与流程技术债 | [技术债登记](reference/technical-debt.md) | 确认暂缓排期的平台/流程技术债时登记，附实证出处、代码落点并链接主追踪 GitHub Issue。 |
| 已结档的提案和试点 | [历史](history/) | 包括[历版流程图](history/协枢流程图发展/)。仅供追溯，执行依据见[任务卡](agents/task-card.md)和[交付架构](reference/architecture-delivery-flow.md)。 |
| 运行与交付证据 | GitHub、编排内核、试验归档和本地 `.xieshu/reports/` | 由对应动作生成，按[工作台入口](how-to/workbenches.md#试验可视化工作台)回读。 |

接入项目的改造预览、派工简报和候选复查共用下方规则。接入仓保留项目细则，逐项指明本项目已有资料的实际入口。工作台文档治理台账已收口至统一治理中心（`/xieshu/repo-governance/`）Tab 2。

<!-- xieshu:governance:start -->
## 维护规则

- 先查主落点，再更新已有记录。其他文档需要同一事实时，写简短摘要并链接主记录。按实际资料创建文件。
- 受管项目采用下方固定目录。既有资料迁入对应路径，无法归入其他目录的文档迁入 `docs/other/`。
- 在项目治理页登记已有资料的主落点和更新时机。需求、验收和依赖由项目选定的 tracker 维护。用法、接口和约束随实现更新。术语和已确认的长期取舍分别写入术语表和 ADR。
- 主题材料从 `.scratch/<feature-slug>/spec.md` 进入。跨任务说明与调研归入 `docs/explanation/`。明确拒绝的提案记录理由和重议条件。阶段变化时更新当前进度，里程碑验收时追加结论并链接原始证据。结档资料归入 `docs/history/`，注明现行入口。

### 文档用途

新增或实质改写文档时，在开头说明它回答什么问题。教程带读者完成一次学习目标，操作指南给出完成具体工作的步骤，参考说明列出接口或约束，解释说明设计的原因。实施进度按当前基线和历史验收维护。 [Diátaxis](https://diataxis.fr/)

### 证据引用

长期规则、决策和验收摘要用 Markdown 随仓库版本维护。GitHub、编排内核 和试验归档保存原始记录。验收摘要应能定位到仓库、完整候选 SHA，以及相关 PR、试验轮次或 Run ID。有具体判断事件时附事件号。确认合并时附合并回执或合并提交。各层文档引用同一份原件。长期回读优先使用固定到提交的归档链接，工作台链接用于定位场景和事件。 [GitHub 固定版本链接](https://docs.github.com/en/repositories/working-with-files/using-files/getting-permanent-links-to-files)

### 防膨胀与机械约束

- 常驻入口（`AGENTS.md`、`CLAUDE.md`）保持精简，只保留硬红线、常用命令与专题索引，控制在 8 KB 与 100 行以内。
- 反复出现的 Agent 失败模式优先转化为测试、Lint、架构检查、Hook 或类型约束，不往规则文档末尾堆叠文字。
- 同一事实只在一个主落点维护，其余文档写简短摘要并链接主落点；单篇参考或操作指南尽量控制在 45 KB 以内，严禁逼近文档治理 100 KB 单文件读取上限。

## 固定目录

全景图列出约定落点和本仓示例。其中标记为「例」的文件按接入项目的实际内容选用。标记「按需」的内容在有实际资料时写入。

```text
/
├── AGENTS.md                          Agent 入口，技能三节指向 docs/agents/
├── README.md                          项目目标、边界与用法
├── GLOSSARY.md                        项目术语表，一词一义，按需创建
├── .out-of-scope/                     明确拒绝的提案档案，一概念一文件，按需写入
├── .github/ISSUE_TEMPLATE/            GitHub tracker 的工单模板
├── docs/
│   ├── document-governance.md         全景图与资料维护规则
│   ├── agents/                        Agent 规则与协枢交付约定
│   │   ├── issue-tracker.md           tracker 选择与方案登记方式
│   │   ├── task-card.md               协枢开工简报与执行证据
│   │   ├── triage-labels.md           分诊角色与标签映射
│   │   └── domain.md                  术语与 ADR 布局及维护约定
│   ├── adr/                           长期决策，按需写入 NNNN-主题.md
│   ├── tutorials/                     带读者完成一次学习目标
│   ├── how-to/                        完成具体工作的步骤
│   ├── reference/                     接口、约束与登记表
│   │   ├── architecture.md            例：三层职责与约束
│   │   ├── dsh-plugins.md             例：DSH 插件装配与验收
│   │   └── product-flows.md / .json    例：流程登记，Markdown 由脚本生成
│   ├── explanation/                  原因、设计取舍及跨任务调研
│   │   ├── design/                    既有设计与跨任务设计说明
│   │   └── research/                  跨任务调研
│   ├── history/                      已结档的提案、试点和任务资料
│   └── other/                        其他文档，如当前实施进度
└── .scratch/                         主题草稿，或本地 Markdown tracker
    ├── <feature-slug>/                一个需求或功能
    │   ├── spec.md                    主题入口，记录目标、范围、方案与验收
    │   ├── research/<主题>.md         协枢扩展，记录专题调研与证据
    │   ├── design.md                  协枢扩展，详细设计按需创建
    │   └── issues/NN-<slug>.md        本地实施票，含 Status、Blocked by、Comments
    └── <effort>/                      本地 tracker 的一次 Wayfinder 规划
        ├── map.md                     地图索引，含 Notes、Decisions-so-far、Fog
        └── issues/NN-<slug>.md        决策票，含 Type、Status、Blocked by、Answer
```

每个项目只选一个正式 tracker。主题草稿可以先按 `.scratch/<feature-slug>/` 聚拢，决定实施后在所选 tracker 登记：

- **GitHub tracker。** 经维护者批准，将目标、边界和可验证的验收条件发布到 GitHub Issue。方案按需附上，Agent 在授权范围内自主选择工具、顺序和实现路径。需要引用长方案时，将主题材料提交，并从 Issue 的「方案文档」段链接 `.scratch/<feature-slug>/spec.md` 的完整提交版本。实施票、Wayfinder 地图与决策票在 GitHub 维护。
- **本地 Markdown tracker。** `spec.md`、`issues/` 和 Wayfinder 资料就是正式任务记录，按 tracker 约定随仓库提交。

固定文档目录随改造建立，文档按实际需要写入。已有文档迁到对应固定目录，其余迁入 docs/other/。更新所有可变引用，保留固定提交的历史证据。

先更新资料的主记录，再更新链接。历史结档记录提交、PR、检查及必要的编排 Run 和事件号。生成文件与生成命令一起迁移。
<!-- xieshu:governance:end -->
