# 受管工作树 Git 钩子自动挂载与分级门禁方案

实施基准：`origin/main` @ `307a756579420d29e3d63893f0dba62d1cafc0b9`

## 目标

协枢 V2 的发布前检查与合并门禁已在控制端确定性生效，但受管工作树内的执行会话与操作员共享本机 Git 凭据，当前仅靠提示词约束「不自行 `git push`」；同时现有工作树级 `pre-commit`（`staged-diff` 与敏感路径提示）需手工逐树启用，且 `strict` 白名单与双切片 `allowedPaths` 越界要等到候选回报、进入发布阶段才暴露。本方案在不暗改源仓共享配置、不改动 Temporal Workflow 历史事件的前提下，将工作树私有元数据写入、`pre-push` 直推硬阻断与 `pre-commit` 分级路径检查解耦装配到受管派工链路，并在门禁管理与门禁诊断中完成闭环。

## 方案

采用**工作树自包含契约（Worktree-Local Contract）**的四层解耦架构：派工适配层通过依赖注入回调在确认工作树身份后、拉起会话前调用统一钩子装配器（保持 `src/agents/` 对 `src/control/` 零导入），将角色身份、任务绑定与路径快照写入该工作树私有的 `<gitDir>/config.worktree` 与 `<gitDir>/xieshu-precommit/`；本地 `pre-commit` 与 `pre-push` 触发时仅读取本树私有快照并调用 `src/domain/` 纯规则函数，零数据库/网络依赖；平台发布 Activity 读取 `<gitDir>/xieshu-precommit/push-token`（0600）注入子进程受控环境变量放行自身推送，保持 `git push` 命令行参数形态不变。

### 四层组件依赖与边界解耦图（C4 Component 层架构图）

下图为**分层组件依赖与边界解耦图**（Mermaid `flowchart`）：实线箭头（`-->`）表示模块调用或只读文件流向，严格遵循 `.dependency-cruiser.cjs` 单向依赖约束；虚线箭头（`-.->`）表示跨进程受控环境变量契约，无代码导入耦合。

```mermaid
flowchart LR
  subgraph L1["1. 派工适配层 (src/agents & src/control)"]
    D1["单工单开工<br/>run-issue-task.mjs -> issue-worktree.mjs (DI)"]
    D2["双切片派发<br/>run-slices.mjs -> slice-activities.mjs (DI)"]
    D3["文档治理派发<br/>governance-activities.mjs"]
    FP["仓级流程插件开关<br/>flow-plugins.mjs (worktree-git-hooks)"]
  end

  subgraph L2["2. 工作树钩子装配层 (src/control/precommit-gate.mjs)"]
    CFG["&lt;gitDir&gt;/config.worktree<br/>xieshu.role / workflowId / sliceId<br/>xieshu.stagedDiff / xieshu.blockPush"]
    SNAP["&lt;gitDir&gt;/xieshu-precommit/<br/>path-policy.json / binding.json + push-token (0600)"]
    HC["薄入口脚本: pre-commit"]
    HP["薄入口脚本: pre-push"]
  end

  subgraph L3["3. 纯领域规则层 (src/domain/path-policy.mjs)"]
    DOM["evaluateCommitPaths / sensitivePaths / allowsChangedPaths<br/>(零 I/O 纯函数：区分阻断项与告警项，放行空暂存)"]
  end

  subgraph L4["4. 平台发布与观测层 (src/github & packages/*)"]
    PUB["pushInitialCandidate / publishCandidate<br/>(activities.mjs -> api.mjs env)"]
    WB["门禁管理 & 门禁诊断<br/>precommit-workbench + gate-diagnostics"]
  end

  FP -->|"开工计划固定开关"| D1
  FP -->|"派发前读取开关"| D2
  FP -->|"派发前读取开关"| D3
  D1 -->|"确认树身份后、拉起会话前<br/>传入 {role:'delivery', workflowId, binding}"| CFG
  D2 -->|"传入 {role:'slice', workflowId, sliceId, allowedPaths}"| CFG
  D3 -->|"传入 {role:'governance', workflowId}"| CFG
  CFG --- SNAP
  HC -->|"本地 commit 触发：只读本树快照"| SNAP
  HC -->|"纯函数判定"| DOM
  HP -->|"本地 push 触发：校验受控令牌"| SNAP
  PUB -.->|"读取 push-token 注入子进程环境放行<br/>(不改 git push 参数)"| HP
  WB -->|"受限控制端 CLI 只读状态 / 独立启停 / 隔离冒烟"| CFG
```

