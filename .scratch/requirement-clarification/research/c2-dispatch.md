# C2 · 原生派工、独立读稿与可信来源

在 Orca 独立临时树执行了一次真实 worker-start。协调 Run 为 `run_a69469d7c900`，操作键 `clarify-c2-read-01`，Task `task_81c26673f81f`，Dispatch `ctx_07fa8f66f940`。恢复核对方避开观察者保存的启动响应，按 Run 查询唯一任务后读取派发记录，得到同一 Dispatch。此处模拟的是恢复方缺响应，实际进程未被杀死，也未重复发送启动请求。存在多个匹配、证据不足或投递未观测时应保持待核对。

临时树 HEAD 为 `a6713cb7142782060cbbb5fd4e0a974477628201`，直接从 HEAD 读取主题草稿失败。worker 用草稿提交 `ff32a663d829f9e3e41403ee88bca8a33b126057` 和路径 `.scratch/requirement-clarification/spec.md` 读取成功，blob 为 `38d911145d6f678406d3f574c4ac4c533863d7df`。源与目标共享同机 Git 对象库。

自动派工简报故意引用许可语句。新会话第一条消息投影显示 kind、role=user、text，不能由此辨别维护者亲输。应由可信操作员或明确受托的控制端提交绑定版本和范围的决定。这个试验没有记录真实 A 调查授权，亦未运行尚待开发的插件。原始回执、任务查询、worker 消息及回收记录在验证主机 `~/.local/state/xieshu/requirement-clarification-pilot/c2-01/`。取证后已核对树内干净、原件在树外并回收本次临时树。
