# ADR-0001：采用零框架薄内核、事件协作总线与极简正交插件 SPI 架构

- **状态**：Proposed（定稿草案 · 历经两轮红队与解耦/收敛体检：D1–D13 全部收敛定案，仅余 Q3 待切片 04 前确认）
- **日期**：2026-12-03
- **基线提交**：`4e47a54`（`main`）
- **关联详述设计**：[零框架薄内核、事件协作总线与极简 SPI 设计](design-thin-kernel-event-bus-spi.md)
- **主题草稿与工单切片**：[spec.md](../spec.md) · [design.md](../design.md) · [7 张工单切片](../issues/README.md) · [讨论总结报告](../discussion-report.md)
- **配套交互蓝图**：
  - [协枢平台架构蓝图 v8：极简收敛定稿版（最新）](../blueprints/2026-12-03_16-00-00_协枢平台架构蓝图v8_极简收敛定稿版.html)
  - [协枢平台架构蓝图 v7：红队收敛务实版](../blueprints/2026-12-03_12-50-00_协枢平台架构蓝图v7_红队收敛务实版.html)
  - [协枢平台架构蓝图 v6：全量 7 视图（含五层架构与实例数量关系）](../blueprints/2026-12-03_12-20-00_协枢平台架构蓝图v6_全量视图与实例数量关系.html)
  - [协枢平台架构蓝图 v5：实体关系拓扑与 DSH 插件化](../blueprints/2026-12-03_11-55-00_协枢平台架构蓝图v5_实体关系拓扑与DSH插件化.html)
  - [全项目构件全景与解耦蓝图](../blueprints/2026-12-03_08-00-00_全项目构件全景与解耦蓝图.html)
  - [对象生命周期矩阵与情形透视](../blueprints/2026-12-03_07-00-00_对象生命周期矩阵与情形透视.html)
