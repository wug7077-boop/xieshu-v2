# 零框架薄内核、事件协作总线与极简正交 SPI 架构设计（定稿草案）

本文是 [ADR-0001](adr-0001-thin-kernel-event-bus-spi.md) 的配套架构详述（历经红队复审 + 解耦/收敛二次体检定稿），基于 `main` 基线 `4e47a54` 对全仓 176 构件、14 前端包、15 个 `bin/`、8 个引擎文件及 22 张 SQLite 表实查写成，回答四个核心问题：

1. 全仓当前的耦合热点、4328 四套割裂取数通道、SQLite 并发锁雷与监控双脑究竟在哪里？
2. 如何以 **L0–L4 五层业务架构为主视角**，叠加 **3 物理运行面（4328 / 4330 / 非 DSH 执行面）**、**C0–C4 静态门禁**与 **2 内核原语 + 4 组正交 SPI** 彻底切清所有隐性耦合？
3. 为何只需新增 **3 张核心表**，且如何守护控制树 `registry.sqlite`（WAL 纯同步）与源仓 `writer-claims.sqlite` 双库一致性及 4330 零可变缓存？
4. 如何在不造高风险通用 DAG 解释器、不强合 14 个前端包、切片 01–06 不急于给 4330 套 Cordis 的前提下，分 7 张低风险切片平稳落地？

交互式蓝图演进序列：
- [协枢平台架构蓝图 v8：极简收敛定稿版（最新）](../blueprints/2026-12-03_16-00-00_协枢平台架构蓝图v8_极简收敛定稿版.html)
- [协枢平台架构蓝图 v7：红队收敛务实版](../blueprints/2026-12-03_12-50-00_协枢平台架构蓝图v7_红队收敛务实版.html)
- [协枢平台架构蓝图 v6：全量 7 视图（含五层架构与实例数量关系）](../blueprints/2026-12-03_12-20-00_协枢平台架构蓝图v6_全量视图与实例数量关系.html)
- [全项目构件全景与解耦蓝图](../blueprints/2026-12-03_08-00-00_全项目构件全景与解耦蓝图.html)
- [对象生命周期矩阵与情形透视](../blueprints/2026-12-03_07-00-00_对象生命周期矩阵与情形透视.html)

---

## 一、实查发现的 7 处根因问题（含解耦与并发体检）

| 类别 | 现状实查证据 | 架构根因与定稿解法 |
|---|---|---|
| **1. 集中开关与硬编码** | `flow-plugins.mjs`（16.1K）、`project-injection.mjs`（19.4K）硬编码具体插件名 | 全部收口为自注册 `ResourceProvider` / `GateProvider` / `ContainerDefinition` |
| **2. 22 表上帝对象与锁雷** | `project-store.mjs` 缺 WAL 且含持写锁 `await` 的 `transactionAsync`，直接撞击 100ms `stop-guard` / 200ms `pretool-guard` | 拆分分域 Store + `StoreKernel` **封杀 `transactionAsync` + 开启 WAL** + 显式双库边界 |
| **3. 4328 四套通道与横向依赖** | 14 前端包混用 4330 HTTP、`project-console` spawn、自写 spawn、直连 Temporal/gh；且 `issue-observer` 横向依赖 `communication` | 抽共享纯库 `@xieshu-v2/daemon-client` 切断横向边；写/控统一走 4330 HTTP/SSE；只读观测器（`experiment-records`/`ci-panorama`）保留无状态直读 |
| **4. 跨进程直写导致漂移** | CLI 与 `systemd` 工单进程直写 `registry.sqlite`，易致 4330 内存缓存漂移与 SSE 漏推 | **4330 内存零可变业务缓存**（只读 WAL 为唯一真相）+ 在线写优先走 4330 回环 API 实时推 SSE，离线才直开库 |
| **5. 监控双脑重叠** | 4330 后台轮询与 `issue-continuation.ts`（13.3K）3.5s 轮询两处并行投影快照与发唤醒 | 老 Run 保重放；新 `ManagedPrDeliveryWorkflow` 状态跃迁主动推标准 `BusEvent` 给 4330，**新容器不再复制 3.5s 轮询** |
| **6. 交付引擎补丁膨胀** | `auto-workflow.ts`（1004 行 / 26 `patched`），但含 5 处关键不可重试写-核对状态机 | 不造通用 DAG 解释器；保留专有写-核对引擎核，按 SHA 卡点收口到统一 `GateProvider`（`pre-publish`/`pre-merge`） |
| **7. 多端安全与护栏互踩** | 二元 `workbench-control` 开关撑不住三端；源仓 Git Hook 物理仅一套 | 渠道风险分级白名单 + 乐观锁先到先得（定案 Q2）；护栏拆 L1 安装面（仓/用户级）与 L2 策略面（快照进 `writer_bindings`） |

