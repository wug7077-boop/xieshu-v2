# 沟通事件 HTTP 接口的一手资料对照

## Agent AutoLoop 如何接不同系统

本次核对的是协枢早期调研过的 `KKKKhazix/agent-autoloop`，接口资料固定在 2026-11-27 的 `b9065d0`。[协枢最初的项目核对](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/docs/research/2026-11-17-agent-autoloop.md) · [固定版本协议](https://github.com/KKKKhazix/agent-autoloop/blob/b9065d0b4feb37b694359803c1335c98888ce177/docs/protocol.md#L3-L18)

- 事件来源、接单程序和用户通道主动连接同一 HTTP + JSON 接口。页面与命令行都作为客户端，核心可以独立于界面运行。[协议与角色](https://github.com/KKKKhazix/agent-autoloop/blob/b9065d0b4feb37b694359803c1335c98888ce177/docs/protocol.md#L3-L18)
- 来源使用自己的事件编号重传，服务按来源和编号去重。来源可以按返回的编号查询后续处理情况。[事件写入与读取](https://github.com/KKKKhazix/agent-autoloop/blob/b9065d0b4feb37b694359803c1335c98888ce177/docs/protocol.md#L122-L145)
- 通道分别报告卡片送达和用户答复。答复要匹配获准回答者及已送达的卡片引用，首次有效答复生效。[通道与回答](https://github.com/KKKKhazix/agent-autoloop/blob/b9065d0b4feb37b694359803c1335c98888ce177/docs/protocol.md#L289-L310)

## Matrix 怎样重试写入和续读

- Client-Server API 用事务编号识别重传，作用域是同一设备和同一 HTTP 端点。事件同步另用 `next_batch` 作为下一次读取的 `since`，写入去重和读取进度各有标识。[Matrix v1.13 事务编号](https://spec.matrix.org/v1.13/client-server-api/#transaction-identifiers) · [增量同步](https://spec.matrix.org/v1.13/client-server-api/#get_matrixclientv3sync)

## A2A 怎样区分通知和状态

- A2A 支持轮询、流式更新和推送通知。客户端收到通知后可用 `GetTask` 读取任务现状、产物及可选历史。规范对历史消息的完整性另有说明。[A2A 1.0.1 更新机制](https://a2a-protocol.org/v1.0.1/specification/#35-task-update-delivery-mechanisms) · [任务读取](https://a2a-protocol.org/v1.0.1/specification/#313-get-task) · [消息与产物](https://a2a-protocol.org/v1.0.1/specification/#37-messages-and-artifacts)

## 对协枢设计的影响

接口按接入方角色授权。来源报告自身消息，用户在当前入口作答，原会话和看板均可在获准范围内补读。写入回执、已读确认和业务结果分别核对。原任务流程继续负责调度、审批和执行，具体传输扩展可随接入场景选择。[HTTP 接口草案](../http-api.md)
