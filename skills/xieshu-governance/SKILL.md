---
name: xieshu-governance
description: 在受管仓库使用 xieshu governance 执行代码治理与文档治理：巡检适配、登记/变更门禁 5 步规范、解清单冲突、提交豁免申请与运行零入侵门禁验真。
---
<!-- Managed by Xieshu: xieshu-governance -->

# 协枢代码与文档治理

在受管仓库工作树内，一律通过 `xieshu governance` 办理代码治理与文档治理。

> 禁止使用文件编辑工具或 Shell 重定向直接修改 `docs/code-governance.json`（受管交付工作树内 PreToolUse 会直接拦截）。所有清单写入必须经 `xieshu governance` 校验落盘，仅改本分支文件并随 PR 合入生效。

## 代码治理闭环

1. 巡检与适配规划：`xieshu governance inspect` / `xieshu governance plan-adapt`
2. 初始化清单：`xieshu governance init`
3. 校验并应用草稿：`xieshu governance apply-manifest <draft.json|->`
4. 零入侵执行门禁并生成 `gate-report.json`：`xieshu governance run-gates`
5. 合规验真：`xieshu governance verify`（CI 实证核验使用 `xieshu governance verify --ci --report <path>`）

## 新增或变更门禁 5 步规范

1. **落地可执行检查**：实现检查脚本或命令，并接入 `package.json#scripts` 或对应检查入口，不改写业务仓私有编排器。
2. **补齐门禁自测**：为自定义门禁编写正反例测试文件并声明 `testFiles`（`standard` / `strict` 档必填且须存在）。
3. **通过 CLI 登记清单**：运行 `xieshu governance gate register <gate.json|-> [--extra]`、`xieshu governance gate update <gateId> <patch.json|->` 或 `xieshu governance apply-manifest <draft.json|->` 写入 `docs/code-governance.json`。
4. **运行门禁并验真**：执行 `xieshu governance run-gates` 与 `xieshu governance verify`，确认所有必选槽位、锚点、测试文件与漏登记哨兵全部通过。
5. **验证后删旧文档文字**：待自动化门禁与 `verify` 稳定通过后，同步删除原规则文档或 `AGENTS.md` 中被自动化替代的旧人工约束文字，避免双份漂移。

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
