import { recordNamingResult } from '../../../../src/control/worktree-naming.mjs';
import { existsSync } from 'node:fs';
import { observeWorktreeDisplayName } from '../../../../src/agents/worktree-name.mjs';
import { worktreeMarker, workerRole } from '../../../../src/domain/worktree-naming.mjs';
import { openProjectStore, projectStorePath } from '../../../../src/control/project-store.mjs';
const now = () => new Date().toISOString();
/** 在登记库上记录命名或绑定；没有登记库或写入失败时只告警，返回 null。 */
export async function withNamingStore(action, { warn = console.warn } = {}) {
  let store;
  try {
    const filename = await projectStorePath({ required: false });
    if (!filename || !existsSync(filename)) return null;
    store = openProjectStore(filename);
    return await action(store);
  } catch (error) {
    warn('工作树命名或绑定记录失败 ' + error.message);
    return null;
  } finally {
    store?.close();
  }
}

/** 既有树用于切片、整合或调查时记下绑定；不改显示名。 */
export async function noteWorktreeBindings(rows) {
  if (!rows.length) return;
  await withNamingStore(store => {
    for (const row of rows) store.putWorktreeBinding({ ...row, recordedAt: now() });
  });
}

export function saveIssueTreeNaming(store, request, plan, receipt, options) {
  // 续办与回读的回执不带命名结果：只按 Orca 现值归入，不写入；计划里没有显示名即建树时开关已停用。
  const { worktree: tree, naming = observeWorktreeDisplayName({ current: receipt.result.worktree.displayName,
    initialName: plan.workflowId, enableDisplayName: plan.displayName !== undefined }) } = receipt.result;
  const base = { repository: plan.repository, identity: tree.identity.key, source: 'intake', operationKey: plan.operationId,
    worktreeId: tree.id, path: tree.path, branch: tree.branch, marker: worktreeMarker('intake', plan.operationId),
    issue: plan.issue, title: request.issueCard?.title ?? request.issueTitle ?? null, plannedName: plan.displayName ?? null,
    initialName: plan.workflowId };
  return recordNamingResult(store, base, naming, options);
}

/** Worker 树的命名记录：角色与候选槽位只来自登记的委托。 */
export function delegationTreeNaming(record, parent, { tree }, naming) {
  const name = record.threadId + '-' + record.operationId;
  return { repository: record.repository, identity: tree.identity.key, source: 'delegation', operationKey: name,
    worktreeId: tree.id, path: tree.path, branch: tree.branch, marker: worktreeMarker('delegation', name), issue: record.issue,
    parentId: parent.tree.identity.key, parentName: parent.tree.displayName ?? null,
    role: workerRole(record.scope.kind, record.slot), slot: record.slot ?? null, round: record.round ?? null,
    plannedName: naming.plannedName, initialName: name };
}
