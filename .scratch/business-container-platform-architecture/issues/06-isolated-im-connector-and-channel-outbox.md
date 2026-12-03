# 06 ·（延后按需）独立低权外部 IM 连接器与 `channel_outbox`

- **Status**: Draft
- **Blocked by**: [03-tx-fixes-idempotent-commands-and-change-seq-sse.md](03-tx-fixes-idempotent-commands-and-change-seq-sse.md), [04-readonly-acceptance-floor-guards-and-wal-eval.md](04-readonly-acceptance-floor-guards-and-wal-eval.md)
- **对应设计**：[design.md §4.3](../design.md) · [ADR-0001 D11, Q3](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

以**独立低权接入进程**（彻底不进 4330 进程、绝不给 4330 套 Cordis）接入首个外部 IM/Webhook 渠道（如飞书），并落地独立的 **`channel_outbox`**（正式兑现 Q3 定案，与 `#203` `wake_outbox` 严格隔离）：一期只开放**只读查询与普通留言**，完整验证验签时窗、防重放、跨租户拒绝、未知回执核对与双端并发后再按需评估审批扩展，并同步更新正式架构文档、将 `ADR-0001` 转正为 `Accepted`。

## 范围与改动边界

- **范围内**：
  - 独立低权外部接入进程（无权访问 4330 本地凭据目录、SQLite 文件或 Orca 发件终端）：实施签名时窗校验、防重放、`(source, tenant, externalMessageId)` inbox 去重、外部主体映射、服务器绑定目标，以受限最小权限协议入站 4330；
  - 落地 **`channel_outbox`** 表与每渠道独立送达游标：业务事件与出站意图同事务写入，唯一键含 `(channel, tenant, target, event, renderVersion)`，持久化供应商消息键与回执，回执不明沿原键核对、无法核对转待人工处理；严格区分公网凭据、已送达、用户已读、已认领与业务批准（IM 投递成功绝不满足用户认领）；
  - 沿 `#203` 实测 6 类事件、主会话忙、sender 失活、超时未认领与恢复；
  - 架构闭环收口：同步更新 `docs/reference/architecture.md`、`docs/reference/dsh-plugins.md`，将主题草案中的 `ADR-0001` 与设计详述正式合入 `docs/adr/` 与 `docs/explanation/design/` 并转正 `Accepted`。
- **范围外**：一期默认仅开放只读与留言，不自动开放高危 PR 合并或宿主权限实跑批准（须后续显式授权并始终绑定 `repo + PR + 完整 SHA`）；不实现跨业务容器自动编排。

## 验收条件（AC）

1. **进程隔离与安全红线**：外部连接器跑在独立低权进程，4330 零第三方代码注入；验签过期、重放消息、跨租户越界、以及外部端越权请求审批/PR 合并一律被精确拒绝（403）。
2. **出站可靠性与多端并发**：`channel_outbox` 与业务事件同事务提交；模拟供应商回执丢失沿原键核对零重复发卡；两端并发操作按目标版本与 `(operationKey, payloadDigest)` 一次生效、异载荷报 409；验证 `wake_outbox` 与 `channel_outbox` 状态机完全解耦。
3. **零内核修改与文档转正**：审阅 diff 确认 L0 内核、L3 总线核与交付引擎核改动行数 = 0；架构门禁、全量单测、重放、集成回归与 16 场景全绿，`ADR-0001` 转正生效。