---

## 二、目标五层统一架构（L0–L4 主视角叠加 3 物理进程边界）

```text
┌──────────────────────────────────────────────────────────────────────────────────┐
│ L4 · 多端接入层（SPI-4 ChannelAdapter · 4328 保留 14 前端包，严禁直开写 SQLite）   │
│  [4328 无状态 UI + @xieshu-v2/daemon-client(切横向边/退役spawn)] [只读观测器]      │
│  [CLI / ~20ms Hook (❌非DSH)]      [外部渠道包: 飞书/Slack (4330 · 风险分级L1)]    │
└────────────────────────────────────────┬─────────────────────────────────────────┘
                                         │ 127.0.0.1:4330 HTTP/SSE (在线CLI/工单写亦走此口)
┌────────────────────────────────────────▼─────────────────────────────────────────┐
│ L3 · Autoloop 事件协作总线层（运行于 4330 唯一控制守护进程 · 内存零可变业务缓存）  │
│  [泛化 subjectId 日志] [CardAction(乐观锁先到先得)] [DriveSignal纯聚合] [wake_outbox]│
└────────────────────────────────────────┬─────────────────────────────────────────┘
                                         │ 纯同步 tx + 引擎跃迁主动推 BusEvent(消3.5s双脑)
┌────────────────────────────────────────▼─────────────────────────────────────────┐
│ L2 · 具名业务容器、统一门禁策略与引擎核层（SPI-2 ContainerDef · SPI-3 GateProvider）│
│  • 4330 管理面：[单表 business_containers(policy_json) + 代码常量 Preset]          │
│                 [统一 GateProvider(pre-tool/commit/publish/merge + 诊断冒烟)]      │
│  • ❌非DSH沙箱：[独立 src/engine/ ManagedPrDelivery 写-核对核 (主动推 BusEvent)]   │
└────────────────────────────────────────┬─────────────────────────────────────────┘
                                         │ 引用 L1(draining保护) / 快照写入 writer_bindings
┌────────────────────────────────────────▼─────────────────────────────────────────┐
│ L1 · 薄内核共享资源与物理安装面层（SPI-1 ResourceProvider · 4330共享池/离线Mock）  │
│  [Git仓库/Orca与源仓writer-claims/Temporal/GitHub/仓储] + [仓级/用户级Hook安装面]  │
└────────────────────────────────────────┬─────────────────────────────────────────┘
                                         │ 零依赖 @xieshu-v2/contracts (不含 Workflow)
┌────────────────────────────────────────▼─────────────────────────────────────────┐
│ L0 · 极简微内核底座层（2 个零框架纯 ESM 原语 · 4330 切片01-06 纯ESM / 07套Cordis） │
│  [StoreKernel: WAL纯同步禁async · 仅3新表] [LifecycleDrainEngine] [C0–C4 静态门禁] │
└──────────────────────────────────────────────────────────────────────────────────┘
```

---

## 三、2 个内核原语 + 4 组正交 SPI 契约规范

### 原语 1：`StoreKernel`（纯同步 WAL 事务 + 显式双库边界）

```ts
export interface StoreKernel {
  registerMigration(moduleId: string, applyDdl: (db: DatabaseSync) => void): void;
  /** 纯同步事务：传入 async 函数或返回 Promise 立即抛错，彻底保护 100ms/200ms Hook */
  withTx<T>(action: (tx: StoreTx) => T): T;
  readOnly<T>(action: (ro: StoreRead) => T): T;
}
```
- `registry.sqlite` 开启 `PRAGMA journal_mode = WAL; synchronous = NORMAL;`，统一维护行级 `revision` 乐观锁；
- 源仓 `<git-common-dir>/xieshu-v2/writer-claims.sqlite` 物理跨库独立存放，不假装同库事务，沿用「意图先行 → 写源仓 → 幂等回读核对」。

