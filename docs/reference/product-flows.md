<!-- 从已归档的试验清单与 docs/reference/product-flows.json 自动生成，请勿手改 -->
# 协枢 V2 产品流程与待开发项

依据主线提交 `2edd8442bd7c02bd06cb008e058b57613443bc33` 的试验记录，9 个主编号、9 个可执行场景均通过。[本轮归档][archive] · [自动更新的最新版][latest]

本轮在 Node.js 和临时 SQLite 上执行候选测试，Orca、GitHub 和部署响应使用本地替身。

## 已完成的产品流程

| 场景 | 流程 | 已验收行为 | 证据 |
| --- | --- | --- | --- |
| S16 | 微编排内核规则 | 校验等待项的绑定、步骤依赖、子任务汇合、补偿顺序与候选变化。 | [固定试验][archive] |
| S17 | 单 PR 交付与重启恢复 | 审查返修后按完整 SHA 批准，模拟合并回执丢失并重启，从原 PR 回读合并结果。 | [固定试验][archive] |
| S18 | 审查停损 | 连续三轮打回进入人工等待，接受风险后继续同一候选。 | [固定试验][archive] |
| S19 | 单 PR 异常处理 | 阻断无效 CI、审查和审批证据，收口失败步骤并验证默认守护进程的写入恢复。 | [固定试验][archive] |
| S20 | 并行子任务 | 父任务派发三个子任务，核对汇合与级联取消。 | [固定试验][archive] |
| S21 | 部署互斥与补偿 | 验证环境互斥、生产裁决绑定与拒绝后的预发回滚，阻止旧任务覆盖后续发布。 | [固定试验][archive] |
| S22 | 编排 HTTP 接口 | 核对任务、裁决、资源锁和事件流。 | [固定试验][archive] |
| S23 | 编排看板与隔离 | 通过看板代理展示自定义流程，验证来源与角色限制。 | [固定试验][archive] |
| S24 | 交付回执与入口一致性 | 步骤返回异常时阻断下游，两个入口加载同一适配器。重测和合并回执丢失时只回读原操作，并拒绝错绑回执。 | [固定试验][archive] |

## 待开发的流程产品债

| 待开发场景 | 当前决定与启动条件 | 首版验收 | 证据 |
| --- | --- | --- | --- |
| Issue 定稿与候选验收证据 | 本地冒烟通过。操作员确认真实单工作树试点后，沿现有 Issue、任务卡、候选和 PR 交付流程验证目标路径。 | 从关键假设和原始反例追到正式 Issue 的验收项、登记版本和任务卡，再追到最终候选完整 SHA 上的实际结果、证据、PR CI、批准及合并回执。逐项证据由评审人工核对。 | [试点与验收 #65](https://github.com/wug7077-boop/xieshu-v2/issues/65) |
| 受管项目的工单准入配置 | 项目 CLI 已实现预览与启停，完成真实工单只读预览和隔离生命周期试验。待纳入产品主线，再按项目预览现有工单后启用。 | 接入时能预览现有工单的检查结果。启用时确认规则对新工单生效，停用或卸载后可继续回读已登记任务的工单、方案和验收项。 | [已有单工单交付基线](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/16) · [真实准入试点合并](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/19) |
| 额外会话阻塞候选读取 | 暂缓。保持候选树的唯一会话门禁，交付中只保留原执行会话。若同类阻塞再次影响交付，补明确的流程阻塞原因。只有确实需要原会话返修时在同树另开会话调研，才评估变更权限模型。届时调研会话须获得可强制执行的只读访问，写入权继续绑定原执行会话。 | B 已提交修复，同树额外会话触发门禁。原 Run 留证并等待，期间无新增推送。关闭额外会话后，原 Run 接收修复 SHA 并更新原 PR，反馈累计仍只发一次。 | [真实阻塞记录](https://github.com/wug7077-boop/xieshu-v2/blob/22a8ffbacf696bb60e3ed4bf56da395fcb6c0c42/docs/progress.md#L13) |
| 多切片任务的 lead 接管 | 暂缓。实际出现跨人或跨班推进，且需要收回旧 lead 权限时启动。纳入迁移范围后，先验收交接，再安排 V1 在途任务排空。 | A 已合并、B 正在返修时显式交接。新 lead 在同一父 Run 取得 A 的回执、B 的原会话和待办。Worker 重启后可继续推进，旧 lead 的迟到指令被拒并留证。B 沿原 PR 继续，修复 SHA 通过 CI 并取得独立批准。 | [多切片迁移方案](https://github.com/wug7077-boop/xieshu-v2/blob/22a8ffbacf696bb60e3ed4bf56da395fcb6c0c42/docs/history/redesign-proposal.md#L114) |

[archive]: https://github.com/wug7077-boop/xieshu-v2/blob/experiment-history/runs/2edd8442bd7c02bd06cb008e058b57613443bc33/49767264521-1/manifest.json
[latest]: https://github.com/wug7077-boop/xieshu-v2/blob/experiment-history/docs/reference/product-flows.md
