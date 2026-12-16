# 核对历史修复和演练独立复核

本页说明怎样验证修复前后的行为、监测保护文件，以及用同一份独立证据演练旁路提示和分批拦截。所有操作在本机进行，不读取或改变正式 GitHub 批准、合并队列和交付状态。

## 对照历史缺陷

历史版与当前微编排内核的外部依赖不同。将 `ARCHIVE_DEPS_ROOT` 设为已按历史锁文件安装依赖的可信协枢检出根目录，保留其中的 `node_modules` 和安装记录。工具只为临时归档引用外部依赖，协枢工作区包来自指定历史提交。未显式指定时使用本检出的依赖，缺少旧包时按无法取证处理。不要把退役的运行时依赖装回当前工程。

在协枢根目录安装依赖，保留[回放脚本](../../scripts/quality/replay-fix.mjs)中两组 `base` 和 `fix` 对应的 Git 对象，使用 Node.js 24.9 以上的 24.x。

```sh
out=.xieshu/reports/engineering-quality/replay
mkdir -p "$out"
node scripts/quality/replay-fix.mjs --archive-deps-root "$ARCHIVE_DEPS_ROOT" > "$out/replay.json"
```

[回放工具](../../scripts/quality/replay-fix.mjs)在临时目录解开各版本，使用同一修复版测试文件，核对文件摘要、环境和具体失败原因。#325 到 #337 涵盖短暂等待、连续收件、超时边界和断线恢复。#305 到 #307 涵盖容器与实例的原操作恢复，以及拒绝新操作和迟到预约。反例须从指定原因失败变为通过。相邻保护应持续通过。退出 0 表示全部符合预期，1 表示行为不符，2 表示无法取证。缺版本、加载失败、同名歧义、跳过或进程中断均不能充当复现。

两组修复对应问题 #329 和 #306。对照 PR 的编号与问题编号分别记录。核对 `groups[].defect`、`base`、`fix` 及 `checks[].id`，与[业务基线](quality-onboarding.md#固定业务保护范围)中的引用和用例 ID 对照。预期五条 `reproduced`，两条 `preserved`。后者不算作历史缺陷复现。

隧道的多路反馈问题以修复提交 `5ba3141` 为标识。将 `TUNNEL_ROOT` 指向已安装依赖、含该提交和父提交的可信隧道检出。以下命令只回放隧道。

```sh
node scripts/quality/replay-fix.mjs --tunnel-root "$TUNNEL_ROOT" > "$out/tunnel-replay.json"
```

工具在两份临时归档分别构建并运行修复版的 `test/device-runtime.test.js`。旧版应在 `F / stop` 断言收到 false，修复后通过。当前测试已拆到 `test/device-runtime-opcua-control.test.js`，由 `opcua.feedback-command` 关联。此处使用本机仿真，不验证现场设备。两项目的回放结果单独留存，测试中心展示的是当前所选轮次的回执。

协枢两组使用历史归档、本地外部依赖、真实网关或本地存储逻辑、模拟终端及受控外部探测。归档中的测试经过移植，不能充当未修改历史版本的 CI 结果。

## 核对微编排迁移

[协枢 v2](../../scripts/quality/pilots/xieshu-business.json)保留历史选择器。[v3 试点清单](../../scripts/quality/pilots/xieshu-business-v3.json)保留原功能、预期、缺陷和用例 ID。唤醒四条原断言继续在原文件运行。任务恢复的两条入口改在[重启回归](../../test/orchestrator-business-recovery.test.mjs)，核对实际 SQLite 重启后的重测回执、会话 UUID 和工作区。测试使用模拟传输，不代表真实托管端已确认写入。

用 `quality business --report "$REPORT" --baseline scripts/quality/pilots/xieshu-business-v3.json` 单次复查。导入新版前先留存旧版评估，再分别发布新版和本轮评估。生产等价性及强制范围需由负责人确认。独立保护的固定样例不随日常清单自动更新。

## 独立核对保护文件

按[基线指南](quality-baseline.md)取得一份 `--whole-files` 完整运行的 `baseline-shadow` 回执。额外监测夹具、测试发现配置、阈值或工作流时，重复添加 `--watch FILE`。基准和候选分别读取 Git 对象，记录摘要。文件必须是仓库内的普通文件，候选删除文件也要复核。未列出的文件无法据此判断。只在隔离的可信检出执行测试。

## 演练保护范围

将外部策略和复核决定保存在受评候选之外。下例在完成 `node scripts/quality/baseline-experiment.mjs --expanded` 后，用控制组和删除组各演练一次。`watch` 在此样例为空，若实际检查带有 `--watch`，请在策略中列出要核对的相同路径。

