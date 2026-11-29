# #117 主会话自动续办验证

本页记录原主会话接手和实际办理的证据。操作入口及恢复方法见[工单主会话自动续办](../how-to/operator-communication.md#工单主会话自动续办)。

## 真实试点 · #123

选定 `wug7077-boop/xieshu-v2#123`，下一步为只读核对当前 GitHub 工单状态及标题。使用该项目的登记清单、隔离的项目登记库与 Temporal 实例、实际 Orca 结构化会话及控制端 HTTP。工作台宿主与页面均未启动。测试人员用当前工作台入口身份提交一次答复。GitHub 工单、生产登记、部署和 PR 均无写入。验收限时为答复后 120 秒内原主会话接手。 [试点工单](https://github.com/wug7077-boop/xieshu-v2/issues/123)

登记 Workflow 为 `issue-123-79e460ad11d5e726efa62545-intake`，Run 为 `01a222d6-4831-75ea-9176-a96d63231b6a`。Orca 会话 `91143525-f23a-4f1d-9eb9-0564da995a24` 先回复准备标记并由原生查询确认空闲。以下时间为 2026-11-28 UTC。

| 阶段 | 时间 | 原始标识 |
| --- | --- | --- |
| 答复保存 | 15:46:56.736 | 请求 `d94f83a2-0e5f-4cef-aa6f-e3a1c9c6a798`，沟通事件 2 |
| 检测条件和保存唤醒意图 | 15:46:58.358 | 原 Run 事件 28，唤醒键 `599f641a-d6ec-4ec2-9b67-f30879cbb8a3` |
| Orca 投递 | 15:46:59.479 | 请求 `a3ba77a8-24d0-4fa0-b78b-1a54b9cfc16c`，邮件 `msg_c2bc0817ec38` |
| 在原会话读到邮件 | 15:47:00.494 | 同一 Orca 会话和邮件 |
| 原主会话认领 | 15:47:11.682 | 原 Run 事件 50，距答复 14.946 秒 |
| 已读并回传实际结果 | 15:47:29.940 | 读点 2，结果事件 3，关联答复事件 2。原 Run 的结果登记见事件 74 |

原会话实际执行 GitHub CLI 查询，回报 #123 仍为 `OPEN`，标题为「完善 Orca 工作树命名与归属追溯」。随后同一唤醒变为 `settled`，试点登记由操作端结项。首轮探针发现 Orca 拒绝继承了聊天发起者身份的 Worker 发送。该轮保留未确认的原唤醒键，修正后以新的隔离登记和原主会话验证控制端身份。

## 隔离复演

运行 `TEMPORAL_CLI=/path/to/temporal node test/integration/issue-continuation.mjs /tmp/issue-117-evidence.json`。原登记、交付子 Workflow、沟通控制端和认领回传实际运行，Orca 和 GitHub 的外部响应由夹具提供。

| 验收 | 可回读的实际结果 |
| --- | --- |
| AC1 · #81 | 原交付子 Run 先看到候选和待定 CI，未投递。CI 通过后，一个唤醒带回同一 Run、PR #82 和当前完整 SHA。原会话登记了具体验收阻塞。 |
| AC2 · #105 | 父单空闲先到及子 Run 终结先到均完成接续。两次都从已结束的原 Run 读到合并回执并保存父单办理结果。后续未获授权的开工保留待决定。 |
| AC3 · 用户答复 | 隔离复演确认回传和读点引用同一答复。真实试点单次答复、自动唤醒及实际只读办理见上表。 |
| AC4 · 等待与授权 | 待 CI、续办暂停、候选换版、关闭均有状态可读。旧 SHA 的批准被拒。原交付 Workflow 只按当前 SHA 的匹配批准执行一次夹具合并。 |
| AC5 · 并发与恢复 | 答复、CI、空闲和沟通 Stop 共用一次唤醒。丢失发送回执后重建 Worker，保留原键并读回原邮件。并发认领只有一个首次认领，重复结果沿原操作键回读。人工已办理的答复直接对账。 |
| AC6 · 证据范围 | 真实试点覆盖隔离控制端、Orca 和 GitHub 的实际读取。故障、父单乱序及批准路径由本节隔离复演覆盖。原工作流重放和原派工收尾沿固定实验验收。 |

## 方案结档

2026-11-29 以验证仓 #28 的真实验收作为收尾依据。#117 的方案实现通过 PR #125 合入。随后针对 #123 暴露的提前收尾，修复提交 `888f51f0ce42e1eec394b35cbfa279821f619147` 保留首次发布受阻后的候选核对待办，沿原 Orca 入口续办。修复及验证记录保存在独立工作树的 `fix/issue-continuation-terminal-drain` 分支。 [PR #125](https://github.com/wug7077-boop/xieshu-v2/pull/125)

验证仓 #28 复现 `base-diverged` 后，原 Orca 入口实际投递一次。原主会话核对完整候选 SHA 和远端基线，将结果写入任务对话事件 2。登记 Run 收到 `blocked` 办理回执后关闭。真实验收回执保存在本机 `~/.local/state/xieshu/continuation-terminal-drain/pilot-acceptance.json`。 [验证工单 #28](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/28)

[送审稿](../../.scratch/main-agent-continuation/spec.md)及配套架构图、调研继续从原入口查阅，结档前的版本固定在 `fadf31ba9cd32e7afcbc636369d22d1e5b63cdb0`。现行操作见[工单主会话自动续办](../how-to/operator-communication.md#工单主会话自动续办)。
