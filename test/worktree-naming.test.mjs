import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { command } from '../src/agents/native-orca.mjs';
import { applyWorktreeDisplayName } from '../src/agents/worktree-name.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { clarificationDisplayName, governanceDisplayName, initialDisplayName, isManualDisplayName, issueDisplayName,
  parseWorktreeMarker, workerCategoryDisplayName, workerDisplayName, workerRole } from '../src/domain/worktree-naming.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { governanceActivities } from '../src/control/governance-activities.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { delegationTreeNaming, namingReasonText, namingView, noteWorktreeBindings, recordNamingResult, recordTreeNaming,
  saveIssueTreeNaming, saveWorktreeName } from '../src/control/worktree-naming.mjs';
import { applyWorktreeBackfill, backfillDecision, planWorktreeBackfill, readWorktreeInventory, retryWorktreeName } from '../src/control/worktree-inventory.mjs';

const exec = promisify(execFile);
const REPOSITORY = 'acme/demo';
const TITLE = 'Worker 派工（本单委托归属与重试查重）';
const repo = { id: 'repo-1', kind: 'git', path: '/sources/demo',
  gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } };
const thread = issue => issueTaskId(REPOSITORY, issue);
const id = digit => `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const workerKey = (issue, operation = id('b')) => thread(issue) + '-' + operation;   // 标记键：原工单工作流 ID-委托操作 UUID

function tree({ identity, name, branch, comment, issue, parentWorktreeId, ...extra }) {
  const location = '/workspaces/' + name;
  return { identity: { key: identity }, id: repo.id + '::' + location, worktreeId: repo.id + '::' + location,
    path: location, displayName: name, branch: 'refs/heads/' + branch, comment, linkedIssue: issue ?? null,
    linkedItems: issue ? [{ type: 'issue', number: issue, title: TITLE }] : [], parentWorktreeId: parentWorktreeId ?? null,
    workspaceKind: 'git', isMainWorktree: false, repoId: repo.id, ...extra };
}

// Orca 回执替身：worktree ps 与 show 读同一份内存状态，set 的失败方式由 state 控制。
function fakeOrca(initial = []) {
  const trees = new Map();
  const calls = [];
  const state = { rejectSet: false, timeoutSet: false, silent: false, failShow: null };
  const add = row => (trees.set(row.identity?.key ?? row.worktreeId, row), row);   // 目录工作区没有原生身份
  initial.forEach(add);
  const run = async (_program, args) => {
    const [group, action] = args;
    const reply = result => JSON.stringify({ ok: true, result });
    const selected = () => trees.get(args[args.indexOf('--worktree') + 1].slice('identity:'.length));
    calls.push([group, action].join(' '));
    if (group === 'repo' && action === 'list') return reply({ repos: [repo] });
    if (group === 'worktree' && action === 'ps') return reply({ worktrees: [...trees.values()], totalCount: trees.size });
    if (group === 'worktree' && action === 'show') {
      if (state.failShow === selected()?.identity.key) throw Object.assign(new Error('Orca 回读超时'), { killed: true });
      return reply({ worktree: selected() });
    }
    if (group === 'worktree' && action === 'set') {
      if (state.rejectSet) throw new Error('Orca 拒绝修改显示名');
      if (state.timeoutSet) throw Object.assign(new Error('Orca 写入超时'), { killed: true });
      if (!state.silent) selected().displayName = args[args.indexOf('--display-name') + 1];
      return reply({ worktree: selected() });
    }
    throw new Error('unexpected Orca command ' + args.join(' '));
  };
  const sets = () => calls.filter(call => call === 'worktree set').length;
  const shows = () => calls.filter(call => call === 'worktree show').length;
  return { run, trees, calls, state, add, sets, shows };
}

async function registry(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worktree-naming-'));
  const filename = path.join(root, 'registry.sqlite');
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({ profile: { repository: REPOSITORY, baseBranch: 'main' }, state: 'active' });
  return { store, filename };
}

// 一组有代表性的工作树：四个协枢入口、父树已移除的 Worker 树、形似工单号的树、主工作树和目录工作区。
function environment() {
  const intake = tree({ identity: 'wt2:intake', name: thread(117), branch: 'xieshu/' + thread(117), issue: 117,
    comment: 'xieshu-issue-intake ' + id('1') });
  intake.displayName = '#117 ' + TITLE;
  const lineage = issue => ({ workspaceLineage: { parentWorkspaceKey: 'worktree:' + repo.id + '::/workspaces/' + thread(issue) } });
  const worker = (issue, operation, extra = {}) => tree({ identity: 'wt2:worker-' + issue, name: thread(issue) + '-' + operation,
    branch: 'xieshu/worker/' + thread(issue) + '-' + operation, comment: 'xieshu-issue-delegation ' + thread(issue) + '-' + operation,
    issue, ...lineage(issue), ...extra });
  const clarification = tree({ identity: 'wt2:topic', name: 'clarification-orca-naming', branch: 'xieshu/clarification/orca-naming',
    comment: 'xieshu-clarification ' + id('c') });
  const governanceTask = 'governance-' + id('d').replaceAll('-', '');
  const governance = tree({ identity: 'wt2:governance', name: '治理-' + governanceTask.slice(-12), branch: 'xieshu/' + governanceTask,
    comment: 'xieshu-governance ' + governanceTask });
  return {
    rows: [intake,
      worker(110, id('b')),                                               // 父树已移除，写者声明与历史父子关系互证
      worker(112, id('e'), { workspaceLineage: null }),                   // 只有写者声明，审查角色
      worker(113, id('f'), { workspaceLineage: null }),                   // 登记的委托给出候选 A
      worker(114, id('9')),                                              // 只有标记和历史父子关系
      tree({ identity: 'wt2:codex', name: 'issue-102-integrated', branch: 'xieshu/issue-102-integrated', comment: '' }),
      tree({ identity: 'wt2:linked', name: '#156 切片', branch: 'main', comment: '', issue: 156 }),
      tree({ identity: 'wt2:main', name: 'main', branch: 'main', comment: '', isMainWorktree: true }),
      { worktreeId: 'folder:4506fdb1', displayName: '拉取请求审查', workspaceKind: 'folder-workspace', comment: '', path: '/bots/review' },
      clarification, governance,
      tree({ identity: 'wt2:prepare', name: '临时-演练', branch: 'xieshu-flow-lab-trial', comment: 'xieshu-prepare:' + id('a') })],
    claims: [{ workspaceIdentity: 'wt2:intake', operationId: id('1'), workflowId: thread(117), sliceId: 'delivery', launchState: 'confirmed' },
      { workspaceIdentity: 'wt2:governance', operationId: id('d').replaceAll('-', '').repeat(2), workflowId: governanceTask,
        sliceId: 'governance', launchState: 'confirmed' },
      { workspaceIdentity: 'wt2:worker-110', operationId: id('b'), workflowId: thread(110), sliceId: 'issue-delegation', launchState: 'confirmed' },
      { workspaceIdentity: 'wt2:worker-112', operationId: id('e'), workflowId: thread(112), sliceId: 'issue-review', launchState: 'released' }],
    governanceTask, governance, clarification, worker: (issue, operation, extra) => worker(issue, operation, extra),
  };
}

function register(store, world) {
  store.putOperation(REPOSITORY, { id: thread(117) + '-intake', type: 'issueTaskIntake',
    intakeRequest: { workflowId: thread(117), issue: 117, issueTitle: TITLE } });
  store.putIssueDelegation({ threadId: thread(113), operationId: id('f'), repository: REPOSITORY, issue: 113,
    scope: { kind: 'candidate' }, slot: 'A', round: 'r1', target: { identity: 'wt2:worker-113' } });
  store.putClarificationTopic({ repository: REPOSITORY, topic: 'orca-naming', operationKey: id('c'),
    tree: { identity: 'wt2:topic', id: world.clarification.id, path: world.clarification.path,
      branch: world.clarification.branch, repoId: repo.id, gitDir: '/git/topic' } });
  store.putOperation(REPOSITORY, { id: world.governanceTask, type: 'documentGovernance', planId: id('d').replaceAll('-', '') + id('d').replaceAll('-', '') });
}

test('显示名规则：四入口名称、标记解析与人工命名判定', () => {
  assert.equal(issueDisplayName(123, ' 完善 Orca 工作树命名 '), '#123 完善 Orca 工作树命名');
  assert.equal(issueDisplayName(123, '换行\n标题'), null);
  assert.equal(issueDisplayName(0, '标题'), null);
  assert.equal(workerDisplayName(110, workerRole('candidate', 'A')), '#110 Worker 派工 · 候选 A');
  assert.equal(workerDisplayName(110, workerRole('candidate')), '#110 Worker 派工');
  assert.equal(workerDisplayName(112, workerRole('review')), '#112 Worker 审查');
  assert.equal(workerDisplayName(110, workerRole('investigate')), '#110 Worker 调查');
  assert.equal(workerDisplayName(110, null), '#110 · Worker');
  assert.equal(workerCategoryDisplayName(110), '工单 #110 · Worker');
  assert.equal(clarificationDisplayName('工作树命名追溯', 'orca-naming'), '澄清 · 工作树命名追溯');
  assert.equal(clarificationDisplayName('', 'orca-naming'), '澄清 · orca-naming');
  assert.equal(clarificationDisplayName('两行\n标题', ''), null);
  assert.equal(governanceDisplayName('main', 'a'.repeat(64)), '文档治理 · main · aaaaaaaa');
  assert.equal(governanceDisplayName(undefined, 'a'.repeat(64)), '文档治理 · aaaaaaaa');
  assert.deepEqual(initialDisplayName('governance', 'governance-' + 'a'.repeat(12)), '治理-aaaaaaaaaaaa');
  assert.equal(initialDisplayName('clarification', 'orca-naming'), 'clarification-orca-naming');
  assert.equal(isManualDisplayName('#110 手工命名', thread(110), '#110 Worker 审查'), true);
  assert.equal(isManualDisplayName(thread(110), thread(110), '#110 Worker 审查'), false);
  assert.equal(isManualDisplayName('#110 Worker 审查', thread(110), '#110 Worker 审查'), false);
  assert.deepEqual(parseWorktreeMarker('xieshu-issue-intake ' + id('1')), { source: 'intake', key: id('1') });
  assert.deepEqual(parseWorktreeMarker('xieshu-issue-delegation ' + workerKey(110)), { source: 'delegation', key: workerKey(110) });
  assert.deepEqual(parseWorktreeMarker('xieshu-clarification ' + id('c')), { source: 'clarification', key: id('c') });
  assert.deepEqual(parseWorktreeMarker('xieshu-governance governance-abc'), { source: 'governance', key: 'governance-abc' });
  assert.deepEqual(parseWorktreeMarker('xieshu-prepare:' + id('a')), { source: 'other', key: 'xieshu-prepare:' + id('a') });
  assert.deepEqual(parseWorktreeMarker('xieshu-investigation 命名调查 · 只读'), { source: 'other', key: 'xieshu-investigation 命名调查 · 只读' });
  assert.equal(parseWorktreeMarker(''), null);
  assert.equal(parseWorktreeMarker(undefined), null);
});

test('Orca 回执替身：命名先核对现值，成功、拒绝、超时与回读不明都不抛出', async () => {
  const target = { identity: 'wt2:tree', name: '#117 ' + TITLE, marker: 'xieshu-issue-intake ' + id('1'),
    branch: 'refs/heads/xieshu/' + thread(117), cwd: repo.path };
  const fresh = () => fakeOrca([tree({ identity: 'wt2:tree', name: thread(117), branch: 'xieshu/' + thread(117),
    comment: target.marker, issue: 117 })]);
  const orca = fresh();
  assert.equal((await applyWorktreeDisplayName(target, { run: orca.run })).reason, 'orca-readback');
  assert.equal(orca.trees.get('wt2:tree').displayName, target.name);
  assert.equal(orca.sets(), 1);
  // 已是目标值：不再写入。
  assert.deepEqual(await applyWorktreeDisplayName(target, { run: orca.run }), { status: 'confirmed', reason: 'already-set', displayName: target.name });
  assert.equal(orca.sets(), 1);
  // 标记或分支变化：不给出可写的现值。
  orca.trees.get('wt2:tree').comment = '人工改过的备注';
  const mismatch = await applyWorktreeDisplayName(target, { run: orca.run });
  assert.equal(mismatch.reason, 'binding-mismatch');
  assert.equal(orca.sets(), 1);
  assert.equal((await applyWorktreeDisplayName({ ...target, name: null }, { run: orca.run })).reason, 'no-planned-name');
  // 拒绝与超时：待补并保留原名称。
  for (const [flag, reason] of [['rejectSet', 'orca-rejected'], ['timeoutSet', 'orca-timeout'], ['silent', 'receipt-unconfirmed']]) {
    const host = fresh();
    host.state[flag] = true;
    const result = await applyWorktreeDisplayName(target, { run: host.run });
    assert.deepEqual([result.status, result.reason, result.attempted, host.trees.get('wt2:tree').displayName],
      ['pending', reason, true, thread(117)]);
    assert.equal(host.sets(), 1);
  }
  // 回读超时或读不到这棵树：不写入。
  const blind = fresh();
  blind.state.failShow = 'wt2:tree';
  assert.equal((await applyWorktreeDisplayName(target, { run: blind.run })).reason, 'orca-timeout');
  blind.state.failShow = null;
  blind.trees.get('wt2:tree').identity.key = 'wt2:recreated';
  assert.equal((await applyWorktreeDisplayName(target, { run: blind.run })).reason, 'binding-mismatch');
  assert.equal(blind.sets(), 0);
});

test('AC5 续办：拒绝、超时与回读不明都记为待补，按原身份续办先核对现值，多次续办只处理原树', async t => {
  const { store, filename } = await registry(t);
  const world = environment();
  register(store, world);
  const orca = fakeOrca(world.rows);
  const original = orca.trees.get('wt2:intake');
  const intake = { repository: REPOSITORY, identity: 'wt2:intake', source: 'intake', operationKey: id('1'),
    worktreeId: original.id, plannedName: '#117 ' + TITLE, marker: 'xieshu-issue-intake ' + id('1'), branch: original.branch };
  const others = () => [...orca.trees].filter(([key]) => key !== 'wt2:intake').map(([, tree]) => tree.displayName);
  const rest = others();
  original.displayName = thread(117);
  // Orca 写入超时：回执不明，按原身份与操作键记为待补并写明原因，工作台可回读。
  orca.state.timeoutSet = true;
  recordNamingResult(store, intake, await applyWorktreeDisplayName({ ...intake, name: intake.plannedName }, { run: orca.run }));
  const pending = (await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims }))
    .rows.find(row => row.identity === 'wt2:intake');
  assert.deepEqual([pending.naming.state, pending.naming.reason, pending.naming.reasonText, pending.naming.operationKey, pending.naming.attempts],
    ['pending', 'orca-timeout', 'Orca 显示名操作超时，回执不明', id('1'), 1]);
  orca.state.timeoutSet = false;
  // 超时的写入其实已生效：续办先读 Orca，现值已是目标值，只确认完成，不重发。
  original.displayName = intake.plannedName;
  assert.deepEqual(await retryWorktreeName(store, 'wt2:intake', { run: orca.run }),
    { action: 'record', ...namingView(store.worktreeName(REPOSITORY, 'wt2:intake')) });
  assert.equal(orca.sets(), 1);
  // 已确认的树被改回初始名称，续办时 Orca 拒绝：记下原因并保持待补，显示名不变；Orca 恢复后才写入并回读确认。
  original.displayName = thread(117);
  orca.state.rejectSet = true;
  const refused = await retryWorktreeName(store, 'wt2:intake', { run: orca.run });
  assert.deepEqual([refused.action, refused.state, refused.reason, refused.attempts, original.displayName],
    ['rename', 'pending', 'orca-rejected', 2, thread(117)]);
  assert.equal((await retryWorktreeName(store, 'wt2:intake', { run: orca.run })).attempts, 3);
  orca.state.rejectSet = false;
  const done = await retryWorktreeName(store, 'wt2:intake', { run: orca.run });
  assert.deepEqual([done.action, done.state, done.reason, done.attempts, original.displayName],
    ['rename', 'confirmed', 'orca-readback', 4, intake.plannedName]);
  assert.equal(orca.sets(), 4);
  assert.deepEqual(await retryWorktreeName(store, 'wt2:intake', { run: orca.run }), { action: 'keep', identity: 'wt2:intake',
    state: 'confirmed', reason: 'already-set', reasonText: namingReasonText('already-set'), plannedName: intake.plannedName });
  // 续办途中被人工命名：保留现值；开关停用时跳过。
  original.displayName = '#117 人工命名';
  assert.equal((await retryWorktreeName(store, 'wt2:intake', { run: orca.run })).reason, 'manual-name');
  original.displayName = thread(117);
  await setSetting('orca.worktreeDisplayName', false, { filename });
  assert.deepEqual([await retryWorktreeName(store, 'wt2:intake', { run: orca.run }), original.displayName],
    [{ action: 'keep', identity: 'wt2:intake', state: 'pending', reason: 'plugin-disabled',
      reasonText: namingReasonText('plugin-disabled'), plannedName: intake.plannedName }, thread(117)]);
  assert.equal(orca.sets(), 4);
  assert.deepEqual(others(), rest);
  assert.equal((await retryWorktreeName(store, 'wt2:codex', { run: orca.run })).reason, 'not-xieshu-tree');
  await assert.rejects(retryWorktreeName(store, 'wt2:none', { run: orca.run }), /没有这棵工作树/);
  // 同一原生身份不能改绑到别的操作。
  assert.throws(() => saveWorktreeName(store, { ...intake, operationKey: id('2') }), /已绑定另一命名操作/);
});

test('四个建树入口的命名记录：开工回执、Worker 角色、主题与治理计划', async t => {
  const { store } = await registry(t);
  const plan = { repository: REPOSITORY, issue: 117, workflowId: thread(117), operationId: id('1'), displayName: '#117 ' + TITLE };
  const request = { issueTitle: TITLE };
  const receipt = naming => ({ result: { worktree: { identity: { key: 'wt2:intake' }, id: 'repo-1::/w', path: '/w',
    branch: 'refs/heads/xieshu/' + thread(117), displayName: thread(117) }, naming } });
  const intake = saveIssueTreeNaming(store, request, plan, receipt({ status: 'pending', reason: 'orca-timeout', attempted: true,
    detail: 'Orca 显示名操作超时' }));
  assert.deepEqual([intake.state, intake.reason, intake.plannedName, intake.title], ['pending', 'orca-timeout', '#117 ' + TITLE, TITLE]);
  // 续办与回读不带命名结果：按 Orca 现值推导，不写入；仍是初始名称时沿用已记下的待补原因。
  const resumed = saveIssueTreeNaming(store, request, plan, receipt(undefined));
  assert.deepEqual([resumed.state, resumed.reason, resumed.observedName, resumed.detail, resumed.attempts],
    ['pending', 'orca-timeout', thread(117), 'Orca 显示名操作超时', 1]);
  saveIssueTreeNaming(store, request, plan, { result: { worktree: { ...receipt(null).result.worktree, displayName: plan.displayName } } });
  assert.equal(store.worktreeName(REPOSITORY, 'wt2:intake').state, 'confirmed');
  // 已确认的树后来被改回初始名称：上次不是待补，按现值记为尚未应用。
  saveIssueTreeNaming(store, request, plan, receipt(undefined));
  assert.deepEqual([store.worktreeName(REPOSITORY, 'wt2:intake').state, store.worktreeName(REPOSITORY, 'wt2:intake').reason,
    store.worktreeName(REPOSITORY, 'wt2:intake').detail], ['pending', 'not-applied', null]);
  saveIssueTreeNaming(store, request, plan, { result: { worktree: { ...receipt(null).result.worktree, displayName: '#117 手工命名' } } });
  assert.deepEqual([store.worktreeName(REPOSITORY, 'wt2:intake').state, store.worktreeName(REPOSITORY, 'wt2:intake').reason],
    ['preserved', 'manual-name']);
  // 开关停用时计划里没有显示名：新建与续办都记为跳过。
  const off = { ...plan, displayName: undefined };
  const bare = { result: { worktree: { ...receipt(null).result.worktree, identity: { key: 'wt2:intake-off' }, displayName: thread(117) } } };
  const disabled = saveIssueTreeNaming(store, request, off, { result: { ...bare.result,
    naming: { status: 'skipped', reason: 'plugin-disabled' } } });
  assert.deepEqual([disabled.state, disabled.reason, disabled.plannedName], ['skipped', 'plugin-disabled', null]);
  assert.equal(saveIssueTreeNaming(store, request, off, bare).state, 'skipped');

  const record = { repository: REPOSITORY, threadId: thread(110), operationId: id('b'), issue: 110, scope: { kind: 'candidate' }, slot: 'A', round: 'r1' };
  const parent = { tree: { identity: { key: 'wt2:parent' }, displayName: '#110 ' + TITLE } };
  const target = { tree: { identity: { key: 'wt2:worker-110' }, id: 'repo-1::/w', path: '/w', branch: 'refs/heads/xieshu/worker/x' } };
  const naming = { plannedName: workerDisplayName(110, workerRole('candidate', 'A')),
    result: { status: 'confirmed', reason: 'orca-readback', attempted: true } };
  const worker = recordNamingResult(store, delegationTreeNaming(record, parent, target, naming), naming.result);
  assert.deepEqual([worker.state, worker.role, worker.slot, worker.plannedName, worker.parentName, worker.operationKey],
    ['confirmed', 'Worker 派工 · 候选 A', 'A', '#110 Worker 派工 · 候选 A', '#110 ' + TITLE, workerKey(110)]);
  // 登记库写不进去时只告警，不影响派工。
  const warnings = [];
  assert.equal(await recordTreeNaming({ worktreeName: () => { throw new Error('database is locked'); } }, { operationKey: 'op' },
    { status: 'pending' }, { warn: message => warnings.push(message) }), null);
  assert.match(warnings[0], /op.*database is locked/);
});

test('盘点：协枢树按标记、登记、写者声明与历史父子关系互证，其余树显示来源待确认', async t => {
  const { store } = await registry(t);
  const world = environment();
  register(store, world);
  store.putWorktreeBinding({ repository: REPOSITORY, identity: 'wt2:codex', kind: 'slice', operationKey: 'slice-1', label: '切片 left · task-1' });
  // 调查决定把既有树绑定为调查目标：同样只记绑定，不改显示名。
  store.putInvestigationDecision({ decisionId: 'decision-1', revision: 'r1', createdAt: '2026-11-20T00:00:00.000Z',
    binding: { repository: REPOSITORY, topic: 'orca-naming', target: { identity: 'wt2:codex' } } });
  const orca = fakeOrca(world.rows);
  const inventory = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  const row = identity => inventory.rows.find(item => item.identity === identity);
  assert.deepEqual(inventory.plugin, { id: 'orca-issue-display-name', enabled: true });
  assert.deepEqual(inventory.summary, { total: 12, truncated: false, xieshu: 7, unconfirmed: 4, namingPending: 5, lineageLimited: 0 });
  // 单工单树：已按工单标题命名。
  assert.deepEqual([row('wt2:intake').source, row('wt2:intake').status, row('wt2:intake').naming.state, row('wt2:intake').issueUrl],
    ['intake', 'confirmed', 'confirmed', 'https://github.com/acme/demo/issues/117']);
  // 父树已移除的 Worker 树：历史父子关系与写者声明互证；没有角色证据时只显示已核实的类别。
  const worker = row('wt2:worker-110');
  assert.deepEqual([worker.source, worker.status, worker.plannedName, worker.initialName, worker.role, worker.naming.state, worker.naming.reason],
    ['delegation', 'confirmed', '工单 #110 · Worker', workerKey(110), null, 'missing', 'unrecorded']);
  assert.equal(worker.parent.state, 'removed');
  assert.deepEqual(worker.evidence.map(entry => entry.kind), ['标记', '分支', 'Issue', '父子关系', '写者声明']);
  // 每次会话开工时登记的写者声明是这棵树的绑定，不改显示名。
  assert.deepEqual(worker.bindings, [{ kind: 'writer', operationKey: id('b'),
    label: `issue-delegation · ${id('b')} · confirmed`, recordedAt: null }]);
  assert.deepEqual([row('wt2:worker-112').status, row('wt2:worker-112').role, row('wt2:worker-112').plannedName],
    ['confirmed', 'Worker 审查', '#112 Worker 审查']);
  assert.deepEqual([row('wt2:worker-113').status, row('wt2:worker-113').role, row('wt2:worker-113').slot, row('wt2:worker-113').plannedName],
    ['confirmed', 'Worker 派工 · 候选 A', 'A', '#113 Worker 派工 · 候选 A']);
  // 只有标记和父子关系，缺少原委托绑定的 Worker 树：来源待确认。
  assert.deepEqual([row('wt2:worker-114').status, row('wt2:worker-114').note, row('wt2:worker-114').naming.state],
    ['unconfirmed', '建树标记、Worker 分支与父子关系、写者声明或委托登记不能互证', 'not-applicable']);
  // 澄清主题树与文档治理树。
  assert.deepEqual([row('wt2:topic').source, row('wt2:topic').status, row('wt2:topic').plannedName, row('wt2:topic').title],
    ['clarification', 'confirmed', '澄清 · orca-naming', null]);
  assert.deepEqual([row('wt2:governance').source, row('wt2:governance').status, row('wt2:governance').plannedName, row('wt2:governance').initialName],
    ['governance', 'confirmed', '文档治理 · main · dddddddd', '治理-' + world.governanceTask.slice(-12)]);
  // 主工作树与目录工作区各保留名称；形似工单号或仅关联 Issue 的树仍须核实来源。
  assert.deepEqual([row('wt2:main').source, row('wt2:main').status, row('wt2:main').naming.state, row('wt2:main').displayName],
    ['main', 'confirmed', 'not-applicable', 'main']);
  assert.deepEqual([inventory.rows.find(item => item.worktreeId === 'folder:4506fdb1').source, inventory.rows.find(item => item.worktreeId === 'folder:4506fdb1').kind],
    ['folder', 'folder']);
  const codex = row('wt2:codex');
  assert.deepEqual([codex.source, codex.status, codex.note, codex.displayName, codex.bindings[0].label],
    ['external', 'unconfirmed', '没有协枢建树标记', 'issue-102-integrated', '切片 left · task-1']);
  assert.deepEqual(codex.bindings[1], { kind: 'investigation', operationKey: 'decision-1', label: '调查 · orca-naming',
    recordedAt: '2026-11-20T00:00:00.000Z' });
  assert.equal(row('wt2:linked').note, '没有协枢建树标记；名称形似工单号；仅关联 Issue 156');
  assert.equal(row('wt2:linked').issueUrl, 'https://github.com/acme/demo/issues/156');
  assert.equal(row('wt2:prepare').note, '协枢标记没有对应的建树入口，无法核实来源');
  // 主题保存过标题后，新树的名称用主题标题；已有命名记录的树沿用建树时的原计划。
  store.putClarificationTopic({ ...store.clarificationTopic(REPOSITORY, 'orca-naming'), draft: { title: '工作树命名追溯'} });
  const titled = (await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims }))
    .rows.find(item => item.identity === 'wt2:topic');
  assert.deepEqual([titled.title, titled.plannedName, titled.naming.state], ['工作树命名追溯', '澄清 · 工作树命名追溯', 'missing']);
  recordNamingResult(store, { repository: REPOSITORY, identity: 'wt2:topic', source: 'clarification', operationKey: id('c'),
    plannedName: '澄清 · orca-naming' }, { status: 'pending', reason: 'orca-rejected', attempted: true });
  assert.equal((await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims }))
    .rows.find(item => item.identity === 'wt2:topic').plannedName, '澄清 · orca-naming');
  // 盘点只读：只有父树不在清单里的 Worker 树按身份回读历史父子关系，且不改任何显示名。
  assert.equal(orca.sets(), 0);
  assert.equal(orca.shows(), 12);   // 三次盘点，每次四棵
});

test('存量补名：只改来源已核实且仍用初始名称的协枢树，手动命名与待确认的树保留原名', async t => {
  const { store, filename } = await registry(t);
  const world = environment();
  world.rows[0].displayName = '#117 手工命名';
  register(store, world);
  // 一棵原操作写入被拒绝的澄清树：已按原身份和操作键记为待补。
  recordNamingResult(store, { repository: REPOSITORY, identity: 'wt2:topic', source: 'clarification', operationKey: id('c'),
    plannedName: '澄清 · orca-naming', marker: 'xieshu-clarification ' + id('c') }, { status: 'pending', reason: 'orca-rejected', attempted: true });
  const orca = fakeOrca(world.rows);
  const inventory = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  const plan = planWorktreeBackfill(inventory);
  const action = identity => plan.rows.find(item => item.identity === identity);
  assert.deepEqual([plan.rename, plan.record, plan.keep], [5, 0, 2]);
  assert.deepEqual([action('wt2:worker-110').action, action('wt2:worker-110').plannedName, action('wt2:worker-110').reason],
    ['rename', '工单 #110 · Worker', 'unrecorded']);
  assert.deepEqual([action('wt2:worker-113').plannedName, action('wt2:topic').reason, action('wt2:governance').plannedName],
    ['#113 Worker 派工 · 候选 A', 'orca-rejected', '文档治理 · main · dddddddd']);
  assert.deepEqual([action('wt2:intake').action, action('wt2:intake').reason], ['keep', 'manual-name']);
  assert.deepEqual([action('wt2:worker-114').action, action('wt2:worker-114').reason], ['keep', 'unverified-source']);
  const results = await applyWorktreeBackfill(store, plan, inventory, { run: orca.run });
  assert.deepEqual(results.map(result => [result.identity, result.state]), [['wt2:worker-110', 'confirmed'], ['wt2:worker-112', 'confirmed'],
    ['wt2:worker-113', 'confirmed'], ['wt2:topic', 'confirmed'], ['wt2:governance', 'confirmed']]);
  assert.deepEqual([orca.trees.get('wt2:worker-110').displayName, orca.trees.get('wt2:worker-112').displayName,
    orca.trees.get('wt2:worker-113').displayName, orca.trees.get('wt2:topic').displayName, orca.trees.get('wt2:intake').displayName,
    orca.trees.get('wt2:worker-114').displayName],
  ['工单 #110 · Worker', '#112 Worker 审查', '#113 Worker 派工 · 候选 A', '澄清 · orca-naming', '#117 手工命名', workerKey(114, id('9'))]);
  assert.equal(orca.sets(), 5);
  assert.equal(store.worktreeName(REPOSITORY, 'wt2:topic').attempts, 2);
  // 再跑一次：已生效的树只确认，不再写入。
  const again = planWorktreeBackfill(await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims }));
  assert.deepEqual([again.rename, again.record, again.keep], [0, 5, 2]);
  assert.deepEqual(await applyWorktreeBackfill(store, again, inventory, { run: orca.run }), []);
  assert.equal(orca.sets(), 5);
  // 开关停用：存量补名同样跳过。
  await setSetting('orca.worktreeDisplayName', false, { filename });
  // 已补名成功的树被改回初始名称：按 Orca 现值显示为待补；开关停用时不再写入。
  orca.trees.get('wt2:worker-110').displayName = workerKey(110);
  const drifted = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  assert.deepEqual([drifted.rows.find(item => item.identity === 'wt2:worker-110').naming.state, drifted.summary.namingPending], ['pending', 1]);
  await setSetting('orca.worktreeDisplayName', false, { filename });
  const disabled = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  assert.equal(disabled.plugin.enabled, false);
  assert.deepEqual(backfillDecision(disabled.rows.find(item => item.identity === 'wt2:worker-110'), disabled.plugin.enabled),
    { action: 'keep', reason: 'plugin-disabled', plannedName: '工单 #110 · Worker' });
});

test('存量工单补名需要原生身份与建树操作同时匹配', async t => {
  const { store } = await registry(t);
  const world = environment();
  register(store, world);
  const original = world.rows[0];
  for (const mismatch of [
    { identity: { key: 'wt2:replacement' } },
    { comment: 'xieshu-issue-intake ' + id('7') },
  ]) {
    const item = { ...original, displayName: thread(117), ...mismatch };
    const orca = fakeOrca([item]);
    const inventory = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
    const [row] = planWorktreeBackfill(inventory).rows;
    assert.deepEqual([row.action, row.reason], ['keep', 'unverified-source']);
    assert.equal(orca.sets(), 0);
  }
});

test('盘点：仓库没有 GitHub 远端身份时，带协枢标记的树按来源待确认列出，不让整份盘点失败', async t => {
  const { store } = await registry(t);
  const other = { ...repo, gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'gitlab.com/acme/demo' } };
  const orca = fakeOrca([
    tree({ identity: 'wt2:topic', name: 'clarification-orca-naming', branch: 'xieshu/clarification/orca-naming',
      comment: 'xieshu-clarification ' + id('c') }),
    tree({ identity: 'wt2:intake', name: thread(117), branch: 'xieshu/' + thread(117), comment: 'xieshu-issue-intake ' + id('1'), issue: 117 }),
  ]);
  const run = async (program, args, cwd) => args[1] === 'list'
    ? JSON.stringify({ ok: true, result: { repos: [other] } }) : orca.run(program, args, cwd);
  const inventory = await readWorktreeInventory({ store, run, claims: async () => [] });
  assert.deepEqual(inventory.rows.map(row => [row.source, row.status, row.repository, row.attribution]),
    [['intake', 'unconfirmed', null, '#117 ' + TITLE], ['clarification', 'unconfirmed', null, '澄清 · orca-naming']]);
  assert.ok(inventory.rows.every(row => row.note && row.naming.state === 'not-applicable'));
  assert.equal(orca.sets(), 0);
});

test('补名前回读遇到人工改名时保留现值', async t => {
  const { store } = await registry(t);
  const world = environment();
  register(store, world);
  const orca = fakeOrca(world.rows);
  const inventory = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  const identity = 'wt2:worker-110';
  const plan = planWorktreeBackfill(inventory, { identity });
  assert.equal(plan.rename, 1);
  orca.trees.get(identity).displayName = '人工重新命名';
  const [result] = await applyWorktreeBackfill(store, plan, inventory, { run: orca.run });
  assert.deepEqual([result.action, result.state, result.reason], ['keep', 'preserved', 'manual-name']);
  assert.equal(orca.trees.get(identity).displayName, '人工重新命名');
  assert.equal(orca.sets(), 0);
});

test('写入已生效但回读不明的树：盘点按 Orca 现值显示已确认，补名只更正记录，不再写入', async t => {
  const { store } = await registry(t);
  const world = environment();
  register(store, world);
  const plannedName = '文档治理 · main · dddddddd';
  world.governance.displayName = plannedName;
  const orca = fakeOrca(world.rows);
  recordNamingResult(store, { repository: REPOSITORY, identity: 'wt2:governance', source: 'governance', operationKey: world.governanceTask,
    plannedName, marker: 'xieshu-governance ' + world.governanceTask }, { status: 'pending', reason: 'receipt-unconfirmed', attempted: true });
  const inventory = await readWorktreeInventory({ store, run: orca.run, claims: async () => world.claims });
  const governance = inventory.rows.find(item => item.identity === 'wt2:governance');
  assert.deepEqual([governance.naming.state, governance.naming.reason, governance.naming.operationKey],
    ['confirmed', 'already-set', world.governanceTask]);
  const plan = planWorktreeBackfill(inventory);
  // 其余待补的 Worker 树与主题树照常补名；治理树与已命名的工单树只更正记录。
  assert.deepEqual([plan.rename, plan.record, plan.keep], [4, 2, 1]);
  const results = await applyWorktreeBackfill(store, plan, inventory, { run: orca.run });
  assert.deepEqual([results.length, orca.sets(), orca.calls.includes('worktree set --worktree identity:wt2:governance --display-name 文档治理 · main · dddddddd')],
    [6, 4, false]);
  assert.deepEqual([store.worktreeName(REPOSITORY, 'wt2:governance').state, store.worktreeName(REPOSITORY, 'wt2:governance').attempts],
    ['confirmed', 1]);
});

test('既有树用于切片或整合时只记绑定，登记库不可用时只告警', async t => {
  const { store, filename } = await registry(t);
  const previous = process.env.XIESHU_PROJECT_STATE;
  process.env.XIESHU_PROJECT_STATE = filename;
  t.after(() => {
    if (previous === undefined) delete process.env.XIESHU_PROJECT_STATE;
    else process.env.XIESHU_PROJECT_STATE = previous;
  });
  await noteWorktreeBindings([{ repository: REPOSITORY, identity: 'wt2:codex', kind: 'integration', operationKey: 'integration-1', label: '整合 task-1' }]);
  assert.deepEqual(store.worktreeBindings(REPOSITORY).map(({ kind, operationKey, label, repository, identity, recordedAt }) =>
    ({ kind, operationKey, label, repository, identity, recorded: Boolean(recordedAt) })),
  [{ kind: 'integration', operationKey: 'integration-1', label: '整合 task-1', repository: REPOSITORY, identity: 'wt2:codex', recorded: true }]);
  process.env.XIESHU_PROJECT_STATE = path.join(path.dirname(filename), 'missing', 'registry.sqlite');
  const warnings = [];
  await noteWorktreeBindings([{ repository: REPOSITORY, identity: 'wt2:codex', kind: 'slice', operationKey: 'slice-1' }], { warn: message => warnings.push(message) });
  assert.deepEqual(await (await import('node:fs/promises')).stat(path.join(path.dirname(filename), 'missing')).then(() => true, () => false), false);
  assert.deepEqual(warnings, []);
});

test('文档治理树：新建时按任务用途命名并落库，开关停用时跳过；续办既有树只按现值记录', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worktree-governance-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'repo');
  const git = (args, cwd) => command('git', args, cwd);
  await git(['init', '--quiet', '-b', 'main', source]);
  for (const [key, value] of [['user.name', 'Governance Tree'], ['user.email', 'governance@example.invalid']]) {
    await git(['config', key, value], source);
  }
  await git(['commit', '--allow-empty', '--quiet', '-m', 'base'], source);
  const baseSha = (await git(['rev-parse', 'HEAD'], source)).trim();
  await git(['update-ref', 'refs/remotes/origin/main', baseSha], source);
  await git(['remote', 'add', 'origin', 'https://github.com/acme/demo.git'], source);
  const { store, filename } = await registry(t);
  const trees = [];
  const run = async (program, args, cwd) => {
    if (program === 'git') return git(args, cwd);
    const [group, action] = args;
    const option = flag => args[args.indexOf(flag) + 1];
    const reply = result => JSON.stringify({ ok: true, result });
    if (group === 'repo' && action === 'list') return reply({ repos: [{ ...repo, path: source }] });
    if (group === 'worktree' && action === 'create') {
      const target = path.join(root, 'tree-' + trees.length);
      await git(['worktree', 'add', '-b', option('--branch'), target, option('--base-branch')], source);
      const tree = { id: repo.id + '::' + target, repoId: repo.id, projectId: 'github:' + REPOSITORY,
        identity: { key: 'wt2:governance-' + trees.length }, path: target, branch: 'refs/heads/' + option('--branch'),
        baseRef: option('--base-branch'), comment: option('--comment'), displayName: option('--name') };
      trees.push(tree);
      return reply({ worktree: tree });
    }
    if (group === 'worktree' && action === 'list') return reply({ worktrees: trees, truncated: false });
    if (group === 'worktree' && ['show', 'set'].includes(action)) {
      const tree = trees.find(tree => 'identity:' + tree.identity.key === option('--worktree'));
      if (action === 'set') tree.displayName = option('--display-name');
      return reply({ worktree: tree });
    }
    throw new Error('unexpected Orca command ' + args.join(' '));
  };
  const activities = governanceActivities({ run, store, repoInfo: async () => ({ id: 'R_gov', full_name: REPOSITORY }),
    tip: async () => baseSha });
  const task = digit => ({ id: 'governance-' + digit.repeat(56), repository: REPOSITORY, repositoryId: 'R_gov',
    baseBranch: 'main', baseSha, branch: 'xieshu/governance-' + digit.repeat(56), planId: digit.repeat(64) });
  const first = task('1');
  assert.deepEqual(await activities.createGovernanceWorkspace(first), { status: 'ok',
    workspace: { identity: 'wt2:governance-0', id: trees[0].id, path: trees[0].path, branch: first.branch } });
  assert.deepEqual([trees[0].displayName, store.worktreeNames().map(({ state, reason, plannedName, operationKey }) => [state, reason, plannedName, operationKey])],
    ['文档治理 · main · 11111111', [['confirmed', 'orca-readback', '文档治理 · main · 11111111', first.id]]]);
  // 续办既有治理树：沿原校验，只按现值记录，不改名。
  trees[0].displayName = '人工命名';
  assert.equal((await activities.recoverGovernanceWorkspace(first)).status, 'ok');
  assert.deepEqual([trees[0].displayName, store.worktreeName(REPOSITORY, 'wt2:governance-0').reason], ['人工命名', 'manual-name']);
  // AC2：开关停用时新建的治理树保留初始名称，记为跳过。
  await setSetting('orca.worktreeDisplayName', false, { filename });
  const second = task('2');
  assert.equal((await activities.createGovernanceWorkspace(second)).status, 'ok');
  assert.deepEqual([trees[1].displayName, store.worktreeName(REPOSITORY, 'wt2:governance-1').state, store.worktreeName(REPOSITORY, 'wt2:governance-1').reason],
    ['治理-' + second.id.slice(-12), 'skipped', 'plugin-disabled']);
  await setSetting('orca.worktreeDisplayName', true, { filename });
  assert.equal((await activities.createGovernanceWorkspace(task('3'))).status, 'ok');
  assert.equal(trees[2].displayName, '文档治理 · main · 33333333');
});

// 真实的项目 CLI 进程、可执行的 Orca 替身与临时登记库：盘点、补名与续办都在隔离环境里办理。
test('项目 CLI：盘点只读，补名被拒绝时记下待补原因，按原身份续办先核对现值且只处理原树', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worktree-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const here = fileURLToPath(new URL('../', import.meta.url));
  const statePath = path.join(dir, 'registry.sqlite');
  const binary = path.join(dir, 'orca');
  const orcaState = path.join(dir, 'orca.json');
  const source = path.join(dir, 'source');
  await mkdir(source);
  const world = environment();
  await command('git', ['init', '--quiet', '-b', 'main'], source);
  const writers = await openWriterClaims(source);
  try {
    for (const claim of world.claims.filter(claim => claim.workspaceIdentity !== 'wt2:worker-112')) {
      const gitDir = path.join(source, '.git', 'worktrees', claim.workspaceIdentity.slice('wt2:'.length));
      await mkdir(gitDir, { recursive: true });
      writers.acquire({ ...claim, repository: REPOSITORY, gitDir, scopeDigest: 'a'.repeat(64) });
    }
  } finally {
    writers.close();
  }
  const seeded = openProjectStore(statePath);
  seeded.put({ profile: { repository: REPOSITORY, baseBranch: 'main' }, state: 'active' });
  register(seeded, world);
  seeded.close();
  await writeFile(binary, `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const stateFile = path.join(__dirname, 'orca.json');
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const [area, action, flag, value, , name] = process.argv.slice(2);
const selected = () => state.trees.find(tree => 'identity:' + tree.identity?.key === value);
let result;
if (area === 'repo' && action === 'list') result = { repos: [{ ...${JSON.stringify(repo)}, path: ${JSON.stringify(source)} }] };
if (area === 'worktree' && action === 'ps') result = { worktrees: state.trees, totalCount: state.trees.length };
if (area === 'worktree' && action === 'show') {
  if (state.failShow-- > 0) {
    writeFileSync(stateFile, JSON.stringify(state));
    console.error('Orca 回读超时');
    process.exit(1);
  }
  result = { worktree: selected() };
}
if (area === 'worktree' && action === 'set') {
  state.sets.push(value);
  if (state.mode === 'reject') { console.log(JSON.stringify({ ok: false, error: { message: 'Orca 拒绝修改显示名' } })); process.exit(1); }
  selected().displayName = name;
  // 写入已生效，但紧随其后的回读失败一次：回执不明。
  if (state.mode === 'unreadable') state.failShow = 1;
  // 状态只在模拟写入和消费上面的一次性回读故障时落盘；只读命令并发时读到的总是完整状态。
  writeFileSync(stateFile, JSON.stringify(state));
  result = { worktree: selected() };
}
if (!result) process.exit(2);
console.log(JSON.stringify({ ok: true, result }));
`, { mode: 0o700 });
  const orca = () => JSON.parse(readFileSync(orcaState, 'utf8'));
  const setMode = async mode => writeFile(orcaState, JSON.stringify({ ...orca(), mode }));
  // 结尾的换行用来发现改写：状态文件只在模拟写入和消费一次性回读故障时落盘。
  const initial = JSON.stringify({ trees: world.rows, sets: [], mode: 'ok', failShow: 0 }) + '\n';
  await writeFile(orcaState, initial);
  // 盘点并行调用 repo list、worktree ps 与单树详情；只读命令不改写状态文件，并发的进程才读不到被截断的空文件。
  const reads = [['repo', 'list'], ['worktree', 'ps', '--limit', '10000'],
    ...['wt2:worker-110', 'wt2:worker-114'].map(identity => ['worktree', 'show', '--worktree', 'identity:' + identity])];
  const replies = await Promise.all(reads.flatMap(args => Array.from({ length: 3 }, () => exec(binary, [...args, '--json', '--environment', 'local']))));
  assert.ok(replies.every(({ stdout }) => JSON.parse(stdout).ok === true));
  assert.equal(readFileSync(orcaState, 'utf8'), initial);

  const env = { ...process.env, XIESHU_PROJECT_STATE: statePath, ORCA_CLI_COMMAND: binary };
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [path.join(here, 'bin/project.mjs'), ...args], { cwd: here, env })).stdout);
  const naming = () => openProjectStore(statePath, { readOnly: true }).worktreeNames(REPOSITORY)
    .map(({ identity, operationKey, state, reason, attempts }) => ({ identity, operationKey, state, reason, attempts }))
    .toSorted((left, right) => left.identity.localeCompare(right.identity));

  // 试算只读：给出补名计划，不在登记库留记录。
  const plan = await cli('worktree-name', 'backfill');
  assert.deepEqual([plan.rename, plan.record, plan.keep], [4, 1, 2]);
  assert.deepEqual(naming(), []);

  // Orca 拒绝写入：按原身份与操作键记下待补原因；已命名的交付树只更正记录。
  await setMode('reject');
  const refused = await cli('worktree-name', 'backfill', '--apply');
  assert.deepEqual(refused.results.map(({ identity, action, state, reason }) => [identity, action, state, reason]).toSorted(), [
    ['wt2:governance', 'rename', 'pending', 'orca-rejected'], ['wt2:intake', 'record', 'confirmed', 'already-set'],
    ['wt2:topic', 'rename', 'pending', 'orca-rejected'], ['wt2:worker-110', 'rename', 'pending', 'orca-rejected'],
    ['wt2:worker-113', 'rename', 'pending', 'orca-rejected'],
  ]);
  assert.deepEqual(naming(), [
    { identity: 'wt2:governance', operationKey: world.governanceTask, state: 'pending', reason: 'orca-rejected', attempts: 1 },
    { identity: 'wt2:intake', operationKey: id('1'), state: 'confirmed', reason: 'already-set', attempts: 0 },
    { identity: 'wt2:topic', operationKey: id('c'), state: 'pending', reason: 'orca-rejected', attempts: 1 },
    { identity: 'wt2:worker-110', operationKey: workerKey(110), state: 'pending', reason: 'orca-rejected', attempts: 1 },
    { identity: 'wt2:worker-113', operationKey: workerKey(113, id('f')), state: 'pending', reason: 'orca-rejected', attempts: 1 },
  ]);
  // 工作台的读取入口回读待补状态与原因。
  const inventory = await cli('worktree-inventory');
  assert.deepEqual([inventory.plugin.enabled, inventory.summary.namingPending], [true, 4]);
  assert.deepEqual(inventory.rows.filter(row => row.naming.state === 'pending').map(row => [row.identity, row.naming.reasonText]), [
    ['wt2:worker-110', 'Orca 拒绝了显示名操作或回读'], ['wt2:worker-113', 'Orca 拒绝了显示名操作或回读'],
    ['wt2:topic', 'Orca 拒绝了显示名操作或回读'], ['wt2:governance', 'Orca 拒绝了显示名操作或回读'],
  ]);

  // Orca 接受写入但回读失败：回执不明，仍记为待补；显示名其实已经生效。
  await setMode('unreadable');
  const others = () => orca().trees.filter(tree => tree.identity?.key !== 'wt2:worker-110').map(tree => tree.displayName);
  const rest = others();
  const blind = await cli('worktree-name', 'retry', 'wt2:worker-110');
  assert.deepEqual([blind.action, blind.state, blind.reason, blind.attempts], ['rename', 'pending', 'receipt-unconfirmed', 2]);
  assert.equal(orca().trees.find(tree => tree.identity?.key === 'wt2:worker-110').displayName, '工单 #110 · Worker');
  // 再续办：先读 Orca，现值已是目标值，只确认完成，不重发。
  const written = orca().sets.length;
  assert.deepEqual([blind.identity, (await cli('worktree-name', 'retry', 'wt2:worker-110')).reason], ['wt2:worker-110', 'already-set']);
  assert.equal(orca().sets.length, written);
  assert.deepEqual([naming().find(row => row.identity === 'wt2:worker-110'), others(), orca().sets.slice(-1)],
    [{ identity: 'wt2:worker-110', operationKey: workerKey(110), state: 'confirmed', reason: 'already-set', attempts: 2 }, rest,
      ['identity:wt2:worker-110']]);

  // 开关停用后不再写入，待补记录保留。
  await cli('config', 'set', '--global', '--expected-revision', '0', '--operation-key', 'disable-tree-naming',
    'orca.worktreeDisplayName=false');
  assert.deepEqual([await cli('worktree-name', 'retry', 'wt2:topic'), orca().sets.length],
    [{ action: 'keep', identity: 'wt2:topic', state: 'pending', reason: 'plugin-disabled',
      reasonText: namingReasonText('plugin-disabled'), plannedName: '澄清 · orca-naming' }, written]);

  // 参数或身份不对时给出用法或原因，不改任何工作树。
  await assert.rejects(exec(process.execPath, [path.join(here, 'bin/project.mjs'), 'worktree-name', 'retry', 'wt2:none'], { cwd: here, env }),
    /没有这棵工作树：wt2:none/);
  for (const args of [['worktree-name', 'retry'], ['worktree-name', 'backfill', '--apply', 'extra'], ['worktree-inventory', '--apply']]) {
    await assert.rejects(exec(process.execPath, [path.join(here, 'bin/project.mjs'), ...args], { cwd: here, env }), /npm run project -- worktree-/);
  }
  assert.equal(orca().sets.length, written);
});
