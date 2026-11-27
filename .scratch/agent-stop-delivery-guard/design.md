# 方案设计：Agent 运行时 Stop 交卷格式与工作树干净度自检钩子（第二步）

- **对应主题**：`agent-stop-delivery-guard`（[spec.md](spec.md)）
- **基线提交**：`origin/main` @ `6c9a91c2a92ad736c6430edfe13b9e579dad9f85`（本地进度补录 `4fdc90e`）
- **实证与指标依据**：[baseline-and-metrics.md](research/baseline-and-metrics.md)

---

## 1. 实证结论摘要（已核验 `D5` 与 `I1–I5`）

| 维度 | Claude Code (`2.1.332`) | Codex CLI (`0.172.0`) | Antigravity (`agy`) |
| :--- | :--- | :--- | :--- |
| 配置文件与事件槽位 | `~/.claude/settings.json` / `.claude/settings.json` → `hooks.Stop`（grouped） | `~/.codex/hooks.json` / `.codex/hooks.json` → `hooks.Stop`（grouped） | `~/.gemini/config/hooks.json` / `.agents/hooks.json` → `xieshu-stop-guard.Stop`（flat array） |
| 工作区路径 (`stdin`) | `cwd` | `cwd` | `workspacePaths[0]`（注：`hooks.md` 规定命令 `cwd` 为 `hooks.json` 目录，必须取 `workspacePaths[0]`） |
| 最终答复文本来源 | `last_assistant_message`（直出字符串）+ `transcript_path` 回退 | `last_assistant_message`（直出字符串）+ `transcript_path` 回退 | `transcriptPath`（末条无 `tool_calls` 的 `PLANNER_RESPONSE.content`） |
| 防重入标记 (`stdin`) | `stop_hook_active` | `stop_hook_active` | `continuationActive` + `executionNum` |
| 非正常结束跳过条件 | 仅正常结束触发（`StopFailure` 独立） | 仅正常结束触发（`Interrupt` 独立） | `terminationReason && terminationReason !== "NO_TOOL_CALL"` 立即放行 |
| **放行输出** (`exit 0`) | `{}` | `{}` | `{"decision":""}` |
| **阻断输出** (`exit 0`) | `{"decision":"block","reason":"..."}` | `{"decision":"block","reason":"..."}` | **`{"decision":"continue","reason":"..."}`**（与 Codex 语义相反，由协议适配层严格隔离） |
| 与 Orca `Stop` 共存 | `~/.orca/agent-hooks/claude-hook.sh` 在 `Stop` 仅输出 `{}` 上报状态，无冲突 | `codex-hook.sh` 静默 `exit 0` 上报状态，无冲突 | `antigravity-hook.sh` 输出 `{"decision":""}` 上报状态，命名 Hook 顺序合并无冲突 |

- **性能实测（`I4`）**：在 `#90` 真实工作树连续执行 10 次 `git rev-parse` + `git status --porcelain=v1` + `git config --worktree` + 只读 `writer-claims.sqlite` 查询，实测 **P50 = `14.29ms`、P95 = `20.36ms`**（远优于 `< 200ms` 目标）。
- **零提交核对基线（`D3`）**：当前 `config.worktree` 写入了 `xieshu.role` / `xieshu.workflowId` / `xieshu.sliceId`，尚未写入 `xieshu.baseSha`。方案在派工挂载钩子时追加写入可选的 `xieshu.baseSha`（未写该键的存量树自动跳过零提交判断，完全向后兼容）。
- **与 `managed-project-flow-trigger` 协同（`I5`）**：使用独立托管标签 `xieshu-stop-guard-hook`（Antigravity 顶层键 `xieshu-stop-guard`），与 `xieshu-clarification-hook` 及 Orca Hook 正交共存、幂等增删，后续可直接接入统一注入清单。

---

## 2. 四层解耦架构图（对齐 `.dependency-cruiser.cjs`）

