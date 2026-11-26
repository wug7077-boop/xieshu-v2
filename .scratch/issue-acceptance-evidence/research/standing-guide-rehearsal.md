# 常驻指引演练记录

本记录回答：常驻指引里的定稿指引、`B · 只读初判子 Agent` 提示词和候选验收约定，经演练后是否成立，证据在哪里，试点工单还剩哪些取舍待批准。规格见 [Spec](../spec.md)，流程位置见[设计](../design.md)，上一轮 `e154201` 冒烟见[研究报告](intake-and-evidence-smoke.md)。

演练基准是 `origin/main` @ `14183dbdee6ed5aa0de2339674c044d421453de9`。原始输出保存在验证主机的 `/tmp/xieshu-65-delivery-logs/`，下文只摘录关键行。演练不产生真实 GitHub 写入，也不触碰本任务的 Temporal：只读子 Agent 和 Worker 是真实子 Agent，`readCandidate`、`issueCard` 用内存夹具，隔离集成在临时 Temporal 服务上运行，外部读写由模拟传输接管。

## 起点核对

| 核对项 | 结果 |
| --- | --- |
| 交付树 | 分支 `xieshu/issue-65-79e460ad11d5e726efa62545`，HEAD 等于实施基准，无未提交改动 |
| 任务卡 | #65 登记 Run `01a21554-13a1-7bd0-b5f8-1d504b444593` 的事件 #1 固定工单版本 `729a9dae…` 与独立方案提交 `14183db…`（blob `67da04a8…`），本会话收到的派发简报与之一致 |
| 原始反例 | 向 `packages/gate-diagnostics/src/index.mjs` 注入包名私有子路径导入（2b）和相对路径导入（2c）后，架构检查均以 0 退出，与研究报告在 `e154201` 的记录一致，见「C2 实测」 |

## AC1 定稿指引

