# 协枢 v2

面向仓库交付的单一产品。Orca 负责执行会话及工作树，领域规则核对任务、候选与决定，Temporal 负责等待和恢复。真实 PR 演练使用私有仓库 [xieshu-v2-pilot](https://github.com/wug7077-boop/xieshu-v2-pilot)。

## 开发与验证

Node.js 24。运行 `npm ci --ignore-scripts` 和 `npm test`。领域规则位于 `src/domain`，Temporal workflow 位于 `src/engine`，GitHub 副作用由 `src/github` 实现。工作流历史使用原类型和 Activity 名称，以便重放既有实例。

`npm run replay:v1 -- --lab <演练仓库> --round r004 --round r007` 逐步对照 v1 的历史观察。检测到处置差异时命令返回 1，输出每行差异的原因。真实试点的原始运行、工作区绑定和人工决定保存在操作员本机。

首版基线源自 [旧仓固定提交](https://github.com/wug7077-boop/dsh-xieshu/commit/31836ad6eb2e7748b49bf1ecd151aaa3bc68d595)。试点候选审批后由 GitHub 按完整 SHA 合并。[试点 PR](https://github.com/wug7077-boop/xieshu-v2-pilot/pull/1)
