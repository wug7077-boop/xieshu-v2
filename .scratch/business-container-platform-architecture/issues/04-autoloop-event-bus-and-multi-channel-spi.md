# 04 · 4330 纯 ESM `PluginHost` 总线、`daemon-client` 切横向边与多端分级（衔接 #203）

- **Status**: Draft
- **Blocked by**: [01-microkernel-store-and-c0-c4-gates.md](01-microkernel-store-and-c0-c4-gates.md), [#203 统一唤醒网关](../../unified-wake-gateway/spec.md)
- **对应设计**：[design.md §1–§3, §5](../design.md) · [ADR-0001 D3, D11–D13](../drafts/adr-0001-thin-kernel-event-bus-spi.md)
- **前置待决**：仅需确认 [spec.md Q3](../spec.md)（人类多端出站推送复用 `wake_outbox` 还是单建 `channel_outbox`；Q1/Q2/Q4 已全部定案）

## 目标

在 `#203` 统一唤醒网关基础上，将 **4330 确立为唯一常驻控制守护进程（`xieshu-daemon`）与 Autoloop 事件协作总线**：① 先用 ~100 行零依赖纯 ESM `PluginHost`（启动 <50ms，切片 07 再按需套 Cordis 壳）装配全部后端插件；② 确立 **4330 内存零可变业务缓存** + 在线 CLI/工单写经回环 API 走 4330（消灭缓存漂移与 SSE 漏推）；③ 抽共享普通库 `@xieshu-v2/daemon-client` 切断 `issue-observer → communication` 横向边，收口 4328 四套割裂通道（写/控统一走 4330，退役 `project-console` 与自写 CLI spawn，保留 `experiment-records` / `ci-panorama` 为无状态只读观测器）；④ 落地第四组正交 SPI **`BusParticipant`**（含渠道风险分级白名单 + 乐观锁先到先得）。

## 范围与改动边界

- **范围内**：
  - 在 4330 实现 ~100 行纯 ESM `PluginHost`（`register / start / dispose`）并开放本机回环 HTTP/SSE 控制与事件接口；强制 **4330 内存不缓存任何可变业务态**（可变态直读 WAL `registry.sqlite`），在线 CLI（`role=operator`）与工单进程（`role=controller`）写事件/驱动优先经 4330 回环 API 落盘并即时广播 SSE；
  - 新增 C2 共享普通库 `@xieshu-v2/daemon-client`（与 `workbench-shell` 并列）：将 `issue-observer` 与 `communication` 共用的 4330 认证代理迁入该库，**彻底切断 `issue-observer → communication` 横向包依赖**；逐步将 `project-admin` / `flow-plugins` / `document-governance` / `gate-diagnostics` / `precommit-workbench` 的写/控调用切到 `@xieshu-v2/daemon-client` → 4330，退役 `project-console` 及自写 CLI spawn；`experiment-records` 与 `ci-panorama` 保留无状态只读观测器；
  - 落地 **`BusParticipant`** 三件套：
    - `ChannelAdapter`：动作风险分级（`L0-read / L1-collaborate / L2-workflow-gate / L3-privileged-write`）+ 外部用户签名映射；
    - `CardActionProvider`：剥离 `communication.mjs` 业务硬编码，在纯同步 `withTx` 内按 `(decisionId, expectedVersion, operationKey)` 乐观锁先到先得幂等落盘（淘汰二元 `workbench-control` 互斥开关，过渡期保留旧开关兼容读回）；
    - `DriveSignalProvider`：重构 `main-agent-drive.mjs` 为 C0 纯信号聚合器。
- **范围外**：本切片不在 4330 引入 Cordis（延迟至切片 07）；不接入飞书/Slack 外部 IM（留至切片 07）；不改 `1 Issue = 1 systemd` 拓扑。

## 验收条件（AC）

1. **彻底清零横向边与子进程胶水**：`issue-observer` 不再依赖 `@xieshu-v2/communication`；事件总线核与 `main-agent-drive` 零导入具体业务；4328 写/控不再 spawn `bin/project.mjs` 且不直开写 SQLite，`npm run check:architecture` 全绿（无白名单豁免）。
2. **零缓存漂移 & 实时 SSE**：CLI/工单进程经 4330 回环 API 写入事件后，4328 SSE 实时收到新序列；外部进程离线直接写入 WAL 后重查 4330 立即读到最新状态，零内存过期缓存。
3. **渠道分级与乐观锁先到先得**：低权限渠道（`L1-collaborate`）请求高危写操作（PR 合并/宿主实跑）返回 HTTP 403；两已授权渠道并发提交同一 `(decisionId, expectedVersion)` 时，先到者落盘并写单次事件/唤醒，后到者收到确定性 `already-resolved` 回执；同 `operationKey` 重试幂等。
4. **回归与离线零退化**：既有任务对话、调查审批、Stop 守门回归全绿；不启动 4330 时，CLI 与 16 场景试验通过零框架纯 ESM 显式 DI 全绿。

## Comments

- 本切片一举堵住三大隐性耦合缝中的两条（4328 四套通道与横向边 + 多进程缓存/SSE 漂移），并因 4330 采用轻量纯 ESM `PluginHost` 而大幅降低交付复杂度。
