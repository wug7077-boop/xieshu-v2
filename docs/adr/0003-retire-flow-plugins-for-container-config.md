# ADR-0003 退役流程插件表并采用容器级配置

**状态** Accepted

## 背景与选项

旧登记库的 `flow_plugins` 混存开关、审查模型和多个作用域的覆盖。工作台把配置、工作树盘点和调查回读放在同一个插件中。继续扩充旧表需要在每个执行入口重复判断配置作用域，保留双读和镜像则长期维持两套权威。直接切换并删表会失去核对迁移结果的原始数据。[父工单 #355](https://github.com/wug7077-boop/xieshu-v2/issues/355) · [退役工单 #387](https://github.com/wug7077-boop/xieshu-v2/issues/387)

## 决定

- 全局偏好、项目默认值和容器覆盖分别保存在 `global_config`、`project_config`、`container_config_overrides`。三层文档按 Schema 校验，容器声明与覆盖按业务类型合成有效值。容器声明和覆盖均无路径 Floor 时，沿用项目路径策略。Agent、模型和强度独立保存在 `agent_profiles`，各执行入口在原有时机固定角色快照。
- 工作台用 `@xieshu-v2/container-config` 编辑执行配置，用 `@xieshu-v2/worktrees` 与 `@xieshu-v2/investigations` 分别回读工作树和调查，角色配置继续由 `@xieshu-v2/agent-profiles` 提供。旧命令、HTTP 路由及 DSH bundle 随退役版本移除。
- 切权分两个放行点。维护窗口先执行 `config cutover --apply`，在同一事务内补齐目标配置、审查角色和独立收紧的容器 Floor，撤销旧流触发器，冻结旧表并记录源、目标摘要。恢复服务前执行只读 `config verify-cutover`，核对外键、完整性、两侧摘要和冻结触发器，保留验收回执。
- `config retire` 在 `cutover-frozen` 稳定运行之后单独办理。只读预检核对冻结状态、归档摘要、有效配置、外键和完整性。当前有效配置允许与切权时的目标摘要不同。显式写入时同一事务删除旧表和触发器，保留源摘要并记录 `retiredAt`。

## 影响

新登记库直接进入 `retired`，执行入口和本地 Hook 在冻结及退役库均使用现行配置。历史 `change_stream` 记录继续按原授权维度回放，裁剪后的旧 SSE 游标按当前授权快照恢复。存活 Workflow 沿用原类型和 Activity 名称。

退役 PR 的写入验收在隔离登记库执行。真实宿主的升级和删表在合入后由维护者单独批准，保留切权验收和退役回执。[配置与退役操作](../how-to/project-onboarding.md#配置盘点与退役) · [DSH 插件目录](../reference/dsh-plugins-catalog.md)
