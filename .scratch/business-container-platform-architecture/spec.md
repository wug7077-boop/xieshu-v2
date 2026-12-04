# 协枢平台化架构演进：L0–L4 五层架构、三层领域身份与零框架薄内核（双人盲测融合终版）

## 用户、场景与当前困难
基于最新主线 4449faf（#203 统一唤醒网关的 wake-gateway.mjs、wake-outbox.mjs 与 controller-wake-client.mjs 已合入）并历经两轮自审 + Codex 全盲独立设计与 6 块深度对撞，确认核心根因：1) src/domain/project.mjs 必填项硬塞单 PR 字段，src/domain/communication.mjs:65 导致同 Issue 多业务撞线程、不同仓同名 task 撞键；2) src/control/project-injection.mjs:329 在 BEGIN IMMEDIATE 写锁内 await 外部注入且 SQL 回滚不可撤销，src/control/issue-approval.mjs:31,79 存在双事务中间态；3) 4328 现有 14 包存在 4 套取数路径且 packages/issue-observer/src/index.mjs:2 横向依赖 communication/control-page；4) Node/Cordis 同进程无法隔离第三方外部渠道凭据，外部 IM/Webhook 必须独立低权接入进程；5) SQLite 3.22+ 只读 WAL 受 sidecar 文件约束且源仓 writer-claims.sqlite 的 role CHECK 仅含 delivery/slice/governance；6) auto-workflow.ts 累积 26 处 patched(...)，带副作用派审与只读评估不可混入同一重试循环，且每 Run 3.5s 轮询与 4330 存在监控重叠。配套详述设计、6 张最终切片、ADR/设计草案与 v1–v9 蓝图均存放于独立主题工作树 .scratch/business-container-platform-architecture/。

## 产品目标
以直观的 L0–L4 五层业务架构为主视角，叠加清晰的 OS 进程/信任边界与 C0–C4 默认拒绝静态门禁，构建「Project → Container → Instance」三层强约束领域模型、零框架纯 ESM 后端（4330 彻底不套 Cordis，先按 platform/business/adapters 目录模块化）、单调 change_seq 游标 SSE、强制护栏安全下界合并（Floor）、只读与副作用严格分离的门禁 SPI、以及去 3.5s 常态轮询且保留原 Run 终局裁决的续办闭环，分 6 张零历史重放破坏的切片平稳落地。

## 调查边界
- 范围内（L4 多端与 4328 边界）：保留 14 既有前端包，拆 createControlPage（页面壳归 workbench-shell 服务端子入口，能力客户端归 C2 daemon-client，切断 issue-observer→communication 横向边，浏览器产物零凭据）；多端共用写控稳态走 4330 受限 HTTP（超时/停机返带操作键待核/503，禁自动回退 spawn），高权安装/冒烟由原受限执行器办理；experiment-records/ci-panorama 保留原只读通道；外部 IM/Webhook 跑独立低权接入进程（验签/防重放/去重，默认只读/留言）。
- 范围内（L3 事件协作与多端出站）：4330 保持零框架纯 ESM（内存零可变业务缓存），独占 Orca 发件（沿用已落地 #203 wake_outbox）；可信本地 CLI 与控制进程复用同一短同步事务用例直写固定登记库并同事务记单调 change_seq，4330 按游标短查提供 Last-Event-ID SSE 补读；人类后台推送（如飞书卡片）单建 channel_outbox（独立送达游标，区分送达/已读/认领/批准），彻底定案 Q3。
- 范围内（L2 三层身份、护栏策略与引擎核）：建立 projects / containers / instances（复合 FK RESTRICT + UNIQUE）与 resource_bindings、带载荷摘要比对的幂等回执（同键异载荷 409）；强制护栏按平台/项目下界合并（拒绝取并、允许取交，只紧不松）；分流交付树（writer_bindings）、只读验收树（独立只读身份、零 writer 能力、OS/执行器控写）与澄清树（限定主题路径角色）；新版交付核保留单写者与 5 处写-核对状态机，钉住有序门禁清单，严格分离只读 evaluate/watch 与有副作用 ensure-intent→dispatch-once→reconcile，并淘汰每 Run 3.5s 常态轮询（跃迁落本地持久事件，影响交付的 claim/finish 经持久命令+稳定 Update ID 回送原 Run 裁决）。
- 范围内（L1 资源与 L0 底座）：平台存外部资源引用与绑定行，源仓 writer-claims.sqlite 保持物理写权权威与 rollback 模式；删容器/资源走 draining 栅栏→事务外核对 Temporal/未明操作/claims→同代际短事务复核→tombstone（失联留 draining）；L1 护栏安装面按 git common dir 与用户配置记需求者集合与指纹；先修 project-injection.mjs:329 与 issue-approval.mjs:31,79，registry.sqlite 实测锁竞争与只读权限矩阵后再按库决定 WAL；后端先按 platform/business/adapters 目录组织，落地 C0–C4 默认拒绝门禁与 Hook 传递闭包审计。
- 范围外（本期明确不做）：不在 4330 同进程引入 Cordis 加载第三方扩展包；不造高风险通用 DAG 解释器，不把带副作用派审与只读门禁包进同一可重试大 Activity；不强合 14 个前端包，不急于把后端预拆为多个 npm workspace 包；不把源仓 writer-claims.sqlite 切 WAL 或并入控制库；不做跨业务容器自动编排（本期仅允许显式引用其他实例证据与终态标准事件）；不改存量 autoSinglePr/issueTaskIntake 类型名与旧历史重放。

