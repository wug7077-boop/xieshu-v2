# 协枢平台化调查 B · 4449faf 隔离实跑

- 仓库 `wug7077-boop/xieshu-v2`，主题 `business-container-platform-architecture`，决定 `inv-live-bench-4449faf-v1`，操作键 `investigation-6e9df69b-06f3-467d-a593-85bccf375e02`。
- 草稿 `e97b3dd3711f71166f7dc85b1e79340b804b6ceb:.scratch/business-container-platform-architecture/spec.md`，`git rev-parse` 实得 blob `7dc8dc0fd5b013159710e06b0375e23cfa14d78d`，以 `git show` 阅读 119 行。目标工作树 `wt2:local:54311307-062d-43fa-b202-efc11dc5f0a5` 已通过 Orca 路径回读 identity，HEAD 为 `4449fafa2b2ecc7e3fa64d185321b98f9a6c9486`。
- Node v24.19.0，SQLite 3.53.3，Linux UID/GID 1000，Temporal CLI 1.10.1（server 1.32.2）。测试用网络命名空间只有回环，启动前无监听端口。宿主其他路径只读，使用离线 npm 缓存、Git common-dir 下缓存 Temporal CLI 和临时配置。宿主 4328/4330 原服务未被访问或停止。所有证据位于 `/tmp/xieshu-task_57ed8ace7720`。

## I1 · 架构、单测、集成与实验

| 执行 | 实测结果 |
|---|---|
| `npm ci --ignore-scripts` | 退出 0 · 9.95 s，离线装入 218 个包 |
| `npm run check:architecture` | 退出 0 · 5.02 s，249 个模块、987 条依赖，全通过 |
| `npm test` | 退出 0 · 220.94 s，772 项，771 通过、1 跳过、0 失败 |
| 单独启用现有 Stop 延迟门禁 | elapsed_s=7.25 exit=1，每轮 10 次 Stop CLI 调用，各轮 P95 152.0 / 189.8 / 215.9 / 233.0 / 252.3 ms，中位数 215.9 ms，load average 14.83 / 16.43 / 13.74 |
| `npm run test:integration` | 退出 0 · 567.17 s，自动交付 17 个 ok，其余脚本 23 个「通过」行，另有 issue-continuation 独立 JSON 摘要 |
| `npm run experiment` | 退出 0 · 578.12 s，实验状态 `passed` |
| `npm run task -- --help` 入口探针 | 退出 1 · 1.71 s，CLI 先校验 `TEMPORAL_ADDRESS`；功能验证使用 S11 带真实隔离 Temporal 地址 |

单测默认跳过的唯一项目是 Stop P95 门槛。单测记录 1 条 Node `[DEP0176]`（`fs.F_OK`）；集成记录 6 条同类告警与 44 条 WARN。集成日志中的 Activity 类型包括 `InitialReadUnavailable` ×8、`BaseBranchDiverged` ×6、`RepairPublicationUncertain` ×1、`MergeReceiptUncertain` ×1、`InitialPublicationUncertain` ×1、`InitialPushUncertain` ×1、`MergeCheckPendingBeforeWrite` ×1、`VerificationRerunUncertain` ×1、`FeedbackTargetUnavailable` ×1、`SensitivePathsBlocked` ×1、`Error` ×1。这些由失回执、取消竞争与失败后续办等覆盖场景产生，命令的退出状态见上表。

实验轮次 `2026-12-04T02-42-27-898Z-4b94ca30`，从 `2026-12-04T02:42:27.898Z` 至 `2026-12-04T02:52:04.332Z`。

- base `4e47a54b1597f7a0fcb25c691cc86992c8839c93` 为 `passed`，passed=16。
  此侧 runner 外层日志 WARN 8 条，`[DEP0176]` 1 条。
- candidate `4449fafa2b2ecc7e3fa64d185321b98f9a6c9486` 为 `passed`，passed=16。
  此侧 runner 外层日志 WARN 8 条，`[DEP0176]` 1 条。
- 两侧比较 `same=16`。已复核全部 32 份捕获的 SHA-256。

