# 复跑独立保护基线试验

本页用于验证候选同时删掉测试、行为和清单记录时，维护者能否从独立版本发现保护缺失。试验仅给出本地诊断，不修改交付检查、批准状态或项目测试。先了解[用例与行为采集](quality-pilot.md)的取证范围。复现修复、核对夹具及策略变更、演练独立复核见[保护复核指南](quality-review.md)。

当前主线已迁移微编排内核。下列固定对照按原始提交及配套依赖解释。对当前检出核对时，应保留已迁移或失去绑定的用例并检查缺口。历史对照通过不能作为当前检出的保护证明。

## 扩展到 15 条保护用例

维护者可先运行[扩展清单](../../scripts/quality/pilots/xieshu-protected.json)的旁路试验，核对新增保护范围是否合适。固定输入为提交 `1b410dd930376a29141c7449652c0296c97fc64b` 中的清单，SHA-256 为 `246ea055dd0f3db23b7a064363b2f1a1d97f75f5c75f108072b5f61a078bd4b1`。清单里的 `sourceSha` 记录编制样例时参照的代码版本。缺少固定提交或摘要不匹配时，不能改用候选重新生成它。

在协枢检出中安装依赖后运行以下命令。第二条命令把摘要导入[测试中心](quality-center.md)，未启动 DSH 也能查看离线页面。

```sh
node scripts/quality/baseline-experiment.mjs --expanded
node scripts/quality/center.mjs --experiment .xieshu/reports/engineering-quality/baseline-expanded/summary.json --offline
```

扩展模式完整执行登记的 8 个测试文件，包含文件内其他测试及顶层初始化。请只对可信代码使用。12 组实跑、1 组错误摘要及 4 组模拟回执故障均须符合预期。单组报告与摘要保存在 `.xieshu/reports/engineering-quality/baseline-expanded/`。重跑前先归档需保留的证据。工具启动新试验时会移除上一轮的同名摘要，以免中断时误读旧轮次。

| 场景 | 原 ID 实际通过数 | 预期诊断 |
|---|---|---|
| `control` | 15 / 15 | 原清单和测试保持不变，五组 ID 一致 |
| `removed`、`no-evidence` | 14 / 15 | 同时删源码和登记，或只改源码标题，均报告缺口 |
| `missing` | 13 / 15 | 缺少 Orca 测试文件，两个 ID 受影响 |
| `remapped` | 15 / 15 | 将原 ID 挂到另一行为，报告保护缺失 |
| `weakened`、`moved`、`behavior-changed` | 15 / 15 | 分别放宽断言、同步改名、缩减行为预期，均需复核 |
| `skipped`、`incomplete`、`failed` | 14 / 15 | 新登记的模型目录用例被跳过、子例被跳过、断言失败，分别记录原因 |
| `filtered` | 14 / 15 | 清单漏选的原用例仍能被发现，不能计入有效保护 |
| `invalid-source` | 未采集 | 摘要错误，在执行前停止 |
| `missing-shard`、`stale-run`、`wrong-head`、`interrupted` | 无可采信结果 | 仅对控制组回执副本模拟缺文件、轮次不符、提交不符及中断。整组结论为不可用 |

若已有完整的 17 组扩展试验记录，但摘要尚未列出五组 ID，可在原工作树执行 `node scripts/quality/baseline-experiment.mjs --expanded --summarize`。工具核对已有摘要与全部单场报告的轮次、提交、固定输入和结果，全部吻合后再补齐摘要。该操作不执行测试，不能用零散旧报告补齐缺失的轮次。

### 看清五组 ID 和待复测范围

[逐例核对](../../scripts/quality/baseline-coverage.mjs)按文件检查本地采集证据。只有同一次采集、同一仓库、同一候选提交、相同清单摘要与 Node 版本的完整结果可以合用。文件回执缺失、重复或冲突时，拒绝整组结果。这里的文件分组用于模拟回执聚合，尚未读取 CI 的实际分片。

| 字段 | 如何判断 |
|---|---|
| `expected` 应保护 | 从独立提交读取的原用例 ID |
| `discovered` 可发现 | 整文件执行中按文件与准确名称唯一匹配的顶层事件。被清单移除的 ID 按旧定位器补查。仅过滤执行时为 `null` |
| `selected` 已选中 | 候选清单请求验证的 ID |
| `executed` 已执行 | 选中且实际产生通过、失败或子例不完整终态的 ID。跳过、待办、重名歧义及未观察到事件不计入 |
| `passed` 已通过 | 选中并通过的原 ID。新增用例不能补足原 ID 缺失 |
| `retestIds` 建议复测 | 结合两版映射，按行为、组件或整个变更测试文件列出要复核后重跑的用例。证据不可用时建议重跑所有已知的原 ID |

清单缩减时，工具用两版清单补齐发现所需的定位器，单独记录 `scanDigest`。即使补查时实际运行了被漏选的用例，也不会把它算入候选的执行和通过集合。先核对 `verdict` 和 `findings`，再按 `retestIds` 排查。完整发现仅限本批文件内已登记的顶层用例，无法说明全仓覆盖率或断言语义是否等价。

## 复跑原 4 例对照

