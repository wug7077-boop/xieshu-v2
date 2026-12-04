# 离线重放夹具取证

本次新增历史录制于登记基准 `0bedb14c05368cc0b7da06baa10c60b5a48c26fd`，使用 Temporal CLI 1.10.1 启动隔离实例。取证使用临时状态目录和集成场景的 Orca、GitHub 替身。仓内夹具保留 Workflow 输入、事件顺序与引用、补丁标记、Activity 和 Update 的请求及结果。录制后清理临时路径、进程身份、Worker 版本和错误堆栈等字段。切片与文档治理的录制时间按固定偏移平移。

| 夹具 | 录制入口与场景 |
| --- | --- |
| `parallel-slice-collection.json`、`slice-pr-delivery-combined.json` | `TEMPORAL_CLI=<cli> node test/integration/slice-pr-delivery.mjs <临时证据目录> combined`。取合并发布场景的 `collection-history.json` 和 `history.json`。 |
| `document-governance-recovery.json` | 在隔离 Temporal 上运行 `TEMPORAL_ADDRESS=<本机隔离端口> node test/integration/document-governance-dispatch.mjs`。在取证副本中，首次登记的 Run 到达 `ready` 后调用 `handle.fetchHistory()`。场景分别模拟建树与会话启动回执丢失，并确认恢复原操作后仍返回计划外改动证据。 |
| `issue-continuation-grouped-wake.json` | `TEMPORAL_CLI=<cli> node test/integration/issue-continuation.mjs <临时摘要文件>` 的隔离工单 81。CI 验收与用户答复共用一个回执不明的唤醒。取证时在办结第一项后查询原唤醒仍为 `uncertain`，办结第二项后确认其为 `settled`。第二项首次认领发起的回读仍携带同一个唤醒 ID 和两项待办。 |
| `issue-continuation-terminal-candidate.json`、`auto-single-pr-terminal-candidate.json` | 同一次续办集成试验中的隔离工单 82。推送 Activity 替身抛出 `base-diverged`，`autoSinglePr` 在无 PR 时保留终点候选报告。父 Run 收到该结果后继续受理认领与办结 Update。两份夹具取同一对父子 Run。 |

续办历史在集成试验取证副本末尾通过原 handle 的 `fetchHistory()` 收集。为减少工单 82 的空轮询，取证时让观察 Activity 等到替身开放候选报告再返回。两处取证副本用 `History.toObject` 将枚举、长整数和字节转换为 JSON 字符串。

已有发布门禁场景见 [gate-runs 录制说明](gate-runs/README.md)。全部历史可用 `node --test test/replay-history.test.mjs` 离线重放。
