# 调查事实记录：i3-coupling-and-long-tx-defects

## 稳定引用与适用基准

- 原决定：inv-baseline-i1-i4-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_1972f4f8599e / ctx_c6efee19034b
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：0e33e0ae4c6e42382d15cdf6c49842d13f4489ac:.scratch/business-container-platform-architecture/spec.md（blob 6ecacdfcab854d2ff76870e46c12d0fc41f9fc98）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

核实 5 处核心耦合与两处真实存量事务缺陷：① src/domain/project.mjs:3,38-89 REQUIRED_KEYS 与 projectDigest 被 16 个源码文件硬依赖，拆分时必须保留单 PR 容器兼容视图及 issuePolicy->issueAdmission、pathAllowlist->allowedPaths 回落；② src/domain/communication.mjs:65 同 Issue 用 issueTaskId(repo,issue) 致多业务撞 communication_threads.thread_id 主键，独立 task 直用 task 名不含 repo 致跨仓撞键，须以 (project_id,container_id,instance_id) 为权威且仅在单默认实例时兼容旧 threadId；③ 存量高危缺陷：src/control/project-injection.mjs:329 是全仓唯一 transactionAsync，在 BEGIN IMMEDIATE 写锁内 await 外部 Orca/Git/Hook/文件写入且吞错仍提交，须拆为短同步预留+事务外幂等注入+短同步回写并彻底移除 transactionAsync；④ 存量缺陷：src/control/issue-approval.mjs:31,79 存在双事务撕裂（先落 issue_approvals 再开第二事务写 thread.finalization），应合并入单短事务并保留无 session 与幂等补确认语义；⑤ src/control/flow-plugins.mjs 仅 global/repository 两级且把三大强制护栏当可关闭布尔项，须在兼容旧 CLI/ID 下受平台/项目 Floor 约束。

## 受影响条目

- {
  "id": "D3",
  "reason": "src/domain/project.mjs:3,38-89 被 16 个源码文件硬依赖，须作为单 PR 容器兼容视图保留并维持 issuePolicy->issueAdmission 与 pathAllowlist->allowedPaths 回落"
}
- {
  "id": "D4",
  "reason": "communication.mjs:65 同 Issue 撞 communication_threads.thread_id 主键、独立 task 不含 repo 致跨仓撞键"
}
- {
  "id": "D5",
  "reason": "flow-plugins.mjs 仅 global/repository 两级且把三大强制护栏当可关闭布尔项，须接入 Floor 约束"
}
- {
  "id": "D8",
  "reason": "暴露存量高危缺陷：project-injection.mjs:329 为全仓唯一 transactionAsync 且在 BEGIN IMMEDIATE 内 await 外部写入并吞错仍提交；issue-approval.mjs:31,79 存在双事务撕裂"
}

## 已回答的调查问题

- I3 "src/domain/project.mjs、src/domain/communication.mjs:65、src/control/project-injection.mjs:329、src/control/issue-approval.mjs:31,79 及 flow-plugins.mjs 中硬耦合单 PR 字段或长事务的精确影响面与兼容别名边界是什么？"

## 原始证据

来源："src/domain/project.mjs:3,38-89, src/domain/communication.mjs:65, src/control/project-injection.mjs:329, src/control/issue-approval.mjs:31,79, src/control/flow-plugins.mjs (commit 4449fafa2b2ecc7e3fa64d185321b98f9a6c9486)"

```text
worker_done ctx_c6efee19034b: REQUIRED_KEYS 与 projectDigest 被 16 文件硬依赖；communication.mjs:65 撞 thread_id 主键及跨仓撞键；project-injection.mjs:329 为全仓唯一 transactionAsync 且在 BEGIN IMMEDIATE 内 await 外部写入并吞错仍提交；issue-approval.mjs:31,79 双事务撕裂；flow-plugins.mjs 将三大强制护栏当可关闭布尔项。
```
