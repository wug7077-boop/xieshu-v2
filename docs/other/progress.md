# V2 实施进度

本页是 V2 的当前进度入口，记录最近验收的产品基线、覆盖范围和下一项建议。阶段变化时更新当前判断；完成验收后追加结论，保留历史条目及其提交、试验轮次和归档链接。按场景查阅已验收流程和流程债见[产品流程清单](../reference/product-flows.md)。方案的取舍与阶段出口见[三层重设计原提案](../history/redesign-proposal.md)，旧仓规则的复用入口见[架构说明](../reference/architecture.md#旧仓仍可复用的业务规则)。

## 交付验证上线核对 · 2026-11-30

- 产品仓 [PR #161](https://github.com/wug7077-boop/xieshu-v2/pull/161) 合入 `31f71327300360fdf1d8573a7dd9eea6bfceb246`。GitHub 上的 [交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46382570544) 执行完整集成回归并上传组合版本回执，[流程对照](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46382570585) 通过。产品仓 `main` 要求 GitHub Actions 的 `delivery-checks` 通过，要求候选分支与主线同步，管理员受同一规则约束。
- [验证仓 #40](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/40) 使用专用 Orca 工作树和隔离 Temporal，由试跑提供已提交候选，实际执行 GitHub 发布、CI、重测和合并。正例 [PR #42](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/42) 在[同一运行的第二轮](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/46383663783/attempts/2)通过后才合入试验分支，合并提交为 `cb8785ed1478daa447d6cd4b24805fe5d3e2c11f`。
- 反例 [PR #41](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/41) 的[第二轮检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/46383663615/attempts/2)通过，但 GitHub 提供的合并快照仍使用旧基线。协枢据此停止交付，PR 保持开放。试跑时推进到的[基线提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/1432ffbb39b3a8d54e66a178f83606dd0c154491)单独保存。恢复试验基线后完成正例。

工作台管控总开关已在隔离环境验证双入口切换，同一预览可在停用后由主 Agent 记录批准。证据见[总开关冒烟记录](../history/2026-11-28-workbench-control-smoke.md)。

## 普通开工自动登记候选核对 · 验证仓 #29 · 2026-11-29

北京时间 10:39 已回读正式沟通端 4330 和 `xieshu` 启动器，均运行包含 #132 的 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe`。

验证候选 `e2a165a2b147b77e7b7f2b31b1bf9b9d562ffe14` 从原 Orca 主会话运行普通 `xieshu task 29`。开工前没有绑定或续办计划。原登记 Run `01a22535-8490-7e5c-acf6-1ed91216eed8` 在事件 19 完成任务对话接入、绑定与默认续办登记，然后在事件 23 启动独立 Worker 的交付子 Run `01a22536-39c7-7938-ad09-7106e1d9ce13`。 [验证工单 #29](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/29)

北京时间 10:52:14，交付子 Run 因测试基线前进结束，PR 创建未开始。10:52:22，原 Orca 入口向原空闲主会话投递了一条续办邮件 `msg_58092934f65c`。主会话认领、核对 Worker 报告及完整候选 SHA `efad7d043197e181dba7d4f50d5d2253db32ad45`，10:54:00 写入任务对话事件 2。原登记在保存该 `blocked` 回执后于 10:54:10 关闭。原始历史、办结回执和 Git bundle 归档在 `~/.local/state/xieshu/standard-start-continuation/pilot`。

候选 `dab5c8219009d54d57e82a2baef1cc89534cbd74` 的隔离回归验证了已固定的原会话暂不可达时等待恢复，以及 SQLite 登记已保存但 Activity 回执丢失时沿原回执继续。隔离回归和架构检查通过，#123 的原登记与交付历史均可重放。本机全量单测 559/561，注入回读和 Stop P95 两项在 `144d944` 基线也失败。日志归档在 `~/.local/state/xieshu/standard-start-continuation`。

## 任务对话批准调查并在原 Run 派发 · #122、#129 · 2026-11-29

PR #130 首次正式发布时，工作台 4328、沟通服务 4330 与本机调查命令均使用合并提交 `64f5ad6d98b4e5fa5510aee0bb5e5aef4d3cfd95`。沟通服务在发布树中持有专属 Orca 终端，systemd 监管其 Node 主进程。直接从 systemd 启动时缺少发件身份的首次尝试保留原操作键待核对。[PR #130](https://github.com/wug7077-boop/xieshu-v2/pull/130) · [交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46186691051) · [迭代试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46186691096)

正式任务对话 `approval-release-130-live` 的第 4 至 8 条事件依次记录预览、单击批准、等待、派发和结果。绑定会话在原 Run `run_113f20a251d1` 启动了唯一任务 `task_a02b15bae40d`，Worker 回报 `README.md` 的「开发与验证」位于第 24 行。重启沟通服务后，历史事件和任务数一致。「调查详情」可回读结果，旧批准接口返回 HTTP 403。[验收记录与本机归档位置](https://github.com/wug7077-boop/xieshu-v2/issues/122#issuecomment-7248494540)

普通工单 #133 在同一任务对话完成了前端实测。该工单最初只有 Temporal 登记，首次预览提示缺少原生 Orca Run。原会话在批准前初始化 `run_a5ed41178baa`，操作员在任务对话第 3 条直接批准一次。第 4 条记录批准，第 5 条等待原会话空闲。约 83 分钟后原会话空闲，4330 自动通知。等待期间 4330 重启，派发键保持一致。第 7 条记录原 Run 派发的唯一 Worker `task_14eb493d6fd0`。原会话把结论写入第 8 条，同一浏览器页面自动显示结果。固定版本 README 中的短句只在第 254 行出现一次。重新打开审批卡和「调查详情」均可回读。验收前后的 Temporal 登记 Run 均为 `01a224f1-d7d7-748d-b2fa-581bcfb54575`。[工单实测与原始证据](https://github.com/wug7077-boop/xieshu-v2/issues/122#issuecomment-7250505825) · [任务对话第 8 条](http://127.0.0.1:4328/xieshu/communication/?repository=wug7077-boop%2Fxieshu-v2&thread=issue-133-79e460ad11d5e726efa62545#event-8)

## 首次发布阻断后的主会话续办 · 验证仓 #28 · 2026-11-29

修复候选 `888f51f0ce42e1eec394b35cbfa279821f619147` 在交付终态保存完整候选 SHA 和原报告编号。原登记保留这项只读待办，沿原 Orca 唤醒、认领和回传流程办理，再收尾。实测使用验证仓专用目标分支、隔离 Temporal 和登记库以及原生 Orca 控制终端。 [验证工单 #28](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/28)

北京时间 04:27:54，交付 Run `01a223d5-2108-7563-8cf6-230572d3b70d` 因 `base-diverged` 结束，未创建 PR。04:28:00，原续办入口向原空闲主会话投递一次，邮件 `msg_2c7b847e76d5`。原主会话核对 Worker 回报、候选 `f65f9897dbf38939468f0f826196848044ac9eee` 和远端基线，把结果写入任务对话事件 2。04:31:26，原登记 Run `01a223d4-cecb-71eb-968d-96673081e219` 在保存 `blocked` 回执后关闭。现场证据归档在 `~/.local/state/xieshu/continuation-terminal-drain/pilot-acceptance.json`。

验证仓 #27 在脱离 Orca 终端的系统服务中运行。交付终态待办得到保留，原生发送因 `no_active_sender_terminal` 未投递。#28 在专用 Orca 控制终端完成同一路径。隔离回归复现旧版提前关闭，修复后通过。#123 的原登记和交付历史共 593 和 22,132 个事件，均可重放。架构检查通过。全量单测 531/533，注入回读和 Stop P95 两项在修复前基线同样失败。 [验证工单 #27](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/27)

标准流程试验复跑 `2026-11-28T20-37-20-954Z-9336d054` 的基线和候选各 16 个场景通过，16 项对照结果一致。GitHub 和 Orca 的试验响应由夹具提供。首轮候选 16 个场景通过，基线执行器超时并留下切片查询超时记录。两轮分别归档在 `~/.local/state/xieshu/continuation-terminal-drain/experiment-retry` 与 `~/.local/state/xieshu/continuation-terminal-drain/experiment`。

## 工单主会话自动续办 · #117 · 合并与试点验收 · 2026-11-29

PR #125 将获批候选 `0ffbf783f4fcdf5cf9b9099baf5d929b8b39d58e` 合入 `main`。协枢原交付 Run 和 GitHub 回读到同一合并提交 `892734a6cecf8f94b0dbee25261bb806a0796d97`。决定 `approve-issue-117-pr125-0ffbf783f4fc` 绑定本仓、PR #125 和完整候选 SHA。北京时间 00:55 合入，#117 随后自动结项。 [PR #125](https://github.com/wug7077-boop/xieshu-v2/pull/125) · [原 Run 接收批准 #9384](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-117-79e460ad11d5e726efa62545&runId=01a222c3-e343-701e-b46f-41c95bedfac6&event=9384) · [合并回执 #9400](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-117-79e460ad11d5e726efa62545&runId=01a222c3-e343-701e-b46f-41c95bedfac6&event=9400)

候选全量单测 525/525、架构检查、隔离续办复演及旧登记 Workflow 重放通过。远端交付检查与流程对照都通过。轮次 `2026-11-28T16-09-11-573Z-369961f2` 的基线和候选各 16 个场景结果一致，外部响应由夹具提供。 [交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46163582812) · [流程试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46163582813/artifacts/15270074613)

真实试点 #123 在隔离控制端使用实际 Orca 会话、Temporal 和 GitHub 只读查询。答复保存后约 27 秒，原会话认领同一待办，随后留下已读和实际办理回执。正式工作台和沟通服务的部署另行取证。 [试点回执与 AC1–AC6](https://github.com/wug7077-boop/xieshu-v2/blob/892734a6cecf8f94b0dbee25261bb806a0796d97/docs/history/issue-117-main-session-continuation.md)

**#117 本单的接续回读。** 交付 Worker 在旧控制端启动。原登记 Run 的历史没有续办登记或投递，生产登记库没有本单的任务对话绑定。Worker 交卷后由原交付 Run 发现候选并发布，协调会话靠主动回读接手。#123 的真实试点验证了答复唤醒。候选和 CI 唤醒仍以隔离复演为证，本单未形成真实 Worker 交卷后唤醒原协调会话的回执。合入版本仍要求先绑定原主会话并登记续办计划。 [续办接入说明](https://github.com/wug7077-boop/xieshu-v2/blob/892734a6cecf8f94b0dbee25261bb806a0796d97/docs/how-to/operator-communication.md#工单主会话自动续办) · [本单首次推送 #3791](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-117-79e460ad11d5e726efa62545&runId=01a222c3-e343-701e-b46f-41c95bedfac6&event=3791)

### 4330 正式部署与 #123 验收 · 2026-11-29

北京时间 01:11 将 4330 沟通服务切到 #117 合入版 `892734a6cecf`，01:12 将 #123 控制器切到同一版并恢复原交付 Run `01a222c5-7cc3-7596-b4fb-b760dc1a1a0d`。在原登记 Run `01a222c5-45ca-72ae-831b-81cbbb0c0cff` 上绑定发起 #123 的原 Codex 会话，登记候选 SHA 核对待办。4330 在 03:06 短暂切到包含 #117 的后续版本 `4e57609dd8de`，03:14 恢复为 #117 合入版。两次均使用原登记库。

03:51:01，原交付 Run 收到 Worker 候选 `4a8ce7aaabba1a39e2f153cb66386725d289571f`，与工作树 HEAD 一致。推送前门禁发现候选包含开工基线 `a2cc539`、缺少当时远端 `main` 的 `161d359`，返回 `base-diverged`。03:51:04，交付 Run 以 `reconciliation-required` 结束，PR 创建未开始。 [读取候选 #22120](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-123-79e460ad11d5e726efa62545&runId=01a222c5-7cc3-7596-b4fb-b760dc1a1a0d&event=22120) · [推送前门禁 #22128](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-123-79e460ad11d5e726efa62545&runId=01a222c5-7cc3-7596-b4fb-b760dc1a1a0d&event=22128)

原登记 Run 的观察活动读到了该候选和空闲的原主会话。交付 Run 的结束事件先进入登记 Run 历史（#583），收尾撤销观察（#587），观察结果（#589）未落成唤醒待办。登记 Run 最终回执（#593）保存续办为已关闭，投递、认领和办理回执均为空。**本轮完成正式部署与接入，真实候选自动续办验收未通过。**

## 主 Agent 与用户的沟通事件插件 · #102 · 合并与 4328 部署 · 2026-11-28

PR #104 将批准的候选 `c724b43721799351be735d7aeb744f9816823686` 合入 `main`。GitHub 和协枢原交付 Run 回读的合并提交均为 `8ffff08a1b53a706541f47352433a74c12213778`。候选全量单测 494/494、架构检查、隔离端到端 88 项断言和两项远端检查通过。固定流程两侧各 16 个场景，结果逐项一致。[合并与部署验收](https://github.com/wug7077-boop/xieshu-v2/pull/104#issuecomment-7231679526) · [主线试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46092991354)

验证仓 #24 在独立工作台上完成了真实往返。工作台答复保存为事件 13，原工单主会话恢复后确认已读，并以事件 14 回传。同仓独立终端也完成了收发，对照事项保留一条未读事件。产品工单 #102 和验证工单 #24 均已关闭。[验证仓回执](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/24#issuecomment-7228408920)

北京时间 09:25，正式工作台在 4328 加载合并版本，独立沟通接口运行在 4330。浏览器可选择全部 3 个登记仓库，工作台管控已开启，上线时各仓库均有 0 条已绑定对话。10 个工作台页面回读 HTTP 200，原有 5 项流程插件的开关状态一致。原 #23 调查批准的决定时间、来源、绑定和草稿与切换前一致。正式端口验收使用只读操作。[4328 验收记录](https://github.com/wug7077-boop/xieshu-v2/pull/104#issuecomment-7231679526)

## 项目级 Git 钩子 · #133 · 恢复本地候选 · 2026-11-29

本节记录 #124 项目级 Git 钩子的恢复候选。原候选 `9848ec89d09042dd640212a85be756ff6f0eeba5` 基于 `a2cc539fcec251b25d4c9c7fea94d4112b194f04`，首次发布被推送前门禁以 `base-diverged` 拒绝，交付 Run 与登记 Run 以 `reconciliation-required` 结束，候选没有发布。本单在当前主线上重新接入原候选并复测；目标、范围、方案与 AC1–AC8 沿用 #124，下一节保留原候选的验收记录。本单分三步：先在 `eb0979a3f4b131315480a5daa0ceeb7e74f77431` 上接入原候选；回报前主线两次前进，又先后合入 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe` 与 `be147cb0a8c17b4f5737a9529e390fb598f1f49a`。下面「接入原候选」到「忙库与真实仓」七条是接入当轮的记录，「主线前进与接续」起是接续后的记录，验收表取接续后的结果。本节记录候选的接入、验收与合入结果，真实项目的安装与在途工作树的过渡仍待操作员办理。 [工单 #133](https://github.com/wug7077-boop/xieshu-v2/issues/133)

- **接入原候选**：工作树起点 `eb0979a3f4b131315480a5daa0ceeb7e74f77431`，`git cherry-pick a2cc539..9848ec89` 接入 3 个提交：`8bcd9f2192b706c12abf160ffff8e0142bb36ecc`、`95bc176579e16e683619f76f15b64759cf50f925`、`d328f39632d5aee8ed0ea08804f2ba8c483d1fd5`。实际冲突两处，都在参数行：`src/agents/issue-worktree.mjs` 与 `src/control/run-issue-task.mjs` 两侧保留，主线的 `communicationControlRoot` 与原候选的 `enableGitHooks` 同时存在。起草时预计的第三处 `docs/other/progress.md` 自动合并，两侧内容都在。
- **复核自动合并**：原候选改动 64 个文件，其中 53 个主线没有再改，新候选相对主线的增删行与原候选逐行相同。两侧都改动的 11 个文件里，10 个的增删行与原候选相同，包括 `gate-rules.js` 里主线新增的 `awaiting-task-conversation` 一行；`issue-worktree.mjs` 只差上面那一行冲突结果。两条进度记录提交的补丁与原候选相同。
- **衔接主线新增代码**：主线在 `a2cc539` 之后于 `src/` 新增 10 个模块，分属工单续办、调查唤醒与原会话邮件，不含 writer claim 的登记、任务绑定或钩子装配。任务对话接入是登记 Run 在原会话回执之后的一步，与钩子开关同在建树计划里固定；受派会话的提示词带任务对话命令，派工登记 claim 时仍按原候选写入任务绑定。删除边界不变，没有恢复树级钩子装配、`config.worktree` 绑定或树私有目录快照。
- **首轮重取的检查**：在 `d328f39632d5aee8ed0ea08804f2ba8c483d1fd5` 上，全量单测 532 项全部通过，架构检查 224 个模块、827 条依赖通过。会话 PATH 下同一套单测有 1 项未通过：`test/project-injection.test.mjs` 第 1 个用例在临时 home 里回读启动器时，命中本机 PATH 上已安装的真实启动器 `~/.local/bin/xieshu`（`other-entry-with-same-name`）；把该目录移出 PATH 后通过。固定流程对照轮次 `2026-11-29T01-43-32-777Z-e45114a6` 的基线 `eb0979a3f4b131315480a5daa0ceeb7e74f77431` 与候选 `d328f39632d5aee8ed0ea08804f2ba8c483d1fd5` 两侧通过，16 个场景结果一致。
- **定向试验**：普通工单、严格白名单、模式引入前的清单三个工单路径试验与切片钩子试验在候选上通过，派工登记的 claim 带角色、建树基准与路径策略，工作树私有目录没有协枢文件，直推被拒且远端零写入。主线新增的任务对话阻断恢复试验（`XIESHU_TASK_CONVERSATION_TRIAL=blocked`，与 `XIESHU_ISSUE_ADMISSION_TRIAL=managed` 同用）通过：凭据目录被占时，登记 Run 停在 `awaiting-task-conversation`，不启动交付子流程，也不写线程；解除后沿原登记恢复，线程绑定原主会话。
- **驱动修正**：任务对话阻断恢复试验首轮只设了 `blocked` 一个变量，项目未登记，预留请求不带任务对话接入，登记 Run 按设计直接进入交付，驱动等待 90 秒后超时。这是驱动的调用方式问题，首轮日志保留，不计为通过。浏览器冒烟首轮因取证脚本把两个钩子脚本当成控制树文件的逐字节拷贝而中断；忙库取证脚本前两次分别因 Git 读不到配置时的失败形态、解除占用后提交了清单外文件而误判。三处都只改了取证脚本，产品代码没有改动。
- **浏览器冒烟**：独立宿主、隔离登记库与 Orca 替身上，真实浏览器经「项目规则」顶部的入口完成安装、刷新与卸载，22 项断言通过。安装后 `core.hooksPath` 指向夹具源仓公共目录下的钩子目录，检查器闭包与控制树逐字节相同，令牌为 `0600`；同一源仓里带任务绑定的任务树提交被拒，没有绑定的兄弟树照常提交；卸载后源仓配置文件与安装前逐字节相同。门禁管理页只有「交付检查」「项目规则」两个视图，门禁诊断目录只有交卷自检与发布前门禁的三个条目。页面没有报错，也没有失败请求。
- **忙库与真实仓**：另一个连接占住 claims 库时，受管任务树的提交与推送各在约 10 秒后被拒并提示 `database is locked`，目标裸仓零引用；解除后，范围内的提交放行。本机 `xieshu-v2` 与 `xieshu-v2-pilot` 两个源仓在取证前后都没有 `core.hooksPath`、没有非样例钩子、没有协枢钩子目录。冒烟里的交卷自检健康比对只读读取了本机用户级的 Claude、Codex 与 Antigravity 配置。
- **主线前进与接续**：回报前读取远端 main，主线已前进到 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe`（#134 工作树命名与归属追溯，12 个提交、38 个文件），不是 `018c54d63262e2242580f9010abde381ca88a9eb` 的祖先。按任务卡先接续主线：合并提交 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb`，父提交是 `018c54d63262e2242580f9010abde381ca88a9eb` 与 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe`。两侧同时改动 16 个文件，7 个有冲突。`src/agents/issue-worktree.mjs`、`src/control/run-issue-task.mjs`、`src/control/governance-activities.mjs` 与 `src/control/issue-delegation.mjs` 保留主线的显示名开关与命名落库参数，主线在这四处传入的 `mountHooks` 与 `dispatchWorktreeHooks` 按原候选换成任务绑定。`bin/project.mjs` 的用法同时列出 `git-hooks` 与主线的盘点、补名命令，`precommit-worktree`、`worktree-config` 与 `precommit-smoke` 三行不再出现。`test/issue-worktree.test.mjs` 的绑定用例改用主线的 `claimedTree` 夹具，并保留主线放在原钩子用例末尾的命名断言；`test/integration/slice-collection.mjs` 的通过报告在切片钩子试验里带 `projectGitHooks: 'installed'`。只在主线改动的 22 个文件与主线逐字节相同，只在原候选改动的 48 个文件保留原候选的增删行，其余 9 个两侧都改动的文件里原候选的增删行不变。合并前在 `018c54d63262e2242580f9010abde381ca88a9eb` 上取的全套证据原样保留，目录改名为 `final-018c54d-pre-merge/`。
- **主线新增代码的衔接**：接续主线后补入核对的建树、命名与盘点模块共六个。其中 #134（`c501bee`）新增的是 `src/agents/worktree-name.mjs`、`src/control/worktree-inventory.mjs`、`src/control/worktree-naming.mjs` 与 `src/domain/worktree-naming.mjs`，只处理显示名、归属盘点与补名；`src/agents/delegation-worktree.mjs`（`a22e535`）与 `src/agents/clarification-worktree.mjs`（`b0cac1e`）早于原候选基线 `a2cc539`，不是 #134 新增。六个模块都不登记任务绑定、不读取 `writer_bindings`，也不装配钩子。候选委托的任务绑定仍由 `issue-delegation.mjs` 在登记 claim 时写入。登记库里的工作树归属记录（`worktreeBindings`）是 #134 给工作台盘点与补名回读用的，与 claims 库里的 `writer_bindings` 是两张表。
- **第一次合并后重取的检查**：在 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb` 上，全量单测 553 项全部通过（PATH 不含本机真实启动器目录），架构检查 229 个模块、856 条依赖通过。会话 PATH 下有 1 项未通过，仍是 `test/project-injection.test.mjs` 第 1 个用例命中真实启动器。固定流程对照轮次 `2026-11-29T03-16-41-278Z-b8f83a2d` 的基线 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe` 与候选 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb` 两侧通过，16 个场景结果一致。普通工单、严格白名单、模式引入前的清单三个工单路径试验、切片钩子试验与任务对话阻断恢复试验五个定向试验通过，浏览器冒烟 22 项断言通过，忙库取证通过。删除项残留检查与任务绑定调用点核对（补入上一条所列的六个模块）没有异常。
- **主线再次前进**：取完上一条的证据后、回报之前，主线又前进到 `be147cb0a8c17b4f5737a9529e390fb598f1f49a`（#135 普通开工时登记原主会话候选核对，4 个提交、14 个文件）。第二次合并提交 `270e6c258cccabc6d61290472a4312164ca2a6fa` 的父提交是 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb` 与 `be147cb0a8c17b4f5737a9529e390fb598f1f49a`，自动合并没有冲突：只在主线改动的 10 个文件与主线逐字节相同；两侧都改的 `docs/other/progress.md`、`docs/reference/architecture.md`、`docs/reference/dsh-plugins.md` 与 `src/control/run-issue-task.mjs` 里原候选的增删行不变。主线把任务对话接入 Activity 移到 `issue-continuation-activities.mjs`，不涉及建树与任务绑定。提交前在合并结果上跑过全量单测，554 项全部通过（同一 PATH 条件），架构检查 229 个模块、857 条依赖通过；提交后的固定流程对照轮次 `2026-11-29T03-33-32-192Z-a00a1a7f` 的基线 `be147cb0a8c17b4f5737a9529e390fb598f1f49a` 与候选 `270e6c258cccabc6d61290472a4312164ca2a6fa` 两侧通过，16 个场景结果一致。
- **负载与计时用例**：第一次合并时共享机器很忙，1 分钟负载在 25 到 36 之间，其它会话的固定试验、切片试验与派发在跑。提交前的全量单测 553 项里只有 Stop 交卷自检的计时用例未过，10 次调用的 P95 是 651.7 ms，阈值 200 ms；单独重跑该文件，一次 190.5 ms 通过，一次 306.5 ms 未过。负载回落后在 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb` 上重取，同一用例的 P95 是 151.4 ms，553 项全部通过；第二次合并提交前是 104.7 ms。产品代码没有为此改动。

| 验收项 | 新候选上的结果 | 证据 |
| --- | --- | --- |
| AC1 | 通过。安装后源仓公共目录下有自包含的 `pre-commit`、`pre-push` 与检查器，`core.hooksPath` 为该目录的绝对路径；重复安装幂等，令牌沿用并保持 `0600`；源仓有外部 hook 或外部 `core.hooksPath` 时拒绝安装，原配置继续生效；卸载后移除 `core.hooksPath` 与协枢目录，源仓配置文件与安装前逐字节相同 | `test/project-git-hooks.test.mjs` 第 1–3、12 个用例；浏览器冒烟的安装、刷新与卸载三步 |
| AC2 | 通过。受管任务树的提交按 4 类规则拦截或告警：阻断时 stderr 先输出 JSON，HEAD 与暂存区不变；空提交放行，敏感路径告警放行；主检出、兄弟树、审查树、澄清树与手工启动的写入者不受管。切片、治理与候选委托按各自的路径策略绑定 | 同一文件第 4–7、11 个用例；`test/issue-delegation.test.mjs` 的 #124 用例；`binding-callers.log`；三个工单路径试验与切片钩子试验 |
| AC3 | 通过。受管任务树的直接推送以非零退出被拒且远端零写入；平台发布凭 `0600` 令牌放行，命令行不变；令牌缺失时受控推送同样被拒，重新安装只补令牌 | 同一文件第 8 个用例；`test/github-initial-publication.test.mjs`「受管任务树的首次推送凭令牌放行…」 |
| AC4 | 通过。四个派工入口在首次登记 claim 时写入角色、建树基准与路径策略，之后不改写；无绑定的存量 claim 续办时仍不受管，缺字段的绑定在登记前被拒。交卷自检只读 claim，`issue-delegation` 的角色与零提交拦截的建树基准取自 claim | `test/writer-claims.test.mjs` 后三个用例；`test/issue-delegation.test.mjs` 的 #124 用例；`test/stop-guard-hook.test.mjs`「confirmed writer claim is read-only…」「legacy claim without a binding…」 |
| AC5 | 通过。删除项没有残留的可执行引用；全量单测 554 项通过（PATH 不含本机真实启动器目录），架构检查 229 个模块、857 条依赖通过，固定试验两侧通过、16 个场景一致 | `removed-grep.log`、`fulltest-clean-path.log`、`architecture.log`、试验报告目录 |
| AC6 | 通过。门禁管理页只有「交付检查」「项目规则」两个视图，「项目规则」顶部有刷新、安装与卸载入口；门禁诊断页只覆盖交卷自检与发布前门禁 | `test/precommit-workbench-host.test.mjs` 第 1 个用例、`test/gate-diagnostics-host.test.mjs`；浏览器冒烟与 3 张截图 |
| AC7 | 通过。注入健康只有一条仓级「项目级 Git 钩子」条目，没有按树条目；目录缺失、内容不符、令牌损坏或 `core.hooksPath` 漂移时报告 `missing` 或 `drifted`，不静默放行 | `test/project-injection.test.mjs`；`test/project-git-hooks.test.mjs` 第 3 个用例 |
| AC8 | 通过。原候选的六篇文档改动全部保留；固定试验 16 个场景两侧一致，四个定向试验通过，V1 的原实例与反例保留在 `test/fixtures/gate-runs/` | 下一节所列文档；`itk-ordinary`、`itk-strict`、`itk-legacy`、`slices-hooks` 四个试验目录 |

- **流程对照**：三轮固定流程对照都是两侧通过、16 个场景结果一致（`same`）。接入当轮是轮次 `2026-11-29T01-43-32-777Z-e45114a6`，基线 `eb0979a3f4b131315480a5daa0ceeb7e74f77431`、候选 `d328f39632d5aee8ed0ea08804f2ba8c483d1fd5`；第一次合并后是轮次 `2026-11-29T03-16-41-278Z-b8f83a2d`，基线 `144d944c1171f7e204e4b043a7b7c1ce09a2dfbe`、候选 `83472ef2bae0b28bd460e11d67c9c9bd12106bcb`；第二次合并后是轮次 `2026-11-29T03-33-32-192Z-a00a1a7f`，基线 `be147cb0a8c17b4f5737a9529e390fb598f1f49a`、候选 `270e6c258cccabc6d61290472a4312164ca2a6fa`。外部响应来自夹具，Orca 会话、GitHub 读写与建 PR 由测试适配器模拟；提交拦截、直推阻断和发布前门禁是实际执行的规则，没有真实 GitHub 写入。
- **交卷时待验收的项目**：真实项目还没有安装项目级钩子。本单只在临时 Git 夹具里安装与卸载；真实项目的安装、源仓有外部 hook 时的冲突处置和在途工作树的过渡仍待操作员办理。
- **证据位置**：都在 `~/.local/state/xieshu/issue-133/` 下。`pick-d328f39/` 是接入当轮的证据：`fulltest-pick-1-clean-path.log`、`fulltest-pick-1.log`（会话 PATH）、`launcher-path-cause.json`、`architecture-1.log`、`removed-grep.log`、`binding-callers.log`、`pick-review.txt`、`experiment-1-summary.txt`、`trials/` 下的五个通过的试验目录与首轮未通过的 `itk-conversation-blocked`、`claims-busy.json`、`browser/run-2/` 里的 `browser-smoke.json` 与 3 张截图。`final-018c54d-pre-merge/` 是第一次合并之前在 `018c54d63262e2242580f9010abde381ca88a9eb` 上取的全套证据，`final-83472ef2/` 是第一次合并后的全套证据，`merge-270e6c2/` 是第二次合并后的固定试验。固定试验报告在源仓 `.git/experiments/` 下以轮次 ID 命名的目录。本记录提交只改这一节，代码树与 `270e6c258cccabc6d61290472a4312164ca2a6fa` 相同。提交后在最终候选上重取的全套证据归档在 `final/`，索引见其中的 `index.txt`，逐项结果随候选回报。
- **合入结果**：PR #136 把候选 `acacd03920f29c82dd291706279ba0e7e2fba09f` 合入 `main`，合并提交 `a2cd74af42b59aa2e735a34a5151698e509aaf78`（2026-11-29 05:19 UTC）。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46223275407)在候选上通过，[主线流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46228663738)与[证据归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46229236745)在合并提交上通过。本条只记录合入，正式环境部署与真实项目安装另行取证。 [PR #136](https://github.com/wug7077-boop/xieshu-v2/pull/136)
- **主题资料**：两个调查主题的规格与调查事实记录由 #138 按原路径归档到主线，本条是它们的读者入口。项目级 Git 钩子主题 `project-level-git-hooks`，取自提交 `6b5a9493e05441b8cb09e8a827f7c042637d7c51`：[规格](../../.scratch/project-level-git-hooks/spec.md) · [调查事实记录](../../.scratch/project-level-git-hooks/research/finding-initial-1e43fcc7a332116479417cef6533d66c5606cbb7a45b3a9fb7dcc9270dafd451.md)。文档引用调查主题 `issue-133-hook-doc-reference`：[规格](../../.scratch/issue-133-hook-doc-reference/spec.md)取自提交 `564adc5693fb9a8b558d2f6e14eba670a0241fc5`，[调查事实记录](../../.scratch/issue-133-hook-doc-reference/research/finding-initial-8441e3f5f6755415366c9b2c227771e40ebafc69d626a28b3fb8b0596f481f27.md)原件未提交，取自主题树的工作副本。

## 项目级 Git 钩子 · #124 · 本地候选 · 2026-11-29

本单删除受管工作树 Git 钩子：流程插件 `worktree-git-hooks`、派工时的自动挂载、`precommit-worktree`、`precommit-smoke`、`worktree-config` 三个 CLI 命令，以及按树执行的 `precommit-gate`、`project-precommit`、`precommit-smoke`、`gate-health` 和门禁的 `staged-diff`、`block-direct-push` provider。替代它的是每个已登记项目在源仓 Git 公共目录安装的一套自包含 `pre-commit` 与 `pre-push`，只拦带任务绑定的受管任务树；提交时的 4 类规则与直推阻断不变。本节是本地候选的验收记录：候选尚未发布，真实项目的安装、在途工作树的过渡和 PR 合入另据原交付 Run。[工单 #124](https://github.com/wug7077-boop/xieshu-v2/issues/124) · [设计说明](../explanation/design/precommit-smoke.md)

- **实现**：`src/control/project-git-hooks.mjs` 提供 `git-hooks status|install|uninstall`。安装把两个钩子、检查器 `src/agents/git-hook-check.mjs` 与它依赖的三个领域模块按原目录结构写入 `<源仓公共目录>/xieshu-v2/git-hooks/`，`core.hooksPath` 取该目录的绝对路径，放行令牌 `push-token` 为 `0600`；源仓有外部 hook、外部 `core.hooksPath`，或协枢目录里有非协枢文件时拒绝安装并保留原状。任务绑定只存在 writer claims 库：派工登记 claim 时随首次登记写入角色、建树基准与路径策略，只写一次；钩子与交卷自检按 Git 管理目录的指纹只读查活跃 claim，库忙时等 10 秒，仍忙则拒绝并提示重试。平台发布读源仓公共目录的令牌并经环境变量放行，`git push` 命令行不变。新增仓级流程插件 `project-git-hooks`，默认启用。交卷自检统一读 claim，`issue-delegation` 的角色与零提交拦截的建树基准从 claim 得出。工作树私有目录不再写钩子脚本、令牌、路径快照与 `config.worktree`；交卷自检的阻断计数和集成互斥锁保持原样。
- **基线与检查**：进树基线 `a2cc539fcec251b25d4c9c7fea94d4112b194f04`。候选全量单测 514 项通过，架构检查 214 个模块、781 条依赖通过。
- **门禁与注入**：门禁管理页只剩「交付检查」与「项目规则」两个视图，「项目规则」顶部提供刷新状态、安装或恢复、卸载，令牌内容不出现在页面与接口响应。门禁诊断只剩三条规则，分属交卷自检与发布前门禁两个时机。注入健康把项目级钩子列为一条仓级条目，状态取自同一份安装状态：目录缺失、内容与当前版本不符、令牌损坏或 `core.hooksPath` 漂移时报告 `missing` 或 `drifted`，不再有按树「Git 钩子」和「工作树私有配置」条目。
- **文档**：[README](../../README.md)、[架构](../reference/architecture.md)、[DSH 插件](../reference/dsh-plugins.md)、[项目级 Git 钩子](../explanation/design/precommit-smoke.md)、[门禁诊断](../explanation/design/gate-diagnostics.md) 和[门禁夹具说明](../../test/fixtures/gate-runs/README.md) 六篇同步到新口径；`test/fixtures/gate-runs/` 的三个 V1 历史夹具保留，不重生成。

| 验收项 | 本地结果 | 证据 |
| --- | --- | --- |
| AC1 | 安装后源仓公共目录下有自包含的 `pre-commit`、`pre-push` 与检查器，`core.hooksPath` 为该目录的绝对路径；重复安装幂等，令牌沿用并保持 `0600`。源仓有外部 hook 或外部 `core.hooksPath` 时拒绝安装并说明原因，原配置继续生效。卸载后移除 `core.hooksPath` 与协枢目录，源仓配置文件与安装前逐字节相同，重复卸载无副作用 | `test/project-git-hooks.test.mjs` 第 1–3、12 个用例；浏览器冒烟第 1–4 步 |
| AC2 | 受管交付树里，严格白名单清单外的提交和带行尾空白、冲突标记的提交被阻断，HEAD 与暂存区不变；敏感路径提交输出结构化警告后放行；空提交放行；同仓主检出与没有受管 claim 的兄弟树不受影响。切片树按切片自己的白名单绑定，候选委托树随 claim 带绑定。任务绑定只在单工单、切片、文档治理与候选委托四个派工入口写入；没有绑定的存量 claim、已释放的 claim 和手工启动的 writer 不受管，审查树、澄清树不带绑定 | `test/project-git-hooks.test.mjs` 第 4–7、11 个用例；`test/issue-delegation.test.mjs` 的 #124 用例；`binding-callers.log`；工单路径试验三场景；切片钩子试验 |
| AC3 | 受管任务树内直接 `git push` 以非零退出被拒，远端零写入；平台发布读源仓公共目录的令牌经环境变量放行，命令行不变。令牌缺失时受控推送同样被拒且远端零写入，重新安装只补令牌 | `test/project-git-hooks.test.mjs` 第 8 个用例；`test/github-initial-publication.test.mjs`「受管任务树的首次推送凭令牌放行…」 |
| AC4 | 绑定随首次登记写入且不改写；没有绑定的存量 claim 在同一操作续办时仍不受管；缺角色、建树基准或路径策略的绑定在登记前被拒。候选委托登记的角色、建树基准与严格白名单取自开工时固定的路径门禁，核对委托与审查树的 claim 不带绑定。交卷自检只读 claim，不读 `config.worktree`；无绑定的存量 claim 沿用角色推断并忽略遗留的私有配置 | `test/writer-claims.test.mjs` 后三个用例；`test/issue-delegation.test.mjs` 的 #124 用例；`test/stop-guard-hook.test.mjs`「confirmed writer claim is read-only…」「legacy claim without a binding…」 |
| AC5 | 删除项在候选树里没有残留的可执行引用；全量单测 514 项通过，架构检查 214 个模块、781 条依赖通过；固定试验轮次 `2026-11-28T18-38-51-322Z-6154a2eb` 两侧通过、16 个场景一致 | `removed-grep.log`、`fulltest.log`、`architecture.log`、试验报告目录 |
| AC6 | 页面只剩「交付检查」「项目规则」两个视图，「工作树 Hook」视图、提交前检查试验入口与旧接口不再提供；「项目规则」顶部的三个入口经真实浏览器完成安装、刷新与卸载，安装后卡片显示钩子目录与 `core.hooksPath` | `test/precommit-workbench-host.test.mjs` 第 1 个用例；浏览器冒烟 4 步、2 张截图 |
| AC7 | 注入健康只有一条仓级「项目级 Git 钩子」条目，没有 `worktree-config` 与按树的 `git-hooks:*` 条目；未安装与卸载后报告 `missing`，源仓有外部 `core.hooksPath` 时报告 `conflict`，不改动原配置和外部钩子脚本 | `test/project-injection.test.mjs`；`test/project-git-hooks.test.mjs` 第 3 个用例 |
| AC8 | 六篇文档同步；固定试验 16 个场景两侧一致。受影响的工单路径试验（普通工单、严格白名单、模式引入前的清单）与双切片试验改写后通过：派工登记的 claim 带角色、建树基准与路径策略，工作树私有目录没有协枢文件，直推被拒且远端零写入，越界与空白问题在本地被阻断，绕过后仍被发布门禁拒绝。V1 的原实例与反例保留在 `test/fixtures/gate-runs/` | 上列文档；`itk-ordinary`、`itk-strict`、`itk-legacy`、`slices-hooks` 四个试验目录 |

- **流程对照**：固定流程对照轮次 `2026-11-28T18-38-51-322Z-6154a2eb`，基线 `a2cc539fcec251b25d4c9c7fea94d4112b194f04`、候选 `626b2a28facb70bbaf23ace26ac1382fd00182fd`，两侧均通过，16 个场景结果一致（`same`）。外部响应来自夹具，Orca 会话、GitHub 读写与建 PR 由测试适配器模拟；提交拦截、直推阻断和发布前门禁是实际执行的规则，没有真实 GitHub 写入。
- **对照轮次的环境差异**：回放执行器的限时是 240 秒，基线一侧在它通过的两轮里分别用了 155 秒和 184 秒。前两轮恰逢其它会话的固定试验与交付 Run 并行（6 核，1 分钟负载均值 17–33）：轮次 `2026-11-28T17-52-33-121Z-09e726da` 的候选侧和轮次 `2026-11-28T18-28-07-673Z-29b0ef75` 的基线侧各有一次回放执行器超时退出，被终止的一侧判为失败，另一侧全部通过。前者 `approved-ci-pending` 没有取到轨迹，其余 15 个场景一致；后者 16 个场景仍然一致。通过的一轮在其它试验结束后启动，基线一侧的回放执行器用了 184 秒，候选一侧 137 秒。
- **驱动修正**：普通工单路径试验的驱动在基线上就失败：5dcd38c 把夹具的 CI 名改成「Fixture required CI」，断言没有同步。在基线快照上用基线自带的驱动复现了同一处失败，候选按夹具的实际语义修正断言，三个场景在候选上都通过。
- **开发期间的事故**：发布夹具在进程内调用安装函数时，经会话环境里的真实 Orca CLI 解析源仓，把 `core.hooksPath` 和钩子目录写进了本机试点仓库 `~/xieshu-v2-pilot`。发现后先备份到 `/tmp/xs124-stray-pilot-hooks`，再按备份精确还原，只移除写入的那一个配置值和那个目录，claims 库没有触碰。此后夹具里的 Orca 调用一律改走替身的绝对路径，每次安装都断言钩子目录落在临时夹具内；收尾时核对试点仓库没有 `core.hooksPath`、没有非样例钩子。
- **交卷时待验收的项目**：真实项目还没有安装项目级钩子。三个项目在 2026-11-28 只停用了旧开关，并卸载了 xieshu-v2 三棵遗留树的钩子。`--no-verify` 可以跳过本地检查，平台阻断仍由发布门禁兜底。源仓有外部 hook 的项目会停在冲突状态，需要操作员处置。
- **证据位置**：`~/.local/state/xieshu/issue-124/final/` 下的 `fulltest.log`、`architecture.log`、`removed-grep.log`、`binding-callers.log`、`experiment-summary.txt`、`itk-ordinary`、`itk-strict`、`itk-legacy`、`slices-hooks` 四个试验目录、`claims-busy.json`、`browser-smoke.json` 与 `browser-1-missing.png`、`browser-2-installed.png`；固定试验报告在源仓 `.git/experiments/` 下以轮次 ID 命名的目录。浏览器冒烟在独立宿主、隔离登记与 Orca 替身上运行，控制端经真实 CLI 在临时 Git 夹具里安装与卸载。

## 主 Agent 与用户的沟通事件插件 · #102 · 本地候选 · 2026-11-28

本节保存整合前 Claude 候选的历史证据。上述候选使用的按头声明身份、Hook 提前确认方案已在整合分支替换。实地试点和合入状态另据原交付 Run。

本单新增任务对话：控制端按已绑定事项保存统一事件序列（`message.recorded`、`input.requested`、`input.resolved`、`input.closed`），工作台与任务主会话经同一版本的 HTTP + JSON 接口收发，接口进程独立于工作台宿主；Issue 与它启动的交付任务共用一条线程，独立任务各自绑定。本节是 Claude 独立候选的本地验收记录：候选尚未发布和部署，验证仓的真实验收待两个候选比对整合后办理。[工单 #102](https://github.com/wug7077-boop/xieshu-v2/issues/102) · [方案](https://github.com/wug7077-boop/xieshu-v2/blob/521b1788e804642911f0f54604b7c581e2241580/.scratch/operator-communication-events/spec.md) · [事件设计](https://github.com/wug7077-boop/xieshu-v2/blob/521b1788e804642911f0f54604b7c581e2241580/.scratch/operator-communication-events/design.md) · [接口约定](https://github.com/wug7077-boop/xieshu-v2/blob/521b1788e804642911f0f54604b7c581e2241580/.scratch/operator-communication-events/http-api.md) · [操作指南](../how-to/operator-communication.md) · [插件约定](../reference/dsh-plugins.md#任务对话)

- **实现**：领域纯函数 `src/domain/communication.mjs`；控制端 `src/control/communication.mjs`（事务内写事件、操作键幂等、按当前入口核对写入）、`communication-http.mjs`（只监听本机回环，拒绝带 `Origin` 或改写 `Host` 的请求）、`communication-cli.mjs` 与 `communication-hook.mjs`；工作台包 `packages/communication` 与 profile `profiles/dsh/communication.json`。带任务主会话身份的读写只属于绑定会话，不带身份的读取限于已登记仓库；工作台页经同源代理接入，代理一律按工作台用户入口转发。会话 Hook 在主会话运行或恢复时读回读点之后的用户沟通并确认已读，读点只随实际读到的内容前进。
- **基线与检查**：进树时在 `ae65cbcd87ea4e6c739bfe8d29dffb9228fec3bf` 上全量 474 项通过；候选全量 492 项通过，架构检查 195 模块 / 701 依赖通过。沟通相关的 17 项用例覆盖绑定、幂等重放、已保存到已读再到回传、入口切换、双事项隔离、关闭原因、只记沟通事实、会话上下文、两种 Hook 输出合并，以及页面脚本在极简页面模型里的真实执行。
- **隔离端到端**：驱动 `e2e.mjs` 在独立状态目录和登记库上启动真实的控制端、工作台宿主、会话 Hook 与命令行，用无头浏览器操作页面，14 个阶段 58 项核对全部通过。外部条件为模拟：登记库是合成的 `acme/demo`，没有 GitHub 读写；调查决定与定稿决定由夹具写入；主 Agent 的回复、提问和回传由驱动调用命令行完成，没有经过真实的 Agent 会话。

| 验收项 | 隔离环境的结果 | 证据 |
| --- | --- | --- |
| AC1 | 工单线程绑定任务主会话后，用户在工作台发出普通消息（#1）；会话 Hook 读回并确认已读；主 Agent 关联 #1 回复（#2），在同一线程提出固定到调查决定的待答问题（#3），页面同时显示两者 | 阶段 `01-open`、`02-agent-reply`；截图 01、02 |
| AC2 | 浏览器只提交一次答复（HTTP 200），状态先是「答复已保存」且读点未动；原会话运行时由 Hook 读回同一答复并确认已读（读点 4），再关联该答复回传结果（#5，引用解析到原决定） | 阶段 `03-agent-read`、`04-agent-result`；`browser-answer-request.txt`；截图 03–05 |
| AC3 | 关闭全局管控后当前入口为主会话：旧工作台入口的新增答复返回 409 `channel-changed`，请求保持待答，页面只读；主会话答复当场确认已读并回传结果。工作台宿主停用期间控制端仍可用，主会话经命令行完成提问、答复与回传（#9–#11） | 阶段 `05-ac3-ask` 至 `08-ac3-host-down`；`browser-stale-answer.json`；截图 06 |
| AC4 | 同仓独立任务绑定另一个任务主会话，两个事项同时待答；各自的答复只被本事项的主会话读到。第三会话、错误事项和未登记仓库的 14 项读写与确认已读均被拒，命令行同样拒绝；经页面代理伪造主会话身份只按工作台用户记录，读点未动 | 阶段 `09-ac4-isolation`（20 项）；截图 07、08 |
| AC5 | 同一操作键重复提交只产生一个结果，换内容被拒；已答请求的冲突答复返回 409 `request-not-open`，同键重试取回原回执；撤回、替换与目标失效都留下原因，关闭后的过期答复和再次关闭不受理；按游标补读只取游标之后的事件 | 阶段 `10-ac5-idempotent`（6 项）；截图 09 |
| AC6 | 沟通前后业务表只有夹具写入定稿决定的两张表有变化；原会话读到控制端写下的目标失效关闭；工单线程可回读任务主会话、各请求的状态与来源入口、读点和引用，独立任务线程只含本事项的往来 | 阶段 `11-ac6-facts`（5 项）；`business-before.json`、`trace.json` |

- **流程对照**：固定流程对照轮次 `2026-11-27T19-42-57-094Z-77dcb5eb`，基线 `ae65cbcd87ea4e6c739bfe8d29dffb9228fec3bf`、候选 `f8c5bcb89ebb035ca2125e7185fc79ce628877d7`，两侧均通过，16 个场景结果一致（`same`）；外部响应来自夹具。本单新增页面、命令与接口，没有改动交付流程，固定场景也不覆盖任务对话，它的行为由隔离端到端和单测核对。
- **变异核对**：在候选 `f8c5bcb` 的导出副本上逐项改回 13 处有缺陷的写法（页面脚本 6 处、控制端 2 处、领域投影 2 处、会话适配器 3 处），对应测试全部失败；副本按校验和还原，工作树未改动。
- **独立候选交卷时待验收的项目**包括AC1 要求的验证仓真实工单主线；AC2 中原主会话在真实 Agent 会话里恢复后自行读回的往返；本机 4328 工作台部署后的任务对话页，以及在真实登记库上切换全局 `workbench-control`。
- **证据位置**：`~/.local/state/xieshu/issue-102-claude/` 下的 `e2e.mjs`、`e2e.log` 与 `evidence/`（9 张页面截图、浏览器唯一一次答复请求、旧入口被拒的返回、沟通前的业务表快照和各阶段回执）。

## 受管项目注入与交卷前诊断 · #96、#97、#98 · 2026-11-28

三阶段已通过协枢交付。GitHub 合并提交与原 Workflow 回执一致，#96、#97、#98 及接续单 #100 均已关闭。

| 阶段 | 候选提交 | 合并提交 | 必需检查与流程归档 |
| --- | --- | --- | --- |
| #96 统一注入清单、全局 Hook／CLI／Skill 与 Stop 未登记保护 | [`ebaf664`](https://github.com/wug7077-boop/xieshu-v2/commit/ebaf664021ed3bba21e6df710a3473c2484829d2) | [`ced0f2f` · PR #99](https://github.com/wug7077-boop/xieshu-v2/pull/99) | [delivery-checks](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46032027311) · [试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46032027389/artifacts/15215346913) |
| #97 项目接入页健康检查与安全注入卸载，由 #100 接续 | [`ed1d8ca`](https://github.com/wug7077-boop/xieshu-v2/commit/ed1d8ca6607dc1bc105c5d49fba46113fee3fad9) | [`ae65cbc` · PR #101](https://github.com/wug7077-boop/xieshu-v2/pull/101) | [delivery-checks](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46042652179) · [试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46042652090/artifacts/15221572305) |
| #98 Stop Guard Provider、交卷前诊断与隔离冒烟 | [`4e84717`](https://github.com/wug7077-boop/xieshu-v2/commit/4e84717c1ea8b583d9bb02b42c70b96ddc1c5b9f) | [`d225c20` · PR #103](https://github.com/wug7077-boop/xieshu-v2/pull/103) | [delivery-checks](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46046774062) · [试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46046774030/artifacts/15223700205) |

#97 原候选因主线前移在首次推送前被门禁拒绝，原 Run `01a21dea-a184-759d-bc6b-adabf895f1cd` 的事件 #2602 记录拒绝。远端当时无该候选的分支和 PR。#100 沿用原补丁，以新基线和完整候选 SHA 复验并交付。

三阶段候选的架构检查及 472、474、476 项单测分别通过。本地流程试验轮次为 `2026-11-27T16-05-56-608Z-ba6786d9`、`2026-11-27T17-23-52-626Z-f30106d4` 和 `2026-11-27T17-55-37-381Z-27ab44a6`，每轮 16 项轨迹一致，外部响应使用夹具。浏览器验收在隔离宿主实际执行项目注入、卸载、writer claim 保护和三个页面的诊断回读，GitHub 与 Orca 查询使用替身。六项交卷冒烟调用生产 Stop 入口，客户端事件由夹具提供。本机证据位于 Git 共享目录的 `xieshu-v2/acceptance/<完整候选 SHA>/`。

本次验收到主线合入与隔离宿主。本机 4328 部署回读为 `6663150eb0d48b40f3a9c5afa9ff9b265f66df08`。

## 需求澄清调查审批清单 · 4328 本机部署 · 2026-11-27

4328 工作台运行提交 `6663150eb0d48b40f3a9c5afa9ff9b265f66df08`，单元为 `xieshu-workbench-4328-6663150eb0d4.service`。采用原型 C，工作台导航直接进入「调查审批」，可切换已登记仓库并筛选待审批、已批准和已失效。回读在清单下展开整版草稿及版本绑定。此前生成的本仓口令与验证摘要已移除。审批信任范围为可访问本机工作台的进程，跨站请求返回 403。现用工作台读取本仓审批列表及原有入口均成功。[调查审批](http://127.0.0.1:4328/xieshu/flow-plugins/investigations?repository=wug7077-boop%2Fxieshu-v2)

461 项单测和架构检查通过。隔离工作台实点切仓、回读和批准，按原决定 ID 回读到 `released`。线上验证使用只读清单，未批准或派发实际调查。流程对照使用夹具响应，轮次为 `2026-11-27T14-25-47-875Z-75df04e7`。

真实验收使用验证仓工单 #23。4328 对决定 `pilot-issue-23-workbench-v1` 记录 `operator-workbench` 批准。Orca Run `run_491b9939a985` 的唯一任务 `task_a9a16390517e` 按派发 `ctx_8c3e7d12f570` 完成，A 已按固定基准 `e3b4948ff66ac058d020b084c114cfa24e89fd57` 登记 B 回报。两种清理行为均保留原始 `TypeError`，验证仓 29 项单测通过。GitHub 工单以完成关闭，本机原始回执保存在 `.xieshu/reports/pilot-issue-23/`。[工单验收记录](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/23#issuecomment-7222620687)

## 需求澄清调查审批 · 4328 本机部署 · 2026-11-27

本机 4328 工作台已切换到发布工作树 `~/.local/state/xieshu/workbench-release/6500c8b368f3`，运行单元为 `xieshu-workbench-4328-6500c8b368f3.service`，部署提交为 `6500c8b368f33e72b8b78d23dd915302c665fbf0`。流程插件、项目接入、文档治理、门禁管理和门禁诊断页面全部返回 200。调查审批页面及脚本返回 200，缺少口令的审批请求返回 403，本仓的需求澄清插件已启用。正式审批口令待操作员初始化。[调查审批](http://127.0.0.1:4328/xieshu/flow-plugins/investigations?repository=wug7077-boop%2Fxieshu-v2) · [操作指南](../how-to/requirement-clarification.md)

部署候选通过 461 项单测及架构检查。隔离工作台以测试口令实点批准，控制端按原决定 ID 回读 `released`。对照轮次 `2026-11-27T13-55-16-215Z-b009df01` 通过，流程试验使用夹具响应。现用工作台核验到页面和口令门禁，未产生正式调查放行或派发。

## Agent 运行时 Stop 交卷自检钩子（第二步核心闭环）· #92 + #94 · 2026-11-27

本单按 `requirement-clarification` 流程定稿并在受管交付树由 Codex 完成实施，交付 Claude Code、Codex CLI 与 Antigravity 三端 `Stop` 交卷格式与工作树干净度自检闭环，以及用户级与仓级并存自动让位与同状态指纹去重。[澄清草稿](../../.scratch/agent-stop-delivery-guard/spec.md) · [四层设计方案](../../.scratch/agent-stop-delivery-guard/design.md) · [基线核查与实现指标](../../.scratch/agent-stop-delivery-guard/research/baseline-and-metrics.md)

- **核心闭环（#92 / PR #93）**：随 [PR #93](https://github.com/wug7077-boop/xieshu-v2/pull/93) 合入 `main`（定稿批准 `approve-issue-92-v1`，候选完整 SHA `8b2b70085b1763fa8732470dda2f426cb1eb5b3d`，合并提交 `26ba8cfef43d5501663601a6637124ea9bf69d83`）。Workflow `issue-92-79e460ad11d5e726efa62545` 在落盘 `.xieshu/tasks/issue-92-79e460ad11d5e726efa62545/approval.json` 并收到操作员合并批准 `approve-issue-92-pr93-8b2b700` 后，一次复核完成合入进入终态 `merged` 并自动关闭 [#92](https://github.com/wug7077-boop/xieshu-v2/issues/92)。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45997340620) · [流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45997340800)。
- **并存自动让位与同状态去重（#94 / PR #95）**：随 [PR #95](https://github.com/wug7077-boop/xieshu-v2/pull/95) 合入 `main`（定稿批准 `approve-issue-94-v1`，候选完整 SHA `bffd9099f45f8946cf4fae86253053eab8b36efa`，合并提交 `c8cac8e61f20c2f06efba98f21aef14adc7027dc`）。Workflow `issue-94-79e460ad11d5e726efa62545` 经合并批准 `approve-issue-94-pr95-bffd909` 一次复核合入并自动关闭 [#94](https://github.com/wug7077-boop/xieshu-v2/issues/94)。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46008451272) · [流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/46008451261)。实现 `--scope user` 在已启用仓级 `Stop` Hook 的工作树自动静默让位（含 Antigravity `enabled: false` 不误让位），在外部业务仓零侵入生效；私有计数文件增加 `(head, status, lastLine)` SHA-256 指纹去重；补齐 `worktreeConfig=true` 缺 `config.worktree` 时回退 `writer-claims.sqlite`。独立复测架构检查（179 模块 / 635 依赖）、31/31 相关测试（10 次真实 CLI P95 = `73.6 ms`）与 `governance-local` 全部通过。
- **核心能力与独立复测**：新增零 I/O 领域模块 `src/domain/stop-guard-hook.mjs`、控制端采集与双作用域安装器 `src/control/stop-guard-hook.mjs`、薄入口 `bin/stop-guard-hook.mjs`、仓级流程插件 `agent-stop-guard`（默认开启）、派工可选 `xieshu.baseSha` 写入，以及本仓 `.claude/settings.json`、`.codex/hooks.json`、`.agents/hooks.json` 便携 `Stop` 条目。隔离工作树与单测覆盖 6 类交卷违规、三角色放行、非受管树 0 误拦、`XIESHU_BLOCKED` 逃生、连续 2 次上限防死循环、三端协议差异（含 Antigravity `workspacePaths[0]`/`transcriptPath`/`decision: "continue"`）及与 Orca `Stop` Hook 无损共存。
- **4328 实时部署与跨会话衔接**：本机 4328 工作台已更新至发布工作树 `~/.local/state/xieshu/workbench-release/c8cac8e61f20`（`xieshu-workbench-4328-c8cac8e61f20.service`），`/xieshu/precommit/`、`/xieshu/gate-diagnostics/`、`/xieshu/flow-plugins/`、`/xieshu/projects/`、`/xieshu/governance/` 均返回 200；`/xieshu/flow-plugins/api/plugins` 实时回读 `agent-stop-guard`（`enabled: true`）。第二步可选工作台诊断闭环（`gate-providers/agent-stop-guard.mjs`）已通过 Orca 站内信（`msg_b66ff42e6090` / 回执 `msg_c7ef7fb5f500`）交接至在途主题 `managed-project-flow-trigger` 统一承接，避免重复建设。

## 受管工作树 Git 钩子自动挂载与分级门禁 · #87 + #90（接续 #88）· 2026-11-27

本阶段分两步串行交付受管工作树双本地 Hook（`pre-commit` 分级路径检查与暂存差异阻断、`pre-push` 直接推送阻断与平台私有 `push-token` 受控放行）、仓级流程插件 `worktree-git-hooks`、源仓 `extensions.worktreeConfig` 显式开启入口、门禁管理与诊断工作台闭环及文档更新。[设计方案](../../.scratch/worktree-git-hooks/spec.md)

- **核心闭环（#87 / PR #89）**：随 [PR #89](https://github.com/wug7077-boop/xieshu-v2/pull/89) 合入 `main`（定稿批准 `approve-issue-87-v1`，候选完整 SHA `9b9918dd6851d9ebb7a393538028bc99536d1046`，合并提交 `da245dddf1646b28a4151ac7f13fcc50af08d696`），Workflow `issue-87-79e460ad11d5e726efa62545` 经合并批准 `approve-issue-87-pr89-9b9918d` 正常进入 `merged` 并自动关闭 [#87](https://github.com/wug7077-boop/xieshu-v2/issues/87)。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45953933133) · [流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45953933093)。合入后已在源仓显式执行 `npm run project -- worktree-config wug7077-boop/xieshu-v2 on` 开启工作树私有配置，并在后续受管派工（`#88`、`#90`）中实盘验证自动挂载双本地 Hook、写入 `xieshu.role`/`xieshu.workflowId` 与 `0600 push-token`，以及平台经环境变量 `XIESHU_PUSH_TOKEN` 受控发布放行。
- **Provider、工作台、诊断与文档闭环（#90 接续 #88 / PR #91）**：原工单 [#88](https://github.com/wug7077-boop/xieshu-v2/issues/88) 已在受管树产出通过本机 446/446 全量单测、架构检查与隔离冒烟的固定候选 `e087393d08b02b8589dea67124133dca86e8161e`，因后台 Worker 启动漏透传代理环境变量在首次发布查询 PR 列表阶段停于 `reconciliation-required`（远端零写入）。按 `#85` 接续 `#83` 先例新开 [#90](https://github.com/wug7077-boop/xieshu-v2/issues/90)（定稿批准 `approve-issue-90-v1`）承接上述 3 个提交并追加修复独立审查发现的 2 处跨规则 `reason` 串显（`gate-rules.js`、`gate-health.mjs` 及 4 个内置 provider + 双向单边故障回归单测），由平台受控发布为 [PR #91](https://github.com/wug7077-boop/xieshu-v2/pull/91)（候选完整 SHA `abdaa120ca9490fa9aaac8381e032123a952c289`）。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45970285242) · [流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45970285206)。
- **#90 合并处置**：PR #91 通过 2/2 远端检查进入 `awaiting-approval` 后，因协调者调用 `approve` 前漏写本地 `approval.json`，事件 `#2592` 触发合并门禁拒绝（`原始用户决定暂不可用`），原 Workflow `issue-90-79e460ad11d5e726efa62545` 停于 `reconciliation-required` 且未发起远端合并。经操作员明确确认后，补落 `.xieshu/tasks/issue-90-79e460ad11d5e726efa62545/approval.json`（`decisionId: approve-issue-90-pr91-abdaa12`）并以 `--match-head-commit abdaa120ca9490fa9aaac8381e032123a952c289` 合入 `main`（合并提交 `6c9a91c2a92ad736c6430edfe13b9e579dad9f85`），同步关闭 `#88` 与 `#90`。
- **独立复测与 4328 实时部署核验**：在精确候选 `abdaa120ca9490fa9aaac8381e032123a952c289` 上独立核验架构检查（176 模块 / 619 依赖）、6 个核心门禁与宿主测试集、`gate-diagnose catalog`（三时机 `{ commit, publish, merge }` + 4 个 `ready` provider）、`gate-diagnose smoke`（4/4 门禁 `passed`、19/19 用例 `as-expected`，隔离临时仓库与本地裸仓夹具）及 `governance-local`（`blocked: false`）。本机 4328 工作台已从发布工作树 `~/.local/state/xieshu/workbench-release/6c9a91c2a92a`（`xieshu-workbench-4328-6c9a91c2a92a.service`）重启上线：`/xieshu/precommit/`、`/xieshu/gate-diagnostics/`、`/xieshu/flow-plugins/`、`/xieshu/projects/`、`/xieshu/governance/` 均返回 200；实时接口已回读 `worktreeConfig: true`、三时机与四门禁目录、本仓启用中的 `worktree-git-hooks` 插件，并对 `#90` 真实工作树回读健康报告（总状态 `pending`，`allowed-paths` 按 `open` 模式标 `disabled` / `inactive: true` 不拉低总状态，`sensitive-path` 发布阶段 `healthy`，`staged-diff` 与 `block-direct-push` 均为 `pending`）。
- **本机旧会话 Hook 清理**：已移除 `~/.claude/settings.json` 与 `~/.codex/hooks.json` 中遗留的 `SessionStart` `agent-brief.mjs --hook`（保留原 `0600` 权限、备份与 Orca 状态 Hook）。

## 按约定核实资料交付并办理主题结项 · #85（接续 #81 / #83）· 2026-11-27

本单约定由主 Agent 将方案、完整流程图与验收摘要交付到 `main`。本节是读者入口。[工单方案](../../.scratch/document-delivery-closure/spec.md) · [详细设计](../../.scratch/document-delivery-closure/research/document-lifecycle-review.md) · [完整双泳道流程图](../../.scratch/document-delivery-closure/flow-diagram.html) · [设计附图](../../.scratch/document-delivery-closure/document-lifecycle-flow.html) · [验收摘要与 #80 回读证据](../../.scratch/document-delivery-closure/acceptance.md)

功能与文档随 [PR #86](https://github.com/wug7077-boop/xieshu-v2/pull/86) 合入 `main`（在 `#84` 基线 `1c836a879543c79a0c7f2664ba70dd0d5168e7de` 上整合 `architecture.md` 与 `dsh-plugins.md` 冲突并保留 `#84` 全部三端会话 Hook 实现与测试），候选完整 SHA 为 `3f01db03363b28a3d19136b650eb3e3437188c82`，合并提交为 `3e3112899bbf0a32fca5cce21d6d786c176ac0ab`，[工单 #85](https://github.com/wug7077-boop/xieshu-v2/issues/85) 自动关闭（`COMPLETED`），被接续的 [#81](https://github.com/wug7077-boop/xieshu-v2/issues/81)、[#83](https://github.com/wug7077-boop/xieshu-v2/issues/83) 与 [PR #82](https://github.com/wug7077-boop/xieshu-v2/pull/82) 已关闭归档。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45919012834) · [流程试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45919012740)

- **验收与试验**：AC1–AC6 独立验收全部通过（独立定向 45/45、宿主复验 3/3、`e8f22a3` 与 `#84` 双基线旧结项新增 `unique-after-close.log` 留树探针通过、正式架构检查 175 模块 / 590 依赖、全量重跑 424/424）。本地对照轮 `2026-11-27T00-40-22-225Z-ecac0fe9` 与 GitHub 归档 `2026-11-27T00-50-03-686Z-bda8074c` 均为 16/16 场景通过且全部 `same`（本地 Temporal + 夹具适配器；PR #86 合并、托管 CI、`main` 资料回读与主题结项为真实执行）。
- **原 Run 停点与合并处置**：原 Temporal Run `issue-85-79e460ad11d5e726efa62545`（`01a21a6e-b288-76b1-8a3c-4412b8e8e5b4`）在 `awaiting-approval` 阶段因协调者调用 `approve` 前漏写 `approval.json`，事件 1404 触发合并门禁拒绝（`原始用户决定暂不可用`）、事件 1411 以 `reconciliation-required` 结束且未触发 GitHub 写入。经操作员明确授权，按人工处置落盘 `approval.json`（`decisionId: merge-issue-85-pr-86-3f01db03`）并严格匹配候选完整 SHA 合并 PR #86。
- **合入后资料核验与主题结项**：对正式主题 `document-delivery-closure` 实际办理 `agree`（`f85ed0dd-9259-4d3b-9f86-7d3d4e3b2b7e`）、`verify` 与 `close`：目标分支组（PR #86 合并至 `main` tip `3e311289`、`docs/other/progress.md` 链接解析）与固定引用组（`refs/heads/xieshu/clarification/document-delivery-closure` @ `691dd707` 两份 finding）全部 `delivered`，`conclusion: "closed"`、`retention.archived: true`、`mustRetainTree: false`。独立验收会话 `3a3227fd`（`msg_48b1e123d065`）通过隔离拷贝 `registry.sqlite` 只读回读及实测 `inspectClosure` 逐项复核通过，独立完整报告存档于 `~/.local/state/xieshu/document-delivery-closure/r-85-independent/report.md`。已通过 `orca worktree rm` 回收物理澄清树 `clarification-document-delivery-closure`（保留远端归档分支）。
- **工作台部署核验**：本机 4328 工作台已从发布工作树 `~/.local/state/xieshu/workbench-release/3e3112899bbf` 重启上线；`/xieshu/flow-plugins/`、`/xieshu/projects/`、`/xieshu/governance/`、`/xieshu/precommit/` 均返回 200，接口与前端脚本已回读 `#84`+`#86` 新增的 `mechanism`（生效方式）及本仓 `requirement-clarification` 启用状态。

## 需求澄清与调查放行 · #78 · 2026-11-26

主题文档收录了 #78 的方案、设计、流程图和调查证据。后续全局开关仍是独立草稿。[主题入口](../../.scratch/requirement-clarification/spec.md) · [流程图](../../.scratch/requirement-clarification/flow-diagram.html) · [全局开关草稿](../../.scratch/requirement-clarification/global-switch.md)

仓级插件 `requirement-clarification` 已合入 `main`。已登记仓库可显式启用同一开关，在 A 保存和恢复独立主题草稿，并在用户放行整版后通过 A→B 派出受限调查。F 的工单定稿核对继续使用独立开关 `issue-revision-admission`。候选为 `b62a735ee3ccb8c5b935ed0242335cb9e69d3cc7`，合并提交为 `25fa27b98908024da83a21b07a7988d10e74f7f8`。[工单 #78](https://github.com/wug7077-boop/xieshu-v2/issues/78) · [PR #79](https://github.com/wug7077-boop/xieshu-v2/pull/79) · [合入版操作指南](https://github.com/wug7077-boop/xieshu-v2/blob/25fa27b98908024da83a21b07a7988d10e74f7f8/docs/how-to/requirement-clarification.md)

试点三次保存后受管派工数为零。维护者确认整版后，主协调者签署决定 `i78-mpmtwo88-whole-v1`。Orca 派出一个真实 Codex 任务 `task_0e1908681661`，任务简报与冻结版本逐字匹配。调查树回收后，两份结论的内容哈希与回收前一致，保留的主题树承载唯一副本。丢回执场景采用故障注入，另起控制进程沿原键核对，首发总数为一次。独立四列报告存于验收主机 `~/.local/state/xieshu/independent-acceptance/issue-78-01a21734-dcc5-70f8-ae94-3124e6a1c6c3/final-report.md`。

AC1–AC6 通过，全量单测 408 项通过。首次并行对照出现基线进程被终止及候选 Temporal 连接超时。串行轮次 `2026-11-26T10-34-28-575Z-8b8b75ab` 与 GitHub 归档均有 16 项可比场景，结果全部相同。正式交付 Run `01a21734-dcc5-70f8-ae94-3124e6a1c6c3` 的事件 7341 接受维护者委托的合并决定 `approve-issue-78-pr79-b62a735`，7344 复核同一候选通过，7350 返回合并提交，7355 记录终态 `merged`。GitHub 随合并关闭 #78。[交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45805898834) · [流程试验归档](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45805898880/artifacts/15110700688)

## Issue 定稿与候选验收 · #65 真实单工作树试点 · 2026-11-26

工单定稿指引、只读初判提示词和逐项验收表已随 PR #69 合入（`4c03e80eef5881256857926ad11e97b25ed9c117`）。随后用独立工单 #70 验证从准入到合并的流程。在本仓启用 `issue-policy required` 后，预览和登记得到相同的任务卡，登记版本为 `1f64de6997f9e82c6dc033ff739e45d1b2e35a180e54cd6f93a4e7041f4d0a97`。Orca 会话 `9e23562b-67bf-4e77-b51e-c48b6abcd9e2` 的首条简报含方案正文，末条回报按 AC1–AC3 列出候选、结果及证据。工单快照未附独立方案文件。[流程 PR #69](https://github.com/wug7077-boop/xieshu-v2/pull/69) · [试点工单 #70](https://github.com/wug7077-boop/xieshu-v2/issues/70)

原始冒烟中，两种跨包私有导入都通过了架构检查。在最终候选 `471b1e3c78c71d13b670c31563b30b153a4c908c` 上独立复跑，包名私有子路径触发 `no-unresolved-imports`，跨包相对路径触发 `workspace-package-exports-only`，两次均退出 1。撤销注入后退出 0。最初调研有 16 条未解析依赖，开工基线实测 19 条，最终候选为 0。GitHub 的交付检查和迭代试验均通过。[原始反例](../../.scratch/issue-acceptance-evidence/research/standing-guide-rehearsal.md) · [候选复核表](https://github.com/wug7077-boop/xieshu-v2/pull/72#issuecomment-7181174430) · [交付检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45744747768) · [迭代试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45744747732)

Temporal Workflow `issue-70-79e460ad11d5e726efa62545` 的事件 1811、1916、1923、1926、1932、1937 分别记录候选、检查、批准、合并前复查、合并和终态。批准记录 `approve-issue-70-pr72-471b1e3` 绑定本仓、PR #72 和上述完整候选，来源为 `operator-authorized-coordinator`。GitHub 合并提交 `5b87020ec9f58fd5a7bf1618171256804508f491` 与 Workflow 回执一致。本地原件位于 `~/.local/state/xieshu/v2-issue-65-process-01/`。操作员在 2026-11-26 01:21（北京时间）的协调会话中授权协调者决定是否合并已通过验证的候选（会话 `72ec69bb-80aa-49a1-85cb-845feb5632a0`，第 174 条）。上述批准记录保存了这次授权实际对应的 PR 和候选。归档中尚缺批准当时的门禁管理页与真实交付页留证。[试点 PR #72](https://github.com/wug7077-boop/xieshu-v2/pull/72) · [父工单结项记录](https://github.com/wug7077-boop/xieshu-v2/issues/65#issuecomment-7181299320)

2026-11-26 11:20（北京时间），Codex 从本机工作台回读同一 Run `01a215b0-a521-71e6-8b35-d754dac81de3`。门禁管理页显示「候选已合并」和「已批准 · 已合并」，从该页可进入真实交付事件 #1923（接受批准）、#1926（同一候选复查通过）和 #1936（批准操作返回合并 SHA）。在真实交付页另行打开 #1916 和 #1932，分别核对批准前 CI 与合并回执。提交前两项门禁显示「无执行记录」。六张合入后截图、事件直链和逐页摘录保存在验证主机 `~/.local/state/xieshu/v2-issue-65-process-01/post-merge-view-readback/README.md`。

## 门禁管理三视图 · Issue #63 · 本地候选验收

门禁管理页改为交付检查、项目规则和工作树 Hook 三个视图，共用项目、交付 Run 与工作树的地址参数；刷新、前进后退和深链接恢复同一选择。交付检查按所选 Run 的 Temporal 证据先给当前阶段与第一条阻断或等待，再按执行时机列出暂存差异检查、本地敏感路径提示、敏感路径门禁、路径范围检查、必需 CI 和合并批准。每条规则用原 Run 的命中路径、候选与基线 SHA、CI 检查名和事件号说明结果，事件链接指向「真实交付」中同一 Run 的确切事件；签收索引缺少执行事件时显示无证据，不标通过。项目规则平级展示当前配置，只有路径白名单保留编辑入口。工作树 Hook 只作用于所选工作树，由 Run 跳转时按交付记录中的分支与工作树指纹在项目工作树列表中唯一核对，核对不到或已清理时保持空选。项目当前设置与已登记工单的固定策略分开显示。

实现候选 `42793bc8c05d05adb4579ccb3ff6cf9931eca38a`，基准 `2d1b61b`。`npm test` 通过 336 项，`npm run check:architecture` 通过（155 个模块、494 条依赖）。新增 25 项单测：用 `XIESHU_PATH_POLICY_TRIAL` 场景真实执行得到的三份 Temporal 历史截断核对阻断、等待、通过、不适用与无证据状态；夹具规则进入目录后无需专用页面即可显示；当前白名单编辑不影响已登记工单固定的策略与范围；并行切片沿用冻结范围；两次 Run 的原工作树互不串用。地址编解码和 Run 回读另核对 API 状态与实际执行状态分开返回。真实只读核对使用独立宿主（`--profile observe --precommit --gate-diagnostics`）和本机 Temporal：已合并 #61 显示合并回执与事件 #12642，运行中 #63 显示等待候选和开工时固定的关闭模式；项目规则显示 188 条路径与 `delivery-checks`；工作树视图回读 #61 工作树的实际不可用原因。#63、#61、#55 三个 Run 的绑定在 24 棵可选工作树中各唯一匹配一棵，已合并的 #42 工作树已清理，跳转后页面说明原因并保持空选。浏览器 39 项检查无页面错误，覆盖六条规则逐条展开、深链接、跨项目切换和 420px 窄屏。将 `api/precommit-worktree` 的 GET 延迟 1.2 秒后，复测「查看原工作树 Hook → 立即切项目规则 → 后退两次」，视图与焦点停在交付检查；同时修复了该异步切换竞态和规则事实区丢失 `.rule-body` 类的问题。[浏览器验收步骤](../../.git/issue-63-gate-views-evidence/browser/steps.json) · [已清理工作树](../../.git/issue-63-gate-views-evidence/browser/steps-cleaned.json) · [定向场景证据](../../.git/issue-63-gate-views-evidence/targeted/)

本轮没有推送候选、创建 PR 或合并。两个 GitHub 检查与托管端合入由平台办理，目标环境验收尚未进行。

## 普通工单可选路径白名单 · 文档治理记录计划外改动 · 本地候选验收

普通工单默认只按敏感路径核对。项目登记新增路径白名单，未保存时沿用接入清单作为初始内容；门禁管理的「管理项目路径白名单」按所选项目查看、编辑和启停，不需要选择工作树，每行一个仓库内的精确相对文件路径。名单与开关在同一次项目登记更新中保存，只影响之后登记的新工单，启用时清单须非空，非法路径被拒且原配置不变。新登记的工单在开工时固定模式与清单：严格白名单开启时，清单外的改动在推送前被拒，Run 停在需要续办核对，不推送、不建 PR，也不另发反馈；关闭时，旧清单之外的普通改动和新增测试照常发布。模式引入前登记的工单和已有切片沿原范围复验原结果，敏感路径不受开关影响。规则卡按提交前、候选推送前、合并前分组，另标项目级、工作树级和当前候选的配置归属。

文档治理不再因迁移计划之外的文档改动拦截候选。候选核对把计划外的路径和差异随本地候选记录（每个文件最多 4000 字符，最多 16 个文件，超出只记路径），派发进度列出本地候选的实际改动路径，计划外改动按路径展开审阅。不支持的文件类型、错误回报和未完成的治理状态照旧不通过。

实现候选 `dca617ee6fc6a03460139c0eeb414b0aa664b83a`，基准 `aaa38cdba247a0af0f99f47393c5242fea2d281e`。`npm test` 通过 311 项，`npm run check:architecture` 通过。另在真实 Git 工作树、本地 Temporal 和项目登记上运行四个定向场景，其中三个经门禁管理的生产读路径从 Temporal 历史回读所选 Run：关闭严格白名单时，旧清单之外的 `backend/main.mjs`、`new.txt` 和新增的 `test/new.test.mjs` 发布为 PR #37，回读 `pathMode: open`；开启时清单内的改动照常发布，运行中改写清单并重启 Worker 后，清单外的返修在推送前被拒且远端不变，之后登记的工单用新清单，原工单固定的清单不变；模式引入前的登记仍按原项目清单拒绝清单外改动；只配置敏感路径策略的工单固定策略版本，敏感候选在首次推送前阻断并走原会话反馈。Orca 会话与消息传输、GitHub 读取、建 PR 和人工评审由夹具替身模拟。复测时设置 `XIESHU_PATH_POLICY_TRIAL` 为 `open`、`strict`、`legacy` 或 `ordinary`，用固定版本的 Temporal CLI 运行 `test/integration/issue-intake.mjs <新的证据目录>`。[四个场景的报告](../../.git/issue-61-path-allowlist-evidence/targeted/)

门禁管理页面在隔离登记上用浏览器核对 15 步：两个项目各自保存白名单并独立启停，刷新后回读一致；`../outside.md` 和启用空名单被拒且原配置不变；提交前规则标工作树级，白名单和敏感路径发布门禁标项目级，合并批准标当前候选；换到另一棵工作树后项目设置不变；开启时登记的工单固定 189 条路径，之后关闭并换清单，新登记的工单分别固定关闭和 2 条路径，原工单不变。Hook 只影响所选工作树沿既有冒烟夹具的结果，本轮浏览器只读取了 Hook 状态，没有做启停写入。协调者另在真实 DSH 工作台 4442 以独立登记完成 AC4 的项目层核对。文档治理页面在隔离工作台回读同一真实 Run 的候选、两个计划外路径及差异，刷新后一致；该页面的 Activity 为替身，Workflow 为候选代码。[门禁管理步骤与截图](../../.git/issue-61-path-allowlist-evidence/browser/steps.json) · [治理页面的计划外改动](../../.git/issue-61-path-allowlist-evidence/browser-governance/02-governance-unplanned-expanded.png)

同一份夹具和单测放到基准上运行，四个定向场景的首个差异分别是：关闭严格白名单的场景停在开工简报仍写「只在当前工作树的允许路径内实施：example.mjs」；开启时停在项目 CLI 没有 `path-allowlist` 命令；模式引入前的登记走到最后一步，只是门禁回读没有路径模式字段，拒绝清单外改动等其余结果与候选一致；敏感路径场景停在登记没有固定路径模式。基准上 53 项相关单测有 42 项通过，11 项失败全部对应本单新增的行为或接口。[基准对照记录](../../.git/issue-61-path-allowlist-evidence/base-comparison/)

标准对照轮次 `2026-11-25T09-56-09-360Z-4e0bfa80` 以 `aaa38cdba247a0af0f99f47393c5242fea2d281e` 为基准。16 个既有场景两侧均通过，轨迹一致，首次差异均为空。其中的工单登记场景走旧入口，不经过项目登记，固定路径模式的行为由上面的定向场景覆盖。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=2026-11-25T09-56-09-360Z-4e0bfa80)

三个真实接入项目的登记未写入路径白名单，接入清单保持 2、188、4 条。本轮没有改动运行中的项目配置，也没有推送候选或合并；托管端的 PR、合入和目标环境验收尚未进行。

## 真实交付按接入项目筛选 · 本地候选验收

交付页左栏在「任务」上方增加项目下拉框，默认「全部项目」。选项合并项目接入插件的只读名单与交付记录里的仓库；已登记但暂无交付的项目也保留。选中仓库只列该项目的任务，写入 `repo` 查询参数且不改变中栏事件轨迹和右栏详情布局。切换项目时清空不属于当前项目的任务、Run 和事件，无记录时显示「该项目暂无交付记录」并清掉上一任务的摘要、轨迹和详情。带项目的任务、Run 和事件直链、复制事件链接、刷新与浏览器前进后退都恢复同一项目和记录；旧链接仍按全部项目打开，指向别的项目任务时一并清空旧任务状态。项目接入入口缺席或名单读取失败时仍可用交付记录浏览。

本地浏览器用真实登记、签收索引与 Temporal 回读核对了组合工作台和独立观察工作台：默认全部项目显示 4 条任务和 3 个登记仓库；试点筛选只显示 3 条任务；`dsh-tunnel-view` 空态清空上一任务的详情；十步历史往返、刷新、事件直链与旧链接均恢复预期状态。协调者复查发现全部项目内事件后退会重新读取整张任务列表，已在 `popstate` 统一 URL 与内存中的缺省项目；最终在旧链接 `v2-claude-iterator-close-01` 的 #118 和带 `repo` 的同一事件上各点开 #116 再后退，Network 均只有 `api/deliveries/v2-claude-iterator-close-01/events/118?runId=...`，没有 `api/deliveries?withStatus=1`。观察配置下项目名单路由返回 404，交付页仍能从记录中的仓库筛选。三张页面截图和后退取证保存在共享 Git 目录 `delivery-project-filter-evidence/`。[默认全部项目](../../.git/delivery-project-filter-evidence/01-combined-all-projects.png) · [试点筛选](../../.git/delivery-project-filter-evidence/02-combined-pilot-project.png) · [空项目](../../.git/delivery-project-filter-evidence/03-combined-project-without-deliveries.png) · [复查后退](../../.git/delivery-project-filter-evidence/04-reviewer-back-old-link.png) · [共享事件链接](../../.git/delivery-project-filter-evidence/05-shared-event-link.png)

自动化回归新增 3 项页面级测试，覆盖选项合并、筛选、空态、链接恢复、前进后退、事件内后退只请求事件，以及项目名单缺席或失败；另有两个宿主测试核对名单路由的装配与缺席。`npm test` 通过 257 项，`npm run check:architecture` 通过。浏览器观察是实际读取本机登记与 Temporal 的结果，页面级测试使用内存响应，不代替托管端 PR 与 SHA 的合入核对。

## 文档治理派发 · 工作台到本地候选

实现候选 `7df350e5ca74ec78a941bc3b9b0c67b0a7f66c48` 将治理预览、范围确认和实施进度连到同一派发。真实试点对 `dsh-tunnel-view` 的基线 `dd05746e6b11ba3562c5da9456db12bb4fb9ead2` 从工作台确认 20 个路径。脚本在独立 Orca 工作树暂存迁移，Claude 会话 `1c02ad4f-e560-4a89-9da4-11bfa4ec1b8a` 回报了本地候选 `96c28d508b713192b6928a1df3669c7012c9912d`。Run `01a20c70-5b27-7bad-9a74-c2ee9af3c646` 核对候选 HEAD、授权路径和治理状态后结束。三次并发重复请求回读了同一工作树、会话与候选。重新打开页面可以回读原时间线，GitHub 主线仍指向原基线，候选分支留在本机。

独立 Temporal 夹具 Run `01a20c77-c8c6-7f15-95eb-3283ed7478c4` 模拟建树和启动的回执丢失。各执行一次并各回读一次，结束后项目登记能识别该任务已完成。混合迁移夹具有一处内容冲突，生产脚本只暂存了 15 个无冲突路径，再运行得到相同的暂存树。冲突路径进入绑定会话的简报。254 项测试、严格 TypeScript 检查和架构检查通过。证据在共享 Git 目录 `fixed-document-governance-evidence/dispatch/`，见 `live.json`、`browser-timeline.txt`、`repeat.json`、`mixed-conflict.json` 和 `recovery-final.log`。[派发入口](../../README.md#文档治理检查与补齐)

标准对照轮次 `2026-11-24T07-32-35-413Z-2a38397f` 以 `9f6169c217e951b15fda95bc26b618e72d5d7a5f` 为基准。16 个既有场景两侧均通过，轨迹一致，首次差异均为空。清单与报告在同一证据目录的 `comparison-final/manifest.json` 和 `comparison-final/report.html`。

## 固定目录治理 · 协枢自身迁移与生成回归

基准 `13485e01018c8a5fd4b37d000af0215b83644f2e` 上的架构、插件和流程登记移到 `docs/reference/`，进度移到 `docs/other/`。项目治理巡检、补丁和面板共用固定布局。旧自定义落点文件随其他存量资料迁移，面板展示来源、目标和冲突。[目录总图](../document-governance.md)

以已归档的主线试验轮次 `45316520998-1` 重新生成 `docs/reference/product-flows.md`。除落点引用之外，产物与该轮既有输出逐字节相同，覆盖 15 个主编号和 16 个可执行场景。以隔离 Git 索引核对归档更新后的目录，最新入口只保留新路径，原轮次证据继续从历史目录回读。253 项测试及架构检查通过。共享 Git 目录下 `fixed-document-governance-evidence/` 保存原清单、生成文件和索引验证。[归档原件](https://github.com/wug7077-boop/xieshu-v2/blob/ad3003b15a22dc1104a811bc51419970977f5668/runs/13485e01018c8a5fd4b37d000af0215b83644f2e/45316520998-1/manifest.json)

受管试点 `wug7077-boop/dsh-tunnel-view` 以主线 `dd05746e6b11ba3562c5da9456db12bb4fb9ead2` 生成计划，在独立工作树一键迁移原治理规则、插件约定和技术债，补齐项目内治理约定及 Issue 模板。按固定提交核对旧仓的 5 处引用。试点候选 `7c6fbc7898ad7a70cd7540976c9c824d2de3bb4d` 的 36 项测试通过，提交回读为零待处理项。真实工作台核对了旧治理规则到新目录的迁移，以及两项 Matt 技能的预览。前后回读见同一证据目录的 `tunnel-before.json`、`tunnel-after.json`，面板记录见 `workbench-checked.json`。

## 受管项目文档治理 · 只读巡检与补齐预览

以 `13485e01018c8a5fd4b37d000af0215b83644f2e` 为基准，候选在项目接入页增加文档治理面板，由控制端读取受管项目的目标提交。维护者可展开落盘规则、工单约定、任务卡要求、Issue 模板、方案与调研目录，查看拟增加或追加的内容，再在独立工作树生成补丁。默认工单约定要求以 Matt Pocock 的 `/to-spec` 形成正式方案，方案确认后用 `$mattpocock-skills:implement-spec` 推进实施与验收。[命令与落点配置](../../README.md#文档治理检查与补齐)

对 `wug7077-boop/dsh-tunnel-view` 的 `dd05746e6b11ba3562c5da9456db12bb4fb9ead2` 只读检查得到 8 项结果和 6 个拟改路径。在真实 DSH 项目管理宿主中展开了主线上已有的治理规则和拟新增的工单约定，预览中可读到两项技能。隔离 Git 测试覆盖只写指定工作树、过期拒绝、保留既有模板及重复巡检。252 项测试和架构检查通过。共享 Git 目录下 `project-doc-governance-evidence/13485e0/` 保存 CLI 回读与工作台记录。本轮停在受管项目的补齐预览。

## 受管项目工单准入 · 只读预览与启停

真实试点已经证明开工版本可留证并走完合并。下一步把该检查接入控制端项目登记。候选 `2f79a922c0306f5a92ca5da1b9a6ecd5fb49c822` 提供逐工单预览和逐项目启停。预览沿用开工校验，接入前可查既有工单。项目通过接入验收后选择 `required` 或 `off`。开工预留时复核模式，续办沿原 Run，卸载沿既有排空和回读流程。

以已签收的 `3dc10456feb334a013a39ccfd169ad3b2717ef2d` 为基准，这项定向试验首次差异在项目 CLI。基准缺少预览入口，候选能返回缺项和可用的工单快照。在真实 GitHub 只读预览已关闭的试点 Issue #18，回读了原方案文件 `sum.mjs` 和 AC1 至 AC3，指定的隔离登记库保持未创建。[试点 Issue #18](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/18)

在隔离试验中，启用后同一缺项工单不会写入项目预留、Temporal 登记、Orca 工作树或会话。补齐后进入登记 Run `01a20b3e-5e4f-7df9-bcdf-c3695b311938`。关闭准入、暂停接单并重启 Worker，原交付 Run `01a20b3e-e0ad-75d6-8a14-856e0951f567` 继续，原任务卡与预览一致，建树和启动各一次。并发切换、退出排空和重接用 SQLite 回归测试验收。同工单双切片对照 Run `01a20b3e-b03c-7bdf-81bb-9038cf8498a4` 在 #108 收齐，两条会话各启动一次。进程试验运行真实控制 CLI、Git、SQLite 和 Temporal，GitHub 与 Orca 响应用夹具。

原件在共享 Git 目录的 `managed-issue-evidence/2f79a92-b5gceV/`。真实预览见 `real-preview.json`，启停及恢复见 `trial/preview-missing.json`、`trial/policy-off.json`、`trial/project-paused.json`、`trial/workbench-event-1.json`。定向试验用 `XIESHU_ISSUE_ADMISSION_TRIAL=managed` 运行[工单开工夹具](../../test/integration/issue-intake.mjs)。

标准对照轮次 `2026-11-24T01-49-13-563Z-f7594b9c` 的 16 个既有场景在基准和候选均通过，业务轨迹一致，首次差异均为空。归档见 `comparison/manifest.json` 与 `comparison/report.html`。同一候选通过 250 项单测、12 项集成检查和架构检查。

## 从 Issue 追溯开工方案 · 固定试验与试点判据

已登记到[待开发的流程产品债](../reference/product-flows.md#待开发的流程产品债)。主线 `2cd7573` 的隔离试验中，仅有标题的工单仍会触发建树和启动会话。原型加上检查后，缺验收条件的夹具工单在登记前被拒。补齐后创建一棵树、启动一个会话，登记事件 #1 和任务简报记录工单版本与验收项。试验使用真实 CLI、Git 和 Temporal，GitHub 和 Orca 由夹具提供响应。原型、传输账本及历史保存在共享 Git 目录的 `issue-readiness-evidence/2cd7573-4ivWPh/`。

候选 `801779841d4303109d2a088a7c8cf288b9dcfbc8` 在可信项目清单显式启用 `issueAdmission: "required"` 后，对新登记检查目标、范围和验收条件。独立方案用本仓完整提交的文件永久链接，经只读核对后记录提交、路径和 blob SHA。Temporal 登记保留任务卡，Orca 首发简报引用这份快照。双切片各引用分配到的验收项，继续使用操作员确认的允许路径。

| 针对性试验 | 实测结果 |
| --- | --- |
| 单 Issue · 正文短方案 | 主线同类缺项工单在登记 #1 被接收。候选启用准入后首次差异在登记前，拒绝缺项，Temporal 登记、建树和启动会话均为 0。补齐后各创建一次。修改在线 Issue 并重启 Worker，仍使用登记 Run `01a20b0d-e3bf-78f7-aac0-9c38825fce8e` 的事件 #1 和原简报，沿原子 Run 到已发布的 PR #37。 |
| 单 Issue · 双切片共用独立方案 | 指向可变分支的链接、不可读的固定文件和引用不存在验收项的切片均在登记前被拒。通过后在父 Run `01a20b0d-d714-78f3-9de8-a0625d7be98e` 的 #1 保留唯一方案版本。A 和 B 的简报各自包含 AC1 或 AC2。改写在线 Issue、撤下方案夹具并重启，原 Run 收齐两个候选（#108），两条会话各启动一次。 |
| 既有登记续办 | 登记开始时未启用准入，重启前切换为启用。续办沿原登记 Run `01a20b0d-da60-7843-9181-ba924e897ef0` 推进，建树和启动仍各一次。 |
| 两种发布方式 | 启用准入后，分开发布 Run `01a20b11-8ecf-72ed-aa7e-6d72cc0c454f` 回读两个合并回执，合成发布 Run `01a20b11-7cd6-7b3f-b1f1-f38a09ea0a35` 回读一个。两组均在 #20 完成，父单仍开放，原件见 `split-delivery/` 和 `combined-delivery/`。 |

本轮使用真实 CLI、Git 和 Temporal，GitHub 和 Orca 响应由夹具提供。共享 Git 目录下的 `issue-plan-evidence/8017798-VhM3by/` 保存原始记录。单任务见 `single/parent-history.json`、`single/original-brief.json`，双切片见 `slices/history.json`、`slices/slice-briefs.json`，两组各有工作台只读回读 `workbench-event-1.json`。复跑使用 `XIESHU_ISSUE_ADMISSION_TRIAL=1` 执行[单任务夹具](../../test/integration/issue-intake.mjs)，或同时设 `XIESHU_ISSUE_SLICE_TRIAL=1` 执行[双切片夹具](../../test/integration/slice-collection.mjs)。旧登记续办使用 `XIESHU_ISSUE_ADMISSION_TRIAL=resume-legacy`。

标准对照轮次 `2026-11-24T00-56-15-543Z-82248ba7` 以 `2cd75737f4d85c37004a5b0c8d99c9429e012f1f` 为基准。两侧的 16 个既有场景均通过，业务轨迹一致，首次差异均为空。清单和报告在 `comparison/manifest.json` 与 `comparison/report.html`。同一功能候选通过 249 项单测、12 项集成检查和架构检查。

试点准备阶段用既有 Issue #16 核对 Matt Pocock 工单写法及固定提交的文件回读，结果保存在 `pilot-read-only.json`。[既有试点 Issue #16](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/16)

真实受管项目试点使用控制端 `cd20cabd4bd94d756685424fa6c73531b3c8186b`，在 `wug7077-boop/xieshu-v2-pilot` 从 Issue #18 启动 Claude。登记 Run `01a20b26-76ca-75ce-abcf-56281422e4d7` 的 #1 固定工单版本 `407d2042393ac8e6125e2d9499915a51dd215dfec7930d611198a9c20c26c150` 和 `c9920bf0ee131047cfcb9d3fe040b1e7e2569906` 的 `sum.mjs`。#7 的首发简报包含该版本、方案链接和三个验收项。交付 Run `01a20b26-956b-7a48-a1c4-fd24ae949e93` 的 #78 发布 PR #19，候选 `622437c8e36bf5ebdedff9b60d6026a56e75119e` 仅修改 `test/sum-all.test.mjs`。GitHub `candidate-test` 通过 26 项测试，#101 回读通过。

在等待批准时重启 Worker，登记和交付 Run 均沿用原 ID，登记事件 #1 回读一致。Temporal 各调度一次建树、推送和发布，GitHub 按原分支只回查到一个 PR。[Issue #18](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/18) · [PR #19](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/19) · [候选 CI](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/45304785711/job/138145843578) · [登记 #1](http://127.0.0.1:4406/xieshu/experiments/deliveries?delivery=issue-18-92b0b9f36b8964236635f136&runId=01a20b26-76ca-75ce-abcf-56281422e4d7&event=1) · [CI #101](http://127.0.0.1:4406/xieshu/experiments/deliveries?delivery=issue-18-92b0b9f36b8964236635f136&runId=01a20b26-956b-7a48-a1c4-fd24ae949e93&event=101)

原交付 Run 在 #108 接受绑定 PR #19 和完整候选的批准，复核后只调度一次合并，在 #117 回读合并提交 `1c4f9f0f6d231e6e1fc17e0cb4688267f72c66db`，#121 完成批准请求，#122 返回 `merged`。原登记 Run 也完成。GitHub 独立回读确认 Issue #18 随合并关闭，合并提交包含获批候选，在该提交运行 `node --test` 共 26 项通过。实单原件在 `~/.local/state/xieshu/v2-issue-plan-overflow-01/evidence/`，最终索引为 `signoff.json`。[合并回执 #117](http://127.0.0.1:4406/xieshu/experiments/deliveries?delivery=issue-18-92b0b9f36b8964236635f136&runId=01a20b26-956b-7a48-a1c4-fd24ae949e93&event=117) · [GitHub 合并提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/1c4f9f0f6d231e6e1fc17e0cb4688267f72c66db)

| 验证结果 | 下一步 |
| --- | --- |
| 固定试验覆盖缺项拒绝和双切片分配，真实试点覆盖工作流续办、候选 CI、合并与工单关闭 | 当前已满足。后续在受管项目的接入流程评估如何预览项目现有工单格式，以及启用、停用和卸载时如何沿用已登记任务的规则。 |
| 已有模板内容齐全，却因标题或格式被误拒 | 先按已有模板补字段映射，在报告中观察误判，复验通过后再扩大启用范围。 |
| 方案或验收项在开工后漂移，或重启后不能回读原版本 | 优先修复版本绑定与恢复，复验原 Run 和原任务卡后再扩大试点。 |

## 从一张 GitHub Issue 交付 · 真实单 PR 与双切片对照 · 2026-11-23

按 Matt Pocock 的 Spec 结构发布真实试点 Issue #16，用 `npm run task -- --issue 16 profiles/pilot.json` 开工。Orca 为工单创建独立工作树并绑定 Claude。原交付 Run 取得候选 `a0d025fdc93cc21ff78a558c957b73cabd5a908b`（#62），发布 PR #17，确认 `candidate-test` 通过（#101），接收针对该候选的人工批准（#108）并复核 CI（#111）。GitHub 回执（#117）确认合入 `main`，合并提交为 `c9920bf0ee131047cfcb9d3fe040b1e7e2569906`。GitHub 独立回读 Issue 已关闭，合并后的文件树与候选相同，22 项测试通过。[Issue #16](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/16) · [PR #17](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/17) · [候选 CI](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/45173198817) · [原 Run](http://127.0.0.1:4398/xieshu/experiments/deliveries?delivery=issue-16-92b0b9f36b8964236635f136&runId=01a20857-db49-7120-be37-52831326a9f5&event=117)

双切片候选 `778ca33e1208765d78c5e34806a64fbaeb6752eb` 与主线 `cfffe83af808060585e5e17904867e13d7bec2a9` 用同一 Issue 计划对照。第一处差异在开工入口，基准拒绝，派发为零。候选在 #1 固定工单与切片计划，拒绝重叠范围和同工单改用单 PR。Worker 重启后保留原 Run 和会话，两切片各启动一次，在 #97 收齐。分开发布有两次候选推送、建 PR 和合并，合成各有一次。夹具回读分别确认父工单保持开放，工作台读取服务在收集、发布和子交付中均返回同一工单。试验运行真实 CLI、Git、Temporal，Orca 与 GitHub 响应由夹具提供。

双切片原件位于共享 Git 目录的 `issue-slice-evidence/778ca33-deZl50/`，其中 `base/cli.json` 记录基准拒绝，`split/collection/history.json` 和 `combined/collection/history.json` 记录收集，发布对应各目录的 `history.json`、`transport.json` 和 `issue-workbench.json`。真实单 PR 的原始登记和交付历史、批准及 GitHub 回读位于 `~/.local/state/xieshu/v2-issue-nonfinite-01/evidence/`。

同一基准和候选的标准对照轮次为 `2026-11-23T12-16-55-673Z-d819b8b0`。两侧原有 16 个可执行场景均通过，16 项业务轨迹首次差异均为空。报告和 manifest 位于共享 Git 目录的 `experiments/2026-11-23T12-16-55-673Z-d819b8b0/`。

对齐文档治理主线 `6f588333d1a8d6ac6c666f69e235e39ed6ce9cb1` 后，在功能候选 `cf3131499ed508fa9cd66980c43f4dc49ad21335` 复验同一工单。基准仍在开工入口拒绝、派发为零。候选分开收集 Run `01a20870-06b1-72bf-9d2b-d775605a2ff2` 在 #108 收齐，合成收集 Run `01a20870-0699-772f-9d47-5c7f563829d1` 在 #94 收齐。两轮重启前后每个切片各启动一次，发布结果分别是两个 PR 和一个 PR，夹具回读的父工单保持开放。原件位于共享 Git 目录的 `issue-slice-evidence/cf31314-oEeqRN/`。

## 分开 PR 的真实返修 · 试点 PR #12、#13 · 2026-11-23

以产品 PR #32 当时的候选 `c0ed63bab13c13e21886152fde4d42e1a8be91e0` 实际运行协枢、Temporal、Orca 和 GitHub。GitHub 的固定试验轮次 `2026-11-23T03-53-46-847Z-2bd077f9` 通过，原 15 个场景一致，S15 在第 3 步分叉。[产品 PR #32](https://github.com/wug7077-boop/xieshu-v2/pull/32) · [GitHub 固定试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/45108596375)

| 真实证据 | 实测结果 |
| --- | --- |
| [A 的 PR #12](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/12) · [回执 #51](http://127.0.0.1:4391/xieshu/experiments/deliveries?delivery=slice-pr-4096a6019aed61295c2fb296f3025365-1&runId=01a2068c-c5fe-787d-8bb5-25f4e9f3c80a&event=51) | A 的独立测试先获批合并，回读合并提交 `82c11cc6043eefb7caaa6929be761080c937e4d4`。随后强制终止并重启发布 Worker，父 Run 与两个子 Run 保持原 ID。 |
| [B 的失败 CI](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/45108957174) · [反馈 #52](http://127.0.0.1:4391/xieshu/experiments/deliveries?delivery=slice-pr-4096a6019aed61295c2fb296f3025365-2&runId=01a2068c-c5c1-7ccd-9f1b-2d3d24b3d112&event=52) | 真实 CI 失败 SHA 为 `4a2b8a79af650b1c32849c79037926ac65883283`。原 Claude 会话收到一次反馈，重启后沿原交付子 Run 等待修复。 |
| [候选门禁事件 #2095](http://127.0.0.1:4391/xieshu/experiments/deliveries?delivery=slice-pr-4096a6019aed61295c2fb296f3025365-2&runId=01a2068c-c5c1-7ccd-9f1b-2d3d24b3d112&event=2095) | 工作树另有一条已完成的 CI 调研会话，候选读取按会话唯一性门禁暂停。用户同意关闭调研标签页，其历史仍可读取，原交付子 Run 自动接续。 |
| [B 的 PR #13](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/13) · [修复 CI](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/45111918885) · [回执 #3280](http://127.0.0.1:4391/xieshu/experiments/deliveries?delivery=slice-pr-4096a6019aed61295c2fb296f3025365-2&runId=01a2068c-c5c1-7ccd-9f1b-2d3d24b3d112&event=3280) | 原 Claude 会话回报 `1df86b64cd55a053a1e0f506daae4ac10f5f3ef8`。原交付子 Run 在 #3247 更新原 PR，#3264 回读该 SHA 的 CI 通过，#3271 接受独立批准，#3280 取得合并提交 `71d8d7b07f68ac58926a622474c6dff036cb6fa4`。 |

父 Run 在 #12 和 #16 收到两个子回执，#20 返回 `merged`。本轮发现旧工作台要求子 Run 回执中的候选 SHA 等于起始 SHA，导致父 Run 误显示「需核对」。修正只读投影后，从同一份 Temporal 历史回读到「已合并」，原候选和返修候选均可追溯。拉取试点 `main` 后复跑 19 项测试，全部通过。本机原始记录索引位于 `~/.local/state/xieshu/v2-split-live-repair-01/evidence/signoff.json`。[父 Run 终态 #20](http://127.0.0.1:4391/xieshu/experiments/deliveries?delivery=slice-pr-4096a6019aed61295c2fb296f3025365&runId=01a2068c-bfa2-7926-afe1-0aa830b0ef2d&event=20)

## 分开 PR 的单切片返修 · S15 固定试验 · 2026-11-23

轮次 `2026-11-23T03-37-25-255Z-f3024540` 对照产品主线 `dc5533341c637d88db0586712c045d3d5b1f2dd9` 和候选 `436fe482cb602c6fcd6e2e59774dc0421f9d8bca`。原 15 个场景的业务步骤一致。两侧各 16 个场景完成，S15 第 3 步首次分叉。基准的 B 子 Run 以 `repair-budget-exhausted` 结束，父 Run 返回 `needs-attention`。候选将失败反馈送达 B 的原会话，父 Run 继续交付。[S15 对照与事件](http://127.0.0.1:4390/xieshu/experiments/?run=433d74f9fa88a0169ed011f982ae84d3&scenario=slice-pr-split-repair)

| 候选证据 | 实测结果 |
| --- | --- |
| B #35、#41，Orca 传输 #40 | B 的初始 CI 失败。反馈包含原 PR #42、失败 SHA 和检查链接，原会话收到 1 次。 |
| A #51，B #58，CLI #3 | A 独立合并 PR #41。B 越界回报被拒，原 PR head 保持。强制重启发布 Worker 后继续等待 B，同一父子 Run 的推送、建 PR、合并和反馈次数均未增长。 |
| B #80、#86、#93、#102，父 Run #20 | B 保留失败提交和最新目标分支为祖先，以允许路径内的新 SHA 更新原 PR。新 SHA 的 CI 通过，第二次重启后旧 SHA 的批准仍被拒绝，新 SHA 的批准及合并成功。父 Run 收齐两份回执后返回 `merged`。 |

候选共记录 3 次 Git push、2 次创建 PR 和 2 次合并请求。固定试验实际运行 CLI、Temporal、Git、SQLite 和交付适配器，Orca 与 GitHub 使用模拟传输。完整证据位于本机 Git 共享目录下的 `experiments/2026-11-23T03-37-25-255Z-f3024540/`。226 项单测、架构检查、本地 Temporal 集成和上一轮真实分开交付的 4 份历史重放通过。

## 已收齐切片的分开与合成发布 · S14a、S14b 固定试验 · 2026-11-23

轮次 `2026-11-22T16-36-01-976Z-a2450537` 对照主线 `306aabdd2e426af2ee86f1452ce1f693925bde4f` 和功能候选 `2049406966ffd051ceeeb4cc1cccc55044e6dca0`。原 13 个场景业务步骤一致，候选 15/15 通过。S14a、S14b 都在第 1 步分叉，基准实际拒绝发布命令，Git push、建 PR 和合并均为零。

| 交付模式 | 实测证据 |
| --- | --- |
| S14a 分开 | 发布父 Run 在 #7, #9 启动两条单 PR 子交付。临时远端收到 2 次 Git push，模拟 GitHub 分别创建及合并 #41, #42。两条子轨迹各保存原切片 SHA、对应 PR、CI 与独立批准。串错的 PR 或 SHA 均被拒绝。 |
| S14b 合成 | 发布父 Run #7 确认整合提交，#12 启动一个子交付。该提交保留两个候选作为 Git 祖先，A、B 工作树的 HEAD 各自保持。临时远端收到 1 次 push，模拟 GitHub 创建并合并 PR #43。两份原切片 SHA 的批准均被拒绝，整合 SHA 的批准通过。 |

两种方式都先在「等待批准」强制终止发布 Worker，使用原命令接回同一发布 Run，保留各自的 PR 和候选。改写原 Run 的发布方式被拒绝。子 Workflow 在自己的历史中记录 CI、批准与 GitHub 回执。固定试验使用真实 CLI、Temporal、Git 与 SQLite，Orca 和 GitHub 的外部响应由夹具提供。226 项单测、架构与严格 TypeScript 检查通过。已重放 S13 父历史及 S11 登记、交付历史。[S14a 分开时间线](http://127.0.0.1:4387/xieshu/experiments/?run=5eb2f2e8bc12617943a4657a005c915c&scenario=slice-pr-split&view=flat) · [S14b 合成时间线](http://127.0.0.1:4387/xieshu/experiments/?run=5eb2f2e8bc12617943a4657a005c915c&scenario=slice-pr-combined&view=flat)

## 并行切片候选收集 · S13 已合入主线 · 2026-11-23

产品 PR #30 的完整候选 `5e1de6a0bb9a98a0abcfbf22c9a745b81555e08f` 已合入 `main`，合并提交为 `306aabdd2e426af2ee86f1452ce1f693925bde4f`。主线运行 `45043530986-1` 的候选 13/13 通过。[PR #30](https://github.com/wug7077-boop/xieshu-v2/pull/30) · [主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/327364083797992dc87801198609226c40251456/runs/306aabdd2e426af2ee86f1452ce1f693925bde4f/45043530986-1/manifest.json)

轮次 `2026-11-22T14-10-11-713Z-a85c6932` 对照主线 `a782e78ad849a6721b337e021828d97157872826` 和功能候选 `0ead2f2595ee44d489d01b52c19cbfbb0aa4ba18`。原 12 个场景的业务步骤一致，候选共 13/13 通过。S13 首次分叉在第 1 步。基准执行同一命令后拒绝，登记与外部启动均为 0。候选接受同一计划，在一个父 Workflow 内并行派发两棵独立工作树。[S13 对照与时间线](http://127.0.0.1:4385/xieshu/experiments/?run=332f124be5911b5a6a399a978687fbcf&scenario=parallel-slice-collection&view=flat)

| 父 Run 事件 | 这一轮从原始记录核对到的结果 |
| --- | --- |
| #26、#36 | 切片 A 的完整 SHA 验证通过。原父任务继续等 B，拒绝 B 会话中指向 A 的回报。 |
| #49 | 试验在 A 验收后强制终止首个 Worker。第二个 Worker 接回原 Run，保留 A 的候选，识别 B 原回报重复。重启前后两切片各只启动一次。 |
| #60、#71 | B 的当前 SHA 越过该切片允许路径，被拒绝。随后重放较早的错归属报告，仍被判为重复，并可回点最初的拒绝。 |
| #82、#86 | B 提交归属和路径均匹配的完整 SHA。父任务收齐候选，进入待整合。 |

完整 Temporal 历史、CLI 退出记录与模拟 Orca 传输保存在 `candidate/parallel-slice-collection.json`。另用同一夹具在独立 Temporal 和 DSH 宿主回读「真实交付」数据，能分别点击 A、B 的绑定、候选 SHA 和拒绝事件。试验实际运行 CLI、Git、SQLite 与 Temporal，Orca 响应由夹具提供。单测 219 项、架构检查和 TypeScript 严格检查通过。重放通过 S13 父 Run 全历史、S11 原登记与交付历史。[父任务观察示例](http://127.0.0.1:4385/xieshu/experiments/deliveries?delivery=parallel-slices-trial&runId=01a20396-bb48-77a0-9e8d-c499f640a5ba&view=highlights)

## 工作树写入权与 Claude 会话交接 · S12 已合入主线 · 2026-11-22

产品 PR #29 的完整候选 `4192ba195d98acb319e4666e223cb654496f9751` 已合入 `main`，合并提交为 `a782e78ad849a6721b337e021828d97157872826`。主线运行 `45030389704-1` 的候选 12/12 通过。[PR #29](https://github.com/wug7077-boop/xieshu-v2/pull/29) · [主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/33bf079efb7debf206c01471f3f896a8fcc1e122/runs/a782e78ad849a6721b337e021828d97157872826/45030389704-1/manifest.json)

从主线 `bbe6446121f98778178ada4bacb909ddfe1e4f0f` 到功能候选 `7b3056d70de115f5cc72b09bc36b62d07892c32d`，轮次 `2026-11-22T12-58-54-785Z-e3a75cc0` 的原 11 个场景两侧通过，业务步骤一致。S12 首次分叉在第 1 步。基准 CLI 拒绝启动、外部启动 0 次；候选在两棵独立树分别启动了一个会话。候选合计 12/12 通过。[工作台 S12 时间线](http://127.0.0.1:4384/xieshu/experiments/?run=98221f2a7dc16baf8c418a6f8745b2d3&scenario=writer-contention&view=flat)

| 资源账本事件 | 本轮从原始记录核对到的结果 |
| --- | --- |
| #7、#9 | 两个进程争用同一树。`writer-first` 持有写入权，`writer-second` 收到拒绝，事件列出实际持有者及操作 ID。 |
| #12、#15、#16 | 首个模拟 Orca 启动已生效，持有者进程在接收回执前被终止。会话暂不可见时保留待核对，随后凭原简报和原会话恢复。重启前后该树的外部启动次数均为 1。 |
| #17、#23、#26、#27 | 非持有者释放被拒；会话仍挂在树上也不能释放。关闭原会话并由原操作明确释放后，另一切片启动第 2 个会话。重放旧操作保留新持有者。 |

本轮使用真实 CLI 进程、Git 工作树、SQLite 及 DSH 观察宿主，S12 的 Claude 启动、会话位置与回报由 Orca 传输夹具提供。账本原件、CLI 退出结果及传输明细在 `candidate/writer-contention.json`。S11 另用真实 Temporal 验证新版工单入口先建树、后派发，两代入口均只创建一棵树、启动一个 Claude 会话。单测 217 项通过，架构检查和 TypeScript 严格检查通过；旧版工单登记 31 个历史事件及交付 44 个历史事件重放通过。[进程试验](../../test/integration/writer-contention.mjs) · [工作树适配器](../../src/agents/workspace-writer.mjs)

## 从已有 Issue 登记任务与工作树 · S11 已合入主线 · 2026-11-22

产品 PR #28 已按完整候选 `b63437ed23aa7cf1c5ffc14756a18485fedd2475` 合入 `main`，合并提交为 `bbe6446121f98778178ada4bacb909ddfe1e4f0f`。主线运行 `45023235034-1` 的候选 11/11 通过。[PR #28](https://github.com/wug7077-boop/xieshu-v2/pull/28) · [主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/001e4d6f4a388e9be04fd3b10e6b87ab1ed95d56/runs/bbe6446121f98778178ada4bacb909ddfe1e4f0f/45023235034-1/manifest.json)

工单入口已在候选 `b16fb10c41b8aecbea4abc8ba45950d1a0d0079b` 完成固定试验。对照轮次 `2026-11-22T11-55-50-364Z-4e92fbc6` 使用主线 `2847250729b21f4c8f1c1315621640ca714dc2cf` 作为基准。S11 的第一处差异在第 1 步，基准 CLI 拒绝相同请求，外部创建 0 次，候选在登记 Run 事件 #1 接受工单。原十个场景两侧均通过，业务轨迹一致，候选共 11/11 通过。[S11 基准与候选工作台](http://127.0.0.1:4383/xieshu/experiments/?run=d01a6a918d20c90382d81ba78d99dbd6&scenario=issue-worktree-intake&view=flat)

| 证据位置 | 这一轮实际发生的事 |
| --- | --- |
| 登记 Run #7、#13 | 两个 CLI 指向同一登记。模拟 Orca 创建树和会话后，试验中止两个启动进程。Temporal 记录原创建 Activity 超时。 |
| 登记 Run #19、#24 | 重启的进程找回原树、原 Claude 会话及建树时的 SHA，登记 Run 启动唯一的单 PR 子执行。外部建树与会话各一次。 |
| 交付子 Run #7、#18、#26 | 子执行先等候候选，随后通过原会话读到完整 SHA。Git 向临时远端推送一次。 |
| 交付子 Run #34、#40 | 模拟 GitHub 收到一次建 PR 请求，PR #37 正文关联 `Closes #17`。核对该 PR 与候选后进入 `checking-ci`。 |

试验使用真实 npm CLI、Temporal、Git 和临时工作树，Orca 与 GitHub 的外部响应由夹具提供。缺失工单、已关闭工单、PR 编号、异仓工单链接及无效编号均在创建前被拒绝。本机完整历史与传输账本位于该轮目录下的 `candidate/issue-worktree-intake.json`。工作台按登记和交付 Run 区分事件号，可在工单一行内从等待建树查到绑定的分支与 PR。[进程试验](../../test/integration/issue-intake.mjs)

## S03 重复候选按完成事件取证

主线 `b5fd8fb6f47b2d2e8b3c418e5a80e18f61222a36` 与夹具候选 `da4bb771caeb7d942b89d47ef51b47687179924f` 在同一版试验驱动下分别通过十项固定场景。S03 两侧业务一致。[版本对照](http://127.0.0.1:4381/xieshu/experiments/?run=eb5d9cd9f502df089801a678896d296e&scenario=publish-duplicate&view=flat)

夹具等原绑定会话再次报告失败 SHA，确认适配器返回空候选，并取回这次读取已经完成的 Temporal 历史。反馈传输账本只有一次发送，原 Run 保持 `awaiting-repair-candidate`。工作台可从重复读取点回同一 SHA 的原反馈回执。历史证据缺少会话绑定或传输回执时，页面保留普通的空读取说明。

同一候选提交连续进行了三轮自对照。表内事件号依次为反馈回执与重复读取完成事件，每轮两侧的 S03 均显示「业务一致」。

| 轮次 | 工作台 | 基准 | 候选 |
|---|---|---|---|
| 1 | [2026-11-22T07-49-29-680Z-7be50f76](http://127.0.0.1:4381/xieshu/experiments/?run=66b6631473ea3705eec6658ed5b4f484&scenario=publish-duplicate&view=flat) | #35 → #41 | #35 → #41 |
| 2 | [2026-11-22T07-54-13-853Z-347f0bf8](http://127.0.0.1:4381/xieshu/experiments/?run=6224ef32bdb05feae587f726c87edb89&scenario=publish-duplicate&view=flat) | #35 → #41 | #35 → #41 |
| 3 | [2026-11-22T07-58-46-539Z-75a531d2](http://127.0.0.1:4381/xieshu/experiments/?run=a71d319af88dd2cd24aa395eba0ccf2a&scenario=publish-duplicate&view=flat) | #35 → #41 | #35 → #41 |

PR #26 已合入主线。历史 S10 仍在第 7 步分叉，对应基准 #45 和候选 #49。[S10 主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/3127d68d2af658a572e89ab9fce5b64a287204eb/runs/b5fd8fb6f47b2d2e8b3c418e5a80e18f61222a36/44995467458-1/manifest.json)

## 三项交付恢复问题 · 批准后 CI 待定已随 #26 合入 · 2026-11-22

| 优先级 | 原问题 | 修复与证据 |
| --- | --- | --- |
| 1 | 首次 push 已生效但客户端报错 | S08 已随 #23 合入。原 Run 先核对远端分支和完整 SHA；确认后建 PR 一次。 [主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/9818933a347202d3d6562dcfb09f39154d2dbdd5/runs/cdf2d6289078d71d0e5e8c4787e2b39fff551da8/44984021649-1/manifest.json) |
| 2 | GitHub 已给出 PR 编号，详情暂不可读 | S09 已随 #24 合入，主线提交 `27b7bf7147f0e649776f3ae15303df9928fcaeb9`。原 Run 保存编号，重启后只读核对同一个 PR。场景列表随 #25 合入 `d65d165dc7187333472c571645e64219f297bb1f`。 [#24 主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/598b18f0f360f7314fb42aa5ac9ce1134a6eb901/runs/27b7bf7147f0e649776f3ae15303df9928fcaeb9/44991430911-1/manifest.json) · [#25 主线归档](https://github.com/wug7077-boop/xieshu-v2/blob/60a7f5ed05a1fbea5afd867583a18968c4826e0b/runs/d65d165dc7187333472c571645e64219f297bb1f/44991735624-1/manifest.json) |
| 3 | 已批准的 SHA 在合并前 CI 复核时暂回待定 | S10 的功能提交为 `6452537ff701a062f2a29e1201aa82f1d6556788`。原批准在同一 Run 等待，只对原 PR 和完整 SHA 生效。[工作台 · 获批候选等待 CI](http://127.0.0.1:4380/xieshu/experiments/?run=348b9ffb80857d28e507fb84b816ef8a&scenario=approved-ci-pending&view=flat) |

本地轮次 `2026-11-22T06-27-09-637Z-f1565ac0` 对照主线 `d65d165` 与功能提交 `6452537`，两侧各十项通过。原九个场景的业务轨迹及终态一致。S10 在第 7 个业务步骤首次分叉。基准的 #45 拒绝批准请求并转人工；候选的 #49 记录新 Worker 接手原 Run。

| S10 候选事件 | 回读结果 |
| --- | --- |
| #36、#39、#52 | 原批准绑定试验 PR #42 和候选 `13fa29160a9e1c0594cfd36d6d8b910c3bf05f71`。Worker 重启前后都读到这个 SHA 的 CI 待定，传输账本均为 0 次合并 PUT。 |
| #63、#69 | Workflow 读到通过，合并适配器在写入前又读到待定。此时合并 PUT 仍为 0 次。 |
| #80、#86、#90、#91 | CI 再次通过，模拟 GitHub 收到 1 次合并 PUT。原批准完成，原 Run 返回 `merged`。 |

另两条独立 Temporal 回归分别在待定后返回明确失败、返回新 head。两者都保留原 PR、获批 SHA 和决定 ID，转入 `reconciliation-required`，合并 PUT 各为 0 次。该轮试验目录下 `candidate/approved-ci-pending-failed.json` 与 `candidate/approved-ci-pending-stale.json` 保存查询状态、完整历史和传输账本。这两条是 S10 的阻断用例。

本地 `npm test` 195 项、Temporal 集成 12 项、架构检查和严格 TypeScript 检查通过。候选 Workflow 离线重放了修复前提前结束的 S10、修复后的三种结果及历史首绿和合并回执丢失 Run。试验实际运行 Temporal 和 GitHub 适配器，GitHub 传输及 CI 响应由本地夹具控制。

## 固定试验的场景列表与分叉事件 · 2026-11-22

场景编号 S01–S09 跨轮固定，列表按轮次记录生成。每行说明该场景验证什么，分别展示两侧试验结果和版本差异。切换对照轮会比较两轮各自的候选。点击首个业务分叉会按两侧各自的结果事件号定位时间线。终态差异直接定位两侧终态，缺少对应事件时保留步骤摘要。[工作台 · 九场景与 S09 分叉](http://127.0.0.1:4379/xieshu/experiments/?run=4811f8e824e9220a4d02ca6fe7a4e259&scenario=known-pr-readback-unavailable&view=flat)

| 浏览器验收 | 观察到的结果 |
| --- | --- |
| 九场景轮次 `2026-11-22T04-41-07-959Z-dea10317` | S09 两侧通过，第 3 步分叉，对应基准 #21、候选 #23。S08 第 6 步分叉，对应基准 #48、候选 #50。在平铺时间线启用层次筛选后，点击分叉仍能看到结果事件。 |
| 八场景轮次 `2026-11-22T03-56-15-732Z-c1f8aacf` | 当轮列出 S01–S08。点击 S08 第 2 步分叉展开两侧分组，分别对应 #13、#15，可打开 Agent 视图回读候选原始事件 #15。 |
| 九场景轮次选择上述八场景轮次作对照 | S09 显示「对照无记录 · 候选通过」和「不可比较」。 |

此改动以 [PR #24](https://github.com/wug7077-boop/xieshu-v2/pull/24) 的 `73f10fa237921daf049ad32b55b1e331c99ee3a3` 为基准。功能候选 `3bc53758330e3f1cd4f3a8c5c46f27d2dbdc3055` 的固定试验轮次为 `2026-11-22T05-25-25-126Z-a9c43d07`，两侧各九项通过，九项业务轨迹及终态均一致。页面的分叉导航用上表中确有差异的历史轮次验收。`npm test` 191 项通过，架构检查通过。[本轮工作台](http://127.0.0.1:4379/xieshu/experiments/?run=64876d142a38c5e241d41a15b1df922d&scenario=publish-green)

## 建 PR 已返回编号、详情暂不可读 · 产品 PR #24 已合并 · 2026-11-22

GitHub 的创建回执先进入 Temporal 历史。原 Workflow 保存 PR 编号，首次核对和重启后的核对都直接读取该编号。仓库、分支、工作流标记、开放状态、候选和远端 ref 全部通过才调度 CI。等待期间沿用交付 CLI 的 `reconcile-publication`。[产品 PR #24](https://github.com/wug7077-boop/xieshu-v2/pull/24) · [工作台 · 已知 PR 详情暂不可读](http://127.0.0.1:4378/xieshu/experiments/?run=4811f8e824e9220a4d02ca6fe7a4e259&scenario=known-pr-readback-unavailable&view=flat)

主线 `cdf2d6289078d71d0e5e8c4787e2b39fff551da8` 与功能候选 `e4c85fe27bc0be1c7a510df1aca36071bd5924c5` 的本地轮次为 `2026-11-22T04-41-07-959Z-dea10317`，两侧各九项通过。前七项业务轨迹一致。第八项「首次推送回执丢失」在第 6 个业务步骤（index 5）首次分别显示基准的一次发布和候选的「已取得编号、待核验」，两侧最终均等待批准。第九项在第 3 个业务步骤（index 2）首次分叉，基准在 #25 转人工，候选在同一 Run `01a20191-4c60-760e-b6fa-3bf7f983906a` 确认 PR #51 并等待批准。

| 候选事件 | 可回读的事实 |
|---|---|
| #23、#29 | GitHub 返回 PR #51 后，Temporal 记录该编号。首次按号 GET 暂时不可用，原 Run 保存 #51，尚未开始 CI。 |
| #35、#43 | 新 Worker 接手同一 Run。错误 SHA 的核对被拒，两个并发核对共用第二次详情读取。仍读不到时继续等，累计创建请求为 1。 |
| #55、#62 | 第三次按号读取确认 #51 及候选 `13fa29160a9e1c0594cfd36d6d8b910c3bf05f71`。随后 CI 活动另读一次该 PR 并报告通过。恢复期间始终只读原编号，累计推送 1 次、创建请求 1 次。 |

固定试验使用真实 Temporal、临时裸 Git 仓库与受测适配器，GitHub 和 CI 响应来自夹具。两侧原始历史和传输账本位于共享 Git 目录 `experiments/2026-11-22T04-41-07-959Z-dea10317/{base,candidate}/known-pr-readback-unavailable.json`。工作台已验证三次回读的顺序、从 #35 点回 #23、#29 的关联事件，以及 Agent 详情的完整远端 SHA。

本地 185 项测试、九项 Temporal 集成、严格 TypeScript 和架构检查通过。新版已重放试点 PR #4 至 #7 的真实历史（51、223、139、110 个事件）及旧版首次发布、推送超时历史。补充进程试验在按号 GET 中途终止 Worker：新 Worker 读到原编号，请求超时或证据不全时继续等待，确认后才检查 CI。另三例分别返回其他 PR 编号、目标分支或远端 SHA，均转人工且无 CI 调度。历史和模拟调用记录在同轮次本地目录 `worker-crash/`。

GitHub 以相同主线和功能候选独立执行轮次 `2026-11-22T04-41-39-881Z-09024415`，两侧各九项通过，两处首次差异与本地一致。PR 更新轮次 `2026-11-22T04-41-41-161Z-01d25c63` 的两侧各九项通过，归档保存每个场景的三层投影。[主线与功能候选的云端对照](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44986155484) · [产品检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44986157343) · [PR 轮次不可变归档](https://github.com/wug7077-boop/xieshu-v2/blob/90ab362edf730d2adff01e1660224c2199625cdf/runs/e4c85fe27bc0be1c7a510df1aca36071bd5924c5/44986157337-1/manifest.json)

## 首次 Git 推送回执丢失 · 产品 PR #23 已合并 · 2026-11-22

候选 `ae44c5e6c3dc15660d38c2534842ca7a3075b6b9` 已合入主线 `cdf2d6289078d71d0e5e8c4787e2b39fff551da8`，两者的 Git 文件树一致。主线轮次 `2026-11-22T04-12-48-176Z-0ac42c85` 的基准与候选各八项通过。[主线不可变归档](https://github.com/wug7077-boop/xieshu-v2/blob/9818933a347202d3d6562dcfb09f39154d2dbdd5/runs/cdf2d6289078d71d0e5e8c4787e2b39fff551da8/44984021649-1/manifest.json)

主线 `f8765a6ba99360daead2463a663fee717303a379` 与功能候选 `9acd8c3ba5506c4c7c819b92937d4bb73870623e` 的本地对照轮次为 `2026-11-22T03-56-15-732Z-c1f8aacf`。基准、候选各八项通过。八项轨迹首次都在第 2 个业务步骤分叉（index 1）：基准把推送和建 PR 放在一次发布里，候选在同一位置单列首次 Git 推送。前七项终态相同。第八项 `initial-push-receipt-lost` 的基准在 #17 转人工，累计推送 1 次、建 PR 请求 0 次。候选在同一 Run 完成核对，CI 通过后等待批准。[工作台 · 首次推送回执丢失](http://127.0.0.1:4377/xieshu/experiments/?run=ccb32dfa7d1411ec370851a9e0daec9f&scenario=initial-push-receipt-lost&view=flat) · [产品 PR #23](https://github.com/wug7077-boop/xieshu-v2/pull/23)

| 候选事件 | 可回读的证据 | 累计推送 / 建 PR 请求 |
|---|---|---|
| #15、#21 | 临时 Git 远端已接受候选，推送回执丢失。新 Worker 接手原 Run `01a20167-992a-7e07-9b66-220890c15d6a` 时，建 PR 活动尚未调度。 | 1 / 0 |
| #25、#40 | 第一次只读核对暂时读不到远端，任务继续等待。之后两个并发核对共用一次读取，确认绑定分支为完整候选 `13fa29160a9e1c0594cfd36d6d8b910c3bf05f71`。错误 SHA 的核对请求在调度前被拒绝。 | 1 / 0 |
| #48、#54 | 重新检查工作树、范围、同源 PR 和远端 ref 后首次创建 PR。模拟 GitHub 返回 #51，该 PR 与候选的检查通过，Run 等待批准。 | 1 / 1 |

真实 Temporal、受测活动和临时裸 Git 仓库参与执行，GitHub 及 CI 由夹具提供。共享 Git 目录 `experiments/2026-11-22T03-56-15-732Z-c1f8aacf/{base,candidate}/initial-push-receipt-lost.json` 保存两侧历史与传输账本。在工作台展开候选 #21，可以点回 #15、#25、#40、#48。阅读视图显示当时的写入次数，Agent 视图保留完整远端 SHA。

本机 170 项测试、八项 Temporal 集成、架构检查和严格 TypeScript 检查通过。两侧首次推送和首次建 PR 的四份历史均已重放；另重放试点 PR #4 至 #7 的原始历史（51、223、139、110 个事件）。补充进程试验对正在执行推送和建 PR 的 Worker 发送 SIGKILL，替换 Worker 后分别收到真实 Activity 超时。前者确认远端后创建一次；后者连续核对两次仍等待，累计创建一次。补充试验用计数夹具记录写入，原始历史和计数保存在同轮次本地目录 `worker-crash/`。

GitHub 对同一基准和功能候选运行轮次 `2026-11-22T03-58-05-504Z-771c8b15`，两侧各八项通过。归档保留三层投影，manifest 为 605325 字节。[产品检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44982933550) · [云端试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44982933551) · [不可变归档](https://github.com/wug7077-boop/xieshu-v2/blob/697b2ac0e593f46bd041b3b3daaad18e165e6d1b/runs/9acd8c3ba5506c4c7c819b92937d4bb73870623e/44982933551-1/manifest.json)

## 首次建 PR 成功但回执丢失 · 产品 PR #22 已合并 · 2026-11-22

获批候选已合入主线 `f8765a6ba99360daead2463a663fee717303a379`。主线轮次 `2026-11-22T00-32-14-287Z-ac2ea442` 保留两版各七个固定场景的运行记录。[主线不可变归档](https://github.com/wug7077-boop/xieshu-v2/blob/60394b1ce1ad555aa2e3132387795ca8e24d87d6/runs/f8765a6ba99360daead2463a663fee717303a379/44967076050-1/manifest.json)

整合提交保留两版功能提交的 Git 历史。两棵独立工作树都从主线 `0a79be429a0fbd6227b1cde51121f61dfe6e5545` 开始。两版各自对照主线，基准与候选各七个固定场景通过，原六项业务轨迹一致。新场景 `create-pr-receipt-lost` 的首次差异都在第 3 个业务步骤，基准在 #17 结束并要求人工核对。

| 独立候选 | 本地对照轮次 | 实测结果与取舍 |
|---|---|---|
| [主候选 3a628ca](https://github.com/wug7077-boop/xieshu-v2/commit/3a628ca1d8670e9d3d77ca00b752d05df47cd976) | `2026-11-21T20-29-53-425Z-9c19e692` | #21 确认原 Run 已恢复，#25 查询为空，#36 按编号确认 PR #51，#43 的 CI 通过后停在等待批准。保留跨页查重、不限目标分支的查询、按编号读详情、已见 PR 编号固定和错误批准拒绝。 |
| [Claude 候选 56fb693](https://github.com/wug7077-boop/xieshu-v2/commit/56fb6935bfa9306ea94c4068a3e1c501950f2e4b) | `2026-11-21T20-43-40-759Z-40b5a2b5` | #36 找回 PR #42，#43 的 CI 通过，#50 接受批准，#57 调度模拟合并，#64 工作流返回 `merged`。采纳独立读取远端 Git ref 和正确批准后的完整收尾。 |

整合后的恢复只读 GitHub 列表、PR 详情和绑定仓库的远端 ref。PR 详情仍显示旧 SHA 而分支已移动或删除时转人工。暂时无法读取 Git 时，原 Workflow 记住已见编号，等待下次核对。固定试验用临时 Git 远端、真实 Temporal 和受测发布、核对及合并适配器；GitHub、CI 与批准来自夹具。两版原始历史和传输账本保存在共享 Git 目录 `experiments/<轮次>/{base,candidate}/create-pr-receipt-lost.json`。[主候选的工作台](http://127.0.0.1:4373/xieshu/experiments/?run=fac47d1a7ee8524198dcb30ee0b09bd4&scenario=create-pr-receipt-lost&view=flat) · [Claude 候选的工作台](http://127.0.0.1:4374/xieshu/experiments/?run=44737cc28b51ac27d4953b6809998504&scenario=create-pr-receipt-lost&view=flat)

整合功能候选 `77985b7debd09c00277456e46ce2307f54199972` 对照同一主线，本地轮次 `2026-11-21T21-04-10-178Z-82482f0a` 两侧各七场景通过。原六项业务轨迹一致，第七项仍在第 3 个业务步骤首次分叉。候选同一 Run `01a1ffee-0ea7-7640-87d5-4b344f827358` 的 66 个事件可在工作台逐步展开。[整合轮次工作台](http://127.0.0.1:4373/xieshu/experiments/?run=f53d48f4c338ca1db6a74e5d95935021&scenario=create-pr-receipt-lost&view=flat) · [产品 PR #22](https://github.com/wug7077-boop/xieshu-v2/pull/22)

| 候选事件 | 人可以核对的事实 |
|---|---|
| #13、#21、#25 | 建 PR 已生效，调用方未收到编号。新 Worker 接手原 Run，第一次查询为空，保持等待。 |
| #36、#45 | 找到唯一开放的 PR #51；按编号读到的 PR head 和远端 Git 分支都指向 `13fa29160a9e1c0594cfd36d6d8b910c3bf05f71`。随后 CI 通过。#36 可点回 #13；Agent 详情保留完整 SHA。 |
| #52、#55、#61 | 夹具先提交了错误 PR 和错误 SHA 的批准，两次都被拒。#52 仅接受匹配 PR/SHA 的批准，#55 合并前复核通过。#61 按编号读回模拟合并提交 `9999999999999999999999999999999999999999`。 |
| #65、#66 | 原批准更新完成，Workflow 返回 `merged`。恢复结束时共 1 次 push、1 次 POST、0 次 PUT。获准后全程共 1 次 PUT。 |

本地 159 项测试、七项 Temporal 集成、严格 TypeScript 和架构检查通过。基准 17 个事件、整合候选 66 个事件，以及试点 PR #4、#5、#6 的 51、223、139 个真实历史事件均通过离线重放。浏览器实测了默认阅读视图、从 #36 回到 #13 的关联事件，以及 Agent 视图的远端完整 SHA。

GitHub 轮次 `2026-11-21T21-06-55-049Z-b6384e7c` 对照同一主线与整合功能候选，两侧各七项通过，归档中的第七场景保留 #13 到 #66 的证据。产品检查已通过。[云端试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44949802464) · [产品检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44949802546) · [不可变试验归档](https://github.com/wug7077-boop/xieshu-v2/blob/3dfffdc7149e30d9b689a36c2503866757a2124a/runs/77985b7debd09c00277456e46ce2307f54199972/44949802464-1/manifest.json)

## 合并已生效但回执丢失 · 产品 PR #21 · 2026-11-22

第六个固定场景 `merge-receipt-lost` 让受测版本的合并适配器执行已获批准的合并。模拟 GitHub 先把 PR #42 标为已合并、写入传输记录，再丢弃响应。Temporal、适配器、领域判断、Worker 重启和两次交付 CLI 核对均实际执行。试验使用本地批准记录与模拟 GitHub 响应。[产品 PR #21](https://github.com/wug7077-boop/xieshu-v2/pull/21) · [只读核对命令](../../README.md#单-pr-自动交付)

以主线 `b4032b0ede7f3aa1a155a8e67b30958bf0ca244b` 对照功能候选 `290b0e04081fb2b7ce085d2d45c58e4e91585c85`。本地轮次 `2026-11-21T19-30-43-040Z-8885e71c` 和云端轮次 `2026-11-21T19-31-36-431Z-fb2ab7a3` 两侧各六个场景通过。原五项的业务轨迹一致。新场景两侧均在 #35 记录合并 Activity 失败，夹具均只收到一次 PUT。第 7 个业务步骤首次分叉，基准 #38 记录 Workflow Task 失败，取证时 Run 仍为 `RUNNING`，业务阶段未能取得；候选 #47 的只读核对返回 `pending`。[本地工作台](http://127.0.0.1:4372/xieshu/experiments/?run=0ca35557dce39e14918fd30ad560bc91&scenario=merge-receipt-lost&view=flat) · [云端永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/ca9f3cd3f6513594298f6b47db7a8eadd5405537/runs/290b0e04081fb2b7ce085d2d45c58e4e91585c85/44941369026-1/manifest.json)

| 候选证据 | 工作台可核对的事实 |
|---|---|
| #26、#33、#35 | 原批准绑定 PR #42、候选 `13fa29160a9e1c0594cfd36d6d8b910c3bf05f71` 和决定 `merge-receipt-lost-approval`。唯一一次 PUT 已生效，回执丢失。 |
| #43、#47、#58 | 新 Worker 接手原 Run `01a1ff98-6455-7823-b8b8-97504eb7e24f`。首次 GET 无法取得 PR，原批准继续等待。第二次 GET 确认目标分支、原 PR、获批候选和合并 SHA。两次回读时累计 PUT 均为 1。 |
| #63、#64 | 同一批准请求返回夹具合并 SHA `9999999999999999999999999999999999999999`，Workflow 返回 `merged`。重复批准和错误候选 SHA 均在调度核对 Activity 前被拒。 |

轮次目录 `.git/experiments/2026-11-21T19-30-43-040Z-8885e71c/` 的 `base/merge-receipt-lost.json` 和 `candidate/merge-receipt-lost.json` 保存两侧历史与传输记录。基准 40 个事件和候选 64 个事件均通过离线重放。试点 PR #4、#5、#6 的真实历史也通过重放，分别覆盖 51、223 和 139 个事件。

浏览器验收时修复了阅读视图渲染嵌套字段会留白的问题，并区分基准取证与候选重启两种来源。已在默认阅读视图从 #43 点回 #26，打开 #35、#47、#58 和两个完成事件，并切换 Agent 视图核对相同记录。阅读视图修复候选为 `0b89dab15f0d8ea07c5fc58940339f8784f2a5c7`，139 项本地测试和架构检查通过。再与同一主线对照的本地轮次 `2026-11-21T19-35-44-596Z-b42b2174` 两侧六场景通过，原五项一致，新场景仍在第 7 步分叉。[阅读视图验收轮次](http://127.0.0.1:4372/xieshu/experiments/?run=3034f1d877b8a133ae98ce5808309b08&scenario=merge-receipt-lost&view=flat)

## 在途真实交付观察 · 试点 PR #6 从等待批准到合并回读 · 2026-11-22

产品 PR #20 已按获批候选 `335ff8213e39640636c511a9921a684b63b92cb5` 合入 `main`。合并提交 `e3d7a1c452c7bb863cba96f548471239bcf1fa73` 的文件树与候选一致。主线轮次 `2026-11-21T19-10-13-605Z-dc2527c1` 对照合并前的 `89c689a` 和合并后的 `e3d7a1c`，两侧各五个固定场景通过，五项均无首次业务差异。[候选检查](https://github.com/wug7077-boop/xieshu-v2/pull/20/checks) · [主线试验归档](https://github.com/wug7077-boop/xieshu-v2/blob/4df501e2748a40272c386883eeb852666b242774/runs/e3d7a1c452c7bb863cba96f548471239bcf1fa73/44939451878-1/manifest.json)

产品候选 `f394f08` 在观察配置下接入交付 CLI 使用的 Temporal。基准工作台依靠已签收任务索引；候选工作台在试点 PR #6 等待批准时，已从原 Run 展示了这笔真实任务。独立 Claude 会话给 `sumIterable` 补上了遇到非数字时关闭生成器的回归测试。任务 `v2-claude-iterator-close-01` 的 Run 为 `01a1ff6f-891b-77c5-bce8-215f0c993350`。#95 取得候选，#101 确认 PR #6 指向 `72487e4f7289b71b98812d70ff8b63f6a82dcbd0`，#118 读到该 SHA 的 CI 通过。浏览器从任务详情能点回同一 Run 的候选和 CI 事件。此处记录批准前的实测。[产品 PR #20](https://github.com/wug7077-boop/xieshu-v2/pull/20) · [试点 PR #6](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/6) · [候选检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44937548344) · [工作台事件 #118](http://127.0.0.1:4370/xieshu/experiments/deliveries?delivery=v2-claude-iterator-close-01&runId=01a1ff6f-891b-77c5-bce8-215f0c993350&event=118)

本机 123 项测试和架构检查通过。真实 Cordis 宿主卸载、重新装配记录服务后仍能读取 #118；连接不可用时仍能打开本地签收记录。另以历史试点 PR #4 的完整原件校验已完成运行的投影，合并回执为 #46。本地固定试验轮次 `2026-11-21T18-59-10-545Z-80ab60d8` 对照 `89c689a` 与 `f394f08`，两侧各五个场景通过，首次业务差异均为空。[固定试验对照](http://127.0.0.1:4370/xieshu/experiments/?run=ebafa83d1bd80d18344e3f8008328b30) · [云端试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44938514626)

用户批准 PR #6 的上述完整候选后，原 Run 的 #125 接受该决定，#128 复核同一 SHA 的 CI，#134 取得 GitHub 合并回执，#138 完成批准请求，#139 返回 `merged`。GitHub 确认已合入试点仓 `main`，合并提交 `c3bad7f70f6a74d9c73e2cb8f83cfa29883b134a` 的文件树与获批候选一致。合并树的 8 项测试通过，139 个 Temporal 事件完整离线重放通过。写入签收索引前后，工作台均列出同一笔任务；归档后仍能用原 Run 回看 #118 和 #134，并能展开 GitHub 原件的合并记录。[签收索引](../history/claude-iterator-close-signoff.json) · [GitHub 合并提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/c3bad7f70f6a74d9c73e2cb8f83cfa29883b134a) · [工作台回执 #134](http://127.0.0.1:4370/xieshu/experiments/deliveries?delivery=v2-claude-iterator-close-01&runId=01a1ff6f-891b-77c5-bce8-215f0c993350&event=134)

## 观察与试验两种 DSH 配置 · PR #19 合入 · 2026-11-22

GitHub 将批准的候选 `5d9c02b94c1d7eb07d5ef493ddc7bce8fed5ae1b` 合入 `main`，合并提交为 `51e04bb1875dbe908f0aaaf6eda127d5bd754956`，文件树与候选一致。主线轮次 `2026-11-21T18-37-53-672Z-ac06c4ca` 对照合并前的 `00e04e7` 与合并后的 `51e04bb`，两侧各五个固定场景全部通过，五项均无首次业务差异。[候选检查](https://github.com/wug7077-boop/xieshu-v2/pull/19/checks) · [主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44936559172) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/9234d07809a95774f01309cc4605409c1dda9690/runs/51e04bb1875dbe908f0aaaf6eda127d5bd754956/44936559172-1/manifest.json)

以 `00e04e7` 为基准，功能候选 `d36c329` 通过 113 项测试与架构检查。`observe` 在浏览器隐藏运行按钮，运行接口的 GET、HEAD、POST 均返回 404。相同的固定试验和真实事件直链仍可回读。在同一 Cordis 宿主卸载启动器后，试点 PR #4 的 #46 仍引用调度 #44，候选和合并 SHA 与原件一致。交付 CLI 另在独立 Temporal 与合成只读 Orca 上验证了启动绑定和等待候选。[观察配置](../../profiles/dsh/observe.json) · [试验配置](../../profiles/dsh/experiment.json) · [PR #19](https://github.com/wug7077-boop/xieshu-v2/pull/19)

从试验配置的页面运行轮次 `2026-11-21T18-26-27-625Z-a66773ff`，基准和候选各五个场景通过，各场景首次差异均为空。GitHub 独立运行试验 CLI 的轮次 `2026-11-21T18-25-19-071Z-a4b4d36a` 也全部通过。其中「重复候选」在第 5 个业务步骤首次分叉，候选捕获时已调度读取 #40，尚无完成事件；两侧均处于 `awaiting-repair-candidate`。其余四项一致。[工作台本地轮次](http://127.0.0.1:4328/xieshu/experiments/?run=ff8ff1d5225f514f4613a29fa2df2e6c) · [云端永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/18b968affd530384152af523c0cfbf7b13bc0fb1/runs/d36c329ed465e484474548156faad06fa0bcae41/44935417616-1/manifest.json)

## 真实交付时间线按业务步骤分组 · 2026-11-22

真实交付页时间线默认按业务步骤分组折叠：活动的调度行开新一轮，开始与结果行跟随同活动组（GitHub 证据行穿插不拆组），GitHub 检查证据与引擎事务归入所属步骤，引擎内部调度默认隐藏；开关可切回按日期平铺与展开内部调度。行数据补活动名、活动角色与技术行标记。试点 PR #4 的 62 条轨迹归为 7 组骨架。

[工作台 PR #17](https://github.com/wug7077-boop/xieshu-v2/pull/17) 按批准的候选 `e6cfdb466cbf4474b387cee7bb596a66274a9aa8` 合入 `main`，合并提交 `5c14f796ce969ded62fa7498d2608ae17fa452a3`。候选通过 106 项本地测试与两项 PR 检查；本地对照轮次 `2026-11-21T17-53-34-146Z-f713a680` 五场景业务一致。合并后主线轮次将 `954e69e` 与 `5c14f79` 对照，五个固定场景全部无差异。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=2026-11-21T17-53-34-146Z-f713a680) · [主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44933374391) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/a53fac6ec8c048225f20862857909782183b6799/runs/5c14f796ce969ded62fa7498d2608ae17fa452a3/44933374391-1/manifest.json)

上线后发现分组列表与试验页 `.steps` 全局限高冲突，导致展开组后无法滚动、折叠态误报无记录。[修复 PR #18](https://github.com/wug7077-boop/xieshu-v2/pull/18) 按批准的候选 `98667173334c05eee666b4d3da38330dd2953407` 合入 `main`，合并提交 `ce781e85e6f259fc5f226e511cc72f91675fc6e7`：滚动交还外层容器，并拉高三连框。候选通过 106 项测试与两项 PR 检查，本机浏览器实测展开组可滚动、折叠态无提示。合并后主线轮次将 `1292d53` 与 `ce781e8` 对照，五个固定场景全部无差异。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44934531032) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/b878f315c33cf57ff4d25fcd4c713eaf8ea35fa0/runs/ce781e85e6f259fc5f226e511cc72f91675fc6e7/44934531032-1/manifest.json)

## 模块解耦约束 · PR #16 合入 · 2026-11-22

GitHub 确认候选 `817e1ff33ae93c1fd0418a267e1a6c42d3de8fe6` 合入 `main`，合并提交为 `00e04e79d90d56e96e798ea0bf0564100909cfbe`。合并时保留两侧新增的进度条目。合入后的主线五场景双侧通过，首次业务差异均为空。[PR #16](https://github.com/wug7077-boop/xieshu-v2/pull/16) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/a6cd5167d6da94e185d2757cd5f2ac450722c80d/runs/00e04e79d90d56e96e798ea0bf0564100909cfbe/44934809975-1/manifest.json)

在主线基准 `954e69e` 上运行新检查，定位到 `src/domain/project.mjs:2 → fs/promises`。功能候选 `c007a26` 将可信清单读取移入控制端，48 个模块、93 条依赖全部通过。110 项测试通过，覆盖三条禁止方向及其修复提示、可信清单真实路径校验、历史重放和 DSH 插件卸载。[架构约束](../reference/architecture.md#模块依赖约束) · [PR #16](https://github.com/wug7077-boop/xieshu-v2/pull/16) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44932267360)

固定试验轮次 `2026-11-21T17-49-10-423Z-ccf6d41c` 对照 `954e69e` 与 `c007a26`，两侧各五个场景通过，五项首次业务差异均为空。另用候选版 DSH 从已签收的试点 PR #4 历史回读 #46，核对候选和合并 SHA 及关联调度 #44。同一事件的 POST 请求返回 405。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=d9ee7fcb1b23aa76fb70eac47a52f081) · [云端对照](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44932267320) · [试点合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46)

## 时间线差异标注 · 2026-11-22

固定试验页新增基准与候选的差异标注：分叉前的组两侧逐行核对一致打 ✓（不一致的组标 ⚠、行标黄），首处分叉组 ▲ 高亮并默认展开，分叉后仅一侧有的步骤标 ◆；两栏顶部新增差异概览条，不展开任何组即可看到几步一致、从第几步分叉、另一侧多几步。same 轮次显示两侧逐行一致。引擎内部调度行不参与逐行核对，避免分叉后对侧调度行落入分叉前组造成误报。改动仅限工作台前端两个文件。

[工作台 PR #15](https://github.com/wug7077-boop/xieshu-v2/pull/15) 按批准的候选 `861d4c4cec95e77004749304edd787d1614ff566` 合入 `main`，合并提交 `144cb1ef357b4333f5f545661557b28f224e4ec0`。候选通过 106 项本地测试与两项 PR 检查；本地对照轮次 `2026-11-21T17-24-04-793Z-c4137b14` 五场景业务一致。合并后主线轮次将 `a64b826` 与 `144cb1e` 对照，五个固定场景全部无差异。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=2026-11-21T17-24-04-793Z-c4137b14) · [主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44930208024) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/adfd54150801a39c44dbd54e9ee5c97f064ff19e/runs/144cb1ef357b4333f5f545661557b28f224e4ec0/44930208024-1/manifest.json)

## 时间线按业务步骤分组折叠 · 2026-11-22

固定试验页的时间线默认按业务步骤分组折叠：组头显示步骤、结果、轮次与组内事件数，展开后是原有三层事件明细，点击行仍可看详情并回读 Temporal 事件。首处分叉所在的组两侧高亮并默认展开，分组状态写入网址 `view` 参数；没有业务步骤数据的旧归档自动退回平铺。改动仅限工作台前端三个文件，不触及流程行为与服务端接口。

[工作台 PR #14](https://github.com/wug7077-boop/xieshu-v2/pull/14) 按批准的候选 `ce3a3fdbd9954ae971a04c83eac072a5dc2e7fae` 合入 `main`，合并提交 `07260c25391a886d002a07ba260f62f0aa6058e0`。候选通过 106 项本地测试与两项 PR 检查（对照实验、交付检查）；本地对照轮次 `2026-11-21T17-04-12-162Z-12d07789` 五场景业务一致。合并后主线轮次将 `04c501b` 与 `07260c2` 对照，五个固定场景全部无差异。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=2026-11-21T17-04-12-162Z-12d07789) · [主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44928629315) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/ec88b57dc87ce9bf201593b018922e8aec94b300/runs/07260c25391a886d002a07ba260f62f0aa6058e0/44928629315-1/manifest.json)

## 真实交付工作台 · 主线整合验收 · 2026-11-22

在 DSH 宿主中打开试点 PR #4，整笔交付有 62 条轨迹，其中 9 条为签收重点。点开领域层 #46，从 Temporal 历史读到调度 #44、试点 PR #4、候选 `349b0227e705acd7011f00e5f9feccafdc9d2d4d` 和合并提交 `b68732cd78fd4b5c5c685d0206f745e7d4dabc2a`。GitHub 对该 PR 的独立回读确认两项 SHA 均一致。[工作台合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46) · [试点 PR #4](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/4)

主仓整合提交 `29af43a` 通过 106 项本地测试。本地轮次 `2026-11-21T16-45-45-968Z-957e7e47` 对照主线基准 `903b4f0` 与该提交，两侧各五个固定场景全部通过，五个场景均无首次业务差异。固定试验使用夹具提供外部响应，真实 PR 的签收证据见上面的工作台事件。[本地对照轮次](http://127.0.0.1:4328/xieshu/experiments/?run=b29f322e5b1864ee7bd297eff4a20d1b) · [GitHub 整合试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44926579820) · [工作台 PR #13](https://github.com/wug7077-boop/xieshu-v2/pull/13)

## 同一 Run 核对返修发布 · 2026-11-21

产品 PR #12 已按批准的候选 `407fb7c0e9579175b1783fb1be3b6364992b4c61` 合入 `main`。合并提交 `e757403654271aaccba286a9729c91418dab5832` 的文件树与候选一致。最终候选通过 81 项测试及五场景对照。[产品 PR #12](https://github.com/wug7077-boop/xieshu-v2/pull/12) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44920487254/job/136895229134) · [候选试验归档](https://github.com/wug7077-boop/xieshu-v2/blob/7931dc0f1541973033b642d7532c94aa436fdecb/runs/407fb7c0e9579175b1783fb1be3b6364992b4c61/44920487250-1/manifest.json)

合入后的主线轮次 `2026-11-21T15-42-58-728Z-c19652cc` 将 `0d4b0fe` 与 `e757403` 对照，两侧各五个场景通过。返修发布回读首次在第 7 个业务步骤分叉，第六次回读仍保持待核对，第七次确认修复 SHA。其余四个场景的业务轨迹一致。候选和主线归档的 manifest 与 HTML 均已逐字节核对 Actions 产物。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44920632092) · [主线永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/44773be9f54b7e3ba073fd9439595aac1906448b/runs/e757403654271aaccba286a9729c91418dab5832/44920632092-1/manifest.json)

主线基准 `0d4b0fedbf2427a0d0d4bdd7c037f235753ea4eb` 与功能候选 `9bb5f58b62e45115c0ad0e20a30be19a01cd6d77` 在轮次 `2026-11-21T15-28-41-596Z-7ec40bdc` 各运行五个场景，全部通过。原有四个场景的业务轨迹一致。新增的「返修发布回读」在第 7 个业务步骤首次分叉，基准在五次旧 SHA 后结束，候选保持原 Run，第六次读到旧 SHA 仍返回 `pending`。[在工作台查看返修发布回读](http://127.0.0.1:4330/xieshu/experiments/?run=9562ac56cdd4cf644dfff298f6e44d3b&scenario=publish-repair-readback&layer=all)

| 候选事件 | 本轮观察 |
|---|---|
| #39 | 推送前的 PR 绑定核对单列。向临时 Git 远端推送修复候选后，第 1 至第 5 次 PR 回读都得到失败 SHA，Run 进入待核对。 |
| #47、#55 | 新 Worker 接手原 Run。CLI 第 6 次核对仍读到旧 PR 头，Git 分支已是修复 SHA。反馈和修复推送累计各 1 次，修复候选尚未开始 CI。 |
| #67、#74 | 第 7 次 PR 回读看到修复 SHA，原 PR 和 Git 分支同时确认，随后才检查修复候选的 CI。 |
| #84、#90、#95 | 对修复 SHA 的批准通过合并前复核，取得模拟合并回执并返回 `merged`。 |

本轮实际运行 Temporal、交付核对命令、发布与回读适配器，以及临时 Git 远端。GitHub 回应、Orca 消息传输和合并由夹具提供。原始记录在共享 Git 目录的 `experiments/2026-11-21T15-28-41-596Z-7ec40bdc/`，两侧 `publish-repair-readback.json` 含完整历史及读取次序，本地 `verification.json` 汇总七次回读、各次写入计数和历史重放结果。

`npm test` 通过 81 项。用独立 clone 推进目标分支的回归覆盖了 PR 关闭、目标基线分叉和临时读取失败。旧版四个固定场景、试点 #4 的 51 个事件和试点 #5 两个 Run 的 195、223 个事件均已离线重放。[发布适配器回归](../../test/github-publish-recovery.test.mjs) · [交付 CLI](../../README.md#单-pr-自动交付)

## 真实返修试点 · 原 PR 发布回读 · 2026-11-21

试点任务 `v2-claude-sum-type-repair-01` 用 `npm run task` 绑定一个 Orca Claude 会话。在同一个 PR 上，首个候选用失败断言复现了 `sumIterable([1, "2"])` 静默拼接字符串的问题。原会话收到 CI 反馈后提交了类型检查。两个提交分别从干净归档执行测试，H1 的新增断言失败，H2 的七项测试全过。[试点 PR #5](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/5) · [H1 的红灯](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44906076991) · [H2 的绿灯](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44906149644)

| 同一 Workflow 的两次 Run | 可回读的事实 |
|---|---|
| 首次 `01a1fe29-b90c-7444-a796-c5b0c47bf85f`，产品版本 `ef22364` | #101 确认 PR #5 指向 H1 `1d60f5b258498029f20f5caa874f56ef60314b9f`。#122、#124 向绑定会话发送失败反馈并取得消息回执。#185 读到 H2 `232a33d180eb06587b7871e2aefed5bb64126401`。#191 发布后即时回读失败，#195 以 `reconciliation-required` 结束。当时的错误未记录 GitHub 返回的具体 SHA。随后从 Git 远端和 GitHub PR 均读到 H2。 |
| 续办 `054aa173-80d7-46d0-af41-a335b9e49466`，产品版本 `cb556f9` | 保留首个 Run 的完整历史，从 #188 的 Workflow Task 续办。新 Run 的 #194 携带原 PR、H1 和 H2，#196 确认原 PR 已是 H2，#202 读到对应 CI 通过，随后等待人工批准。到这一等待点，操作记录包含四次 GitHub GET、零次 Git 推送、零次 GitHub 写入和零次 Orca 反馈发送。 |

人工批准后，续办 Run 的 #209 接受 PR #5 与完整 H2 的决定，#212 复核该 SHA 的 CI，#218 取得 GitHub 合并回执，#222 完成批准请求，#223 返回 `merged`。这次续办对 GitHub 执行了一次合并写入。试点合并提交为 `8817e8126b7e81b438d75b443e05c9d0b5dd703f`。协枢产品 PR #11 已把原会话反馈核对与原 PR 发布回读修复合入 `main`，合并提交为 `0d4b0fedbf2427a0d0d4bdd7c037f235753ea4eb`。[试点合并](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/8817e8126b7e81b438d75b443e05c9d0b5dd703f) · [产品合并](https://github.com/wug7077-boop/xieshu-v2/commit/0d4b0fedbf2427a0d0d4bdd7c037f235753ea4eb) · [产品候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44907370294)

合入后的主线轮次 `2026-11-21T13-30-00-490Z-a19158d9` 对照 `3b7c3dd` 与 `0d4b0fe`。四个固定场景通过，回执丢失场景在第 5 步由结束变为等待核对，其余三个场景的业务步骤一致。归档的 manifest 和报告与 Actions 产物逐字节一致。试点合并树与获批候选的文件树相同，七项测试通过，续办 Run 的 223 个事件已离线重放。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44909126476) · [永久归档](https://github.com/wug7077-boop/xieshu-v2/blob/f935a5fc55c2e4698ed5ff3c42e550e8e75196c0/runs/0d4b0fedbf2427a0d0d4bdd7c037f235753ea4eb/44909126476-1/manifest.json)

操作员工作树的 `.xieshu/signoff/v2-claude-sum-type-repair-01/` 保存 `history-interim.json`、`history-recovered.json`、`recovery-commands.jsonl` 和 `recovered-evidence.json`。实际续办前，用独立数据库副本验证了同一检查点只会重新调度 H2 的发布。首个 Run 的 195 个事件已用更新后的 Workflow 离线重放。

产品变更 `cb556f918ba57c5858dc1714d6f31d8aa621bf41` 通过 74 项测试。与主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 的对照轮次为 `2026-11-21T13-06-13-356Z-19d62506`，两侧各四个固定场景通过。首绿、返修、重复候选的业务步骤一致。回执丢失场景的首处差异是第 5 步，基准结束，候选进入反馈回执核对。GitHub 回读滞后另用临时 Git 远端与模拟 PR 回应覆盖，真实试点只记录实际观察到的发布失败与续办结果。[工作台对照](http://127.0.0.1:4329/xieshu/experiments/?run=895494cf70e39c9a59914d774df3d256&scenario=publish-ambiguous) · [产品 PR #11](https://github.com/wug7077-boop/xieshu-v2/pull/11)

## 单 PR 产品候选 · 原 Workflow 核对反馈回执 · 2026-11-21

本地开发分支 `feat/workflow-feedback-reconciliation` 以主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 为基准。候选 `416af4ed04c5f5317547e3fde322ddc4c3d68648` 通过 68 项测试，已离线重放旧版待核对终态的 29 个事件和实际试点 PR #4 的 51 个事件。发布、合并或候选变化引起的其他待核对状态仍按原处置办理。[核对命令](../../README.md#单-pr-自动交付) · [试点 PR #4](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/4)

轮次 `2026-11-21T12-39-06-903Z-e1aed57f` 的两侧各执行四个固定场景。首绿、普通返修与重复候选的业务步骤一致。回执丢失场景在第 5 个业务步骤首次分叉，基准以 `reconciliation-required` 结束（#29），候选保留原执行，第一次读取回执返回 `pending`（#38）。[本轮回执丢失的基准与候选](http://127.0.0.1:4329/xieshu/experiments/?run=66ab9ad08c1bc14ae361929ffffb536f&scenario=publish-ambiguous)

| 原 Workflow 的事件 | 验收事实 |
|---|---|
| #23、#25、#28 | 模拟传输向绑定会话发送失败候选的反馈一次，回执丢失，新 Worker 回放同一个 Run 并等待核对。 |
| #38、#50 | 首次并发核对共用一次回读，找不到匹配消息时继续等待。之后从交付 CLI 核对同一候选，匹配原消息并继续等待返修。两次核对前后模拟发送次数均为 1 → 1。 |
| #68、#80、#87、#96、#101 | 同一执行接收修复候选，CI 通过。旧 SHA 的批准被拒，新的批准只覆盖修复 SHA。流程取得模拟合并回执，返回 `merged`。 |

本轮真实运行 Temporal、交付 CLI 和受测的 Orca 适配器。CI、外部消息投递与合并使用夹具。另用历史返修试点 PR #3 的一份临时待核对回执回读原 Orca 会话，找回的消息 ID 与既有回执一致，期间外部发送为零。[真实返修试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3)

## 固定试验工作台 · 事件状态与阅读视图 · 2026-11-21

阅读视图现从本地捕获的 Temporal 原始事件提取公开字段。首绿场景 #1 显示仓库、工作分支、目标分支与会话指纹，#19 显示 PR #42 的候选通过 CI 且 head 一致，#35 显示模拟合并提交及其调度 #33 和启动 #34。回执丢失场景的 #25 可读到反馈收件会话、失败候选、模拟发送 1 次及回执丢失。历史事件有原件和来源时间，重启观察按自身记录展示发送次数。仅有归档时展示当时保存的步骤或业务摘要。[首绿场景](http://127.0.0.1:4328/xieshu/experiments/?run=8a194c297bfb567e1ca844d4c6b3901c&scenario=publish-green) · [反馈回执丢失场景](http://127.0.0.1:4328/xieshu/experiments/?run=8a194c297bfb567e1ca844d4c6b3901c&scenario=publish-ambiguous)

候选 `7edc957f5570b4466c88bcd03367a315e0661c3e` 通过 85 项测试。与基准 `ed92b41bbc444334f13694b263a61bad37c8fc3e` 在轮次 `2026-11-21T11-43-13-652Z-5da12f81` 两侧各跑完四个固定场景，四项业务轨迹的首次差异均为 `null`。

本地候选 `59d7ec0f36452a09d1f58b0e53b199066aeacdc5` 通过 82 项测试。以 `8f3582477ebd3790aa831af4890df8bb3e7c18d4` 为基准，轮次 `2026-11-21T11-29-20-219Z-2bee1a39` 两侧各跑完四个固定场景，四项业务轨迹的首次差异均为 `null`。在 DSH 工作台选中首绿场景候选 #35，原事件行右侧显示「已收到回执」。阅读视图展示模拟合并的输入、判断和输出，可跳回同侧调度 #33。切到 Agent 视图可回读 #35 的完整投影和原始 Temporal 事件。[本轮首绿场景](http://127.0.0.1:4328/xieshu/experiments/?run=772a5b8ef372df44cd3269fe98676f2b&scenario=publish-green)

回执丢失场景的 #25 记录发送 Activity 失败。列表末尾的试验观察分别显示重启后「需核对」、原会话缺少匹配消息时「需核对」、找回原回执后「已完成」。两次核对的模拟传输次数均为 1 → 1。[本轮回执丢失场景](http://127.0.0.1:4328/xieshu/experiments/?run=772a5b8ef372df44cd3269fe98676f2b&scenario=publish-ambiguous)

## 现行单 PR 入口签收 · Claude 实际交付 · 2026-11-21

**层次筛选。** 试点 PR #4 的 62 条轨迹中，模式层 4 条、领域层 13 条、引擎层 45 条。勾选「只看签收重点」后分别为 1、4、4 条。已在浏览器验证从领域层重点 #46 跳到引擎层调度 #44，再后退恢复原来的 4 条领域层重点和 #46 详情。复制的事件链接保留层次与重点筛选。[领域层合并回执](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&layer=domain&view=highlights&event=46)

**三栏工作台。** 上方保留本单的会话绑定、候选、CI 和合并信息。下方的任务、事件轨迹、事件详情分别占一栏。试点 62 条记录均已核对行首编号、所属层和靠右的状态。9 个签收重点按三个验收环节呈现，与首版 `4a661ca` 逐项比对的 58 个事件字段值全部一致。完整历史的右栏还显示输入、判断、输出和关联事件，可展开事件投影 JSON。已在浏览器从领域层 #46 的合并回执跳回引擎层 #44 的合并调度。[三个验收环节](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&view=highlights) · [合并回执详情](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46)

三栏候选 `24f216e62cb5ef5adcd13c3d8aac7052294f7069` 通过 80 项测试。以完整时间线版 `9149a0b60ab461360ed5cd688f976020934008e3` 为基准，轮次 `2026-11-21T11-06-26-981Z-dbdfd44b` 在两侧各完成四个固定场景，业务轨迹的首次差异均为 `null`。[本轮固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=c00f8788850fe208bf9bd7f2a38dbeed&scenario=publish-green)

**整笔交付时间线。** 从左侧选择试点 PR #4，默认可回看 62 条记录。51 个 Temporal 历史事件全部可展开，原有 9 个签收重点可单独筛选。另有 3 个 Orca 节点和 8 个 GitHub 节点，覆盖工作树创建、候选回报、必需检查及其 5 个实际步骤、PR 合入。60 条有来源时间，Orca 会话启动回执与候选回报只留存了事实，列入「时间未记录」。本机 DSH 已逐条回读全部 62 项详情。[完整时间线](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01) · [实际 CI 测试步骤](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=github-check-step-3) · [合并调度 #44](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=44) · [GitHub 合并记录](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=github-merged)

时间线候选 `8fc250f80674c6f999974d052e97a00d8ae3a116` 通过 77 项测试。以首版只读工作台 `3e8275fbc272f178f0e08789c495541eb4345298` 为基准，轮次 `2026-11-21T10-01-29-647Z-98dd4e7b` 在两侧各运行四个固定场景。全部通过，四场景的业务轨迹首次差异均为 `null`。[本轮固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=aed43ac65359cdfef06b97a83ee6edc5&scenario=publish-green)

**工作台回看。** 在「真实交付」打开试点 PR #4，可以看到 Claude 会话指纹 `3c97e964e9c8`、工作树指纹 `0119d0c09abe` 和候选的 CI。工作台已从本地 51 个 Temporal 历史事件中逐个核对索引引用的 9 个节点。批准事件给出仓库、PR 和完整候选 SHA，合并回执关联调度 #44，Workflow 终态与单独归档的 GitHub 回读一致。GitHub 记录的合并时间为 `2026-11-21T06:10:01Z`。[会话绑定 #1](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=1) · [合并批准 #37](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=37) · [合并回执 #46](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=46) · [终态 #51](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=v2-claude-sum-iterable-01&event=51)

本地工作台候选 `4a661ca2fd6c1711a436c90aafed69c8a15644ee` 通过 69 项测试，含真实宿主卸载重装、只有索引时的回读及原件不符时的拒绝用例。固定场景以主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 为基准，在轮次 `2026-11-21T07-01-42-186Z-4fa53230` 两侧各执行四个场景，全部通过。四项业务轨迹的 `firstDifference` 均为 `null`。[固定试验对照](http://127.0.0.1:4328/xieshu/experiments/?run=7539ad60ba5e4ab6b317c976a9fa268d&scenario=publish-green)

控制端从主线 `3b7c3dd0c852d585ca2654fd21e7c2a73688fcfc` 运行 `npm run task`，使用 `profiles/pilot.json`。任务 `v2-claude-sum-iterable-01` 绑定一棵从试点仓库 `main` 创建的 Orca 工作树和一个 Claude 结构化会话。Claude 在原会话回报完整候选 SHA，为可迭代数值序列实现 `sumIterable` 并补充三个用例。[运行索引及原始证据摘要](../history/claude-task-signoff.json) · [实际试点 PR #4](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/4)

同一个 `autoSinglePr` 执行取得候选 `349b0227e705acd7011f00e5f9feccafdc9d2d4d`（#7），发布 PR（#13），回读绿灯（#30）。用户针对该仓库、PR 和 SHA 明确批准后，操作员通过 `npm run delivery -- approve` 提交决定。Workflow 接受 Update（#37），再次确认该 SHA 的检查通过（#40），随后 `mergeCandidate` 返回 GitHub 的合并回执（#46）。Update 完成（#50）及 Workflow 终态 `merged`（#51）均记录相同合并 SHA。[候选检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44874141803) · [GitHub 合并提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/b68732cd78fd4b5c5c685d0206f745e7d4dabc2a)

合入试点仓库的文件树与批准的候选一致。导出合并提交后，6 项测试全部通过；从主线代码离线重放全部 51 个 Temporal 历史事件通过。本轮覆盖首绿路径。控制端本地 `.xieshu/signoff/v2-claude-sum-iterable-01/` 保存 Orca 原生回执、原会话候选回报、操作员批准、完整 Temporal 历史及 GitHub 最终回读。

## 首批产品基线 · 2026-11-21

五个产品 PR 已依次合入 `wug7077-boop/xieshu-v2` 的 `main`，逐次核对过合入文件树与批准的候选。最后一项合入后的产品基线为 `36b967b2ab09c13a4f6bb16c4e64197d5291e1d7`。[基线提交](https://github.com/wug7077-boop/xieshu-v2/commit/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7)

| 已完成 | 验收证据 |
|---|---|
| 提取候选与授权规则，建立 V1 影子回放及 Temporal 历史重放 | r004、r007 的处置逐步可查；真实试点 PR #1 经人工批准后按 H2 合并，78 个历史事件可离线重放。[产品 PR #1](https://github.com/wug7077-boop/xieshu-v2/pull/1) · [首个试点及回放数据](../history/single-pr-pilot.md) |
| 用 Orca 会话发现候选、投递 CI 反馈，由 Temporal 驱动单 PR | 两个独立的真实试点分别走到首绿待批准、红灯后原会话修复再待批准。截至本次基线两项 PR 均开放。[产品 PR #3](https://github.com/wug7077-boop/xieshu-v2/pull/3) · [首绿试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/2) · [返修试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3) |
| 以项目清单配置仓库、允许路径和必需检查 | 在第二个仓库交付了 V2 自身的工单 #2，产品 PR #4 已合入，工单已关闭。[产品 PR #4](https://github.com/wug7077-boop/xieshu-v2/pull/4) · [工单 #2](https://github.com/wug7077-boop/xieshu-v2/issues/2) |
| 每次迭代运行两版对照，用 DSH 插件查看三层轨迹 | 固定场景覆盖首绿、返修、重复候选、反馈写入结果不确定。人和 agent 可读取同一份步骤投影，按层定位首处分叉。[试验与归档 PR #5](https://github.com/wug7077-boop/xieshu-v2/pull/5) · [工作台 PR #6](https://github.com/wug7077-boop/xieshu-v2/pull/6) |

基线通过 59 项自动化测试。推入 `main` 后，GitHub 用推送前后的提交对照，四个场景的业务步骤及结果一致。GitHub 自动将报告追加到 `experiment-history`；归档的 manifest 和 HTML 已逐字节与 Actions 产物核对。工作台从归档回读到返修场景的 64 个事件和 22 个内部步骤。[基线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44864990159) · [自动归档运行](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44865077325) · [永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/9eb45007ea021e0d50c0787c86ae83a04f92ce23/runs/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7/44864990159-1)

## 主线验收 · 反馈回执丢失 · 2026-11-21

PR #8 的候选 `0c919abda57dbace1d1e523eada66be4d32d6ad9` 通过 60 项检查及四场景对照，经批准合入 `main`。合并提交 `dbb860a70ea753c9aebeb64b43eefacb11edb932` 的文件树与获批候选完全一致。[PR #8](https://github.com/wug7077-boop/xieshu-v2/pull/8) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44870959174) · [候选试验归档](https://github.com/wug7077-boop/xieshu-v2/tree/22c8808edd1a73e7e3a04e52a217b2129abf1bd1/runs/0c919abda57dbace1d1e523eada66be4d32d6ad9/44870959181-1)

主线轮次 `2026-11-21T05-30-17-006Z-52733085` 比较推送前的 `82c5658` 与合入后的 `dbb860a`。两版各四个场景通过，业务轨迹均一致。已逐字节核对归档的 manifest 和 HTML 与本次 Actions 产物。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871151399) · [主线永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/f55ed2b3a38ea20aa8f6fc790b1e65f2178f9673/runs/dbb860a70ea753c9aebeb64b43eefacb11edb932/44871151399-1)

### 本地候选验收

本轮以 PR #7 合入后的 `82c5658e13f5cc1e5147109ced82eca98ca82e7b` 为基准，候选与试验驱动均为 `16f40e42aa5fa9ba4e80877f5aa94d1b70239153`。本地 `npm test` 通过 60 项。对照轮次 `2026-11-21T05-13-48-955Z-0bf988dd` 在两个版本各执行四个场景，全部通过。[基准归档](https://github.com/wug7077-boop/xieshu-v2/blob/f0f5a8a1c592b6d10aac5fbcf9b4e2ed24d5aa09/runs/82c5658e13f5cc1e5147109ced82eca98ca82e7b/44866675465-1/manifest.json) · [本地工作台 · 结果待核对 · 模式层](http://127.0.0.1:4328/xieshu/experiments/?run=bcfe4fe7a2281cceee79b71d7d7e4a85&scenario=publish-ambiguous&layer=pattern)

| 在工作台展开 | 本轮候选侧的观察 |
|---|---|
| 模式层「发送反馈终态」 | 第 1 次候选检查失败。#23 调度 `sendFeedback`，PR 为 42，失败 SHA 为 `eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee`。实际收件会话与任务绑定会话的指纹均为 `dd7df1164681`。模拟传输接受消息后丢失回执，计数为 1，操作指纹为 `e3d06d17610f`。适配器保存已尝试的 `pending` 记录，原 Worker 通过 #25 报告 Activity 失败。 |
| 引擎层「重启 Worker 并回放原执行」 | 原 Worker 在反馈 Activity 上报结果前开始停机。替换 Worker 在同一队列接手同一执行，#28 带有新 Worker 的身份，#29 返回业务状态 `reconciliation-required`。原历史只有一次反馈调度。 |
| 模式层「沿原操作键核对反馈回执」 | 夹具显式使用原输入和原键调用适配器。适配器从磁盘读到原发送意图，从绑定会话读到相同正文及消息 ID，并将本地回执写成 `complete`。模拟传输次数在核对前后均为 1。原工作流保留 #29 的终态。此核对是独立的试验观察，可从步骤内回读 #23、#25、#28 和 #29。 |

**首次差异。** 两版运行同一驱动，四场景的业务步骤、终态及三层对照均一致，业务 `firstDifference` 均为 `null`。与旧归档 `44866675465-1` 的候选侧比较，首绿的模式层一致；返修、重复候选和结果待核对的模式层都在第 1 次候选的反馈终态 #25 首次出现取证粒度差异。旧归档使用模拟 Activity，新轮次运行真实反馈适配器并计数。实际传输和原会话历史均由本地 Orca 夹具提供。[本轮记录接口](http://127.0.0.1:4328/xieshu/experiments/api/runs/bcfe4fe7a2281cceee79b71d7d7e4a85)

完整记录保存在共享 Git 目录下的 `experiments/2026-11-21T05-13-48-955Z-0bf988dd/`。版本及摘要见 `manifest.json`；两侧的 `base/publish-ambiguous.json` 和 `candidate/publish-ambiguous.json` 保存 Temporal 历史、适配器观察和重启核对结果。默认端口的 DSH 工作台已逐项展开候选步骤并回读四个关联事件。

## 主线验收 · 原会话暂时缺少匹配反馈 · 2026-11-21

PR #9 的候选 `8a060b024d69cf1e359f14ce66aeba84cf133c15` 通过 61 项测试，四个固定场景在基准与候选侧全部通过。已在工作台回读该候选的 CI 产物，两次核对使用同一会话和操作指纹。原消息不可见时本地回执保持 `pending`，找回原消息后回执转为 `complete`，模拟传输次数始终为 1。[PR #9](https://github.com/wug7077-boop/xieshu-v2/pull/9) · [候选检查](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871800201) · [候选试验归档](https://github.com/wug7077-boop/xieshu-v2/tree/351b8b5aae47a10752fb9433efa0ee4ce08ccbad/runs/8a060b024d69cf1e359f14ce66aeba84cf133c15/44871800213-1)

获批候选合入 `main` 后，已核对合并提交 `0c228f189c44025b47a3230757710f53c89d2fb3` 的文件树与候选一致。主线轮次 `2026-11-21T05-40-29-966Z-da85246e` 以推送前的 `dbb860a` 为基准，四个场景均无业务轨迹差异。归档的 manifest 和 HTML 已逐字节与 Actions 产物核对。[主线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44871952034) · [永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/6067fa211eedcb4f368c33eb818305012f0d2f92/runs/0c228f189c44025b47a3230757710f53c89d2fb3/44871952034-1) · [主线工作台](http://127.0.0.1:4328/xieshu/experiments/?run=5780bc26965dc38df2bbd7b4d839881f&scenario=publish-ambiguous&layer=pattern)

### 本地候选验收

基准为已合入的 `dbb860a70ea753c9aebeb64b43eefacb11edb932`，候选为 `d707fee2096deeaec814bd31b41dd860796ea1dd`。`npm test` 通过 61 项。对照轮次 `2026-11-21T05-32-14-416Z-b93f111b` 用同一试验驱动运行两版，各四个场景全部通过，业务轨迹和三层对照均一致。[本地工作台 · 结果待核对](http://127.0.0.1:4328/xieshu/experiments/?run=62cb854d9c4cbee21d873e49b283325c&scenario=publish-ambiguous&layer=pattern)

与主线归档轮次 `44871151399-1` 比较，首次差异是「结果待核对」场景模式层第 3 个可见步骤「原会话缺少匹配的反馈消息」。工作流处于 #29 的待核对终态。夹具沿同一操作键显式回读两次，只改变该消息在模拟会话历史中的可见性。

| 回读原会话 | 适配器结果 | 模拟传输总数（核对前 → 后） |
|---|---|---|
| 可见历史中只有候选回报，缺少匹配反馈正文 | 返回结果未决，原操作的磁盘回执保持 `pending` | 1 → 1 |
| 原反馈正文与消息 ID 可见 | 找回先前投递的消息，同一操作回执转为 `complete` | 1 → 1 |

两次核对共用会话指纹 `dd7df1164681` 和操作指纹 `e3d06d17610f`。工作台已回读原调度 #23、失败 #25、新 Worker 的任务 #28 和终态 #29。共享 Git 目录下的 `experiments/2026-11-21T05-32-14-416Z-b93f111b/candidate/publish-ambiguous.json` 保存原始历史和两次独立的核对观察。

## 试验能说明什么

S01–S11 与 S13、S14a 与 S14b 使用 Temporal，S12 验证在本机资源端执行的写入权约束。首次发布和返修发布的回执场景实际向临时 Git 远端推送，并执行受测 GitHub 适配器。建 PR 和合并的回执丢失由模拟 GitHub 在写入生效后触发，传输记录可以核对写入次数。CI 和人工决定来自夹具。真实交付的 GitHub 与 Temporal 证据见前面的试点记录。旧的精简归档仅保存当时的业务摘要。[试验夹具](../../test/integration/measured-activities.mjs) · [调试模块原评估](../history/flow-debug-assessment.md) · [工作台使用方法](../../README.md#试验可视化工作台)

## 下一步建议

批准后的最终 CI 复核已随 #26 在主线签收。S10 保留原批准、Worker 重启和合并回执的事件。

真实返修单已由试点 PR #5 签收。返修发布回读通过本轮固定试验后，下一笔真实交付可直接选用已有仓库需求，并沿用同一 Workflow、会话、PR 和完整 SHA 的签收方式。工作树写入权已在 S12 签收。S13 验收到收齐候选。S14a、S14b 在固定试验分别接通两个 PR 和一个整合 PR。lead 更换、V1 在途任务排空与退役分别验收。继续复用 Orca；首个实际任务确需脱离 Orca 运行时，再评估 ACP 接入。[四阶段迁移方案](../history/redesign-proposal.md#从现在切到-v2)
