# Issue 定稿和候选验收证据研究报告

本报告核对哪些环节能复用协枢现有机制，以及真实试点还要验证什么。目标流程和交付条件以规格为准。 [规格](../spec.md)

## 两轮冒烟

控制端基线为 `b0ccdef45340c913a3f1e0c2badc07ada8ebf900`。主会话先用 Luna 子 Agent 判断两种需求，再使用本地测试和隔离集成验证交接。Antigravity 在独立工作树使用 Gemini 4 Neon XHigh 重做判断和验证，HEAD 与基线一致。

| 环节 | 实测结果 |
| --- | --- |
| 需求判断 | 普通空状态文案可直接形成短 Issue。DSH 门禁的任务范围取决于现有检查是否识别无法解析的导入。主会话实测 12 条 `workbench-shell` 导入未被解析，架构检查仍以 0 退出。Antigravity 复核了这 12 条，并在整个扫描范围内发现共 16 条未解析依赖。两轮计数范围不同。 |
| Issue 到任务卡 | 主会话相关测试 14/14，启用准入的隔离集成通过。两个样例均进入任务卡，关键未知样例的 AC 行保留证据链接。Antigravity 的全量单测 300/300 和自建契约测试 3/3 通过，受管单工单和双切片隔离集成都通过。 |
| 候选验收证据 | Antigravity 用夹具验证，候选末行上方的四列验收表兼容现有候选读取及签收校验。平台目前校验候选 SHA 及其 CI 证据。AC 编号、逐项结果和通用链接由人工记录和核对。 |

隔离集成使用实际 Git 和本地 Temporal，GitHub 和 Orca 调用使用夹具。真实 GitHub 工单、真实 Orca 会话回读、最终候选上的反例复跑及人工批准仍需在同一张试点工单关联取证。

复查基线时可运行 `npm run check:architecture`，用同配置的 dependency-cruiser JSON 输出核对 `couldNotResolve` 边。准入入口用 `node --test test/issue-admission.test.mjs test/issue-worktree.test.mjs test/issue-intake-presentation.test.mjs` 核对。两次隔离集成的入口是 `test/integration/issue-intake.mjs` 和 `test/integration/slice-collection.mjs`。完整冒烟日志暂存于验证主机的 `/tmp/xieshu-intake-smoke.rVdhn6/` 和 `/tmp/xieshu-v2-antigravity-intake-smoke/`。

## 实测契约

- 启用工单准入后，目标、范围、验收条件、短方案和独立方案链接由现有段落识别。额外标题下的内容可在 Issue 回看。涉及本次验收的链接放在 AC 行，方便任务卡携带。
- 独立方案链接指向同仓完整提交。双切片以 `AC<n>:` 单行编号分派；每张卡只携带自己负责的验收项。单工作树试点使用单 Issue 的整段验收。
- 最小可行衔接是现有证据表和人工核对。试点实证可用于决定后续是否需要机器读取逐 AC 结果。

Matt 将单会话的直接实施和跨会话的正式规格分开，Wayfinder 用来组织有依赖的决策。Spec Kit 维护团队同样允许小改动留在 Issue 和 PR。OpenAI Symphony 的实践用明确的目标和可回读验证证据交接给 Agent。 [Matt 规格指南](https://github.com/mattpocock/skills/blob/v1.3.2/docs/engineering/to-spec.md) · [Spec Kit 实践](https://github.github.com/spec-kit/guides/agentic-sdlc.html) · [OpenAI Symphony](https://openai.com/index/open-source-codex-orchestration-symphony/)
