# 协枢微编排内核与单守护进程架构设计说明

> 本页回答：协枢新编排架构的进程拓扑、6 个内核原语规约、7 张内核表 SQLite Schema、`RunStore` 与 `FlowDefinition` 插件接口、6 种标准验收看板产物协议、防御代码“6 留 10 删”精确清单，以及 Phase 0–4 的分阶段验收边界分别是什么。

配套架构决策见 [ADR-0004](../../adr/0004-micro-orchestrator-kernel.md)。本文以 `origin/main @ a66b5e5fa867046fbd15376b7013086d0c4bc645` 为代码基线。

---

## 1. 总体进程与模块拓扑

### 1.1 运行时进程收敛（4+ 类 → 1+1）

| 角色 | 形态 | 职责 | 约束 |
| --- | --- | --- | --- |
| **`xieshu-daemon`**（监听 `127.0.0.1:4330`） | 唯一后端常驻守护进程（1 个静态 systemd unit 托管） | 合并原 4330 沟通服务 + 异步并发任务调度器 + 轻量通知/收件器 + 统一 HTTP/SSE API | 唯一写库进程（极短同步事务 <2ms）；慢 I/O 全部异步限流池化 |
| **4328 统一看板** | DSH 可选纯前端/代理壳 | 订阅 4330 `GET /api/runs` + SSE，渲染并发泳道、多 Agent 树、资源锁、逐项 AC 证据矩阵与统一审批卡 | 零后台 Worker，不解析原始引擎日志，不写本地库 |
| **CLI 与三端 Hook** | 短生命周期进程（`bin/xieshu.mjs`、`*-hook.mjs`、`git-hook-check.mjs`） | CLI 通过 4330 HTTP 发起操作；Hook 只读 `registry.sqlite` / `resource_locks` 执行 L1 护栏 | Hook 保持零网络与 ≤200ms P95 延迟预算 |
| **外部 IM 连接器**（可选） | 低权独立进程 `bin/im-connector.mjs` | 消费 4330 SSE `change_seq`，按 `source` 凭据回传普通留言 | 权限与现行架构一致，不直接操作任务状态 |

### 1.2 代码分层与 C0–C4 依赖约束映射

```text
src/
├── platform/contracts/
│   └── orchestration.mjs          # C0（零 I/O）：6 原语数据结构、6 种标准 Artifact kind 校验、Flow 清单契约
├── domain/
│   ├── orchestrator-kernel.mjs    # C0（零 I/O）：纯 DAG/Step 推进、Fork/Join 汇聚、级联取消、Compensate 状态转移
│   ├── main-agent-drive.mjs       # C0（零 I/O）：主会话推进态判定（统一消费 runs/waits/events）
│   └── ...                        # 既有纯领域规则（path-policy、guard-floor、review、code-governance）
├── control/
│   ├── store/                     # 分域 SQLite 仓储（每个文件 ≤450 行）
│   │   ├── db.mjs                 # 连接、迁移、DELETE 模式与短事务封装
│   │   ├── orchestrator-store.mjs # 实现 RunStore 接口（7 张核心内核表）
│   │   ├── projects.mjs           # projects / configs / agent_profiles / code_governance_*
│   │   ├── clarifications.mjs     # clarifications / investigations
│   │   └── threads.mjs            # threads / thread_events / outbox / grants / change_seq
│   ├── orchestrator/              # 微编排运行时（运行于 xieshu-daemon 内）
│   │   ├── scheduler.mjs          # 事件唤醒 + 定时扫描 + 分资源并发池 + 单流异常隔离
│   │   ├── adapters/              # 薄幂等适配器（Orca Session 句柄、GitHub/Git 天然幂等）
│   │   └── flows/                 # 可插拔业务流程定义（每流 ~120–250 行）
│   │       ├── single-pr-delivery.mjs
│   │       ├── parent-multi-agent.mjs
│   │       ├── clarification.mjs
│   │       └── deploy-verify.mjs  # 后续按需挂载的自动部署验证流
│   ├── wake-gateway.mjs           # 瘦身后 ≤250 行：发件终端探测 + 简单出站队列 + 失败标人工
│   └── communication-http.mjs     # 4330 HTTP/SSE 网关（新增 /api/runs、/api/waits/:id/resolve）
└── bin/xieshu.mjs                 # 唯一收口 CLI 入口
```