```mermaid
flowchart LR
  subgraph L1["1. 三端 Agent 运行时 Stop 触发层"]
    A1["Claude Code<br/>hooks.Stop (user/repo)"]
    A2["Codex CLI<br/>hooks.Stop (user/repo)"]
    A3["Antigravity<br/>xieshu-stop-guard.Stop (user/repo)"]
  end

  subgraph L2["2. 薄入口与控制端采集层 (bin & src/control)"]
    BIN["bin/stop-guard-hook.mjs<br/>(--agent claude|codex|antigravity)"]
    CTL["src/control/stop-guard-hook.mjs<br/>只读 Git + config.worktree + writer-claims<br/>+ transcript 尾读 + 会话阻断计数 + 安装/状态/卸载"]
    FP["src/control/flow-plugins.mjs<br/>仓级开关 agent-stop-guard (defaultEnabled: true)"]
    PC["src/control/precommit-gate.mjs<br/>可选追加写入 xieshu.baseSha"]
  end

  subgraph L3["3. 纯领域判定与协议适配层 (src/domain)"]
    DOM["src/domain/stop-guard-hook.mjs<br/>(零 I/O 纯函数)<br/>parseStopPayload / evaluateStopGuard / formatStopOutput"]
  end

  subgraph L4["4. 观测、诊断与文档层 (子单 2 按需)"]
    DIAG["src/control/gate-providers/ + gate-diagnostics<br/>& precommit-workbench / flow-plugins UI"]
  end

  A1 -->|"stdin JSON"| BIN
  A2 -->|"stdin JSON"| BIN
  A3 -->|"stdin JSON"| BIN
  BIN --> CTL
  CTL -->|"只读仓级开关"| FP
  CTL -->|"传入采集事实"| DOM
  DOM -->|"按端返回 allow / block 精确 JSON"| BIN
  PC -.->|"派工挂载时写入 xieshu.role/workflowId/sliceId/baseSha"| CTL
  DIAG -.->|"通过 bin/project.mjs 只读查询状态与隔离冒烟"| CTL
```

---

## 3. 核心判定规则（`src/domain/stop-guard-hook.mjs`，零 I/O）

按严格优先级顺序求值（命中即提前返回）：

1. **异常 / 非正常终止放行（fail-open）**：
   - stdin JSON 畸形、缺少工作区路径或 Git 不可用 → 放行；
   - Antigravity `terminationReason && terminationReason !== 'NO_TOOL_CALL'` → 放行。
2. **非受管树静默放行（0% 误拦）**：
   - 非 Git linked worktree（如主树 `main`）或分支为 `xieshu/clarification/*` → 放行；
   - 既无 `config.worktree` 的 `xieshu.workflowId`，也无 `writer-claims.sqlite` 活跃 `confirmed` 持有者 → 放行；
   - 已登记仓库在 `registry.sqlite` 中显式禁用了 `agent-stop-guard` 流程插件 → 放行。
3. **前提失效逃生阀（D2 已确认）**：
   - 最终答复末行（trim 后）匹配 `^XIESHU_BLOCKED <expectedId> (.+)$`（原因非空）→ 放行。
4. **防死循环硬上限（D2 已确认）**：
   - `stop_hook_active === true`（Claude / Codex）或 `continuationActive === true`（Antigravity）且连续阻断次数已达上限（默认 **2 次**）→ 强制放行并写入结构化 stderr 告警。
   - 注：为了允许「第 1 次被阻断后修复仍有 1 处小遗漏（如补了 commit 忘了改末行 SHA）再给 1 次纠错机会」，计数存放在 `<gitDir>/xieshu-precommit/stop-guard-state.json`（或 `<gitDir>/xieshu-stop-guard.json`，按 `sessionId` 隔离，连续阻断计数 `< 2` 时允许最多阻断 2 次，第 3 次起强制放行；合规放行时自动清零）。
5. **四项确定性交卷契约核验（D1 + D3 已确认，合并一次性列出全部缺口）**：
   - **检查 1（工作树干净）**：`git status --porcelain=v1` 非空 → 阻断，列出前 10 条未提交/未跟踪路径。
   - **检查 2（零提交空交卷）**：当 `baseSha` 可得（来自 `xieshu.baseSha`）且 `headSha === baseSha` → 阻断，提示尚未产生任何新提交（如遇前提失效请输出 `XIESHU_BLOCKED <expectedId> <简短原因>`）。
   - **检查 3（末行裸文本格式）**：最终答复末行不匹配 `^XIESHU_CANDIDATE ([^\s]+) ([a-f0-9]{40})$`（含漏写、反引号/代码围栏包裹、末行后有尾随文本等）→ 阻断，直接给出期望的精确末行 `XIESHU_CANDIDATE <expectedId> <headSha>`。
   - **检查 4（任务 ID 与 HEAD SHA 精确对齐）**：
     - `<id> !== expectedId`（`delivery`/`governance` 为 `workflowId`，`slice` 为 `${workflowId}/${sliceId}`）→ 阻断并指明期望 ID；
     - `<sha> !== headSha` → 阻断并指明当前实际 `HEAD` SHA。

---

## 4. 模块落点与串行两子单拆分（对齐 D4）