## 关键例子
- 正例 1（同 Issue 双业务零撞线程 + 护栏 Floor）：同一 Issue 同时开受管交付实例与只读验收实例，经 (project_id, container_id, instance_id) 各自独立线程；只读验收持独立只读 workspace 身份且绝不获 writer 能力；受管交付容器只能收紧平台/项目护栏下界，不可关掉强制底线。
- 正例 2（CLI 直写 + change_seq 游标 SSE 零双路径）：可信本地 CLI 与 4330 调同一短同步事务写库并记单调 change_seq；4330 内存零可变缓存按游标推 SSE，断连凭 Last-Event-ID 补读或取同快照水位再续，彻底消除在线/离线双路径切换与缓存漂移。
- 正例 3（只读与副作用门禁分离防重复派审）：新交付核钉住有序门禁清单，先只读 evaluate/watch 敏感路径与主线漂移，独立审查显式走 ensure-intent→dispatch-once→reconcile(originalKey)；若后续步骤失败重试绝不重复派审，读取失败返回显式核对态而非误拒或误放。
- 正例 4（去 3.5s 轮询且守原 Run 裁决权）：新交付核状态跃迁先写控制端本地持久事件再推进游标（4330 宕机不阻塞不丢事件）；主会话回执经 4330 持久命令 + 稳定 Update ID 回送原 Workflow，由原 Run 核验原会话、claim key 与实际结果事件序号后结案。
- 正例 5（独立低权 IM 进程 + channel_outbox）：飞书连接器跑在独立低权进程，验签+防重放+(source,tenant,externalMsgId)去重后以受限身份入站；卡片推送走独立 channel_outbox，两端并发审批按目标版本与载荷摘要一次生效、同键异载荷报 409、跨租户与越权合并直接 403。
- 反例 1（4328 断连绝不自动降级 spawn）：已切 4330 HTTP 的写操作遇超时或 4330 停机，返回带操作键的待核/503，绝不静默回退到 spawn bin/project.mjs（防双写）；同进程 Cordis 加载第三方连接器与运行时从受管项目路径加载插件代码一律禁止。
- 反例 2（删资源 Fail-Closed 与只读 WAL 禁踩坑）：删容器/资源置 draining 后若 Temporal 失联则保持 draining 绝不物理删；源仓 writer-claims.sqlite 不切 WAL，活库绝不使用 immutable=1 或手造空 shm，Hook 延迟按冷热与锁竞争实测 p50/p95/p99。

## 澄清条目
### D1 · 已确认
以 10 个独立对象生命周期（容器复用、候选换代）作为业务建模主视角，保留 L0–L4 五层业务架构作为主视图，叠加 OS 进程信任边界与 C0–C4 默认拒绝静态门禁。
类型：product
影响调查边界：是

### D2 · 已确认
薄内核与 Autoloop 事件协作总线职责清晰分离；停 4328 时真实 task 与 16 场景 experiment 仍独立可运行，生产唤醒缺 4330 沿原键 deferred。
类型：product
影响调查边界：是

### D3 · 已确认
4328 保留 14 既有前端包；拆 createControlPage（页面壳归 workbench-shell 服务端，能力客户端归 C2 daemon-client，切断 issue-observer/src/index.mjs:2 对 communication 的横向依赖，浏览器产物零凭据）；多端共用写控稳态切 4330（超时/停机返待核/503，禁自动回退 spawn），高权安装/冒烟由原受限执行器办理，4328 不持管理员通配凭据；experiment-records/ci-panorama 保留原只读取数。
类型：product
影响调查边界：是

