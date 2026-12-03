# 05 · `ContainerDefinition`、单表 `business_containers` 与墓碑清理

- **Status**: Draft
- **Blocked by**: [02-l1-resource-plugins-and-reference-guards.md](02-l1-resource-plugins-and-reference-guards.md), [03-workspace-aspect-plugins-and-plugin-manager.md](03-workspace-aspect-plugins-and-plugin-manager.md), [04-autoloop-event-bus-and-multi-channel-spi.md](04-autoloop-event-bus-and-multi-channel-spi.md)
- **对应设计**：[design.md §2–§4](../design.md) · 参考 `dsh-tunnel-view` ADR-0004

## 目标

落地第二组正交 SPI **`ContainerDefinition`** 与最后 1 张核心新表 **`business_containers`**（直接内置容器私有 `policy_json`、`generation`、`revision`，不建冗余 `container_policy_configs` 与 `flow_presets` 表）：使每个受管项目 1:N 拥有多个具名业务容器实例（现行 A–Q 收编为「受管代码交付容器」，并列「只读验收」「双切片」「文档治理」），只读 Preset 由代码常量导出供新建时一次性拷贝，接入 `LifecycleDrainEngine` 完成墓碑清理。

## 范围与改动边界

- **范围内**：
  - 新增唯一容器核心表 `business_containers(id, repository, engine_kind, status, generation, revision, policy_json, ...)`，复用切片 02 的 `lifecycle_tombstones`；
  - 定义 `ContainerDefinition` 具名注册表（`managed-pr-delivery` / `read-only-acceptance` / `parallel-slices` / `document-governance`）与零 I/O 策略合规校验器（置于 `@xieshu-v2/contracts` C0 层：校验必选 L1 资源引用完备、受管交付必选安全门禁不可被静默移除、路径策略与引擎类型匹配）；
  - 各域流程策略（澄清、准入、审查模型、门禁开关、路径白名单）统一存于容器私有 `business_containers.policy_json`，由代码导出只读常量 Preset 供新建一键拷贝；
  - 接入 `LifecycleDrainEngine` 实现容器删除两阶段保护与墓碑续清（`active → draining → Fail-Closed 核验 → tombstone`），绝不误伤共享 L1 资源与同仓兄弟容器的 Git Hook 安装面；
  - 为既有已登记受管仓库提供自动迁移，生成默认「受管代码交付容器实例」（及按需「只读验收」「文档治理」容器），平滑衔接现有 CLI 与 4328 页面。
- **范围外**：不做通用 DAG 节点解释器；不建 `container_policy_configs` 或 `flow_presets` 库表；不做跨容器自动编排（仅保终态写标准 `BusEvent`）；暂不替换存量 `autoSinglePr` 内部引擎实现（留至切片 06）。

## 验收条件（AC）

1. **一项目多容器 + 私有策略强隔离**：同仓可并行运行多具名容器；两项目从同一代码常量 Preset 拷贝创建审查配置后，修改项目 B 的 `policy_json` 零波及项目 A，且同表 `revision` 并发更新触发 409。
2. **容器策略静态合规校验**：缺失必选 L1 资源引用、在受管交付容器移除必选安全门禁或在只读验收容器误挂 PR 门禁时，保存容器返回 HTTP 422 并给出结构化诊断。
3. **两阶段删除保护与墓碑续清**：删含在途容器或 Temporal 不可达返回 409；删空容器模拟中途崩溃重启后幂等续清并物理删除，同仓兄弟容器与 L1 Git Hook 安装面完好无损。
4. **现行流程无缝收编**：既有项目自动映射默认受管代码交付容器，原有单 PR、双候选、只读验收、文档治理回归测试全绿。

## Comments

- 砍掉冗余分表与入库模板表后，整套 L2 容器层仅需 1 张 `business_containers` 表，数据一致性与迁移复杂度降到最低。
