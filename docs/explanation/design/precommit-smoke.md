# 提交前检查冒烟

该候选验证项目管理能否展示、切换和卸载仅作用于一棵 linked worktree 的提交前检查。

## 证据与取舍

- Git 默认共享仓库配置和 hook 目录。`extensions.worktreeConfig` 启用后，`git config --worktree` 才会使用独立的 `config.worktree`。冒烟在新建仓库时开启这个扩展，之后的门禁操作只写目标树的私有配置和 Git 元数据目录。 [git-worktree](https://git-scm.com/docs/git-worktree#_configuration_file)
- `core.hooksPath` 改变整个 hook 目录。pre-commit 提供迁移模式，运行旧 hook 并在卸载时复原。这个候选遇到现有 `core.hooksPath` 或默认目录里的非样例条目时拒绝启用，保留已有 hook 的执行。可以用 fixture 验证这项拒绝行为。 [git-config](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath) · [pre-commit 迁移模式](https://pre-commit.com/#running-in-migration-mode)
- 注册的 `staged-diff` 运行固定的 `git diff --cached --check --no-ext-diff --no-textconv --`，按 Git 的空白与冲突标记规则检查新增内容。Git 将实际提交索引传给 hook。检查退出非零会阻止提交。该门禁运行在客户端，可用 `git commit --no-verify` 跳过。本地两条规则都在客户端执行：`git commit --no-verify` 与 `git push --no-verify` 都能跳过本地检查，提交前与推送前只是尽早拦截，平台的发布阻断和合并门禁不依赖它们。 [git-diff](https://git-scm.com/docs/git-diff) · [githooks](https://git-scm.com/docs/githooks#_pre_commit)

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

最终优化树把试验用的检查复用到「门禁管理 → 工作树 Hook」，并扩成同一私有目录里的两条规则：`staged-diff` 管 `pre-commit`，同一脚本按路径快照分级检查，严格白名单下清单外的路径直接阻断提交，一般路径模式只提示敏感路径后放行；`block-direct-push` 管 `pre-push`，拒绝直接推送。选择已验收的项目和 Orca 工作树后，页面回读源仓工作树配置，以及两条规则各自的配置意图、实际状态与不能启用的原因。控制端只给一个树级原因，取整棵 Hook 最先发现的问题：它只显示在自身失效的规则卡片上，另由工作树卡片的状态提示给出，一条规则的故障原因不会出现在健康的规则卡片上。启用和禁用按规则提交，整树卸载一次移除两条规则的配置、两个脚本、路径快照与推送令牌，都要确认项目和工作树。接入项目暂停后可以查询、禁用或卸载已有检查。

控制端从项目登记读取仓库和基准分支，再使用 Orca 原生 identity 核对本机仓库、分支和 Git 管理目录。门禁只作用于目标 linked worktree。仓库须预先启用 `extensions.worktreeConfig`：源仓未开启时页面只给显式开启入口（`npm run project -- worktree-config owner/repo on`），派工只在已开启时自动挂载，从不代为开启；遇到已有 hook 或外部 `core.hooksPath` 时停止安装。受管派工在建树后、启动会话前挂载两条规则，开关已在建树计划里固定，前提不满足时保留原状并写结构化告警，由发布门禁兜底。禁用和再启用只更新工作树私有的规则设置。卸载移除协枢写入的脚本、配置、路径快照和令牌。现有工作台侧栏与 DSH `0.2.2-rc.5` 装配一起验证。

推送阻断的放行只认平台：`pre-push` 比对环境变量 `XIESHU_PUSH_TOKEN` 与工作树私有的 `push-token`，平台发布活动读取同一文件后经环境变量放行受控发布，令牌不显示在页面上，兄弟工作树不受影响。规则未启用或未安装时不拦，规则配置非法或令牌缺失时拒绝放行。

```sh
npm run project -- precommit-worktree list owner/repo
npm run project -- precommit-worktree status owner/repo 'wt2:…'
npm run project -- precommit-worktree enable owner/repo 'wt2:…' block-direct-push
npm run project -- worktree-config owner/repo on
```

验证使用隔离的项目登记和本机 Git 仓库。宿主测试替换 Orca 传输，覆盖跨项目、错绑分支、共享配置未启用、已有 hook、双树隔离、两条规则独立启停与完整启停过程。控制端测试覆盖只启用一条规则时的状态边界、令牌缺失、派工时的自动挂载与重入保留已切换状态。浏览器通过标准 DSH 启动器完成选择与操作；源仓未开启工作树配置时页面只给显式开启入口并报告不可用。已接入生产项目的安装和第三方 hook 串接仍待验证。

## 插件装配与停用

`--profile precommit` 可独立启动页面与 API。`--profile project-admin --precommit` 在同一个 WebServer 加载两者，项目接入导航根据插件状态显示「门禁管理」入口。门禁控制器只调用项目 CLI，并从同一份项目登记取得操作对象。

宿主测试在检查已启用时停用插件，验证页面、API 和导航退出，目标树仍会拦截同一个坏暂存提交。重装后可回读同一个已启用规则和 hook 位置，再由操作员禁用或卸载。

## 可复测证据

运行 `node --test test/precommit-smoke.test.mjs test/precommit-workbench-host.test.mjs`。在实际 Git 仓库验证干净提交、新增空白与冲突标记的拒绝、仅未暂存内容有问题、禁用后放行与再启用后拒绝、主树和另一棵 linked worktree 的隔离、已有 hook 与配置值保留、安装漂移和卸载。部分提交验证显式路径的改动，同时让其他已暂存内容留在原索引。拒绝用例核对 HEAD 和索引保持原样。宿主测试还验证请求带外部路径或跨源写入时被拒绝，以及插件重新装配后试验状态重置。已在 Orca 浏览器点击完成创建、启用、禁用、再启用和卸载，核对了页面状态。

在 DSH `0.2.2-rc.5` 核对独立 profile 的页面和 API，再用 `--profile project-admin --precommit` 从项目接入进入插件。Orca 浏览器验证项目和工作树选择、状态显示，以及启用、禁用、再启用和卸载。启用后实际提交拒绝尾随空白，禁用后同一份暂存内容提交成功，卸载后恢复原有 hook 查找方式。

Linux 上使用 Git 2.43.0 验证。真实项目安装、旧 hook 串接和其他平台留待验证。此次变更只涉及临时客户端门禁，未运行交付实验。


## 普通工单路径门禁冒烟

此试点在已验收的项目登记中显式启用，只影响配置启用后新预留的单工单。由可信协枢控制树运行 `npm run project -- path-policy owner/repo /absolute/control-policy.json`。配置示例如下。目录规则以 `/` 结尾，其他规则匹配精确路径。传入空 `rules` 数组时仍启用全局保底，包括 `.github/workflows/`。

```json
{"rules":[{"id":"project.database","path":"database/"}]}
```

省略文件参数回读当前配置及规则版本。授权指定普通任务时，在配置中添加 `exceptions` 数组，每项提供 `repository`、完整工单任务 ID `taskId`、规则 `rule`、回读的 `version` 和精确 `path`。先取规则版本，再授权匹配该版本的项目规则。平台规则继续由控制端强制执行。`off` 关闭后续任务的启用，已预留任务继续使用原版本和原例外。启用模式需要带目标、范围和验收条件的工单。

派工后可在门禁管理启用该工作树的 hook，或使用 `precommit-worktree enable`。它按原单工单登记复制任务快照到工作树私有的 Git 管理目录。发布端从同一登记读取原快照，并核对 Temporal Run 固定的摘要。路径门禁归属和仓库绑定沿控制端核对，候选文件无法参与门禁配置。前端规则编辑、策略版本展示、自动安装和现存第三方 hook 的组合留待后续验证。

敏感路径命中时，hook 向标准错误输出包含任务 ID、策略版本、路径和规则的结构化警告，Git 继续提交。原有 `staged-diff` 仍阻断空白问题和冲突标记。路径检查器读取快照、核对绑定或读取暂存 diff 时发生异常，仍以非零状态退出。

正式发布前检查目标分支到候选的净 diff 和引入的提交历史。重命名按两条路径核验，后续撤回也保留此前敏感路径的记录。无 PR 的敏感候选收到带路径、规则、基线及完整候选 SHA 的消息。若发送结果不明，用现有 `reconcile-feedback` 流程沿原候选 SHA 核对回执。首次推送前拒绝后，修复需要从尚未发布的提交历史移除敏感变更。PR 已建时，普通返修继续绑定原 PR 与已发布候选。项目清单中的精确路径继续供遗留任务和切片使用。

在自用临时目录复测。需要本地 Temporal CLI。两组工单场景走原登记、派工、候选发现、发布和反馈流程。Git 提交、暂存 hook、临时裸仓推送与 Temporal 均实际执行。Orca 会话与消息传输、GitHub 读取与建 PR 由测试适配器模拟。夹具将人工评审退回映射成带失败回执的检查，覆盖反馈复用。实际 GitHub Review 事件的接入留待后续。

```sh
node --test test/path-policy.test.mjs
XIESHU_PATH_POLICY_TRIAL=ordinary TEMPORAL_CLI=/path/to/temporal node test/integration/issue-intake.mjs /tmp/path-policy-ordinary
XIESHU_PATH_POLICY_TRIAL=legacy TEMPORAL_CLI=/path/to/temporal node test/integration/issue-intake.mjs /tmp/path-policy-legacy
TEMPORAL_CLI=/path/to/temporal node test/integration/slice-collection.mjs /tmp/path-policy-slices
```

普通工单夹具用已启用的 hook 执行普通 `git commit`，在报告中保存警告、真实 HEAD 和首推前拒绝时的远端分支及写入观察。同一个 SHA 通过原会话回报，再核对发布阻断和反馈回执。工单夹具同时保留原简报、Temporal 历史和传输日志。双切片报告的 `rejectedScopeA` 对应 A 修改 B 的授权路径时的拒绝事件。

## 门禁管理三视图与真实 Run 证据

门禁管理页把原来的单页规则清单拆成交付检查、项目规则和工作树 Hook 三个视图，选择写在地址里，刷新、前进后退与深链接恢复同一项目、Run 和工作树。三个视图共用页面内单一规则索引，覆盖暂存差异检查、本地敏感路径提示、直接推送阻断、候选推送前敏感路径、路径范围检查、必需 CI 和合并批准；新规则进入索引后按声明显示，不需要专用页面。

交付检查用所选 Run 的 Temporal 证据给出当前阶段和第一条阻断或等待，其余规则仍逐条展开。每条规则分别说明项目当前设置、工单开工时固定的策略与范围、所选 Run 的实际路径模式和发布、CI、批准、合并事件；事件链接指向「真实交付」中同一 Run 的确切事件。签收索引缺少执行事件时显示无证据，不把规则标成通过。项目规则平级列出项目级条目，按规则能力显示操作：只有路径白名单复用已验证的编辑表单，敏感路径规则与例外仍由控制端 CLI 管理。工作树 Hook 只作用于所选树；卡片显示源仓工作树配置（未开启时只给显式开启入口），两条可启停规则各自列出配置意图、实际状态和启用、禁用按钮，底部是刷新状态与整树卸载。由 Run 跳到原工作树时，用交付记录里的分支和工作树指纹在本项目工作树列表中唯一核对，核对不到或已清理时保持空选。

复测：

```sh
npm test
npm run check:architecture
node --test test/gate-rules.test.mjs test/gate-location.test.mjs test/delivery-readback.test.mjs
node --test test/precommit-workbench-host.test.mjs test/worktree-git-hooks.test.mjs
```

`test/fixtures/gate-runs/` 保存三个由 `XIESHU_PATH_POLICY_TRIAL` 场景真实执行得到的 Temporal 历史（普通工单停在等待 CI、严格白名单拒绝、模式引入前的清单拒绝），单测按事件号截断后核对阻断、等待、通过和不适用状态。重新生成方法见该目录的 README。浏览器验收使用一台独立宿主（`--profile observe --precommit --gate-diagnostics`）和真实只读 Temporal，复测了已合并 Run、运行中 Run、项目规则展开、从 Run 跳转原工作树、深链接、跨项目切换、420px 窄屏和规则逐条展开，39 项检查无页面错误。真实记录里 #63、#61、#55 三个 Run 的绑定各唯一匹配一棵工作树，已合并的 #42 工作树已清理，跳转后说明原因并保持空选。另把 `api/precommit-worktree` 的 GET 人为延迟 1.2 秒，验证「查看原工作树 Hook → 立即切项目规则 → 后退两次」后视图与焦点停在交付检查，不会被慢响应拉回 Hook。证据在共享 Git 目录 `issue-63-gate-views-evidence/browser/steps.json` 与 `steps-cleaned.json`。

工作树 Hook 双规则与源仓配置开启入口的浏览器验收使用独立宿主（`--profile precommit --gate-diagnostics --port 4391`）和 Orca 替身：源仓配置未开启时只给显式开启入口；开启后两条规则显示未安装；只启用推送阻断时暂存差异检查保持未安装；分别启用、禁用与再次启用；整树卸载后两条规则回到未安装，`git config --worktree` 没有协枢写入的键；刷新回读同一项目、视图与工作树；诊断页列出四个 provider 与三时机分组，所选树的健康按规则给出意图与实际，直接推送阻断冒烟 4 个用例全部符合预期，只读核对前后登记文件与源仓配置不变；停宿主后重装读回同一登记，全程无页面错误。