两条路径都按常驻指引的[只读初判提示词](../../../docs/agents/issue-tracker.md#只读初判提示词)执行：主 Agent 先 `git fetch origin main` 记下基准 SHA，把需求草稿和基准 SHA 填进提示词，交给只读子 Agent。

| 路径 | 需求草稿 | 分流 | 交回内容 |
| --- | --- | --- | --- |
| C1 直成稿 | 把「真实交付」页的空状态文案从「该项目暂无交付记录」改为「该项目暂无交付任务」，其余不变 | `DIRECT_TO_DRAFT` | Issue 草稿 2 条验收项；冒烟验证单与待批准取舍两节为「无」 |
| 关键未知 | 为 DSH 插件补跨包私有导入门禁。草稿假设现有检查对这类导入静默放行，且补上 ESM `exports` 解析配置后 16 条合法导入可解析、检查保持通过 | `NEED_C2_SMOKE` + `NEED_PRODUCT_DECISION`（2 项） | 冒烟验证单：4 条待验证假设、5 个结果分叉；另附 Issue 草稿和 2 项取舍 |

主 Agent 核对：

- C1 直成稿：27 次工具调用，其中 21 条 Bash 都是 `git rev-parse`、`status`、`grep`、`log`、`show`、`ls-tree`。草稿定位 `packages/experiment-workbench/client/deliveries.js:1006`、`test/live-delivery-http.test.mjs:305` 与 `:366`、`README.md:314`，抽查属实。演练前后工作树 33 棵、引用 145 个，没有开临时树。
- 关键未知：50 次工具调用，Bash 都是只读命令，没有建树命令；期间工作树列表多出的 `feat-flow-plugins` 不是本会话所建。抽查约 20 处 `路径:行号`，订正两处：`packages/ci-panorama/src/index.mjs:3` 应为 `:2`；`ci-panorama` 除 `.` 和 `./package.json` 外还导出 `./collect`。验证单指出覆盖配置的键是 `options.enhancedResolveOptions`，不是主 Agent 预拟步骤里的 `options.exportsFields`，Worker 简报据此改写。

### 提示词修正

首轮用[设计期模板](subagent-triage-prompt-in-practice.md)演练，关键未知被误判为 `DIRECT_TO_DRAFT`：子 Agent 已写明「补上解析配置后的实跑结果静态无法断定」，仍把这一不确定留给实施阶段。模板改了两处，第二轮两条路径都符合预期。首轮结果摘要在验证主机的 `/tmp/xieshu-65-delivery-logs/b-prompt/v1-results.md`。

1. 分流写明「查清」的口径：读到事实本身才算查清，由事实推演工具或依赖包的运行结果不算。验收项的写法依赖这类结果、仓库里又没有固定提交的实测归档时，判 `NEED_C2_SMOKE`。
2. 输出契约要求验收项只列需求会改变的可判定结果。首轮一条文案改动给出 5 条验收项，第二轮是 2 条。

### C2 实测

主 Agent 用 `git worktree add --detach /tmp/xieshu-65-guide-c2-smoke 14183dbdee6ed5aa0de2339674c044d421453de9` 开启分离头指针临时树，不建分支，不挂 `xieshu-issue-intake` 标记。按验证单写好简报后派 Worker 进树取证：`npm ci --ignore-scripts`，逐个场景运行 `npm run check:architecture`，再用与 `scripts/check-architecture.mjs` 相同的参数调用 `cruise` 导出依赖图。原始日志落在树外的 `/tmp/xieshu-65-delivery-logs/c2/`，取证后销毁临时树，`git worktree list` 回到开启前的清单。

反例样本是向 `packages/gate-diagnostics/src/index.mjs` 末尾追加一行导入：2b 为包名私有子路径 `@xieshu-v2/precommit-workbench/src/controller.mjs`，2c 为相对路径 `../../precommit-workbench/src/controller.mjs`。配置写在 `.dependency-cruiser.cjs` 的 `options.enhancedResolveOptions`。

| 配置 | 场景 | 检查退出码 | 违规 | 模块 / 依赖 | `couldNotResolve` | 关注边 |
| --- | --- | --- | --- | --- | --- | --- |
| 默认 | 干净 | 0 | 0 | 155 / 494 | 16：`@xieshu-v2/workbench-shell` 12、`@xieshu-v2/project-console` 2、`@temporalio/common/proto-utils` 2 | — |
| 默认 | 2b | 0 | 0 | 155 / 495 | 16 | 解析到 `packages/precommit-workbench/src/controller.mjs` |
| 默认 | 2c | 0 | 0 | 155 / 495 | 16 | 解析到同上 |
| `exportsFields` | 干净 | 0 | 0 | 153 / 494 | 3：`@deepseek-ai/schemastery` | — |
| `exportsFields` | 2b | 0 | 0 | 154 / 495 | 4 | `couldNotResolve: true` |
| `exportsFields` + 四项 `conditionNames` | 干净 | 0 | 0 | 153 / 494 | 0 | — |
| 同上 | 2b | 0 | 0 | 154 / 495 | 1：`@xieshu-v2/precommit-workbench` | `couldNotResolve: true` |
| 同上 | 2c | 0 | 0 | 153 / 495 | 0 | 解析到 `packages/precommit-workbench/src/controller.mjs` |
| `exportsFields` + 五项 `conditionNames` | 干净 | 0 | 0 | 153 / 494 | 0 | — |

四项指 `import`、`require`、`node`、`default`；五项是 dependency-cruiser 模板值，多一个 `types`。模块数从 155 变为 153，是因为 3 个无法解析的占位模块换成了 1 个真实文件。

对照验证单的四条假设：

| 假设 | 结果 |
| --- | --- |
| H1 只加 `exportsFields` 时 16 条全部可解析，没有新的无法解析边 | 不成立。16 条都解析到真实文件，但 `@deepseek-ai/schemastery` 的 3 处导入变成无法解析，`yaml` 的 2 处导入从 `dist/index.js` 漂移到浏览器入口 `browser/index.js` |
| H2 再加 `conditionNames` 后无法解析为 0、违规为 0、退出 0 | 成立，五项与四项都是 0 |
| H3 配置生效后 2b 变为无法解析的边，检查仍以 0 退出；2c 仍解析到本地文件 | 成立。两种形态都不报违规：2b 因为脚本不打印无法解析的边，2c 因为没有规则匹配 |
| H4 配置生效后现有 6 条规则没有新违规 | 成立 |

验证单的判据只数无法解析的边和违规。主 Agent 补了逐边对比解析结果，五项与四项的差别因此显出来：五项时 `@temporalio/*`、`yaml`、`@deepseek-ai/*` 共 37 条运行时导入解析到 `.d.ts`，四项时全部解析到 `.js` 或 `.mjs`。配置取四项。

据实测落到范围与验收项上：

- 草稿假设只对了一半。只补 `exportsFields` 不够，要同时设置四项 `conditionNames`。
- 只新增一条按路径写的规则不够。配置生效后 2b 是无法解析的边，规则要同时带 `couldNotResolve` 判据。
- 现有 6 条规则在完整解析的依赖图下零违规，不需要登记例外。

### 试点工单草稿

切片 `03` 的试点工单按上面的结果和「待确认事项」的推荐写定，维护者改选另一项时对应改写。

- 目标：`npm run check:architecture` 对跨包私有导入报出违规并非零退出，同时让合法的包名导入可解析，无法解析的边不再被静默忽略。
- 范围：
  - `.dependency-cruiser.cjs`：`options.enhancedResolveOptions` 设 `exportsFields: ['exports']` 和 `conditionNames: ['import', 'require', 'node', 'default']`；新增一条规则，同时匹配解析到本地文件的相对路径和无法解析的包名子路径。
  - `test/architecture.test.mjs` 补反例和公开入口正例。现有用例的临时工程没有 `node_modules`，包名导入的正例要自备夹具。
  - 同步 `docs/reference/architecture.md` 与 `docs/reference/dsh-plugins.md`。
  - 不改各包的 `exports`，不登记存量例外。
- AC1: 向 `packages/gate-diagnostics/src/index.mjs` 注入包名私有子路径 `@xieshu-v2/precommit-workbench/src/controller.mjs` 和相对路径 `../../precommit-workbench/src/controller.mjs` 各一处后，`npm run check:architecture` 非零退出并输出违规位置与规则名；移除后恢复「架构检查通过」。基线反例：两种导入在 `14183db` 的默认配置下均以 0 退出，见本记录「C2 实测」。
- AC2: 干净主线上 `npm run check:architecture` 以 0 退出，依赖图里 `couldNotResolve` 为 0 条，第三方运行时导入不解析到 `.d.ts`。
- AC3: `docs/reference/architecture.md` 的模块依赖约束段写明跨包私有导入门禁由 `npm run check:architecture` 强制。

### 待确认事项

1. 门禁覆盖边界。草稿写「插件包不得导入其他包未在 `exports` 公开的 `src/*`」，比 `docs/reference/architecture.md` 的规范窄。
   - 选项 A：按草稿字面。导入方限于 8 个可装配包，目标限于 `src/*`。`experiment-trace` 包根的未导出文件、3 个普通包、根 `src/` 和 `bin/` 作为导入方都不受约束，文档要同步收窄。
   - 选项 B：导入方是巡航范围内的全部模块，目标是其他 workspace 包内未在 `exports` 公开的任意文件。与现行规范一致；基准上 26 条跨包导入都走公开入口，没有跨包相对路径导入，不需要例外。
   - 推荐 B。规范已把「跨包相对引用另一包的私有实现」列为应拒绝，按字面实现会留下同类缺口。
2. 无法解析的导入是否作为常驻违规。
   - 选项 A：一律报违规，规则声明在本仓 `forbidden` 里。AC2 由 `npm run check:architecture` 即可判定，并成为常驻回归；依赖升级引起 `exports` 漂移时 PR 检查会失败。
   - 选项 B：只对 `@xieshu-v2/*` 包名的无法解析边报违规。范围最小，第三方包的失配只能靠一次性统计发现。
   - 推荐 A。16 条合法导入长期不可见，是这次问题的成因之一。

## AC2 任务卡回读与候选验收

| 演练项 | 做法 | 结果 |
| --- | --- | --- |
| 任务卡回读 | 只读运行 `node bin/project.mjs issue-preview wug7077-boop/xieshu-v2 65`，再读 #65 登记 Run 的事件 #1 | `status: ready`，工单版本 `729a9dae…`，独立方案提交 `14183db…`、blob `67da04a8…`，`acceptanceItems` 只有 `AC1`–`AC3` 三个单行键。事件 #1 的 `issueCard` 与之相同 |
| 单行 AC 的证据链接 | `issueCard`、`issueCardBrief` 夹具：`AC2` 行带固定链接，下一行写续行标记 | 链接进入 `acceptanceItems.AC2`。单工作树简报保留整段，含续行；切片简报只带 `AC2：` 这一行，续行丢失 |
| 四列表与末行 | `readCandidate(input, previousSha)` 夹具：正文是四列验收表，末行是裸文本标记 | 提取 `{sha, reportId}`；`previousSha` 等于该 SHA 时返回 `null` |
| 换版 `X -> Y` | `X` 的行标作废，追加 `Y` 的行，末行回报 `Y`，`previousSha = X` | 提取 `Y` |
| 读取新候选的阶段 | 读 `autoSinglePr` 主循环 | 只在 `discovering-candidate` 和 `awaiting-repair-candidate` 读取（`src/engine/auto-workflow.ts:450`）。敏感路径拦截把 SHA 记入 `blockedCandidates`（`:495`）；CI 通过后进入 `awaiting-approval`，此后只等待合并（`:531`、`:542`）；批准必须匹配仓库、PR 和完整 SHA（`:441`） |
| 末行不合格 | 末行带反引号、包在反引号里、后面跟闭合围栏、跟字符、跟空行与文字、归属其他任务、短哈希 | 七种都返回 `null`。末行后的纯空白被容忍；回报的 SHA 不等于 `HEAD` 返回 `null` |
| 前提失效 | 隔离集成 `test/integration/issue-intake.mjs`：登记后把 Issue 正文换成缺必填段的版本再续办 | 派发简报带登记时的工单版本，不含登记后的编辑（`:267-273`）；工作台事件 #1 的 `issueRevision` 等于登记版本（`:283-284`）；同一工单按 `REJECT_DUPLICATE` 不能再次登记（`src/engine/issue-intake.ts:67`） |

夹具与集成在最终候选上的重跑结果见「校验结果」。执行者一侧的处置写在[任务卡要求](../../../docs/agents/task-card.md#前提失效)：原交付树停止回报新候选，带证据回到定稿前核查。

## AC3 真实试点

后续试点 #70 已合入。候选、批准、合并回执及取证范围见[实施进度中的 #65 试点记录](../../../docs/other/progress.md#issue-定稿与候选验收--65-真实单工作树试点--2026-11-26)。以下保留切片 01、02 交付时的前置核对。

本单只交付切片 `01`、`02`。切片 `03` 要另立真实工单，并产生 GitHub、Temporal 写入，未获操作员授权，本会话没有立项，也没有开工。

已核对的前置：

- `issue-preview` 对 #65 返回 `ready`，见「AC2」。
- 项目登记 `wug7077-boop/xieshu-v2` 为 `state: active`、`issuePolicy: required`，操作员在 2026-11-26 08:48 启用，回执在验证主机 `~/.local/state/xieshu/v2-issue-65-process-01/issue-policy-required.json`。
- 开工后的交接点已用 #65 自身的登记 Run 取证，见「AC2」。

端到端验证时按下面四个交接点回读同一条验收项：

| 交接点 | 回读什么 | 从哪里读 |
| --- | --- | --- |
| 定稿时 | 单行 `AC<n>:` 能打开原始反例与决定依据 | 试点 Issue 的验收条件段，链到本记录「C2 实测」 |
| 开工后 | 固定的工单版本、方案 blob 与该条 AC | 登记 Run 事件 #1、原会话首条简报 |
| 合入前 | 同一候选完整 SHA 的反例复跑、PR CI、人工批准 `decisionId` | 原会话最终回复的四列表、PR、「门禁管理 · 交付检查」视图 |
| 合入后 | 合并回执与 `mergeSha` 关联回同一 PR 与候选 | GitHub PR、「真实交付」视图 |

## 校验结果

在包含本记录的候选上运行，候选只改 `docs/agents/` 两页和本主题目录下的记录，相对实施基准没有代码改动。

| 检查 | 结果 |
| --- | --- |
| `npm test` | 336 通过，0 失败 |
| `npm run check:architecture` | 通过，155 个模块、494 条依赖，0 违规 |
| `node bin/project.mjs governance-local .` | `blocked: false`，`checks: []`，`changes: []` |
| 契约夹具 | 8 组全部符合预期：`issueCard` 与简报 3 组，`readCandidate` 5 组 |
| 隔离集成 `test/integration/issue-intake.mjs` | 默认、`XIESHU_ISSUE_ADMISSION_TRIAL=managed`、`XIESHU_PATH_POLICY_TRIAL=ordinary` 三种模式都是 `passed`。托管模式的证据目录带 `issue-card.json`、`original-brief.json`、`workbench-event-1.json` |
| `npm run test:integration` | 12 个场景通过。其中「failed candidate receives one feedback and repaired candidate passes」「same failed SHA does not send duplicate feedback」「the original approval waits for the bound SHA and final CI verdict」三条对应换版、去重与批准绑定 SHA |

集成回归用固定版本 Temporal CLI 起临时服务，外部读写由模拟适配器接管；证据在验证主机的 `/tmp/xieshu-65-delivery-logs/trials/`。真实交付、PR CI 与合并回执要在切片 `03` 的试点工单上取证。
