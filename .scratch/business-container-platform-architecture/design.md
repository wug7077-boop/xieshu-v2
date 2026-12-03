# 方案设计：L0–L4 五层统一架构 × 3 物理面、2 原语与 4 正交 SPI（极简收敛定稿版）

- **对应主题**：`business-container-platform-architecture`（[spec.md](spec.md)）
- **基线提交**：`main` @ `4e47a54`
- **正式 ADR**：[ADR-0001](drafts/adr-0001-thin-kernel-event-bus-spi.md)
- **参考范本**：`dsh-tunnel-view` ADR-0003 / ADR-0004、[门禁诊断](../../docs/explanation/design/gate-diagnostics.md)、[#203 统一唤醒网关](../unified-wake-gateway/spec.md)

---

## 1. 总体五层架构（L0–L4 主视角叠加 3 物理进程边界与 C0–C4）

业务职责保持直观的 **L4 → L0 五层架构**，同时标清每个构件所处的 **3 个物理进程面** 与 **C0–C4 静态门禁层**：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ L4 · 多端接入层（SPI-4 ChannelAdapter）                                       │
│  • 4328 无状态 UI（保留 14 前端包 + @xieshu-v2/daemon-client 切横向边）        │
│  • CLI / ~20ms Hook（❌非DSH）    • 外部渠道包: 飞书/Slack（4330 · 风险分级L1）│
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 127.0.0.1:4330 HTTP/SSE (在线写亦走此口)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L3 · Autoloop 事件协作总线层（4330 唯一控制守护进程 · 内存零可变业务缓存）     │
│  [泛化 subjectId 日志] [CardAction(乐观锁先到先得)] [DriveSignal] [wake_outbox]│
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 纯同步 tx + 引擎跃迁主动推 BusEvent(消双脑)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L2 · 具名业务容器、统一门禁策略与引擎核层（SPI-2 ContainerDef · SPI-3 Gate）   │
│  • 4330 管理面：单表 business_containers(policy_json) + 代码常量 Preset       │
│                统一 GateProvider(pre-tool/commit/publish/merge + 诊断冒烟)    │
│  • ❌非DSH沙箱：独立 src/engine/ ManagedPrDelivery 写-核对核（无 3.5s 轮询）   │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 引用 L1(draining保护) / 快照进 writer_bindings
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L1 · 薄内核共享资源与物理安装面层（SPI-1 ResourceProvider · 4330 / 离线Mock） │
│  [Git仓库/Orca与源仓writer-claims/Temporal/GitHub/仓储] + [仓/用户级Hook安装面]│
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 零依赖 @xieshu-v2/contracts (不含 Workflow)
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L0 · 极简微内核底座层（2 内核原语 · 4330 切片01-06 纯ESM / 切片07按需套Cordis）│
│  [StoreKernel: WAL纯同步禁async · 仅3新表] [LifecycleDrainEngine] [C0–C4门禁] │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 极简领域关系与 3 条隐性耦合缝封堵（D3–D13）

```mermaid
erDiagram
  PROJECT ||--o{ BUSINESS_CONTAINER : "1:N 具名容器(内置私有policy_json)"
  PROJECT ||--o{ L1_GUARD_INSTALL : "仓级/本机 L1 物理安装面(防互踩)"
  CODE_PRESET ..o{ BUSINESS_CONTAINER : "新建时代码常量一次性拷贝"
  BUSINESS_CONTAINER }o--o{ RESOURCE_INSTANCE : "引用L1(draining+Fail-Closed)"
  BUSINESS_CONTAINER ||--o{ POLICY_SNAPSHOT : "开工冻结快照+下发writer_bindings"
  LIFECYCLE_TOMBSTONE ..o{ RESOURCE_INSTANCE : "删前墓碑幂等续清"
  LIFECYCLE_TOMBSTONE ..o{ BUSINESS_CONTAINER : "删前墓碑幂等续清"
```

1. **封堵缝 1（4328 四套取数通道与横向依赖）**：抽取共享普通库 `@xieshu-v2/daemon-client`（C2，与 `workbench-shell` 并列），切断 `issue-observer → communication` 的 C3 横向依赖；所有写/控与运行态读取统一经 `@xieshu-v2/daemon-client` 走 4330 HTTP/SSE，逐步退役 `project-console` 及 `gate-diagnostics` / `precommit-workbench` 自写 CLI spawn；`experiment-records` 与 `ci-panorama` 明确保留为无状态只读观测器。
2. **封堵缝 2（多进程直写漂移与 SSE 漏推）**：确立 **4330 内存零可变业务缓存**铁律（只缓存静态代码注册表，可变态永远直读 WAL `registry.sqlite`）；4330 在线时，CLI（`role=operator`）与工单进程（`role=controller`）写事件或推进态统一经回环 HTTP 走 4330 以实时触发 SSE 广播，仅离线模式或 `npm run experiment` 才直开 SQLite。
3. **封堵缝 3（终结 `issue-continuation.ts` 监控双脑）**：`#203` 与切片 04 过渡期兼容老 Run 重放；切片 06 的新 `ManagedPrDeliveryWorkflow` 状态跃迁时直接以 `role=controller` 主动推标准 `BusEvent` 给 4330，**新容器不再复制 3.5 秒轮询的 `issue-continuation.ts`**，事件产生与状态投影/唤醒彻底单向收敛。

---

## 3. 「2 内核原语 + 4 组正交 SPI」总表

| 分类 | 名称 | 核心职责与精确边界 | 消灭的痛点 |
|---|---|---|---|
| **原语 1** | `StoreKernel` | 纯同步 WAL `withTx`（传 async 直接抛错）+ 分域表所有权 + `revision` 乐观锁（409）；显式守护 `registry.sqlite` 与源仓 `writer-claims.sqlite` 双库边界 | 消灭 `project-store.mjs` 上帝对象与 100ms/200ms Hook 锁超时雷 |
| **原语 2** | `LifecycleDrainEngine` | `active → draining`（同步事务阻断新开工）`→ Fail-Closed 核验`（Temporal 不可达 409）`→ tombstone` 幂等续清；消费方只注册轻回调 `findRefs(ro, target)` | 消灭 TOCTOU 删资源竞态、离线盲删与孤儿残留 |
| **SPI-1** | `ResourceProvider` | L1 五类全局共享资源池（Git 仓库 / Orca 与写权 / Temporal / GitHub / 仓储，纯 ESM 离线直换 Mock）+ **护栏 L1 物理安装面（仓/用户级按引用计数装卸）** | 消灭散落环境配置与同仓多容器互踩 Git/Agent Hook |
| **SPI-2** | `ContainerDefinition` | 项目 1:N 具名容器引擎（受管代码交付 / 只读验收 / 双切片 / 文档治理 / 未来巡检）；私有策略直存 `business_containers.policy_json`；只读 Preset 由代码常量导出；开工冻结快照并同步写 `writer_bindings` | 平台与单 PR 解耦，零跨容器误伤，不造高风险通用 DAG 解释器 |
| **SPI-3** | `GateProvider` | **统一全链路门禁模型**（合并原 `WorkspaceGuardProvider` 与 `CandidateGateProvider`，对齐 `gate-diagnostics`），按 `timing: 'pre-tool' \| 'pre-commit' \| 'pre-publish' \| 'pre-merge'` 覆盖安装面/策略快照/按 SHA 4 态卡点/诊断与隔离冒烟 | 消灭 `flow-plugins.mjs`、`project-injection.mjs` 硬编码与 `auto-workflow.ts` 26 处 `patched()` |
| **SPI-4** | `BusParticipant` | Autoloop 协作三件套：`ChannelAdapter`（风险分级白名单 + 签名映射）、`CardActionProvider`（纯同步 + `(decisionId, expectedVersion, operationKey)` 乐观锁先到先得，定案 Q2）、`DriveSignalProvider`（纯信号聚合） | 消灭 `communication.mjs` / `main-agent-drive.mjs` 业务耦合，补齐 IM 多端安全闭环 |

---

## 4. 极简表映射（仅新增 3 张核心表，既有 22 表零破坏兼容）

砍掉 `container_policy_configs`（1:1 合并为 `business_containers.policy_json`）、`flow_presets`（改代码常量只读导出）与 `plugin_registry_meta`（复用 `flow_plugins`）：

| 归属层 / 域 | 既有表（共 22 张 · 原位兼容） | 新增核心表（仅 3 张 + `#203`） |
|---|---|---|
| **C2 内核底座** | `flow_plugins`、`worktree_bindings` | `lifecycle_tombstones`（含 `generation` 与续清状态） |
| **L1 共享资源池 & 安装面** | `projects`、`plans`、`operations`、`worktree_names`（另源仓独立 `writer-claims.sqlite`，物理跨库） | `resource_instances`（`status: active\|draining\|tombstone`、`revision`） |
| **L2 具名业务容器与域表** | `clarification_*`（3）、`investigation_decisions`、`issue_approval*`（2）、`issue_delegations`、`issue_candidate_rounds`、`issue_continuation_attempts`、`issue_observer_*`（2） | `business_containers`（**内置私有 `policy_json`、`generation`、`revision`**） |
| **L3 事件协作总线** | `communication_grants`、`communication_threads`、`communication_events`、`thread_drive_snapshots`、`communication_message_wakes` | `wake_outbox`（`#203`）、可选 `channel_outbox`（`Q3`） |

---

## 5. C0–C4 默认拒绝静态门禁与延迟绑定框架

| 层级 | 范围 | 允许导入 | 硬性禁令 |
|---|---|---|---|
| **C0 纯领域** | `@xieshu-v2/contracts` 纯规则与状态机 | 仅 C0 | 禁止 Node I/O、SQLite、Temporal、Cordis |
| **C1 公开契约** | `@xieshu-v2/contracts` `*-contract` | C0–C1 | 禁止导入具体插件实现或 `@temporalio/workflow` |
| **C2 底座与共享壳** | `StoreKernel`、`LifecycleDrainEngine`、总线核、`workbench-shell`、`@xieshu-v2/daemon-client` | C0–C2 | 禁止反向引用任何具体 C3 插件 |
| **C3 独立插件与引擎** | 4 组 SPI 插件实现、独立 `src/engine/`、既有 14 前端包 | C0–C2 + 本模块私有 | **严禁 C3 横向互引（切断 `issue-observer → communication`）；严禁 4328 前端包直开写 SQLite** |
| **C4 组合与进程入口** | `bin/*`、4330 守护进程装配、DSH profiles | C0–C4 | 任何下层禁止反向导入 C4 |

**延迟绑定 Cordis（D13）**：切片 01–06 在 4330 使用 ~100 行零依赖纯 ESM `PluginHost`（`register / start / dispose`，启动 <50ms）；切片 07 需要接第三方 DSH bundle 扩展分发时，再在外部套 30 行 Cordis 适配壳。

---

## 6. 演进路线与 7 张瘦身切片依赖图

```mermaid
flowchart LR
  S01["01 零依赖 contracts +<br/>WAL StoreKernel + C0-C4"] --> S02["02 L1 ResourceProvider +<br/>LifecycleDrainEngine"]
  S01 --> S03["03 统一 GateProvider 拆面 +<br/>四 Tab 插件管理页"]
  S02 --> S03
  S01 --> S04["04 4330 纯ESM PluginHost总线 +<br/>daemon-client 切横向边 (衔接 #203)"]
  P203["前置: #203<br/>统一唤醒网关"] -.-> S04
  S02 --> S05["05 ContainerDefinition +<br/>3核心新表 + 墓碑清理"]
  S03 --> S05
  S04 --> S05
  S05 --> S06["06 ManagedPrDelivery 核 +<br/>GateProvider管线 + 消3.5s双脑"]
  S04 --> S07["07 4330按需套Cordis + 分级外部端 +<br/>新业务容器闭环试点"]
  S05 --> S07
  S06 --> S07
```

各切片的详细范围、前置依赖与可机检验收条件见 [issues/README.md](issues/README.md)。
