# 删除受管工作树 Git 钩子，改为项目级安装

## 用户、场景与当前困难
受管工作树 Git 钩子（流程插件 worktree-git-hooks，来源工单 #87、#88、#90）在派工时给每棵受管工作树单独写入 config.worktree 和 xieshu-precommit/，共涉及 74 个文件。2026-11-28 实测：每棵树的钩子脚本各自绑定安装它的那棵控制树（主树或某个工作台发布目录），注入健康里反复判为已漂移；dsh-tunnel-view 和 pilot 因源仓未开 extensions.worktreeConfig，一棵树都装不了；交付结束后钩子目录留在源仓 Git 目录里。当晚 22:05 只有 xieshu-v2 的 issue-107、issue-109、issue-113 三棵树带钩子。首轮调查（决定 project-level-git-hooks-v1，基准 a2cc539）确认：仓库级 core.hooksPath 只影响 commit 与 push；baseSha 只存在于 config.worktree；切片 allowedPaths 不在登记库；claim 交付后不释放；交卷自检计数和集成互斥锁仍写树私有目录。

## 产品目标
去掉逐树装配的受管工作树 Git 钩子功能，改为每个已登记项目在源仓安装一套钩子、对受管任务树生效；提交时拦截的规则和直推阻断保持不变。

## 调查边界
- 删除范围以 2026-11-28 的只读盘点为准：装配与试验模块（precommit-gate、project-precommit、precommit-smoke、gate-health）、门禁 staged-diff 与 block-direct-push、派工时的自动挂载、注入健康里的“工作树私有配置”和按树“Git 钩子”条目、命令 precommit-worktree、precommit-smoke、worktree-config。
- 路径门禁不在删除范围：src/domain/path-policy.mjs、path-policy 与 path-allowlist 命令、工单登记时固定的路径白名单，以及发布前的敏感路径和白名单检查。
- 受管工作树的 Git 私有目录里不再写钩子脚本、放行令牌、路径快照和 config.worktree 绑定（xieshu.role、xieshu.workflowId、xieshu.sliceId、xieshu.baseSha）；交卷自检的阻断计数（xieshu-stop-guard/）和集成树的互斥锁（xieshu-v2-integration.sqlite）保留原样，不在本次范围。
- 项目级钩子安装在源仓 Git 公共目录的一套目录里（hooksPath 用绝对路径），放行令牌也在那里；不写任何工作树私有目录。
- Agent 交卷自检改为统一读 writer claim。在途主题 agent-stop-delivery-guard 里“优先读 config.worktree”的那条决定作废，其余内容不变。
- 门禁管理页只删「工作树 Hook」视图和提交前检查试验入口，「交付检查」和「项目规则」两个视图保留；门禁诊断页收窄为交卷自检和发布前门禁。
- 落盘清理只涉及 xieshu-v2 的三棵树和源仓的 extensions.worktreeConfig（2026-11-28 22:39–22:40 已执行）；dsh-tunnel-view 和 pilot 只关开关。
- 三棵树的卸载已完成（2026-11-28 22:39–22:40）；代码删除走独立候选和 PR，不在主树直接改。
- 不修改既有 Temporal Workflow 的事件类型和 Activity 名称。

## 关键例子
- 反例：功能删除后，新派工的工作树的 config.worktree 里不应出现 xieshu.stagedDiff 或 core.hooksPath。
- 正例：源仓没开 extensions.worktreeConfig 的项目（如 dsh-tunnel-view），提交时也能拦住行尾空白和冲突标记。
- 正例：受管任务树里直接 git push 被拒绝，平台发布自己的推送照常放行。
- 反例：主检出（如 xieshu-v2 主树）和澄清主题树里的提交、推送不受影响。
- 正例：strict 白名单越界的提交在 git commit 时被拒绝，HEAD 和暂存区不变；同一条规则在发布前仍然生效。
- 反例：path-policy、path-allowlist 命令和工单登记的路径白名单快照不受影响。
- 正例：claims 库里已有路径策略、角色和建树基准时，钩子与交卷自检不读 config.worktree、不读登记库。
- 反例：审查树和手动 writer 树里的提交被项目级钩子拦住。
- 正例：项目级钩子目录被删除后，注入健康或门禁诊断能报出来，而不是静默放行。

## 澄清条目
### D1 · 已确认
提交时拦截的 4 类规则（行尾空白和冲突标记、strict 白名单越界、切片 allowedPaths 越界、敏感路径提示）和直推阻断，由项目级钩子原样接住。check-staged-paths.mjs 和路径门禁的纯函数算改造复用，不算删除。
类型：product
影响调查边界：是

