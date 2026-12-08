# DSH 装配、注入与三层配置架构

本页维护 DSH 宿主装配边界、受管项目注入清单、Agent 角色快照、配置切权预检与三层配置纯契约；总览见[三层职责和迁移边界](architecture.md)，各 DSH 插件细节见[DSH 插件开发架构](dsh-plugins.md)。

## DSH 插件装配

DSH 负责装配宿主能力。profile 选择 bundle，Cordis 注入服务。插件在卸载时释放自己注册的路由和资源。Orca 提供执行会话，领域模块判断业务动作，Temporal 持有任务的等待与恢复状态。插件落点、服务注入、资源释放和配置验证见[DSH 开发架构](dsh-plugins.md)。

交付 CLI（`npm run task`）和试验 CLI（`npm run experiment`）必须能在 DSH 宿主未启动时独立运行。交付 CLI 连接 Temporal 并注册交付 Activity，试验 CLI 启动本地 Temporal 并运行固定场景。工作台通过 `experimentRecords` 回读固定试验的捕获和归档。试验配置额外注入可选的启动服务，复用试验 CLI 运行固定场景。[交付入口](../../bin/run-task.mjs) · [试验入口](../../bin/experiment.mjs) · [工作台启动试验](../../packages/experiment-runner/package.json)

16 个固定场景以 `deliveryCoreV2` 为交付核。S01–S10 直接装配 `deliveryCoreActivities`、分离式门禁执行器及临时项目登记库。S11 通过受管工单的默认入口，在一个 Run 中找回原工作树和会话、接入任务对话并核对 PR。S12 执行写入权争用，S13 执行切片候选归集，切片发布父 Workflow 委托 `deliveryCoreV2` 子 Run。试验保存真实 Temporal 事件、分离式门禁意图及本地替身的反馈和传输账本。回执不明时，轨迹关联首次派发与沿原键进行的只读核对。工作台按清单中的交付核显示本轮证据，也可只读打开 `autoSinglePr` 历史归档。

