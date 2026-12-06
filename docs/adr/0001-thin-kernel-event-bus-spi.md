# ADR-0001 采用薄内核、事件总线与分离式门禁 SPI

**状态** Accepted

**日期** 2026-12-05

本文记录平台化完成时的决定。普通工单的 V1 回退与续办契约已由 [ADR-0002](0002-retire-v1-delivery-engine.md) 取代。

平台化实施覆盖 6 个阶段、16 个微步。前 15 步已合入并在主线基线 `6f4025809304aa9db833b657640f787141e9c334` 验证。最后一步 6.1 随本 ADR 交付，在合入候选上完成同一主线基线的对照验收。 [技术设计](../explanation/design/thin-kernel-event-bus-spi.md) · [架构约定](../reference/architecture.md)

## 决策

| 层 | 决定 |
|---|---|
| L0 薄内核 | 领域规则与 `src/platform/contracts/` 接收显式输入。控制端在短同步事务内提交已裁决写入、幂等回执和变更事件。外部文件、进程和网络操作在事务外执行。卸载以 `draining` 冻结接入，事务外核验后在短事务内复核并留下墓碑。 |
| L1 共享资源与护栏 | `resource_bindings` 持久记录资源占用，外键限制删除。源仓 Git 公共目录中的 `writer-claims.sqlite` 裁决跨容器排他的物理写权。共享钩子按安装指纹和需求方生命周期维护。部署态的 `writer-claims.sqlite` 和 `registry.sqlite` 都使用 SQLite DELETE rollback journal。 |
| L2 业务容器与交付 | 采用 `Project → Container → Instance` 三层身份。Issue、PR 是外部关联，实例固定自己的业务定义和策略摘要。Floor 叠加时拒绝集取并、严格允许集取交。`src/business/acceptance/` 提供零 writer 能力的独立只读验收业务。受管普通工单默认使用 `deliveryCoreV2`，首次开工可用 `XIESHU_DELIVERY_ENGINE=v1` 回退，已登记任务保留原引擎与历史。 |
| L3 事件总线 | 4330 是独立的纯 ESM 进程。它从登记库按跨线程 `change_seq` 分页推送 SSE，支持 `Last-Event-ID` 与授权快照水位。可信本地 CLI 与控制端复用本地用例。`wake_outbox` 由控制端持有，负责经专属 Orca 发件终端唤醒原会话。 |
| L4 多端接入 | 4328 工作台由 DSH 装配，经服务端代理调用 4330。外部 IM 使用独立低权进程 `bin/im-connector.mjs` 和 `src/adapters/channels/`，以限范围的 `source` 凭据走 4330 回环 HTTP，只读和普通留言。连接器在自己的 SQLite 中以 `channel_outbox` 持久化出站意图并沿原键核对送达。 |

## 取舍

- Cordis 同进程插件可以接触宿主权限。将外部 IM 放到独立系统身份和进程后，可单独控制它能访问的文件和凭据，启停也与 4330、4328 和交付 Worker 无关。 [DSH 装配边界](../reference/dsh-plugins.md) · [连接器配置](../how-to/operator-communication.md#独立外部-im-连接器)
- 统一的本地写入路径和持久游标同时服务控制端与可信 CLI。工作台对已迁移到 HTTP 的写入沿原操作键核对，避免切换本地入口造成授权与回执漂移。 [控制端与事件总线](../reference/architecture.md#工单控制进程)
- DELETE 日志模式让没有 WAL/SHM sidecar 的冷库可从只读目录打开，符合 Git Hook 与验收树的权限矩阵。跨库资源绑定继续用两个 DELETE 库的同步事务。 [日志模式实测](../reference/architecture.md#项目接入和退出)
- 交付核固定有序门禁清单。只读 `evaluate/watch` 可以重查，有副作用的门禁用 `ensure-intent → dispatch-once → reconcile(originalKey)` 保存意图并按原键核对。新引擎用持久跃迁驱动投影，认领与办结由原 Run 核实。外部渠道的送达、已读、业务认领和批准分别有各自的证据。 [分离式门禁与原 Run](../reference/architecture.md#分离式门禁-spi)