### D4 · 已确认
建立 Project（稳定 project_id）→ Container（项目内 0..N 命名配置）→ Instance（0..N 业务实例，创建时钉住定义/配置/护栏/资源绑定摘要）三层复合外键 RESTRICT 身份模型；Issue/PR 仅为外部关联，彻底解决 communication.mjs:65 同 Issue 多业务撞线程与跨仓独立任务撞键；活动实例至多 1 业务写者与 1 主会话绑定。
类型：product
影响调查边界：是

### D5 · 已确认
护栏拆 L1 物理安装面（按 git common dir 与用户/agent/宿主配置记需求者集合与指纹，安全卸载保全用户原钩）与三类角色策略：交付/切片/治理走 writer_bindings，只读验收登记独立只读 workspace 身份且零 writer 能力（无 claim 不等于允许写，OS/执行器控文件写，Git Hook 只挡 Git），澄清树单列限定主题路径角色；强制护栏实行平台/项目下界合并（Floor：拒绝取并、允许取交，只紧不松），已识别受管但策略缺失/损坏拒危险写。
类型：product
影响调查边界：是

### D6 · 已确认
共享资源（Git/Orca/Temporal/GitHub/DB）在平台存外部引用与 resource_bindings 行，物理写租约仍以源仓 writer-claims.sqlite 为跨容器排他权威；删容器/资源走 active→draining（封新准入与迟到预留）→事务外查 Temporal/未明操作/claims/待发→短事务同代际复核→tombstone/归档（断连保持 draining，不回收共享底层资源）。
类型：product
影响调查边界：是

### D7 · 已确认
跨业务容器自动编排本期暂缓，仅允许显式引用其他实例证据并在 L3 预留标准终态 BusEvent。
类型：product
影响调查边界：是

### D8 · 已确认
（Q4 定案）放弃通用 DAG 解释器，拒绝把所有门禁包成单个可重试大 Activity；新版交付核保留单写者与 5 处写-核对状态机，输入钉住有序门禁清单 (timing, id, implementationVersion, paramsDigest)，严格分离只读 evaluate/watch 与带副作用 ensure-intent→dispatch-once→reconcile(originalKey)，证据未知/回执不明显式归核对态绝不误拒或误放；老 autoSinglePr 冻结重放。
类型：product
影响调查边界：是

### D9 · 已确认
SQLite 复合 FK RESTRICT + UNIQUE 守硬底座（projects/containers/instances/resource_bindings/threads/events/幂等回执与载荷摘要），策略内容/冻结快照用版本化 JSON+摘要；立即修 project-injection.mjs:329（预留与外部注入分离）与 issue-approval.mjs:31,79（原会话定稿同事务）；源仓 writer-claims.sqlite 保留 rollback 模式（规避 SQLite 3.22+ 只读 WAL sidecar 约束），registry.sqlite 缩短事务并实测只读权限与锁竞争矩阵后再按库决定 WAL。
类型：product
影响调查边界：是

### D10 · 已确认
（Q1 定案）4330 永远保持零框架纯 ESM（彻底放弃给 4330 套 Cordis），DSH bundle 边界严格收口在 4328 工作台 UI/只读记录/诊断/操作员入口；后端先按 platform/{contracts,application,sqlite}、business/{single-pr,acceptance,slices,governance}、adapters/{temporal,orca,github,channels} 目录组织，确需独立发布或宿主装配再升 workspace 包；规则、Hook、Git 锁、Temporal 沙箱与发件器保持原生生命周期。
类型：product
影响调查边界：是

### D11 · 已确认
（Q2 定案）第三方外部 IM/Webhook 必须运行在独立低权接入进程（验签时窗、防重放、source/tenant/externalMsgId inbox 去重、主体映射与服务器绑定目标），默认只读/留言，高危审批须显式授权并绑定精确目标（合并始终匹配 repo+PR+完整 SHA）；多端并发审批按目标卡版本与 (operationKey, payloadDigest) 一次生效，同键异载荷报 409。
类型：product
影响调查边界：是

### D12 · 已确认
取消 CLI 在线/离线双路径切换：可信本地 CLI 与控制进程执行同一短同步事务用例直写固定登记库，同事务写可回读事件（单线程 sequence + 跨线程单调 change_seq）；4330 内存零可变业务缓存，按 change_seq 游标短查提供 Last-Event-ID SSE 补读（越保留期给同读快照水位再续）；远端与 4328 固定走 API，Orca 发件独占 4330。
类型：product
影响调查边界：是

