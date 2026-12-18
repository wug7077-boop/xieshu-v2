# 工作台事件流与多端操作

本文说明 Web 和后续客户端怎样查看有权访问的多个仓库，接收事件，定位原问题或决定，并确认其他端处理后的结果。控制端从同一 SQLite 快照读取执行、沟通和调查记录，不复制第二份待办状态。

## 接入边界

- 4330 只监听本机回环。客户端适配器以获授权的 `operator` 或 `workbench` 身份调用。每个请求均校验仓库和事项权限，已移除的项目不可见。全局配置权限不会增加事件流的业务范围。事件 ID、游标、通知与深链均不授予操作权。
- 4328 的 Web 页面只访问同源代理，凭据保存在宿主。控制端和浏览器代理的地址见下表。写请求使用同源 JSON 并由服务端按原操作检查角色、绑定和幂等条件。
- 将来接入手机时，在可信控制端部署经过身份核验的网关，按登录主体限制仓库和具体操作。设备通知只携带唤醒信号或不透明事件 ID。进入应用后重新获取授权范围、快照和原决定。禁止把宿主机器凭据交给手机、在通知正文里放审批链接密钥，或将本机控制端直接开放到外网。当前实现包含响应式 Web 和服务端订阅契约，不含远程网关及原生推送服务。

| 用途 | 4330 | 4328 同源代理 |
| --- | --- | --- |
| 最近事件和待办 | `GET /v1/activity` | `GET /xieshu/communication/api/activity` |
| 更新流 | `GET /v1/activity/stream` | `GET /xieshu/communication/api/activity/stream` |
| 执行详情 | `GET /v1/orchestrator/runs/{runId}` | `GET /xieshu/orchestration/api/orchestrator/runs/{runId}` |
| 办理决定 | `POST /v1/orchestrator/waits/{waitId}/resolve` | `POST /xieshu/orchestration/api/orchestrator/waits/{waitId}/resolve` |
| 原对话 | `GET /v1/threads/{threadId}` | `GET /xieshu/communication/api/threads/{threadId}` |
| 选择或文字答复 | `PUT /v1/threads/{threadId}/input-requests/{requestId}/answer` | `PUT /xieshu/communication/api/threads/{threadId}/input-requests/{requestId}/answer` |
| 调查批准 | `POST /v1/threads/{threadId}/investigation-approvals` | `POST /xieshu/communication/api/threads/{threadId}/investigation-approvals` |

## 快照、历史与更新

首个请求可带 `repository=owner%2Frepo`。省略时查询所有获授权的项目。历史分页用 `limit`（1 至 100，默认 50）和上一页的 `next` 作为 `before`。返回以下字段。

| 字段 | 含义 |
| --- | --- |
| `events` | 按时间倒序的业务事件。相同时间以稳定键区分。历史上的待办可能已经关闭。 |
| `open` | 当前全部可处理记录，独立于历史页和任务看板列表上限。与历史中的同一发起记录共享 `id`。 |
| `scopeId` | 主体和可见范围的指纹。更新时只可合并同一范围的缓存，变化后清除旧页并重新核对。 |
| `cursor` | 当前权限及数据快照的指纹，仅用于订阅。 |
| `next` | 更早一页的定位符，到底为 `null`。不能作订阅游标。 |

每条记录带 `id`、`kind`、`eventType`、`repository`、`createdAt`、`title`、`summary`。根据来源增补 `task`、`issue`、`runId`、`rootRunId`、`stepId`、`waitId`、`threadId`、`sequence`、`requestId` 或 `decisionId`。展示摘要限长，办理前读取详情。任务筛选按仓库和工单号关联。无工单时以执行树或对话标识区分。不同执行上的审批各自独立。

订阅同范围的 `/stream?after=<cursor>`，重连时也支持 `Last-Event-ID`，请求头优先。服务发送 `event: activity`，`id` 与 JSON 数据中的 `cursor` 相同。更新可以合并，客户端收到后重新读取快照，按事件 ID 去重。断线后先读取最新快照，需要补齐历史时沿 `next` 翻页直至上次已知事件。不要将更新次数计作事件数。授权缩减、断连或切换项目时清除失效范围内的缓存和操作按钮。插件卸载会断开代理订阅。

## 操作与回执

| 类型 | 客户端处理 |
| --- | --- |
| `run`、`message`、`decision` | 进展、对话和决定回执。可跳到原记录，不据此批准。 |
| `reply` | 对照仓库、线程、问题 ID、当前阶段和允许动作。携带唯一 `operationKey`、当前主体 `expectedPrincipal` 和 `answer`（`{text}` 或 `{option}`）。同一问题只能完成一次。 |
| `investigation` | 查看调查版本和范围。已绑定对话时在原卡办理，提交 `decisionId` 与 `revision`。未绑定时只展示可核对的入口。 |
| `review_protocol_error` | 按运行号和等待号回读故障卡。只可取消交付或[修复后重新派审](../how-to/delivery-cli.md#处理审查协议故障)。`retry` 须回传卡片绑定的 `repository` 和完整 `sha`。 |
| `approval`、`review_risk`、`user_input` | 从对应执行中重新读取开放的等待卡及允许动作。提交 `action`、唯一 `decisionId` 及该卡要求的绑定。合并须核对仓库、PR、完整候选 SHA，发布还要核对环境。风险接受需记录理由。见[交付边界](architecture-delivery-flow.md)。 |

另一端先处理时，重新读取原问题或等待卡，展示已处理结果。请求结果不明时保留原操作键，沿原记录核实，不自动生成新键重投。已读仅是浏览器本地的阅读标记，不能关闭待办。桌面提醒由用户主动开启，依赖页面打开、浏览器权限和联网状态。离线期间的记录可在恢复连接后回看。

[快照实现](../../src/control/activity-feed.mjs) · [只读查询](../../src/control/store/activity.mjs) · [多端与授权回归](../../test/activity-feed.test.mjs) · [工作台交互约束](../../test/activity-workbench.test.mjs)
