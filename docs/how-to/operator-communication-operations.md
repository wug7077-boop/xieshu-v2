# 任务对话 · 外部 IM 连接器、排障与接口参考

本页维护独立外部 IM 连接器部署与签名协议、任务对话常见错误码与唤醒恢复排障，以及 4330 `/v1` HTTP 接口一览；日常往返与并行受理见[任务对话操作指南](operator-communication.md)，委托、审查与自动续办见[委托、审查与续办指南](operator-communication-delegation.md)。

## 独立外部 IM 连接器

使用独立低权系统账号启动连接器。仅给该账号读取发布代码、私有配置和自己的 token 文件，以及写入连接器状态目录的权限。4330 的登记库、操作员凭据和 Orca 会话由原账号保管。相对路径以配置文件目录为准。

操作员为每个连接器部署在控制端准备专用的 `XIESHU_COMMUNICATION_HOME` 私有目录。仅为该连接器配置中的已绑定线程逐条授权，每次明确指定 `--issue` 或 `--task`。同一目录内的重复授权会把所有范围合并到同一个 `source.json` token，因此不同连接器必须使用各自的目录。只把 `source.json` 的 `token` 值复制到连接器自己的 `0600` 文本文件，凭据目录留在控制端。

```sh
GRANT_HOME=/var/lib/xieshu/im-grants/team-a
XIESHU_COMMUNICATION_HOME="$GRANT_HOME" \
  npm run project -- communication grant "$REPO" --role source --issue "$ISSUE"
```

允许留言的部署还需在配置填入该授权记录的 `sourcePrincipal`。操作员可在控制端用 token 摘要只读查询，`XIESHU_PROJECT_STATE` 指向当前 4330 的 `registry.sqlite`。查询只输出主体 ID。连接器进程使用配置中的 ID，无需访问登记库和操作员凭据目录。

```sh
node --input-type=module - "$XIESHU_PROJECT_STATE" "$GRANT_HOME/source.json" <<'NODE'
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const [registry, grantFile] = process.argv.slice(2);
const {token} = JSON.parse(readFileSync(grantFile, 'utf8'));
const digest = createHash('sha256').update(token).digest('hex');
const db = new DatabaseSync(registry, {readOnly: true});
const row = db.prepare("SELECT json_extract(data,'$.id') AS id FROM communication_grants " +
  "WHERE digest=? AND json_extract(data,'$.role')='source'").get(digest);
db.close();
if (!row?.id) throw new Error('Source principal not found');
console.log(row.id);
NODE
```

```sh
node bin/im-connector.mjs --config /etc/xieshu-im/config.json --port 4331
```

```json
{
  "api": "http://127.0.0.1:4330",
  "sourceTokenFile": "source.token",
  "sourcePrincipal": "<本 token 对应的 4330 主体 ID>",
  "stateDirectory": "/var/lib/xieshu-im",
  "channels": [{
    "source": "chat",
    "tenant": "team-a",
    "hmacSecret": "<为此渠道和租户单独生成的签名密钥>",
    "targets": {
      "room-1": {"repository": "owner/repo", "threadId": "<4330 的线程 ID>", "allowedActions": ["read", "comment"]}
    },
    "principals": {
      "user-1": {"principalId": "person-1", "role": "comment", "allowedTargets": ["room-1"]}
    }
  }],
  "provider": {"url": "https://im-bridge.example.com"}
}
```

配置内也可改用 `sourceToken`，值为 64 位小写十六进制 token。省略 `stateDirectory` 时，`channel-connector.sqlite` 位于配置文件目录。进程只监听回环地址，`GET /health` 回报进程存活，外部入口可由本地反向代理转发。TLS 在外部入口终止。

向 `POST /webhook/chat` 提交 `application/json`，正文包含 `tenant`、`externalUserId`、`externalTargetId` 与 `action`。普通留言还须提供稳定的 `externalMessageId` 和 `text`，可带 `replyTo` 事件序号。配置决定仓库、线程与目标动作。`readonly` 主体只可查询；`comment` 主体仍须获得目标的留言许可。

`x-xieshu-timestamp` 为 Unix 秒，默认容许前后 300 秒，可用 `maxSkewSeconds` 调整。`x-xieshu-nonce` 使用 1–128 位字母、数字、下划线或连字符。`x-xieshu-signature` 中的 `sha256=<hex>` 签名覆盖 `timestamp.nonce.` 后紧接的原始正文。查询 nonce 在签名有效期内只能使用一次，重放返回 409。留言回执不明时，用相同正文和外部消息 ID 回读原留言，时间戳与 nonce 可更新。原留言仍不可核实时返回 503，保持待核状态。回读须匹配原操作键、4330 主体和完整的规范化留言。相同消息 ID 的载荷或 token 指纹变化返回 409。升级时，缺少凭据指纹且回执不明的旧记录保留待核状态，需人工核实原授权。既有确认回执仍须匹配主体和内容。

