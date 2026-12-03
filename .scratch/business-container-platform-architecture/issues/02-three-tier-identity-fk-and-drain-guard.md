# 02 · 三层身份、复合 FK `RESTRICT` 与 `draining` 删前栅栏

- **Status**: Draft
- **Blocked by**: [01-frontend-decoupling-c0-c4-and-baselines.md](01-frontend-decoupling-c0-c4-and-baselines.md)
- **对应设计**：[design.md §2, §3.2](../design.md)

## 目标

根治 `src/domain/project.mjs` 必填单 PR 字段与 `src/domain/communication.mjs:65` 线程撞键两大根因：落盘 **`Project → Container（命名配置）→ Instance（业务实例）`** 三层强约束 SQLite 身份模型（每连接启用 `PRAGMA foreign_keys = ON`，复合 FK `RESTRICT` + `UNIQUE` + `resource_bindings` + 旧键别名增量回填），并实现两阶段 **`draining → 事务外核验 → 短事务同代际复核 → tombstone`** 删前栅栏（保持旧 Workflow ID 与老命令读写同一权威记录）。

## 范围与改动边界

- **范围内**：
  - 建立三层硬底座表及索引：`projects(project_id, repository UNIQUE)`、`containers(project_id, container_id, ... FK RESTRICT)`、`instances(project_id, container_id, instance_id, external_ref, pinned_digest, ... 复合 FK RESTRICT)`、`resource_bindings`、`lifecycle_tombstones`；将 `src/domain/project.mjs` 中的单 PR 专属必填项（`workflow / job / allowedPaths`）下放至单 PR 容器配置；
  - 保留既有 `threads / events / wake_outbox` 并补齐实例归属与旧键别名（支持旧库可重入增量回填、校验后再强制 FK，并可安全回退旧入口）；明确 Issue/PR 为外部关联，支持同一 Issue 同时建「交付实例」与「只读验收实例」且独立线程，不同仓库复用同名独立任务不再撞键；
  - 实现删前栅栏引擎：`active → draining`（带代际版本封住新准入与迟到预留）→ 事务外查 Temporal 在途 Run、未明操作、源仓 `writer-claims` 与待发/待认领 → 短事务复核相同时代并确认先前预留结清再转 `tombstone`/归档（断连保持 `draining`，绝不回收共享底层仓库、队列、会话或 DB）。
- **范围外**：不修改存量 Workflow ID 与历史命令序列；不将源仓 `writer-claims.sqlite` 移入控制库。

## 验收条件（AC）

1. **同 Issue 双业务隔离与同树互斥压测**：单测与集成压测验证同一 Issue 同时建交付与验收两实例各自独立线程零撞键、跨仓同名 task 零撞键；两业务竞争同一物理工作树仍由源仓 `writer-claims` 按真实 `workspace identity` 与 `git_dir_key` 跨容器排他互斥。
2. **可重入增量迁移与旧入口兼容**：旧 `registry.sqlite` 可重复执行回填迁移并通过 FK 完整性核对；老 CLI 命令仍读写同一权威记录且全量回归全绿。
3. **两阶段 `draining` Fail-Closed 保护**：进入 `draining` 后并发新准入与迟到预留均被拒（409）；Temporal 失联或仍有在途 Run / 活跃写权 / 待发唤醒时保持 `draining` 绝不删；清理中途崩溃重启可沿墓碑幂等续清且不删共享资源。
