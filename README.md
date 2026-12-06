# 协枢 v2

协枢 V2 帮助仓库维护者把交给编码 agent 的任务推进到可核验的 PR。执行者在绑定的工作树提交候选，维护者能看到正在等待什么、哪次检查覆盖哪个提交，并决定是否合并这个 SHA。

## 项目目标与边界

**首个交付单元是一个任务、一个绑定的 Orca 执行会话和一个 PR。** 从可信项目清单和工作区回执出发，发现候选、发布 PR、回读 CI。红灯时把失败证据送回原会话，绿灯时等待对该候选的人工批准，合并后向 GitHub 回读结果。工作流恢复后须能解释最后一个已确认动作。外部写入结果不明时保留原操作供核对。

| 范围 | 验收时要能回答的问题 |
|---|---|
| 真实交付 | 哪个任务、工作区和会话产生了这个候选？哪项检查覆盖它？谁批准了哪个 PR 的哪个 SHA？托管端最后确认了什么？ |
| 产品迭代 | 用同一组场景运行两个已提交的产品版本，模式层、领域层或引擎层的哪一步最先不同？人和 agent 能否从同一记录核对输入、判断、输出与事件号？ |
| 工作台 | 「固定试验」用于运行固定场景和比较版本。「真实交付」用于观察在途任务的等待状态，回看会话、候选、批准与合并证据。「工作树」用于回读 Orca 工作树的归属、绑定与命名待补状态。真实交付由操作员通过交付 CLI 执行。 |

