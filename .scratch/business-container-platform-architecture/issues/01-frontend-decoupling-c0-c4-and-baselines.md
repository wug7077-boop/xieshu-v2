# 01 · 4328 拆横向边、C0–C4 默认拒绝门禁与运行/延迟基线

- **Status**: Draft
- **Blocked by**: None（基于 `4449faf` 立即启动）
- **对应设计**：[design.md §1, §4.3, §5](../design.md) · [ADR-0001](../drafts/adr-0001-thin-kernel-event-bus-spi.md)

## 目标

在不改变任何默认运行时路径的前提下，先完成三件零风险地基工作：① 拆分 `createControlPage`（页面壳下沉至 `workbench-shell` 服务端子入口，客户端抽入 C2 `@xieshu-v2/daemon-client`）切断 `packages/issue-observer/src/index.mjs:2` 对 `communication/control-page` 的横向依赖；② 在 `.dependency-cruiser.cjs` 落盘 C0–C4 默认拒绝静态门禁与 Hook 传递闭包/UI 零凭据审计；③ 固化全部存量重放、离线 16 场景与 Hook 冷热/锁竞争 `p50/p95/p99` 基线。

## 范围与改动边界

- **范围内**：
  - 拆分 `packages/communication` 中的 `createControlPage`：静态资源与导航页面壳移至 `packages/workbench-shell` 服务端子入口；新建普通 C2 库 `packages/daemon-client`（固定 origin、凭据绑定、`redirect: 'error'`、超时、错误与类型化能力函数），`issue-observer` 与 `communication` 均改引 `workbench-shell` + `daemon-client`，并增加打包产物测试断言**浏览器产物严禁打入凭据读取逻辑**；
  - 建立 `src/platform/{contracts,application,sqlite}`、`src/business/`、`src/adapters/` 顶层目录约定，并在 `.dependency-cruiser.cjs` 落地 C0–C4 默认拒绝白名单：业务禁跨业务深导入、契约与纯规则禁 IO/DSH/Temporal 客户端、Workflow 仅到确定性模块与 Workflow SDK、Hook 传递闭包仅允许审过的本地依赖、UI 只能到只读投影或能力客户端、运行时禁止受管项目路径提供插件代码；
  - 固化并核对 `4449faf` 基线测试：78 事件、旧轮询、模糊反馈、旧 `intake/continuation` 与 `#203` 两份 pre-gateway 历史重放；记录停 4328 时 `npm run task`、离线 16 场景 `npm run experiment`，以及 `stop-guard-hook`（100ms）、`pretool-guard-hook`（200ms）、`git-hook-check`（10s）含冷启动与锁竞争的实测 `p50/p95/p99` 基线报告。
- **范围外**：不改变默认 CLI/HTTP/Workflow 运行路径；不强行合并既有 14 个前端包；不改 SQLite 表结构。

## 验收条件（AC）

1. **横向依赖清零**：`packages/issue-observer` 不再依赖 `@xieshu-v2/communication`；动态加载与打包产物测试证明浏览器端产物零凭据读取代码。
2. **C0–C4 门禁反例全部拦截**：单测验证业务跨业务深导入、纯规则导入 IO/DSH/Temporal、Workflow 导入非确定性模块、Hook 闭包引入未审依赖、UI 直开写库均被 `npm run check:architecture` 拦截报错。
3. **运行与延迟基线完整落盘**：全量单测、全部历史重放、集成回归、16 场景离线试验全绿；Hook 冷热与锁竞争 `p50/p95/p99` 基线数据已落盘可复测。
