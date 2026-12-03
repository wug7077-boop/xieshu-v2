# L0–L4 五层架构、三层领域身份与零框架薄内核设计详述（融合终版草案）

本文是 [ADR-0001](adr-0001-thin-kernel-event-bus-spi.md) 的配套技术详述，对齐最新主线基线 `4449faf`（`#203` 统一唤醒网关已合入），整合两轮自审与 Codex 盲测对撞的全部工程细节，供切片 01–06 实施对照。

交互式全景蓝图见：[协枢平台架构蓝图 v9：双人盲测融合终版](../blueprints/2026-12-03_20-00-00_协枢平台架构蓝图v9_双人盲测融合终版.html)。

---

## 一、源码实查锚点（基线 `4449faf`）

| 锚点文件 | 实查问题 / 现态 | 终版落点与修法 |
|---|---|---|
| `src/domain/project.mjs` | 项目必填字段耦合单 PR 的 `workflow`、`job`、`allowedPaths` | 剥离至单 PR 容器配置；`projects` 仅存稳定 `project_id` 与主仓库身份（切片 02） |
| `src/domain/communication.mjs:65` | Issue 线程按 `repo+issue` 派生、独立任务裸取 `task`，同 Issue 双业务撞线程、跨仓 task 撞键 | 引入 `(project_id, container_id, instance_id)` 三层主键与旧键别名（切片 02） |
| `src/control/project-injection.mjs:329` | 在 `BEGIN IMMEDIATE` 写锁内 `await build` 和逐项 `apply` 外部注入 | 拆成“预留计划短事务 → 事务外逐项执行 → 写回执”，彻底消除长持锁与假回滚（切片 03） |
| `src/control/issue-approval.mjs:31,79` | 先提交定稿决定再另开事务 `confirmConversation` 确认原会话 | 在原绑定会话满足条件时并入同一短同步事务（切片 03） |
| `packages/issue-observer/src/index.mjs:2` | 横向依赖 `@xieshu-v2/communication` 的 `createControlPage` | 页面壳迁入 `workbench-shell` 服务端子入口，客户端抽入 C2 `@xieshu-v2/daemon-client`，浏览器产物零凭据（切片 01） |
| `src/control/wake-gateway.mjs` / `wake-outbox.mjs` | `#203` 已落地 Orca 单发件终端与 `claim-overdue` | `wake_outbox` 专管 Orca 主会话；4328 SSE 走 `change_seq` 游标；飞书等外部后台推送单建 `channel_outbox`（切片 03、06） |
| `src/agents/writer-claims.mjs` / `git-hook-check.mjs` | `role CHECK` 仅 `delivery/slice/governance`；忙等 10s；只读 WAL 存在 sidecar 约束 | 源仓 `writer-claims` 留 rollback 模式；只读验收树独立只读身份零 writer 能力；澄清树单列主题路径角色（切片 04） |
| `src/engine/auto-workflow.ts` / `issue-continuation.ts` | 1004 行 / 26 `patched`；每 Run 3.5s 轮询；`issue-continuation.ts:245` 核验原会话+claim key+结果序号 | 钉住有序门禁清单，只读 `evaluate/watch` 与副作用 `ensure-intent→dispatch-once→reconcile` 分离；去 3.5s 轮询但保留原 Run 裁决权（切片 05） |

---

## 二、目录组织与模块边界（先目录分层，按需升 workspace 包）

```text
src/
├── platform/
│   ├── contracts/      # C0/C1：零依赖纯领域、Definition/Command/Query/Gate 契约（不含 Temporal Workflow）
│   ├── application/    # C2：统一短同步命令用例、载荷摘要幂等、draining→tombstone 栅栏引擎、change_seq 变更流
│   └── sqlite/         # C2：短同步 BEGIN IMMEDIATE 底座、FK RESTRICT 迁移与旧键回填
├── business/
│   ├── single-pr/      # C3：受管代码交付容器定义、纯判断提取、只读/副作用门禁实现
│   ├── acceptance/     # C3：只读验收容器定义（零 writer 能力、无单 PR 必填配置）
│   ├── slices/         # C3：双切片并行容器定义
│   └── governance/     # C3：文档治理容器定义
├── adapters/
│   ├── temporal/       # C3：Temporal 读写客户端、Update ID 回送、存量重放边界
│   ├── orca/           # C3：Orca 工作树/会话适配器、源仓 writer-claims（rollback 权威）
│   ├── github/         # C3：GitHub 不可重试外写 + 原键只读核对
│   └── channels/       # C3/独立进程：独立低权 IM/Webhook 入站协议与 channel_outbox
└── engine/             # C3（❌非DSH · 独立 V8 沙箱）：ManagedPrDeliveryWorkflow + 老 autoSinglePr 重放兼容
packages/
├── workbench-shell/    # C2：共享导航、样式与服务端页面壳子入口（零凭据进浏览器）
├── daemon-client/      # C2（新增）：固定 origin、凭据绑定、redirect:error、超时与类型化 4330 能力函数
└── (保留既有 14 前端包)# C3：按共同生命周期装配 DSH bundle，零横向依赖，严禁直开写 SQLite
```

