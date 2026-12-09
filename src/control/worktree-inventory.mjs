import { check, command, orca } from '../agents/native-orca.mjs';
import { applyWorktreeDisplayName } from '../agents/worktree-name.mjs';
import { listWriterDeclarations } from '../agents/writer-claims.mjs';
import { clarificationDisplayName, governanceDisplayName, initialDisplayName, isManualDisplayName, issueDisplayName,
  parseWorktreeMarker, workerCategoryDisplayName, workerDisplayName, workerRole, worktreeMarker } from '../domain/worktree-naming.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { isWorktreeDisplayNameEnabled } from './config-read.mjs';
import { namingReasonText, namingView, recordNamingResult } from './worktree-naming.mjs';

// 盘点同一 Orca 环境里的全部工作树：协枢树按标记、分支、登记、写者声明与父子关系互证，其余保留各自名称。
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const namedSources = new Set(['intake', 'delegation', 'clarification', 'governance']);
const sourceLabels = { intake: '工单交付树', delegation: 'Worker 树', clarification: '澄清主题树', governance: '文档治理树',
  other: '协枢相关标记', external: '其他工作树', folder: '目录工作区', main: '主工作树' };
const sourceOrder = ['intake', 'delegation', 'clarification', 'governance', 'other', 'external', 'folder', 'main'];
const detailLimit = 40;
const noRegistry = { projects: () => [], operations: () => [], worktreeNames: () => [], worktreeBindings: () => [],
  issueDelegations: () => [], clarificationTopics: () => [], investigationDecisions: () => [] };
const keyOf = (repository, identity) => repository + '\n' + identity;
const threadOf = branchName => branchName?.startsWith('xieshu/') ? branchName.slice('xieshu/'.length) : null;
const repositoryName = repo => /^github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(repo?.gitRemoteIdentity?.canonicalKey?.toLowerCase() ?? '')?.[1] ?? null;

