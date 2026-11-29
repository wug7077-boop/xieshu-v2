# Orca 原会话唤醒冒烟

2026-11-28。使用协枢的独立测试工作树 `wake-smoke-hP4N9O`，跳过项目 setup，启动一个默认的结构化 Codex 会话。记录用于判断本机 Orca 能否接续原会话。

| 场景 | 实测结果 |
| --- | --- |
| 空闲的原会话 | 首轮回复 `WAKE_SMOKE_READY` 后，`agent read` 显示 `done`。向同一 `orca_session_id` 定向发送 `status` 邮件，返回消息 `msg_5f3b6e2cfaba`。随后同一会话的 assistant 新增 `WAKE_SMOKE_HANDLED`，证明它实际开了下一轮。 |
| 使用原请求 ID 重试 | 以 `--json --full` 发出另一条测试请求，取得 `result.mutation.requestId`。用同一地址、内容和 `--retry-request` 重试，返回 `replayed: true` 和原消息 ID `msg_479669720580`。原会话历史对应输入和 assistant 回复各一条。 |

原始回执由测试主机留存，包括唤醒前后会话、发送请求、重试和最后一次回读。测试树干净，未提交业务改动。

本轮覆盖可达、空闲的结构化会话，以及同一宿主存活时的请求重放。Linux 界面自动化只读到 Orca 窗口节点，无法可靠定位测试工作树的休眠控件。休眠和宿主重启后的原会话恢复仍待验证。试点中的回复是测试接手回执，真实工单验收还要核对实际办理结果。
