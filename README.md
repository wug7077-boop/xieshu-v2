# 协枢 v2

面向仓库交付的单一产品。Orca 负责执行会话及工作树，领域规则核对任务、候选与决定，Temporal 负责等待和恢复。真实 PR 演练使用私有仓库 [xieshu-v2-pilot](https://github.com/wug7077-boop/xieshu-v2-pilot)。

## 开发与验证

Node.js 24。运行 `npm ci --ignore-scripts` 和 `npm test`。领域规则位于 `src/domain`，Temporal workflow 位于 `src/engine`，GitHub 副作用由 `src/github` 实现。工作流历史使用原类型和 Activity 名称，以便重放既有实例。

`npm run replay:v1 -- --lab <演练仓库> --round r004 --round r007` 逐步对照 v1 的历史观察。检测到处置差异时命令返回 1，输出每行差异的原因。真实试点的原始运行、工作区绑定和人工决定保存在操作员本机。

首版基线源自 [旧仓固定提交](https://github.com/wug7077-boop/dsh-xieshu/commit/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595)。试点候选审批后由 GitHub 按完整 SHA 合并。[试点 PR](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)

## 单 PR 自动交付

在 Orca 创建独立工作树并启动结构化会话，保存原生启动回执。派发简报中提供唯一任务 ID，约定执行者每轮完成本地提交后，在最终回复末行写 `XIESHU_CANDIDATE <任务 ID> <完整 SHA>`。推送和创建 PR 由平台办理。

在持有 Orca 工作树的主机上，进入操作员维护的可信控制树根目录，从这里运行启动器并读取 `profiles/` 下的清单。参数顺序为 `npm run task -- <任务 ID> <Orca 创建回执> [项目清单路径] [工单号]`。省略清单路径时默认使用试点清单。状态和人工决定目录默认为当前目录下的 `.xieshu/tasks`，必须位于候选工作树之外。下面的命令共用这组环境变量，运行时将回执路径替换为对应任务的实际路径。

```sh
export TEMPORAL_ADDRESS=127.0.0.1:7233
export XIESHU_STATE_DIR="$HOME/.local/state/xieshu/tasks"

# 试点仓库
npm run task -- pilot-demo /path/to/pilot-receipt.json profiles/pilot.json

# 本产品工单 #2，Orca 工作树从 feat/orca-feedback 创建
npm run task -- v2-product-issue-2 /path/to/product-receipt.json profiles/product.json 2
```

| 清单 | 仓库与基线 | GitHub Actions workflow 文件 | 必需 job 的显示名称 |
| --- | --- | --- | --- |
| `pilot.json` | `wug7077-boop/xieshu-v2-pilot` · `main` | `pilot.yml` | `candidate-test` |
| `product.json` | `wug7077-boop/xieshu-v2` · `feat/orca-feedback` | `check.yml` | `delivery-checks` |

允许路径按仓库根目录下的完整相对路径逐项匹配。GitHub 的受信任 workflow 文件受保护。

- 试点允许 `sum.mjs`、`test/sum.test.mjs`、`test/sum-all.test.mjs`、`test/sumAll.test.mjs`。
- 本产品工单允许 `README.md`、`bin/run-task.mjs`、`profiles/pilot.json`、`profiles/product.json`、`src/domain/project.mjs`、`src/github/activities.mjs`、`test/product-profile.test.mjs`、`test/project.test.mjs`。

每个任务使用独立队列。重启时沿用同一任务 ID、Orca 创建回执、工单号（如有）和状态目录。启动器会核对项目清单摘要，只有与首次启动时相同才能恢复。工作区实际 HEAD、分支、会话和完成回报一致时才发布。首轮检查通过即等待人工批准，失败则将检查链接投递回原会话，默认允许一次修复。若外部写入结果不明，查看原生回执并核对原动作。

`npm run delivery -- get <任务 ID>` 读取状态。收到对仓库、PR、完整 SHA 的明确决定后，在操作员目录 `$XIESHU_STATE_DIR/<任务 ID>/approval.json` 保存 `action=merge`、`workflowId`、`repository`、`pr`、`sha`、`decisionId` 和 `source`。随后用 `npm run delivery -- approve <任务 ID> '<决定 JSON>'` 提交 repository、pr、sha、decisionId。这两个命令与启动器使用同一 `TEMPORAL_ADDRESS`。

在 PATH 中提供 Temporal CLI 后运行 `npm run test:integration`，也可用 `TEMPORAL_CLI` 指定可执行文件。回归使用临时数据库和模拟 Activity，覆盖首次通过、反馈修复、重复反馈和发送结果不确定。真实试点分别见[首次通过](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/2)和[反馈修复](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/3)。

## 每次迭代的流程试验

在 Linux x64 上运行 `npm run experiment:setup` 安装固定版本的 Temporal CLI。执行 `npm run experiment` 后打开输出目录里的 `report.html`，或让 agent 读取同目录的 `manifest.json`。默认用当前提交和它的第一父提交作对照。也可以指定两个已提交的版本。

```bash
npm run experiment -- --base <基线提交> --candidate <候选提交>
```

每次试验从 Git 导出两版源码，为每一版安装其锁定的依赖，使用同一份试验驱动启动独立的本地 Temporal 服务。固定场景覆盖首绿、返修、重复候选和反馈结果不确定。两侧完整历史、查询结果和执行日志按场景保存。GitHub、Orca、批准与合并均由试验 Activity 模拟。实际交付仍由产品入口执行。

报告列出产品提交、工作流及依赖锁摘要、试验驱动版本、Worker 构建、业务步骤与对应历史事件。先看各场景的首处分叉，再用事件编号核对原始记录。缺少可比较历史时会显示原因。一侧已有工作流但场景失败，命令返回非零并保留已取得的证据。基线还没有该工作流时可以为候选建立首份记录。

本地记录默认位于 `$(git rev-parse --path-format=absolute --git-common-dir)/experiments/`，同仓库的工作树共享，重跑产生独立目录。需要指定位置时传 `--out <新目录>`。其他平台可用 `TEMPORAL_CLI` 指向现有的兼容 CLI。运行未提交的流程改动前，请先提交一个本地候选，报告会精确绑定该提交。

GitHub 在 PR 更新、推入 main 或手工触发时运行这组对照。新建或重新打开 PR 时与目标分支比较，随后每次更新优先与该 PR 的上一个候选比较。先前的提交通常可从 Git 历史取得；若强推后无法取得，使用目标分支并在 manifest 记录原因。main 推送使用推送前后的两个提交。完整证据包随 Actions 运行保留 90 天。默认分支启用归档工作流后，每次本仓 PR 或 main 试验的精简报告会追加到 `experiment-history` 分支，按提交、运行号与重试次数索引。
