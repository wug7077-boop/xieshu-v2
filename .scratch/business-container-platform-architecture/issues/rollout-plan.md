# 渐进式实施路径规划（16 微步 · 先建护栏再排雷 · 步步必测 · 零回归）

- **所属主题**：[spec.md](../spec.md) · [design.md](../design.md) · [discussion-report.md](../discussion-report.md) · [切片总览](README.md) · [4449faf 实跑基线报告](../research/baseline-4449faf-live/report.md)
- **基线提交**：`main` @ `4449faf`（`#203` 统一唤醒网关 `wake-gateway.mjs` / `wake-outbox.mjs` / `controller-wake-client.mjs` 已合入；两轮 B 阶段代码盘点与隔离实跑基线均已完成）
- **核心目标**：以 **Expand-and-Contract（先加、再验、再切、最后收口）** 推进，按 **「先立安全网与门禁 → 立刻前置排雷 2 组实跑复现的 A 类现网缺陷 → 再稳步推进平台化重构」** 组织为 **16 个可随时停靠的微步（Micro-PR）**。采用**滚动建单**（每次仅建当前 1–2 个微步的 GitHub Issue，由 **Codex Worker** 交付验绿合并后再开下一单），每步完成后立即跑对应分级测试，保证既有功能零退化。

---

## 一、四级验证门禁（每步结束后按级必跑）

| 级别 | 触发时机 | 必跑命令与核验标准 |
|---|---|---|
| **T0 基础红线** | **每步必跑** | `npm run check:architecture` + `npm test`（全量单测，含 `test/replay-history.test.mjs` 全部存量历史重放） |
| **T1 专项验收** | 按改动面触发 | **改 DSH/工作台**：按 `docs/reference/dsh-plugins.md#如何验收` 跑 6 组 `npm run workbench -- --profile ... --dump-config` + host 单测与浏览器零凭据打包审计<br>**改事务/鉴权/Hook**：故障注入、409/403 并发冲突、Hook 独占锁判定（消灭 fail-open）及冷热 `p50/p95/p99` 对照 [4449faf 实跑基线](../research/baseline-4449faf-live/hook-summary.json) |
| **T2 集成回归** | 改控制层/存储/Hook/流程时必跑 | `npm run test:integration`（`auto-workflow`、`idle-watch`、`read-only-acceptance`、`issue-continuation`、`base-drift-recovery`）+ 关联专项集成脚本（`writer-contention.mjs`、`issue-intake.mjs`、`slice-pr-delivery.mjs`） |
| **T3 全量试验** | 改护栏/状态机/交付核时必跑 | **先本地提交候选**，跑 `npm run experiment`（16 场景）+ 验证**停 4328 时 `npm run task` 独立自举** |

---

## 二、渐进实施路线（已完成 `0.1` 基线摸底 · 共 16 微步）

> **前置已完成（`0.1` · `inv-baseline-i1-i4-v1` & `inv-live-bench-4449faf-v1`）**：在 `4449faf` 隔离环境跑通 `check:architecture`（5.02s）、`npm test`（771 通过 / 1 跳过 / 0 失败）、`test:integration`（567.17s）、`experiment`（16/16 `same=16`，4328/4330 不可达网络命名空间下跑通 S11 `npm run task`），并留证 Hook 延迟、长锁 fail-open、两处事务缺陷与 72 项非 root SQLite WAL 权限矩阵。

### 阶段 1（[切片 01](01-frontend-decoupling-c0-c4-and-baselines.md)）· 安全网、4328 拆横向边与 C0–C4 门禁（3 微步 · 默认运行行为零变化）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **1.1** | 固化本次 16 场景与 7 份既有重放夹具基线，补齐缺口清单中的关键离线重放夹具（`parallelSliceCollection` / `slicePrDelivery` / `documentGovernance`、`gate-runs` 3 份、`continuation-wake-consumption-v1` / `settle-terminal-candidate-continuation-v1` / `claim/finish` Update 历史等）；沉淀可重复运行的 Hook 延迟与停 4328 独立验证基准脚本 | 只增测试、夹具与观测脚本，**零生产代码改动** | **T0**（含完整 `replay-history.test.mjs`）+ 基准脚本验证 |
| **1.2** | 拆 `createControlPage`（`packages/communication/src/http.mjs:50-125`）：安全头/HostOrigin/308/静态 assets + `withNavigation`/`readJson` 下沉 `packages/workbench-shell` 服务端子入口；`isControlEnd`/凭据绑定/`routes` 白名单/Bearer fetch/503 抽入 C2 `@xieshu-v2/daemon-client`（浏览器产物零凭据），切断 `packages/issue-observer/src/index.mjs:2` 对 `communication` 的横向依赖 | 4328 对外路由、页面呈现与全部交互 100% 等价，仅重构内部导入边 | **T0 + T1（DSH 6 组 `--dump-config` + `issue-observer` / `communication-workbench` / `workbench-host` + 浏览器零凭据打包审计）** |
| **1.3** | 在 `.dependency-cruiser.cjs` 与 `scripts/check-architecture.mjs` 落盘 C0–C4 默认拒绝静态门禁与 Hook 传递闭包审计（先对存量 `stop`/`clarification` 胖闭包建立显式待清清单，确保后续 `P0-B` 逐项收口且禁新增违例） | 纯检查期护栏，零运行时改动；后续每步自动防回退 | **T0**（含 `test/architecture.test.mjs` 正/反例校验） |