工作台通过独立的 `deliveryRecords` 查询真实交付。该服务持有可选的 Temporal 只读连接，并读取签收索引及 Orca、Temporal、GitHub 留存的原件，在时间线上标明每条记录的来源。签收记录可在交付 Worker、Temporal 和 Orca 会话结束后回读。两个记录服务由现有记录 bundle 装配。批准与合并由绑定任务的 Workflow 处理。[真实交付观察入口](../how-to/workbenches.md#试验可视化工作台)

项目管理、流程插件、工作树、调查详情、Agent 配置、任务对话、容器配置、观察者情报、门禁管理与门禁诊断均作为可独立装卸的 DSH bundle 挂载在 `/xieshu/*`，通过 `@xieshu-v2/workbench-shell`、`@xieshu-v2/daemon-client` 或 `@xieshu-v2/project-console` 访问控制端，卸载时释放路由与连接而不改变控制端状态。各插件路由、接口与验收清单见[DSH 插件目录](dsh-plugins-catalog.md)。

### 项目注入与共享底座

项目接入页通过 `project-console` 读取控制端 `project injection` 与 `project doctor` 共用的清单，回读接入、CI、项目级 Git 钩子、仓级开关及用户级触发入口。`injection apply` 通过登记库中的单行 SQLite 租约串行办理项目及共享用户配置注入；卸载预留与任务预留共用短写事务互锁，进程中断后卸载持续阻断准入，直到操作员显式恢复并通过回读。项目卸载只处理该仓。共享底座引用包括可切换的项目开关、容器 Git Hook 需求和写入占用。切权后，注入把澄清、Git Hook 和 Stop 的项目开关写入 `project_config`，配置变更与写入同事务投影。PreTool 平台 Floor 为只读条目。

用户级澄清、工具执行前护栏、交卷自检和任务通信共享固定的 `~/.local/bin/xieshu-hook` 启动器，绑定控制树和登记库，通过 POSIX `exec` 转发到对应 Node 脚本；换发布目录只更新 CLI 与启动器，三端配置沿用已审阅命令。Codex 授权诊断按配置文件路径、事件、组序号、处理器序号及 `matcher` 只读核对 `[hooks.state]`；安装与卸载保护已停用位置和其他处理器的授权指纹，无法无损改写或存在未核实的第三方启动器依赖时保留原文与启动器（具体词法解析与边界见源码与回归测试）。[项目注入清单](../../src/control/project-injection.mjs) · [启动器](../../src/control/global-trigger.mjs) · [Codex 授权诊断](../../src/control/codex-hook-trust.mjs) · [操作说明](../how-to/project-onboarding.md#受管项目注入)

### 观察者调用边界

观察者由沟通控制端在两个节点调用：绑定会话的恢复 Hook 以原生恢复边界为操作键，整单交付准备以本次消息的操作键和内容为准。同一键回读已有核对，所选类型与承办回执保存在本单独立记录。核对输入仅来自冻结任务卡或本单草稿、待办、业务回执及原交付 Run 的只读投影，在专用临时目录使用所选类型的一次性无工具运行。结论保存在观察者记录，原主会话经私有入口取回；审批、发布与合并权仍由原 Workflow 持有。[观察者控制端](../../src/control/issue-observer.mjs) · [情报页装配](dsh-plugins-catalog.md#观察者情报)

### Agent 角色与派工快照

L0 的角色目录声明可选 Agent、作用域和可用强度。每层配置给出完整的 Agent、模型和强度组合。L1 的 Orca 目录适配器核对源仓库，读取安装状态和实时模型元数据，成功查询短缓存并可强制刷新。目录发现失败时，控制端仍可读取和保存手动配置的模型 ID。[角色契约](../../src/platform/contracts/agent-profiles.mjs) · [Orca 目录适配器](../../src/agents/agent-catalog.mjs)

控制端从 SQLite 的 `agent_profiles` 按作用域和角色查询。在同一角色下依次取观察者事项覆盖、仓库覆盖、旧权威阶段的审查设置和全局覆盖，其后取仓库和全局的 `default`，最后检查 `XIESHU_ORCA_AGENT` 并回退内置 Claude。只读验收和观察者跳过不适用的默认 Agent。在 `legacy` / `shadow` 阶段，仓级审查设置镜像到 `flow_plugins` 并保留旧启停状态；切权后 `agent_profiles` 是 Agent、模型与强度的唯一权威源。审查停损轮次由项目默认和单 PR 容器覆盖中的 `review.maxReviewRounds` 管理，可通过「容器配置」的编排区或配置 CLI/API 写入。`change_stream` 的快照与增量仅向有对应范围授权的 `workbench` 或 `operator` 发布 `agent-profile` 数据。[控制端用例](../../src/control/agent-profiles.mjs) · [登记库](../../src/control/project-store.mjs)

单工单实施与只读验收在建树计划中固定配置，委托、审查和调查使用各自的原委托或批准快照。派审复用预派记录时同时核对 Agent、模型、强度和候选绑定。受管切片和治理在登记预留中固定配置，观察者在本次核对认领时保存所选配置。回执待核对时使用原快照和原操作键。既有工作流和 Activity 名称沿用原历史。[单工单开工](../../src/control/run-issue-task.mjs) · [委托](../../src/control/issue-delegation.mjs) · [登记准入](../../src/control/project-admission.mjs)

### 配置切权预检

`project config inspect` 在一条 SQLite 只读连接上固定登记库快照，直接读取原始项目声明、容器配置和在途记录。控制端用同一快照复用审查角色解析和护栏校验，报告配置门面、Hook 和注入巡检各自采用的作用域及缺行默认值。预检绕过登记库迁移和身份回填，旧库缺表时以实际读到的登记记录为准。[控制端预检](../../src/control/config-inspect.mjs) · [回归夹具](../../test/config-inspect.test.mjs)

登记库使用 DELETE 日志模式并启用外键。新增的 `global_config`、`project_config` 和 `container_config_overrides` 保存有版本的显式配置，`config_migrations` 保存演练阶段和证据。普通可写开库会补齐结构并运行既有身份回填，不会执行影子迁移或修改迁移阶段；盘点原始资料时应在可写开库前使用只读入口或 SQLite 一致性备份。配置写入按 `expectedRevision` 核对，同值写入保持修订号，移除最后一个字段仍保留版本与修订号。容器与项目的显式删除先删除各自的配置，所有者删除被外键或生命周期围栏拒绝时整笔回滚。

`project config shadow-migrate` 先在只读快照核对逐项有效值，再在短事务内复核输入与目标快照，写入三层配置、缺失的 review 角色和 `shadow` 回执。缺失的 review 角色回填至 `agent_profiles` 并标记为影子数据，旧角色读取入口继续解析原审查配置，原订阅快照和增量排除影子回填。活跃仓关闭 PreTool 会阻断演练；已登记容器旧覆盖超出 C0 允许字段时报告 `unsupported-container-override` 并拒绝写入整库。普通继承项目默认值的只读 `acceptance` 容器在新契约下不请求 Git Hook，因此其旧需求 `true → false` 会作为预期切权差异列入检查而不阻断演练；仅当全仓旧需求都来自这类容器时，项目汇总变化也作为预期差异。可写容器的声明差异仍按未解释差异阻断。运行时继续以旧配置和旧 Floor 为准。[影子迁移器](../../src/control/config-migration.mjs) · [回归夹具](../../test/config-migration.test.mjs)

本地 Stop、Clarification 与 PreTool Hook 在同一个 SQLite 只读快照读取 `config_migrations` 阶段。缺少迁移表或记录，以及 `legacy` / `shadow` 阶段沿用 `flow_plugins`；`cutover-frozen` / `retired` 阶段则不查询旧表。此时 Stop 取项目 `guards.stop.enabled`（默认启用），Clarification 取项目 `clarification.enabled`（默认关闭）与全局 `interaction.operatorChannel`（由旧 `workbench-control` 迁入），并在同快照读取主题和决定。已登记且未移除项目的受管写角色始终应用 `pretool-r1-r4` 平台 Floor，项目开关不能停用；已移除项目不应用该 Floor。轻量 Hook 只读使用 C0 解析器，不经过 DSH 或项目存储入口。

### 三层配置 v1 纯契约

全局、项目和容器覆盖文档各自带 `schemaVersion`。C0 契约校验文档和显式 `set` / `unset` 补丁，输出规范文档、变化标记与字段来源。容器覆盖按 `businessType` 限制可写字段。持久化和配置入口负责读写与并发控制，解析函数只接收显式输入。切权前的兼容入口仍以 `flow_plugins` 为准；切权后 Hook、注入与 Git Hook 需求分别按 C0 解析 `project_config`、`global_config` 与 `container_config_overrides`，不读写旧插件表。[平台设置契约](../../src/platform/contracts/platform-settings.mjs) · [容器配置契约](../../src/platform/contracts/container-config.mjs) · [配置入口](../../src/control/project-store.mjs)

容器声明或覆盖提供 `guardFloor` 时，按平台、项目路径策略、容器声明和容器覆盖的顺序收紧约束。共享平台节点按角色投影，写者保留 `pretool-r1-r4` 等必选节点，验收容器保留 `read-only-workspace` 并拒绝配置写者节点。父层变更校验逐个试算子容器并返回冲突，保留原覆盖供处置。无容器声明 Floor 且无覆盖 Floor 时，`effectivePathFloor` 为 `undefined`，保持旧入口路径绑定条件。治理入口直接绑定 Floor，普通工单还解析项目白名单，切片按各自允许清单取交集；拒绝项可使用相对路径或目录前缀。
