# 工单切片总览：协枢 V2 平台化架构（双人盲测融合终版 · 6 切片）

- **所属主题**：[spec.md](../spec.md) · [design.md](../design.md) · [discussion-report.md](../discussion-report.md) · [4449faf 实跑基线报告](../research/baseline-4449faf-live/report.md)
- **渐进实施计划**：[rollout-plan.md](rollout-plan.md)（已完成 `0.1` 代码与实跑基线摸底；将 6 张切片细化为 **16 个步步必测、零回归微步**，在阶段 1 后插入 **阶段 1.5 前置排雷 `P0-A`/`P0-B`** 修清实跑复现的事务与 Hook fail-open 缺陷，滚动建单并由 **Codex Worker** 执行）
- **基线提交**：`main` @ `4449faf`（`#203` 统一唤醒网关 `wake-gateway.mjs` / `wake-outbox.mjs` / `controller-wake-client.mjs` 已合入，不再构成阻塞）
- **通用退出标准（每张行为切片均须通过）**：`npm run check:architecture` + 全量单测 + 存量历史重放（含 78 事件、旧轮询、模糊反馈、旧 `intake/continuation` 与 `#203` 两份 pre-gateway 历史）+ 集成回归 + 候选版 16 场景 `npm run experiment`，且保持 `npm run task` 脱离 4328 独立运行。

| 切片 | 标题 | 前置依赖 | 预计风险 | 关键交付物 |
|---|---|---|---|---|
| [01](01-frontend-decoupling-c0-c4-and-baselines.md) | 4328 拆横向边、C0–C4 默认拒绝门禁与运行/延迟基线 | 无（立即） | 低 | `workbench-shell` 服务端壳 + C2 `daemon-client` 切 `issue-observer→communication` 横向边；C0–C4 门禁；重放/16 场景/Hook 冷热与锁竞争 `p50/p95/p99` 基线 |
| [02](02-three-tier-identity-fk-and-drain-guard.md) | 三层身份、复合 FK `RESTRICT` 与 `draining` 删前栅栏 | `01`（立即） | 低–中 | `projects`/`containers`/`instances` 复合 FK `RESTRICT` + `resource_bindings` + 旧键别名增量回填；`draining→Fail-Closed→tombstone`；同 Issue 双业务与同树互斥压测 |
| [03](03-tx-fixes-idempotent-commands-and-change-seq-sse.md) | 修两处本地事务、载荷摘要幂等与 `change_seq` 游标 SSE | `02`（立即） | 中 | 修 `project-injection.mjs:329` 与 `issue-approval.mjs:31,79`；统一命令用例 + `(operationKey, payloadDigest)` 409；单调 `change_seq` + 4330 零缓存 `Last-Event-ID` SSE；迁首条 4328 HTTP 路由（禁回退 spawn） |
| [04](04-readonly-acceptance-floor-guards-and-wal-eval.md) | 只读验收第二业务、护栏 Floor 下界与按库实测 WAL | `03` | 中 | `business/acceptance` 零单 PR 字段/零 writer 能力验证；强制护栏 Floor 下界合并；澄清树专用角色；L1 共享安装面需求者集合；实测只读权限与锁竞争矩阵后按库决 `registry.sqlite` WAL（源仓 claims 留 rollback） |
| [05](05-delivery-engine-separated-gates-and-continuation.md) | 新交付核跃迁发布、去 3.5s 轮询与只读/副作用门禁分离 | `04` | 中–高 | 新交付 Workflow 钉住有序门禁清单，只读 `evaluate/watch` 与副作用 `ensure-intent→dispatch-once→reconcile` 严格分离；跃迁先落本地持久事件，去 3.5s 常态轮询且保留原 Run `claim/finish` 终局裁决；老历史冻结重放 |
| [06](06-isolated-im-connector-and-channel-outbox.md) | （延后按需）独立低权外部 IM 连接器与 `channel_outbox` | `03`, `04` | 低–中 | 独立低权接入进程（验签/防重放/inbox 去重/跨租户拒绝，先只读留言）+ 独立 `channel_outbox`（每渠道游标、原供应商键核对）；验证零改内核并转正 `ADR-0001` |

## 推荐推进节奏

- **立即启动（切片 01 → 02 → 03）**：零 Temporal Workflow 重放风险，立刻建立性能/重放安全网、扫清前端横向违例、根治同 Issue 撞线程与两处真实长事务炸弹、打通本地 CLI 直写 + `change_seq` 游标 SSE。
- **中期成形（切片 04 → 05）**：用只读验收跑通真正的第二条非单 PR 业务线与 Floor 护栏，再上线干净的新交付引擎核、分离式门禁与去 3.5s 轮询续办闭环。
- **延后按需（切片 06）**：在主线架构稳固后，以独立低权进程与 `channel_outbox` 试点飞书等外部端，先只读/留言再按需评估审批。