本仓维护 V2 产品和试验插件。真实 GitHub 副作用的验收使用明确选定的目标仓库。独立试点在 [xieshu-v2-pilot](https://github.com/wug7077-boop/xieshu-v2-pilot)。V1 保留业务规则、反例和既有任务。S12 已覆盖本机同一工作树的写入排他。父任务派发多个切片和 lead 更换按后续阶段分别验收。当前单 PR 的交付终点是托管端确认合入，部署与业务生效各需另取环境证据。[三层职责与旧仓规则](docs/reference/architecture.md)

## 方案与进度

- 新会话从[仓库协作约定](AGENTS.md)开始。设计插件时参照[DSH 开发架构](docs/reference/dsh-plugins.md)。
- [ADR-0001](docs/adr/0001-thin-kernel-event-bus-spi.md)记录薄内核、事件总线与分离式门禁 SPI 的架构决策。
- [技术栈与架构约束](docs/reference/architecture.md#技术栈与架构约束)规定运行环境、三层职责和 DSH 装配边界，并索引可复用的 V1 业务规则。
- [三层重设计原提案](docs/history/redesign-proposal.md)保留选型依据、上游代码和四阶段验收条件。[首个单 PR 试点](docs/history/single-pr-pilot.md)和[流程调试模块评估](docs/history/flow-debug-assessment.md)记录了最初的实测与设计取舍。

## 开发与验证

Node.js 24。运行 `npm ci --ignore-scripts` 和 `npm test`。领域规则位于 `src/domain`，Temporal workflow 位于 `src/engine`，GitHub 副作用由 `src/github` 实现。工作流历史使用原类型和 Activity 名称，以便重放既有实例。

真实试点的原始运行、工作区绑定和人工决定保存在操作员本机。

首版基线源自 [旧仓固定提交](https://github.com/wug7077-boop/dsh-xieshu/commit/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595)。试点候选审批后由 GitHub 按完整 SHA 合并。[试点 PR](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)

### 交付验证

「流程插件 → 交付验证」对新建的普通、分拆和合成 PR 交付常驻启用。通过 `delivery start` 新建的手动试点也执行同一合并前重测。按仓进入「查看本仓验证记录」可追到原任务和检查运行。

| 何时 | 协枢产品仓实际执行 | 通过条件 |
| --- | --- | --- |
| PR 创建、恢复或候选更新 | 在候选与目标分支的合并快照上跑架构检查、全量单测；说明文档可跳过集成，已映射的局部路径跑对应集成，其他改动跑完整集成 | 指定 job 成功，回执对应当前候选、目标分支和实际检出的提交 |
| 操作员批准合并 | 请求 GitHub 重新执行同一 Actions run。新一轮即使只改文档也跑完整集成 | 等到原 run 的下一次 attempt 通过，合并前再次回读版本、批准和结果 |
| 仓库使用 GitHub 合并队列 | 收到 `merge_group` 后对队列实际组合提交跑全量单测和完整集成 | GitHub 按队列的必需检查办理合入 |

运行摘要和 artifact 记录所测版本、所选套件和结果。重测时 CI 不再依赖可能滞后的 `refs/pull/<PR>/merge`，而是在 runner 内显式拉取远端当前目标分支与已批准的固定候选提交并本地合并（遇到合并冲突直接失败），再执行完整检查，允许目标分支在首验后前进。如果目标在重测后再次前进，过期结果会阻止合入，需要按当前版本重新验证。新的真实任务使用此流程，已启动的旧 Run 按登记时的行为续办。按验收项从实际入口取证的要求见[任务卡](docs/agents/task-card.md#候选逐项验收)。

托管端部署时，控制端凭据需有当前仓库 Actions 写权限。已有自定义 CI 的仓库应让指定 job 在测试成功后上传回执，维护者审核并合入 CI 后，从 `doctor` 的接入检查取得目标文件的 `workflowBlob`，用真实开放 PR 运行 `npm run project -- verify <仓库> <PR> <完整候选 SHA> --workflow-blob <已审核的 blob SHA>`。相同版本的 workflow 和该 PR 的回执均通过核对后才会更新登记。首次接入使用原 `verify` 命令。回执名称为 `delivery-verification-<run_id>-<run_attempt>-<候选SHA>-<目标SHA>-<实际检出SHA>`，目标与实测 SHA 来自本次实际检出的合并快照。PR 合并快照的两个父提交依次为目标和候选；重跑（`run_attempt > 1`）应在 runner 内显式拉取当前目标分支与固定候选提交，基于最新目标分支生成本地合并提交（`HEAD^1` 为最新目标分支、`HEAD^2` 为候选，冲突即失败），再执行项目完整测试。控制端始终以目标分支实时提交（`GET branches/<base>`）核对回执目标 SHA；重测本地合并提交不在远端时，在其余强约束与远端目标/候选提交均核对通过后放行，若该提交存在于远端则仍校验其双父提交。协枢生成的 Node 接入模板自带此步骤。[本仓工作流](.github/workflows/check.yml)

GitHub 的直接合并 API 只接收候选 SHA。要在托管端也挡住最后一次回读之后的并发主线更新，目标分支需要把指定检查设为必需，并要求分支更新到最新。使用合并队列的仓库由队列办理合入。[GitHub 分支保护](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches) · [GitHub 合并队列](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue)

## 单 PR 自动交付

### 从已有 GitHub Issue 开工

操作员可在控制仓为已登记项目保存本机控制端使用的 Temporal 地址。

```sh
npm run project -- temporal-address owner/repo 127.0.0.1:7233
```

省略地址即可回读配置，使用 `off` 可清除配置。在目标仓库运行 `xieshu task 17` 开始指定开放工单。首次开工可用环境变量 `TEMPORAL_ADDRESS` 为本次运行指定地址，已登记工单沿用原地址。

Linux 上，`xieshu task` 为每个工单启用一个持久的 systemd 用户服务，回执包含单元名、任务 ID、状态目录、Temporal 地址和批准文件路径。可在首次开工时用 `XIESHU_STATE_DIR` 指定状态目录。用户服务的日志与工作台分别提供进程和登记回执。退出发起会话后，服务继续轮询。进程异常退出后系统重新拉起，用户管理器再次启动时接回未结工单。无人登录时启动用户管理器取决于主机的 linger 设置。[控制进程恢复](docs/reference/architecture.md#工单控制进程)

服务核对 GitHub 返回的仓库、工单类型和状态。Temporal 按仓库与工单号登记任务，然后 Orca 在独立分支创建关联该 Issue 的工作树，以建树计划固定的 Agent、模型和思维强度启动结构化聊天会话。[Agent 配置](#agent-配置)用于设置交付和验收角色。登记记录本机 `refs/remotes/origin/<目标分支>` 的 SHA。Orca 在创建时刷新该分支后，控制端核对 Git 分支创建记录，使用实际创建时的基准。若分支发生非快进移动则保留待核对。

已有进程管理器或需要前台执行时，可在可信控制树设置 `TEMPORAL_ADDRESS` 和 `XIESHU_STATE_DIR`，运行 `npm run task -- --issue 17 profiles/pilot.json`。该入口输出登记和交付任务 ID，并在命令运行期间服务本单的 Worker。其他平台的 `xieshu task` 沿用前台入口。

Orca 1.4.290 起，后台派工和派审默认使用 4330 的专属 Orca 发件终端。可在首次启动控制服务前设置 `XIESHU_ORCA_COORDINATOR_HANDLE` 指定在线终端。 [后台派工的 Orca 协调终端](docs/how-to/operator-communication.md#后台派工的-orca-协调终端)

从阶段 5.3 起，已接入项目的新普通单 PR 工单默认启动 `deliveryCoreV2`。首次开工可用 `XIESHU_DELIVERY_ENGINE=v1 xieshu task 17` 立即回退到 `issueTaskIntake` → `autoSinglePr`，前台入口也接受同一变量。已有本地预留或 Temporal 登记的工单始终沿原版本续办。未接入项目仍可用试点清单以前台方式启动 v1，显式指定 `v2` 需要已接入项目和本地登记库。[默认引擎与回退](docs/reference/architecture.md#53-受管工单默认交付引擎)

v2 开工回执的 `registration` 是 `npm run delivery -- get` 和 `npm run delivery -- approve` 使用的登记 Workflow ID，形如 `<任务 ID>-intake`。`xieshu approval-path` 返回批准文件路径，文件内的 `workflowId` 填任务 ID 本身（无 `-intake` 后缀）。`approve` 回执确认接单，最终合并提交从该 Run 的状态读取。[原 Run 裁决](docs/reference/architecture.md#52-版本隔离与原-run-裁决)

新建工作树的 Orca 显示名采用 `#编号 Issue 标题`，例如 `#17 修复候选检查`。显示名取自工单登记，在建树确认后尝试设置。Worker 委托树、澄清主题树和文档治理树同样命名，分别用本次委托已确认的角色、主题标题和治理任务。设置失败时 CLI 记录告警并继续开工，待补状态及原因记入登记库；存量树的归属回读与补名见[工作树盘点与补名](#工作树盘点与补名)。

试点项目可在可信控制端的项目清单增加 `"issueAdmission": "required"`。新登记在建树和派发前检查工单正文的目标、范围和验收条件。短方案可写在「方案」段落。独立方案在「方案文档」段落贴本项目的 GitHub 文件永久链接，含完整提交 SHA。支持的工单段落见[工单写法](docs/agents/issue-tracker.md#启用开工检查时的工单写法)。登记事件 #1 保存实际采用的工单版本和独立方案位置，Orca 首发简报引用同一版本。续办沿用原登记。

若维护者需要在开工前固定已审阅的版本，可为已登记仓库启用 `issue-revision-admission`。插件默认关闭。选择试点仓库后，即使其通用 `issue-policy` 为 `off`，首次单工作树登记也会核对完整任务卡。控制端 CLI 可独立于 DSH 宿主运行。

`requirement-clarification` 是另一项默认关闭的仓级插件，用于 A 草稿澄清和经操作员批准的 A→B 调查。调查默认只读，整版批准可授权 Worker 使用当前宿主权限实跑。A 由用户经 `xieshu-flow` 显式启动，会话 Hook 只为有当前主题的会话注入引导。工作台可按仓启停，并回读整版预览和批准调查。草稿、工作台审批、独立 Orca 验证树与恢复步骤见[需求澄清操作指南](docs/how-to/requirement-clarification.md)。既有 A→D/EF/O 流程不变。

```sh
npm run project -- flow-plugins enable issue-revision-admission --repository owner/repo
npm run project -- issue-preview owner/repo 18
npm run project -- issue-approve owner/repo 18 "$reviewed_revision" "$decision_id"
npm run project -- issue-readback owner/repo 18
```

`reviewed_revision` 取维护者实际审阅的 `card.revision`，`decision_id` 标识该次决定。收到开工授权后，用目标仓库的项目清单运行上文的单树开工命令。若版本变化，用 `npm run project -- issue-diff owner/repo 18` 查看差异，重新预览并批准新版。双切片仍按通用工单策略登记，已开工任务沿原 Run 续办。[修订与定稿](docs/agents/issue-tracker.md#修订定稿与首次开工核对)

在同一 Temporal 服务、操作主机和状态目录，用同一清单重复运行命令会接回该登记。CLI 中断后也用原命令接手。若看到 `awaiting-worktree-reconciliation`，表示已经发起创建，尚缺原树或会话的证据。重入会用原操作键核对。工作台「真实交付」在工单登记后即可列出任务。绑定前可查看登记 Run 的阶段和事件，绑定后默认打开交付子 Run，显示原树分支、指纹及已发布的 PR。一个单 PR 实例占一行，切换 Run 可分别核对两段历史。交付 ID 可用于下文的批准和核对命令。

### 只读验收

用 `--accept read-only` 为指定工单启动只读验收。已接入的项目可以直接使用原清单。只做验收的项目清单可写成 `{"repository":"owner/repo","baseBranch":"main"}`，也可显式配置 `containers.acceptance`。用 `npm run project -- plan onboard <清单>` 生成计划，再用 `npm run project -- apply <完整计划 ID>` 确认接入。基础项目重新启用接单时运行 `npm run project -- verify owner/repo`。本机源仓和会话 Hook 按项目注入文档装配。[项目注入](#受管项目注入)

```sh
npm run task -- --issue 25 profiles/pilot.json --accept read-only
```

同一 Issue 的只读验收与单 PR 交付各用自己的工作树、会话和任务对话。新验收由 `readOnlyAcceptance` 办理建树、绑定会话和结案回读。验收会话按简报中的实例坐标发送逐条结论，控制端回读到报告后返回 `phase: "closed"` 和回执事件序号。「任务对话」显示只读验收能力和报告，「真实交付」可回读原验收 Run。会话仍附着时保留工作树的只读保护。关闭或分离原 Orca 会话后，沿原命令重跑即可复核并释放保护。既有只读验收沿原登记续办。[只读工作树与回执](docs/reference/architecture.md#强制护栏与工作树角色)

### 在已有工作树启动或交接 Claude

先用 `orca worktree show` 取得目标工作树的原生 `identity.key`。在可信控制树运行以下命令。每次逻辑派发使用一个稳定的操作 ID，重启时沿用相同的任务、切片、操作 ID 和简报。

```sh
npm run task -- writer start profiles/pilot.json "$workspace_identity" "$workflow_id" "$slice_id" "$operation_id" brief.txt
npm run task -- writer status profiles/pilot.json "$workspace_identity"
npm run task -- writer release profiles/pilot.json "$workspace_identity" "$workflow_id" "$slice_id" "$operation_id"
```

`start` 在拉起 Claude 前登记写入权，返回申请者、当前持有者和资源账本事件号。另一切片申请同一棵树时会读到 `busy`；不同工作树可以并行。启动结果不明时，再次执行原命令只读核对会话与最初的简报，证据不足时保留 `pending`。工单入口自动执行相同的登记，切片 ID 为 `delivery`。新版工单入口及 `writer start` 受这项约束。直接在 Orca 或终端手动启动进程仍由操作者管理。

交接时先在 Orca 关闭原会话，再用原操作 ID 执行 `release`。仅当原会话已脱离、工作树上也没有其他会话时，才释放已确认的写入权。完成一次回答（`done`）后仍挂在树上的会话会继续占用。下一位执行者使用自己的操作 ID 再次请求；已释放的旧操作只能回读自己的终态。账本保存在原仓库的 Git 共享管理目录，切换终端或任务状态目录后仍可核对。

### 从已有 Orca 回执开工

在 Orca 创建独立工作树并启动结构化会话，保存原生启动回执。对已登记写入权的树，CLI 接回交付和适配器投递返修前均核对当前持有者；旧会话的回执在释放或交接后失效。派发简报中提供唯一任务 ID，约定执行者每轮完成本地提交后，在最终回复末行写 `XIESHU_CANDIDATE <任务 ID> <完整 SHA>`。推送和创建 PR 由平台办理。

在持有 Orca 工作树的主机上，进入操作员维护的可信控制树根目录，从这里运行启动器并读取 `profiles/` 下的清单。参数顺序为 `npm run task -- <任务 ID> <Orca 创建回执> [项目清单路径] [工单号]`。省略清单路径时默认使用试点清单。状态和人工决定目录默认为当前目录下的 `.xieshu/tasks`，必须位于候选工作树之外。下面的命令共用这组环境变量，运行时将回执路径替换为对应任务的实际路径。

```sh
export TEMPORAL_ADDRESS=127.0.0.1:7233
export XIESHU_STATE_DIR="$HOME/.local/state/xieshu/tasks"

# 试点仓库
npm run task -- pilot-demo /path/to/pilot-receipt.json profiles/pilot.json

# 本产品工单 #2，Orca 工作树从 feat/orca-feedback 创建
npm run task -- v2-product-issue-2 /path/to/product-receipt.json profiles/product.json 2
```

| 清单 | 仓库与基线 | GitHub Actions workflow 文件 | 必需 job 的显示名称 |
| --- | --- | --- | --- |
| `pilot.json` | `wug7077-boop/xieshu-v2-pilot` · `main` | `pilot.yml` | `candidate-test` |
| `product.json` | `wug7077-boop/xieshu-v2` · `feat/orca-feedback` | `check.yml` | `delivery-checks` |

允许路径按仓库根目录下的完整相对路径逐项匹配。GitHub 的受信任 workflow 文件受保护。

- 试点允许 `sum.mjs`、`test/sum.test.mjs`、`test/sum-all.test.mjs`、`test/sumAll.test.mjs`。
- 本产品工单允许 `README.md`、`bin/run-task.mjs`、`profiles/pilot.json`、`profiles/product.json`、`src/domain/project.mjs`、`src/github/activities.mjs`、`test/product-profile.test.mjs`、`test/project.test.mjs`。

每个任务使用独立队列。重启时沿用同一任务 ID、Orca 创建回执、工单号（如有）和状态目录。启动器会核对项目清单摘要，只有与首次启动时相同才能恢复。工作区实际 HEAD、分支、会话和完成回报一致时才发布。首轮检查通过即等待人工批准，失败则将检查链接投递回原会话，默认允许一次修复。若外部写入结果不明，查看原生回执并核对原动作。

首次发布分两步。Temporal 先调度 Git 推送，取得推送回执或确认远端分支后，再调度建 PR。若首次推送未取得回执，原 Run 进入 `awaiting-initial-push-reconciliation`。用下方命令核对原候选。任务状态的 `initialPush.prCreation` 为 `not-started` 时，建 PR 活动尚未调度。远端分支缺失或暂时不可读时继续等待，可再次执行核对。远端已有其他完整 SHA 时转人工。读到原候选后，Workflow 重新核对工作树、变更范围、同源 PR 和远端分支，再复用匹配的 PR 或发出一次创建请求。

首次创建 PR 的 POST 回执丢失、任务未取得可信 PR 编号时，原 Run 进入 `awaiting-initial-publication-reconciliation`，`get` 的 `initialPublication` 保存仓库、源分支、目标分支和候选 SHA。保持或重启原任务的 Worker，然后用首次发布的候选核对。

```sh
npm run delivery -- reconcile-publication <任务ID> <首次发布候选完整SHA>
```

核对只读取 GitHub 和远端 Git 分支。暂时查不到 PR 或缺少绑定证据时，结果为 `pending`，原 Run 继续等待。只有发现唯一开放的 PR、按编号读取详情，并确认仓库、两端分支、Workflow 标记、PR head 和远端分支均匹配原任务与完整候选 SHA，才绑定其编号并继续检查 CI。多个结果、已关闭或明确的绑定冲突会转人工处置。重复核对只读取同一次发布。

若 GitHub 的创建请求返回可信编号，Temporal 先把编号记入建 PR 活动的完成事件，再按编号读取详情。任务状态的 `initialPublication.createdPr` 保存这个编号。详情暂不可读或绑定字段不完整时，原 Run 进入同一等待阶段。重启 Worker 后，用上面的 `reconcile-publication` 命令和原候选 SHA 继续核对该编号。只有开放状态、仓库、源与目标分支、Workflow 标记、PR head 和远端分支都核对一致，才进入 CI。明确冲突会保留观测并转人工。

返修沿用首次发布的 PR。发布 Activity 核对原 PR、失败 SHA、修复 SHA 和远端分支，分支已是修复 SHA 时跳过推送。推送后最多回读原 PR 五次。五次都读到失败 SHA，或这次返修写入的回执不明时，原 Run 进入 `awaiting-publication-reconciliation`。操作员可从任务状态的 `publication` 字段看到本次绑定的 PR 与两个 SHA，并在同一 Worker 或重启后的 Worker 上执行只读核对。

```sh
npm run delivery -- reconcile-publication <任务ID> <修复候选完整SHA>
```

`pending` 表示证据仍不完整，原 Run 继续等待，可以再次核对。只有原 PR 和远端分支都能确认修复 SHA，且候选仍符合项目约束时，才返回 `confirmed`，继续检查 CI 并等待对这个新 SHA 的批准。若核对发现 PR 已关闭、分支消失、第三个 SHA 或绑定冲突，流程以 `reconciliation-required` 转人工处置。若目标分支已经前进，确认前会重新核对当前基线和允许的变更范围。本地缺少基线对象时可按完整 SHA 读取对象，工作树及分支引用保持原位。可从核对结果和对应的 Activity 事件查看观测值。

`npm run delivery -- get <Workflow ID>` 读取状态。受管工单可从目标仓运行 `xieshu approval-path <工单号>`，回读原登记在控制端使用的批准文件绝对路径。独立交付使用 `$XIESHU_STATE_DIR/<任务 ID>/approval.json`。收到对仓库、PR、完整 SHA 的明确决定后，在对应文件保存 `action=merge`、`workflowId`、`repository`、`pr`、`sha`、`decisionId` 和 `source`。随后用 `npm run delivery -- approve <Workflow ID> '<决定 JSON>'` 提交 `repository`、`pr`、`sha`、`decisionId`。两个命令使用开工回执中同一 `TEMPORAL_ADDRESS`。对 `deliveryCoreV2`，两条命令的 `<Workflow ID>` 都填 `<任务 ID>-intake`，`approval.json` 的 `workflowId` 填 `<任务 ID>`。

旧 Run 的批准后最终 CI 复核若读到同一 PR、同一 SHA 的检查仍是 `pending`，原 Run 保持 `rechecking-for-merge`。用 `get` 查看 `approvedCheck` 中的决定 ID、绑定的 PR 和 SHA、读到的 head 与检查链接。Worker 重启后沿用已接受的决定；CI 转绿后重新执行写入前检查。CI 明确失败或 head 改变，原批准停止在 `reconciliation-required`。新候选须重新核对并取得对应批准。

当 `get` 显示 `awaiting-merge-reconciliation`，合并写入的结果尚待核实。已接受的批准请求继续等待。操作员可在另一终端查看 `state.merge` 中的仓库、目标分支、PR、完整候选 SHA 和决定 ID，再从当前 Worker 或重启后的 Worker 核对原 Run。

```sh
npm run delivery -- reconcile-merge <任务ID> <获批候选完整SHA>
```

核对命令只读 GitHub。原 PR 仍开放或读回证据暂缺时返回 `pending`，可再次核对；若目标绑定或候选已改变、PR 已关闭且确认未合入，返回 `conflict` 并转人工处置。只有 GitHub 确认绑定的 PR 已将获批候选合入目标分支并返回完整合并 SHA，原批准请求才成功返回该 SHA，原 Run 进入 `merged`。合并门禁拒绝的任务仍需人工处理。

当 `get` 显示 `awaiting-feedback-reconciliation`，反馈已经尝试发送，原 Workflow 正在等待回执核对。保持或重启同一个任务的 Worker，使用查询结果中的失败候选完整 SHA 执行：

```sh
npm run delivery -- reconcile-feedback <任务ID> <失败候选完整SHA>
```

此命令只回读已绑定会话和原发送操作。`pending` 表示暂时没有可核实的消息回执，原任务继续等待，可在有新证据时再次核对。`confirmed` 返回原消息 ID，任务恢复等待同会话的返修候选。新候选仍需通过 CI，并取得对该 PR 和新 SHA 的批准。旧版本已经以 `reconciliation-required` 结束的执行仍可用 `get` 回看历史。

在 PATH 中提供 Temporal CLI 后运行 `npm run test:integration`，也可用 `TEMPORAL_CLI` 指定可执行文件。回归启动带临时数据库的 Temporal，实际执行 Orca 候选读取与反馈发送适配器、GitHub 发布与合并适配器及候选门禁。这十个单 PR 回归使用本地数据模拟外部读写。同一入口随后运行工单续办集成试验 `test/integration/issue-continuation.mjs`：工单定稿回执经原会话确认前，工作台留言和答复返回 409；确认后入口切到工作台，续办待办与唤醒沿原登记 Run 办理。版本对照还运行 S11 工单入口的进程级试验，场景与取证范围见下文。真实试点分别见[首次通过](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/2)和[反馈修复](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3)。

工单入口回归在回环端口 4328 和 4330 均无监听时验证受管工单默认开工、发布和原 Run 续办。若本机正在运行这两个服务，可在私有回环网络运行集成回归。

## 并行收集两个切片的候选

在 Orca 准备两棵独立工作树和分支，取得各树的原生 `identity.key` 和准备开工时的完整 HEAD。操作员在可信控制树保存项目清单和任务计划。两份文件都放在候选树之外。设置 `TEMPORAL_ADDRESS`，用相同的计划启动或恢复同一父任务。

```sh
npm run task -- --slices <父任务ID> <计划.json> <项目清单.json>
```

计划的 `slices` 包含两条记录。每条记录填写 `id`、`workspaceIdentity`、`baseSha`、`allowedPaths` 和 `brief`。切片路径取自项目清单。操作员确认工作树位于各自的基线，且工作区干净，再启动收集。会话按派发简报在末行回报 `XIESHU_CANDIDATE <父任务ID>/<切片ID> <完整SHA>`。

父 Workflow 等待两个切片的候选。在各自的工作树、执行会话和写入权均已确认后，协枢才接受归属正确、与当前 Git HEAD 一致、继承原基线且变更在该切片范围内的提交。同一会话中的错归属与重复回报保留 Temporal 事件。候选收齐后，状态为 `ready-for-integration`（待整合），操作员可在「真实交付」查看父任务及两个切片的回读证据。

### 从一张 GitHub Issue 开工两个切片

GitHub 上登记一张 Issue，两条切片写在同一份执行计划里，各有工作树和执行会话。用同一项目清单和上述计划格式。操作员先确认两块可以并行，允许路径互不重叠。每条 `brief` 写清本切片承担的工单验收项和验证方式。

```sh
npm run task -- --issue 17 --slices <计划.json> <项目清单.json>
```

协枢核对目标仓的开放 Issue，固定工单标题与正文的摘要、两条切片计划及工作树绑定。单 PR 和双切片共用仓库与工单号的登记键，首次登记后沿原入口和原计划续办。两条执行简报都链接同一张父工单，执行以各自已确认的切片简报和范围为准。

启用开工检查后，父工单可以把验收项写成 `- AC1：…`、`- AC2：…`。每条切片计划加 `"acceptanceIds": ["AC1"]` 这类引用。两张简报各带所负责的验收项，共同指向父工单和同一份方案版本。

收齐后，用命令返回的父任务 ID 和 Run ID 发布。父工单会显示在「真实交付」，生成的切片 PR 正文也会以普通引用关联该工单。待所选发布方式的合并回执齐全、整体验收通过后，由操作员关闭工单。

### 发布已收齐的两个切片

取父任务的 ID 和已经进入「待整合」的收集 Run ID。保持原项目清单，并由操作员在命令里指定交付方式。

```sh
npm run task -- --publish-slices <父任务ID> <收集RunID> split <项目清单.json>
npm run task -- --publish-slices <父任务ID> <收集RunID> combined <项目清单.json> <整合树identity> <整合基线完整SHA>
```

- `split` 用原来的切片分支和已验收 SHA 各发一个 PR。两条交付分别等待各自的 CI 和人工决定。
- `combined` 在一棵独立、干净且没有执行会话的 Orca 工作树整合两个候选。这棵树从要交付的目标分支基线开出。整合保留两个原候选作为 Git 祖先，PR 正文记录两份来源。若 Git 给出冲突，父任务显示冲突路径。目标分支仍受 GitHub 交付门禁保护。

同一个收集 Run 的发布方式和初始候选在首次启动后固定。新 V2 发布进程中断时可以用原命令接回。旧 V1（`autoSinglePr`）切片发布已停止接回，历史可在工作台只读回看。启动结果列出发布父 Workflow `slicePrDelivery` 和各 `deliveryCoreV2` 子交付的 ID。用 `npm run delivery -- get <Workflow ID>` 查父发布或子交付。每个子 Run 在自己的状态目录保存门禁意图、跃迁及人工决定，可以在 4330 未运行时独立推进。批准前写入该目录的 `approval.json`，再提交对应子交付的 `approve`，仓库、PR 和完整候选 SHA 必须匹配。收到 `accepted` 后，子 Run 先请求并核对合并前重测，再执行合并。所有子 Run 合并后，父 Run 才返回合并完成。

分开发布时，如果原收集回执保存了切片允许路径，子 Run 支持一次 CI 返修。失败反馈发回原 Orca 会话，候选回报继续使用原切片标记。修复提交须包含失败 SHA 和当前目标分支的历史，并且相对目标分支只改该切片允许的路径。子 Run 更新原 PR，检查通过后等待对新 SHA 的批准。第二次 CI 失败、合成候选的 CI 失败，以及缺少切片路径证据时的 CI 失败，均保留失败证据并转人工处理。工作台同时提供历史 V1 切片交付的只读回读。

## 项目接入、巡检与卸载

基础项目清单只需 `repository` 和 `baseBranch`。接入单 PR 交付时，还需配置 `workflow`、`job` 和 `allowedPaths`。这些字段可沿用原有根级格式，也可放入 `containers["single-pr"]`。计划会优先复用清单选中的现有 CI。缺少 workflow 时，`--node-version` 可为已有 `npm test` 和锁文件的 npm 仓库生成引导 CI。另指定 `--control-repo` 和 `--control-branch` 可将清单作为独立 PR 登记在控制仓的 `profiles/managed/`，否则登记在本机可信控制端。

```bash
npm run project -- plan onboard /path/to/draft.json --node-version 24
npm run project -- apply <完整计划ID>
npm run project -- verify owner/repo <接入验证PR编号> <完整候选SHA>
npm run project -- doctor owner/repo
npm run project -- watch --interval 300
```

`plan` 只读 GitHub，显示将提交的文件内容。确认完整计划 ID 后，`apply` 创建或找回同一组管理 PR。维护者在 GitHub 审核合并，合入后可用另一条目标仓内的真实开放 PR 做 `verify`。它核对目标分支的 workflow、PR 的完整候选 SHA、指定 job 的成功结果以及 GitHub、Temporal 和 Orca 的接入状态。输出的 `profilePath` 可直接传给 `npm run task`。使用 `--dependency-workflow <文件名>` 可额外回读目标分支的依赖检查结果。巡检同时显示最近一条同仓 PR 的指定 job 结论，并报告已知的 GitHub 权限、合并方法和分支保护冲突。

受管仓库每次接新任务前实时核对就绪条件。已登记的任务可用原清单和原命令续办。在途候选仍按当前 workflow 和候选自身的 CI 取证；候选失败沿用原返修流程。状态文件默认为 Git 共享目录下的 `xieshu-v2/projects/registry.sqlite`。同一控制端的管理 CLI、交付 CLI 和工作台应共用该状态，也可统一用 `XIESHU_PROJECT_STATE` 指定可信控制树上的绝对路径。`npm run project -- profile owner/repo` 可重新取得当前登记的清单快照路径。

协枢 V2 自身作为受管项目时，目标是 `wug7077-boop/xieshu-v2` 的 `main`，必需检查使用 `.github/workflows/check.yml` 中的 `delivery-checks`。从工单开工前，用 `npm run project -- profile wug7077-boop/xieshu-v2` 获取当前登记的产品仓清单，再在「项目接入」中核对本轮允许修改的路径。

### 预览和切换工单准入

```sh
npm run project -- issue-preview owner/repo 18
npm run project -- issue-policy owner/repo required
npm run project -- issue-policy owner/repo off
```

预览可在接入前运行，读取开放或已关闭 GitHub Issue 的正文和可选方案。返回 `ready` 或 `needs-attention`，可据工单现有写法核对原因。已关闭工单可用来确认格式，新开工仍要求工单开放。预览只读 GitHub，准入模式的切换只写控制端项目登记。

项目通过接入验收后可设置 `required` 或 `off`。设置优先于项目清单里的 `issueAdmission`，同时适用于单 Issue 和双切片开工。`required` 在新登记前检查内容，`off` 关闭这一项检查。两种模式都遵循项目的暂停、退出和已有交付门禁。已经登记的任务沿原 Run 和任务卡续办。卸载仍须排空在途工作，历史保留，重接时由新接入配置决定准入模式。

### 暂停与卸载

退出时先暂停接单，再用 `doctor` 核对在途任务、待核对启动和工作树写入占用。切片写入由原收集 Workflow 续办。待发布的已完成收集 Run 可以继续发布，候选合并仍须核对登记的 CI 版本。发布未合并时保留原收集记录，也可使用 `discard-slices <仓库> <Workflow ID> <Run ID>` 明确放弃发布。等待写入占用按原操作释放后，再生成清理计划。

```bash
npm run project -- pause owner/repo
npm run project -- plan offboard owner/repo
npm run project -- apply <清理计划ID>
```

维护者合入清理 PR 后，重复原 `apply` 回读目标分支并完成卸载。复用的 CI、引导后被维护者改动的文件及历史回执会保留。只暂停时可用 `verify` 重新验收并恢复接单；需要登记一个不同版本的 workflow 时先完成原项目的退出，再生成新计划。

项目管理由独立的 `@xieshu-v2/project-admin` DSH 插件提供。仅启动项目管理时运行：

```bash
npm run workbench -- --profile project-admin --temporal-address localhost:7233
```

在 <http://127.0.0.1:4328/xieshu/projects/> 打开页面。需要和试验工作台同屏时，使用 `--profile observe --project-admin`。原项目页面链接会保留仓库选择并跳转到新入口。

真实交付页从同源的 `GET /xieshu/projects/api/repositories` 读取登记中的仓库全名数组。项目详情和管理操作继续使用 `/xieshu/projects/api/projects`。

工作台经服务端请求 4330 保存流程插件启停（`POST /v1/flow-plugins/state`）、候选审查设置（`POST /v1/flow-plugins/configure`）、Agent 配置（`POST /v1/agents/profiles`）、项目暂停（`POST /v1/projects/pause`）和路径白名单（`POST /v1/projects/path-allowlist`）。启动器用 `XIESHU_COMMUNICATION_API` 和 `XIESHU_WORKBENCH_CREDENTIAL` 配置控制端地址与宿主凭据。遇到 HTTP 503 时保留 `operationKey` 核对回执。`injection apply`、`git-hooks`、`smoke` 及 `onboard`、`offboard`、`apply`、`verify`、`governance-dispatch` 沿用本机 CLI。[工作台写入与凭据](docs/reference/dsh-plugins.md#工作台普通配置写入)

### 受管项目注入

在「项目接入」选择已验收的仓库，展开「协枢注入健康」核对项目防护、共享底座与只读接入项。缺失、漂移和冲突进入「需关注」，仓库的接单状态继续单独显示。「一键注入」和「一键卸载」先展示变更、跳过原因及等价 CLI，确认后显示执行回执和回读结果。项目卸载保留共享底座。通过页首「管理本机共享底座」可单独注入或卸载，预览列出仍需底座的仓库与原因。

从稳定的协枢控制树操作。若已有自定义登记库，在安装时设置同一个绝对 `XIESHU_PROJECT_STATE`。用户级 Hook 和启动器沿用该登记路径。

```sh
npm run --silent project -- injection status owner/repo
npm run --silent project -- injection plan owner/repo
npm run --silent project -- injection apply owner/repo
```

`status` 回读远端接入与 CI、项目配置和开关、项目级 Git 钩子、历史仓级 Hook，以及用户级 Hook、CLI 和 Skill。各项使用 `pass / missing / drifted / conflict / disabled / unknown`。同一清单在 `project doctor` 的 `injection` 字段回读，`injectionWarnings` 给出修复指引。Doctor 的接入检查按原规则决定退出码。`plan` 列出目标作用域、拟执行变更、跳过原因与 `planId`。`apply` 按当前配置重新核对并执行，输出执行结果和 `readback`。网页确认时传入预览的 `planId`，等价 CLI 使用 `--plan-id <完整计划 ID>`；本地计划变化后需重新预览。CI 和文档治理通过 PR 调整。

已配置的会话 Hook 另有 `configurationStatus` 和 `runtimeStatus`。Codex 仓级和用户级分别核对信任，并按默认会话的配置层读取 `features.hooks` 及旧名 `features.codex_hooks`。清单回读本机 Hook 声明和授权，某次会话实际触发的结果以该会话的记录为准。没有系统级配置且仅需判断这两个布尔开关时，控制端可直接回读。存在系统级配置，或用户及可信项目包含其他需客户端校验的启动设置时，Linux 控制端通过 Bubblewrap 在只读文件系统、隔离网络中运行本机 `codex features list`。诊断可核实系统安装前缀和账户 `~/.local` 前缀下的官方 npm 包及其配套原生程序。若会话选用 npm 脚本入口，控制端先只读确认其在会话 PATH 中选到的 Node 与当前运行的镜像一致，再用固定镜像启动诊断。无法确认该解释器时，清单显示待核实。原生 Codex 入口直接使用已确认的可执行文件。诊断子进程使用固定的系统 PATH。客户端来源无法确认、配置加载失败或诊断不可用时，运行时显示待核实。Codex 0.172 会忽略处理器 JSON 中的 `enabled: false`，运行时停用以生效的功能开关与 TOML 位置记录为准。已知事件格式有误时，同一文件内的 Hook 显示运行时待核实。普通仓以目录别名登记时，仓级授权按 Codex 列出的别名路径和处理器位置核对。用户级 Codex 澄清和 Stop 让位前会核对仓级命令的授权、脚本、PATH 中的 Node 解释器和实际使用的登记库。登记路径为链接工作树时，按 Codex 实际加载的主检出 Hook 定义核对，并通过 `runtimePath` 给出授权来源。Claude Code 和 Antigravity 的会话 Hook 配置通过时显示运行时待核实。这些只读结果随状态、预览和执行回读展示。安装、修复或卸载会影响 Codex 已停用的处理器位置，或移动其他处理器的授权时，预览标记跳过，执行前再次检查。授权文件无法读取且会改动处理器位置时同样跳过。仓级和用户级 Codex 声明含重复字段等无法无损改写的内容时，维护操作保留文件原文。共享卸载遇到位置保护、无法核清的用户配置或第三方对启动器的依赖时，保留共享启动器。

默认安装启用澄清、项目级 Git 钩子、Stop 和工具执行前护栏四项仓级开关，在源仓 Git 公共目录安装项目级 Git 钩子，并补齐用户级入口。工具执行前护栏只对带活跃任务绑定的受管工作树生效，命中 R1–R4 时拒绝，命令嵌套过深时也拒绝。若链接工作树的写者库或已绑定任务的登记库读取失败，Stop 暂缓交卷，工具执行前护栏拒绝本次调用。澄清 Hook 遇到状态库读取失败时跳过注入。恢复数据库可读性后可重试。项目级钩子每个项目一套 `pre-commit` 与 `pre-push`，只拦带任务绑定的受管任务树。历史仓级 Hook 可继续使用，缺失时由用户级 Hook 接管。注入保留 Git 跟踪的配置、外部 `core.hooksPath` 和用户自定义 Hook；源仓已有外部 hook 或外部 `core.hooksPath` 时不安装项目级钩子，并在清单里说明原因。同名文件或软链发生冲突时，可从清单定位。

在已登记仓库的任意 Git 子目录中可运行以下命令。将 `~/.local/bin` 加入 `PATH`，也可直接使用 `~/.local/bin/xieshu`。三端可显式调用 `xieshu-flow` Skill。Codex 会话按客户端的 `/hooks` 提示审阅新装或变更的 Hook。

```sh
xieshu status
xieshu doctor
xieshu injection status
xieshu clarification start my-topic
xieshu clarification open my-topic
xieshu issue-preview 96
TEMPORAL_ADDRESS=localhost:7233 xieshu task 96
```

项目卸载先用 `xieshu injection plan --uninstall` 预览，再运行 `xieshu injection apply --uninstall`。有在途任务或 writer claim 时卸载拒绝。项目卸载同步关闭澄清、项目级 Git 钩子、Stop 和工具执行前护栏四项开关，并清理可安全移除的托管项。共享 Git 公共目录还有其他需求者时，钩子条目返回 `retained` 和剩余清单。最后一个需求者退出后按安装指纹卸载。共享底座和原工单准入策略保留。重新注入会恢复四项开关。

卸载期间，登记库会拒绝对应作用域的新任务。若卸载进程意外退出或在写入阶段失败，后续准入和普通注入持续报告 `uninstall-recovery-required`。操作员须先确认原进程已退出、源仓没有仍在执行的 Git 子进程或钩子写入，再从控制端运行 `npm run project -- injection apply owner/repo --recover-stale-lease`。共享底座卸载中断时，用 `--user` 替代仓名。命令会在原作用域重装，项目级恢复也会清理遗留的 `git-hooks.lock`。重装与回读成功后恢复准入。

全局卸载用 `xieshu injection plan --user --uninstall` 及 `xieshu injection apply --user --uninstall`，需要 `sharedDependencies.count` 为零。已关闭四项开关且没有在途任务或 writer claim 的项目可以保留 active 登记。暂停项目仍按上述证据计算引用。

### 文档治理检查与补齐

用 `npm run workbench -- --profile document-governance` 单独启动治理页面；或用 `npm run workbench -- --project-admin --document-governance` 同时装配试验工作台、项目接入和文档治理。打开 `/xieshu/governance/`，选择已登记的仓库并点击「检查文档」。组合装配时也可从项目详情直接进入。按目标分支的完整 SHA 查看固定目录、现行规则及迁移计划。选择节点可查看原路径、目标路径和内容。完整 Agent 提示词始终可以查看和复制。检查前附有协枢的共用治理规范，检查后使用该计划固定的规范，并填入目标提交、冲突和迁移清单。治理改造会先建立固定目录，方案、调研和 ADR 按实际任务写入。另一种 tracker 的目录无需处理。旧的自定义落点配置作为历史资料迁入 `docs/other/`。

检查出改动后，点击「派 Agent 改造」并确认本次计划处理的文件。协枢核对仓库、完整基线和计划，在独立 Orca 工作树暂存可确定的改动，再由预留时固定的治理 Agent 处理冲突并提交本地候选。「改造进度」实时显示工作树、会话、候选和对应步骤，并列出本地候选的实际改动路径；计划外的改动连同差异一并列出，留待审阅。再次派同一计划会回读原 Run。派发需要本机 Orca 和 Temporal。工作台启动器在启用治理时管理同一队列的 Worker，重启后恢复轮询。自行嵌入 DSH 宿主时，独立运行 `npm run project -- governance-worker`，用 `governance-dispatch` 与 `governance-progress` 派发和回读。

原治理会话保留供审阅。若要卸载项目，先结束原会话，再用既有 `writer release` 核对释放。参数中的切片 ID 为 `governance`，操作 ID 为迁移计划 ID，Workflow ID 和工作树 identity 可从 `governance-progress` 回读。

```sh
npm run project -- governance owner/repo
npm run project -- governance-apply owner/repo /path/to/worktree <完整计划ID>
npm run project -- governance-local /path/to/worktree
```

第一条命令只读。维护者确认计划后，用第二条在目标提交的干净独立工作树执行迁移、改写可识别的 Markdown 引用和生成缺失规则。执行前重验项目、基线和计划 ID。计划有冲突时，从面板复制 Agent 任务，核对重名文件、复杂链接和生成入口。第三条读取工作树已提交的 HEAD，适用于迁移 PR 合并前复核。合并之后再核对主线目录。

项目的规则放在 `docs/document-governance.md`，任务卡、工单、分诊和领域规则放在 `docs/agents/`。无对应落点的旧文档迁入 `docs/other/`。正式方案用 Matt Pocock 的 `/to-spec` 写入所选 tracker，确认后按 `$mattpocock-skills:implement-spec` 推进实施与验收。工作台可核对 GitHub 模板或本地 `.scratch/` 布局。协枢真实交付沿既有 GitHub Issue 流程登记、派发和办理 PR。[目录与维护规则](docs/document-governance.md)

在「项目接入」可以搜索仓库、按状态筛选。项目详情列出当前步骤、目标分支与基线、可信清单摘要、精确路径、管理 PR 与候选 SHA，以及验证和运行依赖证据。「巡检筛选结果」刷新当前筛选中各页仍受管的项目。页面支持逐仓库确认接入、停用接单、生成并提交卸载计划，及输入开放 PR 编号和完整 SHA 验收接入。管理 PR 由维护者在 GitHub 合并，页面随后可核对回执。页面操作与上述 CLI 共用同一份状态。

## 每次迭代的流程试验

在 Linux x64 上运行 `npm run experiment:setup` 安装固定版本的 Temporal CLI。执行 `npm run experiment` 后打开输出目录里的 `report.html`，或让 agent 读取同目录的 `manifest.json`。默认用当前提交和它的第一父提交作对照。也可以指定两个已提交的版本。

```bash
npm run experiment -- --base <基线提交> --candidate <候选提交>
```

16 个场景组成以 `deliveryCoreV2` 为交付核的试验矩阵。S01–S10 直接运行一条单 PR 交付，S11 从受管工单默认入口运行一条交付，切片发布用该交付核运行子任务。清单的 `workflow` 记录为 `deliveryCoreV2`，工作台仍可回读以 `autoSinglePr` 归档的旧轮次。

S11 在临时项目登记库上，从已有 Issue 并发启动两个 CLI 进程。模拟 Orca 建树并启动会话后丢失回执。原 Run 进入待核对，两个进程停止。相同命令重启后沿原操作找回工作树与会话、接入任务对话、读取候选并核对关联工单的 PR。取证时原 Run 等待 CI。

S12 在真实临时 Git 工作树上启动独立的交付 CLI 进程。试验在模拟 Orca 收到启动请求后终止持有者进程，核对竞争、只读恢复、明确释放与旧操作重放。可从工作台回读申请者、持有者、拒绝原因、CLI 回执与模拟传输次数。

S13 用本地 Temporal 和真实 Git 工作树运行父 Workflow。A 的候选先通过，B 的会话送回错归属的回报。重启 Worker 后用原 Run 等待 B，回读重复和越界拒绝，确认 B 的合法候选后进入待整合。工作台关联两棵树、两份候选与 Temporal 原始事件。

S14a 和 S14b 分别以 `split` 和 `combined` 发布一组已验收的切片。两轮都在等待批准时重启发布 Worker，并使用临时 Git 远端与模拟 GitHub 核对 PR 数量、串错批准被拒及合并结果。

每次试验从 Git 导出两版源码，为每一版安装锁定的依赖，再用同一份试验驱动启动独立的本地 Temporal。S01–S10 使用真实的分离式门禁执行器、独立临时 SQLite、临时 Git 远端及 GitHub Activity。覆盖首绿、CI 失败返修、同一失败 SHA 重复回报、作者反馈回执丢失、返修推送回执丢失、合并回执丢失、首次建 PR 回执丢失、首次推送回执丢失、已知 PR 详情暂不可读，以及获批候选的重测暂时待定。回执丢失场景重启 Worker 后沿原 SQLite 意图键回读，核对反馈外发、Git 推送或模拟 GitHub 请求次数。返修推送已生效而 PR 详情仍返回旧 SHA 时，原 Run 等待 PR HEAD 确认后才检查修复候选。合并证据关联原仓库、PR、完整候选 SHA、人工批准和重测轮次。两侧分别保存 Temporal 历史、最终采样状态、意图及传输记录。Orca、GitHub 和人工决定使用本地夹具，合并仅更新临时远端。

报告列出产品提交、工作流及依赖锁摘要、试验驱动版本、Worker 构建、业务步骤与对应历史事件。归档清单保留业务步骤和关联事件摘要，完整历史随取证包保留。先看各场景的首处分叉，再用事件编号核对原始记录。缺少可比较历史时会显示原因。一侧已有工作流但场景失败，命令返回非零并保留已取得的证据。基线还没有该工作流时可以为候选建立首份记录。

本地可用 `node bin/product-flows.mjs --manifest <试验目录>/manifest.json` 预览通过的流程表。传入 `--out <文件>` 可另存预览。

本地记录默认位于 `$(git rev-parse --path-format=absolute --git-common-dir)/experiments/`，同仓库的工作树共享，重跑产生独立目录。需要指定位置时传 `--out <新目录>`。其他平台可用 `TEMPORAL_CLI` 指向现有的兼容 CLI。运行未提交的流程改动前，请先提交一个本地候选，报告会精确绑定该提交。

GitHub 在 PR 更新、推入 main 或手工触发时运行这组对照。新建或重新打开 PR 时与目标分支比较，随后每次更新优先与该 PR 的上一个候选比较。先前的提交通常可从 Git 历史取得；若强推后无法取得，使用目标分支并在 manifest 记录原因。main 推送使用推送前后的两个提交。完整证据包随 Actions 运行保留 90 天。默认分支启用归档工作流后，每次本仓 PR 或 main 试验的精简报告会追加到 `experiment-history` 分支，按提交、运行号与重试次数索引。

### 平台化隔离基线

```bash
node scripts/baseline-4449faf.mjs --smoke
node scripts/baseline-4449faf.mjs --samples 120
node scripts/baseline-4449faf.mjs --independence-only
node --test test/integration/baseline-4449faf-hooks.test.mjs
```

基线脚本将 JSON 摘要及 S11 回读证据写入临时目录，摘要中的 `reportPath` 和 `evidenceDir` 指向文件位置。正式采样每组默认 120 次，冒烟每组 1 次。冷路径从独立 Node 进程启动，热路径预加载后预热 8 次，报告 nearest-rank p50、p95、p99 和判定次数。锁竞争在两份夹具库上分别持有 60ms 的 SQLite `IMMEDIATE` 与 `EXCLUSIVE` 写事务，并采样四类 Hook 和第二个写者。每组的 `overlapped` 统计在持锁窗口内开始的观察调用，`missedOverlap` 统计错失窗口的次数。每个样本最多尝试 5 次，连续错失则退出并报错。

在默认 `npm test` 中，基线单测只验证 CLI 参数和工作区来源字段。上面的独立 Hook 集成测试执行真实冒烟采样，核对冷热路径、锁竞争统计和错失持锁窗口的处理。

只采样 Hook 可加 `--hooks-only`。独立性探针需要 Linux、Bubblewrap（`bwrap`）和 Temporal CLI，可用 `TEMPORAL_CLI` 选择二进制。探针在私有回环网络中复用 S11，核验 4328 在运行前后均无监听，通过 `npm run task -- --issue 17` 真实启动本地 Temporal 工单和交付 Run，使用 Orca、GitHub 替身及临时 Git 远端。两种探针都使用隔离配置。用 `--product <已安装依赖的检出目录>` 可采样另一个提交，例如 `4449faf`。默认要求产品检出干净，报告记录 `revision` 和 `dirty: false`。如需测量含未提交改动的检出，显式传入 `--allow-dirty`，此时报告以 `dirty: true` 标注工作区来源。

## 门禁管理工作台

「门禁管理」按交付 Run 核对全部七条门禁。页面顶部选择接入项目，下面两个视图共用项目、视图和交付 Run（Workflow 与 Run）的地址参数；刷新、前进后退与深链接按这些参数恢复选择。工作树不写入地址：页面按交付记录里的分支和工作树指纹，在本项目工作树列表里唯一比对原工作树。

- 「交付检查」（默认）：首屏先给出所选 Run 的当前阶段和最先需要处理的门禁，再按提交前、候选推送前、合并前列出全部规则。每条规则用原 Run 的执行证据说明命中路径、候选与基线 SHA、CI 检查名和事件号；证据链接打开「真实交付」中同一 Run 的确切事件。签收记录缺少执行事件时不把任何规则标成通过。
- 「项目规则」：顶部「项目级 Git 钩子」卡片列出源仓、钩子目录与 `core.hooksPath` 的当前取值，可刷新状态、安装或恢复、卸载。项目级规则平级排列，摘要显示当前配置；展开可核对策略来源、命中处置和已有配置操作。路径白名单沿用已验证的编辑表单，敏感路径规则与例外仍由可信控制端 CLI 管理。

项目当前设置与已登记工单的固定策略分开显示：编辑白名单只影响之后登记的新工单，已登记 Run 沿用开工时固定的清单与策略。

```sh
npm run workbench -- --profile precommit
npm run workbench -- --profile project-admin --precommit
npm run workbench -- --profile observe --precommit
```

独立启动时可核对项目当前设置、登记工单的固定策略和项目级 Git 钩子；观察 profile 提供真实交付回读，可选择具体 Run 核对发布历史、同一 PR 与完整候选 SHA 的 CI、批准与合并。宿主装配门禁诊断插件时，导航显示「门禁诊断」。

项目级 Git 钩子的安装、状态与卸载也可用 CLI：`npm run project -- git-hooks status|install|uninstall owner/repo`。它只读源仓公共目录里的 writer claims 判断哪些树受管，主检出、澄清树、审查树与手动 writer 树不受影响。

[插件装配](docs/reference/dsh-plugins.md#门禁管理) · [项目级 Git 钩子](docs/explanation/design/precommit-smoke.md)

## 试验可视化工作台

在安装了 DSH CLI `0.2.2-rc.5` 的主机上执行以下命令。需要安装宿主时可运行 `npm install -g @deepseek-ai/dsh@0.2.2-rc.5`。

```bash
npm ci --ignore-scripts
npm run workbench
```

默认的 `experiment` 配置提供「运行本版试验」。只需验收或回看证据时，可使用观察配置。

```bash
npm run workbench -- --profile observe --port 4329
```

在 <http://127.0.0.1:4329/xieshu/experiments/> 可以打开相同的轮次、真实任务和事件直链。观察配置仅装配记录和工作台，页面隐藏运行按钮，服务端对 `api/experiment` 的启动和状态请求返回 404。显式选择试验配置可用 `--profile experiment`。

左侧导航的「CI 全景」打开 <http://127.0.0.1:4329/xieshu/ci/>：按仓库观察多个 GitHub 项目的 Actions 运行统计、触发链、时间线、workflow 明细与失败记录。数据由服务端经 `gh` CLI 读取并短缓存，页面按所选间隔轮询实时刷新；项目清单可在页面上添加或移除，保存在仓库根的 `.xieshu/ci-projects.json`，默认预填本仓与验证仓；workflow 职责说明以 profile 配置为准，重新装配即生效。该插件只读取 GitHub，不写入任何仓库。

打开 <http://127.0.0.1:4328/xieshu/experiments/>。点「运行本版试验」会执行当前本地提交与父提交的固定场景，记录进入同一轮次列表。选择一次运行和一个场景，按模式层、领域层或引擎层查看两版流程的执行顺序、首次分叉和步骤详情。每行右侧的状态区分调度、返回、失败和待核对。选中步骤后，默认「阅读视图」用一句话说明这一步发生了什么。本地捕获还会从对应的 Temporal 事件中提取发生时间、仓库、分支、PR、SHA 或活动尝试等已记录字段。可点关联事件回看调度与启动，再核对步骤的输入、判断、输出和适配器操作。切到「Agent 视图」可查看同一步骤的投影 JSON，本地捕获还可展开原始事件。也可以选择另一轮历史候选作对照。层内对比会定位第一处步骤或子步骤差异。两侧证据粒度不同时，页面会提示原因。点击本地步骤可回读对应的 Temporal 历史事件；本版本产生的长期归档包含三层步骤投影；较早的精简归档仅展示当时保存的业务步骤。

固定试验的场景列表按当轮记录展示。S01–S13、S14a、S14b 是跨轮稳定的场景编号。Temporal 事件号归属于各自的 Run；S12 的账本事件号归属于资源端 SQLite 账本。每行同时列出试验结果和版本差异。两侧试验都通过时，业务步骤仍可能分叉。点击「第几步分叉」可展开两侧对应步骤，再分别点击事件号查看详情。切换历史候选后，列表随对照版本更新。旧轮次缺少某个场景时，对应侧显示「无记录」。

工作台默认读取仓库共享的 Git 试验目录、主工作树的 `.xieshu/reports` 和已获取的 `experiment-history` 分支。运行 `npm run workbench:sync` 后点击刷新，可看到远端新增记录。自定义报告根目录和端口可用 `npm run workbench -- --reports /path/to/reports --port 4329`。agent 可读取相同地址下的 `api/runs` 及 `api/runs/<key>`。

从左侧导航进入「真实交付」，上方保留所选任务的会话绑定、候选、CI 和 GitHub 合并信息。下方左栏在项目下拉框下选择任务，默认是「全部项目」；下拉框合并已接入项目与交付记录里的仓库，已接入但尚无交付的项目也会列出。选择仓库后只显示该项目的任务，没有记录时清空上一任务的摘要、事件轨迹和详情，并提示「该项目暂无交付记录」。选择写入链接的 `repo` 参数；任务、Run、事件直链、复制事件链接、刷新和浏览器前进后退都保留当前项目，旧的只含 `delivery`、`runId` 或 `event` 的链接仍按「全部项目」打开。没有装配项目接入插件时选项来自交付记录，浏览不受影响。中栏默认显示完整交付时间线，右栏展示所选事件详情。轨迹行首是事件号和层次，事件名称下方是说明，状态图标和文字靠右。Temporal 沿用 Workflow 历史编号；外部记录使用带 Orca 或 GitHub 前缀的工作台编号，GitHub 检查步骤沿用作业内步骤号。行间时间表示相邻记录的时间差，缺少时间的记录单列。「只看签收重点」按会话与候选、检查与批准、合并与终态三个环节列出相应事件。[试点 PR #4 的完整时间线](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01)

在事件轨迹上选择「全部」「模式层」「领域层」或「引擎层」，也可以同时勾选「只看签收重点」。例如筛选领域层重点，可连续核对发布 PR、CI 通过、合并前复核与合并回执。点开其他层的关联事件会切到对应层，浏览器后退可恢复先前的筛选和事件。[试点 PR #4 的领域层签收重点](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&layer=domain&view=highlights)

选择一行后，右栏保留事件的来源、精确时间、类型和全部已公开字段。完整 Temporal 历史还可按输入、判断、输出回看步骤，点击关联事件核对前因后果。展开「查看事件投影 JSON」可核对页面使用的数据，复制事件链接可直达该事件及当前筛选。在窄屏上用「任务」「事件轨迹」「事件详情」切换。[试点 PR #4 的合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46)

观察正在交付的任务时，让工作台连接交付 CLI 使用的 Temporal 服务。例如，在运行 `npm run task` 的机器上启动只读工作台：

```sh
npm run workbench -- --profile observe --port 4329 --temporal-address 127.0.0.1:7233
```

启动器也接受 `TEMPORAL_ADDRESS`。打开「真实交付」，刷新后即可看到该服务中的协枢任务。任务详情随运行显示 PR、候选完整 SHA、CI 及当前等待状态。事件直链的 `runId` 和事件号共同标识一次执行中的事件。任务入口可查看最新执行。连接中断时仍可打开本地签收记录。

已签收的任务来自当前版本的 `docs/history/*-signoff.json`。同一 Workflow 在列表中占一行，同一 Run 已有归档时优先使用签收证据。签收新任务时按现有索引格式记录 Workflow ID、Run ID、会话指纹、候选、重点事件编号及原件的 SHA-256。主工作树的 `.xieshu/signoff/<workflowId>/` 可保留 Temporal 历史 `history-final.json`、Orca 原件 `orca-create.json` 和 `session-candidate.json`、GitHub 原件 `candidate-ci.json` 和 `github-final.json`。工作台核对文件摘要及其与本单的关联。缺少完整历史的机器仍可查看索引留下的签收摘要和本机留存的其他来源。agent 可以读取同一入口下的 `api/deliveries`、`api/deliveries/<workflowId>` 及 `api/deliveries/<workflowId>/events/<key>`。Temporal 使用事件编号，外部来源使用时间线返回的稳定标识，例如 `github-merged`。[签收索引示例](docs/history/claude-task-signoff.json)

`npm run workbench -- --dump-config` 可核对当前 DSH profile 的组合结果。[插件装配与三层职责](docs/reference/architecture.md#dsh-插件装配)

## 工作树盘点与补名

「工作树」页盘点同一 Orca 环境的工作树与目录工作区，回答每棵树是谁建的、绑定到哪次切片、整合、调查或会话、显示名是否已生效。协枢树按建树标记、分支、登记记录、写者声明和历史父子关系互证；手动创建、外部导入、主工作树和目录工作区沿用各自名称。证据不足的树显示「来源待确认」并保留原名，名称形似工单号或仅关联 Issue 的其他树同样要先核实。

```sh
npm run workbench                                   # 主工作台，导航含「工作树」
npm run workbench -- --profile flow-plugins         # 只启动流程插件、调查审批与工作树页
npm run project -- worktree-inventory               # 只读盘点
npm run project -- worktree-name backfill           # 存量补名试算，不改 Orca
npm run project -- worktree-name backfill --apply   # 按试算结果补名并记录
npm run project -- worktree-name retry <工作树 identity>
```

打开 <http://127.0.0.1:4328/xieshu/flow-plugins/worktrees>，按「协枢树」「来源待确认」或「命名待补」筛选，展开明细核对原生身份、建树标记与原操作键。页面只回读，不改显示名。

补名只处理来源已核实且仍沿用协枢初始名称的协枢树，人工命名一律保留。父树已移除的 Worker 树按历史父子关系与写者声明核实，没有角色证据时只用「工单 #编号 · Worker」。每次续办先读 Orca 核对现值，已生效的回读结果确认完成；Orca 拒绝、超时或回读不明时记为待补并保留原因，沿原身份再次续办，不重发。`--apply` 和 `retry` 会改 Orca 显示名并写登记库，由操作员确认后执行。[命名规则与记录](docs/reference/architecture.md#项目接入和退出) · [页面装配](docs/reference/dsh-plugins.md#流程插件)

## 门禁诊断工作台

诊断插件从同一个入口核对已装载的门禁，把两类证据分开呈现。「真实项目健康」只读查看已登记项目与绑定的 Orca 工作树上的安装状态和执行证据；「隔离冒烟」在临时 Git 夹具与替身传输里复测门禁是否仍按声明生效。探针不安装、启停、提交或推送，也不写入项目登记、GitHub 和现有交付 Run。

```sh
npm run workbench -- --profile gate-diagnostics
npm run workbench -- --profile precommit --gate-diagnostics
```

打开 <http://127.0.0.1:4328/xieshu/gate-diagnostics/>。「规则目录」按执行时机列出每条规则的英文 · 中文名称、作用、命中后果和记录落点。「真实项目健康」选择登记项目与工作树后给出各门禁的状态、读取时间和来源，证据不足时显示待验证；要读取发布前门禁的执行证据，按[试验可视化工作台](#试验可视化工作台)的方式提供 Temporal 地址。「隔离冒烟」可对单条或全部支持的门禁执行，逐条报告预期与实际。与门禁管理同宿主时，两页通过左侧导航互相进入。

不用工作台时可直接调用 CLI：

```sh
node bin/project.mjs gate-diagnose catalog
node bin/project.mjs gate-diagnose health <owner/repo> <工作树 identity>
node bin/project.mjs gate-diagnose smoke [<门禁 ID>]
```

新增门禁只需在 provider 目录增加声明和实现，目录、页面和路由随之生成。[设计与复测](docs/explanation/design/gate-diagnostics.md)

## 任务对话工作台

4330 沟通服务独立于 Cordis/DSH。可选的 `node bin/im-connector.mjs --config <path>` 用低权 `source` 凭据接入外部 IM，只提供查询和普通留言。连接器独立持有通知队列，停机时 4330、4328 和交付流程继续运行。 [连接器操作指南](docs/how-to/operator-communication.md#独立外部-im-连接器)

每个已绑定的工单或独立任务有一位任务主 Agent。用户与它在同一条对话里留言、提问和答复，并能分辨答复是「已保存」「任务主 Agent 已读」还是「已回传结果」。沟通事件由独立的控制端进程保存，工作台只是入口之一：停用工作台宿主后，任务主会话仍可经命令行和会话 Hook 往返。

```sh
npm run project -- communication serve                      # 控制端沟通接口，默认 127.0.0.1:4330
npm run workbench                                           # 主工作台，导航含「任务对话」
npm run workbench -- --profile communication --port 4329     # 只启动任务对话页
```

打开 <http://127.0.0.1:4328/xieshu/communication/>，按仓库选择事项。受管项目的新单工作树工单派发确认后自动接入任务对话，右栏先展示启动事件。原主 Agent 提交首版草稿后，右栏展示版本、已定事项和未决问题。工单定稿回执经原会话确认之前，留言和答复仍由原会话受理。管控开启时可对草稿条目提议修改或在请求卡里答复。提交答复后状态依次变为「答复已保存」「任务主 Agent 已读」「已回传结果」。交付结果可附合并或部署的原始回执。页面可见时每 3 秒刷新，提交结果不明时沿用原操作键重试，不会重复记录。

工作台与原会话分别取得机器授权。会话 Hook 自动取件，原主会话在实际收到后显式确认已读，再关联原答复回传结果。全局 `workbench-control` 决定用户从工作台还是主会话办理，切换后旧入口的新增提交被控制端拒绝。工单在定稿回执经原会话确认或开工接入后按全局管控办理，确认时原会话拿到直达该事项的链接。命令行、接口与排障见[操作指南](docs/how-to/operator-communication.md)，装配与验收见[任务对话插件](docs/reference/dsh-plugins.md#任务对话)。

## Agent 配置

「Agent 配置」页在 `/xieshu/agents/` 展示全局和已登记仓库的配置。它随 `observe`、`experiment` 装配，也可用 `--profile agent-profiles` 独立启动，或以 `--agent-profiles` 与其他页面组合。先运行 `npm run project -- communication serve`，按授权范围为宿主配置工作台凭据。全局配置要求凭据覆盖全部已登记仓库。 [装配与接口](docs/reference/dsh-plugins.md#agent-配置)

```sh
npm run project -- agents catalog
npm run project -- agents models --agent codex --role review --repository owner/repo --refresh
npm run project -- agents list --repository owner/repo
npm run project -- agents configure review --repository owner/repo --agent codex --model '<模型ID>' --effort high
npm run project -- agents reset review --repository owner/repo
```

配置或重置时省略 `--repository` 即修改该角色的全局配置。角色按仓库、全局角色、仓库 `default`、全局 `default`、`XIESHU_ORCA_AGENT`、内置 Claude 的顺序选择允许的配置。观察者可在事项级覆盖，候选审查也可回读旧仓级设置。支持 Claude、Codex 和 Antigravity。只读验收和观察者限 Claude 或 Codex，观察者只接受本地执行可用的思维强度。

目录读不到时可输入自定义模型 ID。`--model ""` 和 `--effort ""` 分别清除显式模型和强度，交给 Orca 或只读客户端使用默认值。指定思维强度需要显式模型。切换 Agent 会清除旧模型和强度，切换模型会清除旧强度。用 `reset` 恢复整条配置的继承。已经固定执行配置的任务沿原快照办理。

## 观察者情报

打开 <http://127.0.0.1:4328/xieshu/observer/>，为已绑定原主会话的 Issue 选择观察者。类型和名称来自该会话所在的 Orca 工作树。本机 Codex 和 Claude 可执行只读核对，最近的记录保留当时的承办类型、结论和原回执链接。配置按 Issue 保存在沟通控制端，关闭页面后仍有效。

原主会话在中断后恢复、准备报告整单交付时收到核对回执。负责人可以回读已核事实和缺项，再沿当前入口办理交付。独立页面用 `npm run workbench -- --profile observer` 启动。[配置与复测](docs/how-to/operator-communication.md#观察者核对)
