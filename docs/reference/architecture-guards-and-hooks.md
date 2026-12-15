# 强制护栏、共享 Git 钩子与运行时 Hook

本页是协枢 V2 护栏下界（Floor）、工作树角色权限、L1 共享 Git 钩子、Agent Stop / PreTool / 通信 Hook 及门禁诊断的单一真相主落点；总览与静态导入检查见[三层职责和迁移边界](architecture.md)。

## 强制护栏与工作树角色

平台和项目分别给出护栏下界（Floor）。拒绝集取并，严格允许集取交。容器的 `guardFloor` 可省略 `deny`、`allow`、`nodes` 继承下界；显式给出的拒绝清单必须包含所有继承项，严格允许清单必须是非空子集。交付、切片和治理在工具调用、提交、推送、交付验证阶段分别固定 `pretool-r1-r4`、`path-policy`、`block-direct-push`、`delivery-verification`。放宽覆盖或关闭适用的强制节点返回 HTTP 422，错误码为 `guard-floor-violation`。普通工单、切片收集和文档治理在准入时固定同一容器的有效路径下界。切片绑定再与本切片的允许路径取交，治理绑定也受固定下界约束。已识别受管绑定的策略缺失或摘要损坏时，Git 提交、推送与工具调用拒绝执行。[领域规则](../../src/domain/guard-floor.mjs)

| 工作树 | 身份与权限 |
|---|---|
| 交付、切片、治理 | 在源仓的 `writer-claims.sqlite` 登记 writer。切片和治理将固定 Floor 写入 `writer_bindings` 供共享钩子核对，并按它检查候选实际改动和提交历史（含子模块路径）。切片沿用登记时的简报以匹配原写权操作摘要。治理脚本的暂存路径也受固定 Floor 限制。 |
| 只读验收 | 启动会话前在 `registry.sqlite` 的 `resource_bindings` 登记 `readonly-workspace`，同一事务在源仓 `readonly_workspaces` 写入 Git 私有目录摘要。Claude、Codex 和 Antigravity 三端均具备 PreToolUse 护栏，均可启动只读验收。Git Hook 拒绝提交和推送，PreTool 拒绝文件写入/编辑工具、写 Shell、`git diff/log/show --output` 及 Antigravity 的 `send_command_input`/`run_workflow`/`notebook_execution`，writer 申请在资源侧被拒绝。调用 Orca 前先持久化 `awaitingReceipt` 和稳定操作键，结案或取消后确认 Orca 工作树无附着会话再释放两端登记。 |
| 澄清 | 保存草稿、固定调查版本和记录调查事实均按独立传入的主题校验提交路径，仅能提交 `.scratch/<topic>/` 内的文件。PreTool 和 Stop 继续跳过澄清分支。 |

严格白名单接受精确仓内相对路径和以单个 `/` 结尾的目录前缀。`src/foo/` 覆盖 `src/foo` 及其后代。`src/foobar/` 是独立范围。路径须按规范形式书写，拒绝空段、`.`、`..`、反斜杠、`.git` 段和从仓根开始的 `.github/workflows`。Floor 取交保留较窄的范围，拒绝项覆盖整个允许范围时返回 `guard-floor-violation`。部分拒绝的前缀仍可使用，实际改动继续逐路径核对拒绝项。PreTool 按同一规则校验固定范围与摘要，工具调用继续按 R1–R4 判定。