---

## 2. 六个正交内核原语规约

微编排内核总量控制在 **~700–900 行**，提供以下 6 个不变原语，任何既有或未来新增流程均由它们组合而成：

| 原语 | 核心能力 | 关键约束与语义 |
| --- | --- | --- |
| **1. `Step + DAG + Compensate`** | 执行异步动作节点，支持 `dependsOn` 依赖声明、运行时动态追加步骤，以及可选的 `compensate` 补偿步骤（Saga） | 每步通过显式 `step_id` 持久化，不绑定 V8 调用栈；前置步骤全部 `completed` 时就绪；失败或人工拒绝时可触发 `compensate`（如部署回滚）并验绿后收口 |
| **2. `Fork / Join + 级联取消`** | 动态拉起 N 个子 Run（记录 `parent_run_id`）并行执行，汇聚策略支持 `all`、`any`、`settle_all` | 取消父 Run 时，内核按 `parent_run_id` 递归将所有活跃子 Run 标记 `cancelling → cancelled` 并回收其持有的 `resource_locks` 与 `agent_sessions` |
| **3. `Agent Session` 句柄** | 将有状态 Orca Agent 提升为一等原语：`spawn` / `send` / `await_reply` / `release` | 绑定 `session_id`、角色、模型配置与可选工作树；打回返修时精准向原存活会话投递反馈，保留上下文；感知会话异常退出并触发 `Escalate` |
| **4. `Artifact` 产物板** | 在 Run 树内读写不可变结构化产物（`run_artifacts`），大文件（截图/日志）落本地制品目录，库内仅存路径与 SHA-256 | 跨 Agent 交接（如 Lead → Coder → Reviewer → Deployer）一律通过产物引用完成，杜绝靠自由聊天文本猜测上下文；内置 6 种标准 `kind` 供看板零特判渲染 |
| **5. `Wait / Escalate`** | 挂起等待人工审批、用户答复、子流汇聚或外部信号；子 Agent 报 `stuck`、超轮次上限或异常退出时统一上抛 `Escalation` | 所有人工决策统一经 `POST /api/waits/:waitId/resolve` 唤醒；`Escalation` 交由父 Run（Lead 决策）或直接生成人工介入卡 |
| **6. `Resource Lock + Timer / Outbox`** | 通用资源互斥锁 `resource_locks` + 统一退避/观察窗定时 + 同事务写入 `run_events`、SSE 与主会话唤醒 | 一表同时管 `worktree:<path>`（物理写锁）、`env:<repo>:<stage>`（部署环境互斥）与并发配额；资源释放时自动唤醒排队中的下一个等待 Run |

### 多 Agent 并行防翻车 3 条硬规则（内核层内建）

1. **写隔离、读共享**：可写代码 Agent 必须申请独占 `worktree:<path>` 锁；只读调研/审查 Agent 免写锁。
2. **星型路由、禁止兄弟直聊**：Agent A 不直接向 Agent B 发控制指令，所有交接、反馈与提问一律经内核的 `Artifact` 与 `Event` 路由，杜绝双向互等死锁。
3. **全局并发槽位 + 预算上限**：守护进程按配置限制全局与单项目活跃 Agent 数（超出入 `queued` 排队），每个循环步骤强制要求 `maxRounds` 或 `timeoutMs`。

---

## 3. 七张核心内核表 Schema（SQLite DDL）

所有表启用 `PRAGMA foreign_keys = ON`、`journal_mode = DELETE`（兼容只读 Hook 冷打开），且严格使用标准 SQL 语义以便未来平移至 PostgreSQL。

