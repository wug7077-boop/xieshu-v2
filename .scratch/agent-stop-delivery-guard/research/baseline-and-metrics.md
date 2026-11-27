# Agent 运行时 Stop 交卷自检钩子（第二步）：基线资料与实现指标

- **主题 slug**：`agent-stop-delivery-guard`
- **基线提交**：`origin/main` @ `6c9a91c2a92ad736c6430edfe13b9e579dad9f85`（本地进度补录 `4fdc90e`）
- **前置基线**：第一步「受管工作树 Git 钩子自动挂载与分级门禁」（`#87` / PR `#89` + `#90` 接续 `#88` / PR `#91`）与三端需求澄清会话 Hook（PR `#84`）已全部合入 `main`。

---

## 一、现网代码基线核查

### 1. 受管工作树身份与元数据（第一步已就绪）
| 来源 | 落盘位置 | 已写入字段 | 适用条件 |
| :--- | :--- | :--- | :--- |
| Worktree 私有配置 (`src/control/precommit-gate.mjs`) | `<gitDir>/config.worktree` | `xieshu.role`（`delivery` / `slice` / `governance`）、`xieshu.workflowId`、`xieshu.sliceId`（切片） | 源仓已开启 `extensions.worktreeConfig=true` 且派工时启用 `worktree-git-hooks` |
| 写入权锁库 (`src/agents/writer-claims.mjs`) | `<commonGitDir>/xieshu-v2/writer-claims.sqlite` | `workflowId`、`sliceId`、`sessionId`、`operationId`、`launchState`（`confirmed`） | 即使源仓未开启 `extensions.worktreeConfig` 仍存在 |

### 2. 协枢三类受管任务的交卷契约（已核源码）
| 任务角色 (`xieshu.role`) | 派发入口源码 | 期望末行 `XIESHU_CANDIDATE` 格式 | 平台消费方 |
| :--- | :--- | :--- | :--- |
| `delivery`（单工单） | `src/agents/issue-worktree.mjs:29` | `XIESHU_CANDIDATE <workflowId> <40位HEAD SHA>` | `src/agents/orca.mjs:184-202` (`readCandidate`) |
| `slice`（并行双切片） | `src/agents/slice-activities.mjs:53-54` | `XIESHU_CANDIDATE <workflowId>/<sliceId> <40位HEAD SHA>` | `src/agents/orca.mjs:205-214` (`observeSliceReport`) |
| `governance`（文档治理） | `src/control/governance-dispatch.mjs:38` | `XIESHU_CANDIDATE <workflowId> <40位HEAD SHA>` | `src/agents/orca.mjs:210-214` (`observeBoundCandidate`) |

- **精确解析正则**（`src/agents/orca.mjs:185-186`）：
  ```js
  const lastLine = finalText.split(/\r?\n/).at(-1)?.trim() ?? '';
  const candidate = /^XIESHU_CANDIDATE ([^\s]+) ([a-f0-9]{40})$/.exec(lastLine);
  ```
