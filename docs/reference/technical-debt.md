# 技术债登记

本页回答：协枢 V2 当前已确认、暂缓排期处理的平台与交付流程技术债有哪些，各自的影响、实证出处、代码落点及收敛约束是什么。需求拆分与实施排期仍以对应的 [GitHub Issue](../agents/issue-tracker.md) 为主落点；流程场景覆盖与待开发项另见 [产品流程清单](product-flows.md)。

## 登记约定

- 每条技术债使用固定编号 `TD-NN`，必须绑定真实运行证据（Issue / PR / Run ID / 固定提交）与对应追踪工单。
- **不把不影响主路径的理论边角扩写为防御性代码**：确认属于非阻塞问题时，应记入对应工单或本表等待体系化收敛，不在业务 PR 中层层叠加防御代码。
- 技术债完成合入并验收后，状态改为 `已清偿` 并附合并提交与验证证据，不直接删除历史条目。

## 清单总览

| 编号 | 主题 | 状态 | 优先级 | 影响范围 | 主追踪工单 |
| --- | --- | --- | --- | --- | --- |
| TD-01 | `deliveryCoreV2` 发布前独立审查循环缺少轮次上限与严重度分级熔断 | 已清偿 | P1 | 单 PR 自动交付（发布前门禁） | [#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)（PR [#377](https://github.com/wug7077-boop/xieshu-v2/pull/377)、[#378](https://github.com/wug7077-boop/xieshu-v2/pull/378)、[#379](https://github.com/wug7077-boop/xieshu-v2/pull/379)） |
| TD-02 | `deliveryCoreV2` 断网期间 `read-unavailable` 无退避重试导致 Temporal 历史体积超限 | 已清偿 | P1 | `deliveryCoreV2` 长周期稳定性 | [#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)（PR [#382](https://github.com/wug7077-boop/xieshu-v2/pull/382)） |
| TD-03 | 独立审查局部返修阶段缺少验证分层，每轮强制重跑完整 16 场景对照试验 | 已清偿 | P2 | 交付周转时长与算力消耗 | [#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)（PR [#383](https://github.com/wug7077-boop/xieshu-v2/pull/383)） |

---

## 明细记录

### TD-01：`deliveryCoreV2` 发布前独立审查循环缺少轮次上限与严重度分级熔断

- **状态**：已清偿（主追踪：[#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)；前置反馈证据修复 PR [#377](https://github.com/wug7077-boop/xieshu-v2/pull/377) 合并提交 `f7a90111fcb1d4c858068b8ab1419c08fb2875f3`；`TD-01a` 严重度分级 PR [#378](https://github.com/wug7077-boop/xieshu-v2/pull/378) 合并提交 `1fdc85a601fcb337f7b873680c009689090565b2`；`TD-01b` 3 轮熔断、轮间记忆与 CLI 风险接受 PR [#379](https://github.com/wug7077-boop/xieshu-v2/pull/379) 合并提交 `b693f1b83a29339df67185dc9b01f1268a714169`）
- **清偿与验证证据**：
  - PR [#377](https://github.com/wug7077-boop/xieshu-v2/pull/377)：[`delivery-checks` (`48048926245`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48048926245/job/147417271641) 与 [`Run iteration experiment` (`48048926248`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48048926248/job/147417271157) 双绿通过。
  - PR [#378](https://github.com/wug7077-boop/xieshu-v2/pull/378)：[`delivery-checks` (`48052247794`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48052247794/job/147428655080) 与 [`Run iteration experiment` (`48052247806`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48052247806/job/147428656593) 双绿通过。
  - PR [#379](https://github.com/wug7077-boop/xieshu-v2/pull/379)：[`delivery-checks` (`48061232295`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48061232295/job/147459521613) 与 [`Run iteration experiment` (`48061232360`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48061232360/job/147459521812) 双绿通过；另注 `#358` 后续补充的 `#367` 审查简报透传「范围 / 排除」条目仍在 [#358](https://github.com/wug7077-boop/xieshu-v2/issues/358) 独立追踪。
- **实证出处**：
  - `#354` / `#348`：核心功能与真实 `systemd 255` 实测首轮已通过，但因审查无严重度分级，连续返修 8 轮（耗时约 3.5 小时，改动由 835 行膨胀至 1,486 行）。
  - `#364`（`issue-364-79e460ad11d5e726efa62545`，2026-12-07 夜间）：单单捆绑多项改动并引入新状态值域后，连续陷入 **15 轮**发布前独立 Codex 审查（97 条跃迁、54 条事件、16 个残留工作树，持续约 10 小时），改动滚雪球膨胀至 **49 文件 / +2,851 行 / -361 行**；后半程发现几乎全部来自前几轮新增防御代码引发的次生边角与文档措辞，最终人工取消 Workflow 并拆分为极简单 `#365` / `#367` 止损。
- **代码落点**（固定提交 `5227bb83842bdc710da7773e2ac7cb86b25163c7`）：
  - [`src/domain/delivery-core.mjs`](https://github.com/wug7077-boop/xieshu-v2/blob/5227bb83842bdc710da7773e2ac7cb86b25163c7/src/domain/delivery-core.mjs#L130-L140)（`evaluateReviewFeedback`）：只要 `review.findings?.length > 0` 即无条件返回 `verdict: 'reject-to-author'`（`reason: 'review-findings'`），未区分 `blocking`（真实可达的功能/安全/契约缺陷）与 `advisory`（理论边角、非关键文案或不影响主路径的建议）。
  - `src/engine/delivery-core-v2.ts`（`pre-publish` 循环，现已按 [ADR-0004](../adr/0004-micro-orchestrator-kernel.md) 退场，审查轮次熔断能力由 `single-pr-delivery` 流程内建继承）：普通单 PR 路径对 `reject-to-author` 无轮次上限与自动熔断。
- **收敛方向与约束**：
  1. 审查契约引入 `blocking` / `advisory` 严重度分级，明确威胁模型，禁止为不影响主路径的理论边角强制要求叠加防御性代码；`advisory` 留存审计记录，不自动打回返修。
  2. 为 `deliveryCoreV2` 发布前审查循环增加可配置轮次上限（如连续打回达阈值后自动转 `block-for-human`，附完整 findings 清单供维护者决定风险接受放行或止损拆分）。
  3. 修改 `src/engine/delivery-core-v2.ts` 时必须通过 `patched()` 保持存活 Workflow 实例的 100% 确定性重放兼容。

### TD-02：`deliveryCoreV2` 断网期间 `read-unavailable` 无退避重试与载荷体积膨胀

- **状态**：已清偿（主追踪：[#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)；PR [#382](https://github.com/wug7077-boop/xieshu-v2/pull/382) 合并提交 `12c74fc31b80e6f129c80ded7ef31641a9502b53`）
- **清偿与验证证据**：
  - PR [#382](https://github.com/wug7077-boop/xieshu-v2/pull/382)：[`delivery-checks` (`48063649283`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48063649283/job/147467911882) 与 [`Run iteration experiment` (`48063649344`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48063649344/job/147467912212) 双绿通过（覆盖周期性 Activity `task` 载荷 25 KB → 972 B 精简、只读/副作用/普通候选观察/切片返修观察 5s→60s 退避与 `recheck` 复位、历史逼近上限原 Run 被动暂停与 `nonCancellable` 后台跃迁及全量重放）。
- **实证出处**：
  - `#348`（Run `01a24c36-49f8-70c2-b13a-76982ad9145b`）：本机断网约 1 小时期间，`pre-publish/candidate-base` 的 `read-unavailable` 按固定 5s 间隔无退避重试，且每次 `ACTIVITY_TASK_SCHEDULED` 携带约 26 KB 完整 `task.receipt`（含整篇任务简报），56 分钟内累积 20,702 条事件 / 52.4 MB，触达 Temporal `history-service` 50 MB 上限被强制 `TERMINATED`。
- **收敛方向与约束**：
  1. 对只读及副作用门禁的 `read-unavailable` 施加指数退避（如 5s → 60s），避免网络抖动期间高频刷历史。
  2. 精简周期性门禁 Activity 参数，不重复序列化整篇任务简报；在历史事件数/体积逼近阈值时评估安全收敛策略，同时以 `patched()` 守住重放兼容。

### TD-03：独立审查局部返修验证分层

- **状态**：已清偿（主追踪：[#358](https://github.com/wug7077-boop/xieshu-v2/issues/358)；PR [#383](https://github.com/wug7077-boop/xieshu-v2/pull/383) 合并提交 `f013c425ba44e97b7775ca2807c6bdaede220cde`）
- **清偿与验证证据**：
  - PR [#383](https://github.com/wug7077-boop/xieshu-v2/pull/383)：[`delivery-checks` (`48066458820`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48066458820/job/147477638210) 与 [`Run iteration experiment` (`48066458921`)](https://github.com/wug7077-boop/xieshu-v2/actions/runs/48066458921/job/147477640388) 双绿通过（已在 `docs/agents/task-card.md#本地验证分层`、`AGENTS.md` 与 `README.md#交付验证` 同步 T1/T2/T3 分层、28 项 T3 核心路径与托管端不放松兜底约束）。
- **实证出处**：`#354`、`#364` 等多轮返修中，即便局部返修未触及 `src/engine/` 或交付核，实施侧仍每轮重跑完整集成与 16 场景本地 `experiment`（单轮约 15–25 分钟），显著拉长反馈周期。
- **收敛方向与约束**：
  - 在不放松 `src/engine/` 与交付流程变更门禁、且保留 PR CI 与批准后完整重测兜底的前提下，明确非流程核心局部返修的本地验证分层口径，并同步更新 `AGENTS.md` 与任务卡要求。