可选的出站桥接服务接收 `POST <provider.url>/messages` 的 `{operationKey, payload}`，经 `GET <provider.url>/messages/<operationKey>` 只读核对原键。桥接结果用 JSON 表达，例如 `{"status":"delivered","providerMessageKey":"provider-id"}`、`{"status":"rejected","error":{"code":"target-closed"}}` 或 `{"status":"unreconcilable"}`；核对 404 在尝试预算内会继续用原键查询。供应商明确无法核对或预算耗尽后，状态转为 `manual-required`。可用 `provider.token` 为桥接服务配置独立 Bearer。省略 `provider` 时通知意图保留在队列。关闭连接器后，4330 与 4328 继续办理各自的读写。[事件总线与出站状态](../explanation/design/thin-kernel-event-bus-spi.md#事件总线与两条出站路径)

## 回读与排障

```sh
npm run project -- communication show <owner/repo> --issue <工单编号>              # 线程、事件、请求状态与引用的原记录
npm run project -- communication show <owner/repo> --issue <工单编号> --after <游标>  # 只取游标之后的事件和仍在待答的请求
```

| 返回 | 原因与处理 |
|---|---|
| `control-end-unavailable`（503） | 控制端未启动或地址不对。在可信控制树运行 `communication serve`，核对 `XIESHU_COMMUNICATION_API` |
| `repository-not-registered`（403） | 仓库未登记或已退出，先完成项目接入 |
| `thread-not-found`（404） | 事项尚未绑定任务主会话，先完成绑定 |
| `thread-bound`、`session-bound`（409） | 绑定冲突。响应里带已有线程，核对归属后再决定是否改绑 |
| `wrong-session`（403） | 当前会话不是该事项绑定的任务主 Agent。带会话身份的读取、提问、撤回、发消息和确认已读只属于绑定的会话 |
| `scope-denied`（403） | 机器身份缺少该仓库、事项或操作的授权，核对凭据所属角色、范围和绑定的主会话 |
| `role-required`（403） | 操作需要对应机器角色。检查控制端授权和原生会话 UUID |
| `request-not-open`（409） | 请求已答复或已关闭。同一操作键重试取回原回执；换内容须换新请求 |
| `target-invalid`（409） | 请求固定的正式记录已变化，请求随之为关闭，答复未受理 |
| `draft-version-changed`（409） | 当前草稿版本已变化，回读后基于当前版本修订 |
| `decision-key-conflict`（409） | 决定键已有另一条请求，回读并沿原请求办理 |
| `operation-key-conflict`（409） | 同一操作键用于了不同的内容，换用新的操作键 |
| `invalid-investigation`（400） | 批准调查的决定 ID 或 64 位预览版本格式无效 |
| `investigation-thread-mismatch`（409） | 调查不属于这条对话：决定没有关联到它，或没有审批卡。到所属对话的审批卡上办理 |
| `investigation-stale`、`investigation-preview-changed`（409） | 预览已失效，或决定 ID 与审批卡的预览版本不符。刷新后沿当前审批卡办理；已失效的回 A 重新回读 |
| `investigation-rejected`（409） | 调查控制端拒绝了这次批准，例如工作树绑定漂移、草稿或固定对象变化、另有调查待核对。原因随响应返回，恢复后沿同一决定重试 |
| `worker-mail-incomplete`（503） | 原生只读窗口尚不能覆盖目标邮件。已保存的报告可直接从登记库回读 |
| `invalid-review-text`（400） | 审查结论文本为空或超过字段上限。响应带字段名、上限和当前长度，压缩后沿同一委托重投 |
| `invalid-review-location`（400） | 审查发现的 `path` 或正整数 `line` 非法，错误细节带精确字段路径（如 `findings[i].path` / `findings[i].line`）与实际非法值 |
| `invalid-review-side`（400） | 审查发现的 `side` 非法，合法值仅为 `base` 或 `candidate`（省略默认 `candidate`），错误细节带 `findings[i].side` 与实际非法值；建议用 `communication submit-review` 发件前本地校验 |
| `invalid-review-severity`（400） | 审查发现的 `severity` 非法，合法值仅为 `blocking` 或 `advisory`（省略默认 `blocking`），错误细节带 `findings[i].severity` 与实际非法值。修正后沿同一委托重投 |
| `review-conclusion-required`（422） | 审查交卷须是带原委托和候选 SHA 的结构化结论；原派发结束后可用同一委托的 `status` 补交 |
| `review-conclusion-recorded`（409） | 原审查委托已有结论，不能再撤回或改交另一版；沿原回执核对 |
| `delegation-action-unsupported`（422） | 撤回只用于审查委托；其他委托沿原派发办理 |
| `delegation-not-found`（404） | 该委托不属于本单当前主 Run，回读 `delegations` 核对委托 ID |
| `invalid-decision-id`、`invalid-pr`、`invalid-sha`（400） | 合并批准的 `decisionId`（1–128 位单行标识，匹配 `^[a-z0-9][a-z0-9._:-]{0,127}$`）、正整数 `pr` 或完整 40 位小写 `sha` 格式不合法 |
| `merge-approval-candidate-mismatch`、`merge-approval-not-awaiting`（409） | 原 Run 当前未处于待合并批准阶段，或提交的 PR/SHA 与原 Run 当前候选不一致；`approval.json` 不会被创建或改写 |
| `merge-approval-conflict`（409） | 本候选已有其他 `decisionId` 的批准（含先经 CLI 写入的原件）或同一 `decisionId` 已用于其他候选，既有原件保持不变 |
| `merge-approval-run-unavailable`（503） | 原 Run 暂不可达或 Update 回执不明；沿同一 `decisionId` 与 `operationKey` 重试，控制端重启后也会按原 `updateId` 恢复 |
| `invalid-review-risk-acceptance`（400） | 审查停损风险放行的 `sha`、`decisionId` 或 `reason` 未通过 `validateReviewRiskAcceptance` 校验，响应原样返回领域校验原因 |
| `review-risk-acceptance-candidate-mismatch`、`review-risk-acceptance-not-awaiting`（409） | 原 Run 当前未处于 `awaiting-review-risk-decision`，或提交的 `sha` 与当前熔断候选不一致，Run 状态保持不变 |
| `review-risk-acceptance-conflict`（409） | 当前候选已有其他 `decisionId` 的风险接受决定，或同一 `decisionId` 已用于其他候选或不同理由 |
| `review-risk-acceptance-run-unavailable`（503） | 原 Run 暂不可达或 `acceptReviewRisk` 回执不明；沿同一 `decisionId` 与 `operationKey` 重试，控制端重启后也会按原 `updateId` 恢复 |

**重试。** 每次写入带操作键（命令行缺省生成）。回执不明时沿用原操作键重试：内容一致取回原回执并标记 `duplicate`，内容冲突由控制端拒绝。页面在提交结果不明时保留原操作键，同一内容再次提交不会重复记录。

**恢复唤醒。** 运行 `xieshu doctor` 查看 4330 的发件身份巡检。出现 `sender-unavailable` 时恢复专属 Orca 发件终端，下一轮探测即可识别恢复的句柄。出现 `session-unavailable` 时核对绑定的原会话。`session-busy` 表示等待原会话空闲。待办因工作区冲突而保持 `deferred` 时，查看 `reason`，按日志中的线程和操作键核对原会话的工作区绑定。绑定恢复一致后，网关会沿原键继续投递。同一原因持续期间不会重复报错。活跃线程沿原操作键退避续投。新增待办操作键会当轮重置所属线程的退避，包括在发件探测期间入队的通知和该轮尚未核对的回执。交付进入终态后，网关自动结清待发的普通唤醒，并在原会话空闲时投递交付变化。原会话持续不可达满 1 小时，交付变化通知以 `terminal-session-unavailable` 结清。宽限期跨服务重启累计，交付事件仍可回读。

**回执未明。** `uncertain` 表示网关保留了原发送意图，沿原请求及会话历史核对。默认自动核对期限为 24 小时，超时后显示可读原因并保留原键。服务重启后，每个未明批次至多再自动核对一次。再次重启不会恢复核对次数。仅返回消息编号或邮件内容不匹配时，网关保留原请求继续核对，不会自动重发。需补发尚未消费的待办时，操作员可使用下方命令并指定新的补发键。

**认领超时。** 打开任务对话的告警，核对送达时间及待办，在原主会话用 `communication read` 回读。4330 的默认认领时限为 300 秒，可用环境变量 `XIESHU_WAKE_CLAIM_TIMEOUT_MS` 指定正整数毫秒。已送达的邮件超过时限仍未认领，会出现「手动重发一次」按钮。同封邮件里，认领时限相同的待办合并告警，时限不同的分别告警。补发只处理选中告警里的未认领项，其他待办保留原送达回执和到期时间。告警中的首项已读后，仍可用该告警的原键补发其余未认领项。补发时，网关将同一告警的剩余待办合成一封邮件。各项从本次送达时间起按各自的认领时限重新计时。显式补发也可用下面的操作端命令。回执不明时沿同一操作键再查，已认领的待办沿原业务回执交接。线程释放后历史告警仍可回读，页面隐藏重发按钮，网关结清旧普通唤醒，新的补发请求返回 `409 thread-released`。

```sh
npm run project -- communication re-nudge <owner/repo> --issue <编号> --wake-key <原唤醒键> --operation-key <本次补发键>
```

## 接口一览

各入口使用 `/v1`。写入使用 JSON，正文上限 64 KiB。控制端按机器 Bearer 凭据查找角色与仓库、事项范围；Agent 还须提交与登记相符的 `x-xieshu-session`。现有 IM 连接器只查询和留言。未来来源可由控制端通过 `grantAccess` 的 `userActions` 对已绑定线程逐项授权 `answer`、`investigation-approval`、`merge-approval` 或 `review-risk-acceptance`，普通来源凭据不会自动获得这些权限。主会话代录用户输入时指定 `x-xieshu-entry: main-agent`（不得获得 `merge-approval` 与 `review-risk-acceptance`）。服务信息、列表、线程和读点均按接入身份核对。工作台代理从私有文件取机器凭据，浏览器只向同源工作台提交。

| 能力 | 请求 |
|---|---|
| 服务与当前入口 | `GET /service` |
| 列出事项对话 | `GET /threads?repository=<owner/repo>` 或 `GET /threads?session=<会话 ID>` |
| 绑定 | `POST /threads`，正文 `{repository, issue 或 task, session}` |
| 提交工单草稿并沿授权绑定 | `POST /issue-drafts`，正文 `{repository, issue, operationKey, expectedVersion, draft, replyTo?}` |
| 线程全貌 | `GET /threads/{thread}`。`channel` 与 `entry` 均为 `parallel`；`events` 含调查的预览、批准、派发与结果事件，`investigations` 给出每张审批卡的当前状态和回执序号；`capabilityLabels` 给出线程能力的展示名称，`availableActions` 按能力目录、当前 `driveState.waiting.kind` 与调用方授权投影当前可办用户操作；待合并批准且存在匹配当前完整 40 位候选 SHA 的门禁回执或绑定冲突时，附带可选只读 `codeGovernanceSummary` |
| 按游标补读 | `GET /threads/{thread}/events?after=<游标>`，同时返回当前入口、`driveState`、`availableActions` 与 `capabilityLabels` |
| 读取 Stop 所需事实 | 原主会话用 `GET /active-thread` 取当前绑定线程、待办及 `driveState` |
| 申报与汇报停止 | 原主会话在仍活跃的事项用 `POST /threads/{thread}/pause` 传 `{operationKey, reason}`。Hook 用 `POST /threads/{thread}/agent-stops` 传 `{operationKey, fingerprint, reason}`。已释放事项的新停止报告返回 `409 thread-released`，原报告可沿同键回读 |
| 发消息 | `POST /threads/{thread}/messages`，正文 `{operationKey, text, replyTo?, references?, draftItem?, delivery?}`。用户指定 `draftItem` 时，`replyTo` 为草稿事件序号。主 Agent 的 `delivery` 可带 `receipts: [{kind, url}]`，种类为 `merge` 或 `deployment` |
| 提出待答问题 | `POST /threads/{thread}/input-requests`，正文 `{operationKey, kind, question, options?, target?, decisionKey?}` |
| 回读用户决定 | `GET /threads/{thread}/decisions?key=<decisionKey>`，同时返回 `channel` 与 `entry` |
| 派发、回读与撤回工单委托 | 原主会话使用 `POST /threads/{thread}/delegations` 提交 `{key, kind, objective, paths?, sha?, round?, decision?, review?}`，用 `GET /threads/{thread}/delegations` 回读；撤回未完成的审查委托提交 `{action: "withdraw", delegationId}` |
| Worker 报告收件与回读 | 原主会话用 `POST /threads/{thread}/worker-reports` 传 `{messageId?}` 补收，获授该事项的读者用 `GET /threads/{thread}/worker-reports?delegation=<操作 ID>` 回读 |
| Worker 报告核收与通知 | 原主会话用 `POST /threads/{thread}/worker-reports/{sequence}/receipt` 传 `{note}`，用 `POST /threads/{thread}/worker-reports/{sequence}/notice` 创建对应的用户沟通事件 |
| 观察者配置与历史 | 工作台用 `GET /threads/{thread}/observer` 回读，用 `PUT /threads/{thread}/observer/config` 提交 `{enabled, agentId?, model?, effort?}`。指定强度时须有显式模型。Claude 支持 `low`、`medium`、`high`、`xhigh`、`max`，Codex 另支持 `ultra`。停用时仅提交 `enabled: false` |
| 观察者恢复与私有收件 | 原主会话 Hook 用 `POST /threads/{thread}/observer/resume` 提交 `{operationKey}`，原主会话用 `GET /threads/{thread}/observer/inbox` 回读。整单交付确认请求携带 `x-xieshu-observer-receipt` |
| 答复 | `PUT /threads/{thread}/input-requests/{requestId}/answer`，正文 `{operationKey, answer}` |
| 撤回或替换 | `POST /threads/{thread}/input-requests/{requestId}/close`，正文 `{operationKey, reason, replacement?, detail?}` |
| 批准调查 | 工作台或代录明确批准的原主会话用 `POST /threads/{thread}/investigation-approvals` 提交 `{decisionId, revision}`。控制端返回批准回执和当前派发状态。绑定会话在后台领取，工作台自动显示后续回执 |
| 合并批准 | 工作台或已显式获授 `merge-approval` 的来源凭据用 `POST /threads/{thread}/merge-approvals` 提交 `{operationKey, decisionId, pr, sha}`（拒绝 `reader`、未授权 `source`、`agent` 及 `x-xieshu-entry: main-agent`）。控制端回读原 `deliveryCoreV2` Run 实况确认处于 `awaiting-approval` 且候选匹配，原子写入 `approval.json` 后以确定性 `updateId` 发送 `approve` Update 并落本地回执；同键/同 `decisionId` 重放原回执，同键异载荷或本候选已有其他决定返回 409，控制端重启按原 `updateId` 恢复 |
| 审查停损风险放行 | 工作台或已显式获授 `review-risk-acceptance` 的来源凭据用 `POST /threads/{thread}/review-risk-acceptances` 提交 `{operationKey, decisionId, sha, reason}`（拒绝 `reader`、未授权 `source`、`agent` 及 `x-xieshu-entry: main-agent`）。控制端沿用 `validateReviewRiskAcceptance` 校验字段并回读原 `deliveryCoreV2` Run 实况确认处于 `awaiting-review-risk-decision` 且熔断候选匹配，以确定性 `updateId` 发送 `acceptReviewRisk` Update 并落本地回执；同键/同 `decisionId` 重放原回执，同键异载荷或本候选已有其他决定返回 409，控制端重启按原 `updateId` 恢复 |
| 确认已读 | `PUT /threads/{thread}/read-position`，正文 `{sequence}` |
| 代码治理多仓矩阵 | `GET /code-governance/matrix[?repository=<owner/repo>]`（仅 `workbench`/`operator`） |
| 代码治理策略绑定读写 | `GET /code-governance/bindings[?repository=<owner/repo>]`（`workbench`/`operator`/`agent`）；`POST /code-governance/bindings`（仅 `workbench`/`operator`，正文含 `repository`、`template`、`tier`、`operationKey` 及可选 `traits`/`protectedPaths`/`manifestPath`/`bindingVersion`/`expectedRevision`，同键幂等、异载荷或版本冲突返回 409） |
| 代码治理豁免申请与审批 | `GET /code-governance/waivers[?repository=<owner/repo>&status=...]`；`POST /code-governance/waivers`（`workbench`/`operator`/`agent`，仅写入 `pending` 态，同键幂等、异载荷或重名返回 409）；`POST /code-governance/waivers/{waiverId}/(approve\|reject\|revoke)`（仅 `workbench`/`operator`，正文含 `operationKey` 及可选 `repository`/`note`/`signature`，同键幂等、异载荷或状态冲突返回 409） |

控制端只监听本机回环地址，并拒绝带 `Origin` 或改写 `Host` 的请求：浏览器只能经工作台页面的同源代理接入，代理一律按工作台的用户入口转发，不转交任务主会话的身份。宿主与控制端各自持有其机器权限。
