# 在本地核对测试用例与行为

本页用于在协枢或隧道项目中运行一小组已登记的 Node.js 用例，定位未取证、用例增删和行为映射缺口。工具只生成本地诊断，不参与交付判定。它会执行所选仓库的测试代码及其顶层初始化，只对可信工作树和清单使用。

## 运行一个项目

使用 Node.js 24，按项目预先安装依赖。以下采集命令在协枢根目录执行，报告写入协枢忽略的目录。

```sh
mkdir -p .xieshu/reports/engineering-quality
node scripts/quality/pilot.mjs --baseline scripts/quality/pilots/xieshu.json \
  > .xieshu/reports/engineering-quality/xieshu.json
```

运行隧道样本前，先在隧道项目的独立检出根目录运行 `npm run build`，再回到协枢根目录，将下方路径换成该检出位置。只运行 `tsc` 会缺少 `dist/web/environment/config-panel.js`，导致离线引用用例在装配时失败。两个项目互相独立，协枢单测不需要检出隧道项目。

```sh
env -u TUNNEL_TEST_POSTGRES_URL node scripts/quality/pilot.mjs \
  --root "$HOME/dsh-tunnel-view" --baseline scripts/quality/pilots/tunnel.json \
  > .xieshu/reports/engineering-quality/tunnel.json
```

- `--root` 默认为当前目录。用本地 Git 读取 HEAD、工作树状态和 origin，核对 GitHub 仓库名与路径。支持 HTTPS、标准 SSH 与 `git@github.com:` 地址。不连接远端。
- `--baseline` 是人工选择的预期目录。省略 `--catalog` 时，按同一份目录定位实际测试。提供 `--catalog` 时按新目录执行并与旧目录比较。两份输入均由本地使用者控制，无法抵御两份同时被改写。
- 返回 0 表示本次样本结果完整且没有提示。返回 1 时先看标准输出。有效 JSON 中的 `summary.needsReview` 表示需核对，输入无效或仓库不符时只有标准错误，没有报告。不要将退出码接入必需检查。

## 解读报告

1. 先核对 `catalog.repository`、`headSha`、`runId`、`startedAt` 及两份清单的 SHA-256 摘要。`sourceSha` 是采样设计时参考的提交。运行前已脏，或执行前后 HEAD 或工作树清洁状态变化，均会提示复核。忽略文件和构建产物的来源未自动校验。
2. 看 `changes` 中按稳定 ID 比较的新增、删除和修改。修改和删除附原记录。改名沿用 ID，文本和映射变更同样可见。对照 `catalog` 中的功能、行为版本、接口和组件。一个用例可以对应多个行为，按用例计数。
3. 看 `unmapped`。隧道清单预期有两例通过，同时列出 `preset.late-update` 并退出 1。并发冲突测试没有单独证明首次保存完成后迟到提交的行为。此提示只针对本次清单，不能推断全仓缺少测试。
4. 从 `files[].results` 按 ID 找状态。`pass`、`fail`、`skip`、`todo` 分列。顶层通过但有子例跳过、待办或失败时记为 `incomplete`，展开 `children` 查看原因。没有匹配的顶层事件记为 `unobserved`，同名结果重复记为 `ambiguous`。文件不存在或加载失败时同时检查 `files[].success`，按原生测试命令复跑以查看完整报错。单个文件成功退出仍可能没有命中用例。

## 试一次用例消失

下面的命令仅修改忽略目录里的副本。删除 `wake.brief` 后，报告应记录该 ID 的删除和 `sender.pending` 未映射。即使余下三例都通过，仍需复核。

```sh
node --input-type=module -e '
  import {readFileSync, writeFileSync} from "node:fs"
  const next = JSON.parse(readFileSync("scripts/quality/pilots/xieshu.json"))
  next.cases = next.cases.filter(item => item.id !== "wake.brief")
  writeFileSync(".xieshu/reports/engineering-quality/reduced.json", JSON.stringify(next))
'
node scripts/quality/pilot.mjs --baseline scripts/quality/pilots/xieshu.json \
  --catalog .xieshu/reports/engineering-quality/reduced.json \
  > .xieshu/reports/engineering-quality/removal.json
```

## 增加一个样本

参照[协枢清单](../../scripts/quality/pilots/xieshu.json)和[隧道清单](../../scripts/quality/pilots/tunnel.json)。用项目自己的组件 ID，行为记录功能、可观察预期、版本、类型与关联接口。用例引用行为 ID，另给出仓库相对路径和精确标题。采集器支持 `test/` 下的 `.test.js`、`.test.mjs`、`.test.cjs` 顶层 L0、L1 用例。重命名沿用原 ID，改变行为含义时更新版本并复核映射。执行 `node --test test/quality-pilot.test.mjs` 核对解析和运行器。用[测试中心](quality-center.md)回读两轮差异。

这里只登记选定样本。没有完整发现清单、批准过的保护基线、分片汇总、断言强度判定或浏览器取证。Orca 示例使用模拟响应。需要判断兼容性、真实交付或产品验收时分别回读对应环境的原始记录。
