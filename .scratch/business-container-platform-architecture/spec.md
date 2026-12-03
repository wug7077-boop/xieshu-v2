# 协枢平台化架构演进：L0–L4 五层架构、零框架薄内核与极简正交 SPI

## 用户、场景与当前困难
基于 main 基线 4e47a54 对全仓 176 构件、14 前端包、15 bin/、8 引擎文件及 22 张 SQLite 表实查：1) 平台与单 PR 流程混同，只读验收/双切片/文档治理及未来部署验收/巡检缺统一具名业务容器模型；2) flow-plugins.mjs 与 project-injection.mjs 硬编码具体插件名；3) project-store.mjs 集 22 表于一体，全仓未开 WAL 且存在持写锁 await 的 transactionAsync，直接威胁 100ms stop-guard 与 200ms pretool-guard；4) 4328 存在 4 套割裂取数通道且 issue-observer 横向依赖 communication；5) CLI/工单进程直写 SQLite 存在缓存与 SSE 漂移隐患，且 issue-continuation.ts 3.5s 轮询与 4330 后台轮询形成监控双脑；6) auto-workflow.ts 累积 26 处 patched(...)，二元 workbench-control 开关撑不住多端分级安全。配套详述设计、7 张瘦身工单切片、ADR/设计草案与 v1–v8 交互蓝图均存放于本主题独立工作树 .scratch/business-container-platform-architecture/ 下。

## 产品目标
保留直观的 L0–L4 五层架构主视角，叠加 3 个物理运行面（4328 无状态 UI / 4330 唯一控制守护进程 / 无框架独立执行面）与 C0–C4 默认拒绝静态门禁，将协枢 V2 收敛为「2 个零框架内核原语（StoreKernel / LifecycleDrainEngine）+ 4 组正交 SPI（ResourceProvider / ContainerDefinition / GateProvider / BusParticipant）+ 仅 3 张核心新表（resource_instances / business_containers / lifecycle_tombstones）」的极简稳态平台架构，彻底封堵前端横向边、跨进程直写漂移与 3.5s 监控双脑，100% 守住单写者、Temporal 重放兼容、纯同步 WAL 事务与零框架离线运行红线。

## 调查边界
- 范围内（L0 底座与 C0–C4）：零依赖 @xieshu-v2/contracts（不含 @temporalio/workflow）、WAL 纯同步 StoreKernel（封杀 transactionAsync + revision 409）、LifecycleDrainEngine（active→draining→Fail-Closed→tombstone）、C0–C4 默认拒绝静态门禁（禁 C3 横向穿透、禁 4328 写 SQLite、禁 contracts 引 Temporal）。
- 范围内（L1 资源与安装面）：零框架纯 ESM 5 类全局共享资源池（ResourceProvider，离线直换 Mock）+ 护栏 L1 物理安装面（源仓 1 套 Git Hook / 用户级 1 套 Agent Hook，按引用计数装卸）；显式守护 registry.sqlite 与源仓 writer-claims.sqlite 双库边界。
- 范围内（L2 容器、门禁与引擎核）：项目 1:N 具名业务容器（单表 business_containers 内置私有 policy_json + 代码常量只读 Preset 拷贝）+ 统一 GateProvider（按 pre-tool/pre-commit/pre-publish/pre-merge 分段对齐 gate-diagnostics，L2 策略快照入 writer_bindings）+ 独立 src/engine/ 上线干净的 ManagedPrDeliveryWorkflow（保留 5 处写-核对状态机核，跃迁主动推 BusEvent 淘汰新容器 3.5s 轮询，老 autoSinglePr 冻结重放）。
- 范围内（L3 总线与 L4 多端）：4330 唯一常驻控制守护进程（内存零可变业务缓存；切片 01–06 用 ~100 行纯 ESM PluginHost，切片 07 按需套 30 行 Cordis 壳；在线 CLI/工单写走 4330 实时推 SSE）；抽 C2 共享库 @xieshu-v2/daemon-client 切断 issue-observer→communication 横向边并退役 project-console spawn，保留 14 前端包不强合（experiment-records/ci-panorama 保留无状态只读观测器）；外部渠道风险分级白名单 + 乐观锁先到先得（衔接 #203 wake_outbox）；flow-plugins 渐进升级四 Tab 插件管理页。
- 范围外（本期明确不做）：不造高风险通用 DAG 端口解释器替代单 PR 写-核对状态机；不强行合并既有 14 个前端包；不建冗余 container_policy_configs / flow_presets / plugin_registry_meta 表；不做跨业务容器自动编排（仅留终态 BusEvent）；不合并源仓 writer-claims.sqlite 入控制库；不改动 1 Issue = 1 systemd 进程拓扑（记录为远期 Worker 池优化备忘）；不修改存量 autoSinglePr/issueTaskIntake 历史类型名。

