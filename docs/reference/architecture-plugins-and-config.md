# DSH 装配、注入与三层配置架构

本页维护 DSH 宿主装配边界、受管项目注入清单、Agent 角色快照、配置退役预检与三层配置纯契约；总览见[三层职责和迁移边界](architecture.md)，各 DSH 插件细节见[DSH 插件开发架构](dsh-plugins.md)。

## DSH 插件装配

DSH 负责装配宿主能力。profile 选择 bundle，Cordis 注入服务。插件在卸载时释放自己注册的路由和资源。Orca 提供执行会话，领域模块判断业务动作，`xieshu-daemon` 微编排内核持有 Run、Step、Wait、Artifact 与资源锁状态。插件落点、服务注入、资源释放和配置验证见[DSH 开发架构](dsh-plugins.md)。

交付 CLI（`xieshu run` / `npm run task`）和试验 CLI（`npm run experiment`）必须能在 DSH 宿主未启动时独立运行。交付 CLI 连接 `xieshu-daemon`（4330），试验 CLI 在纯 Node.js 24 下运行微编排内核固定场景，无需 Temporal。工作台通过 `experimentRecords` 回读试验归档，通过 `@xieshu-v2/orchestration-board` 订阅 4330 `/api/runs` 与 SSE 实时呈现编排与验收证据。[编排守护进程](../../src/control/orchestrator/daemon.mjs) · [试验入口](../../bin/experiment.mjs) · [工作台启动试验](../../packages/experiment-runner/package.json)

当前试验执行[内核场景清单](../../src/lab/kernel-scenarios.mjs)，基线 SHA 仅供追溯。以下为历史试验的回读说明。旧版 16 个固定场景以 `deliveryCoreV2` 为交付核。S01–S10 直接装配 `deliveryCoreActivities`、分离式门禁执行器及临时项目登记库。S11 通过受管工单的默认入口，在一个 Run 中找回原工作树和会话、接入任务对话并核对 PR。S12 执行写入权争用，S13 执行切片候选归集，切片发布父 Workflow 委托 `deliveryCoreV2` 子 Run。试验保存真实 Temporal 事件、分离式门禁意图及本地替身的反馈和传输账本。回执不明时，轨迹关联首次派发与沿原键进行的只读核对。工作台按清单中的交付核显示本轮证据，也可只读打开 `autoSinglePr` 历史归档。

