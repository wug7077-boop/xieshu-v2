# 任务对话 · 操作指南

本页回答：怎样让一张工单或一个独立任务的任务主 Agent 与用户在同一条对话里往返——启动控制端、绑定主会话、在工作台与主会话并行收发、恢复后读回，以及怎样分辨「答复已保存」「任务主 Agent 已读」「已回传结果」。接口与装配见[任务对话插件](../reference/dsh-plugins-catalog.md#任务对话)，边界取舍见[交付流程与三层协作边界](../reference/architecture-delivery-flow.md#三层怎样协作)。

| 延伸主题 | 专题文档 |
|---|---|
| 普通工单委托、后台协调终端、Worker 报告核收、候选独立审查、自动续办、停靠与观察者核对 | [委托、审查、自动续办与观察者指南](operator-communication-delegation.md) |
| 独立外部 IM 连接器部署与签名协议、错误码与唤醒恢复排障、4330 `/v1` 接口一览 | [外部 IM 连接器、排障与接口参考](operator-communication-operations.md) |

## 三个位置各自负责什么

| 位置 | 入口 | 负责什么 |
|---|---|---|
| 控制端沟通接口 | `npm run project -- communication serve`，独立进程，默认 `http://127.0.0.1:4330` | 按事项保存事件序列，核对绑定、凭据与操作键，供各入口按游标补读。它与工作台宿主各自运行，宿主停用不影响它 |
| 任务主会话 | 会话 Hook（[`bin/communication-hook.mjs`](../../bin/communication-hook.mjs)）和 `communication` 命令行 | 提交工单草稿、发消息、提出或撤回待答问题、读回答复和交付 |
| 用户 | 工作台「任务对话」页、「项目接入」页与原主会话 | 在任一端查看进展、留言、答复待答问题和批准已绑定的调查，定稿前也可办理；工单定稿（E）可在「项目接入」页「工单定稿」区或原主会话办理；受管单 PR 待合并批准或待审查裁决时可在工作台「任务对话」页直接办理合并批准与按风险放行 |

一个事项一条对话（下称线程）。Issue 与它启动的交付任务共用一条线程，独立任务按任务 ID 各自绑定。每条线程只绑定一个任务主会话，一个任务主会话同一时间只承接一个事项的用户对话。普通消息与答复只形成沟通事实，用户在普通留言里写「同意」不构成批准；对话里可以引用已经形成的决定。调查审批（见[调查审批卡](#调查审批卡)）与受管单 PR 合并批准、审查停损风险放行（仅工作台或显式授权 `merge-approval` / `review-risk-acceptance` 的来源，不得经主会话代录）可在对话的专属操作入口办理。

从线程绑定起，工作台与原主会话共享 4330 的事件序列。一个入口提交后，另一端下次回读即可看到结果。工作台页面为每笔未决留言/草稿提议、答复、催办与待批准调查各自独立保留操作键、载荷与原受权主体标识（不含机器凭据）：回执不明（断连、408、5xx 或无效回执）时保留待核对状态、优先从受权投影核对确认，不自动重发也不换键重投；显式重试仅允许同主体、同事项、同键同载荷并由服务端原子校验预期主体；页面保留 3 秒刷新，同视图在途请求跳过、连点手动或恢复可见最多合并补刷一次，切仓/切事项/写后回读隔离旧快照与迟到回调。详见[多端并行与同步闭合](#多端并行与同步闭合)。

事项达到可核实的终态且无待答请求时，原主会话可以承接下一单。V2 原 Run 的取消、终止、失败或超时以登记库中的终态跃迁为准。登记库的 `released_at` 标记保留在旧线程上，部分唯一索引只约束在用的会话绑定。工作台仍可按事项查看历史和调查详情，新增留言、答复、草稿、请求和调查批准返回 `409 thread-released`。原主会话补录交付结果时，在 `--receipt` 中用 `merge:` 前缀指定本仓 GitHub 的合并提交链接。链接的完整 SHA 须与控制端为本事项记录的 `mergeSha` 一致。释放后新增的部署链接或不匹配的回执也返回 `409 thread-released`。已受理的同键重试返回原回执。

Linux 上执行 `xieshu task <工单号>` 时，JSON 回执中的 `starterContinuation` 显示冻结的 `starterSessionId`。`status` 为 `eligible` 表示该会话在检查时可承接，`occupied` 给出占位的 `occupiedByThreadId`，`missing` 表示缺少已冻结的发起会话。有冻结发起会话的工单若已为交付会话预留或绑定其他主会话，回执仍为 `occupied`，`occupiedByThreadId` 指向目标工单的线程。后两种状态的 `reason` 也会输出到 stderr。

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

   在 `user-codex-hook-trust.records` 查看各事件的状态。首次安装或从旧版迁移后，若显示 `untrusted`、`modified` 或 `disabled`，打开 Codex 的 `/hooks`，核对受管命令、启用并允许对应条目，再运行 `status --user`。以后从新发布目录重跑安装，固定的 `~/.local/bin/xieshu-hook` 会转到新版本。Codex 的授权记录由 Codex 保存。[Codex Hook 授权](https://developers.openai.com/codex/hooks/)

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

   使用「容器配置」中的平台偏好时，在同一个操作端另执行 `C grant global --role workbench`。该命令把全局配置权限加到宿主已使用的凭据。项目和容器配置仍按目标仓库授权。仅需管理仓级配置时，沿用上面的仓级命令即可。[容器配置宿主](../reference/dsh-plugins-catalog.md#容器配置)

   如果需要从调查审批卡回读整版草稿，使用主工作台 `npm run workbench` 或 `--profile observe`。两者均装配 `@xieshu-v2/investigations`，独立的 `communication` profile 显示审批卡本身。

   项目暂停、容器配置、Agent 配置及路径白名单的页面写入也使用同一份工作台凭据。让工作台的查询命令和 4330 使用同一个 `XIESHU_PROJECT_STATE`。[写入路由与回执](../reference/dsh-plugins.md#工作台普通配置写入)

   在操作端获得原 Orca 主会话的实际 UUID 后，将其赋给 `SESSION`。沿现有授权把 Agent 授到这个仓库、Issue 和会话。结构化聊天使用运行时 ORCA_AGENT_SESSION_ID。原生 TUI 使用运行时 ORCA_TERMINAL_HANDLE 和 ORCA_WORKTREE_ID，沿 terminal show 的工作树、tabId、leafId 与 agent list 返回的同树终端 paneKey 唯一匹配。Hook 和 CLI 每次重新核对，匹配缺失或冲突时停止办理。CLI 的 `--session` 仅供操作员办理绑定和授权。

   ```sh
   C grant "$REPO" --role agent --issue "$ISSUE" --session "$SESSION"
   ```

   原主 Agent 与用户议定方向后，在原会话提交草稿。控制端在同一事务中绑定 Issue 与该会话并保存首版，用户无需另行确认。提交前的逐轮讨论留在原会话。首版提交后，用户即可在工作台和原主会话留言、答复和批准调查，无需等到 E 定稿。下例的草稿可另附 `context`、`boundaries`、`examples`，条目 ID 可跨版本沿用。提交时的 `expectedVersion` 首次为 `null`，修订填已读到的当前版本。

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

   只读验收的独立会话由工单启动流程接入。沿启动简报或超时卡给出的命令回读原实例，`--container` 和 `--instance` 也可分别写作 `--container-id` 和 `--instance-id`。同一 Issue 有多个实例时，「任务对话」与「观察者情报」均按线程选择和回读。[只读验收入口](delivery-cli.md#只读验收)

3. **用户留言或提议修改。** 绑定后即可在 4328 的「任务对话」选择仓库和 Issue，或直接在原会话留言。页面从已提交的草稿展示版本、已定事项和未决问题。可在最新草稿的条目点「提议修改」，留言会带原草稿事件序号及条目 ID。也可以在原会话说明要改的内容。原主 Agent 改完可用 `submit-draft` 提交新版，并在 JSON 中以 `replyTo` 填原用户消息或答复的事件序号。页面和原会话均可沿该序号回读修改依据。

4. **主会话读回并确认。** SessionStart 和 UserPromptSubmit 读回未读事件。Stop 在有未处理沟通时可发起一次续接。确认前中断，下一次运行仍会取回同一条答复。原主会话实际收到后按注入指引执行：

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

6. **用户在工作台答复。** 在「任务对话」的请求卡里选择或填写后提交。提交成功只表示**答复已保存**，卡片状态随后依次变为「任务主 Agent 已读」「已回传结果」。

7. **或在主会话答复。** UserPromptSubmit 记录用户的可见消息。答复唯一匹配某个待答选择题的完整选项时直接记录到原请求。自由文本由主 Agent 核对实际意图并关联原请求，随后对收到的序号执行 ack。轮次收据记录的入账线程与当前事项一致时，Stop 沿本轮已受理的用户输入归档可见回复。会话凭据目录内的私有轮次收据保存来源、操作键、入账线程与事件序号。Orca 邮件、收件通知、派工信封及其产生的原生回复跳过归档。例行业务唤起原主会话时，适配器仍投递可信线程里此前已保存的用户事件，直到该会话显式确认。不同真实轮次的同文留言与回复分别归档。

   直接回复选项时，若问题固定的定稿或调查预览已失效，主会话当轮会看到请求关闭的原因、答复未受理的提示以及其他未读消息和待答问题。同轮重试不会把旧选项记成留言，也不会替新问题作答。

   归档遇到异常时，主会话保留已取回的未读消息、待答和办理指引。若归档前核对失败，提示输入尚未提交。服务恢复后，原线程同一轮的 Hook 可重试，按首次匹配的留言或原题最多提交一次。若控制端因输入超过 20,000 字符等原因拒绝归档，主会话会显示拒绝原因。

   若提交超时，回执可能晚到。重复触发 Hook 只沿原线程、轮次和操作键回读，不重发。Stop 核实原输入已入账且仍属于当前事项后，才把可见回复关联到该事件。

   ```sh
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --text <用户的答复>
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --option <选项>
   ```

   **交错轮次的可见边界。** 同一原生会话里，Stop 的轮次 ID 必须唯一对应一条输入。入账线程仍是当前事项时，用户回复关联原输入的事件序号，随后到达的协调邮件不改变归档归属。主会话承接新事项后，旧轮次的回复仅保留在原生会话内。升级前已入账、缺少 `received_thread_id` 的在途轮次，Stop 在当前事项核对入账序号、原生输入操作键以及原会话身份，共同匹配时补记线程再归档。缺少匹配收据时，回复只保留在原生会话内。轮次 ID 冲突、或缺少 ID 的真人输入与邮件交错时，只要原事项仍活跃，主 Agent 可用下方命令回传结论，用户无需重述。内部回复和无法区分收件人的混合文本不会自动入账。没有 ID 的独立回合照常归档。出现过交错后，Claude 后续独立回合可凭本轮转录起点、原生父消息链及可见答复恢复自动归档；证据缺失时沿用显式回传。

8. **回传结果并交付。** 主会话处理完后关联那条答复回复。回复里可用 `--reference <种类:ID>` 带上原批准决定。整单交付前，原主 Agent 用 `show` 和 `read` 核清仍在待答的问题和未读的用户沟通，核对已完成的业务回执后用 `deliver` 发送结果。事项活跃时，涉及合并可引用「真实交付」对应 Run 的合并回执，涉及部署可引用该目标环境的发布记录。线程释放后用控制端已记录的合并提交链接补录。每条链接都可从同一 Issue 的交付结果打开。

   ```sh
   npm run project -- communication message <owner/repo> --issue <工单编号> --reply-to <所答复事件的序号> --text <结果>
   C deliver "$REPO" --issue "$ISSUE" --operation-key delivery-1 --text "已完成并核对交付结果" --receipt "merge:$MERGE_RECEIPT_URL"
   ```

9. **撤回或替换问题（按需）。** 撤回、替换与目标失效都会留下原因，供回看：

   ```sh
   npm run project -- communication close <owner/repo> --issue <工单编号> --request <请求 ID> --reason withdrawn --detail <说明>
   npm run project -- communication close <owner/repo> --issue <工单编号> --request <请求 ID> --reason replaced --replacement <新请求 ID>
   ```

## 怎样读状态

页面上每个请求和答复都带当前状态，含义如下。

| 状态 | 含义 |
|---|---|
| 待答复 | 请求仍在等待用户 |
| 答复已保存 | 控制端已受理答复，任务主 Agent 还没有读到 |
| 任务主 Agent 已读 | 绑定的原会话明确确认读到这条答复；看板或投递回执不能代写 |
| 已回传结果 | 主 Agent 关联这条答复回复了处理结果，回复里可附原决定的引用 |
| 已关闭 | 请求被撤回、替换，或固定的正式记录失效；原因随请求保留 |

左栏按最近活跃倒序排列，最近有新事件的事项排在最前；同一时刻沿事件序号降序、线程 ID 升序稳定排序。「N 条待主 Agent 读取」是尚未被原会话确认读到的用户沟通数。事件头部的序号是线程内游标。

交付全过程的关键里程碑写入任务对话时间线：已发现候选进入门禁评估、PR 已就绪正在检查 CI、候选已打回等待返修、需同步最新主线、审查停损等待人工裁决、等待人工合并批准、已合入主线，以及交付已取消、交付已结项和交付执行失败。门禁评估、CI 检查、返修与同步主线只写时间线，不唤醒主 Agent；等待人工批准、审查停损裁决、合入和终态只在确认线程绑定独立主协调会话时唤醒一次，线程绑定交付执行会话本人或无法确认分离时仅保留时间线记录。卡片可打开 PR、查看完整候选 SHA 与合并提交。

交付等待人工合并批准时，左栏显示「待合并批准」。选中事项后，头部提示条显示 PR 编号链接、完整候选 SHA 与「真实交付」链接；具备 `pr-merge` 能力且调用方获授合并批准权限时，线程操作区渲染目标 PR、完整候选 SHA 核对信息、「批准合并」按钮与回执状态。点击后，4330 回读原 `deliveryCoreV2` Run 实况核对阶段与候选、原子写入与 CLI 格式一致的 `approval.json`，并以确定性 `updateId` 向原 Run 发送 `approve` Update（回执不明时再次点击沿用同一 `decisionId` 和操作键重试，不会重复批准；4330 重启也会按原 `updateId` 恢复回执）。也可继续在命令行按[单 PR 交付流程](delivery-cli.md#查看与批准单-pr-交付)办理批准；两入口对同一候选互斥，已有其他决定的批准时返回 409 且保留既有原件。

候选触发审查停损并等待维护者裁决时，左栏显示「待审查裁决」，头部提示条显示完整候选 SHA 与待裁决原因；具备 `pr-merge` 能力且调用方获授 `review-risk-acceptance` 权限时，线程操作区渲染完整候选 SHA 核对信息、风险接受理由输入框、「按风险放行」按钮与回执状态。点击后，4330 沿用 `validateReviewRiskAcceptance` 校验理由与 SHA、回读原 `deliveryCoreV2` Run 实况确认处于 `awaiting-review-risk-decision` 且熔断候选匹配，并以确定性 `updateId` 发送 `acceptReviewRisk` Update（回执不明时再次点击沿用同一 `decisionId`、操作键与原理由重试，不会重复放行；4330 重启也会按原 `updateId` 恢复回执）。也可继续在命令行按[单 PR 交付流程](delivery-cli.md#查看与批准单-pr-交付)办理放行。

## 多端并行与同步闭合

服务状态、线程全貌、按游标补读、停止检查和决定回读中的 `channel` 与 `entry` 均为 `parallel`。写入事件仍记录实际的 `actor.entry`（`workbench` 或 `main-agent`）或外部来源的 `principal`。容器配置只读显示「多端并行（工作台 + 主会话）」。旧库的 `interaction.operatorChannel` 可以保留 `workbench` 或 `main-agent`，均按 `parallel` 运行，无需迁移。工作台宿主停用时，只要控制端仍在运行，主会话仍能收发。

- 4330 在写事务内核对请求。一个 `requestId` 只接受首份有效答复。其他提交返回 409 `request-not-open`，刷新即可查看原结果。同一主体用原操作键和相同内容重试可取回原回执。
- 主会话 Hook 展示未读沟通、全部待答请求、答复命令和工作台链接。工作台可见时每 3 秒刷新。已批准的调查展示首次批准来源，派发进度沿原决定更新。
- 交付通知和待裁决提醒在两端共用同一事项。主会话按当前阶段提示调查审批、审查停损裁决或合并批准，进入下一阶段后旧提醒随之消失。合并批准仍须核对仓库、PR 和完整候选 SHA，普通留言不能替代批准。

### 工单的事项入口

E 工单定稿既可在工作台办理，也可在原主会话通过 CLI 办理：

- **工作台办理**：维护者可在「项目接入」页（`/xieshu/projects/`）的「工单定稿」区审阅 `ready` 预览后直接点击批准。请求经 4330 `POST /v1/projects/issue-approval` 现拉核对当前版本并持久化定稿决定（记录 `{type: "workbench", actorScope}` 批准人），同时按 `issueTaskId` 显式写入对应已绑定线程的 `thread.finalization`，使主会话 `driveState` 离开「等待 E 工单定稿」（不依赖宿主 `ORCA_*` 会话变量，不影响其他线程；工单尚未绑定任务对话时仅记录定稿决定）。同 `operationKey` 同载荷重试回放原回执，详见[预览和切换工单准入](project-onboarding.md#预览和切换工单准入)。
- **原会话 CLI 办理**：原主 Agent 用 `issue-preview` 回读整版，用户在本会话确认后运行：

```sh
npm run project -- issue-preview <owner/repo> <Issue 编号>
npm run project -- issue-approve <owner/repo> <Issue 编号> <审阅的预览版本> <决定 ID>
```

已安装启动器时用 `xieshu issue-preview <工单号>` 和 `xieshu issue-approve <工单号> <预览版本> <决定 ID>`。识别出原会话时，命令核对这份回执属于本事项、是当前生效的决定、与审阅的预览版本一致，且线程绑定的是本会话；通过后记下确认，返回 `conversation`：

```json
{"threadId": "<线程 ID>", "entry": "parallel", "workbench": "http://127.0.0.1:4328/xieshu/communication/?repository=<owner/repo>&thread=<线程 ID>"}
```

`workbench` 是直达该事项的「任务对话」链接，原会话把它交给用户，用户可继续在任一端留言和答复，回复仍由原会话读回、确认已读并回传结果。识别不出原会话的命令行批准照常定稿，不涉及任务对话，输出里没有 `conversation`。

回执已被取代、审阅版本不符或属于其他事项时，不记本次定稿确认。回执不明时沿原决定 ID 重试，取回首次确认时间。定稿确认不改变入口。

## 调查审批卡

主题已关联对话时，需求澄清的 `preview` 在所属任务的对话里生成一张审批卡（见[需求澄清指南](requirement-clarification.md#ab预览批准与派发)）。当前任务主会话已绑定的对话就是所属对话；独立调查可在 `preview.json` 用 `thread` 指定本仓库已绑定的其他对话。主题尚未关联对话的调查没有审批卡：`preview` 返回 `approvalChannel: "main-agent"`，由主 Agent 在当前会话回读整版、用户确认后记录并派发，不需要先绑定对话。

- 卡上列出调查目标、允许范围、待查问题、目标工作树、代码基准、决定 ID、预览版本和固定草稿。「调查详情」链接随 `@xieshu-v2/investigations` 装配，打开后可只读回看该决定的整版草稿。若独立的 `communication` profile 中没有链接，用主工作台重新打开原对话。核对后点「批准调查」提交。
- 预览返回 `approvalChannel: "parallel"`，也可在原主会话回读整版并明确批准。控制端核对凭据、对话与决定的绑定和当前预览，按调查业务入口的校验同时登记批准、绑定会话的待办和操作键。沟通服务自动唤醒原会话，由它在调查预览固定的原生 Run 中派发。批准、等待绑定会话、派发待核对、已派发和调查结果都作为回执事件关联到原审批卡；后续问题引用该决定时也回到这张卡，用户在同一条对话里答复。
- 双击、刷新或回执不明后再次点击都沿同一决定和对话办理，最多批准一次、派发一次。派发待核对时卡上出现「核对派发状态」。主 Agent 也可沿原决定运行 `clarification status`。调查详情页在可见时自动回读派发进度和调查记录，只展示结果。旧事件由另一端补录时，审批卡和主会话通知以首次批准来源为准，时间线保留记录人。旧事件缺少来源时沿用记录人。
- 若独立调查已在主会话批准，随后才绑定对话，请在原会话用相同的决定 ID 和已固定的 Run 重新预览。卡片沿用最初的批准来源和时间，尚未派发的当前决定会自动通知绑定会话。旧卡只显示「已批准」且缺少派发进度时，点击「核对派发状态」即可补齐回执和待办。
- 事项释放后，待派发的旧调查停止唤醒，首次派发返回 `409 thread-released`。已受理的派发沿原决定回读收尾。
- 更换预览，或草稿重新保存、主题结项、需要重新澄清后，旧卡显示失效，不能再批准，对它的过期答复不受理。同一决定在所属对话只有一张卡。

## 供扩展接续用户决定

扩展用事项级 reader 凭据回读决定。每个要由用户决定的业务事项使用稳定的 `decisionKey`，例如 `docs:retry-example`。同一业务事项跨入口和重试复用原键。

```sh
C decision "$REPO" --issue "$ISSUE" --decision-key docs:retry-example --role reader
C ask "$REPO" --issue "$ISSUE" --decision-key docs:retry-example --kind choice \
  --question "是否提供命令行示例？" --option "提供" --option "省略"
```

扩展若读到 `request: null`，沿已有内部收件入口把该键和需要核对的情况交给 `thread.sessionId` 指向的原主会话。是否需要用户作答、如何提问由原主 Agent 判断，`ask` 由它在绑定后运行。已有请求时沿原记录继续等待、读取答复或核对关闭原因。相同决定键及内容的提问重试返回同一原请求，内容冲突返回 `decision-key-conflict`。回读中的 `reply` 带原答复事件与提交来源，工作台从同一线程显示该条答复。内部来信和回信留在原内部收件链路。

## 边界

- 首版只记录启用后已绑定事项的新增可见沟通。未绑定事项的原生对话采集、历史回填、空闲会话自动唤醒和项目级协调另行评估。
- 工具日志、隐藏推理和凭据不进入沟通记录。用户在普通消息里写「同意」不构成批准。
- 同一主版本内保持既有读写语义；改变语义时使用新的主版本。
