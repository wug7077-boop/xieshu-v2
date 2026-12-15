# ADR-0004 去 Temporal 化：采用 6 原语微编排内核与单守护进程 xieshu-daemon

> 本页回答：协枢为什么决定告别“Temporal + SQLite 双真相源”与“每工单动态 systemd 进程”，转而采用单一常驻守护进程 `xieshu-daemon` + 6 原语通用微编排内核，以及旧架构与支线流程如何分阶段安全退场。

**状态** Proposed

**日期** 2026-12-16

**基线提交** `a66b5e5fa867046fbd15376b7013086d0c4bc645`（`origin/main`）

**替代关系** 部分替代 [ADR-0001](0001-thin-kernel-event-bus-spi.md) 中的 Temporal 交付核、分离式门禁 SPI、动态每工单控制服务与双库事件桥接决策；承接 [ADR-0002](0002-retire-v1-delivery-engine.md)（退场 V1）与 [ADR-0003](0003-retire-flow-plugins-for-container-config.md)（配置收敛）的简化方向。详细 Schema、接口契约、防线留删清单与 5 阶段验收边界见[微编排内核设计说明](../explanation/design/micro-orchestrator-kernel.md)。

---

## 背景与实证问题

在 `origin/main @ a66b5e5f` 上对编排核心路径做源码实盘统计，**21 个核心编排文件累计 10,548 行**，已形成四重结构性复杂度：

1. **双真相源制造巨量同步胶水**：Temporal 持有 Workflow 历史，但 4330、4328 看板与 ≤200ms 预算的本地 Hook 无法直查 Temporal，且外部写操作（GitHub / Orca）仍须在本地库做幂等对账。结果形成 `Temporal ↔ 每工单 systemd 进程 ↔ registry.sqlite ↔ 4330 ↔ Orca / 4328` 的长链路闭环，[project-store.mjs](../../src/control/project-store.mjs) 膨胀至 **2,827 行 / 48 张表**，其中 8 张表专用于双引擎之间的异步跃迁投递、游标补读与命令回传。
2. **确定性重放约束反噬成永久维护税**：本机交付逻辑本身线性清晰，但放进长周期 Temporal Workflow 后，[delivery-core-v2.ts](../../src/engine/delivery-core-v2.ts) 膨胀至 **1,133 行**，身兼 4 种运行模式并叠加 **15 处 `patched(...)` 历史分支**与 [issue-delivery-core.mjs](../../src/control/issue-delivery-core.mjs) 的 `v1`–`v4` 多版门禁 pin；断网等长周期退避还撞上 Temporal 50 MB 历史体积上限（如 `#348`、`#435`、`#443`）。
3. **动态 per-issue systemd 单元与两套续办机制**：为避免 Orca 回收发起会话导致按工单队列轮询的 Worker 中断，引入了 **499 行**动态签名 systemd 单元自举/cgroup 反查/自毁代码（[issue-controller.mjs](../../src/control/issue-controller.mjs) + [issue-task-controller.mjs](../../bin/issue-task-controller.mjs)）；同时父单协调仍运行独立于 V2 跃迁消费的第二套续办引擎（[issue-continuation.ts](../../src/engine/issue-continuation.ts) + [issue-continuation-activities.mjs](../../src/control/issue-continuation-activities.mjs)，共 659 行）。
4. **低频支线与过度防御淹没主干**：并行双切片（`parallelSliceCollection` / `slicePrDelivery`）、只读验收（`readOnlyAcceptance`）与文档治理（`documentGovernance`）各维护独立编排与启动器（约 2,600+ 行）；[wake-gateway.mjs](../../src/control/wake-gateway.mjs)（752 行）及多处同 UID 重复摘要核验、墓碑卸载状态机占用了大量篇幅，却难以支撑后续**多编排并发、多 Agent 并行协作、自动部署验证与统一验收可视化看板**的敏捷扩展。

---

## 候选选项

| 选项 | 核心做法 | 优点 | 根本短板 |
| --- | --- | --- | --- |
| A. 仅做模块拆解，维持 Temporal + V2 重放兼容 | 拆分大文件，保留 `deliveryCoreV2` 事件序列与 15 处 `patched()` | 零迁移风险 | 双真相源、8 张桥接表、动态 systemd 与重放税全部原封不动 |
| B. 保留 Temporal，改单共享常驻 Worker + 干净 V3 核 | 删 per-issue systemd，新单跑无 `patched()` 的新 Workflow | 保留跨多机分布式队列能力 | 仍背双真相源同步、4330 桥接与重放版本税；多 Agent 跨 Run 共享产物与并发槽位在 Temporal 中仍需回 SQLite 实现 |
| **C. 去 Temporal，收敛为 `xieshu-daemon` + 6 原语微编排内核（采用）** | 1 个常驻进程整合 4330 与异步并发调度器；固定 6 个编排原语与 7 张内核表；业务流程以插件式 Flow 注册；持久层抽薄 `RunStore` 接口（单机 SQLite，预留 Postgres `SKIP LOCKED` 演进位） | 核心代码预计瘦身 **~70%**（~10.5k → ≤3.5k 行），表从 48 张减至 ~13 张；零重放税；多 Agent 跨流协作 1ms 同库事务；新增流程自动白嫖统一验收看板与唤醒 | 单机 SQLite 阶段不支持跨多台机器水平扩展 Worker（需按需切换 `RunStore` 到 PostgreSQL） |

