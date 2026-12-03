# 渐进式实施路径规划（15 微步 · 步步必测 · 零回归 · 暴露缺陷即报即修）

- **所属主题**：[spec.md](../spec.md) · [design.md](../design.md) · [discussion-report.md](../discussion-report.md) · [切片总览](README.md)
- **基线提交**：`main` @ `4449faf`（`#203` 统一唤醒网关 `wake-gateway.mjs` / `wake-outbox.mjs` / `controller-wake-client.mjs` 已合入）
- **核心目标**：以 **Expand-and-Contract（先加、再验、再切、最后收口）** 方式把 6 张切片拆细为 **1 个只读摸底 + 15 个可随时停靠的微步（Micro-PR）**。每完成一步立即跑对应分级测试，保证**既有功能不被破坏**，同时正视仓库并非完美——**重构过程中暴露出的存量缺陷与设计隐患一律如实报告、分级修复，绝不掩盖或放宽门禁**。

---

## 一、四级验证门禁（每步结束后按级必跑）

| 级别 | 触发时机 | 必跑命令与核验标准 |
|---|---|---|
| **T0 基础红线** | **每步必跑** | `npm run check:architecture` + `npm test`（全量单测，含 `test/replay-history.test.mjs` 全部存量历史重放） |
| **T1 专项验收** | 按改动面触发 | **改 DSH/工作台**：按 `docs/reference/dsh-plugins.md#如何验收` 跑 6 组 `npm run workbench -- --profile ... --dump-config` + host 单测与浏览器零凭据打包审计<br>**改事务/鉴权/Hook**：故障注入、409/403 并发冲突、Hook 冷热/锁竞争 `p50/p95/p99` 与基线对比 |
| **T2 集成回归** | 改控制层/存储/Hook/流程时必跑 | `npm run test:integration`（`auto-workflow`、`idle-watch`、`read-only-acceptance`、`issue-continuation`、`base-drift-recovery`）+ 关联专项集成脚本（`writer-contention.mjs`、`issue-intake.mjs`、`slice-pr-delivery.mjs`） |
| **T3 全量试验** | 改护栏/状态机/交付核时必跑 | **先本地提交候选**，跑 `npm run experiment`（16 场景）+ 验证**停 4328 时 `npm run task` 独立自举** |

---

## 二、渐进实施路线（1 只读摸底 + 15 微步）

### 阶段 0 · 只读摸底与基线留档（零业务代码改动）

| 微步 | 所属切片 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|---|
| **0.1** | 前置（`I1–I4`） | 只读盘点 `test/fixtures/` 重放夹具清单、`createControlPage` 与 `bin/project.mjs` 调用面、`src/domain/project.mjs` / `src/domain/communication.mjs:65` / `src/control/project-injection.mjs:329` / `src/control/issue-approval.mjs:31,79` / `flow-plugins.mjs` 影响面，以及 Hook 测速方案 | 纯只读调查，**零生产代码改动** | 跑一遍 `4449faf` 基线 **T0 + T2 + T3** 留作性能与重放基准 |

### 阶段 1（[切片 01](01-frontend-decoupling-c0-c4-and-baselines.md)）· 4328 拆横向边、C0–C4 门禁与基线安全网（3 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **1.1** | 补齐 7 份既有重放夹具回归覆盖（含 `single-pr-78-events.json`、`idle-poll-before-watch.json`、`awaiting-repair-poll-before-watch.json`、`feedback-closed-before-reconciliation.json`、`pre-publish-review-before-candidate-rediscovery.json` 与 `#203` 两份 `before-wake-gateway.json`）；落地 Hook 冷热/锁竞争 `p50/p95/p99` 与“停 4328 跑 `task`”基线脚本 | 只加测试与观测工具，零业务改动 | **T0** + Hook 基准测量留档 |
| **1.2** | 拆 `createControlPage`：页面壳下沉 `packages/workbench-shell` 服务端子入口，客户端抽入 C2 `@xieshu-v2/daemon-client`（固定 origin、`redirect: 'error'`、浏览器产物零凭据），切断 `packages/issue-observer/src/index.mjs:2` 对 `communication` 的横向依赖 | 4328 对外路由、页面呈现与交互 100% 等价，仅重构内部导入边 | **T0 + T1（DSH 6 组 `--dump-config` + `issue-observer` / `communication-workbench` / `workbench-host` + 浏览器零凭据打包审计）** |
| **1.3** | 在 `.dependency-cruiser.cjs` 与 `scripts/check-architecture.mjs` 落盘 C0–C4 默认拒绝静态门禁与 Hook 传递闭包审计 | 纯检查期护栏，零运行时改动；后续每步自动防回退 | **T0**（含 `test/architecture.test.mjs` 正/反例校验） |