- **参考与前置约束**：[三层职责和迁移边界](../../../docs/reference/architecture.md) · [DSH 插件开发架构](../../../docs/reference/dsh-plugins.md) · [门禁诊断 Provider 模式](../../../docs/explanation/design/gate-diagnostics.md) · [#203 统一唤醒网关](../../unified-wake-gateway/spec.md) · DSH 官方规范（`dsh-build/docs`）· 姐妹仓 `dsh-tunnel-view` ADR-0003 / ADR-0004

> 说明：本 ADR 记录目标演进架构的最终收敛决策与边界。当前代码已生效的职责与约束仍以 [architecture.md](../../../docs/reference/architecture.md) 为准，待各切片实施验收后再同步更新现行参考文档。

---

## 一、背景与问题

在基线 `4e47a54` 对全仓 **176 个源码与配置构件**、**14 个 `packages/*`**、**15 个 `bin/*`**、**8 个 `src/engine/*`** 及 **22 张 SQLite 表**实查后，发现六大结构性痛点：

1. **流程开关与护栏硬编码分散**：[flow-plugins.mjs](../../../src/control/flow-plugins.mjs)（16.1 KB）硬编码 10 个插件与业务特判；[project-injection.mjs](../../../src/control/project-injection.mjs)（19.4 KB）集中硬编码注入清单；底层资源未统一治理。
2. **22 张 SQLite 表上帝对象与并发锁雷**：[project-store.mjs](../../../src/control/project-store.mjs)（18.9 KB）单对象读写全表；全仓未开 `PRAGMA journal_mode = WAL` 且存在持写锁 `await` 的 `transactionAsync`，直接威胁 `stop-guard-hook`（100ms）与 `pretool-guard-hook`（200ms）。
3. **4328 前端 4 套割裂通道 + 横向包违例**：现有 14 个前端包存在 4 种不同后端通道（调 4330 HTTP、经 `project-console` spawn CLI、自写 spawn CLI、直连 Temporal/gh），且 `issue-observer` 直接横向依赖 `@xieshu-v2/communication`。
4. **跨界协作胶水、双脑监控与交付引擎膨胀**：
   - [communication.mjs](../../../src/control/communication.mjs)（36.7 KB）与 [main-agent-drive.mjs](../../../src/domain/main-agent-drive.mjs) 硬编码具体业务；二元 `workbench-control` 开关无法支撑 4328 + CLI + 外部 IM 共存与分级安全；
   - [issue-continuation.ts](../../../src/engine/issue-continuation.ts)（13.3 KB）3.5s 轮询与 4330 后台轮询形成主会话监控双脑；
   - [auto-workflow.ts](../../../src/engine/auto-workflow.ts)（1004 行 / 52.6 KB）累积 **26 处 `patched(...)`**。
5. **缺少横向架构门禁**：[.dependency-cruiser.cjs](../../../.dependency-cruiser.cjs) 仅守纵向分层，未守 `src/control/` 内部横向穿透与 4328 写边界。
6. **平台与单 PR 流程混同**：只读验收、双切片、文档治理及未来部署验收/巡检缺少统一的具名业务容器承载模型。

---

## 二、不可违背的约束（硬红线）

1. **单写者与写-核对协议**：同一任务只由一个 Temporal Workflow 控制写入；外部写 Activity 禁自动重试（`maximumAttempts: 1`），回执不明沿原操作键只读核对。
2. **Temporal 重放兼容**：存量 `autoSinglePr` / `issueTaskIntake` 历史冻结保留重放直至排空，新版本按代际切换。
3. **纯同步 SQLite 事务与显式双库边界**：`registry.sqlite` 严禁在写锁内 `await`（封杀 `transactionAsync`）并推进 WAL；控制树 `registry.sqlite` 与源仓公共目录 `writer-claims.sqlite` 物理跨库，**不假装单库事务**，延续「意图先行 + 幂等回读核对」。
4. **零框架离线可运行**：`npm run task` 与 16 场景 `npm run experiment` 在 4328/4330 未启动时直接裸调零框架纯 ESM 内核，零框架启动/teardown 开销。
5. **4328 信任隔离与 4330 零可变缓存**：4328 严禁直开写 SQLite 或导入写控制实现；4330 内存严禁缓存可变业务状态（所有可变态以 `registry.sqlite` 为唯一真相），在线写操作经 4330 回环 API 统一落盘并实时广播 SSE。

---

## 三、架构收敛决定（L0–L4 五层主视角 × 3 物理面 × C0–C4 · 2 原语 4 SPI · 3 新表）

摒弃高风险通用 DAG 解释器、前端 14 包大合并及过早全栈绑定 Cordis 的重型方案，收敛为极简、正交、零冗余的目标架构；**L0–L4 五层架构仍是核心业务职责视图**，与“3 个物理运行面”“C0–C4 静态门禁”构成同一套架构的三个互补切面：

### 3.1 统一三切面映射（逻辑五层 × 物理三面 × 静态门禁）

| 逻辑五层（看业务职责主视角） | 对应的原语 / 正交 SPI | 物理落点（跑在哪个进程） | 静态门禁层（CI 机检） |
|---|---|---|---|
| **L4 · 多端接入层** | `BusParticipant` 中的 `ChannelAdapter`（分级白名单） | **4328 无状态 UI 壳**（保留 14 前端包 + 共享 `@xieshu-v2/daemon-client` 切横向边、退役 spawn；只读观测器保持直读）；**4330**（外部渠道包）；**独立轻进程**（CLI / ~20ms Hook） | C2（`daemon-client`）/ C3（各端实现） |
| **L3 · Autoloop 事件协作总线** | `BusParticipant`（`CardAction` 乐观锁先到先得 + `DriveSignal` 纯聚合 + `#203 wake_outbox`） | **4330 唯一常驻控制守护进程**（内存零可变业务缓存；在线 CLI/工单写经回环 API 落盘并实时推 SSE） | C2（总线核）/ C3（各业务回调） |
| **L2 · 具名业务容器、门禁策略与引擎核** | `ContainerDefinition`（单表 `business_containers.policy_json` + 代码常量 Preset）+ `GateProvider` 策略与按 SHA 管线 | 策略管理在 **4330**；交付核在独立 **`src/engine/` V8 沙箱**（保留 5 处写-核对状态机，跃迁主动推 `BusEvent` 终结新容器 3.5s 轮询双脑） | C3（容器、门禁与独立引擎，严禁横向互引） |
| **L1 · 薄内核共享资源与物理安装面** | `ResourceProvider`（5 类全局共享物理资源池，离线直换 Mock）+ `GateProvider` **L1 护栏物理安装面（仓级/用户级防互踩）** | **4330** 共享池（离线直调纯 ESM Mock）+ 源仓物理跨库 `writer-claims.sqlite` | C3（资源插件实现） |
| **L0 · 极简微内核底座** | **2 个内核基础原语**：`StoreKernel`（WAL 纯同步禁 async 锁 + 3 核心新表）+ `LifecycleDrainEngine`（`draining → Fail-Closed → tombstone`） | **4330** 纯 ESM `PluginHost`（切片 01–06 启动 `<50ms`，**切片 07 按需外挂 30 行 Cordis 壳**）；离线 CLI/16 场景直接裸调 | C0/C1（零依赖 `contracts`，不含 Workflow）/ C2（内核原语） |

### 3.2 「2 个内核原语 + 4 组正交 SPI」（取代冗杂 7 SPI）

| 分类 | 名称 | 核心职责与解耦意义 |
|---|---|---|
| **内核原语 1** | `StoreKernel` | WAL 纯同步 `withTx`（禁 `transactionAsync`）+ 分域表所有权 + 行级 `revision` 乐观锁（409）；显式守护 `registry.sqlite` 与源仓 `writer-claims.sqlite` 双库边界 |
| **内核原语 2** | `LifecycleDrainEngine` | 统一两阶段删前状态机：`active → draining`（同步事务立即阻断新开工消 TOCTOU）`→ Fail-Closed 零在途核验`（Temporal 不可达拒绝删）`→ tombstone` 幂等续清；消费方仅注册轻回调 `findRefs(ro, target)` |
| **正交 SPI-1** | `ResourceProvider` | 5 类 L1 全局共享物理资源池（Git 仓库 / Orca 与写权 / Temporal / GitHub / 仓储，离线直换 Mock）+ **护栏 L1 物理安装面（仓级 Git Hook / 用户级 Agent Hook 按引用计数装卸，同仓多容器互不踩踏）** |
| **正交 SPI-2** | `ContainerDefinition` | 受管项目 1:N 具名业务容器（受管代码交付 / 只读验收 / 双切片 / 文档治理 / 未来巡检·部署）；私有策略存入 `business_containers.policy_json`（同表同 `revision`）；只读预设直接由代码常量导出（零库迁移）；开工冻结策略快照并同步下发 `writer_bindings` |
| **正交 SPI-3** | `GateProvider` | **统一全链路门禁模型**（合并原 `WorkspaceGuardProvider` 与 `CandidateGateProvider`，与 [gate-diagnostics.md](../../../docs/explanation/design/gate-diagnostics.md) 术语 100% 对齐），按 `timing: 'pre-tool' \| 'pre-commit' \| 'pre-publish' \| 'pre-merge'` 分段：覆盖诊断、隔离冒烟、护栏策略映射与按 SHA 4 态发布前卡点（`pass \| wait \| reject-to-author \| block-for-human`） |
| **正交 SPI-4** | `BusParticipant` | Autoloop 事件协作三件套：`ChannelAdapter`（动作风险分级白名单 + 外部用户签名映射）、`CardActionProvider`（纯同步事务 + `(decisionId, expectedVersion, operationKey)` 乐观锁先到先得，定案 Q2）、`DriveSignalProvider`（纯信号聚合） |

### 3.3 仅新增「3 张核心表」（既有 22 表 100% 原位兼容）

砍掉冗余的 `container_policy_configs`（1:1 并入 `business_containers.policy_json`）、`flow_presets`（改代码常量只读导出）与 `plugin_registry_meta`（复用既有 `flow_plugins`），最终仅新增 **3 张表**（均带 `revision`）：
1. `resource_instances`（L1 共享物理资源实例与 `active | draining | tombstone` 状态）
2. `business_containers`（项目 1:N 具名容器实例 + 私有 `policy_json` + `generation` + `revision`）
3. `lifecycle_tombstones`（两阶段删前墓碑与崩溃幂等续清账本）
> 另加 `#203` 既有的 `wake_outbox`（以及仅余待决 `Q3` 的可选 `channel_outbox`）。

---

## 四、影响与权衡

- **解耦彻底无隐性横穿**：切清了 4328 横向包依赖、4 套割裂前端通道、CLI/工单直写导致的缓存/SSE 漂移、以及 `issue-continuation.ts` 双脑监控。
- **收敛到极简稳态**：2 内核原语 + 4 正交 SPI + 3 张新表 + 3 物理面 + 4330 延迟套 Cordis，前 6 张切片零框架阻力，100% 保留切片 07 接 DSH 外部扩展包的能力。
- **远期优化备忘**：现行 `1 Issue = 1 systemd OS 进程` 在高并发下内存随任务数线性增长（~150 MB/工单），架构稳定后可按需演进为按仓/全局共享常驻 Worker 池。

---

## 五、已定案决策与仅余开放项（Q1 / Q2 / Q4 已全部定案）

- **~~Q1~~（已定案 · D10 & D13）**：零框架纯 ESM 内核 + 后端新拆 `contracts`（零依赖，不含 Workflow）/`kernel`/`runtime` + 共享前端库 `daemon-client`；独立保留 `src/engine/` 与既有 14 前端包；4330 切片 01–06 用 ~100 行纯 ESM `PluginHost`，切片 07 按需套 Cordis 壳。
- **~~Q2~~（已定案 · D11）**：外部渠道风险分级白名单 + 已授权多端按 `(decisionId, expectedVersion, operationKey)` 乐观锁先到先得幂等收敛。
- **Q3（唯一待确认，切片 04 前）**：面向人类多端（Web SSE / 飞书卡片）的出站推送，复用 `wake_outbox` 的通道类型字段，还是单设独立 `channel_outbox` 表避免与 Agent 唤醒 SLA（`claim-overdue`）耦合？（倾向单设 `channel_outbox`。）
- **~~Q4~~（已定案 · D8 & D12）**：不造通用 DAG 解释器；老 `autoSinglePr` 冻结重放至排空，新容器走 `ManagedPrDeliveryWorkflow` 引擎核 + `GateProvider` 管线，并在状态跃迁时主动推标准 `BusEvent` 给 4330（新容器不再复制 3.5s 轮询的 `issue-continuation.ts`）。
