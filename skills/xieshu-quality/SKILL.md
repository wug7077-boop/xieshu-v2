---
name: xieshu-quality
description: 将项目接入协枢测试中心，发现和维护组件、依赖、行为及测试用例的映射，采集本地测试报告，分析版本变化和复测范围。适用于项目质量接入与质量巡检，不办理真实交付注册、合并授权或部署。
---
<!-- Managed by Xieshu: xieshu-quality -->

# 协枢质量接入

在目标 Git 仓库根目录运行。若已安装的协枢提供 `xieshu quality --help`，可直接使用。也可把下面命令的 `xieshu` 换成 `node "$XIESHU_ROOT/bin/xieshu.mjs"`，其中 `XIESHU_ROOT` 指向已安装依赖的协枢检出。与本 Skill 同仓时从 `SKILL.md` 所在目录向上两级即可找到。用 `xieshu quality --version` 核对工具和协议版本，避免把目标仓提供的同名脚本当成控制端。仅查询时不创建配置、不执行测试。

实施和验收依据见[测试中心实施 Spec](../../docs/reference/quality-center-spec.md)。接入操作见[项目接入指南](../../docs/how-to/quality-onboarding.md)。

## 多项目接入与巡检

在协枢检出执行 `xieshu quality onboard --registry "$REGISTRY" --workspace "$WORKSPACE" --output projects.review.json`，可用 `--config` 保留现有配置。按 origin 匹配可信目录，核对歧义和缺失项。新检出仅观察，测试须有明确授权及清单。用 `xieshu quality sync --registry "$REGISTRY" --config projects.review.json --directory "$CENTER"` 只读核对。查看 `overview` 或 MCP `quality_projects` 的 `monitor`。如需[常驻运行](../../docs/how-to/quality-sync.md#配置常驻巡检)，使用同一登记库的 `quality service configure` 和 `start`，用 `status` 核对接管与心跳。不要在接入草案或测试中启用真实服务。定时采集、到期复测及异常恢复见[持续巡检](../../docs/how-to/quality-sync.md#让巡检随项目变化持续运行)。

## 发现与登记

- 看项目原有测试命令、关键流程、历史回归和已有清单。默认清单为目标仓的 `.xieshu/quality/project.json`，也可用 `--catalog FILE` 指定可版本管理的位置。显式路径相对调用目录。保留已有 ID，勿因改名重复登记。
- 在受信任的协枢环境运行 `xieshu quality discover --adapter node` 或 `--adapter python`，获取静态建议。前者定位顶层 node:test，后者定位标准库 unittest。仅发现不执行项目测试。发现条数不能当成保护条数。核对 plan 中的扫描范围、组件候选、装配文件和模板建议。
- 首次接入用 `xieshu quality init --adapter node`（或 python）建空清单，有已核对的同仓模板可追加 `--template FILE`。只补充有证据的映射。按项目语言命名组件类型，描述它提供的能力、使用者、依赖、异常和边界。无可靠断言时保留未映射行为。避免收录密钥、环境变量、私有地址和业务数据。
- 保留清单中的仓库及提交标识。项目可填 `title` 和产品 `version`，行为可填 `title` 和可追溯的缺陷来源 `defect`。组件用 `id,title,type,version,attributes,paths,dependsOn`，后五项可选，属性为字符串字典，内部依赖指向被使用方 ID。行为用 `id,feature,version,expect,variant,componentIds,interfaces`，版本从 1 开始，业务场景取 normal、error、boundary 或 recovery，技术回归用 technical。用例用 `id,level,file,name,behaviorIds`。本地仅执行 L0/L1，按仓库相对路径和精确标题或 ClassName.test_method 定位。完整例子见协枢 `examples/quality/python/quality.json`、`scripts/quality/pilots/tunnel.json`。其他技术栈按协枢 `docs/how-to/quality-onboarding.md` 导入 project-report，沿用项目原有运行器。
- 按接入范围组合 `--templates`，在 quality 登记框架、环境、规则与基线来源，补充责任、contracts 与 assemblies。只有项目明确共用的接口才填写相同 sharedKey。按清单问题 ID 在 quality.tracking 登记负责人和工单。
- 用 `xieshu quality doctor` 检查仓库、文件和关联，回读 Git 差异。核对 `governance.scan.testSelectors` 中的文件、匹配和歧义统计。逐项核实未登记的测试、动态名称和截断提示。扫描范围缩小或本轮数据缺失时不要关闭上轮问题。说明哪些信息由工具发现、哪些关联有人工依据、哪些仍待确认。注意忽略目录中的配置需另选可跟踪位置或单独纳入版本管理。

## 采集与影响分析

默认在总览查看远程主线。用 `xieshu quality mainline --root "$PROJECT" --directory "$CENTER"` 明确核对远程默认分支和完整提交。普通采集归入开发，`--round mainline` 要求干净检出且采集前后核对一致。发布后再次核对。缺证时说明原因和核对时间。查询开发、PR、试验或旧报告用 `overview --kind development|pr|experiment|legacy`。详见[轮次规则](../../docs/how-to/quality-onboarding.md#轮次接入规则)。

只在可信检出中按任务授权执行测试。了解测试初始化、数据库和外部服务副作用，沿用项目约定的隔离环境。报告写在仓库外或忽略目录，保留各轮独立文件。示例中的变量指向本轮、上轮及本机快照目录。

```sh
xieshu quality collect --output "$RUN"
xieshu quality plan --report "$RUN" --previous "$PREVIOUS" --output "$PLAN"
xieshu quality patrol --report "$RUN" --previous "$PREVIOUS"
xieshu quality impact --report "$RUN" --previous "$PREVIOUS"
xieshu quality publish --report "$RUN" --directory "$CENTER" --offline
```

`PLAN` 指向新文件。按规划中的场景、测试文件、源码和依赖逐项核实。在项目内用 discover 定位未登记测试，勿上传这些测试名称。混合清单中 L2/L3 需要外部运行器回执，本地分片仅接受 L0/L1。

可用 `--observations FILE` 附上同仓同提交的装配观测。配置文件和模拟测试都不能证明目标环境已启用。用 `xieshu quality overview --directory "$CENTER"` 查看各仓主线巡检、缺证项目及共享接口。首次运行省略 `--previous`。可用 `--contract ID`、`--component ID` 或 `--dependency pypi/ujson` 追踪使用方。publish 只导入本地快照。doctor 或 collect 返回 1 时核对具体缺口和有效报告，返回 2 时处理输入或环境错误。报告注明实际提交、运行号、通过数、缺口和建议复测范围。项目自报、独立基线、历史回放、正式交付检查各自取证，不能用本轮报告更新独立保护标准。

用 `xieshu quality enroll --catalog "$BASE" --output "$DRAFT"` 生成本地草案，核对测试断言和已有行为。负责人确认关联后，用 `--review "$DRAFT"` 生成新的清单文件。项目已维护精确规则时可改用 `--rules "$RULES"` 从基础清单重建。不要上传草案，也不要根据文件或标题猜测关键预期。巡检退出 1 时区分首次、证据不足和新增风险，保留原报告。无新增风险仍要查看已知缺口。

## 核对关键业务

从修复记录核对缺陷标识、修复前后提交和对应回归断言。区分修复前已通过的相邻行为与真实复现用例，缺少历史依据的预防性用例不推断缺陷。由负责人确认关键预期、业务影响与缺陷关联，按[业务基线](../../docs/how-to/quality-onboarding.md#固定业务保护范围)保留原用例定位。先用 `xieshu quality business --report "$REPORT" --baseline "$BUSINESS"` 核对。经授权用 `publish --business FILE` 导入版本，不能从当前清单自动更新约定。报告关键功能通过比例、失败与退化的区别、保护缺口、受影响组件与去重复测用例。缺陷关联只提示复核，隔离故障不能算线上退化。

## 持续接入与只读查询

按[多项目核对与证据接入](../../docs/how-to/quality-onboarding.md#多项目持续核对)用 `quality sync --config FILE` 刷新明确列出的远端。只有可信清单且获得执行授权时才启用 `--mode collect`。跨中心映射用 `publish --links FILE`，不能凭同名测试文件生成。只在报告摘要来自独立核对的可信 CI 来源时使用 `publish --report FILE --delivery-digest SHA256`。

经项目授权接入流水线时，由可信控制端固定仓库、完整受测提交、触发来源、环境、清单和运行号。用 `ci-plan` 生成计划，`collect --ci-plan FILE --shard N` 分片执行，`ci-merge` 核齐所有分片后再导入。保留失败回执，不能从分片反推应有范围。原有必需检查继续执行。

若已授权只读查询，可用 `xieshu quality mcp --directory "$CENTER"` 启动本地服务。按问题选用查询工具。项目不明确时可用 `quality_projects` 定位。已知仓库可直接用 `quality_remediation` 查询主线的分组、进度和验收，按[办理指南](../../docs/how-to/quality-remediation.md)核对原问题、负责人和工单。查关系与证据可选用 `quality_plan`、`quality_component`、`quality_dependencies`、`quality_impact`、`quality_business`、`quality_protection`。只读查询不授予委派或批准权限。返回空列表时检查项目、轮次、受测提交、清单摘要及检出状态。模拟、录制与真实运行分开报告。专项结果用 `publish --verification FILE` 单独导入，不能增加普通用例的通过数。
