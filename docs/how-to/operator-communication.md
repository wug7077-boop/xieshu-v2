# 任务对话 · 操作指南

本页回答：怎样让一张工单或一个独立任务的任务主 Agent 与用户在同一条对话里往返——启动控制端、绑定主会话、在工作台或主会话收发、切换入口、恢复后读回，以及怎样分辨「答复已保存」「任务主 Agent 已读」「已回传结果」。接口与装配见[任务对话插件](../reference/dsh-plugins.md#任务对话)，边界取舍见[接缝约定](../reference/architecture.md#三层怎样协作)。

## 三个位置各自负责什么

| 位置 | 入口 | 负责什么 |
|---|---|---|
| 控制端沟通接口 | `npm run project -- communication serve`，独立进程，默认 `http://127.0.0.1:4330` | 按事项保存事件序列，核对绑定、当前入口与幂等，供各入口按游标补读。它与工作台宿主各自运行，宿主停用不影响它 |
| 任务主会话 | 会话 Hook（[`bin/communication-hook.mjs`](../../bin/communication-hook.mjs)）和 `communication` 命令行 | 提交工单草稿、发消息、提出或撤回待答问题、读回答复和交付 |
| 用户 | 工作台「任务对话」页，或任务主会话 | 查看进展、留言、答复待答问题；管控开启时在审批卡上批准调查。工单在定稿确认或开工接入之前留在任务主会话办理 |

一个事项一条对话（下称线程）。Issue 与它启动的交付任务共用一条线程，独立任务按任务 ID 各自绑定。每条线程只绑定一个任务主会话，一个任务主会话同一时间只承接一个事项的用户对话。普通消息与答复只形成沟通事实；合并等业务动作和批准仍走各自的业务入口，对话里可以引用已经形成的决定。调查审批是例外，见[调查审批卡](#调查审批卡)。

入口分两层。全局管控是总开关，调查审批卡按它启用；每个事项另有自己的当前入口（下称事项入口）。工单线程在定稿回执经原会话确认或开工接入之前，普通留言和答复由原会话受理，见[工单的事项入口](#工单的事项入口)。

## 走通一次往返

从当前发布的可信控制树操作。控制端和本地授权命令使用同一项目登记库（可用 `XIESHU_PROJECT_STATE` 选择）。以下示例中 `$REPO` 是已登记的仓库。示例端口可换成本机空闲的回环端口。

1. **安装用户级 Hook 并启动控制端。** 在原主会话启动前，从选定的发布目录预览和应用共享底座，再检查 Codex 授权。

   ```sh
   C() { npm run --silent project -- communication "$@"; }
   npm run --silent project -- injection plan --user
   npm run --silent project -- injection apply --user
   ~/.local/bin/xieshu injection status --user
   export XIESHU_COMMUNICATION_API=http://127.0.0.1:44330
   C serve --port 44330
   ```

   在 `user-codex-hook-trust.records` 查看各事件的状态。首次安装或从旧版迁移后，若显示 `untrusted`、`modified` 或 `disabled`，打开 Codex 的 `/hooks`，核对受管命令、启用并允许对应条目，再运行 `status --user`。以后从新发布目录重跑安装，固定的 `~/.local/bin/xieshu-hook` 会转到新版本。Codex 的授权记录由 Codex 保存。 [Codex Hook 授权](https://developers.openai.com/codex/hooks/)

   Claude 和 Codex 共用 `SessionStart`、`UserPromptSubmit`、`Stop`（10 秒）和 `SessionEnd`（3 秒）。Claude 的 `StopFailure` 和 Codex 的 `Interrupt` 均为 3 秒。Antigravity 按原生事件登记通信 Hook。`SessionStart` 和每轮首次 `PreInvocation` 取件，`Stop` 核对待办，`PreToolUse` 只匹配 `schedule`。新工作树直接使用用户级配置；已有仓级安装的同 Agent、同事件 Hook 在可运行时接管该事件。显式仓级装卸仍可用 `C install-hooks <工作树>` 和 `C uninstall-hooks <工作树>`。卸载共享底座用 `xieshu injection plan --user --uninstall`，确认共享引用归零后执行对应的 `apply`。

   控制端使用独立进程。在后续操作端终端设置同一 API 地址。凭据默认写入 `~/.config/xieshu/communication`，目录权限 0700、文件权限 0600。可用 `XIESHU_COMMUNICATION_HOME` 指向目标 Git 工作树之外的私有绝对目录。将该目录的路径配置给对应的主会话，或使用默认位置。

2. **授权工作台与原主会话。** 在受信任的操作端执行。grant 需要直接访问项目登记库，输出包含凭据路径。操作端保管登记库及 operator.json，DSH 进程只需 workbench.json；每个任务会话只需自己 UUID 对应的文件。不同系统用户部署时只将对应文件交给各自进程并保留私有权限。本地同一系统账户中的进程共享该账户的文件权限。

   ```sh
   C grant "$REPO" --role operator
   export XIESHU_OPERATOR_CREDENTIAL="$HOME/.config/xieshu/communication/operator.json"
   C grant "$REPO" --role workbench
   export XIESHU_WORKBENCH_CREDENTIAL="$HOME/.config/xieshu/communication/workbench.json"
   npm run workbench -- --profile communication
   ```

   项目暂停、流程插件启停、候选审查设置及路径白名单的页面写入也使用同一份工作台凭据。让工作台的查询命令和 4330 使用同一个 `XIESHU_PROJECT_STATE`。[写入路由与回执](../reference/dsh-plugins.md#工作台普通配置写入)

   在操作端获得原 Orca 主会话的实际 UUID 后，将其赋给 `SESSION`。沿现有授权把 Agent 授到这个仓库、Issue 和会话。结构化聊天使用运行时 ORCA_AGENT_SESSION_ID。原生 TUI 使用运行时 ORCA_TERMINAL_HANDLE 和 ORCA_WORKTREE_ID，沿 terminal show 的工作树、tabId、leafId 与 agent list 返回的同树终端 paneKey 唯一匹配。Hook 和 CLI 每次重新核对，匹配缺失或冲突时停止办理。CLI 的 `--session` 仅供操作员办理绑定和授权。

   ```sh
   C grant "$REPO" --role agent --issue "$ISSUE" --session "$SESSION"
   ```

   原主 Agent 与用户议定方向后，在原会话提交草稿。控制端在同一事务中绑定 Issue 与该会话并保存首版，用户无需另行确认。提交前的逐轮讨论留在原会话；首版提交后到 E 定稿确认之前，用户仍在本会话留言和答复，工作台可以查看线程和办理调查审批卡，但拒绝该事项新增的留言和答复。下例的草稿可另附 `context`、`boundaries`、`examples`，条目 ID 可跨版本沿用。提交时的 `expectedVersion` 首次为 `null`，修订填已读到的当前版本。

   ```sh
   C submit-draft "$REPO" --issue "$ISSUE" --operation-key draft-1 <<'JSON'
   {
     "expectedVersion": null,
     "draft": {
       "title": "重试说明",
       "goal": "明确默认重试行为",
       "items": [
         {"id": "D1", "status": "confirmed", "text": "默认重试三次"},
         {"id": "D2", "status": "open", "text": "是否提供命令行示例？"}
       ]
     }
   }
   JSON
   ```

   独立任务沿用操作端 `bind "$REPO" --task "$TASK" --session "$SESSION"`，再用相同事项授予 agent 角色。已有线程继续沿原绑定办理。同一工单需要多个业务会话时，先为每个实例分别绑定会话，绑定、授权和收发时均加上 `--project-id <已登记项目 ID> --container-id <容器 ID> --instance-id <实例 ID>`。普通单 PR 工单继续使用原来的 `--issue` 命令。workbench、reader 和 source 可只授权一个已绑定事项，在 grant 时提供 `--issue` 或 `--task`。省略事项则授权该仓库。一个工作台身份可多次获授不同仓库。工作台打开 `/xieshu/communication/`，浏览器与聊天均无须输入密钥。

   只读验收的独立会话由工单启动流程接入。沿启动简报或超时卡给出的命令回读原实例，`--container` 和 `--instance` 也可分别写作 `--container-id` 和 `--instance-id`。同一 Issue 有多个实例时，「任务对话」与「观察者情报」均按线程选择和回读。[只读验收入口](../../README.md#只读验收)

3. **用户留言或提议修改。** 工单定稿确认或开工接入后，默认在 4328 的「任务对话」选择仓库和 Issue；此前的留言在原会话直接说明，页面提示本事项尚未定稿。页面从已提交的草稿展示版本、已定事项和未决问题。管控开启时可在最新草稿的条目点「提议修改」，留言会带原草稿事件序号及条目 ID。关闭管控后可在原会话直接说明要改的内容。原主 Agent 改完可用 `submit-draft` 提交新版，并在 JSON 中以 `replyTo` 填原用户消息或答复的事件序号。页面和原会话均可沿该序号回读修改依据。

4. **主会话读回并确认。** SessionStart 和 UserPromptSubmit 读回未读事件。Stop 在工作台入口有未处理沟通时可发起一次续接。确认前中断，下一次运行仍会取回同一条答复。原主会话实际收到后按注入指引执行：

   ```sh
   npm run project -- communication ack <owner/repo> --issue <工单编号> --sequence <实际已读序号>
   ```

5. **主会话回复并提问。** 回复用 `--reply-to` 关联原消息；需要用户作答时单独提出待答问题：

   ```sh
   npm run project -- communication message <owner/repo> --issue <工单编号> --reply-to <事件序号> --text <回复>
   npm run project -- communication ask <owner/repo> --issue <工单编号> --kind choice --question <问题> --option <选项甲> --option <选项乙>
   npm run project -- communication ask <owner/repo> --issue <工单编号> --question <澄清问题> --target <种类:ID>
   ```

   `--kind` 取 `clarification`（自由文本答复）或 `choice`（2 至 12 个候选中选一）。`--target` 把问题固定到一条正式记录（`investigation-decision:<决定 ID>` 或 `issue-approval:<决定 ID>`）；记录在答复前失效时，请求以「目标已失效」关闭，过期答复不受理。工单定稿被新的批准取代即失效。调查决定与审批卡的状态同源：待批准的预览被新预览取代，或草稿重新保存、主题结项、需要重新澄清时失效；批准后仍可引用，直到被更新的批准取代。

6. **用户在工作台答复。** 事项入口为工作台时，在「任务对话」的请求卡里选择或填写后提交；尚未定稿的工单按第 7 步在原会话答复。提交成功只表示**答复已保存**，卡片状态随后依次变为「任务主 Agent 已读」「已回传结果」。

7. **或在主会话答复。** 关闭管控后，UserPromptSubmit 记录用户的可见消息。答复唯一匹配某个待答选择题的完整选项时直接记录到原请求。自由文本由主 Agent 核对实际意图并关联原请求，随后对收到的序号执行 ack。Stop 仅沿本轮已受理的用户输入归档可见回复。会话凭据目录内的私有轮次收据保存来源、操作键与事件序号。Orca 邮件、收件通知、派工信封及其产生的原生回复跳过归档。例行业务唤起原主会话时，适配器仍投递可信线程里此前已保存的用户事件，直到该会话显式确认。不同真实轮次的同文留言与回复分别归档。

   ```sh
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --text <用户的答复>
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --option <选项>
   ```

   **交错轮次的可见边界。** 同一原生会话里，Stop 的轮次 ID 必须唯一对应一条输入。此时即使后来又收到协调邮件，用户回复仍关联原输入的事件序号。轮次 ID 冲突、或缺少 ID 的真人输入与邮件交错时，主 Agent 可直接用下方命令回传面向用户的结论，用户无需重述。内部回复和无法区分收件人的混合文本不会自动入账。没有 ID 的独立回合照常归档。出现过交错后，Claude 后续独立回合可凭本轮转录起点、原生父消息链及可见答复恢复自动归档；证据缺失时沿用显式回传。

8. **回传结果并交付。** 主会话处理完后关联那条答复回复。回复里可用 `--reference <种类:ID>` 带上原批准决定。整单交付前，原主 Agent 用 `show` 和 `read` 核清仍在待答的问题和未读的用户沟通，核对已完成的业务回执后用 `deliver` 发送结果。涉及合并时可引用「真实交付」对应 Run 的合并回执，涉及部署时可引用该目标环境的发布记录。每条链接都可从同一 Issue 的交付结果打开。

   ```sh
   npm run project -- communication message <owner/repo> --issue <工单编号> --reply-to <所答复事件的序号> --text <结果>
   C deliver "$REPO" --issue "$ISSUE" --operation-key delivery-1 --text "已完成并核对交付结果" --receipt "merge:$MERGE_RECEIPT_URL"
   ```

9. **撤回或替换问题（按需）。** 撤回、替换与目标失效都会留下原因，供回看：

   ```sh
   npm run project -- communication close <owner/repo> --issue <工单编号> --request <请求 ID> --reason withdrawn --detail <说明>
   npm run project -- communication close <owner/repo> --issue <工单编号> --request <请求 ID> --reason replaced --replacement <新请求 ID>
   ```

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

可选的出站桥接服务接收 `POST <provider.url>/messages` 的 `{operationKey, payload}`，经 `GET <provider.url>/messages/<operationKey>` 只读核对原键。桥接结果用 JSON 表达，例如 `{"status":"delivered","providerMessageKey":"provider-id"}`、`{"status":"rejected","error":{"code":"target-closed"}}` 或 `{"status":"unreconcilable"}`；核对 404 在尝试预算内会继续用原键查询。供应商明确无法核对或预算耗尽后，状态转为 `manual-required`。可用 `provider.token` 为桥接服务配置独立 Bearer。省略 `provider` 时通知意图保留在队列。关闭连接器后，4330 与 4328 继续办理各自的读写。 [事件总线与出站状态](../explanation/design/thin-kernel-event-bus-spi.md#事件总线与两条出站路径)

## 怎样读状态

页面上每个请求和答复都带当前状态，含义如下。

| 状态 | 含义 |
|---|---|
| 待答复 | 请求仍在等待用户 |
| 答复已保存 | 控制端已受理答复，任务主 Agent 还没有读到 |
| 任务主 Agent 已读 | 绑定的原会话明确确认读到这条答复；看板或投递回执不能代写 |
| 已回传结果 | 主 Agent 关联这条答复回复了处理结果，回复里可附原决定的引用 |
| 已关闭 | 请求被撤回、替换，或固定的正式记录失效；原因随请求保留 |

左栏的「N 条待主 Agent 读取」是尚未被原会话确认读到的用户沟通数。事件头部的序号是线程内游标。

## 切换答复入口

全局流程插件 `workbench-control` 决定用户从哪里办理，工作台「流程插件」页与命令行共用同一开关：

```sh
npm run project -- flow-plugins disable workbench-control
npm run project -- flow-plugins enable workbench-control
```

- 开启时由工作台办理。关闭后尚未回答的请求沿用原请求 ID，用户改在任务主会话答复，工作台页面变为只读；尚未批准的调查也改在任务主会话确认，审批卡变为只读并提示到主 Agent 会话办理。
- 切换后的新增写入由控制端按**当前**入口核对：仍停在旧入口的页面或会话提交新内容时收到 409 `channel-changed` 和当前入口说明；此前已受理的同一主体、同一操作键重试仍取回原回执。
- 关闭管控并停用工作台宿主后，只要控制端还在运行，主会话仍能经命令行收发。

打开或关闭页面本身不切换管控模式。

### 工单的事项入口

工单线程的普通留言和答复按本事项的当前入口受理，线程全貌、按游标补读和决定回读同时返回 `channel`（全局管控）与 `entry`（事项入口）。调查审批卡只看 `channel`。

| 工单线程 | `entry` |
|---|---|
| 已绑定原主会话，E 定稿回执经原会话确认之前，且尚未开工接入 | `main-agent`。用户在原会话留言和答复；工作台拒绝该事项新增的留言和答复 |
| E 定稿回执经原会话确认之后，或已开工接入 | 与全局管控一致 |

E 在原会话办理。原主 Agent 用 `issue-preview` 回读整版，用户在本会话确认后运行：

```sh
npm run project -- issue-preview <owner/repo> <Issue 编号>
npm run project -- issue-approve <owner/repo> <Issue 编号> <审阅的预览版本> <决定 ID>
```

已安装启动器时用 `xieshu issue-preview <工单号>` 和 `xieshu issue-approve <工单号> <预览版本> <决定 ID>`。识别出原会话时，命令核对这份回执属于本事项、是当前生效的决定、与审阅的预览版本一致，且线程绑定的是本会话；通过后记下确认，返回 `conversation`：

```json
{"threadId": "<线程 ID>", "entry": "workbench", "workbench": "http://127.0.0.1:4328/xieshu/communication/?repository=<owner/repo>&thread=<线程 ID>"}
```

`workbench` 是直达该事项的「任务对话」链接，原会话把它交给用户，之后用户在那里留言和答复，回复仍由原会话读回、确认已读并回传结果。识别不出原会话的命令行批准照常定稿，不涉及任务对话，输出里没有 `conversation`。

以下情形不切换，原会话继续受理：回执已被新的批准取代，审阅版本与决定不一致，或回执属于其他事项。回执不明时沿原决定 ID 重试，同一事项、会话绑定和决定只记一份确认，重试取回首次确认的时间。全局管控关闭时，E 之后仍在原会话答复。

## 调查审批卡

工作台管控开启、主题已关联对话时，需求澄清的 `preview` 在所属任务的对话里生成一张审批卡（见[需求澄清指南](requirement-clarification.md#ab预览批准与派发)）。当前任务主会话已绑定的对话就是所属对话；独立调查可在 `preview.json` 用 `thread` 指定本仓库已绑定的其他对话。主题尚未关联对话的调查没有审批卡：`preview` 返回 `approvalChannel: "main-agent"`，由主 Agent 在当前会话回读整版、用户确认后记录并派发，不需要先绑定对话。

- 卡上列出调查目标、允许范围、待查问题、目标工作树、代码基准、决定 ID、预览版本和固定草稿。点「批准调查」即提交；要看整版草稿用卡上的「调查详情」，那个页面只读。
- 控制端核对当前入口、对话与决定的绑定和当前预览，按调查业务入口的校验同时登记批准、绑定会话的待办和操作键。沟通服务自动唤醒原会话，由它在调查预览固定的原生 Run 中派发。批准、等待绑定会话、派发待核对、已派发和调查结果都作为回执事件关联到原审批卡；后续问题引用该决定时也回到这张卡，用户在同一条对话里答复。
- 双击、刷新或回执不明后再次点击都沿同一决定和对话办理，最多批准一次、派发一次。派发待核对时卡上出现「核对派发状态」；主 Agent 也可沿原决定运行 `clarification status`。
- 更换预览，或草稿重新保存、主题结项、需要重新澄清后，旧卡显示失效，不能再批准，对它的过期答复不受理。同一决定在所属对话只有一张卡。

## 供扩展接续用户决定

扩展用事项级 reader 凭据回读决定。每个要由用户决定的业务事项使用稳定的 `decisionKey`，例如 `docs:retry-example`。同一业务事项跨入口和重试复用原键。

```sh
C decision "$REPO" --issue "$ISSUE" --decision-key docs:retry-example --role reader
C ask "$REPO" --issue "$ISSUE" --decision-key docs:retry-example --kind choice \
  --question "是否提供命令行示例？" --option "提供" --option "省略"
```

扩展若读到 `request: null`，沿已有内部收件入口把该键和需要核对的情况交给 `thread.sessionId` 指向的原主会话。是否需要用户作答、如何提问由原主 Agent 判断，`ask` 由它在绑定后运行。已有请求时沿原记录继续等待、读取答复或核对关闭原因。相同决定键及内容的提问重试返回同一原请求，内容冲突返回 `decision-key-conflict`。回读中的 `reply` 带原答复事件与提交来源，工作台从同一线程显示该条答复。内部来信和回信留在原内部收件链路。

## 普通工单委托

受管普通工单使用 v1 并完成工作树绑定后，原主会话可经同一控制端派发并回读委托。新工单若需要 `delegate` 或双候选，在首次开工时设置 `XIESHU_DELIVERY_ENGINE=v1`。委托沿用开工时固定的项目、工单与路径授权，重试保留原 `key` 和目标。下面的命令将回归测试委托给独立工作树中的 Orca Worker。

```sh
C delegate "$REPO" --issue "$ISSUE" <<'JSON'
{"key":"verify-regression","kind":"test","objective":"验证本单的回归场景","paths":["src/main.mjs"]}
JSON
C delegations "$REPO" --issue "$ISSUE"
```

调查用 `investigate`，测试用 `test`。指定的 SHA 须可从原工单工作树或本单已确认承办的候选分支验证。严格白名单内可以进一步指定 `paths`。回读包含原 Run、主会话、受托范围、操作 ID、独立工作树与承办会话。收到 `pending-reconciliation` 时用原键和同一份委托重试，控制端沿该操作核对建树或首发回执。受托审查见[候选独立审查](#候选独立审查)。

制作独立候选时用 `kind: "candidate"` 并给定稳定的 `round`。尚无数量决定时，系统以原主会话身份在当前入口产生一个待答选择，默认项为「单候选（默认）」。主会话直聊时，主 Agent 把返回的选项呈现给用户。答复后用同一请求继续。已有明确用户消息时，带上原事件的 `decision: {count, sequence}` 并可附 `quote` 指出原消息中肯定选定的数量短语。控制端从用户自己写的分句识别本轮决定，略过 Markdown 引用和无关分句。遇到否定、列举或复杂条件而无法确定时，继续用结构化选项。每轮支持 1 或 2。

单候选沿 A 的委托办理。改选须引用新的明确用户事件，或用返回的 `nextChoiceKey` 发起新的选择问题并沿答复续办。

### 双候选轮次

维护者按仓库启用流程插件，默认停用。

```sh
npm run project -- flow-plugins enable dual-candidate --repository "$REPO"
```

选双后用原 `delegate` 请求继续。若返回 `extension-unavailable`，主 Agent 向用户说明当前阻塞，启用后沿原决定重试。用户明确改选单候选时，引用新决定办理。已有 A 的轮次改选双候选时，沿用 A 的操作键、工作树和回执，只补 B。两份候选采用同一工作树基准、目标和固定任务卡的验收条件。缺少任务卡验收条件或沿用早期版本发出的 A 时，共同验收目标取原委托的 `objective`。

已开始的轮次用原请求重试，停用开关只影响尚未开始的双候选轮次。派工返回 `status: "dual-candidate"` 和按 A、B 排序的 `dualCandidate.candidates`。已确认的派工沿原委托回读，`pending-reconciliation` 沿原操作核对，`not-dispatched` 表示计划已保存、对应委托尚未开始。原执行端恢复后可用同一请求接续。

```sh
C collect-reports "$REPO" --issue "$ISSUE"
C delegations "$REPO" --issue "$ISSUE"
```

在 `rounds[].dualCandidate` 回读共同基线、验收条件和每份候选的承办、状态、SHA 或产物、报告事件和未完成项。原报告正文可用 `worker-reports` 按操作 ID 和报告序号核对。主 Agent 确认 A 或 B 时提交交卷证据对应的完整 SHA。整合时先在原工作树提交 C，再提交来源 `C`，控制端保存 A、B 各自的原委托与证据引用。换版使用新选择键。

```sh
C delegate "$REPO" --issue "$ISSUE" <<'JSON'
{"kind":"candidate-selection","key":"select-c","round":"r1","sha":"<C 的完整 SHA>","source":"C"}
JSON
```

`candidate-selected` 的 `selected` 是原工单登记 Run 的选择回执。回读对应轮次也返回该回执。原主会话把所选提交纳入原工作树，沿既有候选标记回报。协枢按实际交卷的完整 SHA [自动派审](#候选独立审查)，发布和批准继续匹配该 SHA。

### 后台派工的 Orca 协调终端

使用 Orca 1.4.290 或更高版本时，后台控制端用事项级 `controller` 凭据读取 4330 的 `GET /v1/service`，并校验 `senderHealth.coordinatorHandle` 对应的专属发件终端仍连接且可写。首次启动控制服务时可设置 `XIESHU_ORCA_COORDINATOR_HANDLE=term_…` 指定另一个在线终端。指定的终端优先，Orca 前台聊天则可沿用当前会话身份。终端派发用 `run-create` 为每条委托创建独立 Run，回执核对和 Worker 收件都沿原 `run:<Run ID>` 办理。

没有待投递唤醒且发件状态为 `ready` 时，4330 每隔至少 15 秒重新核对专属终端。接口沿用最近一次确认的状态，最多保留 25 秒。单个线程的邮箱读取或一次目标会话查询挂起满 8 秒时，接口撤回句柄，直到完成新的核对。逐线程收件有进展时，8 秒从下一次邮箱读取重新计时。

受管控制服务即使启用 `XIESHU_MANUAL_CONTINUATION=1`，也会配置用于协调终端发现的事项凭据。若 v2 派审显示 `read-unavailable`，或 v1 派审及手动委托显示 `pending-reconciliation` 并提示协调终端不可用，先通过 `xieshu doctor` 核对 4330 的发件状态或检查显式指定的终端。终端恢复后，v2 沿原门禁继续，手动委托沿原 `key` 重试。派工仍处于预留时，可在替代终端上固定新 Run。派工回执不明时沿原 Run 核对。

### 派工查重的上游核对

AO 固定版本 `224d5f4d9ed2765825e65bb32df7b01fdf384a5d` 要求派工前查看当前承办情况。协枢将这条检查落实在本单登记中，在 Orca 写入前固定委托范围和操作 ID。并发派工、原建树回执丢失和 Worker 启动回执丢失的回归用例均只有一次 Orca 派发。同一 Issue 的主会话继续自行派工。AO 的项目协调者统一增派、项目级盘点与 AO 宿主命令依赖其项目边界，本单的跨 Issue 调配留待 [#106](https://github.com/wug7077-boop/xieshu-v2/issues/106)。[AO 协调者派工规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L247-L275) · [AO Worker 增援规则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/session_manager/prompt.go#L342-L350)

回归用例运行实际 SQLite、HTTP 与 Git，并模拟 Orca 的外部响应。工单登记集成试验还经过本地 Temporal 验证原 Run 收到派工请求、当前入口保存用户答复，以及双候选扩展缺席时的零委托。证据写入试验目录下的 `issue-delegation.json`。 [单笔委托验收](../../test/issue-delegation.test.mjs) · [工单登记试验](../../test/integration/issue-intake.mjs)

```sh
node --test test/issue-delegation.test.mjs
XIESHU_ISSUE_DELEGATION_TRIAL=1 TEMPORAL_CLI=/path/to/temporal \
  node test/integration/issue-intake.mjs /path/to/new-evidence-dir
```

双候选的隔离试验使用相同的 `delegateIssueWork` Activity、CLI 开关、HTTP 收件、SQLite 登记、Git 工作树和本地 Temporal。Orca 派发、Worker 报告、原主会话候选回报和 GitHub 响应使用替身。试验记录两轮的操作与证据，覆盖 B 回执丢失后的停用、控制端重启和重试，以及所选 C 经原交付进入检查阶段。原登记事件号、候选结果与来源在 `dual-candidate.json`，最终交付 SHA 与状态在同一目录的 `report.json`。

```sh
XIESHU_DUAL_CANDIDATE_TRIAL=1 TEMPORAL_CLI=/path/to/temporal \
  node test/integration/issue-intake.mjs /path/to/new-evidence-dir
```

## Worker 报告与主 Agent 核收

受托 Worker 沿原生派发提示的 `orchestration send` 参数投递。保留该提示里的 `--from`、`--task-id`、`--dispatch-id`，使用原委托的 `run:<Run ID>` 邮箱，设置 `--subject '协枢 Worker 报告'` 和 `--body-file -`。阶段进展用 `status`，需要输入可以用 `question`，受阻可以用 `escalation`。交卷沿用 `worker_done --outcome succeeded`。原生提示与 `ORCA_AGENT_SESSION_ID` 提供 Orca 会话身份，终端会话可从对应工作树的 `agent list` 核对。

```json
{
  "key": "verification-checkpoint-1",
  "delegationId": "<委托操作 ID>",
  "report": {
    "sessionId": "<Worker 的 Orca 会话 UUID>",
    "state": "checkpoint",
    "note": "已核对首组回归场景，剩余两项待验证。",
    "outputs": [{"kind":"artifact","reference":"<完整 SHA>:docs/report.md","label":"回归记录"}]
  }
}
```

四种状态分别是 `checkpoint`、`needs_input`、`stuck` 和 `done`，都须有说明。产物引用可选，支持 `artifact`、`pr_created` 和 `pr_reviewed`。请提供能在工作树退出后定位的引用，例如已保存的回执链接、完整提交加文件路径或 Git blob。候选 Worker 在最终答复的末行保留 `XIESHU_CANDIDATE <原工单任务 ID> <完整 SHA>`，并把同一行放入交卷 JSON 的顶层 `candidate`。同一报告以原 `key` 重投，内容变化使用新 `key`。

### 收件、回读和处置

原主会话的沟通 Hook 取件时会补收。控制端只读 Orca 原 Run 邮箱，核对 Run、Task、Dispatch、原派发的发送身份及本单会话，并在同一线程记录报告。已有委托缺少发送身份快照时，按原 Task 回读派发回执。普通 `worker_done` 邮件也可按原回执收件，成功记作 `done`，未完成记作 `stuck`，保留邮件说明及随附的 `reportPath`。收件后，任务对话显示四种状态、候选轮次角色、说明、出处及产物。Worker 报告与主 Agent 的核收各有事件。原业务流程继续核对候选、合并和部署回执。

4330 的自动收件跳过已退出项目。线程已有合入回执或终态快照与原交付 Run 绑定后，自动收件跳过候选委托。尚未收齐的审查、测试和调查委托立即补收一次。若未收得新报告，依次等待 15 秒、60 秒、5 分钟，之后每隔至少 30 分钟补收。收到新报告或待收委托有变化时重新开始计时。原主会话可随时用 `collect-reports` 回查原委托的邮箱。

```sh
C collect-reports "$REPO" --issue "$ISSUE" --message-id "$ORCA_MESSAGE_ID"
C worker-reports "$REPO" --issue "$ISSUE" --delegation "$DELEGATION_ID"
C receive-report "$REPO" --issue "$ISSUE" --sequence "$REPORT_SEQUENCE" --text '已核对产物，按原验收项继续验证'
```

补收回执的 `received` 是新增收件数，`duplicates` 是沿原件的重投数。精确邮件 ID 已收件时直接从登记库回执。当前 Orca 的只读 `inbox` 提供条数上限，未提供邮件 ID 查找及翻页。控制端从 200 条逐级请求至 3200 条。原端停在满窗、扩大读取失败或触及本地上限时，批量补收保留已核对的报告并返回 `incomplete`，精确补收尚未读到目标时返回 `worker-mail-incomplete`。原生接口暂不可达时可沿同一 ID 回查。记录保留在登记库，团队退出后仍可查询核收、产物及相关用户通知。

### 由原主 Agent 通知用户

阶段进展、待输入、受阻和单个候选交卷首先记入工单，由主 Agent 核实影响并决定是否需要联系用户。`notify-report` 将以下三种情况写入已有的用户沟通线程。请把 `--sequence` 指向相关报告。

| `reason` | `notice.json` 的其它字段 | 用户入口事件 |
| --- | --- | --- |
| `user-decision` | `question`，有候选项时附 `options` | 原主 Agent 的待答问题，答复沿同一请求记录 |
| `commitment-at-risk` | `commitment` 和 `impact` | 原主 Agent 说明哪项交付承诺受影响及具体影响 |
| `issue-ready` | `text` 和 `receipts`，回执含 `kind`（`merge` 或 `deployment`）和 `url` | 原主 Agent 核对整单的交付条件与业务回执后发出交付结果 |

```sh
C notify-report "$REPO" --issue "$ISSUE" --sequence "$REPORT_SEQUENCE" <<'JSON'
{"reason":"user-decision","question":"采用哪项验收口径？","options":["沿原口径复验","采用新增样例"]}
JSON
```

`notice.channel` 记录首次办理时的当前入口。工作台管控开启时，事件进入「任务对话」。主会话入口生效时，原主 Agent 将首次返回的问题或消息呈现在当前会话供用户办理。重试沿原报告和原因回读同一通知，整单交付在同一工单只记一次。需要把决定交回 Worker 时，主 Agent 沿对应报告的原生邮件办理。双候选扩展可用工单级 `reader` 凭据，分别按 A、B 的操作 ID 执行 `worker-reports --role reader --delegation <ID>`，以返回的事件 ID 和产物引用汇总。回读没有写入，轮次归集和恢复由 [#113](https://github.com/wug7077-boop/xieshu-v2/issues/113) 办理。

### AO 格式和隔离验证

本单适配 AO `224d5f4d9ed2765825e65bb32df7b01fdf384a5d` 的带状态报告与三种产物引用。协枢补充原委托和幂等键，按 Orca 会话与派发身份验证。实际 SQLite、HTTP 和会话 Hook 的隔离验收使用模拟原生邮箱，覆盖四种状态、三种产物、错单、错发送面板、错会话以及重复投递。A 已交卷、B 在验证时用户对话只有工单进展，三种通知均由原主会话另行办理。合并和部署链接使用模拟输入，回执与 Worker 交卷、主 Agent 核收可分别读取。另用 #110 留存的实际原生 `worker_done` 与派发回执做只读回放，补收只写隔离登记库。未启动 AO 宿主。 [报告与收件回归](../../test/issue-worker-report.test.mjs) · [AO 内容校验](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/domain/report.go#L191-L213) · [AO 报告结构](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/httpd/apispec/openapi.yaml#L22795-L22818)

## 候选独立审查

受管普通工单的交付会话用 `XIESHU_CANDIDATE` 交卷后，原登记 Run 按交卷的完整 SHA 按仓库设置派发独立审查 Agent。工作流收取原派发邮箱中经核对的完整结论，再发布这个 SHA。返工或整合产生新 SHA 时，沿同一工单重新审查。工作台在「等待独立审查」显示当前候选；暂停派审期间候选继续等待，恢复后自动接续。

在「流程插件」选中仓库，在「候选独立审查」选择审查 Agent（Claude、Codex 或 Antigravity），再从该 Agent 的 Orca 目录选择模型并保存。Claude 目录暂不可用时显示 Sonnet、Opus 和 Haiku。菜单始终提供 Orca 默认模型和自定义模型 ID，已保存的自定义 ID 会回显。Agent 和模型在每笔委托登记时固定，修改后用于新派审。也可用下列命令保存。

```sh
npm run project -- flow-plugins configure issue-review --repository owner/repo --agent claude --model sonnet
```

v1 的原主 Agent 也可用 `kind: "review"`、完整 `sha` 和验收目标提前申请完整审查。当前完整审查的 Agent、模型、思维强度、SHA、差异基准和授权范围都匹配时，自动派审沿用该委托。双候选比较时可用 `review.source` 记录选定 A、B 或整合 C 的依据。定向核对用 `review: {"mode":"focused"}`，结论供候选取舍参考。

```sh
C delegate "$REPO" --issue "$ISSUE" < review.json
C collect-reports "$REPO" --issue "$ISSUE"
C delegations "$REPO" --issue "$ISSUE"
C withdraw-delegation "$REPO" --issue "$ISSUE" --delegation "$DELEGATION_ID"
```

```json
{
  "key": "review-v1",
  "kind": "review",
  "sha": "<拟交付版本的 40 位 SHA>",
  "objective": "逐项核对 AC1、AC2 和主 Agent 的验收证据",
  "review": {"required": true, "source": "比较逐项证据后选定 A"}
}
```

手动委托省略选项时发起完整审查，也可用 `review.required: true` 记录明确约定的必审要求。暂停派审时手动入口返回 `review-disabled`，重启后沿原 `key` 继续。手动改选 SHA 时使用新 `key`，旧结论留在原委托，旧键重投返回 `review-superseded`。

Reviewer 在独立工作树固定 SHA，按委托简报读出从任务基准到候选的 Git 差异以及该版的调用者、保护条件和测试。缺陷定位在改动行，说明触发条件、实际影响、复现或调用链及反证核对结果。改动涉及对外用法、模块职责、插件边界或架构约束时，同时核对 `README.md`、`docs/how-to/`、`docs/reference/` 等活文档是否同步；`.scratch/` 与 `docs/history/` 是历史过程快照，不要求修改。可被保护排除的怀疑写进 `dismissed`，无发现时提交空 `findings` 和逐项 `checks`。这沿用 AO 固定版本的缺陷核对准则，协枢使用 Orca 原派发邮箱收回结论。 [AO Reviewer 准则](https://github.com/OrchestratorInc/agent-orchestrator/blob/224d5f4d9ed2765825e65bb32df7b01fdf384a5d/backend/internal/review/prompt.go#L98-L104)

Reviewer 用原派发身份向原 Run 邮箱发送 `worker_done --outcome succeeded --subject '协枢 Reviewer 结论' --body-file -`，正文格式见委托简报。控制端自动核收交付候选的结论。原主 Agent 可经 `delegations` 在对应委托的 `reviewReceipt` 读取 Reviewer 会话、原派发、所审 SHA、证据和发现。审查正文仅原主会话可回读。交付工作流收到同 SHA 的有效结论后继续发布，随后办理 CI 和维护者批准。

结论的每个文本字段都有上限：criterion 300 字符，result、evidence、path、trigger、impact、counterevidence、suspicion 各 1000 字符，checks 为 1 至 30 项，findings 和 dismissed 各 30 项以内。委托简报写明全部上限和压缩提示；超限时控制端返回 `invalid-review-text`，带字段名、上限与当前长度，批量收件的 `rejected` 也带同样信息。原派发已结束、`worker_done` 被上游拒发时，Reviewer 可用同一委托的 `status` 邮件（主题仍为「协枢 Reviewer 结论」）补交修正后的完整结论；控制端仍核对原 Run、Task、Dispatch 和会话，结论记在原委托上，不新建委托记录。

审查无法完成时，原主会话可撤回该审查委托：

```sh
C withdraw-delegation "$REPO" --issue "$ISSUE" --delegation "$DELEGATION_ID"
```

撤回把未完成的委托置为 `withdrawn` 并拒收该委托晚到的结论。交卷的 SHA 仍有效且派审已开启时，工作流自动发出新委托。如果原派发无法完成，先修正模型等配置，再撤回原委托。普通在途委托的重试继续核对原派发回执。

已有 PR 时，CI 和等待批准阶段继续核对该 PR 的当前候选 SHA。暂停派审时，当前必审候选进入待审并保留 PR 与 SHA。恢复后，原 Run 对同一 PR 复核 CI，再开放人工批准。

### 隔离验收

本仓历史样例的父版、缺陷版和修复版分别保留 1、0、1 条首轮答复。缺陷版在同一会话的两轮 Stop 倒序到达时只核对最后一条轮次收据，晚到的首轮 Stop 因轮次不一致而失去匹配。三版对同轮、同文重投均只存一条提问，原有查重可排除重复提问的怀疑。 [缺陷版定位](https://github.com/wug7077-boop/xieshu-v2/blob/ac5a659ac10949cef756349358bb14b88fc62bc4/src/control/communication-native-turn.mjs#L22-L41) · [修复版定位](https://github.com/wug7077-boop/xieshu-v2/blob/c724b43721799351be735d7aeb744f9816823686/src/control/communication-native-turn.mjs#L60)

```sh
node --test test/issue-delegation.test.mjs test/flow-plugins-host.test.mjs
XIESHU_ISSUE_REVIEW_TRIAL=1 TEMPORAL_CLI=/path/to/temporal \
  node test/integration/issue-intake.mjs /path/to/new-evidence-dir
```

试验运行实际工单登记、派工 Update、SQLite 收件和交付子 Workflow。Orca 和 GitHub 使用隔离夹具，Git 发布到临时 bare 仓库。试验核对两次交卷各自使用的模型、旧结论未放行新 SHA、新结论自动核收后仅发布一次，以及 CI 和待批准期间的暂停与恢复。在 `issue-review.json` 查看原委托、结论和待审原因，在 `delivery-history.json` 查看 PR 检查及审批事件。

## 工单主会话自动续办

在可信控制树启动任务 Worker 和沟通接口。受管项目用 `xieshu task <工单号>` 普通开工时，原派发回执确认后接入任务对话。控制端复用已绑定的主会话，或为新线程绑定原发起的本仓 Orca 结构化主会话并授予事项凭据。线程已绑定原主会话时，交付 Worker 不是该会话，不会获得沟通授权；开工提示不要求它访问任务对话，进展、阻塞和结果写进收尾报告，由原主会话或控制端转述。授权不可用时提示与错误只允许一次补核对，不连续重试。可核对的独立主会话在交付启动前自动登记候选完整 SHA 的只读核对及任务对话答复续办。没有可接续的独立主会话时，新线程仍可绑定获派发的会话，交付状态会注明续办未登记的原因。接入受阻时，从原登记的「等待接入任务对话」读原因，恢复后沿原命令和 Temporal 地址续办。

绑定的主 Agent 用 `communication message` 发送进展、阻塞和结果，用 `communication ask` 提出待答问题，并核对返回的事件序号。需要自定义普通工单计划时，首次开工用 `XIESHU_MANUAL_CONTINUATION=1 xieshu task <工单号>`，随后在原 Run 登记。已登记工单沿用原会话绑定和计划。只有协调职责的父单在同一仓库登记键上使用 `npm run task -- --coordinate <父单编号> <项目清单>`。新父单由 `issueCoordination` 等待续办计划，然后沿计划中指定的子 Run 回读结果。

操作端带 `XIESHU_OPERATOR_CREDENTIAL` 登记计划并回读。普通工单可按 `candidate`、`ci-passed` 或 `ci-failed` 登记对当前候选的工作。以下用法将独立验收放在 CI 通过后，任务对话仍可按同一入口触发答复续办。

```sh
npm run project -- communication continuation-register owner/repo --issue 81 <<'JSON'
{"steps":[{"id":"review","when":"ci-passed","next":"独立核对本 PR 的当前候选并记录结果"}],"replies":true}
JSON
npm run project -- communication continuation owner/repo --issue 81 --role operator
```

父单的每项计划填写 `when: "child-terminal"`、`childIssue`、原单 PR 交付的 `childRunId`、`phase`、`action` 及具体 `next`。终点可选 `merged`、`repair-budget-exhausted` 或 `reconciliation-required`。只读核对用 `action: "verify"`。部署用 `deployment`，后续开工用 `start-issue` 并填写 `targetIssue`。两者各需 `authorization: {"requestId":"<父单原选择请求 ID>","option":"<准确选项>"}`。操作端把明确针对该动作的原请求写入计划，答复匹配后才可接手，实际部署或开工仍在原授权入口办理。缺少这项授权的待办显示为待决定。计划按原 Run 固定，登记回执不明时提交同一计划核对。

`replies` 默认为 `true`。接入时尚未回答的请求和接入后提交的请求可被续办。只验证答复链路可以登记 `{"replies":true}`。工作台管控切换后仍回读已保存的同一答复。

主会话收到唤醒后，按邮件中的命令读 `continuation`，核对本单 Run、待办、原证据和等待原因。逐项用 `continuation-claim --item <待办 ID>` 认领。返回已认领时，按原 `operationKey` 查实际业务回执，再决定是否还有动作待办。处理答复时先按任务对话 `read`，用 `ack --sequence <原答复序号>` 确认已读。随后用 `message --operation-key <认领键> --text <实际结果或具体阻塞>` 回传，处理答复时加 `--reply-to <原答复序号>`。将返回的结果事件序号交给 `continuation-result --item <待办 ID> --operation-key <认领键> --sequence <结果事件序号> --outcome completed|blocked`。投递、认领与业务结果分开回读。

若已登记候选核对，首次发布进入待核对且 PR 创建未开始，交付 Run 的终态仍可触发这项待办。原主会话按回读到的完整 SHA 和原 Run 只读核对实际阻塞，以 `blocked` 登记结果。操作端也可明确结项。

操作端可用 `continuation-mode --mode paused|active|closed` 办理暂停、恢复、结项。会话不可达时保留原绑定，恢复可核对的同一 Orca 会话后继续观察。Worker 重启时沿原命令、项目登记库和 Temporal 地址恢复。投递回执不明时保持原唤醒键供核对，原会话恢复后可沿该待办人工认领。工作台关闭时，已保存的答复仍由 Worker 处理。 [职责及边界](../reference/architecture.md#工单主会话自动续办)


### 受管项目的 v2 工单

从 5.3 起，新开工的受管普通单 PR 工单默认使用 v2。首次开工时设置 `XIESHU_DELIVERY_ENGINE=v1` 可使用旧交付流程。已登记的工单沿原引擎续办。[默认引擎与回退](../reference/architecture.md#53-受管工单默认交付引擎)

v2 的续办待办由原交付 Run 的跃迁生成。用同一套 `continuation`、`continuation-claim` 和 `continuation-result` 命令读取、认领和回传。认领后用原认领键发送结果消息，随后传回该消息的实际序号。网络中断时以相同参数重发。若原 Run 已拒绝某条命令，修正结果序号后用新的 `--command-key` 提交，`--operation-key` 仍传原认领键。

4330 停机时交付 Run 继续写本地登记库。恢复后 4330 依序投影已保存的跃迁和唤醒。原 Run 取消后，同键重试回读已保存的回执或终态裁决。操作端可用原开工回执的 `registration` 查询 Workflow 状态和 `publishedSequence`。[原 Run 裁决](../reference/architecture.md#52-版本隔离与原-run-裁决)

## 主 Agent 停靠与异常报告

开工后的原主会话在 Stop 时回读本地推进态。有待办时，本轮继续并看到事件序号、待办 ID 和办理命令。例如用 `communication ack` 确认实际回读、用 `receive-report` 核收原报告、用 `continuation-claim` 领办，或沿原认领键登记结果。已有续办登记的线程也执行这一检查。等用户答复、审批、定稿、合并批准，或等 Worker、独立审查、调查、CI 时，会话可以停靠。空闲和已结束的事项也会放行。

Antigravity 主会话只剩等 Worker 或独立审查的回信时，在最终回复中写明等待对象并结束本轮。回信到得早会排在输入框上方，回合正常结束后由 Orca 送入下一轮；会话已空闲时由回信直接唤醒。受管通信 Hook 在 `schedule` 执行前核对本会话绑定工单的推进态。直接委托和调查按登记的等待对象核对；交付阶段还要求有效快照显示原续办处于 `active`。命中时拒绝这次工具调用，提示结束本轮。只等 CI、续办已暂停、会话未绑定或控制端不可达时放行。

原主会话确实需要用户解除阻塞时，可以用绑定的事项发出申报。阻塞原因会出现在任务对话和线程头部。用户下一次留言或答复后自动恢复推进。操作员另用 `continuation-mode` 控制原 Run 的异步续办。

```sh
npm run project -- communication pause owner/repo --issue 81 --reason '等待用户提供验收环境'
npm run project -- communication show owner/repo --issue 81 --after 0
```

两次不同待办指纹被阻断后，若第三次 Stop 仍有待办，退出前会在 4330 保存一条异常停止报告。同一回合由本 Hook 拉起且持续无推进时也有两次阻断的上限。运行时发来的 SessionEnd、Interrupt 或 StopFailure 若仍有待办，会直接保存报告。工作台的异常卡会保留未办项、阶段、停止原因和最近已回传摘要。处理原待办或申报阻塞后，历史卡仍可回读，线程显示当前状态。停止报告按原操作键核对回执。原生运行时未发出任何钩子事件时，Hook 缺少当时的退出证据。

| 旧机制 | 处置 |
| --- | --- |
| 续办登记后 Stop 让位（#117 AC5） | 已删除。`continuationManaged` 供接手时回读指引，Stop 由推进态守门。 |
| `native_stop_wakes` 和 `claimWake(eventId)` | 新安装只创建推进阻断表，已删除旧表的创建和写入。旧 SQLite 库原表原样保留，可以直接升级。 |
| `delivery.pending.at(-1)` 与 `crossEntry` 的 Stop 文案 | 已删除。纠偏命令由推进态的待办类型、序号和原业务键生成。 |

安装或更新 Hook 用 `communication install-hooks <工作树>`。可在独立登记库中通过 `test/communication-http.test.mjs` 回读实际 Stop、暂停和异常回执，观察任务对话页的头部与时间线，另用 `test/integration/issue-continuation.mjs` 从固定工单 Run 启动原 Worker 核对续办。 [控制端与状态投影](../reference/architecture.md#主-agent-的合法交接点)

## 观察者核对

在「观察者情报」选择已绑定原主会话的仓库与 Issue，保存 Orca 返回的类型。原主会话可从工单工作树或同仓主树承接。一次性核对用本机的 Codex 或 Claude 登录运行，只输入本单任务卡或草稿、未结事项和原业务回执。页面在 4328 的 `/xieshu/observer/`，单独启动用 `npm run workbench -- --profile observer`。工作台与 `communication serve` 使用同一 `XIESHU_COMMUNICATION_API` 和已有工作台凭据。

可先在「Agent 配置」为 `observer` 角色设定仓级或全局默认值。没有事项覆盖时，可在页面以「继承配置」启用观察者。也可通过 `PUT /v1/threads/<事项 ID>/observer/config` 发送 `{"enabled":true}` 以当前配置启用。提供 `agentId`、`model` 或 `effort` 会保存事项级执行配置。停用时提交 `{"enabled":false}`，保留已有选择。控制端在每次核对登记时固定本次的 Agent、模型与强度。 [Agent 配置](../../README.md#agent-配置)

- 原主会话中断后，在 Orca 恢复该会话。现有沟通 Hook 收到 `SessionStart` 的 `source=resume` 时登记核对，给原主会话回读命令。用 `communication observations <owner/repo> --issue <编号>` 查看结论、未结事项和原回执。
- 原主会话通过 `deliver` 准备发送整单报告时，若已启用观察者，会收到 `observer-review` 和核对 ID。沿同一命令或 `observations` 回读。确认要发送时，对原消息沿用同一操作键，加 `--observer-receipt <核对 ID>`。检查仍在进行时返回原核对。补到新回执时，按更新后的拟交付报告重新准备。已有 Worker 报告的 `notify-report` 也在 `issue-ready` 时走这一步，确认时沿用原报告序号和正文。
- 枚举失败或所选类型不可用时，记录失败来源和可回读的本单证据。主 Agent 读回后决定是否继续。页面里的「停用」保留选择和历史，之后可以直接沿既有入口交付。

现场复测可在独立 `XIESHU_PROJECT_STATE` 登记库和 `XIESHU_COMMUNICATION_HOME` 凭据目录启动控制端，给工作台和同一 Orca 工单的原主会话分别授权。选择一张从未派 Worker 的 Issue，在草稿已定条目写明部署完成才算交付。保存 Codex 后关闭页面，恢复原会话并回读。切换到 Claude，再关闭页面，准备一条只有合并回执的整单交付。

```sh
C observations "$REPO" --issue "$ISSUE"
C deliver "$REPO" --issue "$ISSUE" --operation-key observer-verify --text "准备报告整单交付" \
  --receipt "merge:$MERGE_RECEIPT_URL"
C observations "$REPO" --issue "$ISSUE"
```

核对实际承办类型、合并证据与待核的部署回执。页面历史保留前一轮 Codex 的承办回执。再停用观察者，确认普通办理可继续。准备阶段保留原用户读点和业务回执。

## 回读与排障

```sh
npm run project -- communication show <owner/repo> --issue <工单编号>              # 线程、事件、请求状态与引用的原记录
npm run project -- communication show <owner/repo> --issue <工单编号> --after <游标>  # 只取游标之后的事件和仍在待答的请求
```

| 返回 | 原因与处理 |
|---|---|
| `control-end-unavailable`（503） | 控制端未启动或地址不对。在可信控制树运行 `communication serve`，核对 `XIESHU_COMMUNICATION_API` |
| `repository-not-registered`（403） | 仓库未登记或已退出，先完成项目接入 |
| `thread-not-found`（404） | 事项尚未绑定任务主会话，先执行第 2 步 |
| `thread-bound`、`session-bound`（409） | 绑定冲突。响应里带已有线程，核对归属后再决定是否改绑 |
| `wrong-session`（403） | 当前会话不是该事项绑定的任务主 Agent。带会话身份的读取、提问、撤回、发消息和确认已读只属于绑定的会话 |
| `scope-denied`（403） | 机器身份缺少该仓库、事项或操作的授权，核对凭据所属角色、范围和绑定的主会话 |
| `role-required`（403） | 操作需要对应机器角色。检查控制端授权和原生会话 UUID |
| `channel-changed`（409） | 提交来自本事项当前不受理的入口：全局管控已切换，或工单尚未定稿确认、开工接入而仍由原会话受理。按提示改到当前入口 |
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
| `review-conclusion-required`（422） | 审查交卷须是带原委托和候选 SHA 的结构化结论；原派发结束后可用同一委托的 `status` 补交 |
| `review-conclusion-recorded`（409） | 原审查委托已有结论，不能再撤回或改交另一版；沿原回执核对 |
| `delegation-action-unsupported`（422） | 撤回只用于审查委托；其他委托沿原派发办理 |
| `delegation-not-found`（404） | 该委托不属于本单当前主 Run，回读 `delegations` 核对委托 ID |

**重试。** 每次写入带操作键（命令行缺省生成）。回执不明时沿用原操作键重试：内容一致取回原回执并标记 `duplicate`，内容冲突由控制端拒绝。页面在提交结果不明时保留原操作键，同一内容再次提交不会重复记录。

**恢复唤醒。** 运行 `xieshu doctor` 查看 4330 的发件身份巡检。出现 `sender-unavailable` 时恢复 4330 的专属 Orca 发件终端；`session-unavailable` 时核对绑定的原会话；`session-busy` 表示等待其空闲。此前延后的请求沿原操作键续投。

**认领超时。** 打开任务对话的告警，核对送达时间及待办，在原主会话用 `communication read` 回读。4330 的默认认领时限为 300 秒，可用环境变量 `XIESHU_WAKE_CLAIM_TIMEOUT_MS` 指定正整数毫秒。已送达的邮件超过时限仍未认领，会出现「手动重发一次」按钮。同封邮件里的待办各按自己的时限告警。告警中的首项已读后，仍可用该告警的原键补发其余未认领项。补发时，网关将同一告警的剩余待办合成一封邮件。各项从本次送达时间起按各自的认领时限重新计时。显式补发也可用下面的操作端命令。回执不明时沿同一操作键再查，已认领的待办沿原业务回执交接。

```sh
npm run project -- communication re-nudge <owner/repo> --issue <编号> --wake-key <原唤醒键> --operation-key <本次补发键>
```


## 接口一览

各入口使用 `/v1`。写入使用 JSON，正文上限 64 KiB。控制端按机器 Bearer 凭据查找角色与仓库、事项范围；Agent 还须提交与登记相符的 `x-xieshu-session`。主会话代录用户输入时指定 `x-xieshu-entry: main-agent`。服务信息、列表、线程和读点均按接入身份核对。工作台代理从私有文件取机器凭据，浏览器只向同源工作台提交。

| 能力 | 请求 |
|---|---|
| 服务与当前入口 | `GET /service` |
| 列出事项对话 | `GET /threads?repository=<owner/repo>` 或 `GET /threads?session=<会话 ID>` |
| 绑定 | `POST /threads`，正文 `{repository, issue 或 task, session}` |
| 提交工单草稿并沿授权绑定 | `POST /issue-drafts`，正文 `{repository, issue, operationKey, expectedVersion, draft, replyTo?}` |
| 线程全貌 | `GET /threads/{thread}`。`channel` 是全局管控，`entry` 是本事项入口；`events` 含调查的预览、批准、派发与结果事件，`investigations` 给出每张审批卡的当前状态和回执序号 |
| 按游标补读 | `GET /threads/{thread}/events?after=<游标>`，同时返回当前入口和 `driveState` |
| 读取 Stop 所需事实 | 原主会话用 `GET /active-thread` 取当前绑定线程、待办及 `driveState` |
| 申报与汇报停止 | 原主会话用 `POST /threads/{thread}/pause` 传 `{operationKey, reason}`。Hook 用 `POST /threads/{thread}/agent-stops` 传 `{operationKey, fingerprint, reason}`，控制端按当前投影写入报告 |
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
| 批准调查 | 工作台用 `POST /threads/{thread}/investigation-approvals` 提交 `{decisionId, revision}`。控制端返回批准回执和当前派发状态。绑定会话在后台领取，工作台自动显示后续回执 |
| 确认已读 | `PUT /threads/{thread}/read-position`，正文 `{sequence}` |

控制端只监听本机回环地址，并拒绝带 `Origin` 或改写 `Host` 的请求：浏览器只能经工作台页面的同源代理接入，代理一律按工作台的用户入口转发，不转交任务主会话的身份。宿主与控制端各自持有其机器权限。

## 边界

- 首版只记录启用后已绑定事项的新增可见沟通。未绑定事项的原生对话采集、历史回填、空闲会话自动唤醒和项目级协调另行评估。
- 工具日志、隐藏推理和凭据不进入沟通记录。用户在普通消息里写「同意」不构成批准。
- 同一主版本内保持既有读写语义；改变语义时使用新的主版本。
