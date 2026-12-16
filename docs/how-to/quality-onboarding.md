# 将不同技术栈的项目接入测试中心

本页说明怎样从一个 Git 项目发现组件、登记业务行为、采集用例、导入本地测试中心和分析复测范围。质量接入可以脱离 DSH、Temporal 和真实交付注册运行。只对可信检出执行 `collect`，测试文件的初始化和外部调用仍由项目控制。

## 轮次接入规则

1. 用 `quality mainline --root DIR` 显式核对本机项目的 GitHub origin。保存远端默认分支、完整提交、仓库及观测时间。默认分支可为 trunk 等任意合法分支。读不到远端时写入不可用状态并返回 1。不会切分支、拉取代码或更新 Git 跟踪引用。
2. `quality collect` 默认采集开发轮次。可指定 `--round development|pr|experiment|mainline`。主线采集前后都核对远端提交和检出状态。CI 分片用原计划，不接受手工分类，汇总归入 PR 验证。外部 v1 报告可携带 `round`，如 `{"kind":"mainline","branch":"trunk","observedAt":"2026-12-01T10:00:00.000Z"}`，核对时间须不早于采集开始。操作者负责核实外部来源，报告不能更新主线指针。无来源的旧报告保留原运行号，归入未分类。
3. 发布后按[主线采集与核对示例](quality-center.md#远程主线与轮次分类)更新指针。`quality overview` 默认仅汇总匹配主线的项目，`missing` 单列缺证项目与原因。用 `--kind mainline|development|pr|experiment|legacy|all` 改变本次查询范围。总览、只读 MCP 和页面不联网核对。旧报告可用 `--kind legacy` 查阅。
4. 主线自动对照同分支更早的主线轮次。开发和 PR 优先取同仓、匹配当前主线且早于本轮的最近一份回执。没有时只取同类同分支，缺分支时不自动配对。试验和未分类各自在同类同分支内查找。同一开始时间按运行号升序定位。可用 `--previous FILE` 固定同仓较早的其他类别报告。

## 多项目持续核对

按[受管名册接入和巡检指南](quality-sync.md)生成本机配置，再用 `quality sync` 核对远程主线。默认只读核对。仅对可信检出启用采集，按需设置轮询间隔和复测时限。缺少清单、分支前移和未取得有效证据的项目须保留待处理状态。

## 交付尝试与质量轮次

协枢的 [CI 观察任务](../../.github/workflows/check.yml) 由仓库变量 `XIESHU_QUALITY_OBSERVE` 控制。项目授权后设为 `true` 才在 PR、批准后重测和合并队列执行。停用时移除该变量。观察任务读取准备任务的验证计划，完整检出并核对 Git 对象，重测时复现已固定的本地合并。它单独归档 `quality-observation-<运行号>-<尝试>` 中的 `report.json`。原有 `delivery-checks` 不依赖该任务。

其他项目可以在 `ci-plan` 追加 `--delivery "$RECEIPT" --pr "$PR"`。验证原件包含 `repository,event,runId,attempt,headSha,baseSha,testedSha`，其中 `runId` 是 CI 运行号字符串，`attempt` 是从 1 开始的整数。质量计划的 `--head` 是实测提交，`--run` 是独立的质量轮次。普通 PR 的 `event` 是 `pull_request`，重跑沿用该事件并将计划触发方式设为 `approved_retest`。合并队列使用 `merge_group`，不传 PR 编号。控制端必须检查触发来源及权限，重跑次数本身不能证明人工批准。

从可信托管端核对仓库、工作流、候选、目标基点、实际检出、尝试次数及运行环境后，取得该次报告文件的独立 SHA-256。核对所用工作流和摘要来源也必须可信。对候选可同时控制的报告和摘要，保留项目自报状态。不能把从下载文件自行计算的值当作独立依据，也不能使用压缩包摘要替代文件摘要。

```sh
node bin/xieshu.mjs quality publish --report "$REPORT" --delivery-digest "$EXPECTED_SHA256" --directory "$CENTER" --offline
node bin/xieshu.mjs quality overview --kind pr --directory "$CENTER"
```

核对过的原件在本机另存绑定，回读时再次检查规范化回执摘要。普通导入只标项目自报。展开轮次详情可核对 CI 运行号和尝试，CLI 与 MCP 的 `delivery.source` 用 `project` 或 `pinned` 区分。报告即使已核对也可能包含失败，不产生审批、合并或部署结论。

## 发布治理规则与工单关联

先在同一目录发布业务基线和正式报告。由项目维护者从已核对的治理模板及其修订中选择规则，从业务基线选择对应版本的要求。下面是结构示例，提交号、运行号、版本和摘要要换成该项目原件。每个项目、轮次和业务基线只接受一份完整映射。

```json
{
  "schemaVersion":1,"mode":"governance-links","repository":"team/app",
  "headSha":"<受测完整 SHA>","catalogDigest":"<清单摘要>","runId":"r-2",
  "baseline":{"version":3,"digest":"<业务基线摘要>"},
  "binding":{"template":"node-js-ts@1","revision":3},
  "rules":[{"id":"gate:test","requirements":[
    {"featureId":"auto-wake","behaviorId":"sender.pending","version":1}
  ]}],
  "tickets":[{"number":329,"ruleIds":["gate:test"],"originalRunId":"r-1","waiverId":"waiver-01"}]
}
```

```sh
node bin/xieshu.mjs quality publish --links "$LINKS" --directory "$CENTER" --offline
```

`tickets` 可以省略。工单的 `originalRunId` 指同仓较早的原始轮次，缺少时不声称已复测。`waiverId` 只引用治理原件。若有独立保护的等价复核，可在工单的 `review` 提供[复核策略](../../scripts/quality/protection-policy.mjs)的 `policy,report,author,head,review` 输入。须通过独立回执校验，保护范围限于所关联的用例，等价决定有期限。只保存必要摘要，拒绝模拟回执和手填结论。治理豁免由治理侧查验，复测从原件计算。详见[双向核对](quality-center.md#两个中心互查)。

## 先跑一个 Python 例子

在协枢检出使用 Node.js 24.9 以上的 24.x，先安装仓库依赖 `npm ci --ignore-scripts`。Python 示例需要 `python3` 和标准库 unittest，无须安装示例列出的可选加速器。以下命令只在新建的临时目录创建示例仓和报告。协枢 CLI 也可从其他项目目录通过绝对路径运行，已安装对应版本的本机启动器可直接使用 `xieshu quality`。`npm run quality -- --help` 从协枢检出执行。

```sh
XIESHU_ROOT="$PWD"
quality() { node "$XIESHU_ROOT/bin/xieshu.mjs" quality "$@"; }
sample=$(mktemp -d)
cp -R examples/quality/python "$sample/temperature"
cd "$sample/temperature"
git init -q
printf '.xieshu/\n__pycache__/\n' > .gitignore
git add .
git -c user.name=Trial -c user.email=trial@example.invalid commit -qm original
quality discover --adapter python
quality init --template quality.json
quality doctor
quality collect --output "$sample/before.json"
quality publish --report "$sample/before.json" --directory "$sample/center" --offline
```

打开 `$sample/center/index.html`。在组件树选择「传感器报文解析」，查看协议、单位、源码和上游「超温检测」。下一轮只修改依赖声明，无需安装新包。

```sh
printf 'ujson==5.11.0\n' > requirements.txt
git add requirements.txt
git -c user.name=Trial -c user.email=trial@example.invalid commit -qm declaration
quality collect --output "$sample/after.json"
quality impact --report "$sample/after.json" --previous "$sample/before.json"
quality publish --report "$sample/after.json" --directory "$sample/center" --offline
cd "$XIESHU_ROOT"
```

对照应包含 `decoder`、`alarms` 和去重后的 `negative`、`invalid`、`threshold` 三例。没有安装 ujson 时示例使用标准库 json。这里验证的是依赖声明变化后的范围推算，不能据此确认新版本兼容。若声明被移除而项目仍保留消费关系，报告单列失效映射。

## 接入自己的仓库

- `--root DIR` 指向目标 Git 根目录，默认调用目录。仓库须有提交。GitHub 仓库从本地 origin 读取 owner/repo。无 origin 的样例以 `local/<目录名>` 区分，跨目录同名项目请隔离快照目录，避免混入同一项目。其他托管端可通过独立生成的项目报告导入。
- `discover` 仅做静态分析，输出供人核对的建议。Node 读取根包、直接依赖、部分包目录、顶层和一层具名套件的字面量测试。Python 扫描根和 src 中的模块、测试方法及根 requirements.txt 的简单声明。动态生成的测试可能遗漏，名称相同也不能证明行为一致。
- `init --adapter node` 或 `init --adapter python` 创建空清单。可追加 `--template FILE` 复制已核对的同仓清单，全零参考 SHA 会替换为当前提交。默认路径 `.xieshu/quality/project.json` 常在忽略目录下。团队共享时建议通过 `--catalog quality.json` 明确指定可跟踪的位置，后续 doctor 和 collect 使用相同参数。显式文件路径相对调用目录。初始化和输出文件均不覆盖已有文件。
- `doctor` 核对仓库、选择器、文件位置与引用，列出未关联组件、未映射行为等问题。`collect` 才实际执行用例。可追加 `--interfaces FILE` 附上同仓接口观测。启动前后核对提交、清单字节和工作树清洁状态，不能识别所有未提交改动或忽略产物的变化。使用干净检出和项目原有构建步骤。
- `impact --report FILE` 按[轮次接入规则](#轮次接入规则)查找对照，指定 `--previous FILE` 固定对照。可加 `--contract ID`、`--component ID` 或 `--dependency npm/@deepseek-ai/cordis` 追问特定对象。变化、异常执行、明确依赖和历史使用方共同决定建议范围。未知关联单列，不据此跳过全量检查。
- `publish --report FILE --offline` 导入协枢检出的本地快照目录。可传 `--directory DIR` 隔离项目数据，用 `--shadow FILE` 导入独立完整文件核对回执，或用 `--experiment FILE` 导入基线试验。省略 `--offline` 时只写报告。相同仓库、运行号及内容重复导入不重算，冲突保留原件。没有网络上传。详见[工作台与离线页](quality-center.md)。
- `doctor` 和 `collect` 的退出码 1 表示存在待复核项，仍能取得 JSON。退出码 2 表示输入、来源或操作错误。`collect` 未指定 `--output` 时输出报告本身，指定时输出摘要。不要把未取证、脏检出或缺映射视作全仓通过。

例如在协枢检出使用现成的[十五例清单](../../scripts/quality/pilots/xieshu-protected.json)和[隧道项目清单](../../scripts/quality/pilots/tunnel.json)。隧道须先在独立检出完成完整构建，见[用例采集](quality-pilot.md)。以下命令不会改写两份清单。

```sh
out=$(mktemp -d)
node bin/xieshu.mjs quality collect --catalog scripts/quality/pilots/xieshu-protected.json --output "$out/xieshu.json"
node bin/xieshu.mjs quality publish --report "$out/xieshu.json" --offline
env -u TUNNEL_TEST_POSTGRES_URL node bin/xieshu.mjs quality collect --root "$TUNNEL_ROOT" --catalog scripts/quality/pilots/tunnel.json --output "$out/tunnel.json"
node bin/xieshu.mjs quality publish --report "$out/tunnel.json" --offline
```

## 组合模板、分类巡检和整改

从发现到办理见[巡检整改与 Agent 任务编排](quality-remediation.md)。可直接补证、申请调查，或将明确的修复关联同仓工单。

[设计说明](../explanation/design/quality-center.md)定义十类资料和七个管理维度。先看 `discover` 输出的 `plan`。它列出候选模板、逐项建议、源码和测试文件、插件的 `provides` 与 `consumes` 以及装配文件。维护者确认后用 `init --adapter node --templates node,module,cli,plugin` 创建清单。可选值有 `node`、`python`、`module`、`cli`、`web`、`api`、`plugin`、`workflow` 和 `driver`。模板可组合，执行适配器由 `--adapter` 独立选择。没有模板文件时，省略 `--templates` 会写入扫描建议，业务映射保持空白。已有同仓清单可配合 `--template FILE` 保留原字段，显式列表会替换其模板选择。

扫描只读 Git 跟踪的 JS、TS、Python 源码和 Cordis 补丁。插件候选支持入口注入、作用域注入、提供服务、Cordis Service 子类与直接相对导入的字符串常量。计算生成的名字、多层转导、同名变量和条件分支需要人工核实。最多盘点 2048 个路径，单份解析内容上限 512 KiB，总读取上限 16 MiB。遇到截断、路径异常或损坏配置时查看 `truncated`。旧版测试发现还会按适配器遍历工作目录，可能与 Git 跟踪文件列表不同。测试辅助文件也可能进入候选。

在 v1 清单上组合以下可选项，完整示例由[协枢](../../scripts/quality/xieshu-sample.mjs)和[隧道](../../scripts/quality/tunnel-sample.mjs)生成。

| 字段 | 填写方式 |
|---|---|
| `title`、`behaviors[].title`、`contracts[].title` | 可选的项目名、场景短标题和服务名。分别回退到仓库名、行为预期和接口 ID。每项限 180 字符，不能全空白或含控制字符。项目与用例仍按原有标识关联 |
| `quality` | `templates` 为非空去重列表。登记 `framework`、所需 `runtime`、规则文件列表 `rules` 和基线入口文件 `baseline`。后两者只定位仓内依据 |
| `components[]` | 用 `responsibility` 写职责，`architectureLayer` 写项目自定义架构层。驱动与工作流在相应模板下分别用 `type: "driver"` 和 `type: "workflow"`，检查各自恢复用例。核对 Cordis 补丁时可用 `attributes.plugin` 写包名 |
| `contracts[]` | 稳定 `id`、可选 `paths` 和 `version`、本仓 `providerId` 或 `external: true`、`consumers` 列表。每个消费者有 `componentId`，可写 `optional` 和 `version`。必需关系缺少提供方会进入巡检。行为的 `interfaces` 应包含对应 ID，原命令名可并列保留 |
| `sharedKey` | 每个接口可登记一个带命名空间的共享标识，例如 `dsh/webServer`。同仓唯一，两仓明确登记相同值才汇总 |
| `assemblies[]` | 每项包含 `id,host,profile,componentIds`，用 `paths` 指向配置或测试装配代码。同一插件可以在多个组合中分别登记 |
| `quality.tracking[]` | 从巡检复制问题 ID，登记如 `{"id":"responsibility.decoder","owner":"设备组","ticket":"Q-51"}`。跟踪状态由下次采集更新，工单须另行办理 |

`doctor` 做静态核对，`collect` 增加实际用例结果。两者的 `audit` 都给出分类、未关联路径、问题 ID、负责人和建议。启用 `quality` 后有巡检发现会返回 1。旧清单保留原退出语义。发布导入会校验原始字段，页面与 `overview` 按每轮快照重新计算。勿用摘要覆盖原始回执。

对已经登记的测试文件，继续检查文件内有没有漏登的测试。对照 `doctor` 返回的 `scan.testSelectors` 和采集报告的 `governance.scan.testSelectors`。每个文件记录可静态识别的不同选择器数、唯一匹配的登记 ID 和同名歧义 ID。未登记的名称留在项目内，`audit.uncovered.selectors` 只列文件和数量，按 `discover` 的本地结果补查。动态名称和不支持的语法可能无法识别，看到截断、扫描范围缩小或旧报告缺少明细时，先补证据再判断旧问题是否解决。

### 协枢存量回归

[固定登记表](../../scripts/quality/pilots/xieshu-regression.json)以测试文件分组。每组指定功能、组件和技术场景。用例改名时保留原 ID，只更新精确名称。静态顶层和一层具名 `describe` 内的字面量归入 `selectors`，后一种使用套件名、空格与测试名。循环生成的名称核对完整运行后写入 `runtime`。文件含动态定义时，巡检提示核对全量运行并记录文件摘要，筛选执行不能证明动态用例没有增加。独立保护与关键业务仍按各自的基线验收。

默认清单保留三条历史基准和两条手工测时用例为 L3。前者依赖旧版试验工具或隔离环境，后者要求避免并行计时干扰。缺少单独回执时保留未取证。CI 观察任务显式用 `xieshu-sample.mjs --local-only` 生成本地分片范围并报告排除数，不能用这份子集替代完整清单。

如需验证所有文件内用例，参阅[整改整文件复测](quality-remediation.md)。可信 Node 检出可用 `quality collect --jobs 4` 并行运行独立测试文件，范围 1 至 8，默认串行。共享端口或计时敏感的测试应串行执行。输出沿用清单顺序。大报告先移除 JSON 缩进，快照仍受单份 1 MiB 与目录 16 MiB 限制。

### 自动登记已有测试

以下操作从项目现有基础清单 `BASE` 开始，`ROOT` 指向项目 Git 根目录。在协枢检出执行。输出路径指向尚不存在的本地文件，保存在项目私有目录。静态扫描只读取 Git 索引中的候选，跳过软链接，不运行项目测试。只接受 `test/` 或 `tests/` 下适配器支持的路径。Node 盘点顶层调用和静态标题，Python 盘点类下的测试方法。其他框架、辅助文件、动态生成的名称和外部执行层需要单独核对。

**一次性补登记**

```sh
node bin/xieshu.mjs quality enroll --root "$ROOT" --catalog "$BASE" --output "$DRAFT"
```

在本地阅读 `DRAFT` 的 `candidates`。同一文件同一名称只出现一行，`occurrences` 大于 1 时先消除歧义。`relatedBehaviorIds` 仅列同文件已登记用例的关联。逐项核对源文件断言和行为预期，经项目确认后将要登记的条目标为 `"selected": true`，填写非空 `behaviorIds` 并核对层级 L0 或 L1。可以保留自动生成的 ID 或使用项目约定的稳定 ID。已登记用例改名时应更新原绑定并保留原 ID。没有合适行为时先在基础清单补充预期，重新生成草案。

```sh
node bin/xieshu.mjs quality enroll --root "$ROOT" --catalog "$BASE" --review "$DRAFT" --output "$NEXT"
node bin/xieshu.mjs quality doctor --root "$ROOT" --catalog "$NEXT"
```

核对新清单 `NEXT` 与 `BASE` 的差异，再由项目决定是否纳入版本库。草案绑定仓库、适配器、当前提交、基础清单和选中测试文件的字节摘要，过期需重做。草案含未登记测试名称，勿提交给测试中心或作为公共 CI 产物。摘要只用于核实输入，无法认证审核人身份。登记成功后仍须在可信检出执行 `collect`。

**按版本化规则反复重建**

项目可在仓库维护一份精确规则，按同一份基础清单生成本次采集输入。下例假定温度项目已经定义 `alarm.threshold` 行为，基础清单尚未关联该测试。完整温度样例已包含这条关联，重复登记会被拒绝。

```json
{
  "schemaVersion": 1,
  "mode": "registration-rules",
  "repository": "local/temperature",
  "adapter": "python",
  "entries": [{
    "file": "tests/test_temperature.py",
    "name": "TemperatureTests.test_threshold",
    "id": "threshold",
    "level": "L1",
    "behaviorIds": ["alarm.threshold"]
  }]
}
```

```sh
node bin/xieshu.mjs quality enroll --root "$ROOT" --catalog "$BASE" --rules "$RULES" --output "$NEXT"
```

`--rules` 和 `--review` 二选一。规则允许跨提交使用。每次均用基础清单重建，选择器缺失、歧义、重复或引用未知时整批拒绝。项目也可像[协枢生成入口](../../scripts/quality/xieshu-registration.mjs)一样用代码维护映射。输出摘要分别列出候选测试文件数、实际盘点文件数与未盘点文件数。未盘点可能源于辅助文件或不支持的语法。范围截断时退出 1，先核对实际范围。输入错误或输出文件已存在时退出 2。

### 按轮次生成登记规划

`discover` 向本地维护者列出源码与候选测试名称。已经采集的项目可从正式报告生成可共享的登记规划。下例的 `RUN`、`PREVIOUS` 是两份同仓报告的路径，`PLAN` 指向尚不存在的文件。首次使用省略 `--previous`。

```sh
node bin/xieshu.mjs quality plan --report "$RUN" --previous "$PREVIOUS" --output "$PLAN"
```

核对 `groups.mapping` 中的业务预期，按 `groups.tests` 的文件和稳定 ID 查漏登、同名与未通过证据。未登记的测试名称不会进入规划。按 `groups.source` 核实源码与插件归属，再按 `groups.dependencies` 补充依赖的消费组件。动态测试若在干净检出的同轮整文件中唯一通过，单列在 `scope.runtimeSelectorIds`。缺少扫描明细时计数可以为 `null`。选择器盘点不完整时，`scope.missingSelectors` 为 `null`，`scope.knownMissingSelectors` 只列已盘点文件中的已知缺口。结合 `scope.warnings` 复核范围，避免误认问题已关闭。输出可供 Agent 辅助整理，需由项目评审清单变更。

### 在每次采集后持续巡检

把下面的只读检查放在项目已有的采集或 CI 汇总之后。它不需要常驻进程。保留上一次可信报告，或指定已导入历史数据的目录。两种写法任选一种。

```sh
node bin/xieshu.mjs quality patrol --report "$RUN" --previous "$PREVIOUS" --output "$RESULT"
node bin/xieshu.mjs quality patrol --report "$RUN" --directory "$CENTER"
```

按仓库从最新到最旧排列，时间相同时按运行号升序。自动对照遵循[轮次接入规则](#轮次接入规则)。显式对照必须是同仓较早的另一轮。目录中的同运行号与本轮内容冲突时拒绝比较。持续巡检不改写输入，不自动发布，不注册定时任务。

| `patrol.status` | 如何处理 |
|---|---|
| `initial` | 第一次盘点。保存这轮，以后可用作对照 |
| `incomplete` | 检出不稳定、旧报告缺摘要或范围不完整。先看 `warnings`，同时处理已知变化 |
| `attention` | 展开选择器变化、移除登记、退步用例、改绑及新增问题，复查断言和回执 |
| `steady` | 可比范围内未发现新增风险。存量缺口、未纳入的框架与独立保护仍需分别核实 |

只有 `steady` 且目录读取无异常时退出 0。其他有效巡检结果退出 1，输入错误退出 2。采集与巡检要分别保留退出状态，即使巡检退出 0 也不能覆盖原测试或采集失败。每轮仍由项目按原流程决定何时发布快照。页面、`quality overview`、MCP 的 `quality_projects` 和 `quality_plan` 可读取相应结果。选择器摘要保留重复次数，等量变化可能来自改名、替换或新增同名定义。核对具体名称需回到项目本地。

### 区分装配与运行

`--observations FILE` 接收宿主输出的 JSON 数组，每个装配成员只保留该次观测的最终状态。以下为格式示例，仓库、完整提交、组合、时间和证据相对路径应替换为实际值。

```json
[{
  "repository": "example/project",
  "headSha": "0123456789abcdef0123456789abcdef01234567",
  "assemblyId": "quality", "host": "DSH", "profile": "quality",
  "componentId": "qualityCenter", "status": "loaded",
  "observedAt": "2026-12-12T01:00:00.000Z",
  "evidence": "reports/quality-host.json"
}]
```

可填 `loaded`、`unloaded`、`failed`。无记录时为待验证。采集会拒绝仓库、提交、宿主、组合、成员不符的记录。工具只核对字段和关联，证据文件由项目保存，观测时间用于追溯，不能证明服务此刻在线。外部运行器可在报告的 `governance.observations` 放入同一数组，`governance.tracked` 放入合同与装配等文件的 `{path,blob}` 数组。与 CLI 帮助采集的 `--interfaces` 分开使用。

### 可以直接交给项目 Agent 的任务

> 请使用协枢质量接入 Skill 盘点当前仓库。保留已有目录、测试框架和稳定 ID。如果已有清单，请保留其入口并列出差异。先给出扫描范围、模板建议、组件和服务关系，再从关键功能逐项追到测试断言。把有来源的事实、推断的映射和待负责人确认的预期分开列出。对缺少保护的行为，说明风险、建议补测内容和验收方式。未经确认的预期保留为待确认项。

### 双项目验证

在协枢独立检出执行。先按[样例依赖与构建](quality-pilot.md)准备可信的隧道检出，将 `TUNNEL_ROOT` 设为它的根目录。下面只写临时报告目录。若采集返回 1，先核对摘要和未映射项再发布。若返回 2，停止并修正输入。

```sh
out=$(mktemp -d)
node scripts/quality/xieshu-sample.mjs > "$out/xieshu.json"
node scripts/quality/tunnel-sample.mjs --root "$TUNNEL_ROOT" > "$out/tunnel.json"
node bin/xieshu.mjs quality collect --catalog "$out/xieshu.json" --output "$out/xieshu-run.json"
env -u TUNNEL_TEST_POSTGRES_URL node bin/xieshu.mjs quality collect --root "$TUNNEL_ROOT" --catalog "$out/tunnel.json" --output "$out/tunnel-run.json"
node bin/xieshu.mjs quality impact --report "$out/tunnel-run.json" --directory "$out/center" --contract tunnelDataSources
node bin/xieshu.mjs quality publish --directory "$out/center" --report "$out/xieshu-run.json"
node bin/xieshu.mjs quality publish --directory "$out/center" --report "$out/tunnel-run.json" --offline
node bin/xieshu.mjs quality overview --directory "$out/center" --kind development
```

`--root` 根据隧道检出的提交识别源码目录布局、包版本和装配文件。省略该参数会使用早期试点的固定清单。请勿把固定清单用于其他提交。

打开 `$out/center/index.html`，在[项目全景](quality-center.md#从项目全景进入)查看 OPC UA 驱动的四组资料。在隧道提交 `972ca3618abd3333549865ea14f8a52d4dc1a9af` 上生成清单，无其他变动与执行异常时，`tunnelDataSources` 的复测范围包括数据源插件、OPC UA 驱动和五条用例。`opcua.simulation-lifecycle` 对应正常采集和卸载重装，`opcua.kepware-connection` 对应连接异常和断线恢复。另外三条分别检查旧注册契约、依赖撤销与恢复、多路反馈回采。[映射规则](../../scripts/quality/tunnel-protection.mjs)核对 Git 文件对象。文件变化后先审阅断言，再更新对应标识。旧报告不会补写结果。总览按 `dsh/webServer` 显示两仓的消费关系。首次接入只登记样例范围，未关联候选保留在巡检结果中。

### 核对隧道的实包回执

`--root` 生成的清单在环境预设浏览器测试文件与[已核对的 Git 对象](../../scripts/quality/tunnel-packed.mjs)一致时登记 `preset.late-update.packed`。用例核对旧页保存返回 409、新修订仍然存在且旧页草稿保留。文件变化时先重新评审，不能凭标题认领。普通采集的 `summary.execution` 分别列出本地和外部用例 ID 及层级。只有本地结果时，这条 L2 用例保持未取证。

在干净的隧道独立检出按其 e2e 指南准备 DSH 和浏览器，执行 `npm run test:e2e:packed -- 03-environment-presets`。确保隔离检查通过。回到协枢，沿用上文的本地报告和检出，分别以 `LOCAL_RUN` 和 `PACKED_RUN` 指定本地采集与本次实包测试的运行号。

```sh
node scripts/quality/tunnel-packed.mjs --root "$TUNNEL_ROOT" \
  --local "$out/tunnel-run.json" --local-run "$LOCAL_RUN" --packed-run "$PACKED_RUN" \
  --output "$out/tunnel-merged.json"
node bin/xieshu.mjs quality publish --directory "$out/center" --report "$out/tunnel-merged.json" --offline
```

此适配器只支持该组实包报告。它核对版本、主包摘要格式、完整用例集、逐例回执、预期拒绝、宿主回收与调用者目录隔离。原始报告需由受信运行器保管，结构校验不能认证操作者身份。汇总生成独立试验轮次，保留原本地运行号和实包运行号，不继承主线核对资格。页面按用例显示原始来源、运行号和摘要，实包中其他未登记用例不计入清单。

## 协枢试点仓的保护基线

`wug7077-boop/xieshu-v2-pilot` 的[日常清单](../../scripts/quality/pilots/v2-pilot.json)和[业务基线 v1](../../scripts/quality/pilots/v2-pilot-business-v1.json)固定在 [PR #87 合入提交](https://github.com/wug7077-boop/xieshu-v2-pilot/commit/59fabf9fecd4209f4e9d9975061d118a43b0f18e)。清单的 `quality.baseline` 定位仓内公开接口约定和测试入口 README.md。业务基线在协枢单独保存 5 项功能、22 个行为及 73 条测试的定位与预期。均值计算按关键功能观察，其余四项按重要功能观察。分级只用于质量评估。#86 补充覆盖，不计作已复现的实现缺陷。

在可信的干净主线检出上进行首次登记。下列命令的 `PILOT` 指向试点仓，`CENTER` 是常驻巡检及工作台共用的快照目录，`REPORT` 为新报告路径。

```sh
node bin/xieshu.mjs quality publish --business scripts/quality/pilots/v2-pilot-business-v1.json --directory "$CENTER"
node bin/xieshu.mjs quality collect --root "$PILOT" --catalog scripts/quality/pilots/v2-pilot.json --round mainline --directory "$CENTER" --output "$REPORT"
node bin/xieshu.mjs quality publish --report "$REPORT" --directory "$CENTER"
node bin/xieshu.mjs quality business --report "$REPORT" --directory "$CENTER"
```

主线更新时先核实检出和日常映射。保留 v1 原件，不能按当前目录自动重写基线或放宽要求。常驻实例沿用[同一份巡检配置](quality-sync.md#配置常驻巡检)。只在明确列出清单的可信项目上执行采集。

## 固定业务保护范围

业务基线与项目清单分开版本管理。项目负责人确认哪些功能关键、哪些行为不可退化、业务影响和缺陷来源，Agent 对照清单整理组件、接口和测试定位。试点参见[协枢](../../scripts/quality/pilots/xieshu-business.json)和[隧道](../../scripts/quality/pilots/tunnel-business.json)。两份文件的优先级供评审，不自动纳入发布规则。

- 顶层固定 `schemaVersion: 1`、`mode: business-baseline`、`repository`、正整数 `version` 和确认资料所依据的完整提交 `sourceSha`。
- `features` 每项保留稳定 ID、标题、影响、`critical` 或 `important` 级别和非空 `requirements`。每条要求固定行为 ID、行为版本、预期原文、组件、接口和用例 ID。可选 `defect` 对应原缺陷号。无用例时显式给出空数组。
- 可选顶层 `defects` 列出每个被引用的缺陷。每项提供 `id`、`title`、`beforeSha`、`fixSha`。两个提交须为不同的完整 SHA。若提供此表，要求中的每个缺陷须恰好有一项详情。缺少工单号时可使用已核实的修复提交标识。
- `cases` 按 ID 去重，固定相对路径、精确测试名称和测试层级。每个 ID 都须被引用。同一条用例可保护多个场景。自动发现或新登记的测试不能替代原用例。

在协枢检出执行以下示例。将 `REPORT` 设为隧道项目报告路径，`CENTER` 设为本机快照目录。省略 `--directory` 时使用测试中心默认目录。

```sh
node bin/xieshu.mjs quality publish --report "$REPORT" --business scripts/quality/pilots/tunnel-business.json --directory "$CENTER" --offline
node bin/xieshu.mjs quality business --report "$REPORT" --directory "$CENTER" --contract tunnelDataSources
node bin/xieshu.mjs quality overview --directory "$CENTER" --kind all
```

`publish --business FILE` 可独立使用。同仓同版不同内容拒绝覆盖。复核变更后递增版本再导入。中心默认按最高有效版本评估，若最新版本已损坏或冲突，先恢复原始资料或核验更高版本。基线摘要可识别内容差异，负责人和基线文件来源由项目在中心外核实。

`business` 按[轮次接入规则](#轮次接入规则)选择对照。时间相同按运行号升序定位，不能互作对照。可用 `--previous FILE` 指定更早的同仓记录，或用 `--baseline FILE` 仅在本次查询使用指定版本。可按 `--component`、`--contract`、`--dependency` 指定复测范围，`--output FILE` 只写新文件。同仓、同完整提交的独立复跑单列在 `independent`，需核实的记录会提示复核，不计入功能分母。退出 0 表示基线内未发现已知风险，1 表示高风险、需复核、证据不足或有记录被隔离，2 表示输入或操作错误。按示例仅指定采集接口时，核验后的 v2 样例有两项功能受影响、五条去重复测用例。指定复测范围会提示复核并返回 1。检查 `summary` 中的缺口和失败数，再从 `defects` 读取每项缺陷的关联功能、行为、用例和本轮状态。只读 MCP 的 `quality_business` 使用相同结果。

需留存某次业务评估时，先发布原始回执和基线，再独立运行 `node bin/xieshu.mjs quality publish --assessment "$ASSESSMENT"`。输入使用该次未指定组件、接口或依赖筛选的业务查询输出，详见[如何保留原评估](quality-center.md#如何保留原评估)。

### 在隔离副本验证断言

在可信协枢和隧道检出安装项目锁定依赖后，令 `TUNNEL_ROOT` 指向包含上述隧道提交的项目根目录。

```sh
node scripts/quality/business-experiment.mjs --archive-deps-root "$ARCHIVE_DEPS_ROOT" --tunnel-root "$TUNNEL_ROOT"
```

仅在临时归档注入错误，分别核对协枢和隧道的指定历史提交。`ARCHIVE_DEPS_ROOT` 指向[可信历史依赖检出](quality-review.md#对照历史缺陷)，工作区包始终来自历史归档。这些结果不计入当前检出。检查每项的 `control`、`trigger`、`restored` 和可选 `weak`。查看 `diagnostic` 给出的业务后果、组件和建议复测用例。高风险只描述注入故障的影响。返回 0 表示完整复现指定对照，1 表示结果不符，2 表示缺少可靠证据或操作失败。保存结果供本地复核，勿将试验当作项目报告导入。

## 供其他技术栈使用的 v1 契约

清单固定 `schemaVersion: 1`、`repository`、`sourceSha`、`components`、`behaviors`、`cases`，本地采集可在 `adapter` 指定 node 或 python。`sourceSha` 是编制清单时的参考提交，实际受测提交单独记录。以[Python 样例](../../examples/quality/python/quality.json)和[校验逻辑](../../packages/quality-center/src/catalog.mjs)为准。

| 对象 | 项目维护的内容 |
|---|---|
| 项目 | 可选短标题 `title`、产品版本 `version`。不确定时省略，实际受测提交始终独立保留 |
| 组件 | 稳定 `id`、`title`。可选 `type`、`version`、字符串字典 `attributes`、仓库相对文件或目录 `paths`、内部被依赖方 ID 列表 `dependsOn`。允许相互依赖，分析会去重 |
| 可观察行为 | `id`、`feature`、正整数 `version`、`expect`、`variant`、`componentIds`、`interfaces`。可选短标题 `title`、缺陷来源短标签 `defect`。此处的版本表示行为修订号。类型可取 normal、error、boundary、recovery。项目负责定义预期，无法证实的保护保留为未映射 |
| 用例 | `id`、`behaviorIds`、`level`、`file`、`name`。执行适配器只接受 test 或 tests 目录内的 L0/L1。Node 精确匹配顶层 `*.test.js`、`*.test.cjs` 或 `*.test.mjs` 标题。Python 使用 `test*.py` 或 `*_test.py` 中的 `ClassName.test_method` |
| 外部依赖 | 可选 `dependencies`。每条包含 `ecosystem`（默认 npm）、`name`、`version`、`declared`、`source`、`kind`、`componentIds`。版本未知填 null。来源指向仓库内的声明文件。生态、名称、位置和依赖类型组成唯一键。非内置生态由项目提供声明，使用已登记的组件 ID |

使用 Java、硬件或其他运行器时，项目可直接构造 `mode: project-report` 的 JSON。顶层带 `schemaVersion: 1`、`catalog`、`catalogDigest`（原清单字节的 SHA-256）、`headSha`（完整 40 位）、唯一 `runId`、UTC 毫秒 ISO 格式 `startedAt`、布尔值 `dirty` 与 `checkoutChanged`、`runtime`（旧报告可用 `node`）及 `files`。同仓每轮单独保存。每个文件含 `file,success,results`，每条结果含 `id,status`，可加 `line,durationMs,children`。状态支持 pass、fail、skip、todo、ambiguous、unobserved 和 incomplete。L2 实包、L3 专项只导入已采集证据。文件失败单独提示，缺少用例事件保持未取证。未知主版本拒绝，未知非展示字段丢弃。参考[报告读端](../../packages/quality-center/src/records.mjs)。

新增可执行适配器时，复用[发现与采集入口](../../scripts/quality/adapters/index.mjs)，为选择器和隔离输出增加正反例。页面不解释项目提供的可执行命令。[接入 Skill](../../.agents/skills/xieshu-quality/SKILL.md) 随仓库提供，在本仓可由 Agent 发现，在其他项目中可直接指定该文件及协枢检出位置。没有修改用户级 Skill 或目标项目配置。

### 复现数据源接口的影响范围

按[双项目验证](#双项目验证)取得隧道项目报告，令 `$RUN` 指向报告文件。下面用空的快照目录排除历史变化，方便核对设备数据采集的例子。

```sh
node bin/xieshu.mjs quality impact --report "$RUN" --contract tunnelDataSources --directory "$(mktemp -d)"
```

当核验后的隧道样例用例全部通过且没有其他执行异常和变动时，建议范围包含数据源插件、OPC UA 驱动、七个场景和五条去重后的用例。`unmapped` 列出全项目缺口。已关联实包用例时，环境预设的 `preset.late-update` 从待映射转为按回执判断。本轮异常即使没有历史对照也会列出。

日常复测时省略 `--directory`，工具会从本机快照目录查找同仓较早的报告，把两轮之间的变化也纳入建议。需要固定对照时指定 `--previous`。这时其他组件入选的原因可在 `reasons` 中查看。若接口还有跨仓使用方，再到「全部项目」核对其他项目的影响。

## 持续采集与 CI 分片

此处的 CI 分片只接受本地可完整执行的 L0/L1 清单。存在外部运行器专属用例时，交由项目按层采集并提交完整报告。规划、执行和汇总使用同一份清单。选择可信的协枢工具和干净的项目检出，输出放在检出之外。由项目 CI 独立给出预期仓库、实际应测的完整 SHA、触发来源、唯一运行号和运行时。普通 PR 用 `pull_request`，批准后重测用 `approved_retest`，合并队列用 `merge_group`。重跑须换运行号，批准后重测须核对实际合成的受测版本。不要从待核对的分片反推这些值。

下面用本页 Python 样例演练。单个测试文件取一个分片。较大的项目可按文件分成 1 到 64 片，不得超过文件数。操作员可用 CI 作业矩阵并行执行各片。每个作业独立保存自己编号的 JSON，汇总目录只放这些文件。

```sh
cd "$sample/temperature"
trial=$(mktemp -d)
mkdir "$trial/receipts"
quality ci-plan --catalog quality.json --repository local/temperature \
  --head "$(git rev-parse HEAD)" --trigger pull_request --run "local-$(date +%s)" \
  --runtime "Python $(python3 -c 'import platform; print(platform.python_version())')" \
  --shards 1 --output "$trial/plan.json"
quality collect --catalog quality.json --ci-plan "$trial/plan.json" --shard 1 \
  --output "$trial/receipts/1.json"
quality ci-merge --plan "$trial/plan.json" --catalog quality.json \
  --receipts "$trial/receipts" --output "$trial/run.json"
quality publish --report "$trial/run.json" --directory "$sample/center" --offline
cd "$XIESHU_ROOT"
```

单片仅核对该片执行结果，不能直接当作项目报告导入。汇总核对计划摘要、仓库、SHA、环境、清单、完整文件和用例集合，并对整份报告重新巡检。执行失败或有待复核项时保留有效报告，退出 1。拒绝的输入退出 2，不能把旧文件当作新结果。流水线须保留失败分片，单独处理检查结果和归档，不要用无条件成功掩盖错误。

计划、生成的分片和汇总结果需由项目的受信运行器保管。校验能发现不一致，不能认证托管身份或阻止一并伪造全部输入。项目可以只在自己的归档中保存汇总 JSON，按授权转入测试中心。撤回接入时删除附加的上报步骤，保留原有测试与交付检查。

## 只读 MCP 查询

将可执行程序设为 `node`，参数依次为协枢检出下 `bin/xieshu.mjs` 的绝对路径、`quality`、`mcp`、`--directory`、经授权的快照目录绝对路径。示例可由支持 [MCP 标准输入输出](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) 的客户端启动。不要通过会往标准输出加前缀的 npm 包装器启动。

```sh
node "$XIESHU_ROOT/bin/xieshu.mjs" quality mcp --directory "$sample/center"
```

查询可用 `kind` 选择与总览相同的分类。单仓查询可传 `runId` 固定历史轮次，同时给出分类与运行号时两者必须相符。无远端的示例可用 `{"kind":"development"}` 查总览。

| 查询工具 | 输入与结果 |
|---|---|
| `quality_projects` | 空对象按主线返回每仓匹配轮次及缺证项目、业务保护摘要和风险、未结巡检数量、组件 ID 与明确的共享服务 |
| `quality_plan` | `repository`，按同仓对照轮次比较登记增减与持续巡检结果，可选 `group` 为 mapping、tests、source 或 dependencies |
| `quality_component` | `repository` 和 `component`，返回职责、功能、依赖、接口、装配和用例 |
| `quality_dependencies` | `repository`，可传 `dependency` 如 `pypi/ujson`，列同一依赖的各项目版本与使用方 |
| `quality_business` | `repository`，可按组件、依赖、接口查业务预期、退化、风险及复测建议 |
| `quality_protection` | `repository`，按完整提交查独立保护，专项结果另需清单摘要匹配。空列表表示没有匹配证据 |
| `quality_impact` | `repository`，可按 `component`、`contract` 或 `dependency` 追踪复测范围 |

除项目列表外均可用 `runId` 定位同仓旧轮次。工具每次重新读取指定目录，不接受测试命令、路径或报告写入。向 Agent 提供目录访问权前，确认目录内的项目都可供该 Agent 查看。映射编制、采集和显式导入仍由经授权的项目方通过 CLI 完成。

## 首次接入的交付物

另一位维护者应能定位版本化清单并复现采集，或用原有框架生成可校验报告。至少选一项关键功能，追到组件、适用的依赖和接口、断言及执行结果。在总览核对主线提交和轮次、未映射行为、未验证环境和后续责任人。正式要求见[测试中心实施 Spec](../reference/quality-center-spec.md)。
