# ADR-0001：采用 L0–L4 五层架构、三层领域身份与零框架薄内核架构（融合终版）

- **状态**：Proposed（双人盲测对撞定稿草案 · D1–D16 全部定案，原 Q1–Q4 全部结案）
- **日期**：2026-12-03
- **代码基线**：`main` @ `4449faf`（`#203` 统一唤醒网关已合入）
- **关联详述**：[设计详述草案](design-thin-kernel-event-bus-spi.md) · [主题 spec.md](../spec.md) · [架构 design.md](../design.md) · [6 张最终切片](../issues/README.md) · [双人对撞讨论报告](../discussion-report.md)
- **最新交互蓝图**：[协枢平台架构蓝图 v9：双人盲测融合终版](../blueprints/2026-12-03_20-00-00_协枢平台架构蓝图v9_双人盲测融合终版.html)
- **参考与前置约束**：[三层职责和迁移边界](../../../docs/reference/architecture.md) · [DSH 插件约定](../../../docs/reference/dsh-plugins.md) · [门禁诊断](../../../docs/explanation/design/gate-diagnostics.md)

> 说明：本 ADR 草案目前随需求澄清主题维护在独立主题工作树，待实施验收后正式迁入 `docs/adr/0001-thin-kernel-event-bus-spi.md` 并转正为 `Accepted`。

---

## 一、背景与源码实查诊断（基线 `4449faf`）