| 串行子单 | 模块 | 核心职责 |
| :--- | :--- | :--- |
| **子单 1（核心闭环）** | `src/domain/stop-guard-hook.mjs` | 纯函数：`parseStopPayload`、`extractAssistantTextFromTranscript`、`evaluateStopGuard`、`formatStopOutput`（零 I/O） |
| **子单 1（核心闭环）** | `src/control/stop-guard-hook.mjs`、`bin/stop-guard-hook.mjs` | 只读采集 Git/config.worktree/writer-claims/transcript、会话连续阻断计数防死循环、三端安装/状态/卸载（`--user` 与仓级均支持，独立标记 `xieshu-stop-guard-hook`） |
| **子单 1（核心闭环）** | `src/control/flow-plugins.mjs`、`src/control/precommit-gate.mjs`、`src/control/project-precommit.mjs`、`bin/project.mjs` | 注册仓级开关 `agent-stop-guard`（`defaultEnabled: true`，含 `mechanism` 说明）；派工挂载钩子时可选写入 `xieshu.baseSha`；新增 `npm run project -- stop-guard-hooks status\|install\|uninstall [--user \| <目录>]` |
| **子单 1（核心闭环）** | `.claude/settings.json`、`.codex/hooks.json`、`.agents/hooks.json` | 在本仓内置便携 `Stop` 条目（保留既有 `clarification-hook` 条目） |
| **子单 1（核心闭环）** | `test/stop-guard-hook.test.mjs`、`test/flow-plugins.test.mjs` | 覆盖全部 M1/M2/M3 指标：6 类违规 100% 阻断、3 角色放行、非受管树 0 误拦、`XIESHU_BLOCKED` 逃生、2 次防死循环上限、三端协议差异（含 Antigravity `decision: "continue"` 与 `terminationReason`）、安装/卸载幂等与 Orca Hook 无损共存、隔离 Git 工作树真实运行与延迟核验 |
| **子单 2（按需，blocked-by 子单 1）** | `src/control/gate-providers/`、`packages/precommit-workbench/`、`packages/gate-diagnostics/`、`docs/` | 如需在工作台直接观测与冒烟，将 `agent-stop-guard` 接入诊断目录、门禁管理页与参考/设计文档（也可与 `managed-project-flow-trigger` 一键注入清单汇合） |

---

## 5. 验收条件草稿（AC1–AC5，对应子单 1）

- **AC1（纯规则与三端协议准确）**：`src/domain/stop-guard-hook.mjs` 与 `bin/stop-guard-hook.mjs` 在隔离 Git 工作树中 100% 拦截 6 类交卷违规（脏工作树、漏末行、反引号/围栏、尾随文字、任务 ID 错误、SHA ≠ `HEAD`）以及带 `xieshu.baseSha` 的零提交空交卷；对 `delivery`、`slice`、`governance` 三角色合规交卷 100% 放行；三端输出协议各自正确（Claude/Codex 阻断输出 `{"decision":"block","reason":"..."}`、放行 `{}`；Antigravity 阻断输出 `{"decision":"continue","reason":"..."}`、放行 `{"decision":""}`，且从 `workspacePaths[0]` 与 `transcriptPath` 解析）。
- **AC2（零误拦、逃生阀与防死循环）**：主树 `main`、澄清树 `xieshu/clarification/*`、未绑定任务树、已停用 `agent-stop-guard` 插件的仓库与 Antigravity 非 `NO_TOOL_CALL` 终止均 0 误拦；`XIESHU_BLOCKED <expectedId> <原因>` 立即放行；连续阻断达 2 次上限强制放行并输出告警；畸形 stdin / 缺失状态库按 fail-open 放行；Hook 全程不修改工作树任何源码或提交历史。
- **AC3（无 `worktreeConfig` 兜底与性能）**：未开启 `extensions.worktreeConfig` 但存在 `writer-claims.sqlite` 活跃 `confirmed` 持有者的工作树仍能正确识别并执行交卷自检；隔离工作树实测 P95 耗时 < 200ms。
- **AC4（双作用域无损安装与 Orca 共存）**：`npm run project -- stop-guard-hooks status|install|uninstall [--user | <dir>]` 在隔离 `HOME` 与项目目录上重复安装幂等无重复条目、卸载后仅移除 `xieshu-stop-guard-hook` 条目并 100% 保留原有 Orca `Stop` Hook 与 `clarification-hook`；仓级流程插件 `agent-stop-guard` 可在 `flow-plugins list/enable/disable` 正常管理。
- **AC5（架构与全量回归）**：同步更新 `docs/reference/architecture.md` 与 `docs/reference/dsh-plugins.md` 对应条目，并通过 `npm run check:architecture`、`npm test`、`npm run experiment`（16/16 场景轨迹一致）与 `node bin/project.mjs governance-local`（`blocked: false`）。
