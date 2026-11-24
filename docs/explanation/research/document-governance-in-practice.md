# 文档治理规则怎样在 Agent 工作树中生效

本页调查两个问题：Agent 怎样获得目标工作树的文档规则，以及需求、调研和实施结果怎样落到项目约定的位置。依据是 Codex 和 Claude Code 官方文档、Matt Pocock 技能本机安装版 1.3.2 及同版本上游。核对日期为 2026-11-24。

## Agent 怎样读取工作树规则

- **Codex CLI/TUI** 启动时构建指令链，每次运行读取一次，TUI 通常对应新启动的会话。先读全局说明，再从项目根（通常是 Git 根）逐级读到启动目录。每级依次尝试 `AGENTS.override.md`、`AGENTS.md` 和配置的回退文件名，至多取一个。较近目录的指令靠后，项目指令默认累计上限为 32 KiB。更新规则或切换工作树后，从目标工作树重启可核对新的指令链。 [OpenAI 的 AGENTS.md 指南](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- **Claude Code** 启动时加载当前目录及祖先目录的项目 `CLAUDE.md` 类文件，子目录说明按需加载。从 v2.1.277 起，在内置插件可用且采用默认项目指令模式时，当前目录及祖先都没有 `CLAUDE.md`、`.claude/CLAUDE.md` 或 `CLAUDE.local.md`，才直接读取该路径上的 `AGENTS.md` 与 `.claude/AGENTS.md`。本机 CLI 报告为 2.1.331，具体是否读取仍取决于启动路径和会话配置。需要兼容只加载 `CLAUDE.md` 的环境时，可在仓库根的 `CLAUDE.md` 写一行 `@AGENTS.md`，让 Claude 在加载时导入同一份入口。 [Claude Code 的加载规则](https://code.claude.com/docs/en/memory#how-claudemd-files-load) · [AGENTS.md 的适用条件](https://code.claude.com/docs/en/memory#agentsmd) · [共享入口的导入方式](https://code.claude.com/docs/en/memory#share-one-file-with-other-coding-tools)

## 入口与规则怎样落实

- 根 `AGENTS.md` 放每次工作都适用的短指令。例如「新增、移动或实质改写项目文档前，先读 `docs/document-governance.md`，查找主记录，再按固定落点更新并核对引用」。详细的落点、触发条件与证据约定维护在治理页。普通 Markdown 链接供 Agent 按指令打开，自动发现的文件名和 Claude 的 `@path` 导入各有独立的加载规则。教程、如何操作、参考和解释按用途区分，具体路径由本仓约定。 [AGENTS.md 格式](https://agents.md/) · [Codex 文件发现](https://learn.chatgpt.com/docs/agent-configuration/agents-md#how-codex-discovers-guidance) · [Claude Code 文件导入](https://code.claude.com/docs/en/memory#import-additional-files) · [Diátaxis](https://diataxis.fr/start-here/) · [本仓资料落点](../../document-governance.md)
- 用目标工作树中的新会话核对入口加载。Codex 可查看会话日志或要求列出已加载的指令来源，Claude Code 可在 `/memory` 查看路径。然后用一个真实文档任务确认 Agent 读了治理页、更新了约定位置并检查了引用。文件存在、会话读入及写入结果各有对应证据。Markdown 指令向 Agent 提供上下文。实际写入是否遵循规则，可以从目标工作树的改动核对。本页核对了官方机制和本机 CLI 版本，尚未执行新会话试写。 [Codex 加载核对](https://learn.chatgpt.com/docs/agent-configuration/agents-md#verify-your-setup) · [Claude Code 加载核对](https://code.claude.com/docs/en/memory#my-agentsmd-isnt-loading) · [Claude Code 的指令约束](https://code.claude.com/docs/en/memory#write-effective-instructions)

- 固定目录和入口文件可以由初始化脚本直接建立。可按已知路径迁移的资料用明确映射移动并同步链接。目标已有不同内容时，再用固定任务提示读取治理页和两份资料，依据主记录规则只处理该冲突，并报告合并的内容及改动位置。脚本和 Agent 各自只处理获交代的资料。 [本仓资料落点](../../document-governance.md)

## 协枢的实施建议

治理脚本预建固定目录、补齐规则文件、迁移明确的旧路径。落点无法归类的旧文档进入 `docs/other/`。所选 tracker 决定哪些任务资料适用，其他 tracker 项无需处理。每次准备新增方案、调研或文档，Agent 从当前工作树的 `AGENTS.md` 进入项目治理页，按资料类型更新目标路径。[规划实现](../../../src/domain/document-governance.mjs)

涉及内容取舍时，可以用同一提示词，替换仓库、基准提交和冲突列表。

> 在指定工作树核对基准提交。先读 AGENTS.md 和 docs/document-governance.md，再打开冲突列表中的原文、目标文件及引用。只处理这些冲突，保留有追溯价值的来源，更新现行引用。汇报实际路径和仍需维护者决定的问题。

协枢现行单 Issue 和切片首发简报已经携带工单、允许路径及验收资料，执行会话由 Claude 在绑定工作树启动。建议先保留这一交付入口，分别用新会话读入规则和实际文档改动验证落盘约定。验证材料应给出读到的文件、实际改动和引用核对结果。[单 Issue 首发简报](../../../src/agents/issue-worktree.mjs) · [切片首发简报](../../../src/agents/slice-activities.mjs) · [Orca 会话启动](../../../src/agents/workspace-writer.mjs)

## Matt 技能已有的分工

- `/to-spec` 综合当前会话中已经谈定的内容和对代码库的理解，核对测试边界后，向项目 tracker 发布规格并加 `ready-for-agent` 标签。调用配置要求用户显式发起。项目可以通过自己的规则约定长方案的仓库落点，以及工单如何链接方案。 [to-spec v1.3.2](https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/to-spec/SKILL.md) · [调用配置](https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/to-spec/agents/openai.yaml)
- `implement-spec` 读规格和票据依赖图，用独立分支、工作树及实现子会话处理可开工的票，再合入同一集成分支并审查。交接优先引用规格、票据、调研和已有提交。安装版还明确每张票和审查修复使用全新的实现子会话。该技能也要求用户显式发起，内部可选的探索笔记放在各子 Agent 可访问的仓库外目录，正式调研的落点由项目规则约定。 [implement-spec v1.3.2 上游](https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/implement-spec/SKILL.md) · [调用配置](https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/implement-spec/agents/openai.yaml)
- `research` 派一个全新后台子会话查一手来源，输出单份带来源引用的 Markdown，优先采用仓库已有的放置约定。协枢据此可把跨任务调研放入 `docs/explanation/research/`，从工单或相关决策链接。 [research v1.3.2](https://github.com/mattpocock/skills/blob/v1.3.2/skills/engineering/research/SKILL.md) · [本仓资料落点](../../document-governance.md)
