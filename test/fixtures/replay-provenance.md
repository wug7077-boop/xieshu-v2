# 离线重放夹具取证

本次新增历史录制于登记基准 `0bedb14c05368cc0b7da06baa10c60b5a48c26fd`，使用 Temporal CLI 1.10.1 启动隔离实例。取证使用临时状态目录和集成场景的 Orca、GitHub 替身。仓内夹具保留 Workflow 输入、事件顺序与引用、补丁标记、Activity 和 Update 的请求及结果。录制后清理临时路径、进程身份、Worker 版本和错误堆栈等字段。切片与文档治理的录制时间按固定偏移平移。

| 夹具 | 录制入口与场景 |
| --- | --- |
| `parallel-slice-collection.json`、`slice-pr-delivery-combined.json` | `TEMPORAL_CLI=<cli> node test/integration/slice-pr-delivery.mjs <临时证据目录> combined`。取合并发布场景的 `collection-history.json` 和 `history.json`。 |
| `document-governance-recovery.json` | 在隔离 Temporal 上运行 `TEMPORAL_ADDRESS=<本机隔离端口> node test/integration/document-governance-dispatch.mjs`。在取证副本中，首次登记的 Run 到达 `ready` 后调用 `handle.fetchHistory()`。场景分别模拟建树与会话启动回执丢失，并确认恢复原操作后仍返回计划外改动证据。 |

V2 门禁清单、目标漂移、回执丢失和续办恢复的历史由 `test/integration/delivery-core-v2.mjs --record <临时目录>` 采集。运行 `node --test test/replay-history.test.mjs` 离线重放保留的 V2 历史。

`delivery-core-v2-workspace-launch-recovery.json` 对应 #447。开发基线 `6fe36b9585a40bb5df1e02655f43ce921b4afc1a` 缺少启动重试补丁，单独检出无法生成新路径。可用候选 `b1a2c1883ec004d0c1481cb8a18120ab4dcb274f` 核验该补丁，其 `src/engine/delivery-core-v2.ts` 的 Git blob 为 `75952478a44e4be0543aedb08d73e413df731bd6`。现有证据无法确定录制时的精确提交。

- `legacyPending` 在事件 25 发起一次启动，回执缺少写前失败证据。事件 37 只调用 `recoverIssueWorkspace` 核对。
- `preCreateRecovery` 在事件 25 启动后收到 `preCreateReadUnavailable`。事件 39 开始退避 5 秒，事件 44 复用事件 13 所安排的原计划再次启动，未调用 `recoverIssueWorkspace`。

旧发布门禁历史由门禁规则单测读取，录制来源见[夹具说明](gate-runs/README.md)。