### D13 · 已确认
新容器淘汰每 Run 3.5s 常态轮询，同时保留原 Workflow Run 对影响交付进度的待办与 claim/finish 的终局裁决（核验原会话、claim key 与实际结果事件序号）；Workflow 跃迁生成稳定 (stream, epoch, sequence) 先落控制端本地持久事件再推进游标（4330 宕机不阻塞不丢事件），claim/finish 经 4330 持久命令 + 稳定 Update ID 回送原 Run；CI/Orca 邮件等无推送源单一按来源采集器负责，新旧引擎按版本互斥。
类型：product
影响调查边界：是

### Q3 · 已确认
（Q3 已定案）4328 Web SSE 走授权事件 change_seq 游标拉取与 Last-Event-ID 重连，无需每浏览器持久 outbox；真正需后台送达的飞书等人类卡片单建 channel_outbox（与业务事件同事务，唯一键含渠道/租户/目标/事件/呈现版本，保存供应商消息键并沿原键核对，严格区分已送达≠已读≠已认领≠批准）；#203 wake_outbox 专管 Orca 主会话唤醒语义。
类型：product
影响调查边界：是

### D15 · 已确认
在 .dependency-cruiser.cjs 落盘 C0–C4 默认拒绝门禁（业务禁跨业务深导入、契约与纯规则禁 IO/DSH/Temporal、Workflow 仅到确定性模块、Hook 传递闭包仅限审过本地依赖、UI 仅到只读投影或能力客户端且浏览器产物零凭据、运行时禁从受管项目路径加载插件代码）。
类型：product
影响调查边界：是

### D16 · 已确认
基于 4449faf（#203 已合入）整合成 6 张独立可验收、零历史重放破坏的实施切片：01 前端解耦+C0-C4+运行基线 → 02 三层身份+FK RESTRICT+draining 栅栏 → 03 修两处本地事务+统一命令/幂等回执/change_seq SSE → 04 只读验收验证第二业务+Floor/安装面+实测按库决 WAL → 05 新交付核跃迁发布+去 3.5s 轮询+只读/副作用门禁分离 → 06（按需）独立低权 IM 连接器与 channel_outbox。
类型：product
影响调查边界：是

## 调查简报草稿
- 目标：在 4449faf 隔离验证工作树与 /tmp 临时目录上执行实跑基线取证：获取全量门禁/单测/集成/16 场景基准结果、实测四类 Hook 的冷热路径及 4 类写锁竞争 p50/p95/p99 延迟、实测非 root 真实 UID/只读目录 WAL 权限矩阵，并汇总暴露出的存量缺陷与实测基线数据。
- 执行方式为宿主权限实跑。使用 Worker 在当前宿主上的现有权限，可能读写工作树及共享状态、读取宿主凭据、访问本机或外部服务。按本次批准的范围执行。
- 权限：仅在隔离验证工作树（wt2:local:54311307-062d-43fa-b202-efc11dc5f0a5）与 /tmp 临时目录内执行 npm ci --ignore-scripts、npm run check:architecture、npm test、npm run test:integration、npm run experiment 及临时 Node/SQLite 基准脚本；严禁修改已跟踪源码、严禁提交或推送、严禁写入或污染本机用户真实 ~/.local/state/xieshu 登记库或真实配置；仅使用本机已缓存的 git common dir Temporal CLI 与离线夹具，严禁访问 GitHub 远端、严禁向生产 4328/4330/Orca 产生外部写入
- 待查问题：
- 4449faf 基线上实跑 npm run check:architecture、npm test、npm run test:integration、npm run experiment（16 场景）及停 4328 独立验证路径的精确通过状态、耗时与已暴露的存量失败/告警是什么？
- 在隔离临时库与真实 Node v24.19.0 / SQLite 3.53.3 环境下，stop-guard-hook、pretool-guard-hook、git-hook-check 与 clarification-hook 的冷启动/热路径（N>=100）及 4 类写锁竞争场景的实测 p50/p95/p99 延迟各是多少？
- 在非 root 真实 UID 下，SQLite 3.53.3 对 rollback vs WAL 在 0500/0555 只读目录、首次打开、末连接退出清理 sidecar、有无活跃 RW 连接与崩溃恢复矩阵上的实测结果是什么？（分别评估 registry.sqlite 与源仓 writer-claims.sqlite）
- 结合实测数据，微步 1.1（重放安全网）与微步 3.1/4.1/4.2（长事务、Hook 胖闭包与 WAL 决策）中哪些存量缺陷应优先前置修复或调整验收阈值？

## 记录方式
逐条记录（可切换为整轮汇总）

条目确认和保存草稿都不构成整版调查放行。
