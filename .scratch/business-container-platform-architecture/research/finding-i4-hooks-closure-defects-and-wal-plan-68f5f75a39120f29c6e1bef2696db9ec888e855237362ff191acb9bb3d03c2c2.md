# 调查事实记录：i4-hooks-closure-defects-and-wal-plan

## 稳定引用与适用基准

- 原决定：inv-baseline-i1-i4-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_1972f4f8599e / ctx_c6efee19034b
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：0e33e0ae4c6e42382d15cdf6c49842d13f4489ac:.scratch/business-container-platform-architecture/spec.md（blob 6ecacdfcab854d2ff76870e46c12d0fc41f9fc98）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

全仓当前 SQLite 均默认 rollback 无 WAL。实查暴露 3 项 Hook 性能/锁竞争存量缺陷：① stop-guard-hook 静态闭包达 18 文件 + smol-toml、最多 5 次 git、开 3 次库（claims 100ms，但两次调 openProjectStore 读 registry 各设 5000ms 忙等，远超 100ms 预算，且写 counter/lock 文件）；② pretool-guard-hook 虽热路径 5 文件零外部依赖、最多 3 次 git，但重复打开两次 registry.sqlite（各 200ms，连同 claims 共开 3 次库）；③ clarification-hook 静态闭包 18 文件 + smol-toml、6-7 次 git，且持 registry 5000ms 期间调用外部 Orca 与 git status（另开 claims 2000ms）。git-hook-check 最干净（自包含 4 文件零依赖、只开 claims 10s 且 fail-closed）。已设计完整实测方案：覆盖非 root 真实 UID、0500/0555 只读目录、有无活跃 RW 连接的 WAL 权限矩阵，以及 N>=100 冷热 p50/p95/p99 与 4 类锁竞争压测。

## 受影响条目

- {
  "id": "D5",
  "reason": "暴露三端 Hook 存量缺陷：stop-guard-hook 与 clarification-hook 静态闭包 18 文件+smol-toml 且超预算忙等，pretool-guard-hook 重复打开 registry.sqlite"
}
- {
  "id": "D9",
  "reason": "明确 WAL 跨 UID（非 root/0500/0555/有无活跃 RW 连接）、冷热 p50/p95/p99(N>=100) 与 4 类锁竞争实测方案，源仓 claims 维持 rollback"
}
- {
  "id": "D12",
  "reason": "消除 Hook 长持库与重复开库是缩短锁竞争尾延迟的直接前置收益"
}
- {
  "id": "D15",
  "reason": "C4 Hook 传递闭包审计需把 stop-guard-hook 与 clarification-hook 的 18 文件+smol-toml 存量胖闭包纳入分步收口"
}

## 已回答的调查问题

- I4 "stop-guard-hook（100ms）、pretool-guard-hook（200ms）、git-hook-check（10s）与 clarification-hook 打开 SQLite 的只读目录权限、真实 UID、冷热路径与锁竞争实测方案应如何设计？"

## 原始证据

来源："src/control/stop-guard-hook.mjs, src/control/pretool-guard-hook.mjs, src/control/git-hook-check.mjs, src/control/clarification-hook.mjs (commit 4449fafa2b2ecc7e3fa64d185321b98f9a6c9486)"

```text
worker_done ctx_c6efee19034b (Node v24.19.0 / SQLite 3.53.3): 全仓默认 rollback；stop-guard-hook 18 文件+smol-toml、5 次 git、开 3 次库（registry 2x5000ms 远超 100ms 预算且写 counter/lock）；pretool-guard-hook 热路径 5 文件零依赖但重复开两次 registry（各 200ms）；git-hook-check 4 文件零依赖只开 claims 10s fail-closed；clarification-hook 18 文件+smol-toml、6-7 次 git、持 registry 5000ms 期间调 Orca 与 git status 另开 claims 2000ms。
```
