# 06 · `ManagedPrDeliveryWorkflow` 核、`GateProvider` 管线与消 3.5s 双脑

- **Status**: Draft
- **Blocked by**: [05-business-container-and-typed-port-composition.md](05-business-container-and-typed-port-composition.md)
- **对应设计**：[design.md §2–§3](../design.md) · [ADR-0001 D8, D12](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

彻底清偿 `src/engine/auto-workflow.ts`（1004 行 / 26 处 `patched`）架构债务并**终结 `issue-continuation.ts`（13.3 KB）3.5s 轮询与 4330 后台轮询的监控双脑**，同时 100% 守住单写者、并发控制面、心跳取消与 5 处不可重试写-核对协议：开工冻结不可变 `ContainerPolicySnapshot` 并同步写入源仓 `writer_bindings`，在独立 `src/engine/` 上线干净的 `ManagedPrDeliveryWorkflow` 核，按 SHA 卡点全部走统一 **`GateProvider`** 管线，并在状态跃迁时以 `role=controller` 主动推标准 `BusEvent` 给 4330 投影驱动态与触发唤醒；存量 `autoSinglePr` 与旧 `issueTaskIntake` 冻结重放直至排空。

## 范围与改动边界

- **范围内**：
  - 实现开工策略快照冻结器：开工预留时冻结 `ContainerPolicySnapshot`（含容器版本、L1 资源版本、已启用 `GateProvider` 清单及参数、护栏 `writerBindingPolicy`），并将 `writerBindingPolicy` 随任务绑定写入源仓 `writer-claims.sqlite`；
  - 将敏感路径/严格白名单、主线前移预检（`base-drift-precheck`）、独立审查（`issue-review`）收口为统一 **`GateProvider`** 实现（`timing: 'pre-publish' | 'pre-merge'`，标准 4 态输出：`pass | wait | reject-to-author | block-for-human`）；
  - 在独立 `src/engine/` 上线干净无历史 `patched()` 包袱的 `ManagedPrDeliveryWorkflow` 引擎核（完整保留推送、建 PR、返修反馈、合并前重测、合并 5 处 `maximumAttempts: 1` 写-核对状态机与外部 Handler/心跳取消），统一调度 `GateProvider` 管线；
  - **消除监控双脑（D12）**：新交付核在候选、门禁、CI、审批与终态跃迁时，通过 Activity 以 `role=controller` 主动向 4330 提交幂等标准 `BusEvent`（由 4330 统一投影 `driveState` 与入队 `wake_outbox`），**新容器不再复制 3.5 秒轮询的 `issue-continuation.ts`**；
  - **严格保留存量兼容**：冻结既有 `autoSinglePr`、`workflow`、`issueTaskIntake` / `issue-continuation` 用于存量 Run 重放与 78 事件回归测试。
- **范围外**：不造通用 DAG 解释器；不把 Workflow 源码移入 `@xieshu-v2/contracts`；不强行迁移正在运行中的存量 `autoSinglePr` 实例；不删旧历史回放 fixture。

## 验收条件（AC）

1. **热改策略零破坏重放**：修改容器 `policy_json`（`revision + 1`）后，在途 Run 沿开工冻结快照安全重放，新开工采用新修订；`live-read` 护栏即时生效。
2. **新增门禁零改 Workflow**：隔离测试新增自定义 `GateProvider（timing: 'pre-merge'）` 模拟安全扫描（`wait → reject-to-author → pass`），零修改 `ManagedPrDeliveryWorkflow` 源码跑通阻断返修与放行闭环。
3. **单向事件流消除双脑**：新容器从候选到达、CI 变化到合并终态全程经主动推送标准 `BusEvent` 驱动 4330 投影推进态与唤醒，无需启动 3.5s `issue-continuation` 轮询循环，且重复推送经 `operationKey` 幂等去重。
4. **写-核对与全场景回归 100% 保持**：16 场景 `npm run experiment`、78 事件旧历史重放、`#203` 长历史重放及 5 处写回执核对全部通过；`src/engine/` 零 DSH/Cordis 依赖，`@xieshu-v2/contracts` 零 `@temporalio/workflow` 依赖。

## Comments

- 本切片一次性同时解决 `auto-workflow.ts` 补丁债务与 `issue-continuation.ts` 监控双脑，让引擎与总线形成彻底单向清晰的数据流。
