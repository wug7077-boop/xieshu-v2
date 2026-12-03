# 架构讨论总结报告：协枢 V2 平台化架构（双人盲测对撞融合终版）

- **讨论日期**：2026-12-03
- **最终对齐基线**：`main` @ `4449faf`（`#203` 统一唤醒网关 `wake-gateway.mjs` / `wake-outbox.mjs` / `controller-wake-client.mjs` 已合入）
- **独立主题工作树**：`/home/wuguoqiang/orca/workspaces/xieshu-v2/clarification-business-container-platform-architecture`（分支 `xieshu/clarification/business-container-platform-architecture`）
- **核心入口**：[spec.md](spec.md) · [design.md](design.md) · [6 张最终切片](issues/README.md) · [ADR-0001 草案](drafts/adr-0001-thin-kernel-event-bus-spi.md) · [设计详述草案](drafts/design-thin-kernel-event-bus-spi.md)

---

## 一、七步演进与双人盲测对撞脉络

| 阶段 | 焦点与动作 | 关键突破 | 对应产物 |
|---|---|---|---|
| **1–4. 建模与容器化** | 生命周期矩阵 → 176 构件盘点 → 核/总线分离 → 对标 `dsh-tunnel-view` 与 DSH 规范 | 确立 L0–L4 五层业务视角、L1 全局共享 vs L2 容器隔离、C0–C4 门禁与实例基数推演。 | [蓝图 v1–v6](blueprints/2026-12-03_12-20-00_协枢平台架构蓝图v6_全量视图与实例数量关系.html) |
| **5–6. 两轮自审收敛** | 红队复审 + 解耦/收敛体检 | 否决通用 DAG 解释器与 14 前端包合包；抓出 `issue-observer → communication` 横向边、4330 零可变缓存、两阶段 `draining → Fail-Closed → tombstone`、仅留 `Q3`。 | [蓝图 v7–v8](blueprints/2026-12-03_16-00-00_协枢平台架构蓝图v8_极简收敛定稿版.html) |
| **7. Codex 全盲设计 + 6 块深度对撞（最终融合）** | 派发独立 Codex（`ctx_63053068b132` → `ctx_50290573742a`）零剧透从源码重设架构，并就 6 项核心分歧逐块对撞裁决 | 抓出并彻底修复 **5 处深层盲区**：① **4330 彻底不套 Cordis**，第三方外部 IM 必须跑独立低权接入进程（防同进程读凭据）；② **`Project → Container → Instance`** 三层复合 FK `RESTRICT` 根治 [communication.mjs:65](../../src/domain/communication.mjs#L55-L80) 撞线程与 `project.mjs` 耦单 PR；③ 修 [project-injection.mjs:329](../../src/control/project-injection.mjs#L320-L355) 锁内 await 与 [issue-approval.mjs:31,79](../../src/control/issue-approval.mjs#L25-L90) 双事务，**源仓 `writer-claims` 保留 rollback（规避 SQLite 只读 WAL sidecar 坑）**；④ **取消 CLI 在线/离线双路径**，同用例直写 + 单调 `change_seq` 游标 SSE；⑤ **只读验收树零 writer 能力 + 强制护栏 Floor 下界合并 + 只读与副作用门禁严格分离（防重复派审）+ 去 3.5s 轮询且守原 Run 裁决权 + 定案 `Q3`（独立 `channel_outbox`）**。 | [蓝图 v9（双人盲测融合终版）](blueprints/2026-12-03_20-00-00_协枢平台架构蓝图v9_双人盲测融合终版.html) + 本定稿包 |

---

## 二、6 大对撞议题最终裁决摘要（全员 100% 收敛，无遗留待决）

1. **4328 通道与 DSH 边界**：拆 `createControlPage`（页面壳→`workbench-shell`服务端、客户端→C2 `daemon-client`，切断 `issue-observer → communication` 横向边，浏览器零凭据）；稳态写控走 4330（超时/停机返待核/503，禁自动回退 spawn）；**4330 彻底零 Cordis，外部 IM 独立低权进程**。
2. **三层领域身份与护栏 Floor**：`Project → Container → Instance` 复合 FK `RESTRICT` + `resource_bindings` + 载荷摘要幂等（同键异载荷 409）；删前走 `draining → 事务外核验 → 短事务复核 → tombstone`；护栏按 `git common dir` 需求者集合装卸，强制下界 **Floor（拒并/许交/只紧不松）**，严格分流交付树（`writer_bindings`）、只读验收树（零 writer 能力、OS/执行器控写）与澄清树（限定主题路径角色）。
3. **SQLite WAL 与 `change_seq` SSE**：先修 `project-injection.mjs:329` 与 `issue-approval.mjs:31,79`；**源仓 `writer-claims.sqlite` 留 rollback**，`registry.sqlite` 实测只读权限/锁竞争矩阵后再按库定 WAL；**可信本地 CLI 直调同事务用例写库 + 单调 `change_seq` 事件**，4330 零可变缓存按游标推 `Last-Event-ID` SSE，消除在线/离线双路径风险。
4. **续办闭环**：新容器**取消每 Run 3.5s 常态轮询**；Workflow 跃迁先落控制端本地持久事件再推进游标（4330 宕机不阻塞不丢事件），影响交付进度的 `claim/finish` 由 4330 经持久命令 + 稳定 Update ID 回送原 Run 终局裁决；无推送源单一采集器负责。
5. **分离式门禁 SPI**：新 Workflow 钉住有序 `(timing, id, implementationVersion, paramsDigest)`，**只读 `evaluate / watch`** 与 **有副作用 `ensure-intent → dispatch-once → reconcile(originalKey)`** 严格分离，读取失败/回执不明显式单列核对态，杜绝重复派审。
6. **`Q3` 定案与 6 张融合切片**：SSE 走游标重连无需每浏览器 outbox；飞书等后台推送单建 **`channel_outbox`**（区分送达≠已读≠认领≠批准），`#203` `wake_outbox` 专管 Orca 主会话；后端先按 `platform/business/adapters` 目录组织，基于 `4449faf` 按 **6 张切片** 渐进实施。

---

## 三、全部待决项清零记录

| 原开放项 | 最终裁决状态 | 归属决策 |
|---|---|---|
| **Q1（包与 DSH 边界）** | ✅ 已定案：4330 永不套 Cordis；DSH 留在 4328；后端先按目录组织按需升包 | D10 |
| **Q2（多端并发与安全）** | ✅ 已定案：外部端独立低权进程 + 风险分级 + 目标版本 & `(operationKey, payloadDigest)` 409 | D11 |
| **Q3（人类多端出站）** | ✅ 已定案：SSE 走 `change_seq` 游标重连；外部 IM 后台推送单建 `channel_outbox` | Q3 (D14) |
| **Q4（交付引擎演进）** | ✅ 已定案：保留写-核对状态机核 + 分离式只读/副作用门禁 + 去 3.5s 轮询保原 Run 裁决 | D8 & D13 |
