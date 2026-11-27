# 资料交付与主题结项的验收摘要

本页记录 #80 的原始反例、#81 的核验依据和合入后需要回读的资料。维护者从[里程碑进度页](../../docs/other/progress.md)进入。[工单 #81](https://github.com/wug7077-boop/xieshu-v2/issues/81)

## #80 的真实交付

2026-11-26，文档 PR #80 开放时，本地跟踪引用 `refs/remotes/origin/docs/requirement-clarification-draft` 已收录评审提交 `846f19b5a868846488c308cb2e23cbf7b8bdd05d`。旧结项检查返回 `archived: true` 和 `mustRetainTree: false`。同次观察的 `main` 指向 `25fa27b98908024da83a21b07a7988d10e74f7f8`，其中缺少 `.scratch/requirement-clarification/spec.md`。维护者当时还不能从目标分支进入主题方案。[开放时的目标分支快照](https://github.com/wug7077-boop/xieshu-v2/tree/25fa27b98908024da83a21b07a7988d10e74f7f8)

GitHub 于 11:40:34 UTC 将该 PR 合入 `main`，返回合并提交 `e8f22a349cbce12f3ce9d2d729611bbed51c7067`。原始回读记录列出五份主题材料（方案、设计、流程图、全局开关草稿和 C2 调查记录），另有操作指南和进度页。七个文件的 Git blob 均与上述评审提交匹配。此次为普通合并。[PR #80](https://github.com/wug7077-boop/xieshu-v2/pull/80) · [该次合入的读者入口](https://github.com/wug7077-boop/xieshu-v2/blob/e8f22a349cbce12f3ce9d2d729611bbed51c7067/docs/other/progress.md)

三份原件保存在验收主机的 `~/.local/state/xieshu/clarification-global/` 下。开放时的观察见 `pr80-close-vs-publication.json`，合并回执见 `pr80-merge-receipt.json`，按路径记录的七个 blob 见 `pr80-main-path-proof.json`。在含上述 Git 对象的本仓可重核：

```sh
base=25fa27b98908024da83a21b07a7988d10e74f7f8
reviewed=846f19b5a868846488c308cb2e23cbf7b8bdd05d
merged=e8f22a349cbce12f3ce9d2d729611bbed51c7067

# 预期依次为缺少方案、列出七个改动路径、所列路径均无内容差异。
git ls-tree "$base" .scratch/requirement-clarification/spec.md
git diff --name-only "$base" "$merged"
git diff --exit-code "$reviewed" "$merged" -- .scratch/requirement-clarification \
  docs/how-to/requirement-clarification.md docs/other/progress.md
```

## #81 的验收依据

B/C1 调查在 `e8f22a349cbce12f3ce9d2d729611bbed51c7067` 上追查了旧 close 对调查决定的影响。C2 在同一基准上用临时 Git 仓复现 squash 和 rebase。在两种历史中，原候选均不在目标 tip 的祖先链上，合并结果可达且材料 blob 相符。共享进度页追加无关里程碑后，原链接仍指向约定文件。少写一层 `../` 则落到 `docs/.scratch/`。C2 还在隔离的 SQLite 中复现了同范围 finding 从零增至一条而 epoch 保持为 1。Orca、403、404 和超时均使用夹具响应。[B/C1 固定调查记录](https://github.com/wug7077-boop/xieshu-v2/blob/691dd70758fb4c74d3cf504d6fdcfcf97e8d2457/.scratch/document-delivery-closure/research/finding-bc1-490224db83223edce7e8cea017d3d3f5d72ecf8d108eac7f097a5221fd2de6d1.md) · [C2 固定调查记录](https://github.com/wug7077-boop/xieshu-v2/blob/691dd70758fb4c74d3cf504d6fdcfcf97e8d2457/.scratch/document-delivery-closure/research/finding-c2-84567fc64ed0b5abbb5934daaa40732ea695c61bb584adfdcc61ab5f9664e907.md)

在本次实现的 `observeDeliveryGroup` 上以生产读取接口复核了两组真实 GitHub 数据。第一组按原仓、PR #80、目标分支 `main` 和评审提交读取，在同一合并 tip 从进度页直达方案、流程图和全局开关草稿。以方案为读者入口，又核实了设计、C2 调查记录、使用指南和进度页，七个文件及其入口均返回 `delivered`。第二组读取 #81 的远端固定引用，解引用提交为 `691dd70758fb4c74d3cf504d6fdcfcf97e8d2457`。B/C1 与 C2 的实见 blob 分别为 `af78f06ad8648921babcbba11fb25fda7a265224` 和 `f9bb75646f7322f2cdcb4d31c9b369cb68a26587`，两项均返回 `delivered`。[PR #80 的文件](https://github.com/wug7077-boop/xieshu-v2/pull/80/files) · [固定版本的调查目录](https://github.com/wug7077-boop/xieshu-v2/tree/691dd70758fb4c74d3cf504d6fdcfcf97e8d2457/.scratch/document-delivery-closure/research)

### 本地候选回归

以下命令在本单实施树通过 30 项测试，其中公开控制端测试 12 项。测试使用临时 Git 仓、隔离 SQLite 和模拟托管端响应，独立进程重试使用原数据库；上一段的两组只读核对另行访问了真实 GitHub。

```sh
node --test test/clarification-control.test.mjs test/clarification-inventory.test.mjs \
  test/clarification-remote.test.mjs test/clarification-evidence.test.mjs
```

| 验收项 | 复核结果 |
| --- | --- |
| AC1 | 盘点包含已跟踪文件、索引中新加的文件和已登记 finding。遗漏资料时报告其路径，来源内容与 blob 不符时拒绝登记。[盘点测试](../../test/clarification-inventory.test.mjs) |
| AC2 | 本地归档已覆盖 HEAD 且 PR 仍开放时，主题可续办、须留树。原版仍可记录 finding，pending 调查保留原决定。错绑仓库、PR、base、评审版本以及关闭未合均有对应结果。[控制端测试](../../test/clarification-control.test.mjs) · [托管回读测试](../../test/clarification-remote.test.mjs) |
| AC3 | 临时仓的 squash 和 rebase 均按合并结果在目标分支的可达性核对。无关里程碑追加后原链接继续有效，少一层目录、错误 blob 和缺文件分别定位到资料项。[托管回读测试](../../test/clarification-remote.test.mjs) |
| AC4 | 固定引用支持附注标签解引用。重写、删除、权限不足、存在性不明和离线均有诊断。另起进程沿原约定核对，仍能回查最近有效凭据。[托管回读测试](../../test/clarification-remote.test.mjs) · [控制端测试](../../test/clarification-control.test.mjs) |
| AC5 | 挂起远端读取后分别修订草稿、添加同范围 finding、改去向，旧观察均只落入原版。close 重新检查本地唯一副本。[控制端测试](../../test/clarification-control.test.mjs) |
| AC6 | 已交付时本地唯一副本仍受保护，显式放弃单列并保留唯一文件，既有结项与自由文本去向仍可按原文回查。控制端独立运行，原调查决定可按原入口回读。[控制端测试](../../test/clarification-control.test.mjs) · [本地留树测试](../../test/clarification-evidence.test.mjs) |

### #83 旧结项重办

在 `e8f22a349cbce12f3ce9d2d729611bbed51c7067` 的公开控制端保存草稿、提交资料，将本地跟踪引用指向 HEAD 后用自由文本去向办理 close。旧结项的 `dirty` 为空，`mustRetainTree` 为 false。在同一树新增唯一未跟踪文件 `unique-after-close.log`，用新版控制端和原数据库重办。此次 close 的 `mustRetainTree` 为 true，`dirty` 点名该文件。open 显示远端凭据待核对，history 回读的原结项与旧控制端返回值逐字段一致。使用临时 Git 仓与 SQLite，Orca 读回由夹具提供。将 `XIESHU_TEST_LEGACY_CHECKOUT` 设为上述旧提交的检出目录，运行 `node --test --test-name-pattern="#83" test/clarification-control.test.mjs` 可复播此升级路径。浅检出的日常 CI 使用相同结构的历史记录。[控制端回归断言](../../test/clarification-control.test.mjs)

## #85 在 #84 主线上复验

本轮在 #84 合并提交 `1c836a879543c79a0c7f2664ba70dd0d5168e7de` 上接续 #83 的实现。按上一节的命令将旧控制端检出目录指定为该提交，可复验自由文本结项后新出现唯一原件的升级路径。三端会话 Hook 与资料核对共用仓级开关。[会话 Hook 测试](../../test/clarification-hook.test.mjs)

## 本单的资料去向

主 Agent 负责将[工单方案](spec.md)、[冻结的详细设计](research/document-lifecycle-review.md)、[完整双泳道流程图](flow-diagram.html)、[设计附图](document-lifecycle-flow.html)和本摘要发布至本仓 `main`。方案和完整图分别沿用 `691dd70758fb4c74d3cf504d6fdcfcf97e8d2457` 下同名文件的 blob；详细设计与附图取自 `7ba73376dc7da929d06d2806510a72436a3add4f` 的 `.scratch/requirement-clarification/`。两份调查结论归档在本仓远端 `refs/heads/xieshu/clarification/document-delivery-closure`，固定提交为 `691dd70758fb4c74d3cf504d6fdcfcf97e8d2457`，原始运行日志沿用各调查记录内的归档位置。

2026-11-27 的候选验收通过 GitHub 只读 API 回读了 PR #80、远端 `refs/heads/main` 和同一 tip 的完整文件树。所见 tip 为 `e8f22a349cbce12f3ce9d2d729611bbed51c7067`，#80 七个 blob 全部匹配。本单的方案、完整流程图及摘要当时均待合入；在本地候选已从进度页逐项解析到约定文件，上述四份固定来源材料的 blob 均匹配。[该 tip 的文件树](https://github.com/wug7077-boop/xieshu-v2/tree/e8f22a349cbce12f3ce9d2d729611bbed51c7067)

合入后由主 Agent 记录实际文档 PR、评审提交、合并回执和所见 `main` tip，在该 tip 回读文件内容、链接目的地与本摘要，再结合本地唯一副本办理主题结项、登记留树原因。[操作指南](../../docs/how-to/requirement-clarification.md)
