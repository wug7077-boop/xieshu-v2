# 需求澄清：A 与 A→B

本指南介绍 `requirement-clarification`：A 维护需求草稿；经操作员签署整版后，A→B 在独立 Orca 工作树按固定草稿和代码基准做受限只读调查，再将证据交回 A。两者共用一个仓级开关。此能力不替代既有 A→D/EF/O 流程，旧流程及入口保持原样。

## 启用与权限

从可信协枢控制树运行，并将 `XIESHU_PROJECT_STATE` 固定为候选写入权限之外的可信绝对路径；所有命令沿用同一状态库：

```sh
export XIESHU_PROJECT_STATE=/secure/control/state/projects.sqlite
npm run --silent project -- flow-plugins enable requirement-clarification --repository owner/repo
```

目标仓须先登记。工作台「流程插件」只管理按仓开关，不编辑草稿、不批准、不签署、不派发。SQLite 状态库和操作员签署私钥须在候选写权限之外。授权公钥允许读取，但只能由可信控制端配置，不能由候选写入者改动。公钥路径为：

```text
dirname(XIESHU_PROJECT_STATE)/clarification-authorities/owner/repo.pub
```

例如仓库 `acme/service` 对应 `clarification-authorities/acme/service.pub`。按仓库实际部署保护状态目录与私钥权限。

### 会话 Hook 自动感知与注入（Claude / Codex / Antigravity）

本仓已内置 `.claude/settings.json`（`UserPromptSubmit`）、`.codex/hooks.json`（`UserPromptSubmit`）与 `.agents/hooks.json`（`PreInvocation`），统一调用 `bin/clarification-hook.mjs`。其他已登记仓库可通过以下命令在目标工作树根目录安装、查看或卸载三端会话 Hook：

```sh
npm run --silent project -- clarification-hooks install /path/to/target-repo
npm run --silent project -- clarification-hooks status /path/to/target-repo
npm run --silent project -- clarification-hooks uninstall /path/to/target-repo
```

Hook 全程只读 SQLite 状态库（文件不存在时静默返回 `{}`，不创建数据库）：

- 仓库已登记且启用 `requirement-clarification` 时，向主协调会话自动注入 `grilling` 指引、在途未结项主题与 `clarification open/save` 命令，无需人工提醒或模型自行查开关；同一状态按会话轨迹去重，停用后在下一轮对话即时停止。
- 自动跳过正式交付分支（`xieshu/issue-*` 等非 `xieshu/clarification/*` 分支）、持有活跃写入占用的工作树（`writer-claims.sqlite`）、分离 HEAD / `*-smoke` 临时树、`A→B` 调查目标树以及 Orca 派发的子 worker 会话。

## A：保存和回读草稿

CLI 的主题参数是小写 slug。首次打开：

```sh
REPO=owner/repo
TOPIC=service-timeout
npm run --silent project -- clarification open "$REPO" "$TOPIC"
```

`save` 输入由 `expectedVersion` 和 `draft` 组成。首次保存用 `null`。以下是可供 `preview` 的完整最小草稿，保存为 `save.json`：

```json
{
  "expectedVersion": null,
  "draft": {
    "title": "服务超时后的重试行为",
    "context": "调用方会在请求超时后重试。",
    "goal": "明确重试时是否复用原操作。",
    "boundaries": ["仅调查客户端重试与幂等键行为"],
    "examples": ["第一次请求超时，随后以相同幂等键重试"],
    "items": [
      {
        "id": "D1",
        "status": "open",
        "kind": "fact-dependent",
        "scopeAffecting": true,
        "text": "服务端是否按幂等键复用第一次请求结果？",
        "branches": [
          {"when": "复用", "meaning": "重试返回第一次请求的结果"},
          {"when": "不复用", "meaning": "重试可能再次执行操作"}
        ],
        "userDecision": "调查后由用户决定是否要求重试复用原结果"
      }
    ],
    "investigation": {
      "objective": "查明当前服务对该幂等键的处理方式",
      "permissions": ["只读源码、测试和配置"],
      "questions": ["幂等键在哪里生成、校验和保存？"]
    },
    "recordingMode": "per-item"
  }
}
```

保存并回读整版供用户确认：

```sh
npm run --silent project -- clarification save "$REPO" "$TOPIC" save.json
npm run --silent project -- clarification open "$REPO" "$TOPIC"
```

`save` 返回新 `version`；后续编辑用最近一次 `save` 返回的版本作 `expectedVersion`。发生版本冲突或遗漏回执时用 `open` 取回当前版本。保存和逐条确认不等于整版调查放行。影响边界的未决项须标明 `product` 或 `fact-dependent`；纯产品取舍留在 A 决定。

## A→B：预览、签署与派发

选择一棵独立于 A 主题树的 Orca 工作树，取得其原生 `identity.key` 和被调查代码的完整 40 位基准 SHA。可使用已有独立 Orca 树；主 Agent 也可按需开临时验证树。B 根据固定草稿和基准只读调查并回报证据。

维护者同意整版后，准备 `preview.json`：

```json
{
  "decisionId": "retry-idempotency-v1",
  "targetIdentity": "<Orca identity.key>",
  "codeBase": "<40 位完整代码基准 SHA>"
}
```