### 模块解耦落点（对齐 `.dependency-cruiser.cjs`）

| 串行子单 | 层级 | 涉及模块 | 职责边界 |
| :--- | :--- | :--- | :--- |
| **子单 1（核心闭环）** | 领域纯规则 | `src/domain/path-policy.mjs` | 纯函数 `evaluateCommitPaths(paths, binding)`：覆盖 `open`、`strict`、切片冻结 `allowedPaths`、遗留清单与文档治理，放行空暂存（`--allow-empty`），零 I/O |
| **子单 1（核心闭环）** | 工作树钩子装配与 CLI | `src/control/precommit-gate.mjs`、`src/control/check-staged-paths.mjs`、`src/control/project-precommit.mjs`、`bin/project.mjs` | 源仓 `extensions.worktreeConfig` 检查/显式开启 CLI；`<gitDir>/xieshu-precommit/` 受管目录（`pre-commit`、`pre-push`、绑定快照、`push-token` 0600）原子写入、按规则独立启停、保留非工单树既有绑定、重启幂等与整树卸载；保持旧 `precommitGate` 字段与 4 参数 CLI 向后兼容 |
| **子单 1（核心闭环）** | 流程插件与派工适配 | `src/control/flow-plugins.mjs`、`src/control/run-issue-task.mjs`、`src/agents/issue-worktree.mjs`、`src/control/run-slices.mjs`、`src/agents/slice-activities.mjs`、`src/control/governance-activities.mjs` | 注册仓级插件 `worktree-git-hooks`（`defaultEnabled: true`、`mechanism`、仓级启停均校验已登记仓库）；通过依赖注入回调在确认工作树后、拉起会话前自动挂载（`src/agents/` 对 `src/control/` 零导入），不增 Temporal Activity |
| **子单 1（核心闭环）** | 受控发布放行 | `src/github/api.mjs`、`src/github/activities.mjs` | `run()` 支持可选子进程 `env`；`pushInitialCandidate` / `publishCandidate` 读取 `<gitDir>/xieshu-precommit/push-token` 放行平台推送，不改 `git push` 参数形态，兼容 S01–S15 与 `gate-smoke`；更新 `XIESHU_PATH_POLICY_TRIAL=strict|legacy` 发布兜底反例并补测本地拦截 |
| **子单 2（观测与管理闭环，`blocked-by` 子单 1）** | Provider / 工作台 / 诊断 / 文档 | `src/control/gate-providers/`、`packages/precommit-workbench/`、`packages/gate-diagnostics/`、4 篇参考/设计文档 | 新增 `block-direct-push.mjs`（`at: 'publish'`，健康探针 + 隔离裸仓冒烟）；更新 `allowed-paths.mjs`（补 `commit` 时机、`open` 模式 `health` 返回 `disabled`、越界阻断冒烟）；工作台新增源仓 `worktreeConfig` 显式开启路由/UI 与双本地 Hook 独立切换（兼容 4 字段旧请求）；同步更新架构、插件与门禁文档 |

## 范围

已确认的全部 10 项设计与拆单决定：