工作台通过独立的 `deliveryRecords` 查询真实交付。该服务只读查询 `XIESHU_PROJECT_STATE` 指向的 SQLite 登记库，并读取签收索引及 Orca、历史 Temporal、GitHub 留存的原件，在时间线上标明每条记录的来源。两个记录服务由现有记录 bundle 装配。批准与合并由绑定任务的 Workflow 处理。[真实交付观察入口](../how-to/workbenches.md#试验可视化工作台)

项目管理、工作树、调查详情、Agent 配置、任务对话、容器配置、观察者情报与门禁诊断均作为可独立装卸的 DSH bundle 挂载在 `/xieshu/*`，通过 `@xieshu-v2/workbench-shell`、`@xieshu-v2/daemon-client` 或 `@xieshu-v2/project-console` 访问控制端，卸载时释放路由与连接而不改变控制端状态。各插件路由、接口与验收清单见[DSH 插件目录](dsh-plugins-catalog.md)。

### 项目注入与共享底座

工作台外壳从地址恢复项目范围。页面沿用 `repo`、`repository` 和测试中心的锚点参数，平台页只以 `context` 保留返回项目。工单、交付和诊断详情沿用各自的对象标识。

项目列表通过 `project-console` 读取控制端 `project injection` 与 `project doctor` 共用的清单，回读接入、CI、项目级 Git 钩子、仓级开关及用户级触发入口。`injection apply` 通过登记库中的单行 SQLite 租约串行办理项目及共享用户配置注入；卸载预留与任务预留共用短写事务互锁，进程中断后卸载持续阻断准入，直到操作员显式恢复并通过回读。项目卸载只处理该仓。共享底座引用包括可切换的项目开关、容器 Git Hook 需求和写入占用。注入把澄清、Git Hook 和 Stop 的项目开关写入 `project_config`，配置变更与写入同事务投影。PreTool 平台 Floor 为只读条目。

项目注入仅管理用户级会话入口。用户级澄清、工具执行前护栏、交卷自检和任务通信共享固定的 `~/.local/bin/xieshu-hook` 启动器，绑定控制树和登记库，通过 POSIX `exec` 转发到对应 Node 脚本；换发布目录只更新 CLI 与启动器，三端配置沿用已审阅命令。Codex 授权诊断按配置文件路径、事件、组序号、处理器序号及 `matcher` 只读核对 `[hooks.state]`；安装与卸载保护已停用位置和其他处理器的授权指纹，无法无损改写或存在未核实的第三方启动器依赖时保留原文与启动器（具体词法解析与边界见源码与回归测试）。[项目注入清单](../../src/control/project-injection.mjs) · [启动器](../../src/control/global-trigger.mjs) · [Codex 授权诊断](../../src/control/codex-hook-trust.mjs) · [操作说明](../how-to/project-onboarding.md#受管项目注入)

### 观察者调用边界

观察者由沟通控制端在两个节点调用：绑定会话的恢复 Hook 以原生恢复边界为操作键，整单交付准备以本次消息的操作键和内容为准。同一键回读已有核对，所选类型与承办回执保存在本单独立记录。核对输入仅来自冻结任务卡或本单草稿、待办、业务回执及原交付 Run 的只读投影，在专用临时空目录使用所选类型（Codex、Claude 或 Antigravity）的一次性无工具运行（Antigravity 额外挂载仅放行 `finish` 的 `.agents/hooks.json`，经 `stdin` `stream-json` 传入并最佳努力清理临时会话）。结论保存在观察者记录，原主会话经私有入口取回；审批、发布与合并权仍由原 Workflow 持有。[观察者控制端](../../src/control/issue-observer.mjs) · [情报页装配](dsh-plugins-catalog.md#观察者情报)

### Agent 角色与派工快照

L0 的角色目录声明可选 Agent、作用域和可用强度。每层配置给出完整的 Agent、模型和强度组合。L1 的 Orca 目录适配器核对源仓库，统一经公开 CLI（`orca agent installed` / `orca agent models --agent <id> [--worktree <selector>] --json --environment local`）读取安装状态与实时模型元数据（仅接受 `probe` / `live-session` 实时源），按 CLI 上下文、仓库/工作树与 Agent 隔离 20 秒成功缓存，强制刷新仅绕过本地缓存；目录发现失败或旧版无此子命令时返回不可用，控制端仍可读取和保存手动配置的模型 ID。[角色契约](../../src/platform/contracts/agent-profiles.mjs) · [Orca 目录适配器](../../src/agents/agent-catalog.mjs)

控制端从 SQLite 的 `agent_profiles` 按作用域和角色查询。在同一角色下依次取观察者事项覆盖、仓库覆盖和全局覆盖，其后取仓库和全局的 `default`，最后检查 `XIESHU_ORCA_AGENT` 并回退内置 Claude。Claude、Codex 与 Antigravity 在全部受管角色上对称开放，观察者仍按各端 CLI 能力过滤思维强度并拒绝会话专属档位。`agent_profiles` 是 Agent、模型与强度的唯一权威源。审查停损轮次由项目默认和单 PR 容器覆盖中的 `review.maxReviewRounds` 管理，可通过「项目配置」的编排区或配置 CLI/API 写入。`change_stream` 的快照与增量仅向有对应范围授权的 `workbench` 或 `operator` 发布 `agent-profile` 数据。[控制端用例](../../src/control/agent-profiles.mjs) · [登记库](../../src/control/project-store.mjs)

[Orca 会话适配器](../../src/control/orchestrator/adapters/managed-orca.mjs)将 `coder`、`reviewer`、`researcher`、`lead` 分别映射到 `delivery`、`review`、`investigation`、`lead`，未知会话角色在启动前被拒绝。实施会话建树时把选择写入计划，其他会话在启动时读取对应配置。已有会话继续复用，回执待核对时沿原 `pending_op_key` 回读。通信模块在已启用核对的事项上单独读取 `observer`。[编排守护进程](../../src/control/orchestrator/daemon.mjs) · [委托](../../src/control/issue-delegation.mjs) · [登记准入](../../src/control/project-admission.mjs)

### 配置退役预检

`project config inspect` 在一条 SQLite 只读连接上固定登记库快照，报告项目与容器声明、在途记录和归档配置的历史读数。切权后的 `gitHookDemand` 复用运行时需求计算，与注入使用同一权威配置。用 `project config show` 查阅各配置范围的当前有效值和来源。盘点绕过登记库迁移和身份回填。[控制端盘点](../../src/control/config-inspect.mjs) · [回归夹具](../../test/config-inspect.test.mjs)

本地 Stop、Clarification 与 PreTool Hook 在同一个 SQLite 只读快照解析有效配置。Stop 取项目 `guards.stop.enabled`（默认启用），Clarification 取项目 `clarification.enabled`（默认关闭）并读取主题和决定。全局 `interaction.operatorChannel` 默认和有效值均为 `parallel`。Schema 继续接受旧 `workbench` 和 `main-agent`，保留原始覆盖和修订号。控制端和本地 Hook 均按多端并行办理。已登记且未移除项目的受管写角色始终应用 `pretool-r1-r4` 平台 Floor。轻量 Hook 使用 C0 解析器，无需启动 DSH 或控制服务。

登记库配置写入与退役事务见[配置读写](architecture-onboarding.md)，切权过程与两次验收的历史决策见 [ADR-0003](../adr/0003-retire-flow-plugins-for-container-config.md)。

### 三层配置 v1 纯契约

全局、项目和容器覆盖文档各自带 `schemaVersion`。C0 契约由同一组路径声明校验器与字段说明（名称、`kind`、取值范围、分组、适用层级与可编辑标记；其中 `interaction.operatorChannel` 标为不可编辑，`review.maxReviewRounds` 的整数上下限引用 `MIN_/MAX_MAX_REVIEW_ROUNDS`，容器 `guardFloor` 为 `floor-json`），校验文档和显式 `set` / `unset` 补丁，输出规范文档、变化标记与字段来源，并按作用域或 `businessType` 查询字段说明。容器覆盖按 `businessType` 限制可写字段。持久化和配置入口负责读写与并发控制，解析函数只接收显式输入。Hook、注入与 Git Hook 需求按 C0 解析 `project_config`、`global_config` 与 `container_config_overrides`。[平台设置契约](../../src/platform/contracts/platform-settings.mjs) · [容器配置契约](../../src/platform/contracts/container-config.mjs) · [配置入口](../../src/control/project-store.mjs)

容器声明或覆盖提供 `guardFloor` 时，按平台、项目路径策略、容器声明和容器覆盖的顺序收紧约束。共享平台节点按角色投影，写者保留 `pretool-r1-r4` 等必选节点，验收容器保留 `read-only-workspace` 并拒绝配置写者节点。父层变更校验逐个试算子容器并返回冲突，保留原覆盖供处置。无容器声明 Floor 且无覆盖 Floor 时，`effectivePathFloor` 为 `undefined`，保持旧入口路径绑定条件。治理入口和新普通工单直接绑定生效的 Floor，切片按各自允许清单取交集。拒绝项可使用相对路径或目录前缀。
