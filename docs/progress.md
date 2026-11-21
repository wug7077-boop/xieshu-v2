# V2 实施进度

本页记录最近验收的产品基线、覆盖范围和下一项建议。功能合入并获得运行证据后更新相应条目，保留指向具体提交、试验轮次和归档的链接。方案的取舍与阶段出口见[三层重设计原提案](history/redesign-proposal.md)，旧仓规则的复用入口见[架构说明](architecture.md#旧仓仍可复用的业务规则)。

## 已验收基线 · 2026-11-21

五个产品 PR 已依次合入 `wug7077-boop/xieshu-v2` 的 `main`，逐次核对过合入文件树与批准的候选。最后一项合入后的产品基线为 `36b967b2ab09c13a4f6bb16c4e64197d5291e1d7`。[基线提交](https://github.com/wug7077-boop/xieshu-v2/commit/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7)

| 已完成 | 验收证据 |
|---|---|
| 提取候选与授权规则，建立 V1 影子回放及 Temporal 历史重放 | r004、r007 的处置逐步可查；真实试点 PR #1 经人工批准后按 H2 合并，78 个历史事件可离线重放。[产品 PR #1](https://github.com/wug7077-boop/xieshu-v2/pull/1) · [首个试点及回放数据](history/single-pr-pilot.md) |
| 用 Orca 会话发现候选、投递 CI 反馈，由 Temporal 驱动单 PR | 两个独立的真实试点分别走到首绿待批准、红灯后原会话修复再待批准。截至本次基线两项 PR 均开放。[产品 PR #3](https://github.com/wug7077-boop/xieshu-v2/pull/3) · [首绿试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/2) · [返修试点](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3) |
| 以项目清单配置仓库、允许路径和必需检查 | 在第二个仓库交付了 V2 自身的工单 #2，产品 PR #4 已合入，工单已关闭。[产品 PR #4](https://github.com/wug7077-boop/xieshu-v2/pull/4) · [工单 #2](https://github.com/wug7077-boop/xieshu-v2/issues/2) |
| 每次迭代运行两版对照，用 DSH 插件查看三层轨迹 | 固定场景覆盖首绿、返修、重复候选、反馈写入结果不确定。人和 agent 可读取同一份步骤投影，按层定位首处分叉。[试验与归档 PR #5](https://github.com/wug7077-boop/xieshu-v2/pull/5) · [工作台 PR #6](https://github.com/wug7077-boop/xieshu-v2/pull/6) |

基线通过 59 项自动化测试。推入 `main` 后，GitHub 用推送前后的提交对照，四个场景的业务步骤及结果一致。GitHub 自动将报告追加到 `experiment-history`；归档的 manifest 和 HTML 已逐字节与 Actions 产物核对。工作台从归档回读到返修场景的 64 个事件和 22 个内部步骤。[基线试验](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44864990159) · [自动归档运行](https://github.com/wug7077-boop/xieshu-v2/actions/runs/44865077325) · [永久记录](https://github.com/wug7077-boop/xieshu-v2/tree/9eb45007ea021e0d50c0787c86ae83a04f92ce23/runs/36b967b2ab09c13a4f6bb16c4e64197d5291e1d7/44864990159-1)

## 试验能说明什么

当前四场景实际运行 Temporal、受测版本的候选读取适配器和合并门禁。Git、Orca、GitHub 的外部响应及人工批准输入使用本地夹具。真实返修试点另有独立的 GitHub 证据。旧的精简归档只展示当时保存的业务摘要。调试模块最初提出的流程定义静态对比仍是设计资料；已交付的工作台聚焦实际执行轨迹。[试验夹具](../test/integration/measured-activities.mjs) · [调试模块原评估](history/flow-debug-assessment.md) · [工作台使用方法](../README.md#试验可视化工作台)

## 下一步建议

优先补足返修反馈的试验证据。产品已有 Orca `sendFeedback` 适配器，固定场景的反馈发送仍由模拟 Activity 返回结果。建议在夹具中调用真实适配器，记录候选及原会话核对、发送意图和外部回执。验收时模拟“已发送、回执丢失”，重启 Worker 后核对同一操作的实际发送次数为一，并在工作台展开待核对的原因。[反馈适配器](../src/agents/orca.mjs) · [当前四场景](../test/integration/auto-workflow.integration.cjs)

多切片并发、跨主题工作区写入排他、lead 更换，以及 V1 在途任务排空与退役，仍按原提案的阶段出口单独验收。继续复用 Orca；首个实际任务确需脱离 Orca 运行时，再评估 ACP 接入。[四阶段迁移方案](history/redesign-proposal.md#从现在切到-v2)
