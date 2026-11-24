# 提交前检查冒烟

该候选验证项目管理能否展示、切换和卸载仅作用于一棵 linked worktree 的提交前检查。

## 证据与取舍

- Git 默认共享仓库配置和 hook 目录。`extensions.worktreeConfig` 启用后，`git config --worktree` 才会使用独立的 `config.worktree`。冒烟在新建仓库时开启这个扩展，之后的门禁操作只写目标树的私有配置和 Git 元数据目录。 [git-worktree](https://git-scm.com/docs/git-worktree#_configuration_file)
- `core.hooksPath` 改变整个 hook 目录。pre-commit 提供迁移模式，运行旧 hook 并在卸载时复原。这个候选遇到现有 `core.hooksPath` 或默认目录里的非样例条目时拒绝启用，保留已有 hook 的执行。可以用 fixture 验证这项拒绝行为。 [git-config](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath) · [pre-commit 迁移模式](https://pre-commit.com/#running-in-migration-mode)
- 注册的 `staged-diff` 运行固定的 `git diff --cached --check --no-ext-diff --no-textconv --`，按 Git 的空白与冲突标记规则检查新增内容。Git 将实际提交索引传给 hook。检查退出非零会阻止提交。该门禁运行在客户端，可用 `git commit --no-verify` 跳过。 [git-diff](https://git-scm.com/docs/git-diff) · [githooks](https://git-scm.com/docs/githooks#_pre_commit)

Codex 候选 `2a36f8b` 将操作限定在自己创建的 fixture，直接使用 Git 的暂存 diff 检查。Claude 候选 `5b315e9` 验证了工作台操作闭环和显式路径部分提交，其控制器可以接收普通工作树的绝对路径，控制端自行解析 diff 并可动态修改共享扩展。最终候选保留 Codex 的 fixture 和 Git 检查，加入工作台操作及部分提交验证，扩展仍只在新建 fixture 时设置。

## 操作与状态

### 工作台

1. 在协枢控制树用 `npm run workbench -- --profile precommit` 启动插件，展开「提交前检查试验」。
2. 点击「创建临时试验」，再点击「启用检查」。页面展示 `staged-diff` 的配置意图、实际状态及目标树和对照树路径。
3. 在终端按下方示例向目标树提交。可点击「禁用检查」重试同一暂存内容，再点击「启用检查」复测。对照树的提交行为不受影响。
4. 点击「卸载检查」恢复目标树原有的 hook 查找行为。

同一提交前检查插件实例中的页面共用一个试验。服务端保管创建时取得的根路径，API 请求只接受操作名称。插件停止后会忘记本次路径，临时仓库仍留在磁盘，便于用 CLI 查看或复测。

### CLI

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

`status` 可独立调用。`intended` 取自目标树 `config.worktree` 中的 `xieshu.stagedDiff`。`effective` 另核对 Git 解析出的目录、脚本内容和执行权限。路径被覆盖或脚本缺失时可以看到 `enabled` 与 `unavailable` 的组合。状态描述同一 fixture 环境中下一次普通提交会看到的配置。

首次启用安装 hook 并设置工作树私有的 `core.hooksPath`。禁用和再启用通过 Git 原子更新规则配置，下一次提交中同一个 hook 读取该值。再启用会重新核对已有 hook。卸载才移除协枢写入的路径值、规则配置和脚本，并恢复此前的 hook 查找位置。若安装期间另行加入默认目录中的 hook，卸载后 Git 才会重新查找该目录。此版 fixture 使用新标记，请重新创建临时试验来复测。

## 按已登记项目操作工作树

最终优化树把试验用的暂存检查复用到「门禁管理 → 工作树门禁」。选择已验收的项目和 Orca 工作树后，页面回读配置意图、实际状态与不能启用的原因。启用、禁用和卸载都要确认项目和工作树。接入项目暂停后可以查询、禁用或卸载已有检查。

控制端从项目登记读取仓库和基准分支，再使用 Orca 原生 identity 核对本机仓库、分支和 Git 管理目录。门禁只作用于目标 linked worktree。仓库须预先启用 `extensions.worktreeConfig`，遇到已有 hook 或外部 `core.hooksPath` 时停止安装。禁用和再启用只更新工作树私有的检查设置。卸载移除协枢写入的脚本与配置。现有工作台侧栏与 DSH `0.2.2-rc.5` 装配一起验证。

```sh
npm run project -- precommit-worktree list owner/repo
npm run project -- precommit-worktree status owner/repo 'wt2:…'
```

验证使用隔离的项目登记和本机 Git 仓库。宿主测试替换 Orca 传输，覆盖跨项目、错绑分支、共享配置未启用、已有 hook、双树隔离和完整启停过程。浏览器通过标准 DSH 启动器完成选择与操作。另用真实 Orca 只读回查本候选树，仓库未启用工作树配置，因此状态为不可用。已接入生产项目的安装、派工时自动应用项目策略和第三方 hook 串接仍待验证。

## 插件装配与停用

`--profile precommit` 可独立启动页面与 API。`--profile project-admin --precommit` 在同一个 WebServer 加载两者，项目接入导航根据插件状态显示「门禁管理」入口。门禁控制器只调用项目 CLI，并从同一份项目登记取得操作对象。

宿主测试在检查已启用时停用插件，验证页面、API 和导航退出，目标树仍会拦截同一个坏暂存提交。重装后可回读同一个已启用规则和 hook 位置，再由操作员禁用或卸载。

## 可复测证据

运行 `node --test test/precommit-smoke.test.mjs test/precommit-workbench-host.test.mjs`。在实际 Git 仓库验证干净提交、新增空白与冲突标记的拒绝、仅未暂存内容有问题、禁用后放行与再启用后拒绝、主树和另一棵 linked worktree 的隔离、已有 hook 与配置值保留、安装漂移和卸载。部分提交验证显式路径的改动，同时让其他已暂存内容留在原索引。拒绝用例核对 HEAD 和索引保持原样。宿主测试还验证请求带外部路径或跨源写入时被拒绝，以及插件重新装配后试验状态重置。已在 Orca 浏览器点击完成创建、启用、禁用、再启用和卸载，核对了页面状态。

在 DSH `0.2.2-rc.5` 核对独立 profile 的页面和 API，再用 `--profile project-admin --precommit` 从项目接入进入插件。Orca 浏览器验证项目和工作树选择、状态显示，以及启用、禁用、再启用和卸载。启用后实际提交拒绝尾随空白，禁用后同一份暂存内容提交成功，卸载后恢复原有 hook 查找方式。

Linux 上使用 Git 2.43.0 验证。真实项目安装、旧 hook 串接和其他平台留待验证。此次变更只涉及临时客户端门禁，未运行交付实验。
