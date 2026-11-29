# Orca 会话退出后的 Issue 控制器恢复

本页解释协枢如何在 Orca 会话退出后继续推进原有 Temporal Run，以及如何发现本机 Worker 已停止轮询。对协枢的推论是让 Linux 用户服务管理 Worker 的生命周期，并使用已有的任务绑定在启动时接续原 Run。

## #142 的观察

北京时间 20:53:27，Orca 回收了发起会话。1.185 秒后，Temporal 调度了一个新的 Workflow Task。该 Task 在被 Worker 领取前超时。随后把同一命令启动为独立的 systemd 用户服务，成功接续两个原有 Run。此次恢复验证了脱离会话后的接续，故障记录指向轮询中断。 [#142 Temporal 事件 3615](http://127.0.0.1:4328/xieshu/experiments/deliveries?delivery=issue-142-79e460ad11d5e726efa62545&runId=01a2273e-a5cb-7a5d-85a5-e7ba97524dea&event=3615)

## 工作流状态和 Worker 进程

Temporal Service 持久化 Event History。合适的 Worker 轮询原 Task Queue 并领取 Workflow Task 后，通过重放历史恢复 Run 的状态。部署方负责运行 Worker。Temporal 建议共享的常驻队列部署跨主机副本，并明确将依赖单机文件或状态的队列列为例外。协枢按工单划分队列，处理任务的 Worker 需要访问本机的 Orca、工作树和凭据，适合由该主机的系统服务管理。 [Temporal Tasks](https://docs.temporal.io/tasks) · [Task Queues](https://docs.temporal.io/task-queue) · [生产部署](https://docs.temporal.io/production-deployment#worker-deployments) · [Worker 部署实践](https://docs.temporal.io/best-practices/worker#run-at-least-two-workers-per-task-queue)

接续时用持久化绑定核对 Temporal 命名空间、Workflow ID、Run ID 和目标队列。Worker 按队列领取任务，控制命令以绑定的 Run 为操作对象。Temporal 的 Retry、Reset 和 Continue-As-New 可能产生新 Run，协枢应按已有规则核对绑定和外部操作回执。Worker 的安装位置、执行环境和启动入口需在 Orca 发起会话结束及 DSH 停止时仍可用。 [Temporal Workflow ID 和 Run ID](https://docs.temporal.io/workflow-execution/workflowid-runid) · [Task Queues](https://docs.temporal.io/task-queue)

## 退出、重启和开机恢复

- **瞬态用户服务**。`systemd-run --user` 启动的服务归用户管理器管理，可脱离启动会话运行。瞬态定义位于 `$XDG_RUNTIME_DIR/systemd/transient`。用户管理器实际停止时服务也会停止，运行目录清理或主机重启后需要重建单元。`daemon-reexec` 会保留管理器序列化状态。 [systemd-run](https://freedesktop.org/software/systemd/man/latest/systemd-run.html) · [单元搜索路径](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html) · [用户运行目录](https://www.freedesktop.org/software/systemd/man/latest/user@.service.html) · [systemctl](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html)
- **持久启用的用户服务**。在用户配置目录保存单元并启用，使其随用户管理器的启动目标拉起。`Restart=on-failure` 处理运行期异常退出，受启动频率限制。开启 linger 后，系统在开机时启动用户管理器，最后一个登录会话退出后也会保留它。按工单建单元时，可用启用状态记录哪些 Worker 需要恢复，在任务结束后取消启用。应用需在服务环境中验证本机依赖和凭据可用。 [单元搜索路径](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html) · [systemctl enable](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html) · [systemd.service](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html) · [loginctl](https://www.freedesktop.org/software/systemd/man/latest/loginctl.html)
- **独立协调器**。Kubernetes 控制器以期望状态为输入，持续核对现状并补齐差异。协枢可以沿用该模式，让一个持久启用的本机服务在启动后读取已有任务绑定，核对仍开放的原 Run 与实际 Worker，补齐缺失的 Worker。这适用于随工单动态创建的队列，也可重建由协调器管理的瞬态单元。 [Kubernetes 控制器](https://kubernetes.io/docs/concepts/architecture/controller/) · [系统运行单元](https://freedesktop.org/software/systemd/man/latest/systemd-run.html)

## 轮询中断的取证

按仍开放的任务绑定观察本机单元状态和目标队列的近期 poller，并结合积压和 Schedule-to-Start 延迟。目标队列持续缺少近期 poller 时，排查 Worker 异常退出、连接中断或队列配置错误。Temporal OSS 的 `no_poller_tasks` 统计进入缺少近期 poller 的队列的任务。恢复时核对原 Run 的后续任务被领取，并以同一绑定对照进程和队列证据。 [Temporal CLI 队列检查](https://docs.temporal.io/cli/command-reference/task-queue#describe) · [Worker 监测](https://docs.temporal.io/best-practices/worker-alerting) · [OSS 服务指标](https://docs.temporal.io/references/service-metrics#no_poller_tasks)
## 本机隔离验证

在 systemd 255 和 Temporal Server 1.32.2 上，使用仓内控制服务入口和一个最小工作流。Orca 与 GitHub 交互由夹具代替。发起命令正常退出后，第一代控制进程仍能消费信号。模拟进程被终止后，systemd 自动启动第二代进程。显式停止再启动持久启用的单元后，第三代进程也接回同一个 Run。三次启动的 Run ID 均为 `01a227dc-1693-7ee4-a639-d1c73c005c61`，最终结果保留两次信号。业务终态确认后，服务自动取消启用。本次取证覆盖了进程退出和已启用单元的再次启动。
