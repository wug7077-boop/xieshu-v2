# 项目级 Git 钩子

协枢在已登记项目的源仓 Git 公共目录安装一套 `pre-commit` 与 `pre-push`，只拦带任务绑定的受管任务树。它替代原来逐树写入的受管工作树钩子、提交前检查试验与「工作树 Hook」视图（#124）；本页路径保持不变，旧设计的记录留在 Git 历史与对应工单。

## 证据与取舍

- `core.hooksPath` 改变整个仓库的 hook 查找目录，所有 linked worktree 共用。安装器把钩子目录的绝对路径写进源仓本地配置；目录里只有 `pre-commit` 与 `pre-push`，所以只在 `git commit` 与 `git push` 时执行。遇到已有外部 `core.hooksPath` 或默认目录里的非样例钩子时拒绝安装，保留已有 hook 的执行。 [git-config](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath) · [githooks](https://git-scm.com/docs/githooks#_pre_commit)
- 绑定只来自 writer claims。派工登记 claim 时随行写入角色、建树基准与该任务的路径策略，只随首次登记写入一次。没有绑定的存量 claim、主检出、澄清树、审查树与手动 writer 树不受管；工作树私有目录不再有钩子脚本、令牌、路径快照或 `config.worktree`。
- 两条规则都在客户端执行，`git commit --no-verify` 与 `git push --no-verify` 都能跳过本地检查。提交前与推送前只是尽早拦截，平台的发布阻断和合并门禁不依赖它们。
- 钩子目录自包含。检查器与三个领域模块按原目录结构逐字节拷入，从 Git 公共目录只读查询任务绑定。健康按逐文件内容比对。目录缺失或内容与当前版本不符时报告需恢复安装。
- 放行令牌放在源仓公共目录（`0600`），只补缺失：已有时不更换内容，权限过宽时由重新安装收紧为 `0600`。平台发布读取同一个文件并经环境变量放行受控推送，`git push` 命令行不变，在途的受控发布沿用同一个令牌。

## 操作与状态

```sh
npm run project -- git-hooks status owner/repo
npm run project -- git-hooks install owner/repo
npm run project -- git-hooks uninstall owner/repo
```

`status` 只读；`install` 与 `uninstall` 只改动源仓公共目录，同一源仓上的并发操作由目录锁串行。项目须处于接单状态才能安装，暂停后仍可查询与卸载。安装写入 `<源仓 Git 公共目录>/xieshu-v2/git-hooks/`：两个钩子脚本、检查器闭包与 `push-token`，并把 `core.hooksPath` 设为该目录的绝对路径。卸载只在取值仍指向协枢目录时移除它，再删除钩子文件、令牌与空目录；目录里只剩 writer claims 库时保留该库。

状态取 `pass / missing / drifted / conflict / disabled`，卸载保留时返回 `retained`。状态回读给出源仓目录、`core.hooksPath` 的当前取值、逐文件内容比对结果，以及令牌是否存在（不回显内容）。`conflict` 表示源仓已有外部 hook、外部 `core.hooksPath`、协枢目录里有非协枢文件，或令牌不是普通文件，附具体原因。`drifted` 表示已接管但目录或文件缺失、内容与当前版本不符、令牌缺失或权限不是 `0600`。开关停用且尚未安装时为 `disabled`。

安装需求使用 `gitHooks.installationRequested`。活跃项目的活跃可写容器按覆盖、声明、项目有效值的顺序取值，无容器的活跃项目使用项目有效值。只读验收容器不要求补装 Git Hook。配置入口见[配置读取与修改](../../how-to/project-onboarding.md#容器配置工作台与本地-cli)。

项目卸载撤销项目层需求。其他显式容器需求、在途实例或 writer claim 会保留共享安装，结果为 `retained`。最后一个需求退出且源仓空闲时按安装指纹卸载。源仓有外部 hook 冲突时保留原状并告警。派工沿用建树计划中固定的开关和既有绑定。


## 哪些树受管

| 派工入口 | 角色 | 建树基准 | 路径策略 |
|---|---|---|---|
| 单工单 | `delivery` | 建树后的 HEAD | 开放模式，保留平台保护与显式拒绝项 |
| 候选委托 | `delivery` | 委托范围的基线 | 与普通工单一致，委托路径仅作提示 |
| 切片 | `slice` | 切片基线 | 严格白名单，清单为该切片的 `allowedPaths` |
| 文档治理 | `governance` | 任务基线 | 不固定白名单：按固定 Floor 校验路径，提示敏感路径 |

切片的任务 ID 是 `<父任务 ID>/<切片 ID>`，其余入口用各自的 Workflow ID。审查树与手动 writer 树的 claim 不带绑定。

## 检查规则

`pre-commit` 按 Git 本次提交的索引取暂存路径，保留 Git 传入的 `GIT_INDEX_FILE`，所以显式路径的部分提交只核对选中的内容。

1. 严格白名单按 Git 索引报告的实际路径核对精确条目和目录前缀，清单外的路径阻断提交。`src/foo/` 覆盖 `src/foo` 与其后代。符号链接只按其自身的 Git 条目匹配，Git 不会沿链接暂存目标内容。用 `src/foo/../foobar/a` 暂存时，路径检查使用 Git 报告的 `src/foobar/a`。
2. 一般路径模式下，命中敏感路径只提示后放行；同一提交另有越界路径时一并阻断。
3. 精简后的 `pre-commit` 已移除 `git diff --cached --check`，不再因行尾空白阻断受管任务树的普通代码提交；只读验收工作树继续拒绝一切提交与推送。
4. 空暂存提交放行。

阻断或提示时，标准错误的第一行是 JSON（`status`、`taskId`、`version`、`violations`，越界时另有 `outside`），后面是给人看的说明。阻断时 HEAD 与暂存区保持不变。

`pre-push` 比对环境变量 `XIESHU_PUSH_TOKEN` 与源仓公共目录的 `push-token`。两者不一致、令牌缺失，或树内直接推送时拒绝，远端零写入；兄弟工作树不受影响。

钩子以只读方式打开源仓公共目录的 `writer-claims.sqlite`，按 Git 管理目录的指纹找活跃且带绑定的 claim。库忙时等 10 秒，仍不可读或绑定损坏时拒绝本次提交或推送并提示重试，不放行。

## 可复测证据

```sh
node --test test/project-git-hooks.test.mjs test/writer-claims.test.mjs test/stop-guard-hook.test.mjs
node --test test/project-injection.test.mjs test/issue-delegation.test.mjs
node --test test/github-initial-publication.test.mjs
```

单测在真实 Git 仓库与隔离登记上运行，覆盖安装、状态、卸载，外部 hook 冲突，令牌只补缺失、权限过宽时只收紧权限，协枢钩子目录被替换成普通文件时拒绝接管，锁目录已存在时指出锁目录，检查器闭包自包含，四类提交规则与部分提交，主检出和兄弟工作树放行，绑定只随首次登记写入及非法绑定的拒绝，存量 claim 不受管，派工写入绑定，受控发布凭令牌放行与令牌缺失时拒绝，注入健康的项目级条目。

## 普通工单路径门禁

普通工单和候选委托允许跨目录提交。旧快照按原摘要验签，旧项目规则和任务允许清单不再参与判定。发布前核对净变更及提交历史，保留对 GitHub 工作流、非法路径和容器显式拒绝项的检查。升级时通过项目级 Git 钩子安装命令更新源仓中已复制的检查器。