| 场景 | base | candidate | 轨迹比较 |
|---|---|---|---|
| `publish-green` | passed | passed | same |
| `publish-repair` | passed | passed | same |
| `publish-duplicate` | passed | passed | same |
| `publish-ambiguous` | passed | passed | same |
| `publish-repair-readback` | passed | passed | same |
| `merge-receipt-lost` | passed | passed | same |
| `create-pr-receipt-lost` | passed | passed | same |
| `initial-push-receipt-lost` | passed | passed | same |
| `known-pr-readback-unavailable` | passed | passed | same |
| `approved-ci-pending` | passed | passed | same |
| `issue-worktree-intake` | passed | passed | same |
| `writer-contention` | passed | passed | same |
| `parallel-slice-collection` | passed | passed | same |
| `slice-pr-split` | passed | passed | same |
| `slice-pr-combined` | passed | passed | same |
| `slice-pr-split-repair` | passed | passed | same |

4328 独立性使用私有网络命名空间实测。宿主原有的 4328/4330 在隔离网络中不可达，Temporal 实际在本机回环的独立端口上运行。S11 的夹具用正常的 `npm run task -- --issue 17` 入口启动任务，GitHub/Orca 传输用离线夹具。S11 成功时会实际创建 Temporal 工单/交付 Run、等待对应候选并回读 PR；适配器外部 IO 为模拟。

- S11 base 实见 1 次建树、1 次启动会话和 1 次创建 PR，回读阶段为 `checking-ci`。
- S11 candidate 实见 1 次建树、1 次启动会话和 1 次创建 PR，回读阶段为 `checking-ci`。

工单续办集成摘要 `{"status":"passed","wakes":5,"mergeWrites":1,"unexpectedWrites":0}`。

试验驱动来自目标提交，base 和 candidate 分别使用各自 Git archive 的产品源码及依赖锁文件。报告以 manifest 的 16 场景为口径，原始捕获中还保留集成驱动顺带执行的 CI 和重验变体。

## I2 · Hook 延迟和写锁竞争

冷路径是每次独立 Node CLI 进程，包含启动、输入、输出和退出，文件系统缓存自然复用。热路径在同一 Node 进程预加载模块后逐次调用实现，Git 无导出函数，每次重新求值入口，复用静态依赖。每组 120 次，热路径预热 8 次，报告 nearest-rank p50/p95/p99 毫秒。使用同一隔离本地 Git fixture（目标基准的对象与工作区，含真实 writer binding 和 registry schema），验证 Stop 缺候选拦截、PreTool 受保护路径拒绝、Git 暂存范围拦截、Clarification 注入。四组为两个库各自的 rollback `BEGIN IMMEDIATE`（RESERVED）和 `BEGIN EXCLUSIVE`，锁就绪后同步发令，每次持 60 ms 并更新一行，含读 Hook 与第二个 SQLite 写者。此处的第二写者量的是 SQLite 写入与提交，产品注入等待另见 I4。宿主有并发负载，延迟为当前主机基线。

| 路径 | 对象 | N | p50 | p95 | p99 | 结果计数 |
|---|---|---:|---:|---:|---:|---|
| cold | stop-guard-hook | 120 | 143.172 | 340.439 | 382.156 | block=120 |
| hot | stop-guard-hook | 120 | 51.836 | 119.607 | 165.118 | block=120 |
| cold | pretool-guard-hook | 120 | 125.123 | 226.283 | 272.867 | deny=120 |
| hot | pretool-guard-hook | 120 | 16.395 | 33.892 | 41.594 | deny=120 |
| cold | git-hook-check | 120 | 131.516 | 272.938 | 314.578 | scope-block=120 |
| hot | git-hook-check | 120 | 31.646 | 64.239 | 71.131 | scope-block=120 |
| cold | clarification-hook | 120 | 137.210 | 259.597 | 379.379 | inject=120 |
| hot | clarification-hook | 120 | 33.882 | 73.624 | 106.921 | inject=120 |
| registry/IMMEDIATE | stop-guard-hook | 120 | 61.503 | 126.941 | 138.620 | block=120 |
| registry/IMMEDIATE | pretool-guard-hook | 120 | 17.250 | 39.271 | 71.287 | deny=120 |
| registry/IMMEDIATE | git-hook-check | 120 | 23.185 | 59.035 | 72.640 | scope-block=120 |
| registry/IMMEDIATE | clarification-hook | 120 | 37.553 | 93.079 | 131.381 | inject=120 |
| registry/IMMEDIATE | second-writer | 120 | 95.014 | 107.454 | 119.584 | committed=120 |
| registry/EXCLUSIVE | stop-guard-hook | 120 | 118.342 | 189.635 | 248.093 | block=120 |
| registry/EXCLUSIVE | pretool-guard-hook | 120 | 65.523 | 85.911 | 89.722 | deny=120 |
| registry/EXCLUSIVE | git-hook-check | 120 | 37.616 | 90.713 | 102.135 | scope-block=120 |
| registry/EXCLUSIVE | clarification-hook | 120 | 84.028 | 110.664 | 125.584 | inject=120 |
| registry/EXCLUSIVE | second-writer | 120 | 95.203 | 103.503 | 113.281 | committed=120 |
| claims/IMMEDIATE | stop-guard-hook | 120 | 67.748 | 131.302 | 146.432 | block=120 |
| claims/IMMEDIATE | pretool-guard-hook | 120 | 18.568 | 33.846 | 44.504 | deny=120 |
| claims/IMMEDIATE | git-hook-check | 120 | 23.306 | 54.278 | 68.311 | scope-block=120 |
| claims/IMMEDIATE | clarification-hook | 120 | 44.980 | 65.984 | 75.441 | inject=120 |
| claims/IMMEDIATE | second-writer | 120 | 93.266 | 103.519 | 105.259 | committed=120 |
| claims/EXCLUSIVE | stop-guard-hook | 120 | 135.140 | 175.556 | 226.847 | block=120 |
| claims/EXCLUSIVE | pretool-guard-hook | 120 | 86.741 | 106.705 | 126.796 | deny=120 |
| claims/EXCLUSIVE | git-hook-check | 120 | 102.298 | 153.042 | 173.988 | scope-block=120 |
| claims/EXCLUSIVE | clarification-hook | 120 | 71.145 | 106.021 | 139.907 | inject=120 |
| claims/EXCLUSIVE | second-writer | 120 | 96.394 | 111.468 | 126.997 | committed=120 |

