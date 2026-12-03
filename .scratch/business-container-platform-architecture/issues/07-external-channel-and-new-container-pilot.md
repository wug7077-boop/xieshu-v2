# 07 · 架构闭环试点：4330 按需套 Cordis 壳 + 分级外部端 + 新业务容器终验收

- **Status**: Draft
- **Blocked by**: [04-autoloop-event-bus-and-multi-channel-spi.md](04-autoloop-event-bus-and-multi-channel-spi.md), [05-business-container-and-typed-port-composition.md](05-business-container-and-typed-port-composition.md), [06-compiled-plan-runner-and-delivery-gates.md](06-compiled-plan-runner-and-delivery-gates.md)
- **对应设计**：[design.md §1, §5](../design.md) · [ADR-0001 D13](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

用两个真实增量试点对极简收敛后的整套平台架构做端到端闭环验收，同时验证 **D13 延迟绑定 Cordis 策略**：在 4330 纯 ESM `PluginHost` 外部套一层 ~30 行薄 Cordis 适配壳以加载独立分发的外部 DSH bundle，证明**扩一个分级受控外部端**与**扩一条非 PR 具名业务容器**均做到零侵入内核与既有交付业务代码，最后收口正式参考文档并将 `ADR-0001` 转正为 `Accepted`。

## 范围与改动边界

- **范围内**：
  - **延迟绑定验证（30 行 Cordis 薄壳）**：为 4330 纯 ESM `PluginHost` 补齐可选薄 Cordis 适配器，支持以标准 DSH bundle 形态装载外部扩展包（离线 CLI 与 16 场景仍保持零 Cordis 裸调）；
  - **试点 A（扩外部端 + 分级鉴权闭环）**：以独立扩展包实现 1 个非 Web 外部 `ChannelAdapter` 插件（如飞书 Bot 或标准化 Webhook，配置上限 `L1-collaborate` 与外部用户→受托操作人签名映射），挂载 4330 订阅卡片/告警事件并接收回执，纳入四 Tab 插件管理页启停；
  - **试点 B（扩新业务容器）**：在同一受管项目下零改内核新增 1 个非 PR `ContainerDefinition`（如「独立只读巡检/验收容器」或「生产部署验收容器」原型），仅通过挂载极简独立 Workflow、私有 `policy_json` 与 L1 共享资源跑通完整生命周期并写终态标准 `BusEvent`；
  - 沉淀正式文档更新：同步更新 `docs/reference/architecture.md`、`docs/reference/dsh-plugins.md`，将 `docs/adr/0001-thin-kernel-event-bus-spi.md` 状态由 `Proposed` 更新为 `Accepted`。
- **范围外**：不实现跨容器自动串联（留待下一期独立专题）；不合并既有 14 个前端包。

## 验收条件（AC）

1. **零内核改动证明**：审阅本切片 git diff，确认 C2 内核原语（`StoreKernel`、`LifecycleDrainEngine`）、L3 总线核心及 `ManagedPrDeliveryWorkflow` 改动行数为 **0**。
2. **多端双向闭环与越权拦截**：在新增外部端收到标准卡片并提交 L1 问答/调查审批，4328 SSE 与主会话实时同步同一事件序号与推进态；并发点击同一决定经乐观锁先到先得收敛，同 `operationKey` 幂等返回原回执；外部端越权请求 L3 高危写操作（PR 合并）被 HTTP 403 拦截。
3. **同仓多容器并发隔离**：同仓受管代码交付容器与试点新容器并发运行，各自时间线、`policy_json`、`writer_bindings` 与在途状态完全隔离。
4. **全量验证与文档转正**：`npm test`、`npm run check:architecture`、`npm run test:integration`、`npm run experiment` 全绿；`ADR-0001` 正式生效。

## Comments

- 验证了“内核先零框架纯 ESM 落地、按需最后套 30 行 Cordis 壳接外部生态”的高性价比路线。