### D2 · 已确认
任务绑定（config.worktree 里的 xieshu.role、xieshu.workflowId、xieshu.baseSha）随钩子一起删除，交卷自检统一读 writer claim，源仓的 extensions.worktreeConfig 一并撤掉。
类型：product
影响调查边界：是

### D3 · 已确认
时机：2026-11-28 22:25 已关三个项目的 worktree-git-hooks 开关；issue-113 的 PR #121 于 22:03 合入后，22:39 已卸载三棵树的钩子、22:40 已撤掉源仓 extensions.worktreeConfig；代码删除走独立候选和 PR，不在主树直接改。
类型：product
影响调查边界：否

### D4 · 已确认
记录位置：新开本主题，不改在途主题 managed-project-flow-trigger。
类型：product
影响调查边界：否

### D5 · 已确认
项目级钩子只对受管任务树生效（按 writer claim 判断）；主检出、澄清主题树和非受管分支不拦。
类型：product
影响调查边界：是

### D6 · 已确认
保留一个仓级流程插件开关（新 ID project-git-hooks，默认启用），控制项目级钩子的安装和生效，替代被删除的 worktree-git-hooks。
类型：product
影响调查边界：是

### D7 · 已确认
平台发布自己的推送按项目放行：每个项目一个放行令牌，存在源仓 Git 目录（0600），发布时注入环境变量，机制与现在相同。
类型：product
影响调查边界：是

### D8 · 已确认
提交时的路径策略随 writer claim 一起存：派工登记 claim 时把工单固定的路径策略、明确角色和建树基准写入本仓 Git 目录下的 claims 库；项目级钩子只读查 claims 库，不查登记库，也不在树的私有目录留快照。库忙时等待 10 秒，仍忙则拒绝本次提交并提示重试。
类型：product
影响调查边界：是

### D9 · 已确认
按仓库级 core.hooksPath 安装项目级钩子：隔离实验确认它只影响 git commit 和 git push，Orca 建树、集成候选的 ff 合并和平台发布均不触发。安装须用绝对路径，钩子目录只放 pre-commit 与 pre-push。
类型：product
影响调查边界：是

### D10 · 已确认
受管范围与现在挂钩的范围一致：交付树、切片树、治理树和候选委托树拦提交与直推；审查树和手动 writer 树不拦。已交付但 claim 未释放的树继续算受管，不改 claim 的释放；reserved 与 attempted 阶段也算受管。
类型：product
影响调查边界：是

### D11 · 已确认
边界“私有目录不再写任何协枢文件”收窄为：不再写钩子脚本、放行令牌、路径快照和 config.worktree 绑定。交卷自检的阻断计数（xieshu-stop-guard/）和集成树的互斥锁（xieshu-v2-integration.sqlite）保留原样，不纳入本次。
类型：product
影响调查边界：是

### D12 · 已确认
项目级钩子自包含：钩子目录随装自带检查器脚本，不引用任何控制树的绝对路径；健康检查按内容哈希比对，钩子目录缺失要能报出来（git 遇到缺失目录会静默放行）。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：核对“每个项目在源仓安装一套 Git 钩子”的可行落点，以及删除受管工作树 Git 钩子后需要同步修改的地方。
- 权限：只读源码、测试、配置和文档；只读项目登记库、writer-claims 和源仓 Git 配置；在系统临时目录的隔离夹具里做 Git 实验，不改动真实工作树、登记库和源仓配置
- 待查问题：
- 仓库级 core.hooksPath 对 Orca 建树、集成候选的 ff 合并（src/agents/integration-candidate.mjs 第 181 行）和平台发布各有什么影响？
- 提交时按当前分支推出任务 ID 并只读查登记库，取工单固定的路径策略：登记库路径如何解析，耗时和锁竞争是否可接受？
- writer claim 作为交卷自检唯一的任务绑定来源，在派工的各阶段是否都已确认（confirmed）？审查树、切片树和文档治理树是否一致？
- 平台发布读取每项目放行令牌的位置和时机，与现在逐树读取 push-token 相比要改哪些调用点？
- 删除盘点列出的模块后，固定试验中哪些场景断言两条规则已启用，需要怎样改写，并保留 V1 的原实例与反例？
- 落盘清理已于 2026-11-28 22:39–22:40 执行（三棵树卸载、源仓扩展已撤），核对是否还有其它配置或流程依赖 extensions.worktreeConfig 或 config.worktree。

## 记录方式
整轮汇总（可切换为逐条记录）

条目确认和保存草稿都不构成整版调查放行。