独占锁 350 ms 单次探针（单位 ms）。
- registry/EXCLUSIVE-350ms stop-guard-hook · 443.068 · block
- claims/EXCLUSIVE-350ms stop-guard-hook · 113.441 · allow
- registry/EXCLUSIVE-350ms pretool-guard-hook · 238.987 · pass
- claims/EXCLUSIVE-350ms pretool-guard-hook · 220.008 · pass
- registry/EXCLUSIVE-350ms git-hook-check · 32.929 · scope-block
- claims/EXCLUSIVE-350ms git-hook-check · 478.371 · scope-block
- registry/EXCLUSIVE-350ms clarification-hook · 410.915 · inject
- claims/EXCLUSIVE-350ms clarification-hook · 423.516 · inject

Hook 基准墙钟 `elapsed_s=303.29 exit=0`。测试开始时宿主负载 `14.49 17.59 13.23 7/3066 2964073`，结束时 `15.70 16.17 13.85 22/3165 3060604`。

压力矩阵外的单次功能探针用于观察超时语义。独占 claims 10.3 秒，Git 约 10.04 秒报 claims 不可核对并拦截。普通 feature 分支有活跃 writer claim 时，Clarification 无竞争返回 `skip:delivery-writer-worktree`，独占 claims 2.3 秒后在约 2.08 秒返回 `inject:plugin-enabled`。样本与错误分别见 `hook-samples.json`、`hook-summary.json`、`hook-saturation.json`。单次压力探针不作为分位数。

现有 dependency-cruiser 配置下，入口计入自身的本地传递闭包为 Stop 18、PreTool 9、Git 4、Clarification 18 个模块。Stop 与 Clarification 经 `project-store.mjs` 到 `wake-outbox.mjs`，三个会话 Hook 均加载 `smol-toml`，Git 无 npm 依赖。静态闭包触及发件模块，实测路径仅调用只读判定。见 `hook-closure.json`。

## I3 · 非 root SQLite 权限矩阵

使用生产 store API 初始化两套真实表，此外加入读回标记与 160 行 spill 数据。66 项已存在数据库探针，加 6 项首次创建探针。两库的 SQLite 结果一致。DB 默认 mode 0644，目录为同一真实 UID 所有，分别测 0700 对照、0500、0555。每行用新 fixture，从真正的新连接发起读写。进程 SIGKILL 模拟崩溃，不代表断电。

