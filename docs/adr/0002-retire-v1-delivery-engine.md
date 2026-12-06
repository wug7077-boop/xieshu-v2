# ADR-0002 退场 V1 交付引擎

**状态** Accepted

Stage 1 已将普通工单、切片发布、只读验收、父单协调和固定迭代试验迁到 V2。Stage 2 删除 `autoSinglePr`、`singlePrWorkflow`、`issueTaskIntake` 的 Workflow 实现、`runBoundTask` 和 `XIESHU_DELIVERY_ENGINE=v1` 回退入口。旧外部演练工具已在 Stage 0 移除。退场收口后，普通工单在同一个 `deliveryCoreV2` Run 内持有工作树、候选、门禁意图和批准，后续维护只需验证这条交付路径。

| 阶段 | 迁移 |
| --- | --- |
| Stage 0 | 移除 V1 外部演练仓和 `bin/replay-v1.mjs`。[#340](https://github.com/wug7077-boop/xieshu-v2/issues/340) · [PR #341](https://github.com/wug7077-boop/xieshu-v2/pull/341) |
| Stage 1A | 将只读验收和父单协调拆为 `readOnlyAcceptance` 与 `issueCoordination`。[#342](https://github.com/wug7077-boop/xieshu-v2/issues/342) · [PR #343](https://github.com/wug7077-boop/xieshu-v2/pull/343) |
| Stage 1B | 将切片发布的子交付切换到 `deliveryCoreV2`。[#344](https://github.com/wug7077-boop/xieshu-v2/issues/344) · [PR #345](https://github.com/wug7077-boop/xieshu-v2/pull/345) |
| Stage 1C | 将 16 场景矩阵的交付路径切换到 `deliveryCoreV2`，包括 S11 受管工单入口。[#346](https://github.com/wug7077-boop/xieshu-v2/issues/346) · [PR #349](https://github.com/wug7077-boop/xieshu-v2/pull/349) |
| Stage 2 | 删除剩余 V1 启动和续办路径及专属回归，保留 V2 集成和离线重放。[#350](https://github.com/wug7077-boop/xieshu-v2/issues/350) |

## 存量兼容

- `registry.sqlite` 继续使用 `operations.type = 'issueTaskIntake'` 作为工单登记类型。`<任务 ID>-intake` 继续作为登记键。控制端按原 Temporal Run 的启动类型和输入核对续办。遇到退场的 Run 或预留时，操作员沿原登记核对历史并使用新工单开办后续交付。
- 记录服务继续只读打开 `experiment-history` 中的 `autoSinglePr` 归档。旧登记和归档无需转换，存活 Workflow 的类型、Activity 与离线重放证据继续沿用。

## 管理入口与历史回溯

交付管理 CLI 保留 `get` 与 `approve`。旧 `singlePrWorkflow` 的 `event candidate|ci` 和旧 `autoSinglePr` 的 `stop-base-sync`、`reconcile-feedback`、`reconcile-publication`、`reconcile-merge` 随 V1 退场。候选发现、CI 观察和原键对账由同一个 `deliveryCoreV2` Run 执行。首次开工前直接向同一 Temporal 服务回读旧直绑任务键，即使本地登记库没有该行，也会报告原 Workflow ID 和 Run ID 并拒绝重复启动。

本决策承接 ADR-0001 中的平台化交付引擎决策。冻结的 `.scratch/*` 和 [首轮验收记录](../history/single-pr-pilot.md) 保留了当时指向 V1 源码和 78 事件夹具的引用。用 `git show 84847013d863a3b10fcdfc86988b1a2d44cc0074:<path>` 从退场前基线只读回查，例如将 `<path>` 换为 `src/engine/workflow.ts` 或 `test/fixtures/single-pr-78-events.json`。
