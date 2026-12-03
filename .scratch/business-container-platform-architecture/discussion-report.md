# 架构讨论总结报告：协枢演进为极简稳态、零框架薄内核的业务容器平台

- **讨论日期**：2026-12-03
- **代码基线**：`main` @ `4e47a54`（全仓实查 176 构件、14 前端包、15 `bin/`、8 引擎文件、22 张 SQLite 表与多进程并发实态）
- **主题草稿包**：[spec.md](spec.md) · [design.md](design.md) · [工单切片总览](issues/README.md)
- **正式仓库草案**：[ADR-0001](drafts/adr-0001-thin-kernel-event-bus-spi.md) · [架构设计详述](drafts/design-thin-kernel-event-bus-spi.md)

---

## 一、七步演进脉络（从探索到两轮深度体检定稿）

| 阶段 | 讨论焦点 | 关键发现与突破 | 对应产物 |
|---|---|---|---|
| **1. 视图破局** | 超长纵向流程图看不清实体生命周期 | 改为**阶段 × 10 对象「生命周期矩阵」**，分清“容器复用、候选换代”。 | [对象生命周期矩阵 HTML](blueprints/2026-12-03_07-00-00_对象生命周期矩阵与情形透视.html) |
| **2. 全仓盘点** | 摸清全部 176 构件与 22 张表 | 定位 `project-store`、`flow-plugins`、`project-injection`、`communication`、`auto-workflow` 5 处耦合热点。 | [全项目构件全景 HTML](blueprints/2026-12-03_08-00-00_全项目构件全景与解耦蓝图.html) |
| **3. 核/总线分离** | 明确薄内核与 Autoloop 事件协作总线边界 | 衔接 `#203` `wake_outbox`，4328 退化为 HTTP 接入端之一。 | [蓝图 v1](blueprints/2026-12-03_10-10-00_薄内核与事件协作总线SPI蓝图.html) |
| **4. 容器化与归属收敛** | 对标 `dsh-tunnel-view` 与 DSH 规范，质疑 L2 共享是否合理 | 收敛为 L1 全局共享池 vs L2 容器私有配置 + 只读预设拷贝；补全实体拓扑与实例数量推演。 | [蓝图 v2–v6](blueprints/2026-12-03_12-20-00_协枢平台架构蓝图v6_全量视图与实例数量关系.html) |
| **5. 第一轮红队复审** | 对照 `auto-workflow.ts` / `project-store.mjs` / Hook 100ms 超时与 14 前端包逐项排雷 | 落地 6 项修正：放弃通用 DAG 解释器、确立 4330 单一控制守护进程 + 4328 无状态代理 + WAL/禁 `transactionAsync` + 显式双库、零框架纯 ESM 内核、护栏拆安装面/策略面、两阶段 `draining → Fail-Closed → tombstone`、保留独立 `src/engine/` 与 14 前端包 + 外部端风险分级与乐观锁（定案 Q1/Q2/Q4）。 | [蓝图 v7](blueprints/2026-12-03_12-50-00_协枢平台架构蓝图v7_红队收敛务实版.html) |
| **6. 第二轮解耦与收敛体检（定稿）** | 实查 `packages/*/package.json`、`bin/` 与 `src/engine/` 检查剩余隐性横穿与抽象冗余 | **彻底封堵 3 条隐性耦合缝**：① 抽 `@xieshu-v2/daemon-client` 切断 `issue-observer → communication` 横向边，4328 写/控统一走 4330 退役子进程 spawn；② 确立 **4330 内存零可变业务缓存** + 在线 CLI/工单经 4330 写以实时广播 SSE；③ 新交付引擎主动推标准 `BusEvent` 给 4330，**新容器不再复制 3.5s 轮询 `issue-continuation.ts`**。<br>**4 处极致收敛瘦身**：① 7 SPI → **2 内核原语 + 4 组正交 SPI**（统一 `GateProvider` 对齐 `gate-diagnostics`）；② 6 新表 → **3 核心新表**；③ 明确三切面映射（**L0–L4 五层看职责 / 3 物理面看部署 / C0–C4 看静态门禁**）；④ **4330 延迟套 Cordis**（切片 01–06 用 ~100 行纯 ESM `PluginHost`，切片 07 按需套 Cordis 壳）。 | [蓝图 v8 (极简收敛定稿版)](blueprints/2026-12-03_16-00-00_协枢平台架构蓝图v8_极简收敛定稿版.html) + 本定稿包 |

---

## 二、已拍板共识总表（D1–D13 · 解耦性与收敛性触顶稳态）