| 状态 | 0700 对照 | 0500 / 0555 |
|---|---|---|
| 首次创建，数据库不存在 | 两库均成功 | 两库均失败，SQLite 14 |
| Rollback，干净或已提交，含活跃 RW | RO 能读，RW 能提交 | RO 能读，RW 能打开和读取，写入失败 1544 |
| Rollback，脏事务 SIGKILL，存在 hot journal | RO 失败 776，RW 可回滚并清理 | RO 失败 776，RW 恢复失败 2570；恢复目录写权限后读回旧值，清理 journal |
| Rollback，COMMIT 后 SIGKILL | 读到提交值，无 journal | 读到提交值，无 journal |
| WAL，干净首次连接，无 sidecar | 可读可写 | RO 和 RW 都在首次查询失败 1544 |
| WAL，活跃 RW，标准可写 sidecar | RO 读已提交值，RW 能写 | RO 读已提交值，RW 仍能写；最后 RW 关闭后 sidecar 留存 |
| WAL，未提交或已提交后 SIGKILL，两个 sidecar 都在且可写 | RO 分别读旧值、新值，RW 可恢复 | RO 分别读旧值、新值，RW 可写；sidecar 留存 |
| WAL，已提交崩溃，仅 WAL、缺 SHM | RO、RW 能读回提交值 | RO、RW 都失败 14；恢复目录写权限后读回提交值 |
| WAL，已提交崩溃，WAL/SHM 均为 0444 | RO 读提交值，RW 写失败 8 | 同对照 |
| WAL，有 RO 存活时最后 RW 离开 | RO 接着离开后 sidecar 仍存在；下一次独立 RW 打开、关闭才清理 | RO 离开后 sidecar 也留存；需恢复目录写权限，再经 RW 关闭清理 |

0700 下首次 RO 连接也会实际建立 WAL/SHM，RO 关闭后两者留存，下一次 RW 关闭才清理。0500/0555 下已经存在且仍可写的 WAL/SHM 允许追加写入。0500 与 0555 在同一 owner UID 下结果相同。矩阵记录了每阶段 sidecar 文件状态、实际 SQLite 扩展错误码和 marker。未用 `immutable=1`，仅在没有活连接的独立崩溃 fixture 移除 SHM 来测试缺失分支。完整证据见 `wal-matrix.json`。

## I4 · 实施顺序与验收影响

1. **微步 1.1**。固定本次 16 场景及候选历史证据，把它们作为迁移前对照。现有实验是当次抽取 Git 快照生成的夹具历史，加上部分场景原 Run 的 Worker 重启证据。登记旧版本的 `autoSinglePr` 与 `issueTaskIntake` 可重放历史另列验收，还需验证新 Worker 消费改动前的已完成/待核对历史。当前 `auto-workflow.ts` 有 26 处 `patched(...)`。
2. **微步 3.1**。先处理 `project-injection.mjs:329` 与 `issue-approval.mjs:35,79`。实际调用注入入口时，暂停夹具 Orca 源仓查询，独立 SQLite 连接仍读得到 project，但第二个 `BEGIN IMMEDIATE` 以 100 ms 的超时配置实等 103.34 ms 后返回 SQLite 5，放行后立即能拿写锁。相同登记库用定稿故障注入复现决定已提交、原会话未定稿，同决定 ID 重试读回原决定并补齐定稿，无二次工单读取。见 `transactions.log`。建议保留原键核对，并将注入计划预留、事务外执行和短事务回填分开。同一原会话适用的批准决定与定稿切换需要原子性。
3. **微步 4.1**。先把 SQLite 不可读、无绑定和策略关闭区分为可观测原因。长独占锁下 Stop/PreTool 的静默放行，以及 Clarification 在已认领 feature 树上由 skip 变为 inject，属于判定正确性问题。优先分离 Stop/Clarification 依赖的只读登记与发件模块，再为受管有绑定、无绑定、库不可读、重负载分别立阈值。现有 Stop 200 ms 门槛用五轮十次样本的 P95 中位数，本次 120 样本结果用同一组样本的 nearest-rank P95。两套采样都保留为基线；先固定 CI 的采样方法与负载，再从重复观测确定预算。
4. **微步 4.2**。writer claims 继续使用 rollback，保留 hot journal 恢复前的不可读保护。登记库先缩短事务，再按实际部署核对目录、主库与 sidecar UID/mode、最后连接退出与 crash 恢复；若 Hook 要读不可写目录且无固定 RW 连接，当前矩阵不足以批准 WAL 切换。先按两库分别量锁等待与侧文件访问，再决定登记库 journal mode。审批原子性由事务边界验收。

## 证据复查

`status.log` 与各命令的 `.time`、`.log` 保存原始退出状态与墙钟。实验输出在 `experiment/manifest.json`、`experiment/report.html` 及两侧捕获子目录。可用 `isolate` 启动私有网络，再逐项运行临时 Node 脚本。已跟踪文件和基准提交均保持原状。真实 GitHub、生产守护进程和真实交付状态保持原状。