- **静默失灵的典型根因**：
  1. 末行被包裹在反引号或代码围栏内（如 `` `XIESHU_CANDIDATE ...` `` 或末尾残留 ```` ``` ````）；
  2. 末行之后追加了礼貌语/总结句；
  3. 写了旧提交 SHA，随后又做了补提交或 amend，导致与 `git rev-parse HEAD` 不一致；
  4. 工作树遗留未跟踪/未暂存/未提交修改（或从未提交，`HEAD === baseSha`）；
  5. `workflowId` / `sliceId` 拼写错误或漏写 `/<sliceId>`。

### 3. 三端会话 Hook 现网架构（PR #84 + 本机实查）
| Agent 端 | 本仓项目级配置 | 本机用户级配置 | `Stop` 事件槽位现状 |
| :--- | :--- | :--- | :--- |
| Claude Code | `.claude/settings.json`（已有 `UserPromptSubmit`） | `~/.claude/settings.json` | 已有 `hooks.Stop`（承载 Orca `claude-hook.sh`） |
| Codex | `.codex/hooks.json`（已有 `UserPromptSubmit`） | `~/.codex/hooks.json` | 已有 `hooks.Stop`（承载 Orca `codex-hook.sh`） |
| Antigravity | `.agents/hooks.json`（已有 `PreInvocation`） | `~/.gemini/config/hooks.json` | 已有 `orca-status.Stop`（允许时输出 `{"decision":""}`） |

### 4. 与在途主题 `managed-project-flow-trigger` 的协同边界
- `managed-project-flow-trigger` 已确认优先采用**用户级全局 Hook 一次安装 + 保留逐仓兼容**，且不得向外部业务仓提交含本机绝对路径的配置文件。
- 本主题的 `Stop` 钩子安装标记、幂等增删与只读状态查询应与 `clarification-hook` 及 `managed-project-flow-trigger` 共用同一套用户级/仓级无损合并风格（绝不覆盖 Orca 或用户自定义 Hook）。

---

## 二、可量化实现与验收指标（Implementation & Acceptance Metrics）

### M1. 拦截准确率与零误拦指标
| 指标编号 | 指标项 | 目标值 | 验收方式 |
| :--- | :--- | :--- | :--- |
| **M1.1** | 受管树确定性违规拦截率（6 类：脏工作树、漏写末行、末行含反引号/围栏、末行后有尾随文本、任务 ID 不匹配、SHA 与 `HEAD` 不一致） | **100%**（6/6 全阻断且给出明确可执行修复原因） | `src/domain/` 单元矩阵测试 + 隔离 Git 工作树真实运行 CLI 入口 |
| **M1.2** | 合规交卷放行率（`delivery` / `slice` / `governance` 三类角色干净树 + 精确末行） | **100%**（3/3 直接放行） | 单测 + 隔离夹具三角色回归 |
| **M1.3** | 非受管树误拦率（主树 `main`、需求澄清树 `xieshu/clarification/*`、普通分支、未登记仓库、无活跃写入占用树） | **0%**（全静默放行，不建库、不写文件） | 单测 + 隔离临时目录验证 |
| **M1.4** | 工作树零副作用 | Stop Hook 全程**0 次**修改工作树文件、暂存区或提交历史 | 对比运行前后 `git status`、`git rev-parse HEAD` 与工作树 mtime/文件清单 |

### M2. 防死循环、性能与故障隔离指标
| 指标编号 | 指标项 | 目标值 | 验收方式 |
| :--- | :--- | :--- | :--- |
| **M2.1** | 逃生阀放行 | 命中约定前提失效/阻塞逃生标记（如 `XIESHU_BLOCKED <expectedId> <原因>`）**立即放行** | 单测 + 隔离夹具验证 |
| **M2.2** | 防死循环硬上限 | `stop_hook_active` 或同会话连续阻断达到上限（建议 **≤ 2 次**）后**强制放行**并输出结构化告警 | 连续 3 次违规触发测试，第 3 次必须放行 |
| **M2.3** | 执行延迟与超时保护 | 单次 Hook 执行本机 P95 **< 200ms**，单次子进程 `git` 超时 **≤ 3s**，整体 Hook timeout **≤ 10s** | 隔离基准测试计时核对 |
| **M2.4** | 异常 fail-open | stdin 畸形 JSON、空输入、`git` 不可用、SQLite 锁冲突/缺失时 **0 次阻塞会话退出**（返回允许结果） | 故障注入单测（畸形 JSON、损坏路径、只读权限） |
| **M2.5** | 与 Orca `Stop` Hook 共存 | 与本机 Orca 状态上报 Hook 同事件共存时，不覆盖原配置条目、不影响 Orca 正常将已完成会话标为 `state: done` | 安装/卸载幂等测试 + 真实 Orca 会话实测 |

### M3. 架构解耦与工程质量指标
| 指标编号 | 指标项 | 目标值 | 验收方式 |
| :--- | :--- | :--- | :--- |
| **M3.1** | 分层解耦 | 纯规则评估位于 `src/domain/`（零 Node I/O）；`src/agents/` 对 `src/control/` 保持 **0 导入** | `npm run check:architecture` 全绿（0 违规） |
| **M3.2** | Workflow 重放兼容性 | Temporal Workflow 事件类型与 Activity 签名 **0 变更** | `npm test` + `npm run experiment`（16/16 场景全绿且轨迹一致） |
| **M3.3** | 安装/卸载幂等与无损 | 重复安装 **0 重复条目**；卸载后仅移除协枢自有 `Stop` 条目，原有 Orca/用户 Hook **100% 保留** | 隔离配置文件往返单测 |

---

## 三、待确认决策清单（A 阶段需你拍板）

1. **D1（硬阻断项范围）**：仅硬阻断 4 项确定性契约（干净工作树 + 裸文本末行格式 + 精确任务 ID + 精确 `HEAD` SHA），AC 验收表不作硬阻断（避免自然语言误拦）？
2. **D2（逃生阀与防死循环上限）**：采用 `XIESHU_BLOCKED <expectedId> <简短原因>` 作为前提失效逃生标记，并叠加同会话连续阻断上限 `2` 次强制放行？
3. **D3（识别降级与零提交核对）**：优先读 `config.worktree`，无 `worktreeConfig` 时只读回退 `writer-claims.sqlite`；是否同时检查 `HEAD !== baseSha` 防止零提交交卷？
4. **D4（安装落点与分期边界）**：对齐 `managed-project-flow-trigger` 支持用户级全局 + 本仓兼容安装，新增仓级插件开关 `agent-stop-guard`；一期是否先交付核心 Hook + CLI + 隔离冒烟，工作台可视化与 `gate-diagnose` 诊断集成放同一单还是第二子单？
5. **D5（待调查事实 `fact-dependent`）**：三端（Claude Code / Codex / Antigravity）`Stop` Hook 真实 stdin 载荷与阻断协议实测差异（决定三端同发还是按协议能力分级）。
