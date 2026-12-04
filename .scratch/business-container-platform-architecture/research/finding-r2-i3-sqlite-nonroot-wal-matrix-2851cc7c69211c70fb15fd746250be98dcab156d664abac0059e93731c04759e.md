# 调查事实记录：r2-i3-sqlite-nonroot-wal-matrix

## 稳定引用与适用基准

- 原决定：inv-live-bench-4449faf-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_57ed8ace7720 / ctx_6595e347b672
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：e97b3dd3711f71166f7dc85b1e79340b804b6ceb:.scratch/business-container-platform-architecture/spec.md（blob 7dc8dc0fd5b013159710e06b0375e23cfa14d78d）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

在 Linux UID/GID 1000、SQLite 3.53.3 上对 registry 与 writer-claims 两套真实表完成 72 项实测（两库结果完全一致）：① 0500/0555 只读目录下，Rollback 干净态 RO 可读，脏事务 SIGKILL 留 hot journal 时 RO 失败 776（保持崩溃未恢复前保护）；② 0500/0555 下，WAL 干净无 sidecar 首次连接时 RO 和 RW 在首次查询即失败（SQLite 1544），已提交崩溃仅 WAL 缺 SHM 时 RO/RW 均失败（SQLite 14）；③ 0700 下首次 RO 连接也会创建 WAL/SHM 并留存，有 RO 存活时最后 RW 离开不会清理 sidecar（需下一次独立 RW 打开再关闭清理）。结论：源仓 writer-claims.sqlite 继续保持 rollback；registry.sqlite 若存在只读目录 Hook 且无常驻 RW 连接，当前矩阵不支持盲切 WAL。

## 受影响条目

- {
  "id": "D9",
  "reason": "72 项非 root(UID 1000) SQLite 3.53.3 实测实锤：0500/0555 只读目录干净 WAL 首次查询 RO/RW 均失败 1544，缺 SHM 崩溃均失败 14，RO 存活时末 RW 离开会留存 sidecar；源仓 writer-claims 必须维持 rollback，registry 须先缩事务并核实部署权限再定 WAL"
}

## 已回答的调查问题

- I3 "在非 root 真实 UID 下，SQLite 3.53.3 对 rollback vs WAL 在 0500/0555 只读目录、首次打开、末连接退出清理 sidecar、有无活跃 RW 连接与崩溃恢复矩阵上的实测结果是什么？（分别评估 registry.sqlite 与源仓 writer-claims.sqlite）"

## 原始证据

来源：".scratch/business-container-platform-architecture/research/baseline-4449faf-live/wal-matrix.json, report.md#I3"

```text
UID 1000 / SQLite 3.53.3 (66 existing + 6 create probes across 0700/0500/0555): WAL clean no-sidecar under 0500/0555 -> RO & RW fail SQLite 1544; WAL crash missing SHM under 0500/0555 -> RO & RW fail SQLite 14; WAL last RW exits while RO alive -> sidecars persist until next standalone RW open/close; Rollback clean under 0500/0555 -> RO reads ok, hot journal -> RO fails 776.
```