### 原语 2：`LifecycleDrainEngine`（两阶段 Fail-Closed 删前保护）

```ts
export interface ReferenceFinder {
  readonly providerId: string;
  findRefs(ro: StoreRead, target: { kind: 'resource' | 'container'; id: string }): readonly string[];
}

export interface LifecycleDrainEngine {
  registerRefFinder(finder: ReferenceFinder): void;
  /** 1. 纯同步事务原子置 draining 拦新开工；2. 异步核验引用+Temporal+writer-claims（不可达 Fail-Closed 409）；3. 墓碑幂等续清 */
  requestDelete(target: { kind: 'resource' | 'container'; id: string }): Promise<DrainResult>;
}
```

### SPI-1：`ResourceProvider`（L1 共享物理资源池 + 护栏物理安装面）

统一封装 5 类资源（`git-repo` / `orca-workspace` / `temporal` / `github-host` / `storage`，离线直换 Mock）以及源仓 Git Hook / 用户级 Agent Hook 的**物理安装面（按引用计数装卸，不随单容器误卸）**。

### SPI-2：`ContainerDefinition`（具名业务容器 + 策略快照）

```ts
export interface ContainerDefinition {
  readonly engineKind: 'managed-pr-delivery' | 'read-only-acceptance' | 'parallel-slices' | 'document-governance' | string;
  readonly displayName: string;
  /** 只读预设模板由代码常量导出，新建容器一次性拷贝到 business_containers.policy_json，零库迁移 */
  readonly readonlyPresets: readonly { presetId: string; label: string; policy: Record<string, unknown> }[];
  validatePolicy(policy: Record<string, unknown>): ValidationResult;
  buildSnapshot(container: BusinessContainerRow, resolvedResources: ResourceRefMap): ContainerPolicySnapshot;
}
```

### SPI-3：`GateProvider`（统一全链路门禁模型）

把原 `WorkspaceGuardProvider` 与 `CandidateGateProvider` 统一到同一概念模型（对齐 [gate-diagnostics.md](../../../docs/explanation/design/gate-diagnostics.md)），按执行时机分段：

```ts
export type GateTiming = 'pre-tool' | 'pre-commit' | 'pre-publish' | 'pre-merge';

export interface GateProvider {
  readonly gateId: string;
  readonly timing: GateTiming;
  /** L1 安装面（仅 pre-tool / pre-commit 实现） */
  readonly installScope?: 'user' | 'repository';
  status?(ctx: GuardContext): Promise<GuardStatus>;
  plan?(ctx: GuardContext): Promise<GuardPlan>;
  apply?(ctx: GuardContext, planId: string): Promise<GuardReceipt>;
  /** L2 策略面映射（开工快照写入源仓 writer_bindings） */
  buildWriterBindingPolicy?(containerPolicy: Record<string, unknown>): Record<string, unknown>;
  /** 按候选 SHA 评估（pre-publish / pre-merge 交付引擎统一调用） */
  evaluateCandidate?(ctx: CandidateGateContext): Promise<{
    readonly outcome: 'pass' | 'wait' | 'reject-to-author' | 'block-for-human';
    readonly reason?: string;
    readonly feedback?: string;
    readonly evidence?: Record<string, unknown>;
  }>;
  diagnose?(ctx: DiagnoseContext): Promise<DiagnoseResult>;
  smoke?(ctx: SmokeContext): Promise<SmokeResult>;
}
```

### SPI-4：`BusParticipant`（多端分级鉴权 + 乐观锁先到先得 + 纯信号聚合）

