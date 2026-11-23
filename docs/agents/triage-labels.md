# Triage labels

本页将 Matt Pocock 的分诊角色映射到本仓 GitHub 标签。项目统一调整标签时，同步维护这份映射。

| Matt Pocock 角色 | GitHub 标签 | 含义 |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | 等待维护者分诊 |
| `needs-info` | `needs-info` | 等待补齐信息 |
| `ready-for-agent` | `ready-for-agent` | 工单已具备交给 agent 的需求和验收条件 |
| `ready-for-human` | `ready-for-human` | 需要人工办理 |
| `wontfix` | `wontfix` | 已决定不办理 |

首次使用这套分诊规则前，用 `gh label list --repo wug7077-boop/xieshu-v2` 核对目标仓库的标签。由操作员确认工单、执行范围和开工时机。PR 合并批准走交付流程，绑定指定 PR 和完整候选 SHA。