### 阶段 2（[切片 02](02-three-tier-identity-fk-and-drain-guard.md)）· 三层身份、复合 FK `RESTRICT` 与 `draining` 栅栏（3 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **2.1** | 在 `registry.sqlite` 增量新增 `projects(project_id)`、`containers`、`instances`（复合 FK `RESTRICT`）、`resource_bindings`、`lifecycle_tombstones` 与旧键别名索引；实现**可重入幂等回填**，全连接启用 `PRAGMA foreign_keys = ON` | **只增表/索引，不删旧列**；老路径透明读写同一权威记录，旧库零停机平滑升级 | **T0** + 旧库快照重复回填/FK 完整性单测 + `project.test.mjs` / `communication.test.mjs` |
| **2.2** | 剥离 `src/domain/project.mjs` 根级单 PR 必填字段（老配置自动映射为默认单 PR 容器）；改 `src/domain/communication.mjs:65` 新实例按 `(project_id, container_id, instance_id)` 派生线程 | 老项目配置、老 CLI 参数与在途线程凭兼容别名 100% 原样工作；同 Issue 多实例不再撞线程 | **T0 + T2** + 同 Issue 双实例零撞键 & 跨仓同名 `task` 零撞键单测 |
| **2.3** | 落盘 `active → draining → 事务外核验 Temporal/claims/未明操作 → 短事务同代际复核 → tombstone` 停用删除栅栏 | 不触碰在途正常运行逻辑，只为停用/删除路径加 Fail-Closed 保护，不回收共享仓库/队列/DB | **T0** + `test/integration/writer-contention.mjs` + 失联保持 `draining`/迟到预留拦截/墓碑续清故障注入 |

### 阶段 3（[切片 03](03-tx-fixes-idempotent-commands-and-change-seq-sse.md)）· 两处长事务修复、载荷幂等与 `change_seq` SSE（3 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **3.1** | 修复两处真实本地事务缺陷：① `src/control/project-injection.mjs:329` 拆「短事务预留 → 事务外注入 → 短事务核对提交」；② `src/control/issue-approval.mjs:31,79` 合并审批决定与 `confirmConversation` 入同一短同步原子事务 | 对外 CLI / API 签名与正常行为 100% 不变，直接消除写锁长占与崩溃中间态 | **T0 + T1（崩溃/半途失败故障注入）+ T2**（重点 `project-injection.test.mjs` / `issue-approval.test.mjs`） |
| **3.2** | 统一短同步命令用例、`command_receipts`（同键异载荷 409）与单调 `change_seq`；4330 零内存可变业务缓存，新增 `Last-Event-ID` 游标短查 SSE | 本地 CLI 直写与 4330 原 API 路径零变动，增量提供原子变更流与幂等回执；SSE 断连不阻塞写事务 | **T0 + T1（409 冲突/并发同答/越保留期同快照水位续读压测）** + `communication-http.test.mjs` |
| **3.3** | **按用例静态迁移** 1–2 条多端共用写控路由到 4330 HTTP（遇超时/停机显式返带操作键待核或 503，**禁自动回退 `spawn`**）；高权运维命令与只读面板保持原路径 | 逐条路由灰度迁移，单条可独立回滚；本地 CLI 始终保留独立操作员恢复入口 | **T0 + T1（DSH 验收 + 停 4330 断言零 `spawn` 回退）** + 停 4328 独立跑 `task` |

### 阶段 4（[切片 04](04-readonly-acceptance-floor-guards-and-wal-eval.md)）· 只读验收第二业务、护栏 Floor 下界与按库实测 WAL（2 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **4.1** | 落地强制护栏 **Floor 下界合并**（拒绝取并/允许取交、已识别受管树坏配置 fail-closed）、三类工作树角色（交付 / 只读验收零 writer / 澄清树限定主题路径）与 L1 共享安装面需求者集合（卸载保全用户原钩） | 存量 `flow-plugins` 规则无缝映射到平台/项目 Floor，交付树与 `clarification save` 原行为 100% 保留 | **T0 + T1（三端 Hook + 卸载保原钩单测）+ T2 + T3（16 场景）** |
| **4.2** | 无单 PR 配置项目跑通第二条业务 `business/acceptance`（工作台按能力呈现）；在真实 Hook UID / 只读目录 / 首开 / 末退出 / 崩溃 / 锁竞争矩阵下实测 `registry.sqlite`，**以实测证据按库决策 WAL**（源仓 `writer-claims.sqlite` 维持 rollback） | 新业务容器按需创建，不改老项目；先实测再决定日志模式，杜绝只读 Hook 踩 WAL sidecar 坑 | **T0 + T1（WAL 权限/崩溃矩阵 + Hook 延迟对照 1.1 基线 + DSH 装卸验收）+ T2** |