## 关键例子
- 正例 1（一项目多容器 + 3 表极简 + 护栏防互踩）：xieshu-v2 同时运行受管代码交付容器与文档治理容器，策略私有存于 business_containers.policy_json（代码常量 Preset 拷贝），改 B 零波及 A；源仓仅 1 套 L1 Git Hook，开工快照各自写入 writer_bindings 供 ~20ms Hook 直接判定；删文档治理容器绝不误卸同仓 Git Hook。
- 正例 2（4328 切横向边 & 4330 零缓存 SSE）：issue-observer 与 communication 共用 @xieshu-v2/daemon-client，横向依赖清零；在线 CLI/工单经 4330 回环 API 写入事件并即时广播 SSE，4330 内存零可变业务缓存杜绝漂移。
- 正例 3（新增门禁零改 Workflow & 消 3.5s 双脑）：在 ManagedPrDeliveryWorkflow 挂入自定义 GateProvider(pre-merge) 跑通 wait→reject→pass 闭环，零改 Workflow；状态跃迁主动以 role=controller 推标准 BusEvent 给 4330，新容器无需 3.5s 轮询循环。
- 正例 4（多端分级安全 + 乐观锁先到先得）：飞书（上限 L1-collaborate）与 4328 并发批准调查决定，按 (decisionId, expectedVersion, operationKey) 先到先得、后到得 already-resolved；飞书越权请求 PR 合并直接返回 HTTP 403。
- 正例 5（零框架离线 16 场景）：未启动 4328/4330 时运行 npm run experiment，直接裸调纯 ESM 工厂并显式注入 Mock 资源，零 Cordis 负担，16 场景与 78 事件重放全绿。
- 反例 1（Fail-Closed 防 TOCTOU）：删 L1 共享资源先在同步事务置 draining 立即拦新开工；异步查 Temporal 不可达或存在活跃占用时 Fail-Closed 返回 409 拒绝物理删除。
- 反例 2（静态与并发红线拦截）：withTx 传入 async 回调直接抛错；C3 插件横向互引、4328 直开写 SQLite 或 @xieshu-v2/contracts 导入 @temporalio/workflow 均被 npm run check:architecture 拦截报错。

## 澄清条目
### D1 · 已确认
以 10 个独立对象生命周期（容器对象复用、候选产物换代）作为业务建模主视角。
类型：product
影响调查边界：是

### D2 · 已确认
薄内核与 Autoloop 事件协作总线职责清晰分离，离线 CLI 与 16 场景试验不依赖 4328/4330。
类型：product
影响调查边界：是

### D3 · 已确认
4328 保持纯无状态 UI/BFF 壳层（严禁直开写 SQLite）；抽 C2 共享库 @xieshu-v2/daemon-client 切断 issue-observer→communication 横向边，写/控统一经 4330 HTTP/SSE（退役 project-console spawn），experiment-records / ci-panorama 保留无状态只读观测器。
类型：product
影响调查边界：是

### D4 · 已确认
L2 业务容器私有持有策略配置（直接存于单表 business_containers.policy_json 同表同 revision），只读 Preset 由代码常量导出一次性拷贝，零跨容器误伤与零冗余分表。
类型：product
影响调查边界：是

### D5 · 已确认
L1 五类物理资源做成全局共享资源池；护栏显式拆为 L1 物理安装面（仓级 1 套 Git Hook / 用户级 1 套 Agent Hook，按引用计数装卸）与 L2 策略面（开工快照进源仓 writer_bindings 供 ~20ms Hook 直读）。
类型：product
影响调查边界：是

### D6 · 已确认
受管项目 1:N 拥有多个具名业务容器（现行 A–Q 研发交付收编为受管代码交付容器，并列只读验收/双切片/文档治理）。
类型：product
影响调查边界：是

### D7 · 已确认
跨业务容器自动编排本期暂缓，仅在 L3 事件总线预留含 containerId + subjectId + 产物回执的标准终态 BusEvent。
类型：product
影响调查边界：是