---

## 三、数据存储、幂等与 `change_seq` SSE 规范

1. **关系硬底座（每连接开启 `PRAGMA foreign_keys = ON`）**：
   - `projects(project_id PRIMARY KEY, repository UNIQUE, ...)`
   - `containers(project_id, container_id, engine_kind, status, generation, revision, policy_json, policy_digest, PRIMARY KEY(project_id, container_id), FOREIGN KEY(project_id) REFERENCES projects(project_id) ON DELETE RESTRICT)`
   - `instances(project_id, container_id, instance_id, external_ref, definition_version, pinned_digest, status, ..., PRIMARY KEY(project_id, container_id, instance_id), FOREIGN KEY(project_id, container_id) REFERENCES containers(project_id, container_id) ON DELETE RESTRICT)`
   - `resource_bindings`（记录共享资源占用，用于枚举/撤销/阻删，物理写权仍归源仓 `writer-claims.sqlite`）
   - `command_receipts`（`(instance_id, actor_scope, operation_key)` 唯一 + `payload_digest`：同载荷返回原回执，**异载荷返回 409 冲突**）
   - `threads` / `events`（保留既有单线程 `sequence`，追加跨线程单调 `change_seq`）
   - `wake_outbox`（`#203` 已有，专管 Orca 主会话唤醒）
   - `channel_outbox`（Q3 定案，专管飞书等外部人类后台送达，唯一键含 `渠道/租户/目标/事件/呈现版本`，保存供应商消息键与回执）
   - `lifecycle_tombstones`（两阶段 `draining → Fail-Closed → tombstone` 删前续清）
2. **WAL 与并发压测铁律**：
   - 源仓 `writer-claims.sqlite` 保持 rollback 模式（规避 SQLite 3.22+ 只读 WAL 必须双 sidecar 可读或目录可建的权限约束）；
   - 活库绝不使用 `immutable=1`，绝不手造空 `-shm` 或放宽受管进程目录写权；
   - 先修长事务并实测 Hook 冷热与锁竞争的 `p50 / p95 / p99`，通过只读目录、首开、末连接退出与崩溃恢复矩阵测试后再按库决定 `registry.sqlite` 是否切 WAL。
3. **统一写路径与 SSE 重连**：
   - 可信本地 CLI 与控制进程调同一短同步事务用例直写登记库并同事务写 `change_seq` 事件；
   - 4330 内存零可变业务缓存，按 `change_seq` 游标分页短读推 SSE（带 `id` 与 `Last-Event-ID` 续读，越过保留期返回授权快照 + 同读快照水位再续，按主体/范围逐次鉴权）；
   - 4328 与远端固定走 4330 HTTP，已切 HTTP 的写请求遇超时/停机返回带操作键的待核/503，**严禁自动降级回退 spawn**。

---

## 四、分离式门禁 SPI 与续办闭环协议

1. **门禁清单钉住与执行分离**：
   - 新交付 Workflow 启动时钉住有序 `(timing, id, implementationVersion, paramsDigest)`；
   - **只读门禁**：纯只读 `evaluate` 返回业务裁决（`pass | wait | reject-to-author | block-for-human`）或显式 `unknown/reconcile-required`，结果绑定 `repo/PR/SHA/baseSha/策略/证据标识与有效期`；长等使用可取消的只读 `watch/heartbeat`；
   - **有副作用门禁（派审 / 触发外部扫描）**：显式走 **`ensure-intent → dispatch-once → reconcile(originalKey)`**，键含 `(instanceId, stage, providerId, targetSha, evidenceRound)`，持久意图先行、未知只回读、复用原委托，Workflow 保有单写权。
2. **去 3.5s 轮询且保留原 Run 终局裁决**：
   - Workflow 跃迁生成稳定 `(stream, epoch, sequence)`，Activity 优先提交控制端本地持久事件后再推进游标，4330 宕机不阻塞不丢事件；
   - 4330 在事务内派生驱动态与 `wake_outbox`；
   - 影响交付进度的 `claim/finish` 由 4330 以持久命令 + 稳定 Update ID 回送原 Workflow，由原 Run 审核原会话、原 claim key 与实际结果事件序号后结案；
   - CI / Orca 邮件等无推送源由单一按来源采集器负责，新旧实例按引擎版本互斥。

---

## 五、6 张最终实施切片与退出标准

完整任务卡与机检验收条件见 [../issues/README.md](../issues/README.md)。每张行为切片均须通过：`npm run check:architecture`、全量单测、存量历史重放（含 78 事件、旧轮询、模糊反馈、旧 `intake/continuation` 与 `#203` 两份 pre-gateway 历史）、集成回归与候选版 16 场景 `npm run experiment`，且持续守住 `npm run task` 脱离 4328 独立运行。
