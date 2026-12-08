<!-- 从已归档的试验清单与 docs/reference/product-flows.json 自动生成，请勿手改 -->
# 协枢 V2 产品流程与待开发项

依据主线提交 `0046f0fcccd7bee3e043df9d57315f592b9252cf` 的试验记录，15 个主编号、16 个可执行场景均通过。[本轮归档][archive] · [自动更新的最新版][latest]

## 已完成的产品流程

| 场景 | 流程 | 已验收行为 | 证据 |
| --- | --- | --- | --- |
| S01 | 正常发布 | 绑定会话，核对候选和 CI，按完整 SHA 批准并回读合并。 | [固定试验][archive] · [试点 #4](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/4) |
| S02 | 失败后修复 | 失败反馈发回原会话。修复沿用原 PR，新 SHA 重新检查和批准。 | [固定试验][archive] · [试点 #5](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/5) |
| S03 | 重复候选 | 失败 CI 触发一次作者反馈。原会话换报告 ID 重复回报同一失败 SHA 时保留原 PR 和反馈意图，反馈仍只发送一次。修复后沿原 PR 重新检查、批准并合并。 | [固定试验][archive] |
| S04 | 作者反馈回执丢失 | 失败 CI 后向作者发送一次反馈。回执丢失时沿原操作键读取仍待定，重启 Worker 后在同一 Run 核实回执。修复候选经检查和批准后沿原 PR 合并。 | [固定试验][archive] |
| S05 | 返修推送回执丢失 | 修复推送后丢失回执，远端分支已推进，PR 详情成功返回旧 HEAD。重启后沿原键确认 PR HEAD 追上修复 SHA，才开始该 SHA 的 CI，随后批准并合并。 | [固定试验][archive] |
| S06 | 合并回执丢失 | 沿原 PR 和获批 SHA 只读核对 GitHub 合并结果。 | [固定试验][archive] |
| S07 | 首个 PR 创建回执丢失 | 沿原分支和候选找回已创建的 PR，避免重复创建。 | [固定试验][archive] |
| S08 | 首次推送回执丢失 | 核对远端分支和完整 SHA，确认首次推送生效后继续建 PR。 | [固定试验][archive] |
| S09 | 已知 PR 详情暂不可读 | 保存 GitHub 返回的 PR 编号，恢复后按原编号核对。 | [固定试验][archive] |
| S10 | 获批候选等待 CI | 合并前复核暂时待定时保留原批准，复核同一 SHA 通过后合并。 | [固定试验][archive] |
| S11 | 工单绑定工作树 | 受管项目沿同一个 Run 恢复工作树和会话、接入任务对话，随后发布并核对关联工单的 PR。 | [固定试验][archive] |
| S12 | 工作树写入排他 | 同一工作树只允许一个已确认的写入持有者，原会话脱离后可交接。 | [固定试验][archive] |
| S13 | 双切片候选归集 | 核对两个切片的工作树、会话和候选，收齐后进入待整合。 | [固定试验][archive] · [真实双切片验收](https://github.com/wug7077-boop/xieshu-v2/blob/22a8ffbacf696bb60e3ed4bf56da395fcb6c0c42/docs/progress.md#L5) |
| S14a | 切片分开发布 PR | 两个切片各用原候选发布，CI、批准和合并可独立推进。 | [固定试验][archive] · [试点 #10](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/10) · [试点 #11](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/11) |
| S14b | 切片合成发布 PR | 两个候选合成为一个新 SHA，按该 SHA 发布、检查和批准。 | [固定试验][archive] · [试点 #9](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/9) |
| S15 | 分开 PR 的单切片返修 | A 可先合并，B 沿原会话和原 PR 返修。重启后接续，父 Run 收齐两份回执后完成。 | [固定试验][archive] · [试点 #12](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/12) · [试点 #13](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/13) |

## 待开发的流程产品债

| 待开发场景 | 当前决定与启动条件 | 首版验收 | 证据 |
| --- | --- | --- | --- |
| Issue 定稿与候选验收证据 | 本地冒烟通过。操作员确认真实单工作树试点后，沿现有 Issue、任务卡、候选和 PR 交付流程验证目标路径。 | 从关键假设和原始反例追到正式 Issue 的验收项、登记版本和任务卡，再追到最终候选完整 SHA 上的实际结果、证据、PR CI、批准及合并回执。逐项证据由评审人工核对。 | [试点与验收 #65](https://github.com/wug7077-boop/xieshu-v2/issues/65) |
| 受管项目的工单准入配置 | 项目 CLI 已实现预览与启停，完成真实工单只读预览和隔离生命周期试验。待纳入产品主线，再按项目预览现有工单后启用。 | 接入时能预览现有工单的检查结果。启用时确认规则对新工单生效，停用或卸载后可继续回读已登记任务的工单、方案和验收项。 | [已有单工单交付基线](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/16) · [真实准入试点合并](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/19) |
| 额外会话阻塞候选读取 | 暂缓。保持候选树的唯一会话门禁，交付中只保留原执行会话。若同类阻塞再次影响交付，补明确的流程阻塞原因。只有确实需要原会话返修时在同树另开会话调研，才评估变更权限模型。届时调研会话须获得可强制执行的只读访问，写入权继续绑定原执行会话。 | B 已提交修复，同树额外会话触发门禁。原 Run 留证并等待，期间无新增推送。关闭额外会话后，原 Run 接收修复 SHA 并更新原 PR，反馈累计仍只发一次。 | [真实阻塞记录](https://github.com/wug7077-boop/xieshu-v2/blob/22a8ffbacf696bb60e3ed4bf56da395fcb6c0c42/docs/progress.md#L13) |
| 多切片任务的 lead 接管 | 暂缓。实际出现跨人或跨班推进，且需要收回旧 lead 权限时启动。纳入迁移范围后，先验收交接，再安排 V1 在途任务排空。 | A 已合并、B 正在返修时显式交接。新 lead 在同一父 Run 取得 A 的回执、B 的原会话和待办。Worker 重启后可继续推进，旧 lead 的迟到指令被拒并留证。B 沿原 PR 继续，修复 SHA 通过 CI 并取得独立批准。 | [多切片迁移方案](https://github.com/wug7077-boop/xieshu-v2/blob/22a8ffbacf696bb60e3ed4bf56da395fcb6c0c42/docs/history/redesign-proposal.md#L114) |

[archive]: https://github.com/wug7077-boop/xieshu-v2/blob/experiment-history/runs/0046f0fcccd7bee3e043df9d57315f592b9252cf/48074830063-1/manifest.json
[latest]: https://github.com/wug7077-boop/xieshu-v2/blob/experiment-history/docs/reference/product-flows.md
