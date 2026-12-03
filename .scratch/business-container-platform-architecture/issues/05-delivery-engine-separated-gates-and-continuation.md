# 05 · 新交付核跃迁发布、去 3.5s 轮询与只读/副作用门禁分离

- **Status**: Draft
- **Blocked by**: [04-readonly-acceptance-floor-guards-and-wal-eval.md](04-readonly-acceptance-floor-guards-and-wal-eval.md)
- **对应设计**：[design.md §4.1, §4.2](../design.md) · [ADR-0001 D8, D13](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

在新版本交付 Workflow（仅收新单，存量 `autoSinglePr` 与旧 `issueTaskIntake / issueContinuation` 完整保留重放兼容）中同时完成两项核心演进：① **只读与副作用门禁严格分离**（钉住有序门禁清单，杜绝把派审与只读检查包入同一可重试大 Activity 导致重复派审，单列显式核对态）；② **去掉新容器每 Run 3.5s 常态轮询**，改为 Workflow 跃迁落本地持久事件 + 4330 派生驱动态与唤醒 + 影响交付的 `claim/finish` 经持久命令和稳定 Update ID 回送原 Run 终局裁决。

## 范围与改动边界

- **范围内**：
  - 先按“准入 / 候选发布 / 审查反馈 / 合并回读”从 `auto-workflow.ts` 提取零 I/O 纯判断函数；注册新交付 Workflow 类型（保留老类型、Activity/Signal/Update、队列与构建至存量历史安全排空）；
  - **分离式门禁 SPI**：新 Workflow 启动时钉住有序 `(timing, id, implementationVersion, paramsDigest)`；
    - 只读评估 `evaluate`（纯只读 + 携带 `repo/PR/SHA/baseSha/策略/证据标识与有效期`，目标变化即失效；长等走可取消 `watch/heartbeat`）；
    - 带副作用门禁（如独立审查派工 / 触发扫描）显式走 **`ensure-intent → dispatch-once → reconcile(originalKey)`**（键含 `实例/阶段/provider/目标/证据轮次` 且复用原委托，Workflow 保有单写权）；
    - 读取失败或外写回执不明返回显式可核对态，绝不当拒稿或放行；
  - **跃迁事件发布与原 Run 裁决闭环**：Workflow 跃迁产出稳定 `(stream, epoch, sequence)`，Activity 优先落控制端本地持久事件后再推进游标（4330 宕机不阻塞不丢事件，缺号暂停该流补齐、重复核同载荷）；4330 事务内派生驱动态与 `wake_outbox`；需影响交付进度的 `claim/finish` 从 4330 以持久命令 + 稳定 Update ID 回原 Workflow，由原 Run 审核原会话、claim key 与实际结果事件序号；CI/Orca 邮件等无推送源由单一按来源采集器负责，新旧实例按引擎版本互斥；
  - 补充新历史重放测试夹具（覆盖清单升级、候选/基线中途变化、派发回执丢失、断 4330 跨夜恢复）。
- **范围外**：不修改存量 `autoSinglePr` 与旧 `issue-continuation` 运行逻辑；不从 Workflow 沙箱动态读 DSH、磁盘或实时配置。

## 验收条件（AC）

1. **防重复派审与显式核对**：故障注入验证“A 派审成功后 B 失败重试”零重复派审；派发回执丢失沿原键只读核对不重发；证据读取失败进显式核对态不误判 `pass/reject`。
2. **断 4330 跨夜恢复与零 3.5s 双脑**：新交付实例不启动每 Run 3.5s 轮询；模拟 4330 停机跨夜后恢复，所有跃迁事件按游标无漏补齐且 `claim/finish` 经稳定 Update ID 由原 Run 核验裁决，重复投递零重复派工。
3. **新旧历史全量重放**：78 事件、旧轮询、模糊反馈、旧 `intake/continuation`、`#203` pre-gateway 历史及新增 4 类新历史重放 100% 通过，16 场景 `npm run experiment` 全绿。
