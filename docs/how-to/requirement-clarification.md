# 需求澄清：A 与 A→B

本指南介绍 `requirement-clarification`。A 维护需求草稿。操作员在当前管控入口批准整版后，B 在独立 Orca 工作树按固定草稿、代码基准和获准执行方式调查，再将证据交回 A。本地会话 Hook 的启用和路由提示按登记库的配置权威阶段读取。此能力不替代既有 A→D/EF/O 流程，旧流程及入口保持原样。

## 启用与权限

从可信协枢控制树运行，并将 `XIESHU_PROJECT_STATE` 固定为候选写入权限之外的可信绝对路径；所有命令沿用同一状态库：

```sh
export XIESHU_PROJECT_STATE=/secure/control/state/projects.sqlite
npm run --silent project -- flow-plugins enable requirement-clarification --repository owner/repo
```

目标仓须先登记。用 `npm run --silent project -- config show --global --json` 查看 `authorityPhase`。上面的启用命令适用于 `legacy`、`shadow` 的本地 Hook，也用于仍读取旧插件的控制端入口。

在 `cutover-frozen`、`retired` 阶段，按以下示例启用本地 Hook，并为它选择要提示的管控入口。分别用 `config show --repository owner/repo --json` 和 `config show --global --json` 回读当前 `revision`，替换示例中的修订号。每次不同的修改使用新的操作键。

```sh
npm run --silent project -- config set --repository owner/repo --expected-revision 0 --operation-key clarify-hook-1 clarification.enabled=true
npm run --silent project -- config set --global --expected-revision 0 --operation-key clarify-channel-1 interaction.operatorChannel=main-agent
```

`interaction.operatorChannel` 取 `workbench` 或 `main-agent`，默认是 `workbench`。切权后，审批入口和本地 Hook 提示共用这个全局配置。

在 `legacy` / `shadow` 阶段可通过流程插件入口修改旧配置。进入 `cutover-frozen` / `retired` 后，旧写入口由冻结触发器拒绝，改用全局偏好 `interaction.operatorChannel` 设置审批入口。开启时预览在所属任务的「任务对话」里生成审批卡，操作员在卡上直接批准，系统自动唤醒绑定的任务会话，由它在原 Run 派发，「调查详情」只用于回读。停用时操作员直接在主 Agent 会话确认，主 Agent 记录批准并在会话反馈。两个入口共享同一登记库和预览版本，切换后立即应用到尚未批准的预览。

在 `legacy` / `shadow` 阶段，也可让主 Agent 从可信控制端切换。

```sh
npm run --silent project -- flow-plugins disable workbench-control
npm run --silent project -- flow-plugins enable workbench-control
```

部署时将工作台限制为本机回环地址，控制树、登记库和审批入口由受托操作员控制。工作台管控开启时，能够访问本机审批接口的进程也能请求批准。

### 会话 Hook 自动感知与注入（Claude / Codex / Antigravity）