### 阶段 1.5（前置排雷 · 原 `3.1` 与部分 `4.1` 提前）· 修清实跑复现的 2 组 A 类现网缺陷（2 微步）

| 微步 | 归属切片 | 改动范围 | 为何先修且不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|---|
| **P0-A** | [切片 03](03-tx-fixes-idempotent-commands-and-change-seq-sse.md) 前置 | 修复两处实跑复现的本地事务缺陷：① `src/control/project-injection.mjs:329` 移除全仓唯一 `transactionAsync`，拆为「短同步预留 → 事务外幂等注入 → 短同步核对提交」（不再吞错提交、不再在 `BEGIN IMMEDIATE` 内持锁等外部 Orca/Git/文件 IO）；② `src/control/issue-approval.mjs:31,79` 合并审批决定与 `confirmConversation` 入同一短同步原子事务（保留无 session 与幂等补确认语义） | **先消灭现网最大 SQLite 长写锁源头**；不改 Schema 与 Workflow 历史，对外签名与正常行为 100% 不变 | **T0 + T1（复现 `transactions.log` 长锁与审批中断故障注入全部转绿）+ T2**（重点 `project-injection.test.mjs` / `issue-approval.test.mjs`） |
| **P0-B** | [切片 04](04-readonly-acceptance-floor-guards-and-wal-eval.md) 前置 | 修复实跑首次复现的 A 类 Hook 安全缺陷与闭包膨胀：① 明确区分「SQLite 不可读/锁超时」与「无绑定/策略关闭」，消灭 350ms 独占锁下 `stop-guard-hook` 静默 `block→allow`、`pretool-guard-hook` 静默 `deny→pass`、以及 2.3s 独占锁下 `clarification-hook` 在活跃写者树上误从 `skip` 变 `inject` 的正确性漏洞；② 把 `stop`/`clarification` 只读查库从 `project-store.mjs`（拉入 `wake-outbox.mjs`）与不必要依赖中剥离，消除 `pretool-guard-hook` 重复开两次 `registry.sqlite` 与 `stop-guard-hook` 两调 5000ms `openProjectStore` 的超预算问题，并收紧 C4 闭包门禁 | 在 `P0-A` 消除长写锁源头后立即收紧 Hook 不可读判定，既堵安全漏洞又防生产误报；同步显著降低冷热尾延迟，与终版架构 100% 同向零返工 | **T0 + T1（350ms/2.3s 独占锁探针零 fail-open/零误注入 + 冷热 `p50/p95/p99` 对照基线 + 单独启用 Stop 200ms 延迟门禁与 C4 闭包验证）+ T2 + T3（16 场景）** |

### 阶段 2（[切片 02](02-three-tier-identity-fk-and-drain-guard.md)）· 三层身份、复合 FK `RESTRICT` 与 `draining` 栅栏（3 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **2.1** | 在 `registry.sqlite` 增量新增 `projects(project_id)`、`containers`、`instances`（复合 FK `RESTRICT`）、`resource_bindings`、`lifecycle_tombstones` 与旧键别名索引；实现**可重入幂等回填**，全连接启用 `PRAGMA foreign_keys = ON` | **只增表/索引，不删旧列**；老路径透明读写同一权威记录，旧库零停机平滑升级 | **T0** + 旧库快照重复回填/FK 完整性单测 + `project.test.mjs` / `communication.test.mjs` |
| **2.2** | 剥离 `src/domain/project.mjs:3,38-89` 根级单 PR 必填字段（为 16 个依赖文件保留单 PR 容器兼容视图及 `issuePolicy→issueAdmission`、`pathAllowlist→allowedPaths` 回落）；改 `src/domain/communication.mjs:65` 新实例按 `(project_id, container_id, instance_id)` 派生线程（单默认实例兼容旧 `threadId`） | 老项目配置、老 CLI 参数与在途线程凭兼容视图 100% 原样工作；同 Issue 多实例与跨仓同名 task 不再撞键 | **T0 + T2** + 同 Issue 双实例零撞键 & 跨仓同名 `task` 零撞键单测 |
| **2.3** | 落盘 `active → draining → 事务外核验 Temporal/claims/未明操作 → 短事务同代际复核 → tombstone` 停用删除栅栏 | 不触碰在途正常运行逻辑，只为停用/删除路径加 Fail-Closed 保护，不回收共享仓库/队列/DB | **T0** + `test/integration/writer-contention.mjs` + 失联保持 `draining`/迟到预留拦截/墓碑续清故障注入 |

