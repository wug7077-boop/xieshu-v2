# 工作台管控总开关冒烟 · 2026-11-28

候选提交为 `754275d0b37d679850631f2262b3d3b1dce25e30`。在隔离 DSH 宿主中使用真实浏览器、项目 SQLite 和两份预览，Orca 工作树查询由夹具提供。真实工单 #23 的工作台放行结果见[试点验收](https://github.com/wug7077-boop/xieshu-v2-pilot/issues/23#issuecomment-7222620687)。

| 步骤 | 实际结果 |
| --- | --- |
| 默认开启，从审批页回读并批准 | `chat-smoke` 转为 `released`，来源为 `operator-workbench` |
| 在「流程插件 → 全局设置」停止工作台管控 | 调查审批页显示转到主 Agent 会话，回读仍可用，批准按钮隐藏。工作台写接口返回 HTTP 422 |
| 主 Agent 的 `xieshu clarification approve` 接续待批预览 | `workbench-smoke` 沿用切换前的决定 ID 和版本，来源为 `operator-main-agent` |
| 从全局设置重新启动工作台管控 | 开关读回 `enabled: true`，已有会话批准仍能读回 `released` |

架构检查通过。固定流程对照轮次 `2026-11-27T16-46-45-579Z-f841f8bf` 的基线和候选均通过，外部响应来自夹具。合入新版会话入口后的全量单测为 473 项，其中 472 项通过，Stop 钩子性能用例首次并行执行测得 P95 201.6 ms，超过 200 ms 阈值。该测试文件单独复跑 14 项全部通过，P95 104.8 ms。随后串行复跑全量 473 项均通过，P95 118.9 ms。

浏览器快照和批准回执保存在本机 `.xieshu/reports/workbench-control-smoke/`。本轮目标为验证入口和决定记录，采用隔离登记库。