`runId` 可选；若提供须为现有原生 Run ID。将完整预览输出保存为文件，操作员据此核对整版 Markdown、草稿 commit/path/blob、调查范围、目标树、基准和可选 Run：

```sh
node bin/project.mjs clarification preview "$REPO" "$TOPIC" preview.json > preview-result.json
```

操作员在候选写入权限之外离线保管并使用 Ed25519 私钥。生成密钥及按注册表路径配置公钥的示例：

```sh
umask 077
openssl genpkey -algorithm Ed25519 -out /secure/operator/clarification-ed25519.key
AUTHORITY_DIR="$(dirname "$XIESHU_PROJECT_STATE")/clarification-authorities/owner"
install -d -m 700 "$AUTHORITY_DIR"
openssl pkey -in /secure/operator/clarification-ed25519.key -pubout -out "$AUTHORITY_DIR/repo.pub"
```

签名对象必须是 `preview-result.json` 内 `signingText` 的精确 UTF-8 字节，不加 BOM 或末尾换行。先写入常规文件，再传给 `openssl pkeyutl -rawin` 的 `-in`：

```sh
jq -jr '.signingText' preview-result.json > signing.txt
openssl pkeyutl -sign -rawin -inkey /secure/operator/clarification-ed25519.key -in signing.txt \
  | openssl base64 -A > signature.txt
```

将预览返回的 `decisionId`、`revision` 和 `signature.txt` 完整 Base64 内容写入 `release.json`：

```json
{
  "decisionId": "retry-idempotency-v1",
  "revision": "<preview 返回的 revision>",
  "signature": "<signature.txt 的完整 Base64 内容>"
}
```

签署并派发：

```sh
npm run --silent project -- clarification release "$REPO" "$TOPIC" release.json
npm run --silent project -- clarification dispatch "$REPO" "$TOPIC" retry-idempotency-v1
```

CLI 输入格式以 `src/control/requirement-clarification.mjs`、`src/control/investigation-release.mjs`、`src/control/investigation-dispatch.mjs`、`src/control/clarification-session.mjs`、`src/control/clarification-evidence.mjs` 和 `src/domain/clarification-draft.mjs` 为准。

## 核对、记录与结项

派发结果不明时沿原决定查询，不创建新 ID 或重发：

```sh
npm run --silent project -- clarification status "$REPO" "$TOPIC" retry-idempotency-v1
```

如返回 `pending-reconciliation`，保留 `operationKey`，再次用同一决定运行 `status`。控制端以 `worker-start --full` 取得成功回执中的原请求 UUID，也从失败回执保存可用的请求、Run、Task 或 Dispatch ID。跨进程恢复时按原键查询，例如 `orca orchestration request-show --request <UUID> --full`。只有核对冻结简报、目标树和实际投递证据后，状态才转为 `delivered`。

B 完成后，`record.json` 的关键字段如下：

```json
{
  "baseline": {
    "decisionId": "retry-idempotency-v1",
    "dispatchId": "<原派发 ID>",
    "reportedSha": "<与 preview codeBase 相同的 40 位 SHA>"
  },
  "conclusion": "当前服务按幂等键返回第一次请求结果。",
  "affectedItems": ["D1"],
  "boundaryImpact": "same-scope",
  "evidence": {
    "location": "src/idempotency.mjs:42 与 test/idempotency.test.mjs:18",
    "text": "记录实际核对到的源码或测试事实。"
  }
}
```

`boundaryImpact` 只能是 `same-scope` 或 `boundary-changed`；`findingId` 可选。`affectedItems` 必须非空，可用字符串或含 `id`、`path`、`title`、`reason` 的对象；`baseline.reportedSha` 必须等于绑定的代码基准。边界变化回到 A 整合证据、修订并保存草稿，再重新 preview 和签署。

```sh
npm run --silent project -- clarification record "$REPO" "$TOPIC" record.json
npm run --silent project -- clarification open "$REPO" "$TOPIC"
npm run --silent project -- clarification close "$REPO" "$TOPIC" close.json
```

`record` 将调查事实写入 A 主题树 `.scratch/<topic>/research/`；草稿在 `.scratch/<topic>/spec.md`。A 是主题资料唯一协调写入者，B 只回报事实。`open` 按原操作标记找回主题树；若原树暂不可用，保留状态并找回原树后重试，不会静默替换。`close.json` 必须含 `owner`、`destination`，可选 `archiveRef`（`refs/remotes/`、`refs/tags/` 或 `refs/heads/` 下的完整 Git ref）。`close` 只读 Git 状态，不删除工作树；若结果不确定，保留原状态和主题树，找回原身份后继续核对。长期资料按仓库资料治理归档；状态库和签署私钥不属于候选资料。

使用 GitHub tracker 时，主 Agent 将正式 Issue 引用的长方案提交到主题分支，并在 GitHub 回读该提交中的文档。里程碑验收后，从 `docs/other/progress.md` 链接主题入口和验收证据。若进度记录在独立分支，通过文档 PR 提交给主分支；交付回执列出文档提交、PR 及其实际合入状态。`clarification close` 返回的是本地资料归属和留树判断，远端提交和 PR 的结果需另行回读。[资料治理规则](../document-governance.md) · [#78 主题入口](../../.scratch/requirement-clarification/spec.md)
