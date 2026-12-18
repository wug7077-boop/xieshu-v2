# 从受管名册接入项目并定期巡检

本页说明如何按本机名册盘点仓库、选择可信检出、核对远程主线并按时限复测。准备各项目的质量清单见[接入自己的仓库](quality-onboarding.md#接入自己的仓库)。查看结果见[测试中心](quality-center.md#核对项目是否持续接入)。

## 从受管名册生成接入配置

在协枢工作树执行。指定实际使用的项目登记库。下例使用用户级默认路径。尚未迁移的控制树需指定实际旧库的绝对路径。示例中的 `WORKSPACE` 指向存放可信 Git 检出的父目录，`CENTER` 指向测试中心快照目录。

```sh
REGISTRY="${XIESHU_PROJECT_STATE:-$HOME/.local/state/xieshu/projects/registry.sqlite}"
node bin/xieshu.mjs quality onboard --registry "$REGISTRY" --workspace "$WORKSPACE" --output projects.review.json
node bin/xieshu.mjs quality sync --registry "$REGISTRY" --config projects.review.json --directory "$CENTER" --offline
```

1. `onboard` 只读名册和工作区的一级子目录，按 GitHub origin 匹配活跃仓库。只创建指定的新配置文件。用 `--config projects.json` 保留已选定的检出和清单，输出改用绝对路径。现有路径优先，身份不符要核对，工具不会私自改选。多份检出显示 `ambiguous`，缺检出显示 `unconfigured`，均需指定唯一可信位置。已停管的项目不写入新配置。
2. 自动发现的检出只填 `root`。`catalogCandidate` 仅提示默认位置存在普通文件。对照下方配置格式和项目测试命令，核实测试副作用。需要执行的项目由维护者明确填写 `catalog`。没有内置适配器的项目可保持只读，按原框架导入回执。配置含本机路径，应留在本机。
3. 首次运行可只给 `sync --registry "$REGISTRY"` 盘点缺口。指定名册后，每轮只核对活跃且已配置的仓库。停管或不在名册中的配置显示 `inactive`。新增仓库即使还没有回执也可在「接入与持续巡检」看到。名册读取失败时不退回旧名单执行。仅提供 `--config` 时按本机清单独立管理，无法判断名册遗漏或停管。
4. 接入和同步命令的退出码 1 表示存在待确认项，生成的草案和已完成的巡检仍可使用。退出码 2 表示操作未完成，检查配置、登记库或存储。名册最多 100 个活跃项目，本机清单最多 100 项。

## 多项目持续核对

需要补采加载状态时，为已指定清单的项目增加本机 [observations 数据文件](quality-remediation.md#接入宿主观测)。带名册的巡检同时刷新本目录的关联任务进度。委派须由操作员在[整改流程](quality-remediation.md)中另行确认。

用本机配置列出明确允许的仓库和检出。相对路径按配置所在目录解析。以下示例中第二个项目只核对远端。即使要求强制复测，只提供 `root` 的项目也不会执行测试。

```json
{
  "schemaVersion": 1,
  "projects": [
    {"repository":"team/app","root":"../app","catalog":"./app.json"},
    {"repository":"team/service","root":"../service"}
  ]
}
```

```sh
node bin/xieshu.mjs quality sync --config projects.json --directory "$CENTER" --offline
node bin/xieshu.mjs quality sync --config projects.json --directory "$CENTER" --mode collect --interval 30 --offline
```

首条只核对一次。第二条在前台持续运行，每次结束后等待 30 分钟。省略 `--interval` 仅执行一轮。可用 1 至 1440 分钟的间隔，停止前台命令即可停用。每轮重读配置，不安装服务。只对已授权且已准备好依赖的可信检出使用采集模式，测试初始化代码会执行。配置文件不接受命令。

- `refresh` 只核对默认分支并查询已有结果。页面的「刷新记录」仍只读本机快照。
- `collect` 在仓库、远端默认分支、完整 SHA 和清单摘要匹配时复用现有回执，失败回执也保留。缺少匹配时，先确认检出干净且版本一致，再采集并发布。需主动复测或环境发生变化时用 `retest`。
- `checkout-required` 表示该检出需要更新或清理。程序不会切换工作树、拉取代码、安装依赖或改写项目清单。某仓失败后继续核对其他项目。核对失败、缺证、测试失败或有待复核项时单次运行返回 1。输入配置错误返回 2。关注 `projects[].business` 和巡检发现。即使用例全部通过且巡检无发现，缺少业务基线仍显示 `review`，补齐后核对同一轮次即可重评。
- 手动 `collect --round mainline` 的前后观测也会更新主线指针，指定 `--directory "$CENTER"` 可避免写到默认目录。只读查询不刷新指针。目录接近 200 份或 16 MiB 时先另存完整归档，保留原运行、对照、关联及当时的基线。单份文件最多 1 MiB。发布前按整批新增量核对容量。若进程意外终止后出现写锁超时，先确认目录没有写入中的进程，再核查遗留的 `.quality-write.lock`。新记录带仓库摘要，能确认归属的损坏只隔离该仓。无法定位的损坏仍需核对整个目录。

### 协枢自身采集

在已安装依赖、干净且可信的协枢发行检出中运行 `node bin/xieshu.mjs quality self --output "$REPORT"`。默认生成开发轮次。核对远程主线时加 `--round mainline --directory "$CENTER"`。输出须是新文件，直接运行只生成报告，主线模式还会刷新主线指针。

要让常驻巡检随发行版本更新，只将本机配置中协枢自身的一行替换为 `{"repository":"wug7077-boop/xieshu-v2","collector":"xieshu-release"}`。此项授权工具运行自身测试。不能附加路径、命令或清单。新项目接入不会自动获得授权。`refresh` 仍只核对，`collect` 在缺证或到期时采集并入库，`retest` 强制复测。主线采集开始前先核对远端，观测及测试结束后再次核对。复用须匹配本版清单摘要、完整用例与扫描范围、装配成员和接口观测。完整的失败回执保留失败状态。主线前进时先按发布流程更新巡检进程使用的发行检出，再复测。恢复仅观察时换回原有 `repository` 和 `root` 配置。

专用采集每轮从版本化登记规则生成清单，在临时 Cordis 宿主检查装配，读取 Orca 版本和帮助，在 `.xieshu/reports/self-*` 保留原件。临时装配不能证明生产宿主已加载。普通测试按整文件并行运行，含五条 L3 专项的文件随后串行执行。需要 Linux、Node.js 24、Git、npm、Python 3、Bubblewrap 和可用的 Orca CLI。独立性试验使用私有回环、临时守护进程和本地替身，不向外派工。部署前为整轮预留足够超时，并监控快照容量。业务基线与独立保护仍须单独核对。

### 让巡检随项目变化持续运行

```sh
node bin/xieshu.mjs quality sync --registry "$REGISTRY" --config projects.review.json \
  --directory "$CENTER" --mode collect --interval 30 --retest-after 1440 --offline
```

示例每轮完成后等待 30 分钟。只有 `collect` 允许指定 `--retest-after`，按回执开始时间计 1 至 525600 分钟。例中满一天后即使提交和清单未变也重新采集。省略时继续复用匹配回执。测试环境改动可单次显式复测。只读模式会报告配置清单变化或失效，不执行测试。

每个快照目录只使用一组巡检配置。同目录并发进入时后到者退出。首轮配置不可用时立即报错，已启动的循环在后续轮次遇到整轮错误时输出错误并按原间隔重试，保留上次完成时间。页面提示到期只表示尚无新摘要，不能据此确定进程是否在运行。停止前台循环可在两轮之间按 Ctrl+C。异常中断后的锁处理见[恢复说明](#核实在线状态与恢复)。

快照目录内的 `.quality-monitor` 保存最近逐仓状态和最多 20 条汇总，原子替换，不占用测试轮次。带名册同步时同时刷新只读的 `.quality-work`（普通交付与部署验收投影，核对合入提交的本地 Git 祖先关系，含尚无快照的已接入项目）和 `.quality-checkouts`（本地默认分支可信检出状态，支持非 `main` 分支并识别独立任务工作树，绝不自动 `fetch` 或切换分支，不暴露本机绝对路径）。损坏或截断时单独标明并保留已有原件。CLI `overview`、只读 MCP `quality_projects` 和测试中心的 `api/records` 共用同一份校验投影。其中 `previousStatus` 只描述相邻两次同步的项目状态，不代替业务退化判断。前台同步不会启用常驻巡检或写入远端。

## 配置常驻巡检

长期使用时由同一台主机、同一用户、同一登记库的 `xieshu-daemon` 托管。若已有守护进程，在升级到包含本功能的版本后使用它即可。无需另开常驻进程。名册和证据放在本机磁盘，工作台指向相同的快照目录。服务不会启动 DSH 宿主。

先用一次同步检查项目范围，再执行以下命令。默认每轮结束 30 分钟后只读核对，整轮超时 60 分钟。省略 `--config` 时只盘点名册。启用与配置分开，配置后先核对返回的模式和时间。

```sh
node bin/xieshu.mjs quality service configure --registry "$REGISTRY" \
  --config projects.review.json --directory "$CENTER" --interval 30 --timeout 60 --offline
node bin/xieshu.mjs quality service start --registry "$REGISTRY"
node bin/xieshu.mjs quality service status --registry "$REGISTRY"
```

- `start` 登记启用意图，重复调用不加轮。出现 `pending` 表示请求待接管。若一直等待，核对守护进程版本和登记库。未运行时按[统一守护进程](../reference/architecture-delivery-flow.md)的说明启动，登记库可通过绝对路径环境变量 `XIESHU_PROJECT_STATE` 指定。启动守护进程也会处理同库已有的编排任务。
- `running` 表示正在巡检，`waiting` 表示等待下轮。若要提前核对，执行 `node bin/xieshu.mjs quality service run-now --registry "$REGISTRY"`。已有巡检时合并请求。服务控制命令成功只说明本机操作已受理。巡检结果查 `attempts`，各仓明细查 `quality overview --directory "$CENTER"`。
- 确认允许执行项目测试后，先停用，在配置命令追加 `--mode collect --retest-after 1440` 再启用。仅允许指定有清单的可信检出，配置应放在维护者控制的位置。每轮重新读取配置，修改配置会影响执行范围。常驻模式不接受 `retest`、任意命令或其他执行器。超时和间隔分别允许 1 至 1440 分钟。
- 在本机用 `node bin/xieshu.mjs quality service stop --registry "$REGISTRY"` 停用。运行中的任务进入 `stopping`，等到 `stopped` 再重新配置。更换快照目录前执行 `node bin/xieshu.mjs quality service remove --registry "$REGISTRY"`。移除只清理服务策略与对应状态，保留巡检摘要和测试原件。重新配置重置最近执行列表。
- 不传 `--registry` 使用控制端默认登记库。Git 工作树可能共享同一登记库。隔离试验请另用测试库、独立快照目录和空闲端口，不对真实控制库执行试验命令。

## 核实在线状态与恢复

| 现象 | 核对和处理 |
|---|---|
| `offline` 或 `stale` | 守护进程已退出或心跳过期。通常每 10 秒更新一次，超过 40 秒未更新就不能确认在线。核对本机服务、时间、登记库和存储，重启后沿用到期时间，逾期最多补一轮 |
| `retrying` | 看最近执行原因。运行错误按 1、2、4、8、16、32 分钟退避，不超过正常间隔。下次完整巡检重置退避。测试失败照常记入完成轮次，进入项目检查用例 |
| `busy`、`timeout`、`interrupted` | 核对是否还有前台巡检、单轮耗时或异常退出。新式锁用本机进程号和唯一标记辨别失主。存活或身份不明的锁不抢占，旧文件锁需人工确认无人使用后处理 |
| 巡检过程中守护进程退出 | 重启守护进程或直接执行 `stop` 都会保留一次中断。若退出前已申请停用，则记为 `cancelled`。重复停用不会增加记录。最近完整巡检时间保持不变 |
| `config`、`error`、`storage` | 分别检查名册和配置、逐仓访问与采集环境、存档容量和写入权限。修复后可立即核对。文件数量或总字节达到八成时总览提示归档，不自动删除历史 |
| 已停用但快照目录掉线 | 以本机 `service status` 回读为准。恢复原目录后可再次停用以同步公开状态，再按需移除。目录暂不可用时先保留策略，避免留下旧目录绑定 |

私有策略保存在登记库旁的 `<登记库文件>.quality-patrol`，只允许所属用户读写。勿提交或放入报告目录。公开的 `.quality-service` 只供展示，不授予任何执行权。CLI 总览、MCP 和浏览器返回脱敏后的 `service`。在线入口 `api/patrol` 只返回服务状态和最新摘要时间，最近十次执行与二十轮逐仓巡检摘要分开计数。离线文件记录导出时的快照，不跟踪心跳。
