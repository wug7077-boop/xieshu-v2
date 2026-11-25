# Issue 定稿和候选验收证据研究报告

本报告核对哪些环节能复用协枢现有机制、哪些静态直觉经动态冒烟后被修正，以及真实试点还要验证什么。目标流程和交付条件以[规格](../spec.md)为准。

## 三轮冒烟与复核记录

前两轮冒烟基于 `b0ccdef45340c913a3f1e0c2badc07ada8ebf900`；第三轮在 PR #66 合入后，由主 Agent 严格按新流程对 `origin/main` 的 `e154201330e43bd2f2ea4a124de74036010b00a5` 先派只读子 Agent 做 `B + C1` 初判，再开启分离头指针 `C2` 临时树 `/tmp/xieshu-65-e154201-c2-smoke` 完成全量基线与反例实测，取证后销毁临时树。

| 环节 | `b0ccdef` 早期两轮冒烟 | `e154201` 新流程 `B + C1 + C2` 实测结果 |
| --- | --- | --- |
| 需求判断与 DSH 门禁反例 | 普通空状态文案可直接成稿；DSH 门禁发现 12 条 `workbench-shell`（全仓共 16 条）`couldNotResolve` 边，架构检查仍以 `0` 退出。当时推测跨包未导出导入会落入 `couldNotResolve`。 | **修正关键假设**：干净 `e154201` 的 16 条 `couldNotResolve` 实为 `@xieshu-v2/workbench-shell`（12）、`@xieshu-v2/project-console`（2）和 `@temporalio/common/proto-utils`（2），源于 `.dependency-cruiser.cjs` 未配 ESM `exportsFields`；而向 `packages/gate-diagnostics/src/index.mjs` 注入包名私有子路径 `import '@xieshu-v2/precommit-workbench/src/controller.mjs'`（2b）时，实际沿工作区软链解析为本地文件（`couldNotResolve: false`），与相对路径 `../../precommit-workbench/src/controller.mjs`（2c）一样因缺少插件横向隔离规则而以 **`exit 0`、`violations: []` 静默漏放**。 |
| Issue 到任务卡与隔离集成 | 相关单测与启用准入的隔离集成通过，`AC` 行保留证据链接。 | 全量单测 **336/336 通过**，`governance-local` 确认 `blocked: false, checks: [], changes: []`。三组 Temporal 隔离集成（`issue-intake` 默认、`ordinary` 开放路径模式、`slice-collection` 双切片）全部 `passed`。实测确认 `Design Document` 支持 `.scratch/<slug>/spec.md` 永久链接；单工单与双切片简报均保留**单行** `AC<n>:` 内的证据链接，但续行内容在双切片 `acceptanceItems[id]` 中会被截断。 |
| 候选四列验收表与换版协议 | 候选末行上方的四列验收表兼容候选读取。 | 用 `readCandidate(input, previousSha)`（`input.commandRunner` 内存夹具）实测证实：正文含四列验收表 + 末行裸文本 `XIESHU_CANDIDATE <taskId> <40位SHA>` 可正常提取、`previousSha === shaX` 自动去重返回 `null`、换版 `shaX -> shaY`（旧行标作废 + 新行补表）精确提取 `shaY`；若末行带反引号或尾随字符则返回 `null`。同时查清 `autoSinglePr` 仅在首次发现或敏感路径/CI 失败返修阶段自动轮询新候选。 |

复查命令：`npm run check:architecture`、`npm test`、`node bin/project.mjs governance-local <工作树>`，以及 `TEMPORAL_CLI=.git/experiment-tools/temporal` 下的 `test/integration/issue-intake.mjs` 与 `test/integration/slice-collection.mjs`。`e154201` 原始日志与验证脚本保存在验证主机的 `/tmp/xieshu-65-e154201-c2-logs/`（`01-baseline.log`、`02-dsh-gate-smoke.log`、`03-integration-smoke.log`、`04-handoff-contract-smoke.log`）。

## 经 `e154201` 证实的实施契约

- **定稿前查证分级生效。** `C2` 实测推翻了「跨包私有子路径导入会落入 `couldNotResolve`」的静态推测，证明涉及工具解析行为的假设必须在干净临时树实跑最小反例后再写进 AC：若后续以 DSH 门禁作为试点工单，范围须同时覆盖「插件间跨包 `src/*` 横向隔离 + ESM `exports` 解析配置」，避免只拦一半或误伤 16 条合法导入。
- **工单与文档治理红线明确。** 需随任务卡透传给切片的证据链接必须写在同一条 `AC<n>:` 单行内；修改 `docs/agents/issue-tracker.md` 须保持治理要求的 `/to-spec`、`implement-spec` 强约束句及 `.scratch/<feature-slug>/` + `spec.md` + `完整提交` 同行句式。
- **候选回报与平台回读衔接清楚。** 最终回复末行必须为无修饰裸文本 `XIESHU_CANDIDATE <taskId> <40位SHA>`；平台侧发布、CI、批准 `decisionId` 和合并 `mergeSha` 直接从「真实交付」页与「门禁管理 · 交付检查」视图回读，逐 AC 四列结果在 `M` 由评审对照同一候选 SHA 人工核对。

Matt 将单会话直接实施与跨会话正式规格分开；Spec Kit 允许小改动留在 Issue/PR 并限制高影响澄清项；OpenAI Symphony 强调派工前固定明确边界与可复核验收入口。 [Matt 规格指南](https://github.com/mattpocock/skills/blob/v1.3.2/docs/engineering/to-spec.md) · [Spec Kit 实践](https://github.github.com/spec-kit/guides/agentic-sdlc.html) · [OpenAI Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/) · [子 Agent 判断提示词实践](subagent-triage-prompt-in-practice.md)
