# AC1：交付阶段兼容与安全降级实证记录

[回到主题入口](../spec.md)

本文记录如何从 `src/engine/delivery-core-v2.ts` 与 `src/engine/slice-pr-delivery.ts` 结合真实门禁清单提取可达阶段，以及在参考基准与审查复测中发现并修复的只读投影缺陷。

## 一、四类消费者的语义边界（不合成全局枚举）

| 消费者 | 所在模块 | 职责与阶段语义 | 未知/异常/不可达阶段的降级约束 |
|---|---|---|---|
| 普通单 PR 在线读取 | `packages/experiment-records/src/live-deliveries.mjs` | 只读核对普通单 `deliveryCoreV2` 的实时查询与终态结果 | `queryStatus='unavailable'`、`phase=null`、`mergeSha=null`、`githubReadback=null`，保留已核实历史 `binding`/`candidateSha` |
| 切片父/子在线读取 | `packages/experiment-records/src/live-slice-pr-delivery.mjs` | 子 Run 区分固定切片（`maxRepairs=0`）与可修复分裂切片（`mode='split' && maxRepairs=1`）；父 Run 区分 `split` 与 `combined` 模式并逐项核对子完成回执 | 不可达阶段与异常值返回 `null`，在线查询降级 `queryStatus='unavailable'`；缺少已核实子合并回执不得判定 `merged`（运行中降级 `null`，终态降级 `needs-attention`） |
| 沟通 `schedule` 守门与驱动投影 | `src/control/communication-schedule-guard.mjs`、`src/domain/main-agent-drive.mjs`、`src/control/delivery-transition-consumer.mjs` | 仅在等待 Worker / 独立审查回报（`discovering-candidate`、`awaiting-repair-candidate`、`awaiting-base-sync`、`awaiting-review`）且有效续办激活时拦截 `schedule` | 未知/异常阶段不判 `TERMINAL`、不判 `WAITING_EXTERNAL`、不误拦 `schedule`、不压制真实 `RUNNABLE` 待办、不写 `mergedDelivery` 或结清在途唤醒 |
| 旧历史回读 | `live-deliveries.mjs`、`live-issue-registration.mjs`、`main-agent-drive.mjs`、`test/replay-history.test.mjs` | 保留 V1 `autoSinglePr`、`issueTaskIntake`、`deliveryTerminalPhase`（`CANCELLED`/`TERMINATED`/`FAILED`/`TIMED_OUT`）与 V2 切片归档可读 | 旧登记 Run 未知查询阶段回退至已核实历史高亮事件阶段；未知终态返回 `undefined` |

## 二、基准与审查复测中发现的只读缺陷与修复

