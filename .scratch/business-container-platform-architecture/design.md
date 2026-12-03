# 方案设计：L0–L4 五层架构、三层领域身份与零框架薄内核（双人盲测融合终版）

- **对应主题**：`business-container-platform-architecture`（[spec.md](spec.md)）
- **代码基线**：`main` @ `4449faf`（`#203` 统一唤醒网关 `wake-gateway.mjs` / `wake-outbox.mjs` / `controller-wake-client.mjs` 已合入）
- **ADR 与长文档草案**：[adr-0001-thin-kernel-event-bus-spi.md](drafts/adr-0001-thin-kernel-event-bus-spi.md) · [design-thin-kernel-event-bus-spi.md](drafts/design-thin-kernel-event-bus-spi.md)
- **最终交互蓝图**：[协枢平台架构蓝图 v9（双人盲测融合终版）](blueprints/2026-12-03_20-00-00_协枢平台架构蓝图v9_双人盲测融合终版.html)
- **前置参考**：[三层职责和迁移边界](../../docs/reference/architecture.md) · [DSH 插件约定](../../docs/reference/dsh-plugins.md) · [门禁诊断](../../docs/explanation/design/gate-diagnostics.md)

---

## 1. 总体架构：L0–L4 五层主视角 × OS 进程信任边界 × C0–C4 静态门禁

