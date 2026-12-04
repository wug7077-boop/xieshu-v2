# 调查事实记录：r2-i2-hooks-latency-and-failopen-defect

## 稳定引用与适用基准

- 原决定：inv-live-bench-4449faf-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_57ed8ace7720 / ctx_6595e347b672
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：e97b3dd3711f71166f7dc85b1e79340b804b6ceb:.scratch/business-container-platform-architecture/spec.md（blob 7dc8dc0fd5b013159710e06b0375e23cfa14d78d）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

120 样本冷/热与 4 类 60ms 锁竞争实测完成：冷路径 p50/p95/p99 分别为 stop-guard-hook 143.2/340.4/382.2ms、pretool-guard-hook 125.1/226.3/272.9ms、git-hook-check 131.5/272.9/314.6ms、clarification-hook 137.2/259.6/379.4ms；热路径分别为 51.8/119.6/165.1ms、16.4/33.9/41.6ms、31.6/64.2/71.1ms、33.9/73.6/106.9ms。重大 A 类存量缺陷实测复现：在 350ms 独占锁探针下，claims/EXCLUSIVE 使 stop-guard-hook 从 block 退化为静默 allow(113.44ms)，registry/claims EXCLUSIVE 使 pretool-guard-hook 从 deny 退化为静默 pass(238.99ms/220.01ms)；2.3s claims 独占锁使 clarification-hook 在已认领普通 feature 写者树上从 skip:delivery-writer-worktree 误变为 inject:plugin-enabled(2.08s)；仅 git-hook-check 在 10.3s 独占锁下坚持 fail-closed(10.04s 拦截)。

## 受影响条目

- {
  "id": "D5",
  "reason": "实测首次复现高危安全缺陷：350ms 独占锁下 stop-guard-hook 静默放行(block->allow)、pretool-guard-hook 静默放行(deny->pass)、2.3s 独占锁下 clarification-hook 在活跃写者树上由 skip 误变 inject"
}
- {
  "id": "D15",
  "reason": "实测本地传递闭包：Stop 18、PreTool 9、Git 4、Clarification 18；Stop 与 Clarification 经 project-store 静态拉入 wake-outbox，三会话 Hook 均拉入 smol-toml"
}

## 已回答的调查问题

- I2 "在隔离临时库与真实 Node v24.19.0 / SQLite 3.53.3 环境下，stop-guard-hook、pretool-guard-hook、git-hook-check 与 clarification-hook 的冷启动/热路径（N>=100）及 4 类写锁竞争场景的实测 p50/p95/p99 延迟各是多少？"

## 原始证据

来源：".scratch/business-container-platform-architecture/research/baseline-4449faf-live/hook-summary.json, hook-saturation.json, hook-closure.json"

```text
Cold N=120 p50/p95/p99(ms): stop 143.17/340.44/382.16, pretool 125.12/226.28/272.87, git 131.52/272.94/314.58, clarification 137.21/259.60/379.38. EXCLUSIVE-350ms probe: claims/stop->allow(113.44ms), registry/pretool->pass(238.99ms), claims/pretool->pass(220.01ms); EXCLUSIVE-2.3s claims/clarification->inject:plugin-enabled(2.08s vs skip:delivery-writer-worktree). Closure modules: Stop 18, PreTool 9, Git 4, Clarification 18.
```