---

## 决定

采用 **选项 C**：

1. **进程收敛（4+ 类 → 1 个常驻守护进程）**：将 4330 沟通服务与任务调度器合并为唯一后端守护进程 **`xieshu-daemon`**（由 1 个静态 systemd 用户服务托管）。所有慢速外部 I/O（Orca / GitHub / Git / 部署脚本）在内存异步并发池内限流执行，数据库写操作严格保持单进程极短同步事务，彻底移除每工单动态 systemd 单元与独立治理 Worker。
2. **6 原语微编排内核 + 可插拔 Flow Registry**：内核固定提供 **6 个正交原语**（`Step + DAG + Compensate`、`Fork/Join + 级联取消`、`Agent Session` 句柄、`Artifact` 标准产物板、`Wait / Escalate`、`Resource Lock + Timer/Outbox`）及 **7 张内核表**（`runs`、`run_steps`、`run_waits`、`run_artifacts`、`agent_sessions`、`resource_locks`、`run_events`）。持久化显式 `step_id` 与结构化上下文而非 V8 调用栈，彻底消除 `patched()` 历史包袱。
3. **聚焦核心一等公民流，剥离 3 条旧支线**：
   - 首批核心一等公民 Flow：**单 PR 自动交付**（9 态 + 审查熔断）、**父单/多 Agent 并行协调**、**需求澄清与受权调查**；并原生预留**自动部署验证**（`env:*` 环境互斥锁 + 三段独立取证 + `compensate` 回滚）与**统一验收可视化看板**（6 种标准渲染 `Artifact kind`）。
   - 退场 `parallelSliceCollection` / `slicePrDelivery`；将 `readOnlyAcceptance` 与 `documentGovernance` 剥离出主编排核（纯静态文档审计 `src/domain/document-audit.mjs` 保留）。
4. **防御与容灾代码执行“6 留 10 删”红线**：
   - **保留精简（6 项）**：通用资源互斥锁（`resource_locks` 覆盖工作树与部署环境）、外部写天然幂等 + `pending_op` 核对、合并批准强绑定（`repo + pr + 40位SHA` + 合并前最新 base 重测）、审查轮次熔断 + `blocking`/`advisory` 分级、L1 核心护栏（Git 钩子 + `PreToolUse`/`Stop`）、调度器基础指数退避。
   - **彻底清除（10 项）**：Temporal 15 处 `patched()` 与 v1–v4 门禁 pin、动态 systemd 签名/cgroup/自毁、Temporal↔4330 8 张桥接表与 30s 封口期、第二套 `issue-continuation` 引擎、752 行电信级 Wake Gateway 冗余状态、同 UID 全链路重复摘要重算与墓碑卸载状态机、3 条未入选支线编排、`preparedOnly` 旁路、多套分叉 CLI、`experiment-records` 中 Temporal protobuf 解析层。
5. **可演进存储边界**：内核全部持久化经薄接口 `RunStore` 访问。单机阶段默认使用 Node.js 24 内置 `node:sqlite`；未来确需跨多台机器水平扩展 Worker 集群时，只需提供基于 PostgreSQL（`FOR UPDATE SKIP LOCKED`）的 `RunStore` 实现，上层 Flow 定义、适配器与看板零修改。

---

## 影响与分阶段路线

采用 **Expand–Contract** 五阶段安全推进，每阶段独立合入、可随时验收止步：

- **Phase 0（先砍支线）**：合入本 ADR 与设计说明；分单剥离双切片、只读验收 Workflow、文档治理 Workflow 与后台 Worker（预计先减重 ~2,600 行）。
- **Phase 1（拆上帝文件 & 降噪）**：按域拆分 `project-store.mjs`，将 `wake-gateway.mjs` 瘦身至 ≤250 行并清理冗余状态机（预计再减重 ~1,800 行）。
- **Phase 2（建设微编排内核，增量并存）**：落盘 C0 纯内核、7 张内核表 `RunStore`、异步调度器、天然幂等薄适配器与首批 3 个 Flow，在零 Temporal 依赖下跑通单 PR 与多 Agent 并行故障矩阵测试。
- **Phase 3（统一看板、CLI 收口与灰度切流）**：基于 6 种标准 `Artifact kind` 落地统一验收可视化看板；收口 `xieshu` 单 CLI；新工单默认切流至 `xieshu-daemon`，存量在途 Temporal Run 自然排空。
- **Phase 4（彻底退役收缩）**：删除 `src/engine/`、`issue-controller.mjs`、8 张桥接表及 `@temporalio/*` 依赖，同步更新 `.dependency-cruiser.cjs`、`AGENTS.md` 与活文档（预计再减重 ~4,000+ 行）。

### 明确承担的取舍

- 单机阶段放弃 Temporal 原生跨机队列与服务端历史存储，换取 ~70% 代码减重、零外部中间件与毫秒级确定性测试。
- 退场后不再支持重放旧版 V1/V2 Temporal 历史夹具；历史归档按只读静态产物留存，不再随新引擎维护重放代码。