```sql
-- 1. 编排运行实例（统一承载单 PR、父单多 Agent、澄清、部署验证等任意 Flow）
CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  parent_run_id    TEXT REFERENCES runs(run_id) ON DELETE RESTRICT,
  root_run_id      TEXT NOT NULL,
  flow_type        TEXT NOT NULL,          -- 'single-pr-delivery' | 'parent-multi-agent' | 'clarification' | 'deploy-verify' | ...
  flow_version     INTEGER NOT NULL DEFAULT 1,
  repository       TEXT NOT NULL,
  external_ref     TEXT,                   -- 如 'issue:472' / 'topic:auth-refactor'
  thread_id        TEXT,                   -- 关联沟通主线程
  status           TEXT NOT NULL CHECK (status IN (
                     'queued','running','waiting','cancelling','completed','failed','cancelled'
                   )),
  current_step     TEXT,
  priority         INTEGER NOT NULL DEFAULT 0,
  config_snapshot  TEXT NOT NULL DEFAULT '{}', -- 开工冻结的有效配置 JSON（不再每次调用重算多层 digest）
  context_json     TEXT NOT NULL DEFAULT '{}', -- 显式业务上下文（sha/pr/baseSha/reviewRounds 等）
  error_json       TEXT,
  next_tick_at     INTEGER,                -- 毫秒时间戳；事件唤醒时直接置为 0 或当前时间
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  finished_at      TEXT
);
CREATE INDEX IF NOT EXISTS runs_active_tick_idx ON runs(status, next_tick_at) WHERE status IN ('queued','running','waiting','cancelling');
CREATE INDEX IF NOT EXISTS runs_parent_idx ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS runs_repo_ref_idx ON runs(repository, external_ref);

-- 2. 步骤执行与动态 DAG 节点（含天然幂等 pending_op 与 Saga 补偿钩子）
CREATE TABLE IF NOT EXISTS run_steps (
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id          TEXT NOT NULL,
  label            TEXT NOT NULL,
  stage_group      TEXT,                   -- 看板分组：'coding' | 'review' | 'ci' | 'deploy' | 'verify'
  kind             TEXT NOT NULL CHECK (kind IN ('action','wait','fork','join','agent','compensate')),
  depends_on_json  TEXT NOT NULL DEFAULT '[]', -- 前置 step_id 列表
  compensate_step  TEXT,                   -- 可选失败补偿 step_id
  status           TEXT NOT NULL CHECK (status IN (
                     'pending','running','waiting','completed','failed','skipped','compensated'
                   )),
  attempt          INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER,
  pending_op_key   TEXT,                   -- 外部不可逆写操作对账键（非空时重试只读核对，不重发）
  pending_op_meta  TEXT,                   -- 外部操作元数据（如 orca runId / requestId / ci runId）
  output_json      TEXT,
  error_json       TEXT,
  next_retry_at    INTEGER,
  started_at       TEXT,
  finished_at      TEXT,
  PRIMARY KEY (run_id, step_id)
);
CREATE INDEX IF NOT EXISTS run_steps_pending_idx ON run_steps(run_id, status);

-- 3. 统一挂起等待与人工裁决索引
CREATE TABLE IF NOT EXISTS run_waits (
  wait_id          TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id          TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN (
                     'approval','review_risk','user_input','children_join','agent_reply','resource_lock','timer','external_signal'
                   )),
  status           TEXT NOT NULL CHECK (status IN ('open','resolved','cancelled','expired')),
  binding_json     TEXT NOT NULL DEFAULT '{}', -- 强校验绑定（如 {repository, pr, sha} 或 {childRunIds, policy}）
  card_json        TEXT,                   -- 看板/主会话直接渲染的裁决卡摘要
  resolution_json  TEXT,                   -- 批准/拒绝/答复/子流结果载荷
  resolved_by      TEXT,
  expires_at       INTEGER,
  created_at       TEXT NOT NULL,
  resolved_at      TEXT
);
CREATE INDEX IF NOT EXISTS run_waits_open_idx ON run_waits(status, kind, run_id);

-- 4. 结构化不可变产物板（跨 Agent 交接 + 看板标准渲染数据源）
CREATE TABLE IF NOT EXISTS run_artifacts (
  artifact_id      TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  root_run_id      TEXT NOT NULL,
  step_id          TEXT,
  name             TEXT NOT NULL,          -- 逻辑键，如 'candidate_sha' / 'staging_deploy' / 'ac_checklist'
  kind             TEXT NOT NULL CHECK (kind IN (
                     'checklist','pr','review','deploy','media','log','decision_card','data'
                   )),
  version          INTEGER NOT NULL DEFAULT 1,
  payload_json     TEXT NOT NULL,          -- 结构化内容（大文件只存相对路径与 sha256）
  created_by       TEXT NOT NULL,          -- 'kernel' | 'agent:<sessionId>' | 'human:<actor>'
  created_at       TEXT NOT NULL,
  UNIQUE (run_id, name, version)
);
CREATE INDEX IF NOT EXISTS run_artifacts_root_idx ON run_artifacts(root_run_id, kind, created_at);

-- 5. 有状态 Agent 会话句柄
CREATE TABLE IF NOT EXISTS agent_sessions (
  handle_id        TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  role             TEXT NOT NULL,          -- 'coder' | 'reviewer' | 'researcher' | 'verifier' | 'lead'
  session_id       TEXT NOT NULL,
  worktree_path    TEXT,
  workspace_key    TEXT,
  branch           TEXT,
  status           TEXT NOT NULL CHECK (status IN ('spawning','active','idle','stuck','stopped','released')),
  last_report_id   TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_sessions_run_idx ON agent_sessions(run_id, status);

-- 6. 通用资源互斥租约锁（一表覆盖工作树写锁 + 部署环境锁 + 并发配额）
CREATE TABLE IF NOT EXISTS resource_locks (
  resource_key     TEXT PRIMARY KEY,       -- 'worktree:<realpath>' | 'env:<repo>:staging' | 'env:<repo>:prod'
  owner_run_id     TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  owner_session_id TEXT,
  mode             TEXT NOT NULL DEFAULT 'exclusive' CHECK (mode IN ('exclusive')),
  meta_json        TEXT NOT NULL DEFAULT '{}',
  acquired_at      TEXT NOT NULL,
  heartbeat_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS resource_locks_owner_idx ON resource_locks(owner_run_id);

-- 7. 统一时间线与变更流（直供 4328 看板、SSE、审计回放与主会话唤醒）
CREATE TABLE IF NOT EXISTS run_events (
  event_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  root_run_id      TEXT NOT NULL,
  step_id          TEXT,
  event_type       TEXT NOT NULL,          -- 'run.started' | 'step.completed' | 'wait.opened' | 'artifact.recorded' | 'escalated' | ...
  summary          TEXT NOT NULL,
  data_json        TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run_idx ON run_events(run_id, event_seq);
CREATE INDEX IF NOT EXISTS run_events_root_idx ON run_events(root_run_id, event_seq);
```

