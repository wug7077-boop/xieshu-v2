# 项目级 Git 钩子

协枢在已登记项目的源仓 Git 公共目录安装一套 `pre-commit` 与 `pre-push`，只拦带任务绑定的受管任务树。它替代原来逐树写入的受管工作树钩子、提交前检查试验与「工作树 Hook」视图（#124）；本页路径保持不变，旧设计的记录留在 Git 历史与对应工单。

## 证据与取舍

- `core.hooksPath` 改变整个仓库的 hook 查找目录，所有 linked worktree 共用。安装器把钩子目录的绝对路径写进源仓本地配置；目录里只有 `pre-commit` 与 `pre-push`，所以只在 `git commit` 与 `git push` 时执行。遇到已有外部 `core.hooksPath` 或默认目录里的非样例钩子时拒绝安装，保留已有 hook 的执行。 [git-config](https://git-scm.com/docs/git-config#Documentation/git-config.txt-corehooksPath) · [githooks](https://git-scm.com/docs/githooks#_pre_commit)
- 绑定只来自 writer claims。派工登记 claim 时随行写入角色、建树基准与该任务的路径策略，只随首次登记写入一次。没有绑定的存量 claim、主检出、澄清树、审查树与手动 writer 树不受管；工作树私有目录不再有钩子脚本、令牌、路径快照或 `config.worktree`。
- 两条规则都在客户端执行，`git commit --no-verify` 与 `git push --no-verify` 都能跳过本地检查。提交前与推送前只是尽早拦截，平台的发布阻断和合并门禁不依赖它们。
- 钩子目录自包含。检查器、扩窗读取器与三个领域模块按原目录结构逐字节拷入，从 Git 公共目录只读查询任务绑定和扩窗台账。健康按逐文件内容比对。目录缺失或内容与当前版本不符时报告需恢复安装。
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

门禁管理页在「项目规则」视图顶部提供同一组入口：「刷新状态」「安装或恢复」「卸载」，卡片列出源仓、钩子目录与 `core.hooksPath` 的当前取值。页面经同源 JSON 调用 `api/git-hooks`，请求体只接受仓库、动作与显式确认；令牌内容不出现在页面与接口响应里。

## 哪些树受管

| 派工入口 | 角色 | 建树基准 | 路径策略 |
|---|---|---|---|
| 单工单 | `delivery` | 建树后的 HEAD | 工单登记时固定的策略；模式引入前的登记沿用项目清单 |
| 候选委托 | `delivery` | 委托范围的基线 | 项目敏感路径规则，按委托范围收紧为严格白名单 |
| 切片 | `slice` | 切片基线 | 严格白名单，清单为该切片的 `allowedPaths` |
| 文档治理 | `governance` | 任务基线 | 不固定白名单：只查空白与冲突标记，提示敏感路径 |

切片的任务 ID 是 `<父任务 ID>/<切片 ID>`，其余入口用各自的 Workflow ID。审查树与手动 writer 树的 claim 不带绑定。

## 检查规则

`pre-commit` 按 Git 本次提交的索引取暂存路径，保留 Git 传入的 `GIT_INDEX_FILE`，所以显式路径的部分提交只核对选中的内容。

1. 严格白名单按 Git 索引报告的实际路径核对精确条目和目录前缀，清单外的路径阻断提交。`src/foo/` 覆盖 `src/foo` 与其后代。符号链接只按其自身的 Git 条目匹配，Git 不会沿链接暂存目标内容。用 `src/foo/../foobar/a` 暂存时，路径检查使用 Git 报告的 `src/foobar/a`。
2. 一般路径模式下，命中敏感路径只提示后放行；同一提交另有越界路径时一并阻断。项目清单中的精确例外照常放行。
3. 路径检查通过或只提示后，运行 `git diff --cached --check --no-ext-diff --no-textconv --`，按 Git 的空白与冲突标记规则阻断新增的问题。
4. 空暂存提交放行。

阻断或提示时，标准错误的第一行是 JSON（`status`、`taskId`、`version`、`violations`，越界时另有 `outside`），后面是给人看的说明。阻断时 HEAD 与暂存区保持不变。

`pre-push` 比对环境变量 `XIESHU_PUSH_TOKEN` 与源仓公共目录的 `push-token`。两者不一致、令牌缺失，或树内直接推送时拒绝，远端零写入；兄弟工作树不受影响。

钩子以只读方式打开源仓公共目录的 `writer-claims.sqlite`，按 Git 管理目录的指纹找活跃且带绑定的 claim。库忙时等 10 秒，仍不可读或绑定损坏时拒绝本次提交或推送并提示重试，不放行。

## 插件装配与停用

`--profile precommit` 可独立启动页面与 API。`--profile project-admin --precommit` 在同一个 WebServer 加载两者，项目接入导航根据插件状态显示「门禁管理」入口。门禁控制器只调用项目 CLI，并从同一份项目登记取得操作对象。

停用门禁插件会关闭自己的路由、撤下导航，并等待已经接收的命令完成。已安装的钩子属于源仓，仍随 `git commit` 与 `git push` 执行。重装插件读取原状态。

## 可复测证据

```sh
node --test test/project-git-hooks.test.mjs test/writer-claims.test.mjs test/stop-guard-hook.test.mjs
node --test test/precommit-workbench-host.test.mjs test/project-injection.test.mjs test/issue-delegation.test.mjs
node --test test/github-initial-publication.test.mjs
```

单测在真实 Git 仓库与隔离登记上运行，覆盖安装、状态、卸载，外部 hook 冲突，令牌只补缺失、权限过宽时只收紧权限，协枢钩子目录被替换成普通文件时拒绝接管，锁目录已存在时指出锁目录，检查器闭包自包含，四类提交规则与部分提交，主检出和兄弟工作树放行，绑定只随首次登记写入及非法绑定的拒绝，存量 claim 不受管，派工写入绑定，受控发布凭令牌放行与令牌缺失时拒绝，页面两个视图与安装入口，注入健康的项目级条目。

需要本地 Temporal CLI 的切片试验在真实 Git 工作树和隔离 Temporal 上核对派工 claim 的角色、基准和路径策略。A 树修改 B 的授权路径时，由 `pre-commit` 拒绝。钩子安装通过测试替身执行，并核对钩子目录在临时源仓内。

```sh
XIESHU_PROJECT_HOOKS_TRIAL=1 TEMPORAL_CLI=/path/to/temporal node test/integration/slice-collection.mjs /var/tmp/project-hooks-slices
```

## 普通工单路径门禁

此试点在已验收的项目登记中显式启用，只影响配置启用后新预留的单工单。由可信协枢控制树运行 `npm run project -- path-policy owner/repo /absolute/control-policy.json`。配置示例如下。目录规则以 `/` 结尾，其他规则匹配精确路径。传入空 `rules` 数组时仍启用全局保底，包括 `.github/workflows/`。

```json
{"rules":[{"id":"project.database","path":"database/"}]}
```

省略文件参数回读当前配置及规则版本。授权指定普通任务时，在配置中添加 `exceptions` 数组，每项提供 `repository`、完整工单任务 ID `taskId`、规则 `rule`、回读的 `version` 和精确 `path`。先取规则版本，再授权匹配该版本的项目规则。平台规则继续由控制端强制执行。`off` 关闭后续任务的启用，已预留任务继续使用原版本和原例外。启用模式需要带目标、范围和验收条件的工单。

工单登记固定的策略随派工写进 claim 绑定，源仓钩子按它检查本地提交；发布端从同一登记读取原快照，并核对 Temporal Run 固定的摘要。运行中改写项目清单或关闭项目规则不改写已开工的绑定。路径门禁归属和仓库绑定沿控制端核对，候选文件无法参与门禁配置。

### 在途 strict 工单扩窗

执行者提交越界时，钩子在 stderr 输出 `outside` 路径和 `scopeExtension` 办理命令，同时提示由操作员追加授权。操作员从可信控制树运行 `npm run project -- path-policy owner/repo` 回读当前规则版本与扩窗台账。按原工单、原仓库和该版本编写独立 JSON，再把文件路径交给同一命令。

```json
{"scopeExtensions":[{"repository":"owner/repo","taskId":"<完整工单任务 ID>","version":"<当前且与工单登记一致的规则版本>","path":"test/feature.test.mjs"}]}
```

文件和调用位置须在目标仓库的任务树之外。用精确路径或以单个 `/` 结尾的目录前缀。每批只追加扩窗，项目规则和敏感例外另行设置。授权要求普通工单已登记且在途、原模式为 strict，并核对当前规则版本、原策略摘要、固定及当前 Floor。超出允许下界、与拒绝项或平台敏感路径重叠、重复或无效条目会拒绝整批。

启用带目录前缀的白名单或追加扩窗前，控制端核对项目钩子闭包和安装指纹。普通准入、切片、候选委托和治理派工都按最终绑定检查，覆盖有效白名单和 Floor 允许清单中的目录前缀。发现版本不符时，先从可信控制树运行 `npm run project -- git-hooks install owner/repo` 重装。配置要求安装钩子时也须先完成安装。

普通工单首次启动 Workflow 前，控制端复核已登记的原策略。闭包不匹配时，重装后沿同一工单命令发起即可。已发起的建树操作仍按原回执回读。治理派工也在启动 Workflow 前核对已登记的 Floor。

授权按本机账号和时间追加到源仓 Git 公共目录的 `xieshu-v2/scope-extensions.sqlite`。主工单的提交前钩子和发布检查先校验各自绑定的原快照，再在当次检查中合并匹配的条目。委托树沿用其独立授权。发布检查继续作为推送前的权威判定。扩窗从追加成功后的路径检查开始生效，既有发布记录和拒绝事件仍呈现当时的结果。项目规则后续换版时，已有授权继续随原任务绑定生效，新授权须匹配当前版本和原绑定。门禁管理的交付检查与路径范围诊断可只读回读条目。

扩窗台账与 `writer-claims.sqlite`、`push-token` 同属本机信任域。执行者与操作员共享 Unix 用户，扩窗只防误越界，不构成对同 UID 执行者的对抗性安全边界。候选验收表的「实际改动与预期范围差异」须列出扩窗条目及对应改动，供审查核对。首批授权与建表在同一 SQLite 事务中提交。空库或尚未提交的首建事务读作暂无授权，办理中断后可重新追加。台账损坏或不可读时，提交钩子和首次推送均拒绝继续并报告「扩窗台账不可读」。

正式发布前检查目标分支到候选的净 diff 和引入的提交历史。严格白名单按 Git 树报告的实际变更路径匹配，符号链接作为独立条目。重命名按两条路径核验，后续撤回也保留此前敏感路径的记录。无 PR 的敏感候选收到带路径、规则、基线及完整候选 SHA 的消息。若发送结果不明，用现有 `reconcile-feedback` 流程沿原候选 SHA 核对回执。首次推送前拒绝后，修复需要从尚未发布的提交历史移除敏感变更。PR 已建时，普通返修继续绑定原 PR 与已发布候选。项目清单中的精确路径和目录前缀供遗留任务和切片使用。

夹具将人工评审退回映射成带失败回执的必需 CI，覆盖反馈复用。实际 GitHub Review 事件的接入留待后续。

## 门禁管理两视图与真实 Run 证据

门禁管理页有交付检查和项目规则两个视图，选择写在地址里，刷新、前进后退与深链接恢复同一项目、视图和 Run。两个视图共用页面内单一规则索引，覆盖本地敏感路径提示、直接推送阻断、候选推送前敏感路径、路径范围检查、必需 CI 和合并批准；新规则进入索引后按声明显示，不需要专用页面。

交付检查用所选 Run 的 Temporal 证据给出当前阶段和第一条阻断或等待，其余规则仍逐条展开。每条规则分别说明项目当前设置、工单开工时固定的策略与范围、所选 Run 的实际路径模式和发布、CI、批准、合并事件；事件链接指向「真实交付」中同一 Run 的确切事件。签收索引缺少执行事件时显示无证据，不把规则标成通过。项目规则平级列出项目级条目，按规则能力显示操作：只有路径白名单复用已验证的编辑表单，敏感路径规则与例外仍由控制端 CLI 管理。由 Run 跳到原工作树时，用交付记录里的分支和工作树指纹在本项目工作树列表中唯一核对，核对不到或已清理时保持空选。

复测：

```sh
npm test
npm run check:architecture
node --test test/gate-rules.test.mjs test/gate-location.test.mjs test/delivery-readback.test.mjs
```

`test/fixtures/gate-runs/` 保存三个由 `XIESHU_PATH_POLICY_TRIAL` 场景真实执行得到的 Temporal 历史（普通工单停在等待 CI、严格白名单拒绝、模式引入前的清单拒绝），单测按事件号截断后核对阻断、等待、通过和不适用状态。录制版本与原场景见[夹具说明](../../../test/fixtures/gate-runs/README.md)。