### 阶段 3（[切片 03](03-tx-fixes-idempotent-commands-and-change-seq-sse.md) 剩余项）· 载荷幂等、`change_seq` SSE 与首条 4328 HTTP 路由（2 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **3.1** | 统一短同步命令用例、`command_receipts`（同键异载荷 409）与单调 `change_seq`；4330 零内存可变业务缓存，新增 `Last-Event-ID` 游标短查 SSE（含越保留期同快照水位续读） | 本地 CLI 直写与 4330 原 API 路径零变动，增量提供原子变更流与幂等回执；SSE 断连不阻塞写事务 | **T0 + T1（409 冲突/并发同答/越保留期同快照水位续读压测）** + `communication-http.test.mjs` |
| **3.2** | 依据 `I2` 盘清的 33 个 `bin/project.mjs` 分支清单，**按用例静态迁移** 1–2 条多端共用写控路由到 4330 HTTP（超时/停机显式返带操作键待核或 503，**禁自动回退 `spawn`**）；`injection apply` / `smoke` / `git-hooks install-uninstall` 高权执行器与只读面板保留原通道 | 逐条路由灰度迁移，单条可独立回滚；本地 CLI 始终保留独立操作员恢复入口 | **T0 + T1（DSH 验收 + 停 4330 断言零 `spawn` 回退）** + 停 4328 独立跑 `task` |

### 阶段 4（[切片 04](04-readonly-acceptance-floor-guards-and-wal-eval.md) 剩余项）· Floor 下界、只读验收第二业务与部署态日志模式确认（2 微步）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **4.1** | 落地强制护栏 **Floor 下界合并**（拒绝取并/允许取交、只紧不松，`flow-plugins.mjs` 兼容旧 CLI/ID 但受 Floor 约束）、三类工作树角色（交付 / 只读验收零 writer / 澄清树限定主题路径）与 L1 共享安装面需求者集合（卸载保全用户原钩） | 存量 `flow-plugins` 规则无缝映射到平台/项目 Floor，交付树与 `clarification save` 原行为 100% 保留 | **T0 + T1（三端 Hook + 卸载保原钩单测 + 422 违例测试）+ T2 + T3（16 场景）** |
| **4.2** | 无单 PR 配置项目跑通第二条业务 `business/acceptance`（工作台按能力呈现、装卸零伤在途）；依据 `I3` 72 项实测结论，**源仓 `writer-claims.sqlite` 确定维持 rollback**，`registry.sqlite` 按实际部署 UID/目录权限复核锁等待后再最终定夺是否保持 rollback 或启用 WAL | 新业务容器按需创建，不改老项目；不盲切 WAL，杜绝 `0500/0555` 只读目录 `SQLite 1544/14` 故障 | **T0 + T1（DSH 装卸验收 + 两库部署态延迟与权限复核）+ T2** |

### 阶段 5（[切片 05](05-delivery-engine-separated-gates-and-continuation.md)）· 新交付核跃迁发布、去 3.5s 轮询与分离式门禁（3 微步 · 版本隔离双轨并存）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **5.1** | 落地分离式门禁契约：只读 `evaluate/watch` 与副作用 `ensure-intent → dispatch-once → reconcile(originalKey)` 严格分离，显式区分 `unknown / reconcile-required` 核对态 | **尚未切入默认 Workflow**，线上所有交付实例零变动 | **T0 + T1（A 派审成功 B 失败重试零重复派审；回执不明显式入核对态）** + `delivery-gates.test.mjs` |
| **5.2** | 以**新版本入口 / 显式灰度开关**上线新交付核：Workflow 钉住有序门禁清单、跃迁先落本地持久事件（去每 Run 3.5s 轮询）、`claim/finish` 经持久命令 + 稳定 Update ID 回原 Run 裁决；**老历史彻底冻结重放** | 所有在途工单与默认新建入口仍走旧引擎；新引擎先在离线试验与隔离试点仓跑满全套验证 | **T0（含清单升级/候选漂移/回执丢失/断 4330 跨夜重放夹具）+ T2（含 `issue-intake` / `slice-pr-delivery`）+ T3（16 场景）** |
| **5.3** | 验收全绿后，将**新建交付任务**默认切至新交付核；永久保留老版本重放路径，同步更新 `README.md` / `docs/reference/architecture.md` 等活文档 | 存量老任务自然跑完不受打断；异常时单行切回新建默认版本即可秒级回滚 | **T0 + T2 + T3（完整 16 场景 + 停 4328 独立 `task`）** |