### 全库总表盘点（48 张 → ~13 张）

除上述 **7 张内核表**外，业务外围仅保留 **6 张精简表**：`projects`、`configs`（合并全局/项目配置与角色配置）、`code_governance`（绑定与豁免）、`threads`、`thread_events`、`outbox`（主会话唤醒 + 凭据 `grants` 可独立 1 表，合计 13–14 张），相比现行 48 张表削减 **~72%**。

---

## 4. 插件接口规约：`RunStore` 与 `FlowDefinition`

### 4.1 可演进持久层接口 `RunStore`

```js
/**
 * 持久层抽象边界：
 * - 单机默认实现：SqliteRunStore（DELETE 模式，单写者短事务）
 * - 未来多机扩展：PostgresRunStore（claimRunnableRuns 改用 SELECT ... FOR UPDATE SKIP LOCKED）
 */
export interface RunStore {
  transaction(fn): any;
  createRun(input): Run;
  getRun(runId): Run | null;
  listRuns(filter): Run[];
  claimRunnableRuns(nowMs, limit): Run[];   // 调度循环核心拉取入口
  upsertStep(step): void;
  openWait(wait): Wait;
  resolveWait(waitId, resolution, actor): { wait, run };
  appendArtifact(artifact): Artifact;
  listArtifacts(rootRunId, filter?): Artifact[];
  acquireLock(resourceKey, ownerRunId, meta?): { acquired: boolean, holder?: Lock };
  releaseLocksByRun(runId): number;
  appendEvent(event): RunEvent;
  readEventsAfter(afterSeq, filter?, limit?): RunEvent[];
}
```

### 4.2 插件式流程定义 `FlowDefinition`

新增任意编排流程只需在 `src/control/orchestrator/flows/` 注册 1 个模块，实现纯决策接口：

