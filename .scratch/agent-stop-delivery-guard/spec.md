# Agent 运行时 Stop 交卷格式与工作树干净度自检钩子（第二步）

## 用户、场景与当前困难
基于当前已合入主线基线（origin/main @ 6c9a91c2a92ad736c6430edfe13b9e579dad9f85，含本地进度补录 4fdc90e）：第一步（#87 / PR #89 与 #90 接续 #88 / PR #91）已交付受管工作树 Git 私有双钩子（pre-commit 与 pre-push），并在受管派工时向 <gitDir>/config.worktree 写入 xieshu.role（delivery / slice / governance）、xieshu.workflowId 与 xieshu.sliceId；同时 writer-claims.sqlite 持有在途写入占用，PR #84 已建立三端会话 Hook 基础（.claude/settings.json、.codex/hooks.json、.agents/hooks.json），本机三端配置均已存在 Stop 事件槽位（目前承载 Orca 状态上报）。但实盘交付仍存在最后一公里缺口：受管 Worker 完成实现后若工作区残留未提交/未跟踪改动、未产生新提交、或最终回复末行漏写/错写/带反引号包裹 XIESHU_CANDIDATE <expectedId> <40位SHA>，src/agents/orca.mjs#candidateFromFinalEntry 会静默返回 null，导致 Temporal Workflow 停留在 discovering-candidate 等待人工介入。此外，本仓在途主题 managed-project-flow-trigger 正推进三端用户级全局 Hook 底座与项目接入健康检查，本主题需与其安装作用域保持一致。

## 产品目标
在受管交付（delivery）、双切片（slice）与文档治理（governance）工作树内，为三端 Agent（Claude Code / Codex / Antigravity）提供确定性的 Stop 交卷自检钩子：在受管会话准备结束回合前自动核验工作树干净度、候选提交有效性及末行 XIESHU_CANDIDATE 契约，不合规时阻断结束并给出精确修复指令促使当场补齐；同时保证非受管树 0% 误拦、前提失效/阻塞场景可安全退出、任何异常或超限均防死循环且不破坏 Orca 既有 Stop 状态上报。

