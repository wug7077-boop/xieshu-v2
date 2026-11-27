# 任务对话 · 操作指南

本页回答：怎样让一张工单或一个独立任务的任务主 Agent 与用户在同一条对话里往返——启动控制端、绑定主会话、在工作台或主会话收发、切换入口、恢复后读回，以及怎样分辨「答复已保存」「任务主 Agent 已读」「已回传结果」。接口与装配见[任务对话插件](../reference/dsh-plugins.md#任务对话)，边界取舍见[接缝约定](../reference/architecture.md#三层怎样协作)。

## 三个位置各自负责什么

| 位置 | 入口 | 负责什么 |
|---|---|---|
| 控制端沟通接口 | `npm run project -- communication serve`，独立进程，默认 `http://127.0.0.1:4330` | 按事项保存事件序列，核对绑定、当前入口与幂等，供各入口按游标补读。它与工作台宿主各自运行，宿主停用不影响它 |
| 任务主会话 | 会话 Hook（[`bin/clarification-hook.mjs`](../../bin/clarification-hook.mjs)）和 `communication` 命令行 | 发消息、提出或撤回待答问题；运行或恢复时读回答复并确认已读，再回传结果 |
| 用户 | 工作台「任务对话」页，或任务主会话 | 查看进展、留言、答复待答问题 |

一个事项一条对话（下称线程）。Issue 与它启动的交付任务共用一条线程，独立任务按任务 ID 各自绑定。每条线程只绑定一个任务主会话，一个任务主会话同一时间只承接一个事项的用户对话。普通消息与答复只形成沟通事实；调查批准、派发和合并仍走各自的业务入口，对话里可以引用已经形成的决定。

## 走通一次往返

以下命令在可信控制树里运行。控制端读取的登记库与交付 CLI 相同；使用自定义 `XIESHU_PROJECT_STATE` 时，控制端、命令行和会话须指向同一绝对路径。

1. **启动控制端。** 在可信控制树运行：

   ```sh
   npm run project -- communication serve
   ```

   它在标准输出打印一行监听地址和登记库路径。同一登记库重复启动会直接沿用已在运行的控制端；端口被其他程序占用时换 `--port`，并用 `XIESHU_COMMUNICATION_API`（或命令行的 `--api`）把各入口指向新地址。

2. **绑定事项与任务主会话。** 在任务主会话里运行，会话 ID 取自环境变量 `ORCA_AGENT_SESSION_ID`；由操作员代办时用 `--session` 指定：

   ```sh
   npm run project -- communication bind <owner/repo> --issue <工单编号>
   npm run project -- communication bind <owner/repo> --task <独立任务 ID>
   ```

   重复绑定同一会话不产生新记录；该事项已绑定其他会话，或该会话已承接另一个事项时，控制端返回 409 并带上已有的线程，先核对归属再处理，不改投最近活跃的会话。

3. **用户留言（可选）。** 打开工作台的「任务对话」，选仓库和事项后发送；主会话里的用户也可以直接作答（见第 7 步）。页面每 3 秒刷新一次可见时的事件。

4. **主会话读回。** 装有会话 Hook 的主会话在每次提交时自动读回读点之后的用户沟通并确认已读，注入的内容列出每条待处理事件、仍在待答的请求和回传命令。没有 Hook 时手动读回：

   ```sh
   npm run project -- communication read <owner/repo> --issue <工单编号>
   ```

5. **主会话回复并提问。** 回复用 `--reply-to` 关联原消息；需要用户作答时单独提出待答问题：

   ```sh
   npm run project -- communication message <owner/repo> --issue <工单编号> --reply-to <事件序号> --text <回复>
   npm run project -- communication ask <owner/repo> --issue <工单编号> --kind choice --question <问题> --option <选项甲> --option <选项乙>
   npm run project -- communication ask <owner/repo> --issue <工单编号> --question <澄清问题> --target <种类:ID>
   ```

   `--kind` 取 `clarification`（自由文本答复）或 `choice`（2 至 12 个候选中选一）。`--target` 把问题固定到一条正式记录（`investigation-decision:<决定 ID>` 或 `issue-approval:<决定 ID>`）；记录在答复前被批准、取代或删除时，请求以「目标已失效」关闭，过期答复不受理。

6. **用户在工作台答复。** 在「任务对话」的请求卡里选择或填写后提交。提交成功只表示**答复已保存**，卡片状态随后依次变为「任务主 Agent 已读」「已回传结果」。

7. **或在主会话答复。** 工作台管控关闭时，用户在任务主会话里直接回答，由主 Agent 按原请求记录；当前会话就是绑定的任务主会话时，记录答复即同时确认已读：

   ```sh
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --text <用户的答复>
   npm run project -- communication answer <owner/repo> --issue <工单编号> --request <请求 ID> --option <选项>
   ```

8. **回传结果。** 主会话处理完后关联那条答复回复。涉及正式业务动作时以原业务回执为准，可在回复里用 `--reference <种类:ID>` 带上原决定：

   ```sh
   npm run project -- communication message <owner/repo> --issue <工单编号> --reply-to <所答复事件的序号> --text <结果>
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

左栏的「N 条待主 Agent 读取」是尚未被原会话确认读到的用户沟通数。事件头部的序号是线程内游标。

## 切换答复入口

全局流程插件 `workbench-control` 决定用户从哪里办理，工作台「流程插件」页与命令行共用同一开关：

```sh
npm run project -- flow-plugins disable workbench-control
npm run project -- flow-plugins enable workbench-control
```

- 开启时由工作台办理。关闭后尚未回答的请求沿用原请求 ID，用户改在任务主会话答复，工作台页面变为只读。
- 切换后的新增写入由控制端按**当前**入口核对：仍停在旧入口的页面或会话提交新内容时收到 409 `channel-changed` 和当前入口说明；此前已受理的同一操作键重试仍取回原回执。
- 关闭管控并停用工作台宿主后，只要控制端还在运行，主会话仍能经命令行收发。

打开或关闭页面本身不切换管控模式。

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
| `role-required`（403） | 请求没有声明参与方身份。经命令行、会话 Hook 或工作台页面接入 |
| `channel-changed`（409） | 提交来自已停用的入口，按提示改到当前入口 |
| `request-not-open`（409） | 请求已答复或已关闭。同一操作键重试取回原回执；换内容须换新请求 |
| `target-invalid`（409） | 请求固定的正式记录已变化，请求随之为关闭，答复未受理 |
| `operation-key-conflict`（409） | 同一操作键用于了不同的内容，换用新的操作键 |

**重试。** 每次写入带操作键（命令行缺省生成）。回执不明时沿用原操作键重试：内容一致取回原回执并标记 `duplicate`，内容冲突由控制端拒绝。页面在提交结果不明时保留原操作键，同一内容再次提交不会重复记录。

**恢复。** 原会话暂时不可用时，答复保留为「已保存」，恢复后由会话 Hook 自动补读。首版不自动唤醒空闲会话，也不承诺离线会话的处理时限。

## 接口一览

各入口共用同一版本的 HTTP + JSON 接口，相对于控制端地址的 `/v1`。写入须为 `application/json`（不超过 64 KiB），并用请求头声明参与方：任务主会话带 `x-xieshu-role: agent` 与 `x-xieshu-session`，用户入口带 `x-xieshu-role: user` 与 `x-xieshu-entry: workbench|main-agent`。读取可以不带身份，范围限于已登记仓库，供工作台与只读接入方使用；带任务主会话身份的读取只允许该会话承接的对话。

| 能力 | 请求 |
|---|---|
| 服务与当前入口 | `GET /service` |
| 列出事项对话 | `GET /threads?repository=<owner/repo>` 或 `GET /threads?session=<会话 ID>` |
| 绑定 | `POST /threads`，正文 `{repository, issue 或 task, session}` |
| 线程全貌 | `GET /threads/{thread}` |
| 按游标补读 | `GET /threads/{thread}/events?after=<游标>` |
| 发消息 | `POST /threads/{thread}/messages`，正文 `{operationKey, text, replyTo?, references?}` |
| 提出待答问题 | `POST /threads/{thread}/input-requests`，正文 `{operationKey, kind, question, options?, target?}` |
| 答复 | `PUT /threads/{thread}/input-requests/{requestId}/answer`，正文 `{operationKey, answer}` |
| 撤回或替换 | `POST /threads/{thread}/input-requests/{requestId}/close`，正文 `{operationKey, reason, replacement?, detail?}` |
| 确认已读 | `PUT /threads/{thread}/read-position`，正文 `{sequence}` |

控制端只监听本机回环地址，并拒绝带 `Origin` 或改写 `Host` 的请求：浏览器只能经工作台页面的同源代理接入，代理一律按工作台的用户入口转发，不转交任务主会话的身份。能访问本机回环接口的进程共享该权限，宿主与控制端须由受托操作员控制。

## 边界

- 首版只记录启用后已绑定事项的新增可见沟通。未绑定事项的原生对话采集、历史回填、空闲会话自动唤醒和项目级协调另行评估。
- 工具日志、隐藏推理和凭据不进入沟通记录。用户在普通消息里写「同意」不构成批准。
- 同一主版本内保持既有读写语义；改变语义时使用新的主版本。
