# 三层职责和迁移边界

| 层 | 谁持有事实 | 协枢的职责 |
|---|---|---|
| 模式 | Orca 持有工作树、结构化会话及消息投递回执 | 绑定已派发的工作区和会话，将提交回报及失败反馈关联到原任务 |
| 领域 | Git、GitHub Actions、人工决定和可信检查分别持有外部事实 | 核对仓库、PR、候选 SHA、验收范围及授权。检查过 H1 不授予 H2 的合并权 |
| 引擎 | Temporal 持有 Workflow 历史、运行阶段、等待与恢复 | 在 Workflow 中决定下一步，通过 Activity 执行外部读写，保留原操作的稳定标识 |

当前复用 Orca，直到第一个实际任务需要在没有 Orca 的主机上运行时再接入 ACP。产品仓库维护一套构建和 CI。v1 继续服务已有任务，本仓库独立发布；每个任务只有一个控制写入的工作流。

## 首轮验收

真实试点的 H1 检查失败，原会话提交 H2。Worker 离线期间收到事件，恢复后识别重复事件和迟到 H1。用户批准 H2 后，合并以该 SHA 作为服务端前置条件。启动试点时保留的历史有 78 个事件。[PR 与检查](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)

在独立仓中先验证历史兼容，再验证首轮绿灯和自动返修两条路径，最终用项目配置交付一个真实工单。每次合并均以该仓库、PR 和候选对应的人工决定为准。

`npm test` 会在本地重放脱敏后的 78 事件历史。fixture 保留事件次序和命令，替换仓库名、工作区及决定标识等示例值；测试不要求 Temporal 服务、GitHub 或 Orca 在线。

## DSH 插件装配

V2 以 DSH profile 作为产品插件的装配入口。首个 profile 位于 `profiles/dsh/experiment.json`。每个可装配包在自己的 `package.json` 声明 `dsh.bundle.patch`、宿主版本和依赖；开发仓用 npm workspaces 连接这些包。宿主通过 Cordis 注入服务并管理路由的生命周期。

| 归属 | 试验工作台中的实际职责 |
| --- | --- |
| `@xieshu-v2/experiment-records` | 提供 `ctx.experimentRecords`。读取试验 manifest、已有 Git 归档和本地捕获，按轮次和历史事件编号提供证据。复用本地试验 CLI 启动当前版本的对照，向页面提供运行状态。 |
| `@xieshu-v2/experiment-workbench` | 注入记录服务和 DSH 的 `webServer`，装配中文试验页面、轨迹查询和同源的本地试验启动入口。停用页面后，其他插件仍可调用记录服务。 |
| `@xieshu-v2/experiment-trace` | 普通 JS 库。CLI 和记录服务复用同一份轨迹投影、跨版本比较及首处分叉判定。 |

三层职责沿用现有边界。Orca 持有模式层会话；领域层核对候选、证据和批准；Temporal 持有可重放的工作流历史。需要在宿主中发现、独立启停或替换的能力通过 DSH 服务公开。纯规则通过普通库共享。Temporal Workflow 只依赖可重放逻辑，外部交互通过 Activity。现有单 PR 交付和试验 CLI 都可独立运行。

新增插件时先确定事实所有者，再决定复用已有服务、共享库或增加 bundle。插件声明必需服务，profile 负责组合与配置。用真实 Cordis 宿主验证挂载、卸载、重新装配及对使用方的影响。[DSH 服务与依赖](https://deepseek-harness.github.io/deepseek-harness/develop/framework/service) · [DSH 组合包与 profile](https://deepseek-harness.github.io/deepseek-harness/develop/basic/publish)

试验工作台面向三层交付流程。模式层定位候选回报与返修反馈，领域层定位发布、验收与合并，引擎层定位调度、计时、批准 Update 和终态。每个可回读的步骤关联同次运行的事件号。新试验额外把候选适配器和合并门禁的受测结果绑定到 Temporal Activity；历史缺证据的位置保留其可见粒度。