## 调查边界
- 仅覆盖第二步「Agent 运行时 Stop 交卷自检钩子」：纯判定领域规则、受管树身份识别、三端 Stop Hook 入口与安装/状态查询、仓级流程插件开关（或挂载集成）及对应自动化测试与隔离冒烟。
- 严格区分范围外事项：不实现第三步 PreToolUse 非 Git 命令沙箱/防 --no-verify 绕过；不修改 Temporal Workflow（autoSinglePr / issueTaskIntake / parallelSliceCollection / documentGovernance）的事件类型、Activity 签名或 readCandidate 解析契约。
- 严格遵守架构与安全约束：纯判定逻辑置于 src/domain/（零 I/O），控制端入口置于 src/control/ 与 bin/，保持 src/agents/ 对 src/control/ 零导入并通过 npm run check:architecture；Stop Hook 全程只读 Git 与状态文件，绝不自动 git add/commit 或修改工作树文件。
- 零误拦与共存底线：未绑定受管任务的工作树（主树、需求澄清树 xieshu/clarification/*、普通开发树、未登记仓库、无活跃写入占用的静态树）100% 静默放行；不得覆盖或阻断 Orca 既有的 Stop 状态上报 Hook，避免破坏 Orca 的 state=done 感知。
- 安装方式须与在途主题 managed-project-flow-trigger 对齐：不向外部被管业务仓库提交含本机绝对路径的配置文件。

## 关键例子
- 正例 1（单工单正常交卷放行）：在受管 delivery 工作树（xieshu.workflowId=issue-90-xxx），工作区干净、HEAD 已前进，最终答复末行为裸文本 XIESHU_CANDIDATE issue-90-xxx <HEAD 40位SHA>，Stop Hook 在 200ms 内放行，Orca 正常转为 state=done，Workflow 立即发现候选。
- 正例 2（双切片正确格式放行）：在受管 slice 工作树（xieshu.workflowId=slices-xxx、xieshu.sliceId=A），工作区干净，最终答复末行为 XIESHU_CANDIDATE slices-xxx/A <HEAD 40位SHA>，Stop Hook 校验通过并放行。
- 正例 3（脏工作树阻断并自愈）：Worker 改完测试但漏掉 git add/commit 一个新文件就直接输出 XIESHU_CANDIDATE，Stop Hook 阻断回合结束并明确列出未提交路径，Worker 补提交后以新 HEAD SHA 重新回报并通过。
- 正例 4（末行标记格式错误或 SHA 漂移阻断）：Worker 将 XIESHU_CANDIDATE 放进反引号/代码块内、末行之后多写了总结句、或写了旧提交 SHA（与当前 HEAD 不一致），Stop Hook 阻断并给出期望的精确末行文本，Worker 修正后放行。
- 反例 1（非受管树零干扰）：操作员在主树 main、需求澄清树 xieshu/clarification/* 或未登记的个人仓库对话结束，Stop Hook 立即静默放行（返回空允许对象），不创建任何状态文件，零延迟感知。
- 反例 2（前提失效逃生与防死循环）：Worker 发现工单前提失效无法产出候选，按约定输出显式阻塞/前提失效逃生标记（或连续被 Stop Hook 阻断达到上限如 2 次 / stop_hook_active 生效），Hook 放行结束避免无限死循环卡死会话。
- 反例 3（Hook 异常 fail-open 与 Orca 共存）：若 git 命令超时或 stdin JSON 畸形，Stop Hook 按 fail-open 放行并记录可诊断信息，不锁死终端，且不影响 Orca 原有 Stop 状态上报 Hook 执行。

## 澄清条目
### D1 · 已确认
【已确认】一期硬阻断固定为 4 项确定性可机检契约：(1) 工作树干净（git status --porcelain 为空）；(2) 最终答复末行为裸文本 XIESHU_CANDIDATE <id> <40位SHA>（无反引号/围栏/尾随文字）；(3) <id> 精确匹配当前受管树绑定的任务标识（delivery/governance 为 workflowId，slice 为 workflowId/sliceId）；(4) <40位SHA> 精确等于当前 git rev-parse HEAD。AC 验收表不纳入硬阻断，避免自然语言误拦。
类型：product
影响调查边界：是

### D2 · 已确认
【已确认】采用显式前提失效/阻塞逃生末行标记 XIESHU_BLOCKED <expectedId> <简短原因> 命中即放行；同时叠加防死循环硬兜底（识别运行时 stop_hook_active 且同会话连续阻断上限为 2 次，超限自动放行并输出结构化告警）。
类型：product
影响调查边界：是

### D3 · 已确认
【已确认】受管工作树识别优先读取 <gitDir>/config.worktree 的 xieshu.role / xieshu.workflowId / xieshu.sliceId；源仓未开 extensions.worktreeConfig 时只读回退检查 writer-claims.sqlite 的活跃确认持有者（launchState=confirmed）；两者均无则静默放行。能读取到任务基准 baseSha 时一并拦截 HEAD === baseSha 的零提交空交卷。
类型：product
影响调查边界：是

### D4 · 已确认
【已确认】与在途主题 managed-project-flow-trigger 对齐，支持「用户级全局 Stop Hook（一次安装、跨仓零侵入）+ 本仓 .claude/.codex/.agents 内置兼容」，新增仓级流程插件开关 agent-stop-guard（默认开启）；按两子单分期：子单 1 交付核心 Hook + CLI + 隔离冒烟，子单 2 按需接入 gate-diagnose 与工作台展示。
类型：product
影响调查边界：是

### D5 · 已确认
【已确认】经核查本机 Claude Code (2.1.332)、Codex CLI (0.172.0) 文档、Antigravity 内置 hooks.md 与 transcript.jsonl 及 Orca 三端 hook 脚本：Claude 与 Codex 均直出 last_assistant_message / stop_hook_active，阻断协议为 exit 0 + {decision:"block",reason}；Antigravity 不含 last_assistant_message，需从 workspacePaths[0] 与 transcriptPath（末条无 tool_calls 的 PLANNER_RESPONSE.content）取最终文本，非 NO_TOOL_CALL 立即放行，且阻断协议相反——{decision:"continue",reason} 为阻断继续、{decision:""} 为放行结束。三端 Orca Stop Hook 均不干预决策，无冲突。实测 git + 只读 writer-claims.sqlite 查询 P50=14.29ms / P95=20.36ms（远优于 200ms 指标）。结论：三端均可支持完整交卷契约阻断，无需阉割降级，方案详写于 .scratch/agent-stop-delivery-guard/design.md。
类型：fact-dependent
影响调查边界：是
结果分叉：
- 三端均支持 Stop 阻断且能可靠读取最终助手答复文本（直接字段或 transcript_path） → 一期统一交付三端完整的「Git 干净度 + 末行 XIESHU_CANDIDATE 契约」阻断，共用同一份 src/domain/ 纯判定器与轻量协议适配层
- 部分端（如 Codex 或 Antigravity）的 Stop 事件缺少最终答复文本字段或不支持阻断继续生成 → 协议完备的端（如 Claude Code）启用完整交卷契约阻断，缺文本字段的端仅启用 Git 干净度/提交核对或降级为提示，并在文档与健康检查中显式标明各端能力级别
留给用户的决定：调查拿到三端真实 Stop Hook 实测证据后，由用户决定一期是三端同发全能力，还是对协议受限端做显式分级降级

## 调查简报草稿
- 目标：基于 origin/main @ 6c9a91c2a92ad736c6430edfe13b9e579dad9f85 与本机三端运行时环境，核实 Claude Code / Codex / Antigravity 的 Stop Hook 真实载荷协议、与 Orca 既有 Stop Hook 的共存行为，以及 writer-claims 与 config.worktree 只读回读边界，形成可量化的实现与验收指标。
- 权限：只读查阅本仓源码、测试、文档与本机三端 Hook 配置示例；在隔离临时目录运行非侵入的 Stop Hook 载荷采集与协议探针（不改写用户全局配置、不触发远端写入）
- 待查问题：
- Claude Code、Codex、Antigravity 三端 Stop Hook 实际传入的 stdin JSON 字段有哪些（cwd / last_assistant_message / transcript_path / stop_hook_active / session_id）？
- 三端各自阻断会话结束并让模型继续补齐的标准输出协议（JSON decision/reason 与 exit code）是什么，是否存在差异？
- 同一事件下同时挂接 Orca 状态上报 Stop Hook 与协枢交卷自检 Stop Hook 时，两者的执行顺序与短路径行为是否会影响 Orca 将会话标为 done？
- 在未开启 extensions.worktreeConfig 的仓库中，Stop Hook 只读查询 writer-claims.sqlite（以及获取 baseSha 判断是否零提交）是否满足 P95 < 200ms 且零锁竞争？
- 如何与在途主题 managed-project-flow-trigger 的用户级全局 Hook 安装器共享标记与幂等更新机制，避免后续冲突？

## 记录方式
整轮汇总（可切换为逐条记录）

条目确认和保存草稿都不构成整版调查放行。
