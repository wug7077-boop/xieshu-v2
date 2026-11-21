# 首个真实单 PR 试点记录

2026-11-21。整理自 V1 工作区的 `pilots/single-pr/README.md`、r004/r007 影子回放和 GitHub 试点记录。本页保存当时观察到的结果。复验时追加新的证据引用，保留原候选和原结论。本文保留可复核的候选、检查和回放结果。旧入口、环境变量与现场标识见[试点时的操作记录](https://github.com/wug7077-boop/dsh-xieshu/blob/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595/pilots/single-pr/README.md)。

## 真实交付

试点使用 Temporal TS SDK 1.26.0、CLI 1.10.1、一个 Worker、一棵绑定的 Orca 工作树和一个执行会话。目标是私有仓库 `wug7077-boop/xieshu-v2-pilot` 的 `main`，分支为 `pilot/single-pr`。候选、CI 提示和批准都指向同一个 PR。[试点 PR #1](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)

| 发生了什么 | 如何核对 |
|---|---|
| 创建 PR 后丢失响应 | 再次执行时按仓库、分支和原流程标记找回同一个 PR。返修继续使用这个 PR。 |
| H1 的新断言失败 | 候选 `76fd6a82e0931e59506d5ce5d54c50926bfaa8af` 缺少 `sumAll` 实现，两个新断言失败。失败反馈回到原执行会话。[H1 检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44853689826) |
| H2 通过 | 候选 `38f70bfef2320e056815c6a4a2cf0f78cd59fc08` 相对 H1 仅修改 `sum.mjs`，本地三项测试和候选 Actions 通过。[H2 检查](https://github.com/wug7077-boop/xieshu-v2-pilot/actions/runs/44853845983) |
| Worker 离线后恢复 | 服务保留了离线期间的重复 CI 信号和 H2 候选。原 Workflow 恢复后识别一条重复信号和一条迟到 H1。省略 H2 的 CI 通知后，定时回读仍取得绿灯。 |
| 批准绑定到候选 | 在等待 H2 批准时重放了 66 个事件。用 H1 提交的旧批准被 Update Validator 拒绝。收到用户对 H2 的明确批准后，GitHub 按 H2 执行合并。[合并提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/726b99276c9c0b290eef1ec05ed8b25a3bed8cda) |
| 回读最终结果 | 从试点仓导出合并提交后，三项测试通过。完整历史有 78 个事件，重放得到 `merged`。脱敏历史和离线回归现保存在 V2。[历史样本](../../test/fixtures/single-pr-78-events.json) · [重放测试](../../test/replay-history.test.mjs) |

本次 CI 通知经本地 CLI 投递，实际检查结果从 GitHub 回读。公网 webhook 验签属于原提案的后续工作。旧试点的 `cli.mjs`、环境文件及恢复命令依赖旧工作目录；V2 的启动、恢复和试验命令见[开发与验证](../../README.md#开发与验证)。

## 旧演练的影子对照

用 V2 规则只读解释旧演练的同一步，观察处置是否发生变化。演练仓保留原始输入。表内数字来自旧试点的 `.xieshu/v2-pilot/shadow-report.txt`。

| 轮次 | 相同 | 有差异 | 缺少观察 | 规则范围以外 |
|---|---:|---:|---:|---:|
| r004 | 5 | 15 | 0 | 18 |
| r007 | 6 | 14 | 0 | 11 |

P1 关注计划被拒后能否等待新修订或新决定，避免重复推进。P2 关注交班后实际调用者、工作区身份与当前动作是否相符，接管者须先回读。影子规则同时核对可观测的角色、摘要和派发代际；差异数统计的是新旧处置不同的步骤。旧仓工作区的 `docs/development/flow-rehearsal.md` 有 r007 的原始记录。V2 可从演练仓重新生成逐步报告。[回放命令](../../bin/replay-v1.mjs) · [影子规则](../../src/domain/shadow.mjs)

```sh
npm run replay:v1 -- --lab <演练仓库路径> --round r004 --round r007
```

检测到处置差异时命令返回 1。逐项查看输出中的动作和原因即可复核两轮数据。
