# 门禁规则的交付 Run 夹具

`test/gate-rules.test.mjs` 用这些文件核对交付检查、项目规则与工作树 Hook 三个视图的条目与首屏汇总。

三份都是 `test/integration/issue-intake.mjs` 在 `example/intake-trial` 夹具仓库上真实执行后，
未做修改的 `handle.fetchHistory()` 输出（Temporal JSON 历史）。场景由 `XIESHU_PATH_POLICY_TRIAL`
选择，交付 Run 停在各自的检查点：

| 文件 | 场景 | 交付状态 |
|---|---|---|
| `ordinary-checking-ci.json` | `ordinary`：项目配置敏感路径规则，不启用严格白名单 | 返修候选已发布，等待必需 CI；历史里已有一条 CI 未通过与一次敏感路径拦截反馈 |
| `strict-rejected.json` | `strict`：启用严格白名单 | 白名单外的候选在推送前被拒，Run 终止 |
| `legacy-rejected.json` | `legacy`：路径模式引入前登记 | 首个候选按原项目清单被拒，Run 终止 |

重新生成（需要 Temporal CLI）：

```bash
XIESHU_PATH_POLICY_TRIAL=legacy node test/integration/issue-intake.mjs /tmp/gate-runs/legacy
XIESHU_PATH_POLICY_TRIAL=strict node test/integration/issue-intake.mjs /tmp/gate-runs/strict
XIESHU_PATH_POLICY_TRIAL=ordinary node test/integration/issue-intake.mjs /tmp/gate-runs/ordinary
```

每个目录里的 `delivery-history.json` 即对应夹具文件；`report.json` 记录该次执行的候选 SHA、
批准与拒绝结果。夹具只覆盖到候选发布为止，已合并态的页面验收使用真实交付 Run 的在线历史。