操作员可为在途 strict 普通工单追加任务级扩窗。可信控制树 CLI 核对登记状态、规则版本、原策略摘要以及固定和当前 Floor，再将授权追加到源仓 Git 公共目录。台账处于 PreTool R2 保护的控制状态目录内。钩子和发布端只读合并原绑定下的授权，扩窗生效时间与原发布历史分别回读。[操作与证据](../explanation/design/precommit-smoke.md#在途-strict-工单扩窗)

扩窗台账与 `writer-claims.sqlite`、`push-token` 采用同一信任模型。执行者与操作员共享 Unix 用户和对应的文件访问权限。扩窗用于防止误越界，其效力不构成对同 UID 执行者的对抗性安全边界。平台发布检查仍是推送前的权威判定。候选验收表的「实际改动与预期范围差异」须列出使用的扩窗条目，供审查核对。

## L1 共享 Git 钩子

安装面按源仓实际的 Git 公共目录归并。活跃项目中支持 `gitHooks.installationRequested` 的活跃可写容器按覆盖、容器声明、项目有效值的顺序计算需求。只读 `acceptance` 容器的在途实例仍阻止卸载。无容器的活跃项目使用项目有效值。卸载预览可撤销项目默认，同时保留显式仍启用的容器需求。卸载计划按登记库重算需求者，实际卸载在公共目录锁内再次核对；从取得卸载租约到物理卸载结束，仓级或容器级写入若会重新启用 Git Hook 需求则返回 `409 uninstall-active`。其余需求者、在途实例或活跃 writer 仍在时返回 `retained`、需求者清单和阻断原因。最后一个需求方退出后，按安装时记录的 manifest SHA-256 与托管路径核对文件，只撤销对应的本地 Git 配置值；用户的外部路径及默认 hooks 目录中的文件保留。卸载在删除前按安装回执核验并保存逐文件摘要。恢复时再次核对回执和剩余文件，核验或回读完成前保持准入阻断。[安装与卸载](../../src/control/project-git-hooks.mjs)

控制端在源仓 Git 公共目录安装自包含的 `pre-commit` 与 `pre-push`、检查器闭包与 `0600` 放行令牌，`core.hooksPath` 取该目录的绝对路径；源仓已有外部 hook 或外部 `core.hooksPath` 时拒绝安装。钩子只读源仓公共目录的 `writer-claims.sqlite`，按 Git 管理目录指纹找活跃且带任务绑定的 claim（`delivery` / `slice` / `governance`），其余检出直接放行。`pre-commit` 核对只读验收树禁提交、严格白名单/固定 Floor 与敏感路径提示（已移除 `git diff --cached --check`，不再因行尾空白阻断 Agent 普通提交）；`pre-push` 拒绝受管树直推，只认平台经环境变量传入的与 `push-token` 一致的值。claims 库只读打开，忙时等 10 秒，仍不可读时拒绝并提示重试。两条规则均为客户端尽早拦截（可用 `--no-verify` 跳过），平台发布阻断与合并门禁不依赖它们。[钩子检查器](../../src/agents/git-hook-check.mjs) · [设计与复测](../explanation/design/precommit-smoke.md) · [门禁管理装配](dsh-plugins-catalog.md#门禁管理)

## Agent 运行时 Stop 自检

Agent 运行时 Stop 自检在受管交付、切片和文档治理会话结束前执行。领域模块核对干净度、建树基准和候选末行的任务 ID 与完整 HEAD SHA，按 Claude Code、Codex CLI 或 Antigravity 协议给出放行或续办结果。用户级调用先只读检查同 Agent 仓级配置，发现已启用受管 Stop 条目时让位（Codex 另核对项目/处理器信任与同库一致）。控制端从源仓 `writer-claims.sqlite` 按 Git 管理目录指纹匹配活跃持有者；主树、澄清分支、未绑定树、插件停用或登记库缺失时放行；需要自检但状态库不可读时暂缓交卷。

前提失效时，执行会话可在末行写 `XIESHU_BLOCKED <expectedId> <具体原因>`。自检在 Git 私有目录的 `0600` 会话文件中按 HEAD、porcelain 状态与交卷末行 SHA-256 指纹保存连续阻断次数；累计两次不同指纹阻断后第三次放行并向 stderr 输出结构化告警，合规交卷或报告阻塞清零。性能验收在负载可控的运行器（`CI=true` 或 `XIESHU_STOP_GUARD_LATENCY=1`）执行 5 轮各 10 次调用并取各轮 P95 的中位数：优化目标 200ms（≤200ms 正常，>200ms 且 ≤300ms 输出可见 `[性能告警]` 并通过，严格 >300ms 失败）；单跑命令：`XIESHU_STOP_GUARD_LATENCY=1 node --test --test-name-pattern="Stop 门禁单次调用的 P95 中位数目标 200ms、上限 300ms" test/stop-guard-hook.test.mjs`。[领域判定](../../src/domain/stop-guard-hook.mjs) · [运行时采集和安装](../../src/control/stop-guard-hook.mjs) · [开关与安装](../how-to/project-onboarding.md#受管项目注入)

## 工具执行前护栏（PreToolUse）

先按工具类型分流。Claude 与 Codex 的 `Bash`、Antigravity 的 `run_command` 进入 Shell 解析。补丁按文件动作与路径检查，文档正文中的命令示例不执行 Shell 判定。只读验收允许 `git merge-base`、`git rev-list`、`git branch --show-current` 和单个远端的 `git remote get-url`。输出到文件、其他写入子命令以及组合命令中的写操作仍受检查。

已登记且未移除项目中的受管 `delivery`、`slice`、`governance` 写角色始终应用只读平台 Floor `pretool-r1-r4`。项目注入将其显示为只读条目（启用时 `pass`，已移除时 `disabled`，均跳过变更），不把该 Floor 当作共享底座引用；空闲时可独立卸载共享用户 Hook。护栏由 Claude Code（`Bash|Read|Write|Edit|NotebookEdit`）、Codex CLI（`Bash|apply_patch`）和 Antigravity（`xieshu-pretool-guard`，分组 `matcher` 覆盖命令、脚本、文件读写检索与 Notebook 工具）的用户级 `PreToolUse` 调用。领域层零 I/O：按 Shell 词法切分命令，展开 `sh -c`/`bash -c` 与命令替换（嵌套超过 32 层按拒绝输出），识别四类规则：
- **R1**：绕过项目级 Git 钩子（提交 `-n`、`--no-verify` 及其唯一前缀缩写、`-c core.hooksPath=...` 与配置写入；保留推送 `-n/--dry-run`）；
- **R2**：读写项目凭据与改写控制面状态；
- **R3**：直接托管端写操作（`gh pr/issue/release` 写子命令与 `gh api` 有效写方法）；
- **R4**：工作树外敏感路径写入与用户 Agent 配置目录写入；
- **`code-governance-manifest`**：受管写工作树内禁止通过文件写/编辑工具或 Shell 重定向直接修改 `docs/code-governance.json`，明确提示改用 `xieshu governance`（主树与非受管树放行，只读查询与 `xieshu governance` CLI 放行）。

引号内文本、只读查询、临时夹具与本树正常开发静默透传；`sudo`、`eval`、`xargs`、Git 别名、here-doc 喂给解释器及未枚举写方式不在一期范围。拒绝与放行输出均退出 `0`：Claude / Codex 拒绝输出 `hookSpecificOutput.permissionDecision="deny"`、放行输出 `{}`（绝不返回强制 allow）；Antigravity 的 `PreToolUseHookResult` 协议要求必填 `decision`（输出 `{}` 会被客户端按空决策阻断），拒绝输出 `{"decision":"deny","reason":"..."}`、放行与降级兜底输出 `{"decision":"allow"}`（仅放行 Hook 阶段，仍受客户端原生权限审批与沙箱约束）。

控制端只读核对 `writer-claims.sqlite` 活跃任务绑定（`delivery`/`slice`/`governance`）、origin、项目登记和对应权威阶段的开关；本地 Hook 以 DELETE 日志模式在只读快照解析阶段与配置。读锁超时分别为写者库 2 秒、登记库 5.5 秒。已登记且启用但写者库或登记库不可读时，Stop 返回 `block`、PreTool 按 `guard-state-unavailable` 拒绝、澄清 Hook 跳过注入。延迟复取可设 `XIESHU_PRETOOL_LATENCY_REPORT` 后运行 `node --test test/pretool-guard-hook.test.mjs`。[领域判定](../../src/domain/pretool-guard-hook.mjs) · [控制端入口](../../src/control/pretool-guard-hook.mjs) · [验收](../../test/pretool-guard-hook.test.mjs)

## 任务通信 Hook

Codex 的下一条消息预测仅按已知完整模板的摘要识别。提交时只保存本地回合收据，不占用启动摘要、不写用户消息或答复、不触发待办。仅当原生会话和回合 ID 唯一命中该收据时，该轮的 `Stop` 与 `Interrupt` 才跳过通信守门。匿名或冲突的回合、`SessionEnd` 仍检查真实待办。引用模板、单独提及关键词或来自其他 Agent 的文本沿正常路径处理。

任务通信 Hook 在写入本地轮次或访问控制端前按工作树核对当前 Agent 与事件。三端在原生会话本地回执保存启动投递摘要，首请求摘要相同时去重，Stop 清除回执。Antigravity 通过 `PreInvocation` 接收上下文、`Stop` 按同一推进态守门；跨启动实例恢复已有对话（`PreInvocation(invocationNum: 0)` 且 `initialNumSteps > 1`，同时兼容显式 `SessionStart(source: "resume")`）时按进程级启动边界生成稳定幂等 `resume-<digest>` 键触发恢复观察者；执行 `schedule` 前通信 Hook 读取绑定主会话的等待对象，只剩等 Worker/审查回信时拒绝调度并提示结束本轮。已启用的仓级受管命令可执行（判断便携命令是否在启动 shell 目录下定位到实际检出与脚本，仅有载荷工作树目录仍由用户级处理；Codex 另须获信任）时用户级调用让位。工作树不可用时，显式 Orca 会话 ID 或终端回执仍可核验原会话与机器凭据并完成投递、归档与停止守门；按工作树查找会话须具备有效 Git 检出。`SessionEnd`、`Interrupt` 和 `StopFailure` 宿主时限为 3 秒，已有显式会话 ID 或终端句柄时直接核验，仓级交接按需探测工作树（总预算 1 秒）；常规 Stop 按解析出的工作树核对已确认的交付 Writer。沟通 Stop 性能验收仅在显式设置 `XIESHU_TEST_STOP_P95=1` 时启用，对放行与阻断路径各执行 30 次冷启动并取两条路径 P95 的较大值（不取平均）：优化目标 200ms（≤200ms 正常，>200ms 且 ≤500ms 输出可见 `[性能告警]` 并通过，严格 >500ms 失败）；单跑命令：`XIESHU_TEST_STOP_P95=1 node --test --test-name-pattern="Stop gates SQLite work" test/communication-http.test.mjs`。[通信 Hook](../../src/control/communication-hook.mjs) · [操作指南](../how-to/operator-communication.md)

## 门禁诊断

门禁诊断插件通过固定的只读控制端命令 `gate-diagnose` 读取同一份项目登记、Orca 工作树和原交付 Workflow 历史。诊断不持有安装状态，卸载不改变工作树。内置 provider 覆盖交卷自检（`agent-stop-guard`）、敏感路径（`sensitive-path`）、路径范围（`allowed-paths`）与代码治理护栏（`code-governance`）四个门禁。未启用严格白名单的工单把路径范围检查报告为按本单配置关闭，未绑定代码治理策略的项目把 `code-governance` 报告为按未启用关闭，均不计入总状态。发布阶段证据只来自原交付 Run 的 `pushInitialCandidate` 与 `publishCandidate` 活动。隔离冒烟在子进程中复用生产入口与替身，`code-governance` 冒烟在临时夹具中实测 PreTool 拦截直改 `docs/code-governance.json`、CLI 拒绝私降档位/未批豁免与精简 L1 钩子行为。交卷前的 `agent-stop-guard` provider 在可信控制端只读核对项目开关、三端两作用域 Hook 安装与当前树任务身份，诊断、门禁管理和项目接入页共用该判定。[诊断插件](../../packages/gate-diagnostics/src/index.mjs) · [诊断设计与复测](../explanation/design/gate-diagnostics.md)
