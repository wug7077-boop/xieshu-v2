# 离线重放夹具取证

本次新增历史录制于登记基准 `0bedb14c05368cc0b7da06baa10c60b5a48c26fd`，使用 Temporal CLI 1.10.1 启动隔离实例。取证使用临时状态目录和集成场景的 Orca、GitHub 替身。仓内夹具保留 Workflow 输入、事件顺序与引用、补丁标记、Activity 和 Update 的请求及结果。录制后清理临时路径、进程身份、Worker 版本和错误堆栈等字段。切片与文档治理的录制时间按固定偏移平移。

| 夹具 | 录制入口与场景 |
| --- | --- |
| `parallel-slice-collection.json`、`slice-pr-delivery-combined.json` | `TEMPORAL_CLI=<cli> node test/integration/slice-pr-delivery.mjs <临时证据目录> combined`。取合并发布场景的 `collection-history.json` 和 `history.json`。 |
| `document-governance-recovery.json` | 在隔离 Temporal 上运行 `TEMPORAL_ADDRESS=<本机隔离端口> node test/integration/document-governance-dispatch.mjs`。在取证副本中，首次登记的 Run 到达 `ready` 后调用 `handle.fetchHistory()`。场景分别模拟建树与会话启动回执丢失，并确认恢复原操作后仍返回计划外改动证据。 |

V2 门禁清单、目标漂移、回执丢失和续办恢复的历史由 `test/integration/delivery-core-v2.mjs --record <临时目录>` 采集。运行 `node --test test/replay-history.test.mjs` 离线重放保留的 V2 历史。

旧发布门禁历史由门禁规则单测读取，录制来源见[夹具说明](gate-runs/README.md)。