1. **串行两子单交付（#B `blocked-by` #A）**：子单 1 交付领域规则、双钩子装配、流程插件、三处自动挂载、平台推送放行与 CLI（合入后全量测试与固定试验全绿）；子单 2 交付 Gate Providers、门禁管理/诊断工作台与 4 篇文档闭环。
2. **源仓前提与冲突降级**：派工绝不暗改源仓共享配置；仅当源仓已开启 `extensions.worktreeConfig=true` 且无外部 Hook / `core.hooksPath` 冲突时自动挂载，否则告警降级继续派工。
3. **自动挂载入口**：覆盖单工单（`delivery`）、双切片（`slice`）、文档治理（`governance`）；手动 `writer start` 与需求澄清树不自动改 Hook。
4. **双层开关与恢复幂等**：仓级插件 `worktree-git-hooks`（`REPOSITORY_SCOPE`，`defaultEnabled: true`，启停均校验仓库已登记）控制新派工自动挂载；工作树内用 `xieshu.stagedDiff` 与 `xieshu.blockPush` 独立控制双 Hook；Worker 重启重入若已绑定同一任务，保留操作员手动切换过的 `enabled / disabled` 状态不覆盖；工作台切换双切片/治理树时保留既有路径绑定快照。
5. **`pre-commit` 分级拦截**：`staged-diff`、`strict` 白名单越界、双切片 `allowedPaths` 越界、遗留清单越界均在 `git commit` 直接阻断（`exit 1`）；空暂存提交放行；敏感路径维持提交时结构化警告放行 + 发布前全历史阻断；文档治理不拦计划外普通文档。
6. **平台发布解耦**：`<gitDir>/xieshu-precommit/push-token`（0600）+ 发布子进程环境变量放行，`git push` 命令行参数不变。
7. **门禁时机归属**：`block-direct-push` 复用既有 `publish`（候选推送前），保持三时机表 `{ commit, publish, merge }` 对外 schema 零破坏。
8. **`open` 模式诊断状态**：`allowed-paths` 健康探针面对默认 `open` 模式普通工单树返回 `disabled`（写明未启用严格白名单），不触发 `worstStatus` 不可用降级。

## 验收条件

- AC1: （子单 1）源仓未开启 `extensions.worktreeConfig`、存在外部 Hook 冲突或仓级插件 `worktree-git-hooks` 已停用时，单工单、双切片与文档治理派工均不修改源仓共享配置且不覆盖原 Hook 并正常派发；经 CLI 显式开启源仓 `worktreeConfig` 后，新派工的三类工作树自动写入 `xieshu.role`/`xieshu.workflowId`（切片含 `sliceId`）并启用 `pre-commit` 与 `pre-push`，手动 `writer start`、澄清树及历史重放不受影响。
- AC2: （子单 1）已挂载钩子的工作树中，行尾空白/冲突标记、`strict` 白名单越界、双切片冻结 `allowedPaths` 越界与遗留清单越界均在 `git commit` 时非零阻断且 `HEAD` 与暂存区不变；空暂存、`open` 模式非敏感改动与文档治理计划外普通文档正常提交，敏感路径在提交时输出结构化 JSON 警告放行、在发布前仍按全历史阻断；主树与兄弟树互不影响。
- AC3: （子单 1）已挂载钩子的候选树内直接 `git push` 被 `pre-push` 非零阻断且远端零写入；平台 `pushInitialCandidate` 与 `publishCandidate` 在不改 `git push` 命令行参数的前提下凭 `0600` `push-token` 环境变量放行；单树支持独立启停 `staged-diff` / `block-direct-push` 与整树 `uninstall`，切换切片/治理树不丢失原绑定，Worker 重启不覆盖操作员手动开关；子单 1 通过 `npm test`、`npm run check:architecture` 与 `npm run experiment`。
- AC4: （子单 2）新增 `block-direct-push`（`at: 'publish'`）并补齐 `allowed-paths` 的 `commit` 探针（`open` 模式返回 `disabled`）与冒烟；门禁管理页支持显式开启源仓 `worktreeConfig` 与双本地 Hook 独立切换并兼容 4 字段旧 API；同步更新 4 篇文档，通过 `node bin/project.mjs gate-diagnose smoke`、`npm test`、`npm run check:architecture`、`node bin/project.mjs governance-local`、DSH 宿主与浏览器验收。

## Out of Scope

- Agent 运行时生命周期钩子（Claude Code / Codex / Antigravity 的 `Stop` 交卷格式自检钩子与 `PreToolUse` 非 Git 命令沙箱，留作后续独立阶段）。
- 修改既有 Temporal Workflow（`autoSinglePr`、`issueTaskIntake`、`parallelSliceCollection`）的事件类型或 Activity 签名。
- 串联执行仓库已有的第三方 Husky / `.git/hooks/*` 脚本（遇到外部已有 Hook 继续按不接管、保留原状处理）。
