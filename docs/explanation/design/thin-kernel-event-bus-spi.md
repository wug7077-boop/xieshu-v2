# 薄内核、事件总线与分离式门禁 SPI 设计

[ADR-0001](../../adr/0001-thin-kernel-event-bus-spi.md) 记录总体决策。本页说明三层身份怎样接到可独立运行的业务、事件总线和接入端。

## 进程与依赖

| 边界 | 实现 |
|---|---|
| 纯领域与契约 | `src/domain/` 和 `src/platform/contracts/` 表达规则与可序列化契约。`src/control/` 组装业务用例和 SQLite 存储。`src/business/acceptance/` 实现独立只读验收定义。 |
| Temporal | `src/engine/` 的 Workflow 在 V8 沙箱裁决，Activity 调用 GitHub、Orca 或本地存储适配器。已有 Workflow 类型、Activity 名称和补丁历史保持可重放。 |
| 4330 沟通控制端 | Node.js 纯 ESM 回环服务持有登记和对话投影，独立于 Cordis/DSH。可信本地 CLI 复用相同写入用例，登记库事务记录业务事实与变更序列。 |
| 4328 工作台 | DSH 按 profile 管理页面和服务端路由。页面壳来自 `workbench-shell`，`daemon-client` 支持固定 origin 的服务端代理。浏览器只调用同源代理，凭据留在服务端。 |
| 外部 IM | `bin/im-connector.mjs` 与 `src/adapters/channels/` 只使用 Node.js 内建能力，以独立低权系统身份运行。进程只获得自己的配置、数据目录和 `source` token，直连固定的 4330 回环 origin 并拒绝重定向。 |

C0 约束纯领域依赖，C1 约束 Workflow 与 Activity，C2 隔离后端和宿主及业务内部模块，C3 隔离浏览器入口，C4 控制 Hook 依赖闭包。参见[模块依赖规则](../../reference/architecture.md#模块依赖约束)与[工作台请求路径](../../reference/dsh-plugins.md#一个请求怎样走过工作台)。

## 身份、事务与 SQLite

- 项目持有稳定仓库身份，命名容器持有业务配置，实例固定定义版本和策略摘要。旧键保留兼容入口。同一 Issue 可以关联单 PR 交付和只读验收实例，线程按各自实例归属。
- 每条登记库连接开启外键。容器、实例与资源绑定通过外键限制删除。退出先写入 `draining`，事务外核验外部资源，在短事务中复核并落墓碑。依赖失联时停在 `draining`。注入分为持久计划、事务外执行与回执写入；符合条件的定稿和原会话确认在同一事务提交。
- `registry.sqlite` 和源仓 `writer-claims.sqlite` 使用 `journal_mode=DELETE`。资源绑定与只读工作树标记跨库同步落地。实测矩阵覆盖无 sidecar 的只读冷启动、热日志恢复和写权竞争。[退出与日志矩阵](../../reference/architecture.md#项目接入和退出)
- 控制端用线程、主体和操作键识别命令，载荷摘要不匹配返回 409。外部 IM 在自己的库按 `(source, tenant, external_message_id)` 去重，持久化凭据指纹及含指纹的原操作键。同一 ID 的逐字节重放返回缓存回执。SQLite 只允许一个进程领取首次 POST，回执不明和派发租约过期后都沿原键只读回查线程事件，并比对配置的 4330 主体和完整的规范化留言。查询请求的 nonce 按来源和租户登记到签名过期。每个连接器从独立的操作员凭据目录获得仅覆盖其配置线程的 token。

## 事件总线与两条出站路径

每条沟通事件有线程内 `sequence`。登记库触发器写入跨线程单调的 `change_seq`。4330 用短读事务检查授权、分页并推送 SSE。游标过期时，在同一读快照下取得授权状态与水位。消费者从最后已持久化的编号续读。

`wake_outbox` 留在登记库，根据业务规则唤醒原 Orca 会话。交付推进、续办认领和办结由原 Run 裁决。4328 查看原有投影。 [控制端与自动续办](../../reference/architecture.md#工单主会话自动续办)

`channel-connector.sqlite` 由连接器持有，启用外键并使用 DELETE rollback。每个 `(channel, tenant)` 的消费者按服务端配置核对仓库、线程和外部目标，只从获授权的沟通时间线事件生成通知。通知使用事件 ID、类型和序号等元数据，正文、会话标识与控制操作留在原系统。增量帧的游标与意图同事务提交。快照按每批最多 200 条意图渲染、计算摘要和暂存，每批事务提交后让出事件循环。一条发布标记与游标、水位同事务提交后，整批意图才可派发。进程中断后从上次已发布的游标恢复。

通知的唯一键为 `(channel, tenant, target, event_key, render_version)`。快照重读与增量使用同一个事件 ID，复用原意图。派发先领取 `pending → dispatching`，再在事务外调用供应商。明确送达或拒绝后短事务写入回执。超时、缺消息键和派发进程中止进入 `uncertain`，只以原键查询。查询 404 在尝试预算内保留待核状态，明确无法核对或达到次数上限后进入 `manual-required`。外部已读回执只写该行的 `read_at`；Orca 已读位置、唤醒、续办和审批由各自的控制端路径办理。 [部署与 HTTP 协议](../../how-to/operator-communication.md#独立外部-im-连接器)

## 门禁与原 Run

`deliveryCoreV2` 在启动输入中固定有序门禁清单与摘要。只读门禁提供 `evaluate/watch`，证据绑定仓库、PR、候选 SHA、基线和策略。派审等有副作用的门禁先登记意图，至多派发一次，并以原键核对不明回执。失败或待核对都有明确的业务状态。

v2 Workflow 的持久跃迁按 `(stream, epoch, sequence)` 写入本地库，提交成功后才推进发布序号。4330 恢复后按原游标逐条补投影，遇缺号暂停该流。新 Run 不依赖旧的每 Run 3.5 秒续办和唤醒轮询。`claim/finish` 经持久命令和稳定 Update ID 回原 Run 核对会话、认领键与结果事件序号。

受管项目的首次普通单 PR 启动默认走 `deliveryCoreV2`。设置 `XIESHU_DELIVERY_ENGINE=v1` 可在首次登记时回退到 `issueTaskIntake` → `autoSinglePr`。既有预留、Workflow 历史与其版本存续。 [门禁契约和版本隔离](../../reference/architecture.md#分离式门禁-spi) · [默认引擎与回退](../../reference/architecture.md#53-受管工单默认交付引擎)

## 实施与验收

| 阶段 | 落地范围 |
|---|---|
| 1 | 工作台页面壳和服务端代理解耦，建立 C0–C4 检查与隔离基线。 |
| 2 | 项目、容器、实例身份，资源外键及分阶段退出。 |
| 3 | 注入与定稿短事务，载荷幂等和 `change_seq` SSE。 |
| 4 | Floor、共享 Git Hook 生命周期、只读验收业务和 SQLite 日志模式实测。 |
| 5 | 分离式门禁、可重放交付核、原 Run 裁决与默认引擎切换。 |
| 6 | 独立低权外部 IM 连接器及 `channel_outbox`，完成架构决策转正。 |

常规验收包括依赖检查、单测与存量历史重放、Temporal 集成回归和基线/候选 16 场景对照。6.1 另用真实 4330 和 `source` 授权验证入站、断线续读、快照水位及进程停机；外部供应商以试验替身生成交付与丢失回执。 [交付验收约定](../../agents/task-card.md)
