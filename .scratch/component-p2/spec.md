# P2：交付阶段兼容与 Hook 冷启动实测

本页是协枢 V2 P2 并行实施任务的主题入口，回答两项问题：交付状态消费者如何保持与真实可达阶段兼容并安全降级（AC1），以及 Hook 冷启动耗时的主要归因与是否需要立刻优化（AC2）。

- **参考基准**：`origin/main` `ff3430fcd66ae7a960ed637e53d15924a915d358`（建树起点与参考基准一致）
- **独立分支与工作树**：`wug7077-boop/xieshu-components-p2`（`/home/wuguoqiang/orca/workspaces/xieshu-v2/xieshu-components-p2`）
- **需求来源**：原评审方案 `component-decoupling-review/spec.md` 与 `research/evidence.md` 的两项 P2
- **与 P1 的边界**：不触及 P1 负责的对话 UI、三套项目 CLI、`project-console`、门禁脚本、`scripts/hook-closure-baseline.json`、`.dependency-cruiser.cjs`、架构图与生成器及共享 `package.json`。

## AC1：交付阶段兼容与安全降级

详见[阶段兼容契约与实证记录](research/phase-compatibility-evidence.md)。

- **契约测试（`test/delivery-phase-compatibility.test.mjs`）**：使用 TypeScript AST 直接从 `src/engine/delivery-core-v2.ts`、`src/engine/slice-pr-delivery.ts` 结合真实 `issueDeliveryManifest` 与 `sliceDeliveryManifest(0|1)` 推导受支持写点的真实可达阶段，不合成全局枚举、不抄写四份白名单；包含 4 类消费者漏接变异反例，并对未支持的 `phase` 写点（shorthand `{ phase }`、带引号/计算属性键 `{'phase': ...}`、直接 `*.phase = ...` 赋值等）带源码行列定位显式失败。规则边界明确：静态 AST 不做任意间接数据流或运行期拼接键名的解释。
- **最小只读读取修复**：
  - `packages/experiment-records/src/live-deliveries.mjs`：为 `SHA`/`HASH`/`REPOSITORY`/`RUN_ID` 补齐严格原始类型检查（防止 `[SHA]` 数组或可强转对象绕过 `.test()` 或触发 `.toLowerCase()` 抛错）；禁止普通单非 `merged` 阶段或缺少 `pr`/`sha`/`mergeSha` 时输出 `mergeSha` 与 `githubReadback.merged = true`；切片父 Run 在线查询结果被降级为 `phase = null` 时同步将 `queryStatus` 置为 `'unavailable'`。
  - `packages/experiment-records/src/live-slice-pr-delivery.mjs`：从切片子 Run 移除不可达的 `awaiting-review-risk-decision`；按 `mode === 'split' && maxRepairs === 1` 区分固定切片与可修复切片（固定切片拒绝 `sending-feedback`、`awaiting-repair-candidate` 与 `attempt = 2`）；区分父 Run `split` 与 `combined` 模式可达阶段（`split` 拒绝 `preparing-integration` / `integration-blocked`）；运行中父 Run 若缺少已核实的子 Run 合并回执，禁止凭查询阶段判定 `merged`；子完成回执缺失 `target`/`sha` 或与启动时已固定的 `repository`/`branch`/`baseSha`/`policyDigest` 冲突时安全忽略，不抛错且降级为 `needs-attention`。
- **现行安全降级保留**：`src/control/communication-schedule-guard.mjs`、`src/domain/main-agent-drive.mjs`、`src/control/delivery-transition-consumer.mjs` 与旧历史回读（V1 `autoSinglePr`、`issueTaskIntake`、`deliveryTerminalPhase`、V2 切片归档与离线历史重放）经实测已满足安全降级语义，仅补齐契约与回归测试，未改 T3 核心流程。

## AC2：Hook 冷启动实测与优化决策

详见[Hook 冷启动分项基准与归因报告](research/hook-cold-start-report.md)及原始采样 [hook-cold-start-isolated.json](research/hook-cold-start-isolated.json)。

- **可复用、严格隔离、手动启用的基准工具**：
  - `scripts/benchmark-hook-cold-start.mjs`：零真实副作用，全程在临时目录与隔离环境变量下运行（屏蔽继承的 `HOME`、`XDG_*`、`GIT_DIR`、`GIT_WORK_TREE`、`GIT_CONFIG_*`、`GIT_TEMPLATE_DIR` 与真实凭据），使用临时 SQLite 与 `127.0.0.1:0` 临时回环端口，初始化异常也清理临时目录。
  - `test/benchmark-hook-cold-start.test.mjs`：默认 `npm test` 只跑轻量环境隔离与异常清理回归（< 1s，不并发采样）；全路径基准 CLI smoke 由 `XIESHU_BENCH_SMOKE=1` 手动触发。