本仓已内置 `.claude/settings.json`（`UserPromptSubmit`）、`.codex/hooks.json`（`UserPromptSubmit`）与 `.agents/hooks.json`（`PreInvocation`），统一调用 `bin/clarification-hook.mjs`。便携入口从当前目录解析 Git 顶层。其他受管仓可通过[统一项目注入](project-onboarding.md#受管项目注入)安装用户级 Hook。三端用户级 Hook 在该仓已启用且入口可用的仓级 Hook 前让位。仓级便携命令从启动它的 shell 所在检出查找脚本。Claude 还可使用有效的 `CLAUDE_PROJECT_DIR`，Codex 则根据实际入口核对登记库与处理器授权。用户级 Hook 核实仓级命令可以从该 shell 定位到对应入口并找到可执行的 Node 后才让位。仓级便携命令找不到检出时，用户级继续处理事件所指的工作树。已有仓库使用旧相对命令时，项目健康检查按登记目录核对其入口，实际让位按会话的当前目录核对。两处都优先使用环境中 `XIESHU_PROJECT_STATE` 指定的绝对路径，未设置时才查入口对应的默认登记库。旧启动器无法确定仓级使用哪个库时，由用户级继续处理。跨仓注入的指引和命令使用可信控制树的绝对路径。

```sh
npm run --silent project -- clarification-hooks status --user
npm run --silent project -- clarification-hooks install /path/to/target-repo
npm run --silent project -- clarification-hooks status /path/to/target-repo
npm run --silent project -- clarification-hooks uninstall /path/to/target-repo
```

Hook 全程只读 SQLite 状态库（文件不存在时静默返回 `{}`，不创建数据库）：

- A 显式启动：用户在会话里用 `xieshu-flow` 显式进入需求澄清（`clarification start`）后，该会话与主题建立关联，一会话只引导一个在途主题。会话 Hook 为已启动当前主题的会话或主题工作树内的会话注入角色行「协枢主 Agent · 需求澄清」、当前主题、`grilling` 指引与 `clarification open/save` 命令。恢复沿原主题继续，普通聊天不另开主题；同一状态按会话轨迹去重，停用后在下一轮对话即时停止。
- 主题状态提醒：主题已启动而尚未保存草稿时提醒执行 `save`；主题树 `.scratch/<主题>/` 下有未提交或未跟踪的资料（含被 Git 忽略的文件，空目录不计）时提醒提交；草稿已提交且主题目录干净时给出收口指引——定稿内容同步进仓库活文档，过程草稿和调查记录留在主题目录作为冻结的过程快照，再经 `inventory`、`agree`、`close` 结项。是否已保存草稿、是否有未提交资料纳入去重指纹，状态变化时才重新注入；检查只读主题树，读不到时按没有未提交资料处理。
- 自动跳过正式交付分支（`xieshu/issue-*` 等非 `xieshu/clarification/*` 分支）、持有活跃写入占用的工作树（`writer-claims.sqlite`）、分离 HEAD / `*-smoke` 临时树、`A→B` 调查目标树以及 Orca 派发的子 worker 会话。

澄清 Hook 与 `clarification start` 共用 Orca 会话查找。共享进程设置 `ORCA_STRUCTURED_SESSION=1` 且缺少显式 Orca 会话 ID 和终端句柄时，以目标工作树的规范 Git 根目录核对 Orca 会话。Hook 的工作树提示来自载荷的 `cwd` 和 `workspacePaths`，`start` 使用 `INIT_CWD` 或调用目录。Provider 优先取非空的 `ORCA_SHARED_TOOL_PROCESS_PROVIDER`，其次取 Hook 的 `--agent`。查找仅接受目标树上唯一且 ID 有效的本机 `working` 聊天会话。原生终端按 Orca 终端回执核对。[会话识别规则](operator-communication-delegation.md#工单主会话自动续办)

任务对话使用独立的会话 Hook。安装与授权见[任务对话指南](operator-communication.md)。

## A：保存和回读草稿

CLI 的主题参数是小写 slug。用户显式进入需求澄清时，原会话先启动并关联主题，再按回读的会话视图引导：

```sh
REPO=owner/repo
TOPIC=service-timeout
npm run --silent project -- clarification start "$REPO" "$TOPIC"
```

`start` 返回 `role`（协枢主 Agent · 需求澄清）、当前主题和 `sessionId`；已安装启动器时用 `xieshu clarification start "$TOPIC"`。对同一主题再次启动即恢复；已由其他会话启动的开放主题不接管，结项后的主题先回读结项状态或换新 slug。随后用 `open` 回读：

```sh
npm run --silent project -- clarification open "$REPO" "$TOPIC"
```

`save` 输入由 `expectedVersion` 和 `draft` 组成。首次保存用 `null`。以下是可供 `preview` 的完整最小草稿，保存为 `save.json`：

```json
{
  "expectedVersion": null,
  "draft": {
    "title": "服务超时后的重试行为",
    "context": "调用方会在请求超时后重试。",
    "goal": "明确重试时是否复用原操作。",
    "boundaries": ["仅调查客户端重试与幂等键行为"],
    "examples": ["第一次请求超时，随后以相同幂等键重试"],
    "items": [
      {
        "id": "D1",
        "status": "open",
        "kind": "fact-dependent",
        "scopeAffecting": true,
        "text": "服务端是否按幂等键复用第一次请求结果？",
        "branches": [
          {"when": "复用", "meaning": "重试返回第一次请求的结果"},
          {"when": "不复用", "meaning": "重试可能再次执行操作"}
        ],
        "userDecision": "调查后由用户决定是否要求重试复用原结果"
      }
    ],
    "investigation": {
      "objective": "查明当前服务对该幂等键的处理方式",
      "permissions": ["只读源码、测试和配置"],
      "questions": ["幂等键在哪里生成、校验和保存？"]
    },
    "recordingMode": "per-item"
  }
}
```

保存并回读整版供用户确认：

```sh
npm run --silent project -- clarification save "$REPO" "$TOPIC" save.json
npm run --silent project -- clarification open "$REPO" "$TOPIC"
```

`save` 写盘后在主题树单独提交 `.scratch/<主题>/spec.md`：提交只含这一个文件，不夹带主题树暂存区的其他文件；磁盘内容与 `HEAD` 相同（含相同内容的重入）时不产生提交，仓库忽略 `.scratch` 时同样提交。`preview` 固定草稿时复用这个提交。

`save` 返回新 `version`；后续编辑用最近一次 `save` 返回的版本作 `expectedVersion`。发生版本冲突或遗漏回执时用 `open` 取回当前版本。保存和逐条确认不等于整版调查放行。影响边界的未决项须标明 `product` 或 `fact-dependent`；纯产品取舍留在 A 决定。

调查默认只读。需要自主运行测试、写夹具或使用获准服务时，在草稿的 `investigation.executionMode` 填 `host-permissions`，并在 `investigation.permissions` 写清允许的操作及范围。整版预览会回读该模式和可能触及的共享状态、凭据及网络。批准后，Worker 在获准范围内使用当前宿主上已有的权限。改执行方式须重新回读和批准整版。

## A→B：预览、批准与派发

选择一棵独立于 A 主题树的 Orca 工作树，取得其原生 `identity.key` 和被调查代码的完整 40 位基准 SHA。可使用已有独立 Orca 树，主 Agent 也可按需开临时验证树。B 按批准版本的执行方式和调查范围查证并回报证据。

A 准备好整版草稿后，创建 `preview.json`：

```json
{
  "decisionId": "retry-idempotency-v1",
  "targetIdentity": "<Orca identity.key>",
  "codeBase": "<40 位完整代码基准 SHA>"
}
```

已关联任务对话的审批需要固定原生 Orca Run。在绑定会话中省略 `runId` 时，预览读取该会话当前的 Run。从另一会话指定 `thread` 时，同时填写已绑定会话的原生 `runId`。主题尚未绑定对话的调查走主 Agent 会话渠道，不固定 Run，批准后由主 Agent 派发。

普通工单的 Temporal 登记与原生 Orca Run 各有自己的 ID。首次从工单发起调查时，在绑定的任务会话内执行 `"$ORCA_CLI_COMMAND" orchestration run-current --full --json`。已有 Run 就沿用。如果 `result.run` 为 `null`，由该会话创建自己的首个 Run。

```sh
"$ORCA_CLI_COMMAND" orchestration run-create --objective "<工单号与调查目的>" --full --json
```

创建后用 `run-current` 核对绑定。创建回执不明时先核对原请求。预览成功后，批准和派发使用该预览固定的 Run。

主 Agent 用以下命令登记整版预览。

```sh
npm run --silent project -- clarification preview "$REPO" "$TOPIC" preview.json
```

`preview` 返回 `approvalChannel`、`threadId` 和 `previewSequence`。批准入口按该调查自己的对话绑定选择，两种渠道按相同的决定 ID 和预览版本记录批准：

- `workbench`。主题已关联任务对话（当前任务主会话已绑定的对话；独立调查可在 `preview.json` 用 `thread` 指定本仓库已绑定的其他对话）且工作台管控开启时，审批卡进入该对话。卡上列出调查目标、执行方式、允许范围、待查问题、目标工作树、代码基准、决定 ID、预览版本和固定草稿。操作员可用卡上的「调查详情」回读整版草稿，核对后点「批准调查」或「批准宿主权限实跑」。这个链接随 `@xieshu-v2/investigations` 装配。使用 `npm run workbench` 启动主工作台即可看到该链接。如果当前使用独立的 `communication` profile，需用 `npm run workbench -- --profile communication --flow-plugins` 启动并重新打开原对话，再从卡片进入 `/xieshu/investigations/`。批准同时登记待办。绑定会话空闲后自动收到办理通知，用自己的身份在预览固定的原 Run 领取调查。批准、等待会话、已派发及调查结果都回到这张卡，后续问题也在同一条对话里答复。同一决定只有一张卡，双击或回执不明后的重试仍沿同一决定，最多派发一次。
- `main-agent`。主题尚未绑定对话（或管控已停用）时，主 Agent 在当前会话回读整版，固定的版本和范围与预览完全一致。用户明确同意这一版后，主 Agent 用以下命令记录，再在当前会话反馈并用原决定 ID 派发。这条渠道只适用于该主题的调查批准，用户全程可留在主 Agent 会话。

```sh
npm run --silent project -- clarification approve "$REPO" "$TOPIC" "$DECISION_ID" "$REVISION"
```

已安装 `xieshu` 启动器时，主 Agent 也可在已登记仓库中运行 `xieshu clarification approve "$TOPIC" "$DECISION_ID" "$REVISION"`。

若草稿或绑定已变化，回 A 生成新的预览再审。已有批准沿用原决定和版本。

`workbench` 渠道会自动通知本机绑定的 Orca 结构化任务会话。会话忙时保留待办，空闲后自动投递。会话按通知执行 `dispatch`，使用原操作键核对原 Run、目标树和固定草稿。派发回执不明时只运行 `status` 核对原派发。`main-agent` 渠道确认批准后，主 Agent 用原决定 ID 派发：

```sh
npm run --silent project -- clarification dispatch "$REPO" "$TOPIC" retry-idempotency-v1
```

CLI 输入格式以 `src/control/requirement-clarification.mjs`、`src/control/investigation-release.mjs`、`src/control/investigation-dispatch.mjs`、`src/control/clarification-session.mjs`、`src/control/clarification-evidence.mjs` 和 `src/domain/clarification-draft.mjs` 为准。

## 核对、记录与结项

派发结果不明时沿原决定查询，不创建新 ID 或重发：

```sh
npm run --silent project -- clarification status "$REPO" "$TOPIC" retry-idempotency-v1
```

如返回 `pending-reconciliation`，保留 `operationKey`，再次用同一决定运行 `status`。控制端以 `worker-start --full` 取得成功回执中的原请求 UUID，也从失败回执保存可用的请求、Run、Task 或 Dispatch ID。跨进程恢复时按原键查询，例如 `orca orchestration request-show --request <UUID> --full`。只有核对冻结简报、目标树和实际投递证据后，状态才转为 `delivered`。决定关联了任务对话时，`status` 核对出的派发回执和 `record` 记下的调查结果同时回到该对话的原审批卡。

B 完成后，`record.json` 的关键字段如下：

```json
{
  "baseline": {
    "decisionId": "retry-idempotency-v1",
    "dispatchId": "<原派发 ID>",
    "reportedSha": "<与 preview codeBase 相同的 40 位 SHA>"
  },
  "conclusion": "当前服务按幂等键返回第一次请求结果。",
  "affectedItems": ["D1"],
  "answeredQuestions": ["I1"],
  "boundaryImpact": "same-scope",
  "evidence": {
    "location": "src/idempotency.mjs:42 与 test/idempotency.test.mjs:18",
    "text": "记录实际核对到的源码或测试事实。"
  }
}
```

`boundaryImpact` 只能是 `same-scope` 或 `boundary-changed`；`findingId` 可选。`affectedItems` 必须非空，可用字符串或含 `id`、`path`、`title`、`reason` 的对象；`baseline.reportedSha` 必须等于绑定的代码基准。边界变化回到 A 整合证据、修订并保存草稿，再重新 preview 和批准。

`answeredQuestions` 可选，只填写本条证据已经回答的调查问题编号。这些编号与本次冻结草稿的待查问题对应，可在 `open` 或调查简报查看。同版回读和结项后，已回答的问题从 `openQuestions` 移出，调查记录保留问题和证据。用户的产品取舍继续按草稿的确认状态显示。修订后的草稿重新按该版的证据判断。

```sh
npm run --silent project -- clarification record "$REPO" "$TOPIC" record.json
npm run --silent project -- clarification open "$REPO" "$TOPIC"
```

`record` 将调查事实写入 A 主题树 `.scratch/<topic>/research/`，并在主题树单独提交这一份 finding（只含该文件，相同输入重入不产生提交）；草稿在 `.scratch/<topic>/spec.md`。A 是主题资料唯一协调写入者，B 只回报事实。`open` 按原操作标记找回主题树；若原树暂不可用，保留状态并找回原树后重试，不会静默替换。树外原始证据留在原归档，finding 的 `evidence.location` 随盘点回读。

## 登记资料约定并核实交付

草稿和 finding 已由 `save`、`record` 各自提交。主 Agent 手工补充的其他资料仍在主题树单独提交，然后在可信控制树运行下列命令。工作台可停机，所有控制进程使用同一个状态库。

```sh
node bin/project.mjs clarification inventory "$REPO" "$TOPIC" > inventory.json
```

逐项核对 `inventory` 返回的主题跟踪文件和已登记 finding。每项包含来源路径、提交、Git blob 和工作树内容的 blob；未提交的新增文件尚无来源提交。将返回的 `manifest`、`agreementId` 原样带入 `agree.json`（首次为 `null`）。假设主题仅有下列两份文件，合入示例文档 PR 后应能从目标读者入口分别进入它们：

```json
{
  "manifest": "<inventory 返回的摘要>",
  "agreementId": null,
  "groups": [{
    "owner": "主 Agent",
    "destination": {"kind": "target-branch", "pr": 80, "base": "main", "reviewedHead": "<该文档 PR 的完整评审 SHA>"},
    "readerPath": "docs/explanation/research/service-timeout.md",
    "files": [
      {"path": ".scratch/service-timeout/spec.md"},
      {"path": ".scratch/service-timeout/flow-diagram.html"}
    ]
  }]
}
```

`files` 覆盖全部盘点项；漏项错误列出路径。每项可显式指定固定来源 `commit`、`blobSha` 和目标 `targetPath`，默认取盘点版本和同名路径。目标分支组的读者入口可为材料自身或直接链接各目标文件的 Markdown 页面。共享进度页按链接指向核对，可追加其他里程碑。

普通草稿或 finding 可另成一组，使用 `{"kind":"fixed-ref","ref":"refs/tags/research-v1","commit":"<完整提交>"}` 作为去向。省略 `readerPath` 时直接从该远端引用访问各文件。明确放弃的材料单列一组，去向为 `{"kind":"waived","reason":"<具体原因>"}`，仍须固定来源、指定负责人并保护唯一副本。

```sh
node bin/project.mjs clarification agree "$REPO" "$TOPIC" agree.json
node bin/project.mjs clarification verify "$REPO" "$TOPIC"
node bin/project.mjs clarification open "$REPO" "$TOPIC"
node bin/project.mjs clarification close "$REPO" "$TOPIC" close.json
node bin/project.mjs clarification history "$REPO" "$TOPIC"
```

结构化约定的 `close.json` 可写 `{}`。控制端沿当前 `verify` 的同仓目标分支或固定引用，只读确认远端仍指向核对过的提交，并核对远端提交历史是否包含主题 HEAD。本地尚未同步到远端提交也可以判断。回执的 `retention` 记录归档引用 `archiveRef`、提交 `archiveSha` 和对应的核对编号 `archiveCheckId`。引用有变化或读不到时保留工作树，可重新 `verify` 后再判断。Squash 合并后如果无法证明归档包含原提交，也保留工作树。另有独立归档时，可填写 `{"archiveRef":"refs/remotes/origin/主题归档分支"}` 以核对该本地引用。结项只给出判断，物理回收另行办理。

远端发布由 `verify` 沿登记的原仓与 PR/ref 只读观察；维护者取得新回执或关心入口是否仍有效时，再次运行同一命令。断线或权限不足会得到 `unverified`，最近一次成功核对在 `open` 的 `publication.delivery.groups[].lastValid`。状态库保留每次观察的约定、原始来源、目标 tip 和逐项结果；并发改版后需重新盘点、登记和核对。未完成的核对也可跨进程重试。

`open` 的 `closure` 为已办理的结项记录；`publication` 汇总当前清单与最近观察，结合最近结项的归档凭据重查本地状态。检查 `delivery.groups[].items` 查看逐项匹配或失败原因，检查 `conclusion` 判断可续办、可结项或已结项，检查 `retention.mustRetainTree` 与 `retention.reasons` 判断物理树是否须保留。PR 开放、交付凭据不足或原调查待核对时，`close` 返回 `resumable`。沿原决定运行 `status` 查询调查投递，继续 `record` 证据。资料交付完成后，即使本地尚有唯一原件，也可办理结项并保留工作树。

旧版 `owner`、自由文本 `destination` 和可选 `archiveRef` 仍可回读。已有旧结项时，再次 `close` 会沿原归档引用重查工作树。可从 `open.publication.retention.dirty` 读取当前未跟踪的文件，从 `open.closure` 读取当时的判断。自由文本的远端交付状态为 `unverified`。历史结项保留原文，修订或重新登记后可经 `history.closures` 查阅。对尚无结构化约定的主题，新提交的自由文本保存在 `open.lastClose`，交付待补凭据。本次用例、#80 的实际合并与文件回读见[验收摘要](../../.scratch/document-delivery-closure/acceptance.md)。
