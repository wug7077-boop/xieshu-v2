# 调查事实记录：r2-i4-rollout-priorities-and-tx-repro

## 稳定引用与适用基准

- 原决定：inv-live-bench-4449faf-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_57ed8ace7720 / ctx_6595e347b672
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：e97b3dd3711f71166f7dc85b1e79340b804b6ceb:.scratch/business-container-platform-architecture/spec.md（blob 7dc8dc0fd5b013159710e06b0375e23cfa14d78d）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

实跑复现了两处事务缺陷（project-injection.mjs:329 暂停夹具 Orca 查询时第二 BEGIN IMMEDIATE 100ms 超时实等 103.34ms 报 SQLite 5；issue-approval.mjs:35,79 故障注入复现决定已提交/原会话未定稿中间态，同决定 ID 重试可补齐定稿）。结合四项实测对渐进微步的精确修正建议：① 微步 1.1 固化本次 16 场景与候选对照，另列旧版 autoSinglePr/issueTaskIntake 可重放历史与新 Worker 消费前历史验收；② 微步 3.1 优先落地注入三段拆解（移除 transactionAsync）与原会话审批单事务原子化；③ 微步 4.1 将「区分 SQLite 不可读 vs 无绑定 vs 策略关闭、消灭长锁下 Stop/PreTool 静默 fail-open 与 Clarification 误注入」升为 A 类高优正确性修复，先剥离 Stop/Clarification 对 wake-outbox/smol-toml 的只读闭包依赖，再按受管/无绑定/不可读/负载分设延迟阈值；④ 微步 4.2 维持 writer-claims rollback，registry 先缩事务并按实际部署 UID/目录权限决定 journal mode。

## 受影响条目

- {
  "id": "D8",
  "reason": "实跑复现 project-injection.mjs:329 阻塞第二 BEGIN IMMEDIATE 实等 103.34ms 报 SQLite 5，以及 issue-approval.mjs:35,79 决定已提交但原会话未定稿中间态"
}
- {
  "id": "D16",
  "reason": "基于实测数据微调微步 1.1/3.1/4.1/4.2 优先级与验收口径：微步 4.1 须优先消灭长锁下 Stop/PreTool/Clarification 静默放行/误注入正确性缺陷，先拆只读登记与发件闭包再立分场景延迟阈值"
}

## 已回答的调查问题

- I4 "结合实测数据，微步 1.1（重放安全网）与微步 3.1/4.1/4.2（长事务、Hook 胖闭包与 WAL 决策）中哪些存量缺陷应优先前置修复或调整验收阈值？"

## 原始证据

来源：".scratch/business-container-platform-architecture/research/baseline-4449faf-live/transactions.log, report.md#I4"

```text
transactions.log reproduced: project-injection.mjs:329 paused Orca lookup -> second BEGIN IMMEDIATE (100ms timeout) waited 103.34ms and failed SQLite 5; issue-approval.mjs:35,79 fault injection reproduced committed approval with unfinalized thread, retry with same decisionId completed finalization without re-reading issue.
```