```js
export const flowDefinition = {
  type: 'single-pr-delivery',
  version: 1,
  /** 创建初始 DAG 步骤与初始上下文（零 I/O） */
  initialPlan(input, configSnapshot) { /* -> { steps, context } */ },
  /** 某一步骤完成/失败、外部事件到达或 Wait 被解决后，返回下一步指令（零 I/O） */
  onTransition(run, steps, artifacts, trigger) {
    // 返回纯指令列表：
    //   addSteps / setContext / openWait / forkChildren /
    //   triggerCompensate / escalateToParent / completeRun / failRun
  },
  /** 将步骤交给对应薄适配器执行（I/O 仅在此处发生） */
  executeStep(step, run, adapters, signal) { /* -> StepResult */ },
};
```

### 4.3 外部写入的“天然幂等 + `pending_op_key`”原则

取代原 228 行 `separated-gate-executor.mjs` + `gate_intents` 多态表，4 类核心外写采用极简幂等规约：

| 外部动作 | 天然幂等 / 写前防重策略 | 超时或回执丢失时恢复 |
| --- | --- | --- |
| `git push` | 同 `branch + sha` 天然幂等，推送前校验工作树路径/敏感策略 | 直接重推或查远端分支 HEAD |
| `create PR` | 写入 `pending_op_key` 后，**先查 `head=<branch>` 是否有开放 PR**，有则直接复用 | 重试先按 `head=<branch>` 回查，不重复建 PR |
| `merge PR` | GitHub API 必传精确 40 位 `sha`，且写前校验批准记录 `repo + pr + sha` 与最新 `baseSha` 重测通过 | 回查 PR 是否已 `merged` 及 `merge_commit_sha` |
| `Orca 建树 / 派审 / 反馈` | 步骤先记 `pending_op_key` 与原生 `requestId`/`runId` | 重试先按原 `requestId`/`runId` 回读一次，确认未发出才重发 |

---

## 5. 标准产物协议与统一验收可视化看板

前端 4328 看板只消费 **3 个通用接口**，对新流程完全零特判：

- `GET /api/runs?status=&repository=&rootOnly=`：返回运行树、步骤进度、活跃等待与 `resource_locks` 占用。
- `GET /api/runs/:runId`：返回单树详情、子 Run 树、`run_artifacts` 与 `run_events`。
- `GET /api/events`（SSE，`Last-Event-ID`）：按 `run_events.event_seq` 实时推送增量变化。
- `POST /api/waits/:waitId/resolve`：提交任意人工决定（合并批准、审查风险接受、生产放行、回滚确认、澄清调查批准、中途答复）。

`run_artifacts.kind` 的 6 种标准渲染载荷：

| `kind` | 必填字段 | 看板自动渲染形态 |
| --- | --- | --- |
| `checklist` | `items: [{ id, title, status: 'pass'\|'fail'\|'pending'\|'waived', source: 'auto'\|'agent'\|'human', evidenceRefs?: string[], note?: string }]` | **逐项 AC 验收证据矩阵**（直接支撑验收看板与三段独立取证） |
| `pr` | `repository, pr, branch, sha, baseSha, checks: [{ name, status, url }]` | PR 卡片、精确 SHA 绑定与 CI 绿灯矩阵 |
| `review` | `round, maxRounds, blocking: [...], advisory: [...], reviewerSessionId` | 严重度分级审查发现列表 + 熔断进度条 |
| `deploy` | `environment, targetSha, previousSha, status, healthUrl?, rollbackAvailable` | 目标环境部署卡 + 版本漂移校验 + 一键回滚触发 |
| `media` / `log` | `mimeType, artifactPath, sha256, bytes, excerpt?` | 内嵌截图/录屏预览或命令日志折叠视图（文件存本地制品目录） |
| `decision_card` | `waitId, title, summary, binding, actions: [{ id, label, style }]` | 统一人工裁决卡片，点击直接调 `POST /api/waits/:waitId/resolve` |

---

## 6. 首批 3 个核心 Flow + 扩展验证流映射