### 阶段 5（[切片 05](05-delivery-engine-separated-gates-and-continuation.md)）· 新交付核跃迁发布、去 3.5s 轮询与分离式门禁（3 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **5.1** | 落地分离式门禁契约：只读 `evaluate/watch` 与副作用 `ensure-intent → dispatch-once → reconcile(originalKey)` 严格分离，显式区分 `unknown / reconcile-required` 核对态 | **尚未切入默认 Workflow**，线上所有交付实例零变动 | **T0 + T1（A 派审成功 B 失败重试零重复派审；回执不明显式入核对态）** + `delivery-gates.test.mjs` |
| **5.2** | 以**新版本入口 / 显式灰度开关**上线新交付核：Workflow 钉住有序门禁清单、跃迁先落本地持久事件（去每 Run 3.5s 轮询）、`claim/finish` 经持久命令 + 稳定 Update ID 回原 Run 裁决；**老历史彻底冻结重放** | 所有在途工单与默认新建入口仍走旧引擎；新引擎先在离线试验与隔离试点仓跑满全套验证 | **T0（含新增清单升级/候选漂移/回执丢失/断 4330 跨夜重放夹具）+ T2（含 `issue-intake` / `slice-pr-delivery`）+ T3（16 场景）** |
| **5.3** | 验收全绿后，将**新建交付任务**默认切至新交付核；永久保留老版本重放路径，同步更新 `README.md` / `docs/reference/architecture.md` 等活文档 | 存量老任务自然跑完不受打断；异常时单行切回新建默认版本即可秒级回滚 | **T0 + T2 + T3（完整 16 场景 + 停 4328 独立 `task`）** |

### 阶段 6（[切片 06](06-isolated-im-connector-and-channel-outbox.md) · 延后按需）· 独立低权外部 IM 与 `channel_outbox`（1 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **6.1** | 独立低权外部 IM 接入进程（物理隔离、零 Cordis，一期仅只读/留言）+ 独立 `channel_outbox`（解耦 `#203` `wake_outbox`），收尾将 [ADR-0001](../drafts/adr-0001-thin-kernel-event-bus-spi.md) 转正合入 `docs/adr/` | 外挂可选进程，停掉它主平台 100% 正常；`git diff` 核验 L0/L3/交付核改动行数为 0 | **T0 + T1（验签/重放/跨租户 403/409/断连零重复发卡）+ T2** |

---

## 三、重构期间存量缺陷的暴露、报告与修复机制

仓库现状并非完美，渐进重构（尤其是补齐基线测试、落盘 C0–C4 门禁、拆事务、补故障注入与只读权限矩阵时）很可能会把**原本隐藏在现网中的存量缺陷**暴露出来。遵循以下四条处置规则：

1. **先定性归因（本步回归 vs 存量缺陷）**
   - 凡测试或门禁报错，先在未改动基线（或最小隔离复现）上核实：是**本微步引入的新回归**，还是**重构/新测试暴露出的既有存量缺陷**。
   - 属于本微步引入的回归：在本微步内直接修清，绝不带回退合入。
2. **存量缺陷按严重度与耦合度分级处置**
   - **A 类｜P0 阻断性存量缺陷 / 安全与数据一致性漏洞**（如长事务锁死、越权写、凭据泄露、崩溃丢状态、破坏当前微步正确性）：**立即向操作员报告**（给出文件行号、最小复现、影响面与修复方案），作为**前置小型修复 PR**（或经确认合并进当前微步的最小修补）先修完并补齐回归单测，再继续推进，不带病前行。
   - **B 类｜与当前微步强相关的边界缺陷**（如落盘 C0–C4 时发现某未登记横向导入、回填旧库时发现历史脏数据格式）：明确标注为「暴露的存量缺陷」，同步报告并给出精确修补方案，经确认后单独小步修复并固化回归用例，**绝不为了图省事而弱化门禁或绕开检查**。
   - **C 类｜与当前微步无关的旁路存量缺陷**：立即记录到缺陷台账或新建独立 GitHub Issue（含复现步骤、文件行号、影响范围、建议插入的微步时机），**不扩大当前微步的爆炸半径**，确保当前 PR 聚焦、易审、可随时回滚。
3. **三条不可违背的红线**
   - **禁止静默掩盖**：绝不为了“让测试变绿”而删断言、加 `skip`、扩大架构白名单豁免或塞入静默降级分支（例如 4330 停机时静默回退 `spawn`）。
   - **缺陷报告四要素必齐**：每次报告存量缺陷必须写明 ① 精确位置（文件与行号/提交 SHA）、② 归因证据（为何确认是存量而非本步引入）、③ 影响面与风险等级（A/B/C）、④ 建议修复切口与回归用例。
   - **修完必补锁**：每修复一个暴露出来的存量缺陷，必须同步补一条最小自动化回归测试（或架构规则），防止后续微步再次退化。

---

## 四、三个关键安全阀

1. **高风险面严格后置**：阶段 1–3（微步 `1.1`–`3.3`）完全不碰 Temporal Workflow 历史，先建安全网、拆横向边、修两处真长事务炸弹、打通 `change_seq` SSE，收益即时可见且风险极低。
2. **数据与 Workflow 只做向前兼容**：SQLite 始终“增表 + 幂等回填 + 旧键别名”，Temporal 始终“老历史冻结重放 + 新核按版本灰度”，任何一步合入后都可安全停靠或低成本回滚。
3. **改行为必留候选再跑试验**：涉及护栏、调度或状态机的微步（`4.1`、`5.2`、`5.3`），先本地提交候选，再以同一提交 SHA 跑 `npm run experiment` 与全量集成回归留证。
