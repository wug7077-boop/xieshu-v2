# 调查事实记录：i2-4328-surface-and-cli-branches

## 稳定引用与适用基准

- 原决定：inv-baseline-i1-i4-v1
- Run / 任务 / 派工：run_abfc662290f9 / task_1972f4f8599e / ctx_c6efee19034b
- 仓库 / 主题："wug7077-boop/xieshu-v2" / "business-container-platform-architecture"
- 固定草稿：0e33e0ae4c6e42382d15cdf6c49842d13f4489ac:.scratch/business-container-platform-architecture/spec.md（blob 6ecacdfcab854d2ff76870e46c12d0fc41f9fc98）
- 冻结代码基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 回报基准："4449fafa2b2ecc7e3fa64d185321b98f9a6c9486"
- 边界影响：same-scope

## 结论

4328 现有 14 包确有 4 套取数路径（experiment-* 走记录服务/Temporal、ci-panorama 走 gh、project-console/gate-diagnostics/precommit-workbench 走 spawn bin/project.mjs、communication/issue-observer 走 4330 HTTP）。createControlPage（packages/communication/src/http.mjs:50-125）精确拆分边界：安全头/HostOrigin/308/静态 assets + withNavigation/readJson 归 workbench-shell 服务端壳；isControlEnd + credentialFile 绑定 + routes 白名单 + Bearer fetch + 503 归 C2 daemon-client，彻底切断 issue-observer/src/index.mjs:2 对 communication 横向边。三处 spawn bin/project.mjs 共 33 分支（project-console 下 project-admin 9 读 4 写、document-governance 3 读 1 写、flow-plugins 6 读 3 写；gate-diagnostics 4 读 + 2 smoke；precommit-workbench 4 读 + 2 写），其中 injection apply / smoke / git-hooks install-uninstall 属高权执行器留原通道，其余写控稳态按微步切 4330 HTTP。

## 受影响条目

- {
  "id": "D2",
  "reason": "核实 createControlPage 精确拆分面（packages/communication/src/http.mjs:50-125）与 33 个 bin/project.mjs 分支归类（高权执行器 vs 4330 稳态写控）"
}
- {
  "id": "D15",
  "reason": "切断 packages/issue-observer/src/index.mjs:2 对 communication 横向边并验证浏览器零凭据"
}

## 已回答的调查问题

- I2 "packages/issue-observer 与 packages/communication 共享 createControlPage 的精确拆分边界（workbench-shell 服务端壳 vs C2 daemon-client），以及 project-console / gate-diagnostics / precommit-workbench 调用 bin/project.mjs 的完整用例清单是什么？"

## 原始证据

来源："packages/communication/src/http.mjs:50-125, packages/issue-observer/src/index.mjs:2, packages/project-console, packages/gate-diagnostics, packages/precommit-workbench, bin/project.mjs (commit 4449fafa2b2ecc7e3fa64d185321b98f9a6c9486)"

```text
worker_done ctx_c6efee19034b: 4328 14 包 4 套取数路径核实；createControlPage(packages/communication/src/http.mjs:50-125) 拆分边界明确；三处 bin/project.mjs 调用共 33 分支（project-admin 9读4写、document-governance 3读1写、flow-plugins 6读3写、gate-diagnostics 4读+2smoke、precommit-workbench 4读+2写），高权执行器（injection apply/smoke/git-hooks install-uninstall）留原通道，其余写控稳态切 4330。
```
