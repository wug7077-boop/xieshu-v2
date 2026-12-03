# 01 · 零依赖 `contracts`、WAL 纯同步 `StoreKernel` 与 C0–C4 架构门禁

- **Status**: Draft
- **Blocked by**: None
- **对应设计**：[design.md §1, §3, §5](../design.md) · [ADR-0001](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

落地零外部依赖公共库 `@xieshu-v2/contracts`（C0 纯领域 + C1 公开契约，**不含 `@temporalio/workflow`**）与第一个内核原语 **`StoreKernel`**（拆分 `project-store.mjs` 22 表所有权、**彻底封杀持写锁 `await` 的 `transactionAsync`**、推进 `PRAGMA journal_mode = WAL` 与行级 `revision` 乐观锁），同时在 `.dependency-cruiser.cjs` / `scripts/check-architecture.mjs` 落盘 C0–C4 默认拒绝门禁（为切片 04 切断 `issue-observer → communication` 横向边留好清晰白名单过渡期，随后彻底清零）。

## 范围与改动边界

- **范围内**：
  - 建立零外部依赖普通库 `@xieshu-v2/contracts`（`store-contract`、`drain-contract`、`resource-contract`、`container-contract`、`gate-contract`、`bus-contract`）；
  - 将 `src/control/project-store.mjs` 拆为纯 ESM `StoreKernel`（纯同步 `withTx` / `readOnly`、迁移注册、`RevisionedRepository` 冲突 409）与分域 `store.mjs`（保留 `openProjectStore` 兼容门面）；
  - **SQLite 并发底盘加固**：清除所有 `transactionAsync` 调用（改为“事务外异步预备 → 纯同步事务落盘”）；开启 `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;` 并实测 100ms `stop-guard-hook` 与 200ms `pretool-guard-hook` 只读访问稳定性；
  - 升级 `.dependency-cruiser.cjs` 与 `scripts/check-architecture.mjs`，新增 C0–C4 默认拒绝规则与反例单测（含 `contracts` 禁引 `@temporalio/workflow`、4328 禁直开写 SQLite、C3 禁横向穿透）。
- **范围外**：不修改 `src/engine/` 下的 Temporal Workflow；不改动既有 22 张表结构；不强行合并 14 个既有前端包；不引入 Cordis 到后端核心。

## 验收条件（AC）

1. **零破坏兼容**：现有 `npm test`、78 事件重放、16 场景 `npm run experiment` 100% 通过；既有本地 `registry.sqlite` 原位可读写。
2. **纯同步事务与 WAL 并发压测**：`StoreKernel.withTx` 传入 `async` 回调或返回 Promise 直接抛错；并发写入压测下 100ms `readOnly: true` 高频读取零 `SQLITE_BUSY`。
3. **跨模块原子事务与乐观锁**：两分域 Store 在同一 `withTx` 失败同滚；并发更新落后 `expectRevision` 精确抛 409 冲突错误。
4. **C0–C4 门禁反例验证**：C2 导入 C3、C3 横向穿透、`@xieshu-v2/contracts` 导入 `@temporalio/workflow`、4328 前端包直开写 SQLite、未登记层级文件均被 `npm run check:architecture` 拦截报错。

## Comments

- 本切片为全系列零风险地基，直接消除无 WAL + `transactionAsync` 阻塞 100ms Hook 的头号并发雷，完成后即刻解锁切片 02、03、04 并行推进。