```sh
out=.xieshu/reports/engineering-quality
trial=$(mktemp -d)
cat > "$trial/policy.json" <<'JSON'
{
  "schemaVersion": 1,
  "repository": "wug7077-boop/xieshu-v2",
  "baselineSha": "1b410dd930376a29141c7449652c0296c97fc64b",
  "baselineDigest": "246ea055dd0f3db23b7a064363b2f1a1d97f75f5c75f108072b5f61a078bd4b1",
  "mode": "observe",
  "protectedIds": ["wake.brief"],
  "watch": [],
  "reviewers": ["maintainer"]
}
JSON
for scenario in control removed; do
  report="$out/baseline-expanded/$scenario.json"
  head_sha=$(node -p "require('./$report').headSha")
  node scripts/quality/protection-policy.mjs --policy "$trial/policy.json" \
    --report "$report" --head "$head_sha" --author trial
done
```

上例从本机受控试验中读取演练用候选 SHA。核对真实候选时应另外取得预期的完整 SHA、作者、独立受信运行回执和策略。不要从候选自报材料取值。仅选择项目和一组关键行为所对应的稳定用例 ID，保留其他缺口的全仓回执。

- `observe` 保留状态，`wouldBlock` 为 false。改为 `enforce` 重跑同一对照，缺口、未复核修改和证据不可用会给出 `wouldBlock: true` 并退出 1。恢复控制组应为 observed。参数或策略格式错误退出 2。可随时退回 observe。两种模式都只做本地演练。
- 未通过、未发现、漏选和未执行不能用人工决定补齐。按文件摘要发现变化后，同文件内多条用例可能同时进入 `retestIds`，同一文件的保护会保守地一起复核。缺少可靠范围时按整份报告处理。
- 遇到 review，独立复核者先核对测试、预期、夹具与工作流差异。若确认等价，可用 `--review FILE` 传入含 `repository,headSha,runId,evidenceDigest,reviewer,decision,reason` 的 JSON。摘要取本次策略输出，决定取 approve，理由不能为空。作者自批、未列入名单、重用其他运行或提交的决定均无效。更换策略也须重新核对。
- [策略计算器](../../scripts/quality/protection-policy.mjs)只核对输入之间的绑定。调用方负责保管可信输入与核实身份。本地文件及姓名没有签名或托管端身份认证能力。正式接入还需隔离执行、独立身份回读、误报核对和撤回演练。

## 限定等价复核的期限

需要限时授权时，在独立策略设置 `requireExpiry: true`。复核文件须含 `expiresAt`，使用 UTC 毫秒时间，如 `2027-01-01T00:00:00.000Z`。当前时间达到截止时刻即失效。旧策略可省略期限，但显式填写的期限始终核对。启用要求或调整策略会使原决定的摘要失效。演练只接受绑定到同仓、同一候选、同一运行回执和当前策略的有效决定。受保护测试的失败、漏跑或相关文件失败均不能用复核放行。

## 验证断言和响应约定

在协枢检出运行以下命令。隧道仓库须保留 `fac7ad459803293836efb859b9d10aae13e57f3e` 及可信的本地编译依赖，`TUNNEL_ROOT` 指向它的根目录。工具从 Git 对象解开临时副本，只在临时副本编译并修改存储层和服务层错误码。环境不可用时退出 2，不能用作检出缺陷的证据。

```sh
out=$(mktemp -d)
node scripts/quality/assertion-experiment.mjs --root "$TUNNEL_ROOT" > "$out/assertion.json"
node bin/xieshu.mjs quality publish --verification "$out/assertion.json"
```

原样对照须通过。存储层将 409 改为 400 时，精确断言须失败，放宽断言会漏过。在服务层另改一处 409 为 400，原用例未触达该路径。补上旧修订反例才能检出。恢复正确实现后补充断言也应通过。`reproduced` 表示复现了保护缺口，并不证明当前版本已修复。结果保留执行时间、各组运行号、触达次数和摘要。

以下样例核对脱敏响应的字段存在性与类型。核对前从独立可信来源固定约定及其摘要。此处要求回执的 `headSha` 等于清单的 `sourceSha`，仓库与接口也须一致。这项核对不沿用普通报告允许参考提交与受测提交不同的规则。录制响应填 `recorded`，模拟样例填 `fixture`。工具不调用 Orca。下例的正样例退出 0，反例缺少工作树 ID 且连接状态的类型改变，退出 1，仍可导入。

```sh
verify_terminal_response() {
  node scripts/quality/verify-response.mjs \
    --catalog scripts/quality/pilots/xieshu-protected.json \
    --contract examples/quality/responses/orca-terminal.json \
    --digest a5fb3ffddf30c2d1c3ac0ccee2bb57cf7eb1ab032bff820c1854b90026bf27b1 \
    --receipt "examples/quality/responses/$1.json"
}
verify_terminal_response terminal-fixture > "$out/fields.json"
verify_terminal_response terminal-changed > "$out/changed.json" || test "$?" = 1
node bin/xieshu.mjs quality publish --verification "$out/fields.json"
node bin/xieshu.mjs quality publish --verification "$out/changed.json" --offline
```

先导入同仓的普通项目快照，再从「项目全景 → 组件」或「基线试验」查看「断言与接口验证」。核对独立版本、清单摘要、来源和关联用例。原始响应不进入页面。模拟及录制回放均不能代替目标环境的实际调用验收。
