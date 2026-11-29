# 工单 #139 基线复核与范围建议

基线为 2026-11-29 回读的 `origin/main`，提交 `113bcd14d1269da0cddf8b058c8b578fdaf1d8a4`。本机工作台 4328 运行 `144d944c1171`，沟通服务 4330 和 `xieshu` 启动器运行 `be147cb0a8c1`。相关澄清、调查、任务对话和续办规则在这些部署版本与主线之间一致。 [主线提交](https://github.com/wug7077-boop/xieshu-v2/commit/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4) · [当前工单](https://github.com/wug7077-boop/xieshu-v2/issues/139)

## 已有能力和还需满足的行为

- **A 显式进入。** 已有 `xieshu-flow`、澄清引导、主题草稿及恢复。会话 Hook 在仓库启用插件后会自动注入引导，`clarification open` 回读主题，第一次保存时登记主题树。AC1 要补的是显式调用时确认原会话及所选主题、展示主 Agent 角色，并让同一主题在后续回合和恢复时沿原入口继续。 [Skill 内容](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/global-trigger.mjs#L22-L36) · [现有会话引导](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/domain/clarification-hook.mjs#L182-L209) · [主题草稿保存](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/clarification-session.mjs#L78-L112)
- **E 后交接。** 工单定稿已有仓库、Issue、审阅版本和决定 ID 的记录。首版草稿提交会绑定原会话，普通留言和答复目前按全局工作台管控选入口。没有事项级 E 检查。#139 的现场记录验证了人工顺序可办成这一次交接，北京时间 14:10:47 保存 E 决定，14:11:51 同一事项才绑定并提交首版草稿。已经提前绑定的事项还需要入口约束来满足 AC2–AC4。 [定稿校验](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/issue-approval.mjs#L25-L46) · [用户入口](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/communication.mjs#L147-L155) · [首版提交](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/communication.mjs#L323-L350) · [#139 任务对话](http://127.0.0.1:4328/xieshu/communication/?repository=wug7077-boop%2Fxieshu-v2&thread=issue-139-79e460ad11d5e726efa62545)
- **F 开工续办。** 普通 `xieshu task` 已在开工登记确认派发后复用或建立任务对话。原会话可核对时会登记候选核对和答复续办，再启动交付子流程。验证仓 #29 已实跑。F 的既有能力可作为回归，AC3 仍应验证 E 完成后、F 开工前的交接。 [普通工单续办](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/docs/how-to/operator-communication.md#L317-L323) · [验证仓记录](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/docs/other/progress.md#L7-L15)

## A→B 的范围需要先定清

最新版的工作台调查审批由任务对话卡受理，需先绑定对话并固定原生 Orca Run。独立「调查详情」可回读。全局管控开启时，没有所属对话的预览会被拒绝。现有主会话批准入口随全局管控切换。 [调查操作指南](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/docs/how-to/requirement-clarification.md#L121-L140) · [预览准入](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/investigation-release.mjs#L46-L66)

1. 已有 Issue 和原会话绑定时，E 前可以展示对应版本的调查审批卡，普通留言和答复仍由原会话受理。后端调查批准已有独立入口。前端现在用同一渠道值显示调查批准按钮和普通答复表单，验收要覆盖分开判断后两条入口均能正常工作。 [调查批准入口](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/investigation-approval.mjs#L8-L26) · [审批按钮条件](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/packages/communication/client/communication.js#L184-L189)
2. 尚无 Issue 或可用绑定时，建议让该主题在原会话完成固定版本的调查批准，整版 E 定稿后再建立工单对话。这需要明确该类主题的审批渠道，复用现有主会话批准入口。若这类调查也必须由工作台批准，则需要为无工单主题定义审批对话及 E 时的关联。当前一个原会话只承接一个事项，临时独立任务和后续 Issue 不能直接先后绑定到同一个原会话。 [会话绑定规则](https://github.com/wug7077-boop/xieshu-v2/blob/113bcd14d1269da0cddf8b058c8b578fdaf1d8a4/src/control/communication.mjs#L119-L132)

## 建议调整 #139

- 保留 AC1，复用现有 Skill、主题树和版本回读。专注于用户调用时的角色与主题、普通聊天的启动边界和原主题恢复。
- 修订 AC2，补齐有无绑定对话两种调查场景，明确调查批准和普通消息入口各自的受理条件。
- AC3–AC4 聚焦本事项的定稿回执被核对后才切换，沿用原会话与事件序列，失败或回执不明时保持 A–E 的入口。若维护者只要求在指导流程里延后首版提交，可采用 #139 已实测的顺序，并同步删除“早绑仍由原会话受理”的验收要求。
- AC5 作为全局开关、已有事项、F/O 授权隔离的回归。 [当前审阅稿](../issue-draft.md#验收条件)

## 核验结果

本机登记库回读 #139 的 E 决定和事项对话成功，未找到该工单的 F 登记。澄清 Hook、控制端和续办共 31 项定向检查通过。工单沟通测试在主工作树因缺少 `@xieshu-v2/communication` 未能加载，改用同版本、依赖齐全的发布树后 5 项通过。基线检查验证的是已有能力。采用新范围时，先修订工单并重新核对 E 版本。
