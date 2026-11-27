# 门禁诊断

该插件从同一个入口核对协枢 V2 已装载的门禁：一边只读查看已登记项目上的真实状态，一边在隔离夹具里复测门禁是否仍按声明生效。它回答三个问题：有哪些门禁、在什么时候生效、命中后怎样；某棵工作树上的门禁现在是否生效；门禁的实现此刻是否仍然可信。

## 证据与取舍

内置五个 provider。`staged-diff` 与敏感路径提示随本地 `git commit` 执行，敏感路径阻断在候选发布前由 Git Activity 执行；`allowed-paths` 在严格白名单下于提交前与候选推送前两处核对；`block-direct-push` 在候选推送前拒绝直接 `git push`。`agent-stop-guard` 在提交后、候选推送前的「交卷前」（`submit`）分组核对 Agent 的 Stop。[门禁管理](../../../README.md#门禁管理工作台) 提供两条可启停本地规则的启停、整树卸载与源仓工作树配置入口。诊断独立装配，两页同宿主时经导航互相进入。

真实状态与隔离冒烟是两类证据，页面、CLI 与测试共用同一份[状态词表](../../../src/control/gate-providers/index.mjs)。

| 读到的事实 | 状态 |
|---|---|
| 交付 Run 有与工单锁定策略、工作树和候选一致的发布活动 | 发布阶段为 `healthy` 已验证生效 |
| hook 已启用但没有真实执行记录；尚无匹配的发布活动；原交付 Run 尚不存在 | `pending` 待验证 |
| hook 已安装但被禁用，或从未安装 | `disabled` 已禁用、`uninstalled` 未安装 |
| 未启用严格白名单的工单：路径范围检查按本单配置关闭 | `disabled` 且标为不计入总状态 |
| 仓库未启用 `extensions.worktreeConfig`；工作树不是带路径快照的普通工单；provider 没有对应能力或加载失败 | `unavailable` 不可用 |
| 已有别的 Hook、配置与实际状态不符、推送令牌缺失或为空，或交付 Run 与登记绑定不一致 | `invalid` 配置失效 |
| 无法解析绑定的 Orca 工作树，或发布历史当前无法读取 | `unknown` 未知 |
| 探针抛错 | `error` 探针故障 |

两条本地规则共用 Hook 目录，但状态按规则分别给出：只启用推送阻断而未装钩子的树，暂存差异规则是「未安装」而不是不可用；推送令牌缺失或为空时，推送阻断报告配置失效，因为受控发布同样会被拦。原因同样按规则归属：健康报告的 `detail` 只在规则自身失效时给出控制端的原因，工作树自身不可启用（冲突或已属其他任务）时对每条规则都给出，单边故障时健康的规则不借用另一条规则的原因。按本单配置关闭的 provider（未启用严格白名单的路径范围检查）保留在报告里，但不拉低总状态。

敏感路径的本地与发布阶段各自显示状态。提交前 Hook 没有持久的执行记录，启用后停在待验证。发布阶段按原交付 Run 的结果显示是否已验证，本地 Hook 卸载后仍可查看发布记录。路径范围检查在严格白名单下同样分提交前与候选推送前：提交前按本地 Hook 状态，候选推送前共用原交付 Run 的发布活动；切片与治理工作树没有独立发布 Run，只核对本地 Hook。直接推送阻断只有候选推送前阶段，按规则状态、脚本与放行令牌区分启用、禁用、未安装、失效与不可用。[状态判定](../../../src/control/gate-health.mjs)

交卷前健康使用与生产 Stop 相同的项目开关与任务身份来源。选择具体工作树后，可以查看 Claude、Codex 和 Antigravity 的用户级及仓级安装状态，以及该树的身份绑定。插件关闭时返回 `disabled` 并标记 `inactive`。用户级与仓级同时存在时，使用生产 Stop 的让位判据确定入口。仓级配置禁用或损坏而用户级安装完整时会报告用户级接管，同时保留仓级原始状态。三端安装齐全且绑定匹配时为 `pending`，实际阻断和放行可用隔离冒烟复测。

## Provider 注册

页面和通用路由不认识具体门禁。加载时读取[内置目录](../../../src/control/gate-providers)和可信控制端环境变量 `XIESHU_GATE_PROVIDER_DIRS` 列出的目录，每个 `.mjs` 文件默认导出一份声明。

```js
export default defineGate({
  id: 'publish-scope',                        // 小写字母、数字和连字符，与文件名一致
  name: 'Publish scope · 发布范围门禁',          // 英文 · 中文
  purpose: '候选变更超出受信任 allowlist 时拒绝发布。',
  timings: [{at: 'publish', effect: '拒绝发布，远端分支不出现该候选', records: '原交付 Workflow 历史中的失败活动'}],
  async health(context) { /* 只读核对，返回 status、detail、observedAt */ },
  async smoke({standIns}) { /* 在临时夹具中执行，返回 verdict、cases、scope、cleanup */ },
});
```

`at` 引用时机表，页面按时机分组；新增时机先在时机表登记。`health(context)` 收到控制端解析好的项目登记、Orca 工作树、只读命令读取器与 Temporal 地址。`smoke({standIns})` 只操作自己的临时夹具，`standIns` 是只含替身脚本的目录。两个探针都没有的条目标为待接入。声明不合规、ID 与文件名不一致或重复时，该条目以不可用留在目录并给出原因。浏览器请求不能提供目录或路径。

[test/fixtures/gate-provider](../../../test/fixtures/gate-provider) 中的扩展 provider 未改动页面和路由，仅设置目录变量即出现在目录、健康与冒烟结果里；同目录的故障 provider 验证探针异常呈现为探针故障。

## 真实项目健康

入口选择已登记项目和该仓库的 Orca 工作树。探针只读打开项目登记，经控制端解析 Orca identity，用生产的 `precommitGate('status')` 读取工作树的 Git 私有配置，再回读原交付 Workflow 的 Temporal 历史。每条结果带读取时间与来源。

发布证据从原工单登记绑定的交付子 Run 读取。核对项目、工作树、工单策略摘要，以及活动调度和结果对应的完整候选 SHA。历史先转成规范 JSON。页面保留 `pushInitialCandidate` 和 `publishCandidate` 的已核对拦截与放行事件，显示执行时间、候选和命中规则。缺少地址或连接失败记为未知，Run 尚不存在或尚无匹配活动记为待验证。[历史投影](../../../src/control/gate-publication-evidence.mjs)

## 隔离冒烟

每条用例报告预期、实际与结论，区分阻断、提示放行、正常放行和探针故障。用例复用生产实现。

| 门禁 | 用例 | 复用的生产实现 |
|---|---|---|
| `staged-diff` | 正常暂存放行；行尾空白与冲突标记阻断，HEAD 与暂存区不变；仅未暂存的问题不阻断；兄弟工作树不受影响 | 生产 hook 经 `precommitGate('enable')` 安装到临时 linked worktree，由真实 `git commit` 触发 |
| `sensitive-path` | 敏感路径提交提示并放行；暂存差异仍阻断；敏感候选和已还原的敏感历史均阻断推送；干净候选推送到隔离裸仓 | 使用生产 Hook，发布在子进程中调用生产 `pushInitialCandidate` |
| `allowed-paths` | 严格白名单工单与切片：清单内的路径正常提交，清单外的路径在 `git commit` 被阻断且工作树与暂存区不变；清单外的普通改动在候选推送前被阻断，远端零写入 | 生产 Hook 安装到临时 linked worktree，发布在子进程中调用生产 `pushInitialCandidate` |
| `block-direct-push` | 受管树直接 `git push` 被阻断且远端零写入；错误令牌同样阻断；受控令牌放行；兄弟工作树推送不受影响 | 生产 `pre-push` 经真实 `git push` 触发，推送目标是夹具内的本地裸仓 |
| `agent-stop-guard` | 脏树、错误候选末行、SHA 漂移均阻断；合规候选、带原因的 `XIESHU_BLOCKED` 和非受管树放行 | 临时 Git 工作树、隔离登记和用户目录，实际执行 `bin/stop-guard-hook.mjs` |

发布探针的外部调用经过[替身](../../../src/control/gate-smoke-transport.mjs)。探针进程的 PATH 最前是只含 `git`、`gh`、`orca` 三个脚本的目录。

- `git` 只放行发布路径用到的本地读取，以及参数中带夹具声明 origin 地址的 `fetch`、`ls-remote`、`push`，并把该地址换成夹具内的本地裸仓；其余命令拒绝。
- `gh` 只应答生产读取的两种固定形态：工单读取，以及带 `--paginate --slurp` 的 PR 列表读取。多出写入方法、字段或其他参数的请求同样拒绝。`orca` 只应答工作树身份读取。

每次调用写入台账，用例据此断言推送次数，并要求没有拒绝记录。被阻断的候选在读取 GitHub 之前即被拒绝，外部只出现一次 Orca 身份读取；干净候选只有一次推送，目标始终是夹具裸仓。探针不继承控制端、交付活动与凭据的环境变量，也不读取用户的 Git 全局配置。[夹具与探针](../../../src/control/gate-smoke.mjs)

生产发布路径改用新的 Git 动词或 gh 调用形态时，替身会拒绝，冒烟随之失败，需要在这里显式放行。这是有意的取舍：隔离冒烟不能因为生产代码的变化而触达真实服务。

## 装配、卸载与边界

- bundle `@xieshu-v2/gate-diagnostics` 注入本机 `webServer`，可用 `--profile gate-diagnostics` 独立启动，或加 `--gate-diagnostics` 与其他页面组合。配置为可信协枢控制树的绝对 `repository`，可选 `statePath` 与 `temporalAddress`。
- 页面只提交仓库全名、`wt2:` 开头的工作树 identity 和门禁 ID。只读入口拒绝写入；冒烟只接受同源的 JSON POST，请求体上限 4 KB。
- 探针不安装、启停、提交、推送或合并，不向真实会话发送消息，也不写入项目登记、远程 Git、GitHub 或现有交付 Run。
- 停用插件关闭路由、撤下导航，并等待已经接收的命令结束。诊断不持有安装状态，卸载不改变工作树；重新装配读回同一登记。

## 已知限制

- 「候选推送前」列出敏感路径、路径范围与直接推送阻断。路径范围检查与敏感路径共用原交付 Run 的发布活动：严格白名单工单按 `pushInitialCandidate` 的阻断或放行判定；切片与治理工作树没有独立发布 Run，只核对本地 Hook。
- 两条本地规则同时失效时，树级原因只保留最先发现的一条（暂存差异检查在前）：直接推送阻断的 `detail` 给出这条树级原因，而不是它自己的令牌或脚本原因。
- 发布执行证据需要宿主或原工单登记提供 Temporal 地址。首版支持普通工单的敏感路径策略。
- 目录已支持合并前分组，该阶段暂未注册诊断 provider。
- 发布冒烟只覆盖首次发布。替身只模拟工单读取、空的 PR 列表和一次工作树身份读取，已有 PR、返修与合并不在冒烟范围内。
- 额外的 provider 目录来自可信控制端的环境变量，页面不提供配置入口。

## 可复测证据

```sh
node bin/project.mjs gate-diagnose catalog
node bin/project.mjs gate-diagnose projects
node bin/project.mjs gate-diagnose worktrees <owner/repo>
node bin/project.mjs gate-diagnose health <owner/repo> <工作树 identity>
node bin/project.mjs gate-diagnose smoke agent-stop-guard
node --test test/gate-providers.test.mjs test/gate-health.test.mjs test/gate-publication-probe.test.mjs test/gate-diagnostics-host.test.mjs
TEMPORAL_CLI=/path/to/temporal node test/integration/gate-publication-history.mjs /tmp/gate-publication-history
```

[目录与注册](../../../test/gate-providers.test.mjs)覆盖声明、目录发现与故障 provider。[健康判定](../../../test/gate-health.test.mjs)覆盖工作树与策略绑定，以及只启用一条规则时的状态边界、令牌缺失、按本单配置关闭的路径范围检查与单边故障时规则间原因不串显。[发布探针](../../../test/gate-publication-probe.test.mjs)核对阻断前零推送、干净候选一次推送和替身约束。[宿主装配](../../../test/gate-diagnostics-host.test.mjs)核对同源 API、健康检查只读、内置及扩展 provider 的目录与冒烟、卸载与重装；浏览器验收另在独立宿主上核对各时机分组、按本单关闭的路径范围检查不计入总状态、规则状态行，以及直接推送阻断冒烟的 4 个用例，只读核对前后登记文件与夹具配置不变。[真实历史脚本](../../../test/integration/gate-publication-history.mjs)用临时 Temporal 数据库验证原登记关联的子 Run、早期阻断与放行、同 ID 新 Run 和错误绑定，以及卸载和服务不可达后的分阶段状态。