| 编号 | 共识结论 | 关键意义 |
|---|---|---|
| **D1–D2** | 10 对象生命周期视角 + 薄内核与 Autoloop 事件协作总线分离 | 业务清晰且离线可运行 |
| **D3** | 4328 纯无状态 UI 壳（禁写库）；抽 `@xieshu-v2/daemon-client` 切断 `issue-observer → communication` 横向边，写/控统一走 4330（退役 `project-console` spawn），只读观测器（`experiment-records` / `ci-panorama`）保留无状态直读 | 扫清前端 C3 横向违例，统一前后端通道 |
| **D4–D6** | 1 项目 : N 具名容器；L1 5 类物理资源全局共享 + 护栏物理安装面（仓/用户级）；L2 私有策略同表存于 `business_containers.policy_json`（只读 Preset 代码常量拷贝）并开工快照进 `writer_bindings` | 强隔离、同仓多容器零互踩、20ms Hook 零查表 |
| **D7** | 跨业务容器自动编排暂缓，仅在 L3 预留标准终态 `BusEvent` | 防止范围蔓延 |
| **D8（Q4 定案）** | 不造通用 DAG 解释器；单 PR 保留强一致写-核对引擎核（`ManagedPrDeliveryWorkflow`）+ 统一 **`GateProvider`** 管线（按 `timing` 分段对齐 `gate-diagnostics`），老 `autoSinglePr` 冻结重放 | 守住单写者与 5 处写-核对协议，一次性清零 26 处 `patched()` |
| **D9** | 删除走两阶段 `active → draining → Fail-Closed → tombstone`；`StoreKernel` 禁 `transactionAsync` + 开 WAL；显式守护双 SQLite 库边界；仅新增 **3 张核心表**（`resource_instances` / `business_containers` / `lifecycle_tombstones`） | 消 TOCTOU 竞态与 100ms Hook 锁超时，表数砍半 |
| **D10（Q1 定案）** | 零框架纯 ESM 内核 + 零依赖 `@xieshu-v2/contracts`（不含 Workflow）；独立保留 `src/engine/`、既有 14 前端包与 ~20ms Hook 轻脚本 | 零无效前端合包返工，离线单测极速无框架负担 |
| **D11（Q2 定案）** | 外部渠道风险分级白名单 + 签名映射 + 已授权多端 `(decisionId, expectedVersion, operationKey)` 乐观锁先到先得幂等收敛 | 补齐 IM 安全闭环，淘汰二元 `workbench-control` 开关 |
| **D12** | **4330 内存零可变业务缓存** + 在线写经 4330 回环 API 实时推 SSE；新交付引擎主动推 `BusEvent` 给 4330，**新容器不再复制 3.5s 轮询 `issue-continuation.ts`** | 彻底消除缓存漂移、SSE 漏推与监控双脑 |
| **D13** | 保留 **L0–L4 五层架构主视角**并清晰映射到 **3 物理面**与 **C0–C4 门禁**；内部抽象收敛为 **2 内核原语 + 4 组正交 SPI**；**4330 延迟套 Cordis**（切片 01–06 用 ~100 行纯 ESM `PluginHost`，切片 07 按需外挂 Cordis 壳） | 职责直观、概念极简，前 6 切片零框架阻力，100% 保留 DSH 扩展口 |

---

## 三、仅余 1 项开工前待确认开关（Q1 / Q2 / Q4 已全部定案）

- **Q3（切片 04 前）**：面向人类多端（Web SSE / 飞书卡片）的出站推送，复用 `wake_outbox` 的通道类型字段，还是单建 `channel_outbox` 表隔离 Agent 唤醒 SLA？（推荐单建 `channel_outbox`。）

---

## 四、全部本地 `main` 产物索引

| 类型 | 文件路径 | 说明 |
|---|---|---|
| 主题草稿主入口 | `.scratch/business-container-platform-architecture/spec.md` | 极简收敛定稿版目标、边界、正反例、D1–D13 与 Q3 |
| 详细架构方案 | `.scratch/business-container-platform-architecture/design.md` | 3 物理面 × C0–C4、2 原语 + 4 正交 SPI、3 核心新表、3 缝封堵 |
| 工单切片包 | `.scratch/business-container-platform-architecture/issues/{README,01..07}.md` | 7 张极简低风险、带精确可机检 AC 的实施票 |
| 讨论总结报告 | `.scratch/business-container-platform-architecture/discussion-report.md` | 本文件 |
| 正式 ADR（草案） | `.scratch/business-container-platform-architecture/drafts/adr-0001-thin-kernel-event-bus-spi.md` | 极简收敛定稿版 MADR |
| 仓库设计详述 | `.scratch/business-container-platform-architecture/drafts/design-thin-kernel-event-bus-spi.md` | 沉淀于 `docs/explanation/design/` 的长期架构详述 |
| 交互式 HTML 蓝图（10 份） | `.scratch/business-container-platform-architecture/blueprints/2026-12-03_*.html` | 生命周期矩阵、176 构件全景、蓝图 v1–v7、**极简收敛定稿版蓝图 v8（最新）** |