1. **`single-pr-delivery`**（替代 `deliveryCoreV2`）：
   - 9 态：`opening` → `coding` → `reviewing`（`blocking` 打回原会话；连续达 `maxReviewRounds` 进 `review_blocked` 开 `review_risk` Wait）→ `publishing` → `checking_ci` → `awaiting_approval`（开强绑定 `approval` Wait）→ `rechecking`（最新 `baseSha` 重测）→ `merging` → `merged`。
   - **唯一漂移规则**：监听到作者提交新 `HEAD`（`head !== context.sha`）时，重置到 `reviewing`，自动取消原 `approval`/`review_risk` Wait，零竞态。
2. **`parent-multi-agent`**（替代 `issueCoordination` + 支持多 Agent 并行协作）：
   - Lead 产出 `artifact:plan` → 动态 `Fork` N 个子 Run（各自申请 `worktree:*` 锁或免锁只读调研）→ `Join`（`all`/`any`/`settle_all`）→ 子 Agent `stuck` 自动 `Escalate` 到父 Run → 汇总产物推进交付或通知主会话。
3. **`clarification`**（统一需求澄清 A / A→B 调查）：
   - A 写草稿并落 `artifact:spec` → 开 `approval` Wait（看板审批卡与主会话共用同一 `wait_id`）→ 批准后 `Fork` 只读调查子 Run B → 回写调查 `artifact:checklist`/`data` → 结项。
4. **后续扩展验证流 `deploy-verify`**（直接复用内核，零内核改动）：
   - `PR merged` 触发 → 抢 `env:<repo>:staging` 锁 → 部署并落 `artifact:deploy` → 自动冒烟 + 浏览器验收 Agent 落 `artifact:checklist` + `media` 截图 → 开生产放行 `decision_card` Wait → 抢 `env:<repo>:prod` → 部署 + `Timer` 健康观察窗 → 释放锁结案；任一失败执行 `compensate` 回滚至 `previousSha` 并验绿。

---

## 7. 防御与容灾代码审计清单（6 留 10 删）

### 7.1 必须保留的 6 项合理防线（精简重写，只保本质）

| 编号 | 防线 | 保留理由（实证依据） | 重构后形态 |
| --- | --- | --- | --- |
| K1 | 物理工作树/环境互斥锁 | 防多 Agent 并发写花同一 worktree 或并发覆盖同一部署环境 | 单表 `resource_locks`，支持 `worktree:*` 与 `env:*` |
| K2 | 外部不可逆写幂等 | 防网络抖动重复建 PR、重复派审、误合并 | 天然幂等写前查询 + GitHub Merge 传精确 `sha` + `run_steps.pending_op_key` |
| K3 | 合并批准强绑定 + 合并前最新 base 重测 | 防批准 A 提交后误合新提交 B 或合入过时基线 | `run_waits.binding_json` 强校验 `repo + pr + 40位SHA`，删掉本地 `approval.json` |
| K4 | 审查停损熔断 + `blocking/advisory` 分级 | `#354`、`#364` 实证无停损会陷入 15 轮返修滚雪球 | `single-pr-delivery` 内置 `reviewRounds` 计数与 `review_risk` Wait |
| K5 | L1 核心护栏（Git 钩子 + `PreToolUse`/`Stop`） | 防执行 Agent 越界直推、篡改凭据或未提交假交卷 | 保留核心拦截规则，统一只读新库，精简多锁降级分支 |
| K6 | 网络抖动指数退避 | 防断网期间高频刷爆外部 API | 调度器统一 `next_retry_at`（~10 行） |

### 7.2 彻底清除的 10 项过度防御与历史包袱