### D8 · 已确认
（Q4 定案）放弃通用 DAG 解释器；单 PR 保留强一致写-核对引擎核（ManagedPrDeliveryWorkflow）+ 统一 GateProvider（合并护栏与按 SHA 卡点，按 timing 分段对齐 gate-diagnostics），老 autoSinglePr 冻结重放至排空。
类型：product
影响调查边界：是

### D9 · 已确认
删 L1 资源与 L2 容器统一走两阶段 active→draining→Fail-Closed 零在途核验→tombstone；StoreKernel 禁 transactionAsync + 开启 WAL；显式守护控制树 registry.sqlite 与源仓 writer-claims.sqlite 跨库边界；全仓仅新增 3 张核心表（resource_instances / business_containers / lifecycle_tombstones）。
类型：product
影响调查边界：是

### D10 · 已确认
（Q1 定案）后端新拆零依赖 @xieshu-v2/contracts（不含 Workflow）+ kernel + runtime；独立保留 src/engine/、既有 14 个稳定前端 packages/* 与 ~20ms Hook 轻脚本；核心零框架纯 ESM 工厂供 CLI/16 场景裸调。
类型：product
影响调查边界：是

### D11 · 已确认
（Q2 定案）外部渠道实施动作风险分级白名单 + 外部用户签名映射，已授权多端按 (decisionId, expectedVersion, operationKey) 乐观锁先到先得幂等收敛，淘汰二元 workbench-control 互斥开关。
类型：product
影响调查边界：是

### D12 · 已确认
4330 内存零可变业务缓存（WAL 为唯一真相），在线 CLI/工单写操作经 4330 回环 API 落盘并实时广播 SSE；新交付核状态跃迁主动以 role=controller 推标准 BusEvent 给 4330，新容器不再复制 3.5s 轮询的 issue-continuation.ts。
类型：product
影响调查边界：是

### D13 · 已确认
保留 L0–L4 五层架构作为主业务视图并叠加 3 物理进程面与 C0–C4 静态门禁；内部抽象收敛为 2 内核原语 + 4 组正交 SPI；4330 延迟套 Cordis（切片 01–06 用 ~100 行纯 ESM PluginHost，切片 07 接第三方 DSH bundle 时再外挂 30 行 Cordis 壳）。
类型：product
影响调查边界：是

### Q3 · 未决
面向人类多端（Web SSE / 飞书卡片）的出站推送，是复用 #203 wake_outbox 的通道类型字段，还是单设独立 channel_outbox 表以免与 Agent 唤醒 SLA（claim-overdue）耦合？（建议：单设 channel_outbox 隔离人类推送与 Agent 唤醒 SLA）
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：在主线基准上独立只读核查切片 01–04 实施前的代码实态与迁移接缝：确认 WAL 模式下全部短命只读 Hook 兼容与 transactionAsync 清除清单、4328 现有 14 包对 communication 与子进程 CLI 的完整依赖图、硬编码特判位置及 issue-continuation.ts 双脑接缝，确保 7 张实施切片的工单范围与验收条件零盲区。
- 执行方式为只读。
- 权限：严格只读目标工作树源码、测试文件、夹具与文档（不修改文件、不运行构建或写操作、不访问外部网络）
- 待查问题：
- 全仓 SQLite 只读 Hook（stop-guard-hook 100ms / pretool-guard-hook 200ms / git-hook-check / clarification-hook）在开启 WAL 后的只读权限与 -shm/-wal 行为，以及 project-store.mjs 中全部 transactionAsync 调用点的精确同步重构清单是什么？
- packages/ 现有 14 个前端包中，issue-observer 依赖 communication 的全部导入符号，以及 project-console / gate-diagnostics / precommit-workbench 调用 bin/project.mjs 子进程的全部命令与输入输出契约是什么？
- flow-plugins.mjs、project-injection.mjs、communication.mjs、main-agent-drive.mjs 中按具体插件 ID 或具体业务类型硬编码分支的完整清单与零破坏迁移边界是什么？
- src/engine/auto-workflow.ts（26 处 patched）与 issue-continuation.ts（3.5s 轮询）在存量重放夹具、#203 统一唤醒网关与未来 ManagedPrDeliveryWorkflow 主动推 BusEvent 之间的精确隔离边界是什么？

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
