# 提交前检查冒烟

该候选验证项目管理能否展示、切换和卸载仅作用于一棵 linked worktree 的提交前检查。

## 证据与取舍

- Git 默认共享仓库配置和 hook 目录。`extensions.worktreeConfig` 启用后，`git config --worktree` 才会使用独立的 `config.worktree`。冒烟在新建仓库时开启这个扩展，之后的门禁操作只写目标树的私有配置和 Git 元数据目录。 [git-worktree](https://git-scm.com/docs/git-worktree#_configuration_file)
- `core.hooksPath` 改变整个 hook 目录。pre-commit 提供迁移模式，运行旧 hook 并在卸载时复原。这个候选遇到现有 `core.hooksPath` 或默认目录里的非样例条目时拒绝启用，保留已有 hook 的执行。可以用 fixture 验证这项拒绝行为。 [git-config](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath) · [pre-commit 迁移模式](https://pre-commit.com/#running-in-migration-mode)
- 注册的 `staged-diff` 运行固定的 `git diff --cached --check --no-ext-diff --no-textconv --`，按 Git 的空白与冲突标记规则检查新增内容。Git 将实际提交索引传给 hook。检查退出非零会阻止提交。该门禁运行在客户端，可用 `git commit --no-verify` 跳过。 [git-diff](https://git-scm.com/docs/git-diff) · [githooks](https://git-scm.com/docs/githooks#_pre_commit)

## 操作与状态

在协枢控制树运行以下命令。首次调用输出 fixture 的根路径、主树、目标树和另一棵 linked worktree。将 `root` 设为命令返回的原始绝对路径。CLI 隔离系统、全局和环境注入的 Git 配置。为使手动提交和状态使用相同的 Git 配置，请从未注入 Git 环境变量的普通终端运行，在演练子 shell 中设置示例中的变量。

```sh
node bin/project.mjs precommit-smoke init
root=/tmp/xieshu-precommit-XXXXXX
node bin/project.mjs precommit-smoke enable "$root"
node bin/project.mjs precommit-smoke status "$root"

(
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
  printf 'clean\n' > "$root/target/demo.txt"
  git -C "$root/target" add demo.txt
  git -C "$root/target" commit -m 'Clean staged diff'
  printf 'bad \n' >> "$root/target/demo.txt"
  git -C "$root/target" add demo.txt
  git -C "$root/target" commit -m 'Blocked by staged-diff'
)

node bin/project.mjs precommit-smoke disable "$root"
GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$root/target" commit -m 'Allowed while disabled'
node bin/project.mjs precommit-smoke enable "$root"
node bin/project.mjs precommit-smoke uninstall "$root"
```

`status` 可独立调用。目标树的私有 `core.hooksPath` 指向受管目录时，`intended` 为 `enabled`。私有配置未选择门禁、受管脚本仍存在时为 `disabled`，其余为 `uninstalled`。`effective` 另核对 Git 解析出的目录、脚本内容和执行权限。路径被覆盖或脚本缺失时可以看到 `enabled` 与 `unavailable` 的组合。该字段描述同一 fixture 环境中下一次普通提交会看到的配置。

禁用移除协枢写入的路径值，下一次提交回到原 hook 查找位置。重新启用前再次检查有无已有 hook。卸载还会移除协枢的脚本，保留其他 Git 设置和 hook。fixture 可留作复测，也可在演练结束后删除。

「项目接入」页面提供命令入口提示。受管项目登记目前没有可用于可信绑定该检查的本地目标工作树，且 fixture 的绝对路径无需经浏览器传递。本轮用项目 CLI 的 JSON 展示状态与控制门禁。真实项目接入、旧 hook 串接和跨平台兼容性留待另行验证。

## 可复测证据

运行 `node --test test/precommit-smoke.test.mjs`。测试使用实际 Git 仓库和提交，涵盖干净提交、新增空白与冲突标记的拒绝、仅未暂存内容有问题、禁用后放行与再启用后拒绝、主树与另一棵 linked worktree 的隔离、已有 hook 与配置值保留，以及安装漂移和卸载。拒绝用例同时核对 HEAD 和索引保持原样。