业务职责保持最直观的 **L4 → L0 五层结构**，同时叠加清晰不可穿透的 **OS 进程与信任隔离边界**（尤其确立：**4330 永远保持零框架纯 ESM，绝不在 4330 同进程用 Cordis 加载第三方外部渠道**；外部 IM/Webhook 运行在**独立低权接入进程**）：

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ L4 · 多端接入层（浏览器与外部消息文本均属不可信输入）                          │
│  • [进程 A · 4328 DSH 工作台] 保留 14 既有前端包；拆 createControlPage：       │
│      页面壳→workbench-shell服务端，客户端→C2 daemon-client（切横向边/零凭据） │
│      多端共用写控稳态走 4330（禁自动回退 spawn），只读观测器保持原通道          │
│  • [独立低权接入进程] 第三方 IM/Webhook（验签/防重放/inbox 去重，默认只读留言）│
│  • [原生轻进程 ❌非DSH] 可信本地 CLI（直调同事务用例） / ~20ms Agent&Git Hook  │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 4328/远端固定走受限 API；本地 CLI 直写同库+change_seq
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L3 · Autoloop 事件协作总线层（进程 B · 4330 零框架纯 ESM · 内存零可变缓存）    │
│  [泛化 threads/events + 单调 change_seq 游标 SSE(Last-Event-ID)]              │
│  [独占 Orca 发件 #203 wake_outbox] [独立 channel_outbox(人类后台推送, Q3定案)] │
│  [CardAction 乐观锁 + (operationKey, payloadDigest) 409] [DriveSignal 纯投影] │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ Workflow 跃迁落本地持久事件；claim/finish 持久命令回送原 Run 裁决
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L2 · 三层领域模型、护栏下界与交付引擎核层                                     │
│  • 4330/本地用例：Project → Container(命名配置) → Instance(钉住定义/配置/摘要) │
│    强制护栏 Floor 下界合并(拒取并/许取交/只紧不松)；交付/只读验收/澄清三角色   │
│  • [❌非DSH 独立 V8 沙箱] src/engine/：保留单写者与 5 处写-核对状态机核        │
│    钉住有序门禁清单；只读 evaluate/watch 与副作用 ensure-intent→dispatch-once  │
│    →reconcile 严格分离；新容器去 3.5s 常态轮询，保留原 Run 终局裁决权          │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ resource_bindings 外部引用 + draining→Fail-Closed 删前栅栏
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L1 · 共享物理资源与护栏安装面层                                               │
│  [Git/Orca/Temporal/GitHub/DB 外部引用] + [源仓独立 writer-claims.sqlite(rollback)]│
│  [L1 共享护栏安装面：按 git common dir & 用户配置记需求者集合与指纹，保全原钩] │
└──────────────────────────────────────┬───────────────────────────────────────┘
                                       │ 先按 platform/business/adapters 目录组织，按需升包
┌──────────────────────────────────────▼───────────────────────────────────────┐
│ L0 · 极简微内核底座（零框架纯 ESM · 彻底不引入后端 Cordis）                    │
│  [短同步 BEGIN IMMEDIATE 事务底座(修 injection/approval)] [复合 FK RESTRICT]   │
│  [draining → 事务外核验 → 同代际短事务复核 → tombstone] [C0–C4 默认拒绝门禁]  │
└──────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. 核心领域模型：三层强约束身份与护栏 Floor 下界（D4–D6）

```mermaid
erDiagram
  PROJECT ||--o{ CONTAINER : "0..N 命名业务配置(FK RESTRICT)"
  CONTAINER ||--o{ INSTANCE : "0..N 业务运行实例(复合FK RESTRICT)"
  INSTANCE }o--o{ EXTERNAL_ISSUE_PR : "外部关联(同Issue可建多实例)"
  INSTANCE ||--o{ RESOURCE_BINDING : "引用共享资源(RESTRICT)"
  INSTANCE ||--o{ THREAD_EVENT : "单调sequence + 跨线程change_seq"
  INSTANCE ||--o{ COMMAND_RECEIPT : "operationKey + payloadDigest(409)"
  PROJECT ||--o{ GUARD_INSTALL_DEMANDER : "L1 共享安装面(git common dir/用户级)"
```

### 2.1 三层身份根治主键撞车（修复 `project.mjs` 与 `communication.mjs:65`）
- **`Project`**：以稳定 `project_id` 登记一个主仓库（初期保持仓库唯一），**剥离单 PR 专有的 `workflow / job / allowedPaths` 必填项**（下放至单 PR 容器配置）。
- **`Container`**：该类业务在项目内的命名配置（`0..N`，默认每类型 1 份，可按环境显式新增），复合外键 `RESTRICT` 指向 `Project`。
- **`Instance`**：每次立项/任务的业务运行实例（`0..N`），复合外键 `RESTRICT` 指向 `(project_id, container_id)`，**创建瞬间钉住定义版本、生效配置、合并后护栏策略与资源绑定摘要**；Issue / PR 仅为外部关联，**同一 Issue 可同时创建「受管交付实例」与「只读验收实例」且各自独立线程、零撞键**；活动实例至多 1 个业务写者与 1 个当前主会话绑定。

### 2.2 护栏两级拆面 + Floor 下界合并 + 三类工作树角色
- **L1 共享物理安装面**：按源仓 `git common dir` 与用户/Agent/宿主配置记录可重算的需求者集合；卸载前核对最后使用方、在途实例与安装指纹并**保全用户原有钩子**。
- **强制护栏安全下界（Floor）合并**：按角色和阶段定义平台/项目下界——**拒绝集取并（`∪`）、允许集取交（`∩`）、容器不可自删强制节点**；容器只能收紧规则，运行中变更须经显式受审修订；已识别受管树但策略缺失或损坏时 **Fail-Closed 拒危险写**，真实未受管维持原语义。
- **三类工作树严格分流（不再误把只读验收塞进 `writer_bindings`）**：
  1. **交付 / 切片 / 治理树**：继续使用源仓 `writer-claims.sqlite` 的 `writer_bindings`（现有 `role CHECK`：`delivery | slice | governance`），核验活动 claim + 真实 `gitDir` + 策略摘要；Git 提交不信任自报 session，PreTool/Stop 另验主会话，发布端复验 repo/PR/SHA/权限；
  2. **只读验收树**：独立登记只读 workspace 身份且**严禁获得 writer 能力**；**“无 claim”绝不能等同于“允许写入”**，由 OS/执行器约束文件与凭据写权限（Git Hook 只挡 Git）；
  3. **澄清树**：被 PreTool/Stop 显式跳过且 `clarification save` 须提交主题资料，单列限定主题路径/动作的专用角色。

### 2.3 两阶段删前栅栏（`draining → Fail-Closed → tombstone`）
- `RESTRICT` 保护本地物理删；关闭/删除容器或资源时，先在短事务内原子置 **`draining`（带代际版本）** 封住新准入与迟到预留；事务外异步核对 Temporal 在途 Run、未明操作、源仓 `writer-claims` 与待发/待认领；全部结清后再在短事务复核相同时代并确认先前预留已清，转入 `tombstone` 归档（断连或未结清一律保持 `draining`，绝不回收共享底层仓库、队列、会话或数据库）。

---

## 3. 核心抽象、SQLite 并发模型与 `change_seq` SSE（D9、D10、D12、D14）

### 3.1 最小正交抽象面（后端先按目录模块化，按需再升包）
后端代码先按目录组织：`platform/{contracts,application,sqlite}`、`business/{single-pr,acceptance,slices,governance}`、`adapters/{temporal,orca,github,channels}`，仅在需独立发布或 DSH 宿主装配时才升 workspace 包：
1. **`Definition`（业务定义）**：发行版携带的带版本代码，声明类型、版本、能力、入口、适用节点及护栏下界；
2. **`execute(command, principal, scope, expectedVersion, operationKey)`**：唯一推进领域状态的业务命令入口（事件是已提交事实，不靠事件倒推状态）；
3. **`query(scope, cursor)`**：按权限范围与游标分页的只读查询与投影；
4. **外写适配器 `perform / resume-by-key`**：事务外调用前先持久化意图，崩溃沿原操作键、原 Run/候选回查，不可证实则挂待核，租约到期亦不重发。

### 3.2 SQLite 规范化底盘、两处事务修复与 WAL 审慎策略
- **立即修复两处长事务/中间态缺陷**：
  - [project-injection.mjs:329](../../src/control/project-injection.mjs#L320-L355)：拆分计划预留与事务外逐项执行，消灭 `BEGIN IMMEDIATE` 内 `await` 外部注入；
  - [issue-approval.mjs:31,79](../../src/control/issue-approval.mjs#L25-L90)：合并定稿决定与原绑定会话确认至同一短同步事务（仅在原绑定会话满足条件时联动）。
- **硬底座规范化 vs JSON 合理界限**：
  - **独立表 + 复合 FK `RESTRICT` + `UNIQUE`**：`projects`、`containers`、`instances`、`resource_bindings`、`threads`、`events`、`command_receipts`（幂等键按实例+主体唯一并比对 `payloadDigest`：同载荷返原回执，异载荷报 **409 冲突**）、`wake_outbox`（`#203` 专管 Orca 主会话）、`channel_outbox`（Q3 定案：专管飞书等后台人类送达）、`lifecycle_tombstones`；每个连接开启 `PRAGMA foreign_keys = ON`，旧库先回填校验再强制。
  - **版本化 JSON + 摘要**：策略内容、节点参数、证据详情、冻结合并快照（需独立审计/复用时再建 `policy_revisions`）。
- **审慎对待 WAL（遵循 SQLite 官方只读 WAL 约束）**：
  - **源仓 `writer-claims.sqlite` 保留 rollback 模式**（规避 SQLite 3.22+ 只读 WAL 连接必须双 sidecar `-wal/-shm` 可读或目录可建、末连接退出删 sidecar 的权限雷；活库绝不用 `immutable=1`，绝不手造空 shm 或提升受管进程目录写权）；
  - **`registry.sqlite` 先缩短长事务，按只读目录、首开、末连接退出、真实 Hook UID、崩溃恢复与锁竞争实测矩阵后再决定是否切 WAL**；同步实测 Hook 含冷启动与锁竞争的 `p50/p95/p99`（以证据校验 `20ms` 预算）。

### 3.3 取消 CLI 在线/离线双路径：同用例直写 + `change_seq` 游标 SSE
- **可信本地 CLI 与控制进程执行同一短同步事务用例、直接写固定登记库**（消灭在线/离线代理切换的服务发现与旁路权限风险）；远端与 4328 工作台固定只走 4330 API（绝不自动降级 spawn）；Orca 发件仍由 4330 独占。
- 每个影响订阅读模型的本地变更**同事务写入可回读事件**（单线程沿用 `sequence`，跨线程流加独立单调 `change_seq`）；**4330 内存零可变业务缓存**，权威是 SQLite 已提交行/事件，按 `change_seq` 游标短查提供 `Last-Event-ID` SSE 重连补读（越过保留期返回授权快照 + 同读快照水位再续）。

---

## 4. 交付引擎、分离式门禁 SPI 与续办闭环（D8、D11、D13、D14）

### 4.1 交付引擎与分离式门禁（严禁把副作用派审塞进可重试大 Activity）
- 新交付 Workflow 输入（或已记录 Activity 结果）**钉住有序门禁清单 `(timing, id, implementationVersion, paramsDigest)`**，保留旧版本实现与存量 `autoSinglePr` 历史重放；
- 严格区分两类门禁执行原语：
  - **只读评估 `evaluate`**：纯只读，结果携带 `repo / PR / 分支 / 完整候选 SHA / baseSha / 策略 / 证据标识与有效期`（目标变化即失效，发布前由权威适配器复核）；长等走可取消的只读 `watch / heartbeat` 或持久事件；
  - **带副作用门禁（如独立审查派工 / 外部扫描）**：显式走 **`ensure-intent → dispatch-once → reconcile(originalKey)`**（键含 `实例/阶段/provider/目标/证据轮次` 且复用原委托，Workflow 保有单写权，杜绝 A 成功 B 失败重试引发重复派审）；
- 除 4 种业务裁决（`pass | wait | reject-to-author | block-for-human`）外，**证据读取失败与外写回执不明必须单列显式可核对态**，绝不误判为拒稿或放行。

### 4.2 去 3.5s 轮询双脑 + 保留原 Run 终局裁决
- 新容器**取消每 Run 3.5s 常态轮询**；
- Workflow 状态跃迁生成稳定 `(stream, epoch, sequence)`，Activity 优先提交到控制端本地持久事件/转发意图，成功才推进发布游标（**4330 宕机不阻塞普通业务步也不丢事件**）；
- 4330 在事务内更新派生驱动态、消费游标及 `wake_outbox`；
- **影响交付进度的 `claim/finish` 仍由原 Workflow Run 终局裁决**：4330 以持久命令 + 稳定 Update ID 回送原 Workflow，原 Run 审核原会话、原 claim key 与实际结果事件序号后确认（绝不把 gateway `delivered` 或按钮点击当办结）；
- CI / Orca 邮件等无推送源由**单一按来源采集器 + 低频补漏**负责，旧 Run 维持原语义，新旧订阅按实例引擎版本互斥。

### 4.3 4328 边界与独立低权外部 IM 接入
- **4328 前端拆分**：将 `createControlPage` 的静态资源与导航壳下沉至 `workbench-shell` 服务端子入口，新增 C2 普通库 `@xieshu-v2/daemon-client`（固定 origin、凭据绑定、`redirect: 'error'`、超时与类型化能力函数），切断 `issue-observer/src/index.mjs:2 → communication/control-page` 横向依赖；浏览器产物严禁打入凭据读取逻辑。
- **独立低权外部 IM/Webhook 接入进程**：独立于 4330 运行，实施签名时窗、防重放、`(source, tenant, externalMessageId)` inbox 去重、外部主体映射、服务器绑定目标；默认只读/留言，高危审批须显式授权并绑定精确目标（合并始终匹配 repo + PR + 完整 SHA）；**后台卡片推送走独立 `channel_outbox`**（唯一键含渠道/租户/目标/事件/呈现版本，保存供应商消息键并沿原键核对，严格区分 `已送达 ≠ 已读 ≠ 已认领 ≠ 业务批准`）。

---

## 5. C0–C4 默认拒绝静态门禁与 6 张融合切片依赖图

在 `.dependency-cruiser.cjs` 落地默认拒绝白名单：业务禁跨业务深导入；契约与纯规则禁 IO/DSH/Temporal 客户端；Workflow 仅到确定性模块与 Workflow SDK；Hook 传递闭包仅允许审过的本地依赖；UI 只能到只读投影或能力客户端且浏览器产物零凭据；运行时禁止从受管项目路径加载插件代码。

```mermaid
flowchart LR
  S01["01 拆前端横向边 + C0-C4 +<br/>固化重放/16场景/Hook延迟基线"] --> S02["02 三层身份 + FK RESTRICT +<br/>draining栅栏 + 同Issue双业务"]
  S02 --> S03["03 修两处长事务 + 载荷幂等 +<br/>change_seq SSE + 首条A路由"]
  S03 --> S04["04 只读验收第二业务 + Floor下界 +<br/>共享安装面 + 实测按库决WAL"]
  S04 --> S05["05 新交付核跃迁发布 + 去3.5s轮询 +<br/>只读/副作用门禁严格分离"]
  S03 --> S06["06 (按需)独立低权IM进程 +<br/>channel_outbox 先只读留言"]
  S04 --> S06
```

6 张最终实施切片详单见 [issues/README.md](issues/README.md)。
