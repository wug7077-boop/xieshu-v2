# 调查事实记录：r2-i1-live-baseline-suites

## 稳定引用与适用基准

- 原决定：inv-live-bench-4449faf-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_57ed8ace7720 / ctx_6595e347b672
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：e97b3dd3711f71166f7dc85b1e79340b804b6ceb:.scratch/business-container-platform-architecture/spec.md（blob 7dc8dc0fd5b013159710e06b0375e23cfa14d78d）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

4449faf 隔离基线实跑核心套件全绿：npm ci --ignore-scripts (9.95s, 218 包)、npm run check:architecture (5.02s, 249 模块/987 依赖)、npm test (220.94s, 771 通过/1 跳过/0 失败，仅跳过 Stop 延迟门禁)、npm run test:integration (567.17s, issue-continuation: wakes=5/mergeWrites=1/unexpectedWrites=0)、npm run experiment (578.12s, base 4e47a54b vs candidate 4449faf 均 16/16 passed 且 same=16，32 份捕获 SHA-256 全核对，并在宿主 4328/4330 不可达的网络命名空间跑通 S11 npm run task -- --issue 17)。暴露存量问题：单独启用现有 Stop 延迟门禁失败（exit=1，5 轮各 10 次 P95 分别为 152.0/189.8/215.9/233.0/252.3 ms，中位数 215.9 ms > 200 ms 门槛，主机负载 14.83/16.43/13.74）；另存在 Node [DEP0176] fs.F_OK 弃用告警。

## 受影响条目

- {
  "id": "D1",
  "reason": "在私有网络命名空间（宿主 4328/4330 不可达）下实跑验证 16 场景及 S11 npm run task 独立路径全绿"
}
- {
  "id": "D16",
  "reason": "固化 4449faf 基线退出状态与耗时作为微步 1.1 前置对照"
}

## 已回答的调查问题

- I1 "4449faf 基线上实跑 npm run check:architecture、npm test、npm run test:integration、npm run experiment（16 场景）及停 4328 独立验证路径的精确通过状态、耗时与已暴露的存量失败/告警是什么？"

## 原始证据

来源：".scratch/business-container-platform-architecture/research/baseline-4449faf-live/report.md (source: /tmp/xieshu-task_57ed8ace7720/report.md, experiment 2026-12-04T02-42-27-898Z-4b94ca30)"

```text
check:architecture exit 0 (5.02s, 249 modules/987 deps); npm test exit 0 (220.94s, 771 pass / 1 skip / 0 fail); Stop latency gate exit 1 (median P95 215.9 ms > 200 ms); test:integration exit 0 (567.17s); experiment exit 0 (578.12s, base=16 passed, candidate=16 passed, same=16, isolated netns 4328/4330 unreachable).
```
