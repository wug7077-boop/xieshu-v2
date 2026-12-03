# 03 · 统一 `GateProvider`（拆安装/策略面）与四 Tab 统一插件管理页

- **Status**: Draft
- **Blocked by**: [01-microkernel-store-and-c0-c4-gates.md](01-microkernel-store-and-c0-c4-gates.md), [02-l1-resource-plugins-and-reference-guards.md](02-l1-resource-plugins-and-reference-guards.md)
- **对应设计**：[design.md §3–§4](../design.md) · 对齐 [gate-diagnostics.md](../../../docs/explanation/design/gate-diagnostics.md)

## 目标

彻底清除 `src/control/flow-plugins.mjs` 与 `src/control/project-injection.mjs` 的硬编码特判；落地第三组正交 SPI **`GateProvider`**（按 `timing: 'pre-tool' | 'pre-commit' | 'pre-publish' | 'pre-merge'` 统一门禁概念，对齐 `gate-diagnostics`），将护栏拆为 **L1 物理安装面（仓/用户级防同仓多容器互踩）** 与 **L2 策略面（开工快照写入源仓 `writer_bindings`，~20ms 短命 Hook 零额外查表直接生效）**；并在保留既有 14 个前端包的前提下，将 `packages/flow-plugins` 渐进升级为四 Tab 统一插件管理页（复用现有 `flow_plugins` 表，不新建冗余元数据表）。

## 范围与改动边界

- **范围内**：
  - 落地 `GateProvider` 契约（含 `installScope` 安装面、`buildWriterBindingPolicy()` 策略面快照、以及 `diagnose / smoke` 诊断接口，并为切片 06 预留 `evaluateCandidate()` 按 SHA 卡点）；
  - 将 `orca-issue-display-name`、`project-git-hooks`、`agent-pretool-guard`、`agent-stop-guard` 与 `issue-observer` 改造为自注册 C3 插件；**执行面脚本（`bin/*-hook.mjs` 与源仓 Git 钩子）保持 ~20ms 原生轻脚本直引 `@xieshu-v2/contracts` 与只读 `writer_bindings`**；
  - `project-injection.mjs`、`project-health.mjs`、`gate-diagnose.mjs` 退化为遍历注册表的通用引擎；
  - 在既有 `packages/flow-plugins` 中升级四 Tab 统一插件管理 UI（`topology / architecture / config / diagnostics`），同屏纳管 L1 资源与 L2 门禁/策略，复用现有 `gate-diagnostics` 探针与隔离冒烟接入 Tab4。
- **范围外**：不强行合并 14 个既有前端 `packages/*`；不新建 `plugin_registry_meta` 表；不改动 4330 沟通服务与 `auto-workflow.ts`。

## 验收条件（AC）

1. **零内核硬编码**：`flow-plugins.mjs` 与 `project-injection.mjs` 不再出现具体插件 ID 字符串特判；新增测试假 `GateProvider` 零改 C2 底座即可出现在清单、注入与诊断中。
2. **安装面与策略面分离**：同仓两套容器配置不同白名单/角色策略，开工后各自策略写入源仓 `writer_bindings` 且 ~20ms `pretool-guard-hook` 按当前工作树绑定精确拦截；停用或删单容器绝不误卸同仓共享 Git Hook 或用户级 Hook。
3. **四 Tab 详情与隔离冒烟**：任意已注册资源/门禁均支持四 Tab 详情与隔离冒烟，Hook 实测延迟无劣化。
4. **独立装卸与只读边界**：卸载工作台插件管理包只关路由与导航，不改变持久化状态或源仓 Git 钩子，4328 仍不直开写 SQLite。

## Comments

- 统一 `GateProvider` 概念后，`pre-tool / pre-commit` 护栏与切片 06 的 `pre-publish / pre-merge` 候选门禁共用一套诊断与配置模型，避免概念分裂。