| 编号 | 复现基线 | 实测反例与缺陷现象 | 最小修复 | 回归用例 |
|---|---|---|---|---|
| D1 | `ff3430f` | 普通单 `deliveryCoreV2` 在非 `merged` 阶段（如 `awaiting-approval`）携带 `mergeSha` 或 `merged` 缺少 `pr`/`sha`/`mergeSha` 时，`live-deliveries.mjs` 仍返回 `confirmed` 与 `githubReadback.merged = true` | `ordinaryDeliveryCoreState` 拒绝非 `merged` 携带 `mergeSha` 及不完整 `merged` 状态；`read()` 二次核验 `state.phase === 'merged'` 与完整 `pr`/`candidate`/`mergeSha` | `test/delivery-phase-compatibility.test.mjs` AC1.1 |
| D2 | `ff3430f` | `live-slice-pr-delivery.mjs` 的 `corePhases` 开放了切片不可达的 `awaiting-review-risk-decision`，且对固定切片（`maxRepairs=0` / `combined`）开放了 `sending-feedback` 与 `awaiting-repair-candidate` | 拆分为 `fixedCorePhases` 与 `repairCorePhases`，移除 `awaiting-review-risk-decision`，仅在 `mode === 'split' && maxRepairs === 1` 时放行修复阶段与 `attempt === 2` | `test/delivery-phase-compatibility.test.mjs` AC1.2 |
| D3 | `9d0f76e`（审查复现） | `SHA.test([SHA_M])` 触发正则隐式转字符串：`mergeSha: [SHA_M]` 返回 `confirmed`/`merged`/`githubReadback.merged = true`；`sha: [SHA_A]` 抛出 `TypeError: state.sha.toLowerCase is not a function` | `live-deliveries.mjs` 全量收紧 `matches`/`isSha`/`isHash` 先校验 `typeof value === 'string'`；`slicePrCoreState` 同步校验 `repair` 的 `target.reportId` 与 `state.reportId` 原始类型 | `test/delivery-phase-compatibility.test.mjs` AC1.1 / AC1.2 |
| D4 | `9d0f76e`（审查复现） | 运行中切片父 Run 仅有事件 #1 `STARTED`（0 条子合并回执）时，查询返回 `phase: 'merged'` 被 `live-deliveries.mjs` 报为 `merged` + `confirmed`；未知阶段查询 `queryStatus` 仍为 `confirmed`；`split` 模式接受 `combined` 专属 `preparing-integration`/`integration-blocked` | `slicePrProjection` 按模式区分父 Run 可达阶段；运行中查询宣称 `merged` 但缺少全部子 Run `mergeSha` 回执时降级 `phase = null`；`live-deliveries.mjs` 在 `slicePrType` 查询降级 `phase === null` 时将 `queryStatus` 置为 `unavailable` | `test/delivery-phase-compatibility.test.mjs` AC1.2 |
| D5 | `681027e` 前复测（审查复现） | 切片父 Run 第 16 条子完成回执缺失 `result.target` 与 `result.sha` 时，`coreMatches` 访问 `result.target.pr` 抛错；篡改 `target.repository`/`target.baseSha`/`target.policyDigest` 仍被计入合并回执并返回 `merged` | 在 `slicePrProjection` 处理 `childWorkflowExecutionStarted` 时记录已校验的 `pinnedTargets`（`repository`/`branch`/`baseSha`/`policyDigest`），子完成回执严格校验 `target` 为非数组对象、`matches(sha, result.sha)` 及全部启动绑定字段一致，损坏或冲突时不抛错且降级 `needs-attention` | `test/delivery-phase-compatibility.test.mjs` AC1.2 |

## 三、源码变异反例与静态提取规则边界（AC1.5）

`test/delivery-phase-compatibility.test.mjs` 解析 `src/engine/delivery-core-v2.ts` 与 `src/engine/slice-pr-delivery.ts` 的 TypeScript AST，覆盖两类反例：

### 1. 消费者漏接反例（4 类）

1. 普通单新增 `awaiting-canary-check` -> AST 自动发现，普通单在线读取返回 `unavailable / null`，契约测试捕获漏接。
2. `gateChanged` 将普通清单的 `candidate-base` 映射到 `awaiting-policy-check`（对应历史上 `0db7d09d` 漏接 `awaiting-review` 的同类缺陷）-> AST 仅将其计入普通单可达集（切片清单无此门禁，不误报），普通单在线读取捕获漏接。
3. 切片路径新增 `awaiting-slice-rebase` -> AST 自动将其计入 `sliceFixed` 与 `sliceRepairable`（不计入普通单），`slicePrCoreState` 返回 `null`，捕获漏接。
4. `slice-pr-delivery.ts` 父 Run 新增 `awaiting-slice-signoff` -> AST 自动将其计入 `split` 与 `combined` 可达集，`slicePrProjection` 返回 `null`，捕获漏接。

### 2. 静态提取规则边界与显式报错（3 类未支持写点）

提取器不实现通用 TypeScript 解释器，只直接解析字面量、既有条件分支、`stagePhase` 映射与 `gateChanged`/`close` 既有形式；对有实际漏检风险但未支持的写点，**带源码文件与行列号直接抛错失败**，而非静默跳过：

1. shorthand 写点 `{ phase, verdict: 'wait' }`（除已专项处理的 `gateChanged`/`close` 内合法写法外）-> 抛出 `shorthand phase 写点 (delivery-core-v2.ts:<line>:<col>)`。
2. 带引号或计算属性键 `{'phase': 'awaiting-probe'}` -> 抛出 `带引号/计算属性 phase 写点 (delivery-core-v2.ts:<line>:<col>)`。
3. 直接属性赋值 `state.phase = 'awaiting-probe'`（或 `state['phase'] = ...`）-> 抛出 `直接 phase 赋值 (delivery-core-v2.ts:<line>:<col>)`。

> 保守边界说明：本契约测试能覆盖规范写点及上述三类高风险未支持语法；若未来代码通过任意间接变量传递、对象展开合并外部函数返回值或运行期动态拼接键名写入 `phase`，仍需结合行为测试与人工评审核对，不应宣称“后续任何新增必被静态提取自动捕获”。