在已安装依赖的协枢检出中使用 Node.js 24。需要本地保留协枢的原始提交 `155d91526139a4dd5ed65286b66076f05bced901`，且 `origin` 对应 `wug7077-boop/xieshu-v2`。缺少原始提交时停止试验，不能用当前候选生成新基线。

```sh
node scripts/quality/baseline-experiment.mjs
node --test test/quality-baseline.test.mjs
```

[对照脚本](../../scripts/quality/baseline-experiment.mjs)从本地创建独立临时克隆，每组从同一提交开始，复用已安装的第三方依赖，工作区包指向临时副本。只在临时克隆中修改文件和提交，退出后清理克隆。报告位于 `.xieshu/reports/engineering-quality/baseline/`。重新运行会更新同名报告，需保留旧轮次时先归档。只有所有对照符合预期，脚本才写入本轮 `summary.json` 并正常退出。

| 对照报告 | 受保护 ID 中实际通过数 | 诊断与原因 |
|---|---|---|
| `control.json` | 4 / 4 | observed，原样本与基线一致 |
| `removed.json` | 3 / 4 | gap，在源码和清单同时删除 `wake.brief` 及对应行为，余下三例通过仍报告删除 |
| `missing.json` | 3 / 4 | gap，登记的 Orca 测试文件缺失 |
| `no-evidence.json` | 3 / 4 | gap，源码标题已改，旧定位器没有命中事件 |
| `remapped.json` | 4 / 4 | gap，沿用 ID 却把短暂等待改挂到超时行为，旧预期失去保护 |
| `weakened.json` | 4 / 4 | review，把一次精确对象断言改为只判断对象存在。检测到测试文件变化，断言强度仍需复核 |
| `moved.json` | 4 / 4 | review，保留稳定 ID 并同步改名，执行全部通过，需核对替代是否等价 |
| `invalid-source.json` | 未采集 | unavailable，可信目录摘要不符，在执行候选前停止。空数组表示无法确定范围 |

每组报告保留基线与候选提交、清单和相关测试文件的 SHA-256、运行 ID、逐例事件及差异。未进入采集的报告只含已有信息。`expected` 按独立清单确定，`passed` 只列实际通过的原 ID。先看 `verdict` 和 `findings`，不能从运行数量推断原预期仍成立。临时提交只用于辨识本轮输入，复跑请使用固定脚本。

## 核对另一份本地候选

只对可信的本地测试代码使用。调用方从独立评审记录取得仓库、完整基线 SHA、清单相对路径、清单摘要和候选完整 SHA。下例沿用原 4 例的固定值，`CANDIDATE` 指向另一个干净的独立克隆，`HEAD_SHA` 为待核对的完整候选提交。使用可信工具所在的检出运行命令。

```sh
node scripts/quality/baseline.mjs \
  --source "$PWD" --repository wug7077-boop/xieshu-v2 \
  --base 155d91526139a4dd5ed65286b66076f05bced901 \
  --catalog scripts/quality/pilots/xieshu.json \
  --digest 0f19bc9cd066ec91ffdd3f05dac1ea6d4ca6e4ad93351aee00c68e032424147c \
  --candidate "$CANDIDATE" --head "$HEAD_SHA"
```

要核对扩展清单，沿用相同的 `--source`、`--candidate` 和 `--head`，改用以下固定值。新增的 `--whole-files` 会完整执行所涉测试文件。

```sh
node scripts/quality/baseline.mjs --whole-files \
  --source "$PWD" --repository wug7077-boop/xieshu-v2 \
  --base 1b410dd930376a29141c7449652c0296c97fc64b \
  --catalog scripts/quality/pilots/xieshu-protected.json \
  --digest 246ea055dd0f3db23b7a064363b2f1a1d97f75f5c75f108072b5f61a078bd4b1 \
  --candidate "$CANDIDATE" --head "$HEAD_SHA"
```

[检查器](../../scripts/quality/baseline.mjs)从可信提交的 Git 对象读取原清单和测试源码，单独读取候选提交，并调用工具侧的采集器。候选清单仅用于定位本轮实际测试及比较变化。新用例无法抵消原 ID 缺失。两侧须有各自的 Git 目录且仓库匹配。拒绝分支名、短 SHA、摘要错误、错误仓库、过期 HEAD、工作树有改动以及直接复用候选仓作为独立来源。检查器不接受现成的候选自报结果。

- 返回 0 表示本轮所选样本一致。返回 1 表示需复核或存在缺口。返回 2 表示来源、候选或取证不可用。具体结果从标准输出 JSON 回读。
- `source-changed` 按整个登记测试文件比较。文件内其他测试或注释改动也可能提示复核。辅助函数、夹具、依赖、构建产物和 CI 选择规则尚未全部受保护。
- 固定值是本地试验输入。工具不会证明提供者具有审批权，Git 远端名称也不能证明资产来源。子进程使用独立 HOME 和精简环境，仍共享本机文件权限。若要启用正式门禁，仍需受保护的策略和工具来源、隔离执行环境、正式 CI 的发现与分片证据、独立审批及回退演练。停止执行即可撤回本地试验。按仓切回旧固定值可复核早期样本。两种操作都不影响原有 CI。