- **核心实测结论（Node.js v24.19.0，6 核共享主机，串行多轮采样；原始隔离采样文件 `hook-cold-start-isolated.json` 采集自 `681027e+dirty`，其中产品与 Hook 代码与 `ff3430f`/`681027e` 一致，`+dirty` 为当时尚未提交的测量脚本与测试）**：
  1. **空 Node.js 启动底噪**本身已达 P50 38.4–48.3 ms（P95 60.1–88.7 ms，共享高负载下可达 140 ms）；`xieshu-hook` 的 `/bin/sh exec node` 在两组负载下分别为 38.50 ms / 57.69 ms P50。因此 PreTool 的 **25 ms 非受管** 与 **60 ms 受管** 优化目标在冷启动 Node.js CLI 架构下难以仅靠局部 JS 微调达成（非受管 `paired.hookExecution` P50 仅 6.93–7.07 ms，主要耗时是 Node 启动与模块加载）。
  2. **沟通 Stop（200 ms 硬门限，不放宽；在 1m loadavg 7.2–8.5 复测三轮均未通过，放行 P95 175.9–293.4 ms、阻断 P95 221.9–299.9 ms）在同次调用分段（`paired`）中，入口静态模块加载占比较高**：`paired.moduleImport` P50 为 96.22–103.66 ms（较低负载参照为 73.63–75.16 ms），单模块独立加载探测显示 `node:http`（36.1–47.6 ms P50）与 `session-hook-config.mjs`（44.8 ms P50，静态拉入 `codex-hook-trust.mjs` 与 `smol-toml`）开销突出；相比之下，进程内温态回环 HTTP `GET /v1/active-thread`（2.21–5.24 ms P50）和单次 Git 发现（5.61–7.61 ms P50）绝对值较小。
  3. **区分同次分段与独立组 E2E**：在隔离后 `681027e+dirty`（1m loadavg 14.16–19.31）的独立组 E2E 采样中，受高负载调度波动影响，沟通 Stop 放行 E2E P50 中位数为 **227.35 ms**（各轮 P95：391.7 / 175.9 / 288.6 ms），阻断 E2E P50 中位数为 **196.51 ms**（各轮 P95：817.5 / 281.7 / 296.6 ms），不能将独立组统计量之差直接视为固定因果差值；仅在同次调用分段 `paired.hookExecution`（放行 P50 组中位 34.52 ms vs 阻断 41.72 ms）和温态微基准（`sqliteTurnsRunnable` 13.62 ms vs `sqliteTurnsParked` 0.26 ms，另多一次 `linkedSessionHookLocation` Git 发现）中观察到阻断执行段存在额外开销。
  4. **本地 Stop 护栏（200 ms 硬门限）**在 `XIESHU_STOP_GUARD_LATENCY=1` 三轮复测中全部通过（5 轮 P95 中位数 142.2 / 125.3 / 117.9 ms < 200 ms，1m loadavg 9.2–9.6）；在极高负载（14.2–19.3）下的隔离基准 E2E P50 中位数为 178.28 ms（受管放行），同次分段为 `nodeBootAndExit` 65.79 ms、`moduleImport` 61.09 ms、`hookExecution` 38.06 ms。
- **优化决策：本轮不做猜测性或低证据的局部代码优化，保留独立可合入的兼容修复与测量底座，并将需改 C4 闭包/共享接口的待验证优化假设单列汇报**：
  - 针对沟通 Stop 与本地 Stop 的模块加载热点，候选优化方向（拆分薄运行入口、将 `communicationClient` 与服务端拆离并评估 `node:net` 替代 `node:http`、按需懒加载 `session-hook-config`/`codex-hook-trust`/`smol-toml`）均涉及 `scripts/hook-closure-baseline.json`（C4 闭包）、共享接口及架构图生成（属 P1 范围）。因多模块共享传递内置依赖，单模块独立导入耗时不可直接相加折算为预期收益，具体减幅须以同负载受控 A/B 实测验证。
  - 在不触及 C4 闭包的条件下，仅改单次 SQLite 重复写入或合并单次 `git` 调用缺乏端到端稳定收益证据（放行路径本身几乎无 SQLite 写盘，却仍在高负载超 200 ms），因此不在 P2 做猜测性微调。

## 与 P1 集成需核对项

1. **C4 闭包与架构图联动**：P1 清理完 `scripts/hook-closure-baseline.json` 与生成器后，若实施上述「薄 Hook 运行入口 + 拆分 `communicationClient` + 懒加载 `codex-hook-trust`/`smol-toml`」优化，需同步更新 C4 闭包基线与图版，并以 `scripts/benchmark-hook-cold-start.mjs` 做同负载前后对照。
2. **文件无重叠**：本分支仅修改 `packages/experiment-records/src/live-deliveries.mjs` 与 `packages/experiment-records/src/live-slice-pr-delivery.mjs`，其余均为新增文件（`test/delivery-phase-compatibility.test.mjs`、`scripts/benchmark-hook-cold-start.mjs`、`test/benchmark-hook-cold-start.test.mjs`、`.scratch/component-p2/*`），与 P1 改动范围完全无交集。
3. **验证层级**：本任务改动全部位于 T2（只读记录投影、测试与手动基准工具），未触及 `src/engine/` 或任何 T3 交付核心路径；全量 `npm test`（含 `test/replay-history.test.mjs` 离线重放）与 `npm run check:architecture` 已通过；`npm run test:integration` 与 16 场景 `npm run experiment` 按 T2 分层本地免跑，由后续 PR CI 与合并队列全量兜底。