- **`ChannelAdapter`**：声明 `maxRiskLevel: 'L0-read' | 'L1-collaborate' | 'L2-workflow-gate' | 'L3-privileged-write'` 与外部用户签名映射（IM 默认上限 `L1-collaborate`，越权请求 PR 合并/宿主实跑直接 403）；
- **`CardActionProvider`**：在纯同步 `StoreKernel.withTx` 内校验 `(decisionId, expectedVersion, operationKey)` 乐观锁，先到先得幂等收敛、后到端收到确定性 `already-resolved`；
- **`DriveSignalProvider`**：由 `C0` 纯函数 `computeDriveState(signals[])` 确定性合并推进态（`TERMINAL > paused > pending > humanWaits > externalWaits > idle`）。

---

## 四、SQLite 极简表映射（仅新增 3 张核心表，既有 22 表 100% 兼容）

| 归属 | 既有表（共 22 张 · 原位零破坏兼容） | 新增核心表（仅 3 张 + `#203`） |
|---|---|---|
| **内核与注册底座** | `flow_plugins`（直接复用为插件元数据与启停表）、`worktree_bindings` | `lifecycle_tombstones`（两阶段删前墓碑与崩溃续清） |
| **L1 共享资源与安装面** | `projects`、`plans`、`operations`、`worktree_names`（另源仓物理跨库 `writer-claims.sqlite`） | `resource_instances`（含 `status: active\|draining\|tombstone` 与 `revision`） |
| **L2 具名业务容器与域表** | `clarification_*`（3）、`investigation_decisions`、`issue_approval*`（2）、`issue_delegations`、`issue_candidate_rounds`、`issue_continuation_attempts`、`issue_observer_*`（2） | `business_containers`（**直接含私有 `policy_json`、`generation`、`revision`**，砍掉 1:1 冗余分表与 `flow_presets` 库表） |
| **L3 事件协作总线** | `communication_grants`、`communication_threads`、`communication_events`、`thread_drive_snapshots`、`communication_message_wakes` | `wake_outbox`（`#203`）、可选 `channel_outbox`（`Q3`） |

---

## 五、C0–C4 默认拒绝静态门禁与延迟绑定框架策略

### 5.1 C0–C4 依赖规则（合入 `npm run check:architecture`）

| 层级 | 模块归属 | 允许导入 | 硬性禁令 |
|---|---|---|---|
| **C0 纯领域** | `@xieshu-v2/contracts` 纯函数 | 仅 C0 | 禁止 Node I/O、SQLite、Temporal、Cordis |
| **C1 公开契约** | `@xieshu-v2/contracts` `*-contract` | C0–C1 | 禁止导入插件实现或 `@temporalio/workflow` |
| **C2 底座与共享壳** | `StoreKernel`、`LifecycleDrainEngine`、总线核、`workbench-shell`、`@xieshu-v2/daemon-client` | C0–C2 | 禁止反向引用任何 C3 插件 |
| **C3 独立插件与引擎** | 4 组 SPI 插件实现、独立 `src/engine/`、既有 14 前端包 | C0–C2 + 本包私有 | **严禁 C3 横向互引（含切断 `issue-observer → communication`）；严禁 4328 前端包直开写 SQLite** |
| **C4 进程与入口** | `bin/*`、4330 守护进程装配、DSH profiles | C0–C4 | 任何下层禁止反向导入 C4 |

### 5.2 延迟绑定 Cordis（Deferred Cordis Binding）

- **切片 01–06**：4330 守护进程使用 ~100 行零依赖纯 ESM `PluginHost`（`register / start / dispose`），启动 < 50ms，零框架升级/版本兼容摩擦；CLI、16 场景试验、Hook 与 `src/engine/` 始终零 Cordis；
- **切片 07**：当确实需要按 DSH bundle 格式安装/分发第三方扩展包（如 `channel-feishu`）时，仅需在纯 ESM `PluginHost` 外套一层 30 行 Cordis 适配壳即可 100% 接入 DSH 生态。

---

## 六、仅余 1 项实施开关（Q1 / Q2 / Q4 已全部定案）

- **Q3（切片 04 前确认）**：面向人类多端（Web SSE / 飞书卡片）的出站推送，是复用 `wake_outbox` 的通道类型字段，还是单设独立 `channel_outbox` 表以免与 Agent 唤醒 SLA（`claim-overdue`）耦合？（建议单设 `channel_outbox`。）

完整 7 张精简实施切片见 [.scratch/business-container-platform-architecture/issues/README.md](../issues/README.md)。