### 阶段 6（[切片 06](06-isolated-im-connector-and-channel-outbox.md) · 延后按需）· 独立低权外部 IM 与 `channel_outbox`（1 微步 · 零内核改动）

| 微步 | 改动范围 | 为何不影响现有功能 | 完成后必跑测试 |
|---|---|---|---|
| **6.1** | 独立低权外部 IM 接入进程（物理隔离、零 Cordis，一期仅只读/留言）+ 独立 `channel_outbox`（解耦 `#203` `wake_outbox`），收尾将 [ADR-0001](../drafts/adr-0001-thin-kernel-event-bus-spi.md) 转正合入 `docs/adr/` | 外挂可选进程，停掉它主平台 100% 正常；`git diff` 核验 L0/L3/交付核改动行数为 0 | **T0 + T1（验签/重放/跨租户 403/409/断连零重复发卡）+ T2** |

---

## 三、重构期间存量缺陷的暴露、报告与修复机制

仓库现状并非完美，渐进重构（尤其是补齐基线测试、落盘 C0–C4 门禁、拆事务、补故障注入与只读权限矩阵时）会持续暴露隐藏在现网中的存量缺陷（例如 `0.1` 实跑已率先抓出 `P0-A` 与 `P0-B`）。遵循以下四条处置规则：

1. **先定性归因（本步回归 vs 存量缺陷）**
   - 凡测试或门禁报错，先在未改动基线（或最小隔离复现）上核实是**本微步引入的新回归**还是**暴露出的既有存量缺陷**。本步引入的回归必须在本微步内直接修清。
2. **存量缺陷按严重度与耦合度分级处置**
   - **A 类｜P0 阻断性存量缺陷 / 安全与数据一致性漏洞**（如长事务锁死、Hook 锁超时静默 fail-open、越权写、凭据泄露、崩溃丢状态）：**立即向操作员报告**（含文件行号、最小复现、影响面与修复方案），作为独立前置修复 PR 优先修完并补齐回归单测，不带病推进。
   - **B 类｜与当前微步强相关的边界缺陷**（如落盘 C0–C4 时发现的未登记横向导入、回填旧库时的历史脏数据格式）：明确标注为「暴露的存量缺陷」，同步报告并小步修复，**绝不为了图省事弱化门禁或绕开检查**。
   - **C 类｜与当前微步无关的旁路存量缺陷**（如 Node `[DEP0176]` `fs.F_OK` 弃用告警）：记录到缺陷台账或独立 GitHub Issue，不扩大当前微步爆炸半径，按优先级穿插修复。
3. **三条不可违背的红线**
   - **禁止静默掩盖**：绝不为了“让测试变绿”而删断言、加 `skip`、扩大架构白名单豁免或塞入静默降级分支（例如 4330 停机时静默回退 `spawn`）。
   - **缺陷报告四要素必齐**：每次报告存量缺陷必须写明 ① 精确位置（文件行号/提交 SHA）、② 归因证据、③ 影响面与风险等级（A/B/C）、④ 建议修复切口与回归用例。
   - **修完必补锁**：每修复一个暴露出来的存量缺陷，必须同步补一条最小自动化回归测试（或架构规则），防止后续退化。

---

## 四、三个关键安全阀与交付执行约定

1. **高风险面严格后置**：阶段 1 / 1.5 / 2 / 3 完全不碰 Temporal Workflow 历史，先建安全网、拆横向边、前置修清 A 类事务与 Hook fail-open 缺陷、落地三层身份与 `change_seq` SSE。
2. **数据与 Workflow 只做向前兼容**：SQLite 始终“增表 + 幂等回填 + 旧键别名”，Temporal 始终“老历史冻结重放 + 新核按版本灰度”，任何一步合入后均可安全停靠或低成本回滚。
3. **滚动建单与 Codex Worker 执行**：每次只为当前 1–2 个微步建 GitHub Issue，走标准 `xieshu issue-preview` → `xieshu task`（`XIESHU_ORCA_AGENT=codex`），每步验绿合并后再开下一单；涉及护栏、调度或状态机的微步须先提交本地候选再跑 `npm run experiment` 留证。
