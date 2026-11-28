import { existsSync } from 'node:fs';
import { check } from '../agents/native-orca.mjs';
import { observeWorktreeDisplayName } from '../agents/worktree-name.mjs';
import { worktreeMarker, workerRole } from '../domain/worktree-naming.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

// 控制端按「仓库 + 原生身份 + 原操作键」保存每棵协枢树的命名结果，供工作台回读和补名续办。
const REASON_TEXT = Object.freeze({
  'plugin-disabled': '命名开关已停用，按开关跳过命名',
  'orca-rejected': 'Orca 拒绝了显示名操作或回读',
  'orca-timeout': 'Orca 显示名操作超时，回执不明',
  'receipt-unconfirmed': '显示名写入后未能从 Orca 回读确认',
  'binding-mismatch': '工作树身份、原操作标记或分支已变化',
  'not-applied': '原树仍使用协枢初始名称，尚未应用命名',
  'manual-name': '已有手动命名，保留原名',
  'already-set': 'Orca 显示名已是目标值',
  'orca-readback': '已由 Orca 回读确认',
  'name-reverted': '显示名在确认后被改回，需要重新补名',
  'unverified-source': '归属来源待确认，保留原名',
  'unrecorded': '仍使用协枢初始名称，尚未记录命名结果',
  'no-planned-name': '缺少可用的标题或主题，未生成显示名',
});
const STATES = new Set(['confirmed', 'pending', 'skipped', 'preserved']);
const now = () => new Date().toISOString();
const compact = record => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
const detail = value => typeof value === 'string' && value ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300) : null;

export const namingReasonText = reason => REASON_TEXT[reason] ?? reason ?? null;

export function namingView(record) {
  if (!record) return null;
  const { repository, identity, operationKey, source, state, reason, plannedName, observedName, attempts, updatedAt, confirmedAt,
    issue, topic, planId, role, slot, path, branch } = record;
  return { repository, identity, operationKey, source, state, reason, reasonText: namingReasonText(reason), detail: detail(record.detail),
    plannedName, observedName, attempts, updatedAt, confirmedAt, issue, topic, planId, role, slot, path, branch };
}

export function saveWorktreeName(store, record, { at = now() } = {}) {
  const previous = store.worktreeName(record.repository, record.identity);
  // 一个原生身份只对应一个建树操作：续办沿原操作键，不改绑到别的操作。
  check(!previous || previous.operationKey === record.operationKey, '工作树身份已绑定另一命名操作');
  const saved = { ...compact(previous ?? {}), ...compact(record), createdAt: previous?.createdAt ?? at, updatedAt: at };
  store.putWorktreeName(saved);
  return saved;
}

/** 把一次命名或回读结果并入原记录；失败只改变状态与原因。 */
export function recordNamingResult(store, base, result, { at = now() } = {}) {
  const previous = store.worktreeName(base.repository, base.identity);
  // 计划名称在首次记录时固定；续办只回读时按 Orca 现值归入已生效、仍用初始名称或人工命名，不改名。
  const plannedName = previous?.plannedName ?? base.plannedName ?? null;
  const current = result.displayName ?? null;
  const outcome = result.status !== 'observed' ? result : !plannedName ? { status: 'pending', reason: 'no-planned-name' }
    : current === plannedName ? { status: 'confirmed', reason: 'already-set' }
    // 回读仍是初始名称：回读不给出新的原因，沿用上次记下的待补原因。
    : !current || current === base.initialName ? { status: 'pending', reason: previous?.state === 'pending' ? previous.reason : 'not-applied',
      detail: previous?.state === 'pending' ? previous.detail : null }
    : { status: 'preserved', reason: 'manual-name' };
  const confirmed = outcome.status === 'confirmed';
  return saveWorktreeName(store, { ...base, plannedName,
    state: STATES.has(outcome.status) ? outcome.status : 'pending',
    reason: outcome.reason ?? (confirmed ? 'orca-readback' : 'not-applied'),
    detail: confirmed ? null : detail(outcome.detail),
    observedName: result.status === 'observed' ? current : outcome.observedName ?? null,
    attempts: (previous?.attempts ?? 0) + (outcome.attempted ? 1 : 0),
    ...(confirmed && { confirmedAt: previous?.confirmedAt ?? at }),
  }, { at });
}

/** 建树入口共用：记录失败只告警，不影响开工或派工。 */
export async function recordTreeNaming(store, base, result, { warn = console.warn } = {}) {
  if (!store || !result) return null;
  try {
    return recordNamingResult(store, base, result);
  } catch (error) {
    warn(`[${base.operationKey}] 工作树命名结果记录失败 ${error.message}`);
    return null;
  }
}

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

export function clarificationTreeNaming(record, binding, naming) {
  return { repository: record.repository, identity: binding.identity, source: 'clarification', operationKey: record.operationKey,
    worktreeId: binding.id, path: binding.path, branch: binding.branch, marker: worktreeMarker('clarification', record.operationKey),
    topic: record.topic, plannedName: naming.plannedName, initialName: 'clarification-' + record.topic };
}

export function governanceTreeNaming(task, tree, naming) {
  return { repository: task.repository, identity: tree.identity.key, source: 'governance', operationKey: task.id,
    worktreeId: tree.id, path: tree.path, branch: tree.branch, marker: worktreeMarker('governance', task.id),
    planId: task.planId, baseBranch: task.baseBranch, plannedName: naming.plannedName, initialName: '治理-' + task.id.slice(-12) };
}
