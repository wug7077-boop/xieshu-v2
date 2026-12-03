# 03 · 修两处本地事务、载荷摘要幂等与 `change_seq` 游标 SSE

- **Status**: Draft
- **Blocked by**: [02-three-tier-identity-fk-and-drain-guard.md](02-three-tier-identity-fk-and-drain-guard.md)
- **对应设计**：[design.md §3, §4.3](../design.md)

## 目标

消灭两处实查高危本地事务缺陷（`project-injection.mjs:329` 在 `BEGIN IMMEDIATE` 内 `await` 外部注入、`issue-approval.mjs:31,79` 双事务中间态），沉淀全仓统一的短同步命令用例 `execute(command, principal, scope, expectedVersion, operationKey)`、**载荷摘要比对幂等回执（同键异载荷 409）**与**跨线程单调 `change_seq` 变更流**（可信本地 CLI 直写 + 4330 内存零可变缓存按游标推 `Last-Event-ID` SSE），并按用例将第一条 4328 稳态写控路由迁至 4330 受限 HTTP（超时/停机返待核/503，严禁自动回退 spawn）。

## 范围与改动边界

- **范围内**：
  - 修复 `src/control/project-injection.mjs:329`：将“计划预留短事务”与“事务外逐项执行外部注入 + 写结果回执”彻底分离，消除长写锁与假回滚；
  - 修复 `src/control/issue-approval.mjs:31,79`：在原绑定会话满足条件时将定稿决定与原会话确认合并进同一短 `BEGIN IMMEDIATE` 事务；
  - 落地统一命令执行原语与 `command_receipts`：幂等键按 `(instance, actor_scope, operationKey)` 唯一并比对 `payloadDigest`（同载荷返回原回执，异载荷报 409 冲突）；跨主体竞争由业务唯一约束/CAS 裁决；并发答复按目标卡版本一次生效；
  - 落地 `change_seq` 单调跨线程变更流：所有影响订阅读模型的本地变更（含可信本地 CLI 与控制进程直写同一登记库）同事务写可回读事件；4330 内存零可变业务缓存，按 `change_seq` 游标分页短读提供 SSE（带 `id` 与 `Last-Event-ID` 补读，越过保留期返回授权快照 + 同读快照水位再续，按主体/范围逐次鉴权）；
  - 按用例迁第一条多端共用写控路由到 4330 受限 HTTP（超时或 4330 停机返回带操作键的待核/503，**绝不自动回退 spawn**）；对尚未迁 HTTP 的过渡子进程收紧环境、参数、输出与超时。
- **范围外**：本切片不改源仓 `writer-claims.sqlite` 事务模式；不强切全库 WAL（留至切片 04 实测决定）；不改 Workflow 命令序列。

## 验收条件（AC）

1. **故障注入全覆盖**：注入测试验证——定稿提交前后中断无双事务中间态、注入部分执行后状态可核对且不锁库、外写成功回执丢失按原键核对不重发、多端并发同答一次生效且异载荷返 409、停接单并发竞态被拒。
2. **CLI 直写与 SSE 无缝续读**：可信本地 CLI 直写变更后，4330 无需进程内通知即可经 `change_seq` 游标向 4328 SSE 推送；断连带 `Last-Event-ID` 精确补读，越保留期返回同快照水位无漏事件；断开订阅不阻塞写事务。
3. **4328 绝不静默回退 spawn**：已切 4330 HTTP 的写控用例在 4330 停机或超时时返回带操作键的待核/503，断言零子进程 spawn；4328 不持管理员通配凭据。
