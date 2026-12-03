# 工单切片总览：协枢平台化架构演进（极简收敛定稿版）

- **所属主题**：[spec.md](../spec.md) · [design.md](../design.md) · [discussion-report.md](../discussion-report.md)
- **切分原则**：
  1. 严格围绕 **2 内核原语 + 4 组正交 SPI + 3 核心新表 + 3 物理面** 落地，彻底扫清前端横向边、跨进程缓存漂移与监控双脑；
  2. **切片 01–06 后端零 Cordis 阻力**（4330 使用 ~100 行纯 ESM `PluginHost`），切片 07 接第三方 DSH bundle 时再按需外挂 30 行 Cordis 壳；
  3. 前 5 张切片零破坏既有 Workflow 重放，每张切片可独立验收合入 `main`。

| 切片 | 标题 | 前置依赖 | 预计风险 | 关键交付物 |
|---|---|---|---|---|
| [01](01-microkernel-store-and-c0-c4-gates.md) | 零依赖 `contracts`、WAL 纯同步 `StoreKernel` 与 C0–C4 门禁 | 无 | 低 | `@xieshu-v2/contracts`（不含 Workflow）、纯同步 WAL `StoreKernel`（禁 `transactionAsync`）、`revision` 锁、C0–C4 门禁 |
| [02](02-l1-resource-plugins-and-reference-guards.md) | 零框架 `ResourceProvider` 与 `LifecycleDrainEngine` 原语 | `01` | 低–中 | `resource_instances` + `lifecycle_tombstones` + 5 类纯 ESM 资源池 + `active → draining → Fail-Closed → tombstone` |
| [03](03-workspace-aspect-plugins-and-plugin-manager.md) | 统一 `GateProvider`（拆安装/策略面）与四 Tab 管理页 | `01`, `02` | 中 | 按 `timing` 统一 `GateProvider`（L1 安装面 vs L2 `writer_bindings` 策略面）+ `flow-plugins` 渐进升级四 Tab 管理页 |
| [04](04-autoloop-event-bus-and-multi-channel-spi.md) | 4330 纯 ESM `PluginHost` 总线、`daemon-client` 切横向边与分级鉴权 | `01`, `#203` | 中 | 4330 零可变缓存 + 在线回环写 + `daemon-client` 切断 `issue-observer→communication` 横向边 + `BusParticipant` 分级与乐观锁 |
| [05](05-business-container-and-typed-port-composition.md) | `ContainerDefinition`、单表 `business_containers` 与墓碑清理 | `02`, `03`, `04` | 中 | `business_containers`（内置 `policy_json`）+ 代码常量 Preset 拷贝 + 策略合规校验 + 现行 A–Q 收编 |
| [06](06-compiled-plan-runner-and-delivery-gates.md) | `ManagedPrDeliveryWorkflow` 核、`GateProvider` 管线与消 3.5s 双脑 | `05` | 中–高 | 冻结快照 + 统一 `GateProvider` 按 SHA 管线 + 跃迁主动推 `BusEvent`（新容器退役 3.5s 轮询，老 `autoSinglePr` 冻结重放） |
| [07](07-external-channel-and-new-container-pilot.md) | 架构闭环试点：4330 按需套 Cordis + 分级外部端 + 新业务容器 | `04`, `05`, `06` | 低–中 | 4330 外挂 30 行 Cordis 壳加载 1 个外部 DSH 渠道包（L1 权限）+ 1 个非 PR 新业务容器，零改内核并转正 `ADR-0001` |

## 推荐推进节奏

- **批 1（与 `#203` 并行 · 零框架零 Workflow 风险）**：**切片 01 → 02 → 03**，先拆 22 表、开 WAL 禁异步锁、建两阶段守卫、统一 `GateProvider` 护栏拆面与四 Tab 管理页。
- **批 2（紧接 `#203` 落地）**：**切片 04**（仅需前置拍板 `Q3`），确立 4330 唯一控制守护进程（零可变缓存 + 纯 ESM `PluginHost`），用 `@xieshu-v2/daemon-client` 切清 4328 前端 4 套割裂通道与横向依赖，落地多端分级鉴权与乐观锁先到先得。
- **批 3（业务容器成形、消双脑卸债与终验收）**：**切片 05 → 06 → 07**，补齐最后 1 张核心表 `business_containers`，上线干净写-核对引擎核并消除新容器 3.5s 轮询双脑，最后按需套 Cordis 壳做多端/多线闭环终验收。