1. **对象身份与单 PR 强耦合**：[src/domain/project.mjs](../../../src/domain/project.mjs) 必填项硬带单 PR 的 `workflow / job / allowedPaths`；[src/domain/communication.mjs:65](../../../src/domain/communication.mjs#L55-L80) 按 `repository + issue` 派生线程、独立任务裸取 `task`，导致同 Issue 承担交付与只读验收时撞线程、跨仓同名 task 撞键。
2. **两处本地长事务与中间态隐患**：[src/control/project-injection.mjs:329](../../../src/control/project-injection.mjs#L320-L355) 在 `BEGIN IMMEDIATE` 写锁内 `await build` 和逐项执行外部文件注入（占住写锁且 SQL 回滚无法撤销已改文件）；[src/control/issue-approval.mjs:31,79](../../../src/control/issue-approval.mjs#L25-L90) 先提交定稿再另开事务确认原会话，存在崩溃中间态。
3. **4328 内部通道割裂与横向依赖**：14 个前端包混用 4330 HTTP、`project-console` 每次 spawn `bin/project.mjs`、自写子进程与直连 Temporal/gh；`packages/issue-observer/src/index.mjs:2` 直接横向依赖 `communication/control-page`。
4. **同进程插件安全红线与 SQLite 尾延迟**：Node/Cordis 同进程无法防第三方外部连接器读取宿主环境变量与凭据；全仓未审慎评估 WAL 只读 sidecar 约束，且 `stop-guard-hook`（100ms）、`pretool-guard-hook`（200ms）、`git-hook-check`（10s）与 Stop 2s HTTP 超时缺乏冷热与锁竞争基线。
5. **交付引擎与监控重叠**：[src/engine/auto-workflow.ts](../../../src/engine/auto-workflow.ts) 累积 26 处 `patched(...)`；`issue-continuation.ts` 每 Run 3.5s 轮询与 4330 后台监控重叠；`flow-plugins.mjs` 的仓级布尔开关会影响同仓不同业务。

---

## 二、核心架构决定（L0–L4 五层主视角 × OS 进程边界 × C0–C4 门禁）

| 逻辑五层 | 核心模型与协议 | OS 进程与信任边界 | 静态门禁（C0–C4） |
|---|---|---|---|
| **L4 · 多端接入层** | 拆 `createControlPage`（页面壳→`workbench-shell`服务端、客户端→C2 `daemon-client`，切横向边/浏览器零凭据）；写控稳态切 4330（禁自动回退 spawn）；`experiment-records`/`ci-panorama` 留原只读通道 | **4328** 无状态 UI（不持管理员通配凭据）；**独立低权接入进程**跑外部 IM/Webhook（验签/防重放/去重，默认只读留言）；**本地轻进程**跑 CLI 与 Hook | C2（`daemon-client`）/ C3（各端，浏览器产物禁凭据） |
| **L3 · Autoloop 事件协作总线** | 泛化事件日志（单线程 `sequence` + 跨线程单调 `change_seq`）；`Last-Event-ID` SSE 游标补读；`#203` `wake_outbox` 专管 Orca 主会话；**独立 `channel_outbox`（Q3 定案）**专管外部 IM 卡片推送；`(operationKey, payloadDigest)` 409 冲突检测 | **4330 唯一零框架纯 ESM 常驻进程**（**彻底不套 Cordis**、内存零可变业务缓存、独占 Orca 发件）；本地可信 CLI 直调同事务用例写固定库并写 `change_seq` | C2（总线核）/ C3（各业务回调） |
| **L2 · 三层领域模型、护栏与引擎核** | **`Project → Container（0..N 命名配置）→ Instance（0..N 业务实例，钉住摘要；Issue/PR 外部关联）`**；强制护栏 **Floor 下界合并（拒并/许交/只紧不松）**；分流交付树/只读验收树（零 writer 能力）/澄清树；交付核钉住有序门禁清单，严格分离**只读 `evaluate/watch`** 与 **副作用 `ensure-intent→dispatch-once→reconcile`**；新容器去 3.5s 轮询，跃迁落持久事件，`claim/finish` 经持久命令+稳定 Update ID 回原 Run 裁决 | 领域用例在 4330/本地 CLI 同进程执行；交付引擎在独立 **`src/engine/` Temporal V8 沙箱**（老 `autoSinglePr` 冻结重放） | C3（业务禁跨业务深导入，Workflow 仅到确定性模块） |
| **L1 · 共享资源与护栏安装面** | 平台存外部资源引用与 `resource_bindings` 行（FK `RESTRICT`）；物理写租约由源仓 `writer-claims.sqlite` 跨容器排他（**保留 rollback 模式**）；L1 护栏安装面按 `git common dir` 与用户配置记需求者集合与指纹，安全卸载保全用户原钩 | 外部适配器在受限执行器/Activity 运行；物理锁驻留源仓公共目录 | C3（适配器实现） |
| **L0 · 极简微内核底座** | 后端先按 `platform/{contracts,application,sqlite}`、`business/*`、`adapters/*` 目录组织，按需升包；短同步 `BEGIN IMMEDIATE`（修 `project-injection.mjs:329` 与 `issue-approval.mjs`）；两阶段 `draining → 事务外核验 → 短事务复核 → tombstone`（失联留 `draining`）；实测只读权限矩阵后再按库决 `registry.sqlite` WAL | 零框架纯 ESM，CLI 与 16 场景试验脱离 4328 独立运行 | C0/C1（纯规则/契约禁 IO/DSH/Temporal）；Hook 闭包仅审过依赖；运行时禁受管项目加载插件代码 |

---

## 三、关键取舍依据（双人盲测对撞核心结论）

1. **为什么 4330 彻底不套 Cordis、外部 IM 走独立低权进程？** Node/Cordis 同进程无法隔离宿主环境变量与凭据文件，第三方或公网连接器进 4330 会直接击穿高权边界；独立低权进程 + 受限入站协议才是真正的安全边界。
2. **为什么取消 CLI 在线/离线双路径，改用本地同用例直写 + `change_seq` 游标 SSE？** 双路径切换会引入服务发现、凭据、超时状态不明与旁路权限风险；统一由可信本地 CLI 与控制进程调同一短同步事务用例写库并同事务记单调 `change_seq`，4330 内存零可变缓存按游标推 SSE，既简单又绝不漂移。
3. **为什么源仓 `writer-claims.sqlite` 保留 rollback、不盲目全仓开 WAL？** SQLite 3.22+ 只读连接打开可变 WAL 要求 `-wal/-shm` 同时存在可读或目录可建，末连接退出会删 sidecar；先缩短长事务并建立冷热与锁竞争基线、实测只读权限矩阵后再仅对 `registry.sqlite` 按需决定 WAL，风险最低。
4. **为什么只读评估与带副作用门禁必须严格分离？** 把派审等有副作用操作与只读评估塞进同一个可重试大 Activity，会在后继失败重试时重复派审；显式 `ensure-intent → dispatch-once → reconcile(originalKey)` + 显式核对态才能守住单写者不重发铁律。
5. **为什么新容器去 3.5s 轮询但保留原 Run 终局裁决？** 去掉常态轮询消灭了双脑与噪音，但 `claim/finish` 必须由原 Workflow Run 核验原会话、原 claim key 与实际结果事件序号，避免把 `delivered` 或一次按钮误判成业务办结。

---

## 四、落地路线（6 张融合切片，全部基于 `4449faf`）

详单见 [issues/README.md](../issues/README.md)：`01 前端解耦+C0-C4+基线` → `02 三层身份+FK RESTRICT+draining` → `03 修两处事务+载荷幂等+change_seq SSE` → `04 只读验收第二业务+Floor/安装面+WAL实测` → `05 新交付核+去3.5s轮询+分离式门禁` → `06（按需）独立低权 IM 连接器 + channel_outbox`。
