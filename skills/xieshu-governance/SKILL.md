---
name: xieshu-governance
description: 在受管仓库使用 xieshu governance 巡检代码与文档治理、变更门禁、解决清单冲突、申请豁免和验证结果。
---
<!-- Managed by Xieshu: xieshu-governance -->

# 协枢代码与文档治理

按任务目标选择工具、实现和验证顺序。保留项目自己的检查入口和编排器。

受管工作树的 `docs/code-governance.json` 由 `xieshu governance` 校验写入，仅改本分支文件并随 PR 合入生效。受管写工作树的 PreToolUse 会拦截文件编辑工具或 Shell 重定向直接修改清单。

## 门禁变更的验收条件

- 检查可通过项目入口运行。清单覆盖必选槽位和实际检查入口，可在满足相同要求时一次替换实现。
- 自定义门禁有通过与失败的测试用例。`standard` 和 `strict` 档须声明非空 `testFiles`，所列文件须存在。豁免只按获批范围和有效期生效。
- 报告与受测提交对应。核对检查结果、清单中的入口和测试文件，说明未验证项。自动化已覆盖的规则在文档中保留查证入口，清理重复的人工约束。

## 按需选用的治理命令

| 用途 | 命令 |
| --- | --- |
| 巡检或查看适配计划 | `xieshu governance inspect`、`xieshu governance plan-adapt` |
| 初始化或应用完整草稿 | `xieshu governance init`、`xieshu governance apply-manifest <draft.json|->` |
| 登记或更新单个门禁 | `xieshu governance gate register <gate.json|-> [--extra]`、`xieshu governance gate update <gateId> <patch.json|->` |
| 执行门禁并生成 `gate-report.json` | `xieshu governance run-gates` |
| 核验清单或核对 CI 报告 | `xieshu governance verify`、`xieshu governance verify --ci --report <path>` |

## 解决 `docs/code-governance.json` 合并冲突

当 `docs/code-governance.json` 出现 Git 合并冲突标记（`<<<<<<<` / `=======` / `>>>>>>>`）时：
- 不要手改或直接覆盖 `docs/code-governance.json`。
- 基于控制端绑定（`xieshu governance inspect`）和双方合理变更生成完整合法的 JSON 草稿，运行 `xieshu governance apply-manifest <draft.json|->`。
- `apply-manifest` 允许覆写含冲突标记的旧清单，并自动拦截私降模板/档位、关闭特征、缩窄 `protectedPaths` 或写入未批豁免。

## 豁免申请与双签流程

- Agent 只能提交申请：`xieshu governance waiver propose --id <id> --gate <gateId> [--rule <rule>] --reason <原因> --expires-at <ISO时间>`（仅写入 `pending` 状态，严禁自批）。
- 待操作员在控制端或工作台（4330 接口）执行 `approve` 后，运行 `xieshu governance waiver sync`（或 `apply-manifest`）将双签记录同步入本分支清单，再运行 `xieshu governance verify`。
- 若操作员后续执行 `revoke`，`verify` 将报 `unapproved-waiver`，须及时补齐门禁并清理清单中的失效豁免。

## 文档治理对称命令

- 核对文档治理状态：`xieshu governance docs check`（远端核对加 `--remote`）
- 应用治理计划补丁：`xieshu governance docs apply [<planId>]`（远端计划加 `--remote`）
- 提交后复核清理状态：`xieshu governance docs verify`
