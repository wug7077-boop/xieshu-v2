# 调查事实记录：i1-replay-and-experiment-baseline

## 稳定引用与适用基准

- 原决定：inv-baseline-i1-i4-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_1972f4f8599e / ctx_c6efee19034b
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：0e33e0ae4c6e42382d15cdf6c49842d13f4489ac:.scratch/business-container-platform-architecture/spec.md（blob 6ecacdfcab854d2ff76870e46c12d0fc41f9fc98）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

4449faf 仅接入 7 份离线重放夹具（single-pr-78-events[78]、idle-poll-before-watch[136]、awaiting-repair-poll-before-watch[78]、feedback-closed-before-reconciliation[29]、pre-publish-review-before-candidate-rediscovery[27]、#203 两份 pre-gateway：issue-intake[23, 仅只读验收]、issue-continuation[40, 停在首次 sendIssueContinuation]）。存量缺口显著：6 个 Workflow 中 parallelSliceCollection / slicePrDelivery / documentGovernance 零离线重放夹具；gate-runs 3 份未接入重放；全仓 29 处 patched(...) / 25 个唯一 ID（auto-workflow.ts 26 处/22 ID、issue-continuation.ts 2、issue-intake.ts 1）中仅 4 个有显式 marker、约 15 个缺离线夹具；bin/experiment.mjs:32 离线 16 场景不含 issue-continuation / read-only-acceptance / documentGovernance。

## 受影响条目

- {
  "id": "D13",
  "reason": "新交付核上线前必须先补齐缺失的历史重放夹具，尤其 continuation-wake-consumption-v1、settle-terminal-candidate-continuation-v1 与 claim/finish Update 历史"
}
- {
  "id": "D16",
  "reason": "微步 1.1 需明确补齐重放与 16 场景缺口清单，作为 4449faf 安全网基线"
}

## 已回答的调查问题

- I1 "4449faf 上 78 事件、旧轮询、模糊反馈、旧 intake/continuation 重放夹具与 #203 两份 pre-gateway 历史的完整覆盖清单及缺口是什么？"

## 原始证据

来源："test/replay-history.test.mjs:1-78, test/fixtures/*.json, src/engine/auto-workflow.ts, src/engine/issue-continuation.ts, src/engine/issue-intake.ts, bin/experiment.mjs:32 (commit 4449fafa2b2ecc7e3fa64d185321b98f9a6c9486)"

```text
worker_done ctx_c6efee19034b (Node v24.19.0 / SQLite 3.53.3): test/replay-history.test.mjs 仅 7 份离线重放夹具；parallelSliceCollection/slicePrDelivery/documentGovernance 零重放夹具；gate-runs 3 份未接入重放；29 处 patched/25 唯一 ID 仅 4 个有显式 marker、约 15 个缺离线夹具（含 continuation-wake-consumption-v1、settle-terminal-candidate-continuation-v1、claim/finish Update 历史）；bin/experiment.mjs:32 离线 16 场景不含 issue-continuation/read-only-acceptance/documentGovernance。
```
