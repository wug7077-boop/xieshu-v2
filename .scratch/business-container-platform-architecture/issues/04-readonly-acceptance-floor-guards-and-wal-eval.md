# 04 · 只读验收第二业务、护栏 Floor 下界与按库实测 WAL

- **Status**: Draft
- **Blocked by**: [03-tx-fixes-idempotent-commands-and-change-seq-sse.md](03-tx-fixes-idempotent-commands-and-change-seq-sse.md)
- **对应设计**：[design.md §2.2, §3.2](../design.md)

## 目标

以**只读验收**作为首个真正的非单 PR 业务线完整验证平台解耦能力（不需要任何单 PR 必填配置与 writer 能力，工作台按能力呈现且装卸不影响在途任务），同步落地**护栏 L1 共享安装面（需求者集合 + 指纹保全原钩）**、**强制护栏 Floor 下界合并（拒并/许交/只紧不松）**与**交付/只读验收/澄清三类工作树角色分流**，并在缩短事务基础上按真实权限与锁竞争矩阵实测后按库决定 `registry.sqlite` 是否切 WAL（源仓 `writer-claims.sqlite` 明确保留 rollback 模式）。

## 范围与改动边界

- **范围内**：
  - 将只读验收迁入 `src/business/acceptance/`：不依赖 `workflow / job / allowedPaths` 等单 PR 字段；独立登记只读 workspace 身份且**绝不获取 `writer-claims` 写权能力**（OS/执行器约束文件与凭据写权，Git Hook 只挡 Git，无 claim 绝不等同允许写），保留历史入口与重放兼容；
  - 落地强制护栏 **Floor 下界合并**（按角色和阶段：拒绝集取并、允许集取交、容器不可自删强制节点；已识别受管但策略缺失/损坏时 Fail-Closed 拒危险写，真实未受管维持原语义）；澄清树单列限定主题路径/动作的角色（允许 `clarification save` 提交主题资料）；
  - 落地 L1 物理安装面需求者跟踪：按源仓 `git common dir` 与用户/Agent/宿主配置记录可重算的需求者集合；卸载前核对最后使用方、在途实例与安装指纹并保全用户原有钩子；
  - 工作台页面按实例/容器能力声明动态展示操作（只读验收不显示 PR 合并/派工按钮），装卸前端 DSH bundle 不影响在途任务；
  - **WAL 专项实测与审慎试点**：源仓 `writer-claims.sqlite` 明确保持 rollback 模式；针对 `registry.sqlite` 在真实 Hook UID、只读目录、首开、末连接退出、崩溃恢复、锁竞争与备份场景做实测矩阵（严禁活库 `immutable=1` 或手造空 `-shm`），确认达标后再按库决策是否启用 WAL 并记录 `p50/p95/p99` 对比证据。
- **范围外**：暂不修改 `auto-workflow.ts` 主交付循环；不接外部 IM。

## 验收条件（AC）

1. **第二业务零单 PR 耦合验证**：无单 PR CI/白名单配置的项目可直接建立并跑通只读验收实例；该实例零 `writer-claims` 写权、无法触发派工或代码写操作；工作台按能力渲染且装卸 bundle 零影响在途实例。
2. **Floor 下界与三角色护栏验证**：容器试图放松平台/项目强制拒绝规则被拒绝或合并失效（只紧不松）；已识别受管但策略损坏时拒危险写；澄清树 `save` 仅放行主题目录提交；同仓删单容器绝不误卸同仓共享 Git Hook 或用户原钩。
3. **WAL 权限与延迟矩阵实测证据**：产出 `registry.sqlite` 实测报告（覆盖只读目录、首开、末连接退出、崩溃恢复、并发锁竞争与 Hook 冷热 `p50/p95/p99`）；断言源仓 `writer-claims.sqlite` 保持 rollback 模式且零 `SQLITE_BUSY` 回归。
