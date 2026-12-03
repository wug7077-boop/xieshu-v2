# 工单 205 的唤醒链路取舍

登记及建树基准为 `147958aa2dc024ab765a16681709ddab52ad475d`。在该版本的默认工单 Orca 适配器注入检查发件环境的传输替身，缺少终端时调用一次 send，得到 `no_active_sender_terminal`。同一默认入口改造后只提供读操作。对同一条未读的独立审查结论，旧版 `mainAgentDrive` 返回 `WAITING_HUMAN`，新版返回 `RUNNABLE`。这两项对照使用本地替身；原现场线索见[调查记录](research/b-readonly-finding-9b172523.md)。

| 原入口 | 办理结果及保留理由 | 后续清理条件 |
| --- | --- | --- |
| 普通留言的独立轮询 | 删除 communication-message-wake.mjs 及独立槽位。新事件在写事务进入 wake_outbox，旧未结行按原操作与尝试恢复。 | 已部署登记库的旧未结行及恢复窗口全部核清后再评估旧表。 |
| 调查的 locate/send/receipt 轮询 | 删除重复投递，网关使用同一发件终端。保留调查专属派发命令、认领 30 秒后的原生派发核对及审批卡等待原因。 | 派发核对与审批卡仍消费这些记录，迁移对应读者后可重新评估。 |
| 工单进程的 Orca 直发 | 移除默认适配器的发送能力。网关显式使用 fromTerminal，工单进程沿既有 Activity 名经 HTTP 提交。 | Orca 会话定位与网关原生传输仍需要适配器。 |
| STARTUP_CONTINUATION_PLAN 和离线旁路 | 保留既有计划及 digest。在途登记、idle-watch 和 base-drift-recovery 沿原计划重放。XIESHU_MANUAL_CONTINUATION=1 保留为显式离线路径，S11 使用独立夹具。 | 已登记 Run 全部退出、旧 digest 不再受支持且离线场景有等价入口后再评估。 |
| findOrcaStatusMessage | 保留为回执核对的辅助证据。主会话的认领、确认读点或办理回复可消费通知。orca.mjs 与 clarification-hook.mjs 也读取邮件信封。 | 这两个调用方及旧投递恢复均有替代证据后再评估。 |