| 编号 | 清除项与源码落点 | 现行体量 | 清除理由 |
| --- | --- | --- | --- |
| C1 | Temporal 15 处 `patched()` + 门禁 `v1`–`v4` 多版 pin + 历史体积暂停保护（[delivery-core-v2.ts](../../src/engine/delivery-core-v2.ts)、[issue-delivery-core.mjs](../../src/control/issue-delivery-core.mjs)） | ~1,660 行 | 纯 Temporal 重放历史税；新核持久化显式 `step_id`，彻底归零 |
| C2 | 每工单动态 systemd 单元签名/cgroup/`NeedDaemonReload`/自毁（[issue-controller.mjs](../../src/control/issue-controller.mjs)、[issue-task-controller.mjs](../../bin/issue-task-controller.mjs)） | 499 行 | 单静态常驻 `xieshu-daemon` 直接消除动态 unit 生命周期 |
| C3 | Temporal↔4330 8 张桥接表与 30s 退场封口期（[delivery-transition-consumer.mjs](../../src/control/delivery-transition-consumer.mjs)、`project-store.mjs`） | ~900+ 行 + 8 表 | 单进程同库同事务，无需异步投影、缺号暂停与跨进程命令回传 |
| C4 | 第二套续办引擎（[issue-continuation.ts](../../src/engine/issue-continuation.ts)、[issue-continuation-activities.mjs](../../src/control/issue-continuation-activities.mjs)） | 659 行 | 父单协调并入统一微编排内核与 `outbox` |
| C5 | 电信级 Wake Gateway 冗余状态机（[wake-gateway.mjs](../../src/control/wake-gateway.mjs)） | 752 行 → ≤250 行 | 删除双时钟 TTL、8s 阻塞撤回、3 个独立退避 Map、24h uncertain 与 300s 告警卡聚合 |
| C6 | 同 UID 重复摘要全链路重算 + 墓碑卸载状态机 + `approval.json`（`run-issue-task.mjs`、`project-lifecycle.mjs`、`project-store.mjs`） | ~800+ 行 + 6 表 | 同 UID 本无对抗边界；改为开工冻结 `config_snapshot`，删除 `tombstone`/`draining`/`injection_leases` 复杂状态机 |
| C7 | 3 条未入选支线编排（双切片、只读验收 Workflow、文档治理 Workflow 与后台 Worker） | ~2,600+ 行 | 退出主编排核，避免污染主路径与试验矩阵 |
| C8 | `deliveryCoreV2` 中 `preparedOnly` 试验特判旁路 | ~100 行 | 改由 C0 纯内核单测直接注入观察与故障 |
| C9 | 多套分叉 CLI（`task`/`delivery`/`project`/`xieshu` 重复写入口） | ~500 行 | 统一收口到单一 `bin/xieshu.mjs` |
| C10 | `packages/experiment-records` / `experiment-trace` 中 Temporal protobuf 原始事件解析层 | ~2,000+ 行 | 4328 看板直读 `runs`/`run_artifacts`/`run_events`，告别 protobuf 反序列化 |

---

## 8. Phase 0–4 分阶段演进与验收出口

| 阶段 | 风险层与核心目标 | 预计代码净变化 | 强制验收出口 |
| --- | --- | --- | --- |
| **Phase 0** | T1 落盘 ADR 与设计；T3 分单剥离双切片、只读验收、文档治理 3 条支线 | 约 `-2,600` 行 | `src/engine/` 从 6 文件缩至 2 文件；`check:architecture`、单测与单 PR 集成全绿 |
| **Phase 1** | T2 拆 `project-store.mjs`（每文件 ≤450 行）；T3 瘦身 `wake-gateway.mjs`（≤250 行） | 约 `-1,800` 行 | 唤醒与 Hook 延迟回归（P95 ≤200ms）全绿；无单文件上帝类 |
| **Phase 2** | T2 落 C0 微内核 + 7 表 `RunStore`；T3 在 4330 集成调度器与 3 个核心 Flow（Expand 并存） | 约 `+1,400` 行 | 零 Temporal 依赖跑通单 PR 全故障矩阵（崩溃重启、丢回执、SHA 漂移、3 轮熔断）与 1 父 3 子多 Agent 并行+级联取消 |
| **Phase 3** | T2 落统一验收可视化看板；T3 收口 `xieshu` CLI 并切流新工单至 `xieshu-daemon` | 约 `+400 / -600` 行 | 真实试点仓完成单 PR 合入与主会话续办；看板自动渲染 `checklist`/`deploy`/`decision_card`；在途老 Run 平稳排空 |
| **Phase 4** | T3 彻底删除 `src/engine/`、`issue-controller.mjs`、8 张桥接表与 `@temporalio/*` 依赖 | 约 `-4,500+` 行 | 仓库零 Temporal 依赖；纯 Node.js 24 全绿通过架构检查、单测与端到端回归；核心编排 ≤3,500 行、全库 ≤15 张表 |
