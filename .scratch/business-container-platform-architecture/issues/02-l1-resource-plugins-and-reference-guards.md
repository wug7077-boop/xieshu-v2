# 02 · 零框架 `ResourceProvider` 与 `LifecycleDrainEngine` 原语

- **Status**: Draft
- **Blocked by**: [01-microkernel-store-and-c0-c4-gates.md](01-microkernel-store-and-c0-c4-gates.md)
- **对应设计**：[design.md §2–§4](../design.md)

## 目标

落地第二个内核原语 **`LifecycleDrainEngine`**（两阶段 `active → draining → Fail-Closed 零在途核验 → tombstone`）与第一组正交 SPI **`ResourceProvider`**（以零框架纯 ESM 工厂封装 5 类 L1 全局共享物理资源池，离线直换 Mock），新增 3 张核心新表中的前 2 张（`resource_instances`、`lifecycle_tombstones`），并显式守护控制树 `registry.sqlite` 与源仓 `writer-claims.sqlite` 双库边界。

## 范围与改动边界

- **范围内**：
  - 新增 `resource_instances`（带 `status: active|draining|tombstone` 与 `revision`）与 `lifecycle_tombstones`（带 `generation`）两张核心表；
  - 实现纯 ESM `LifecycleDrainEngine` 原语：
    - 阶段 1（纯同步事务）：原子将目标置 `draining`，立即阻断新开工与新绑定（消灭 TOCTOU 竞态）；
    - 阶段 2（异步 Fail-Closed 核验）：汇总所有注册的 `ReferenceFinder.findRefs(ro, target)`（含停用方离线兜底）、查询 Temporal 在途 Run 及源仓 `writer-claims.sqlite` 活跃占用；**Temporal 不可达时一律 Fail-Closed 拒绝物理删除（HTTP 409）并保持 `draining`**；
    - 阶段 3：写墓碑幂等清理，崩溃重启自动续清；
  - 实现 5 类零框架纯 ESM `ResourceProvider`（`git-repo` / `orca-workspace` / `temporal` / `github-host` / `storage`，及离线 `mock` 实现），复用至现有项目接入/退出检查。
- **范围外**：不把源仓 `writer-claims.sqlite` 合并进 `registry.sqlite`；不引入 Cordis；不改动 Workflow 历史。

## 验收条件（AC）

1. **多实例解析与探活**：5 类 L1 资源均可通过 `ResourceProvider` 列出实例、按 `instanceId` 解析句柄并返回结构化健康状态。
2. **零框架离线替换**：`npm run experiment` 直接裸调纯 ESM 工厂并注入 mock L1 资源，16 场景全绿且零 Cordis 开销。
3. **防 TOCTOU 与 Fail-Closed 守卫**：进入 `draining` 后并发新开工立即被拒 409；存在在途 Run、活跃 `writer-claims`、停用方残留引用或 **Temporal 不可达** 时，均 Fail-Closed 返回 409 拒绝删除；零引用核验通过后完成 `tombstone` 清理并验证崩溃续清。
4. **架构门禁通过**：5 类资源实现彼此零横向引用，`npm run check:architecture` 全绿。

## Comments

- 4330 与 CLI/试验共用同一套零框架纯 ESM 工厂，无需为离线模式维护双套实现。