function normalize(item, repo) {
  const branch = typeof item.branch === 'string' ? item.branch : null;
  const marker = parseWorktreeMarker(item.comment);
  return { identity: item.identity?.key ?? null, worktreeId: item.worktreeId ?? null, displayName: item.displayName ?? null,
    path: item.path ?? null, branch, branchName: branch?.replace(/^refs\/heads\//, '') ?? null, marker,
    markerText: !marker ? null : marker.source === 'other' ? marker.key : worktreeMarker(marker.source, marker.key),
    linkedIssue: Number.isSafeInteger(item.linkedIssue) && item.linkedIssue > 0 ? item.linkedIssue : null,
    linkedTitle: item.linkedItems?.find(entry => entry.type === 'issue')?.title ?? null,
    isMain: item.isMainWorktree === true, workspaceKind: item.workspaceKind ?? 'git',
    repository: repositoryName(repo), repoPath: repo?.path ?? null,
    parentWorktreeId: item.parentWorktreeId ?? null, lineage: null };
}

function readRegistry(store) {
  const operations = new Map();
  for (const { profile: { repository } } of store.projects()) {
    for (const operation of store.operations(repository)) operations.set(keyOf(repository.toLowerCase(), operation.id), operation);
  }
  const group = rows => {
    const grouped = new Map();
    for (const row of rows) grouped.set(keyOf(row.repository.toLowerCase(), row.identity),
      [...grouped.get(keyOf(row.repository.toLowerCase(), row.identity)) ?? [], row]);
    return grouped;
  };
  // 命名记录以「仓库 + 原生身份」为主键，每棵树至多一条；绑定可以有多条。
  const names = new Map(store.worktreeNames().map(row => [keyOf(row.repository.toLowerCase(), row.identity), row]));
  return { operations, projects: store.projects(), names, bindings: group(store.worktreeBindings()),
    investigations: group(store.investigationDecisions().map(decision => ({ repository: decision.binding.repository.toLowerCase(),
      identity: decision.binding.target.identity, kind: 'investigation', operationKey: decision.decisionId,
      label: '调查 · ' + decision.binding.topic, recordedAt: decision.createdAt ?? null }))) };
}

async function readClaims(items, claims) {
  const rows = [];
  for (const repository of new Set(items.filter(item => item.marker && item.repository).map(item => item.repository))) {
    const { repoPath } = items.find(item => item.repository === repository);
    try { rows.push(...await claims(repoPath, repository)); }
    catch { /* 读不到写者声明时只按缺少该项证据处理 */ }
  }
  return rows;
}

const needsLineage = item => item.marker?.source === 'delegation' && item.identity && !item.parentWorktreeId;

// 父树移除后，Orca 的历史父子关系只在单树详情里保留；只对待核实的 Worker 树回读，超出上限的树按缺少该项证据处理。
async function readLineage(items, run) {
  const waiting = items.filter(needsLineage), limited = waiting.slice(0, detailLimit);
  const queue = limited.values();
  await Promise.all(Array.from({ length: Math.min(4, limited.length) }, async () => {
    for (const item of queue) {
      try {
        const { result } = await orca((program, args, cwd) => run(program, args, cwd, { timeout: 3000 }),
          ['worktree', 'show', '--worktree', 'identity:' + item.identity]);
        if (result.worktree?.identity?.key === item.identity) item.lineage = result.worktree.workspaceLineage ?? null;
      } catch { /* 读不到历史父子关系时只按缺少该项证据处理 */ }
    }
  }));
  return waiting.length - limited.length;
}

function parentOf(item, { byWorktreeId }) {
  const live = item.parentWorktreeId && byWorktreeId.get(item.parentWorktreeId);
  if (live) return { state: 'live', name: live.displayName, path: live.path, identity: live.identity, threadId: threadOf(live.branchName) };
  const parentKey = item.lineage?.parentWorkspaceKey;
  if (!parentKey) return null;
  const path = parentKey.slice(parentKey.indexOf('::') + 2);
  return { state: 'removed', name: path.split('/').pop(), path, identity: null, threadId: path.split('/').pop() };
}

function hasOriginalNamingRecord(item, { registry }) {
  const record = registry.names.get(keyOf(item.repository, item.identity));
  return record?.source === item.marker.source && record.operationKey === item.marker.key &&
    record.marker === item.markerText && record.branch === item.branch && record.worktreeId === item.worktreeId;
}

function intake(item, context) {
  const operationId = item.marker.key, workflowId = threadOf(item.branchName), { linkedIssue: issue } = item;
  const operation = context.registry.operations.get(keyOf(item.repository, workflowId + '-intake'));
  const request = operation?.intakeRequest;
  const registered = request?.workflowId === workflowId && request.issue === issue;
  const claim = context.claims.find(row => row.workspaceIdentity === item.identity && row.workflowId === workflowId &&
    row.sliceId === 'delivery' && row.operationId === operationId);
  const named = hasOriginalNamingRecord(item, context);
  const idMatches = Boolean(item.repository && issue && workflowId === issueTaskId(item.repository, issue));
  const title = request?.issueCard?.title ?? request?.issueTitle ?? item.linkedTitle ?? null;
  return {
    status: uuid.test(operationId) && idMatches && (named || claim) ? 'confirmed' : 'unconfirmed',
    issue, plannedName: issueDisplayName(issue, title), initialName: workflowId,
    evidence: [['标记', item.markerText], ['分支', item.branchName], ['Issue', issue], ['登记', registered ? workflowId + '-intake' : null],
      ['命名记录', named ? operationId : null], ['写者声明', claim ? `delivery · ${claim.operationId} · ${claim.launchState}` : null]],
    note: '缺少匹配原工作树身份和建树操作的命名记录或写者声明' };
}

function delegation(item, context) {
  const name = item.marker.key, { linkedIssue: issue } = item;
  // 标记键是「原工单工作流 ID-委托操作 UUID」：工作流 ID 自身含连字符，按尾部的 UUID 切分。
  const operationId = name.slice(-36), threadId = name.slice(0, -37);
  const parent = parentOf(item, context);
  const parentMatches = Boolean(parent?.threadId) && parent.threadId === threadId;
  const claim = context.claims.find(row => row.workspaceIdentity === item.identity && row.operationId === operationId && row.workflowId === threadId);
  const record = context.delegations(threadId).find(row => row.operationId === operationId);
  const recordMatches = record?.target?.identity === item.identity;
  const role = recordMatches ? workerRole(record.scope.kind, record.slot) : claim?.sliceId === 'issue-review' ? workerRole('review') : null;
  const corroborated = Boolean(claim) || recordMatches || hasOriginalNamingRecord(item, context);
  return {
    status: uuid.test(operationId) && name.at(-37) === '-' && item.branchName === 'xieshu/worker/' + name &&
      Boolean(item.repository && issue && threadId === issueTaskId(item.repository, issue)) && corroborated &&
      (!parent || parentMatches) && (!record?.target || recordMatches) ? 'confirmed' : 'unconfirmed',
    parent, issue, role, slot: recordMatches ? record.slot ?? null : null,
    // 候选 A/B 等角色只在登记的委托或写者声明给出证据时使用，否则只显示已核实的类别。
    plannedName: role ? workerDisplayName(issue, role) : workerCategoryDisplayName(issue), initialName: name,
    evidence: [['标记', item.markerText], ['分支', item.branchName], ['Issue', issue],
      ['父子关系', parent ? parent.state === 'live' ? '父树 ' + parent.name : '父树已移除 · ' + parent.path : null],
      ['写者声明', claim ? `${claim.sliceId} · ${operationId} · ${claim.launchState}` : null],
      ['登记', record ? operationId + (recordMatches ? '' : '（工作树身份不同）') : null]],
    note: '建树标记、Worker 分支与父子关系、写者声明或委托登记不能互证' };
}

function clarification(item, context) {
  const prefix = 'xieshu/clarification/';
  const topic = item.branchName?.startsWith(prefix) ? item.branchName.slice(prefix.length) : null;
  // 仓库没有 GitHub 远端身份时查不到主题登记，这棵树按来源待确认列出。
  const record = item.repository && context.topics(item.repository).find(row => row.topic === topic);
  const recordMatches = record?.operationKey === item.marker.key && record?.tree?.identity === item.identity;
  const named = hasOriginalNamingRecord(item, context);
  const title = record?.title ?? record?.draft?.title ?? null;
  return {
    status: topic && (recordMatches || named) ? 'confirmed' : 'unconfirmed',
    topic, title, plannedName: clarificationDisplayName(title, topic), initialName: topic && 'clarification-' + topic,
    evidence: [['标记', item.markerText], ['分支', item.branchName], ['登记', record ? topic + (recordMatches ? '' : '（操作键或工作树身份不同）') : null],
      ['命名记录', named ? item.marker.key : null]],
    note: '缺少匹配原工作树身份和建树操作的主题登记或命名记录' };
}

function governance(item, context) {
  const taskId = item.marker.key;
  const operation = context.registry.operations.get(keyOf(item.repository, taskId));
  const registered = operation?.type === 'documentGovernance';
  const claim = registered && operation.planId && context.claims.find(row => row.workspaceIdentity === item.identity &&
    row.workflowId === taskId && row.sliceId === 'governance' && row.operationId === operation.planId);
  const named = hasOriginalNamingRecord(item, context);
  const { baseBranch } = context.registry.projects.find(row => row.profile.repository.toLowerCase() === item.repository)?.profile ?? {};
  return {
    status: item.branchName === 'xieshu/' + taskId && (named || claim) ? 'confirmed' : 'unconfirmed',
    planId: registered ? operation.planId : null, plannedName: registered ? governanceDisplayName(baseBranch, operation.planId) : null,
    initialName: initialDisplayName('governance', taskId),
    evidence: [['标记', item.markerText], ['分支', item.branchName], ['登记', registered ? taskId : null],
      ['命名记录', named ? taskId : null], ['写者声明', claim ? `${claim.sliceId} · ${claim.operationId} · ${claim.launchState}` : null]],
    note: '缺少匹配原工作树身份和建树操作的命名记录或写者声明' };
}

function external(item) {
  const looksLikeIssue = /^#\d+/.test(item.displayName ?? '');
  return { status: 'unconfirmed', issue: item.linkedIssue, plannedName: null, initialName: null, evidence: [],
    note: '没有协枢建树标记' + (looksLikeIssue ? '；名称形似工单号' : '') + (item.linkedIssue ? '；仅关联 Issue ' + item.linkedIssue : '') };
}

// 命名状态以 Orca 现值为准：控制端记录与现值不一致时按现值显示，留给补名续办更正记录。
function namingState(row, record) {
  const view = namingView(record);
  const manual = isManualDisplayName(row.displayName, row.initialName, row.plannedName);
  const applied = Boolean(row.displayName) && row.displayName === row.plannedName;
  if (!view) {
    const missing = reason => ({ state: 'missing', reason, reasonText: namingReasonText(reason) });
    if (!namedSources.has(row.source)) return { state: 'not-applicable' };
    if (row.status !== 'confirmed') return { state: 'not-applicable', reason: 'unverified-source', reasonText: namingReasonText('unverified-source') };
    if (applied) return { state: 'confirmed', reason: 'already-set', reasonText: namingReasonText('already-set') };
    if (manual) return { state: 'preserved', reason: 'manual-name', reasonText: namingReasonText('manual-name') };
    return missing(row.plannedName ? 'unrecorded' : 'no-planned-name');
  }
  const actual = applied ? 'confirmed' : manual ? 'preserved' : view.state === 'confirmed' ? 'pending' : view.state;
  if (actual === view.state) return view;
  const reason = { confirmed: 'already-set', preserved: 'manual-name', pending: 'name-reverted' }[actual];
  return { ...view, state: actual, reason, reasonText: namingReasonText(reason) };
}

function describe(item, context) {
  const kind = item.isMain ? 'main' : item.workspaceKind === 'folder-workspace' ? 'folder' : 'worktree';
  const source = kind === 'main' ? 'main' : kind === 'folder' ? 'folder' : item.marker?.source ?? 'external';
  const found = { main: { status: 'confirmed' }, folder: { status: 'confirmed' },
    other: { status: 'unconfirmed', note: '协枢标记没有对应的建树入口，无法核实来源' },
    external: external(item) }[source] ?? { intake, delegation, clarification, governance }[source](item, context);
  const { status, parent = null, issue = null, topic = null, title = null, planId = null, role = null, slot = null,
    initialName = null, evidence = [], note = null } = found;
  const repositoryKey = keyOf(item.repository, item.identity);
  const record = context.registry.names.get(repositoryKey);
  // 命名记录保存建树时确定的原计划；没有记录的存量树按现有登记推导。
  const plannedName = record?.plannedName || found.plannedName || null;
  // 归属只来自计划名称、关联的 Issue 编号或建树标记；没有这些证据的树不归属。
  const attribution = source === 'main' || source === 'folder' ? null
    : plannedName ?? (issue ? `#${issue}` : null) ?? item.markerText;
  const row = { identity: item.identity, worktreeId: item.worktreeId, displayName: item.displayName, path: item.path,
    branch: item.branch, repository: item.repository, repoPath: item.repoPath, kind, source, sourceLabel: sourceLabels[source], status,
    attribution, issue, issueUrl: item.repository && issue ? `https://github.com/${item.repository}/issues/${issue}` : null,
    topic, title, planId, role, slot, marker: item.markerText, operationKey: item.marker?.key ?? null, initialName, plannedName, parent,
    evidence: evidence.filter(([, value]) => value !== null && value !== undefined && value !== false)
      .map(([kind, text]) => ({ kind, text: String(text) })),
    // 绑定来自切片与整合的登记、调查决定，以及每次会话开工时登记的写者声明。
    bindings: [
      ...context.registry.bindings.get(repositoryKey) ?? [], ...context.registry.investigations.get(repositoryKey) ?? [],
      ...context.claims.filter(claim => claim.workspaceIdentity === item.identity)
        .map(claim => ({ kind: 'writer', operationKey: claim.operationId,
          label: `${claim.sliceId} · ${claim.operationId} · ${claim.launchState}` })),
    ].map(binding => ({ kind: binding.kind, label: binding.label, operationKey: binding.operationKey, recordedAt: binding.recordedAt ?? null })) };
  return { ...row, naming: namingState(row, record), note: status === 'confirmed' ? null : note };
}

/** 枚举 Orca 环境：repo list 给出仓库身份，worktree ps 同时含主工作树与目录工作区。 */
export async function readWorktreeInventory({ store, run = command, claims = listWriterDeclarations } = {}) {
  const enableDisplayName = isWorktreeDisplayNameEnabled(store);
  store ??= noRegistry;
  const [{ result: { repos } }, { result: listing }] = await Promise.all([
    orca(run, ['repo', 'list']), orca(run, ['worktree', 'ps', '--limit', '10000'])]);
  const repoById = new Map(repos.map(repo => [repo.id, repo]));
  const items = (listing.worktrees ?? []).map(item => normalize(item, repoById.get(item.repoId)));
  const registry = readRegistry(store);
  const cache = new Map();
  const context = { registry, byWorktreeId: new Map(items.filter(item => item.worktreeId).map(item => [item.worktreeId, item])),
    claims: await readClaims(items, claims),
    delegations: threadId => cache.get(threadId) ?? cache.set(threadId, store.issueDelegations(threadId)).get(threadId),
    topics: repository => store.clarificationTopics(repository) };
  const lineageLimited = await readLineage(items, run);
  const rank = row => sourceOrder.indexOf(row.source) * 2 + (row.status === 'confirmed' ? 0 : 1);
  const rows = items.map(item => describe(item, context)).sort((left, right) => rank(left) - rank(right) ||
    (left.displayName ?? '').localeCompare(right.displayName ?? '', 'zh-CN'));
  return {
    plugin: { id: 'orca-issue-display-name', enabled: enableDisplayName },
    summary: { total: rows.length, truncated: listing.truncated === true || Number(listing.totalCount ?? 0) > rows.length,
      xieshu: rows.filter(row => namedSources.has(row.source)).length,
      unconfirmed: rows.filter(row => row.status === 'unconfirmed').length,
      namingPending: rows.filter(row => ['pending', 'missing'].includes(row.naming.state)).length, lineageLimited },
    rows,
  };
}

/** 单棵树的补名判定：只改来源已核实、仍沿用初始名称或原操作待补的协枢树。 */
export function backfillDecision(row, enabled = true) {
  const plannedName = row.naming.plannedName || row.plannedName;
  const keep = reason => ({ action: 'keep', reason, plannedName });
  if (!namedSources.has(row.source)) return keep('not-xieshu-tree');
  if (row.status !== 'confirmed') return keep('unverified-source');
  if (!plannedName) return keep('no-planned-name');
  if (row.displayName === plannedName) return { action: 'record', reason: 'already-set', plannedName };
  if (row.naming.state === 'preserved' || isManualDisplayName(row.displayName, row.initialName, plannedName)) return keep('manual-name');
  return enabled ? { action: 'rename', reason: row.naming.reason ?? 'not-applied', plannedName } : keep('plugin-disabled');
}

/** 补名计划；给出 identity 时只取这一棵树，供按原身份续办。 */
export function planWorktreeBackfill(inventory, { identity } = {}) {
  const rows = inventory.rows.filter(row => namedSources.has(row.source) && (!identity || row.identity === identity)).map(row => {
    const { action, reason, plannedName } = backfillDecision(row, inventory.plugin.enabled);
    return { identity: row.identity, displayName: row.displayName, source: row.source, attribution: row.attribution,
      action, reason, reasonText: namingReasonText(reason), plannedName };
  });
  const count = action => rows.filter(row => row.action === action).length;
  return { plugin: inventory.plugin, rename: count('rename'), record: count('record'), keep: count('keep'), rows };
}

/** 按计划执行补名：每棵树至多一次写入并回读，结果按原身份和操作键记入登记库。 */
export async function applyWorktreeBackfill(store, plan, inventory, { run = command } = {}) {
  const rows = new Map(inventory.rows.map(row => [row.identity, row]));
  const results = [];
  for (const item of plan.rows.filter(row => row.action !== 'keep')) {
    const row = rows.get(item.identity);
    const previous = store.worktreeName(row.repository, row.identity);
    const result = await applyWorktreeDisplayName({ identity: row.identity, name: item.plannedName, expectedDisplayName: item.displayName,
      marker: previous?.marker ?? row.marker, branch: previous?.branch ?? row.branch, cwd: row.repoPath }, { run });
    if (item.action === 'record' && previous?.state === 'confirmed' && result.status === 'confirmed') continue;
    const base = { repository: row.repository, identity: row.identity, source: row.source,
      operationKey: previous?.operationKey ?? row.operationKey, worktreeId: row.worktreeId, path: row.path, branch: row.branch,
      marker: row.marker, issue: row.issue, topic: row.topic, planId: row.planId, role: row.role, slot: row.slot,
      plannedName: item.plannedName, initialName: row.initialName };
    const action = item.action === 'rename' && result.status === 'observed' ? 'keep' : item.action;
    results.push({ action, ...namingView(recordNamingResult(store, base, result)) });
  }
  return results;
}

/** 按原身份续办一棵树：与存量补名同一套判定，只处理这一棵树，不改其他工作树。 */
export async function retryWorktreeName(store, identity, { run = command } = {}) {
  const inventory = await readWorktreeInventory({ store, run });
  const row = inventory.rows.find(row => row.identity === identity);
  check(row, 'Orca 环境里没有这棵工作树：' + identity);
  const plan = planWorktreeBackfill(inventory, { identity });
  const [result] = await applyWorktreeBackfill(store, plan, inventory, { run });
  const decision = plan.rows[0] ?? backfillDecision(row, inventory.plugin.enabled);
  return result ?? { action: 'keep', identity, state: row.naming.state, reason: decision.reason,
    reasonText: namingReasonText(decision.reason), plannedName: decision.plannedName };
}
