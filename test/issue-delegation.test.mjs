import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { command } from '../src/agents/native-orca.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { grantAccess } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { issueDelegationClient } from '../src/control/issue-delegation-client.mjs';
import { dispatchIssueDelegation } from '../src/control/issue-delegation.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { runStopGuardHook } from '../src/control/stop-guard-hook.mjs';
import { communicationThreadId } from '../src/domain/communication.mjs';
import { candidateCountFromMessage } from '../src/domain/issue-delegation.mjs';
import { REVIEW_REPORT_SUBJECT } from '../src/domain/issue-review.mjs';
import { bindPathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';

const REPOSITORY = 'org/example';
const MAIN = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const profile = {repository: REPOSITORY, baseBranch: 'main', workflow: 'checks.yml', job: 'checks',
  allowedPaths: ['src/main.mjs']};
const worker = {key: 'fixture-check', kind: 'test', objective: '核对主模块的回归用例', paths: ['src/main.mjs']};
const candidate = {key: 'implementation', round: 'r1', kind: 'candidate', objective: '完成本单实现'};

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-delegation-test-'));
  const git = (cwd, ...args) => command('git', args, cwd).then(value => value.trim());
  let listening, store;
  t.after(async () => {
    await listening?.close();
    store?.close();
    await rm(root, {recursive: true, force: true});
  });
  const repo = {id: 'fixture-repo', kind: 'git', path: root,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + REPOSITORY}};
  await git(root, 'init', '-b', 'main');
  await git(root, 'config', 'user.name', 'Fixture');
  await git(root, 'config', 'user.email', 'fixture@example.invalid');
  await git(root, 'remote', 'add', 'origin', 'https://github.com/' + REPOSITORY + '.git');
  await git(root, 'commit', '--allow-empty', '-m', 'base');
  const baseSha = await git(root, 'rev-parse', 'HEAD');
  const profileDigest = projectDigest(profile);
  const filename = path.join(root, 'registry.sqlite');
  store = openProjectStore(filename);
  const project = {profile, state: 'active', onboardPlan: 'fixture-enrollment'};
  store.put(project);
  const contexts = new Map();
  const trees = [];
  const createTree = async ({name, branch, issue, parent, base, comment}) => {
    const target = path.join(root, 'tree-' + name);
    await git(root, 'worktree', 'add', '-b', branch, target, base);
    const worktree = {repoId: repo.id, projectId: 'github:' + REPOSITORY, id: repo.id + '::' + target,
      path: target, branch: 'refs/heads/' + branch, identity: {key: 'wt2:' + name}, linkedIssue: issue,
      parentWorktreeId: parent, comment, head: base};
    trees.push(worktree);
    return worktree;
  };
  for (const [issue, session] of [[1, MAIN], [2, OTHER]]) {
    const {threadId} = communicationThreadId(REPOSITORY, {issue});
    const branch = 'xieshu/' + threadId;
    const tree = await createTree({name: threadId, branch, issue, base: baseSha});
    const policy = bindPathPolicy(REPOSITORY, threadId, {rules: [{id: 'project.secret', path: 'secret/'}], exceptions: []},
      {mode: 'strict', paths: profile.allowedPaths});
    const intake = {workflowId: threadId, repository: REPOSITORY, issue, profileDigest};
    const binding = {workflowId: threadId, repository: REPOSITORY, issue, branch, sessionId: session, workspaceIdentity: tree.identity.key,
      baseSha, pathPolicyDigest: policy.digest};
    contexts.set(threadId + '-intake', {intake, binding, runId: 'temporal-intake-' + issue, enableHooks: false});
    store.putOperation(REPOSITORY, {id: threadId + '-intake', workflowId: threadId + '-intake',
      type: 'issueTaskIntake', state: 'reserved', profileDigest, onboardPlan: project.onboardPlan, managed: {pathPolicy: policy}});
    communicationService(store).bind({repository: REPOSITORY, issue, session});
  }

  const state = {starts: [], creates: [], loseCreate: false, loseStart: false, holdReadback: false, dualCandidate: undefined,
    terminal: false, mail: []};
  const reply = result => JSON.stringify({ok: true, result});
  const lookup = identity => trees.find(tree => 'identity:' + tree.identity.key === identity);
  function workFor(session) {
    return state.starts.find(start => 'orca_session_id:' + start.sessionId === session);
  }
  function dispatchFor(start) {
    return {id: start.dispatchId, run_id: start.runId, task_id: start.taskId, assignee_handle: start.assigneeHandle,
      ...(start.paneKey ? {assignee_pane_key: start.paneKey} : {assignee_orca_session_id: start.sessionId})};
  }
  const run = async (program, args, cwd) => {
    if (program === 'git') return command(program, args, cwd);
    const option = flag => args[args.indexOf(flag) + 1];
    switch (args.slice(0, 2).join(' ')) {
      case 'repo list': return reply({repos: [repo]});
      case 'worktree list': return reply({worktrees: trees});
      case 'worktree show': return reply({worktree: lookup(option('--worktree'))});
      case 'worktree create': {
        const parent = lookup(option('--parent-worktree'));
        const worktree = await createTree({name: option('--name'), branch: option('--branch'), base: option('--base-branch'),
          issue: Number(option('--issue')), parent: parent.id, comment: option('--comment')});
        state.creates.push(worktree);
        if (state.loseCreate) throw new Error('建树已生效但回执丢失');
        return reply({worktree});
      }
      case 'agent list': {
        const target = lookup(option('--worktree'));
        return reply({agents: state.starts.filter(start => start.worktreeId === target.id)
          .map(start => ({orcaSessionId: start.sessionId, worktreeId: start.worktreeId, agent: start.agent,
            ...(start.paneKey ? {kind: 'terminal', paneKey: start.paneKey} : {kind: 'chat'})}))});
      }
      case 'orchestration worker-start': {
        const worktree = lookup(option('--worktree'));
        const brief = await readFile(option('--spec-file'), 'utf8');
        const coordinator = option('--from');
        const agent = option('--agent');
        assert.equal(cwd, worktree.path);
        assert.equal(coordinator, 'orca_session_id:' + (worktree.linkedIssue === 1 ? MAIN : OTHER));
        const id = state.starts.length + 11;
        const start = {runId: 'orca-run-' + coordinator, taskId: 'task-' + id, dispatchId: 'dispatch-' + id,
          sessionId: '00000000-0000-4000-8000-' + String(id).padStart(12, '0'), worktreeId: worktree.id, brief, agent,
          ...(state.terminal && {requestId: 'request-' + id, paneKey: 'tab-1:leaf-' + id, assigneeHandle: 'term-' + id})};
        state.starts.push(start);
        if (state.loseStart) throw new Error('派工已生效但回执丢失');
        return reply({receipt: {runId: start.runId, taskId: start.taskId, dispatchId: start.dispatchId, requestId: start.requestId}});
      }
      case 'orchestration run-current': return reply({run: {id: 'orca-run-' + option('--from')}});
      case 'orchestration task-list':
        if (state.holdReadback) throw new Error('原 Task 暂不可读');
        return reply({runId: option('--run'), tasks: state.starts.filter(start => start.runId === option('--run'))
          .map(start => ({id: start.taskId, run_id: start.runId, dispatch_id: start.dispatchId, spec: start.brief}))});
      case 'orchestration dispatch-show':
        return reply({dispatch: dispatchFor(state.starts.find(start => start.taskId === option('--task')))});
      case 'orchestration inbox':
        return reply({messages: state.mail.filter(item => 'run:' + item.run_id === option('--terminal'))});
      case 'orchestration request-show': {
        const start = state.starts.find(item => item.requestId === option('--request'));
        return reply({requestId: start.requestId, method: 'orchestration.workerStart', state: 'completed',
          receipt: {runId: start.runId, taskId: start.taskId, dispatchId: start.dispatchId,
            stage: 'input_accepted', turnStart: 'observed',
            effects: [{kind: 'dispatch_input', state: 'accepted', id: start.assigneeHandle}]}});
      }
      case 'orchestration worker-show': {
        const start = state.starts.find(item => item.dispatchId === option('--dispatch'));
        return reply({dispatch: dispatchFor(start), projection: {runId: start.runId, taskId: start.taskId,
          dispatchId: start.dispatchId, workspace: {id: start.worktreeId}, evidence: {durable: true}}});
      }
      case 'agent show': {
        const start = workFor(args[2]);
        return reply({orcaSessionId: start.sessionId, places: [{worktreeId: start.worktreeId}]});
      }
      case 'agent read': {
        const start = workFor(args[2]);
        return reply({orcaSessionId: start.sessionId, kind: 'chat', agent: start.agent,
          entries: [{kind: 'message', role: 'user', text: 'Orca dispatch\n=== TASK ===\n' + start.brief}]});
      }
      default: throw new Error('意外的模拟 Orca 调用：' + args.join(' '));
    }
  };

  const delegations = issueDelegationClient(store, {
    // Reopen SQLite as the production Activity does. Native reads and writes use the fixture transport.
    async delegate(reservation, {actor, delegation}) {
      const activityStore = openProjectStore(filename);
      try {
        return await dispatchIssueDelegation(activityStore, contexts.get(reservation.id), actor, delegation,
          {run, dualCandidate: state.dualCandidate});
      } finally {
        activityStore.close();
      }
    },
  });
  listening = await listenCommunication(communicationService(store, {run}), {port: 0, delegations});
  const env = {XIESHU_COMMUNICATION_HOME: path.join(root, 'grants')};
  const id = communicationThreadId(REPOSITORY, {issue: 1}).threadId;
  const otherId = communicationThreadId(REPOSITORY, {issue: 2}).threadId;
  async function client(role, extra = {}) {
    const {file} = grantAccess(store, {role, repository: REPOSITORY, api: listening.url, env, ...extra});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    return communicationClient(listening.url, {token, session: extra.session});
  }
  const main = await client('agent', {session: MAIN, threadId: id, issue: 1});
  const other = await client('agent', {session: OTHER, threadId: otherId, issue: 2});
  const user = await client('workbench');
  return {store, state, main, other, user, id, otherId, root, git, baseSha, trees, project, client, filename};
}

const fails = (promise, code) => assert.rejects(promise, {code});

test('AC1/AC2: original Issue owns the delegation and lost tree or dispatch receipts never create parallel work', async t => {
  const f = await fixture(t);
  f.state.loseCreate = true;
  const created = await f.main.delegate(f.id, worker);
  assert.equal(created.status, 'pending-reconciliation');
  assert.equal(f.state.starts.length, 0);
  f.state.loseStart = true;
  f.state.holdReadback = true;
  const started = await f.main.delegate(f.id, worker);
  assert.equal(started.status, 'pending-reconciliation');
  assert.equal(started.operationId, created.operationId);
  assert.match(started.reason, /回执丢失/);
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);

  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, {...worker, key: 'another-call-for-same-work'});
  assert.equal(assigned.operationId, started.operationId);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.repository, REPOSITORY);
  assert.equal(assigned.issue, 1);
  assert.equal(assigned.owner.mainSessionId, MAIN);
  assert.equal(assigned.owner.runId, 'temporal-intake-1');
  assert.equal(assigned.assignee.sessionId, f.state.starts[0].sessionId);
  assert.deepEqual(assigned.scope, {kind: 'test', objective: worker.objective, paths: worker.paths, baseSha: f.baseSha});
  assert.equal((await f.main.delegations(f.id)).delegations.length, 1);
  assert.equal((await f.other.delegations(f.otherId)).delegations.length, 0);
  await fails(f.other.delegations(f.id), 'scope-denied');
  await fails(f.other.delegate(f.id, worker), 'scope-denied');
  await fails(f.user.delegate(f.id, worker), 'scope-denied');
  await fails(f.main.delegate(f.id, {...worker, issue: 2}), 'unknown-field');
  assert.equal(f.state.creates.length, 1);
  assert.equal(f.state.starts.length, 1);
});

test('AC2/AC3: competing submissions share one operation and scope or target drift stays blocked', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.main.delegate(f.id, worker), f.main.delegate(f.id, worker)]);
  assert.equal(results[0].operationId, results[1].operationId);
  assert.equal((await f.main.delegate(f.id, worker)).status, 'assigned');
  await fails(f.main.delegate(f.id, {...worker, objective: '同键换了目标'}), 'delegation-conflict');
  await fails(f.main.delegate(f.id, {...worker, key: 'widen', paths: ['src/foreign.mjs']}), 'delegation-outside-scope');
  f.store.put({...f.project, onboardPlan: 'a-different-enrollment'});
  await fails(f.main.delegate(f.id, {...worker, key: 'other-task'}), 'delegation-not-authorized');
  assert.equal(f.state.starts.length, 1);
  assert.equal(f.state.creates.length, 1);
});

test('AC4/AC5: the current entry records the single choice, then a new double decision adds only B', async t => {
  const f = await fixture(t);
  const pending = await f.main.delegate(f.id, candidate);
  assert.equal(pending.status, 'awaiting-choice');
  assert.equal(pending.defaultCount, 1);
  assert.equal(pending.channel, 'workbench');
  assert.equal(pending.request.actor.session, MAIN);
  assert.deepEqual(pending.request.options, ['单候选（默认）', '双候选']);
  assert.equal((await f.main.delegate(f.id, candidate)).request.requestId, pending.request.requestId);
  assert.equal((await f.user.view(f.id)).requests[0].requestId, pending.request.requestId);
  assert.equal(f.state.starts.length, 0);

  f.store.putFlowPlugin({id: 'workbench-control', enabled: false});
  await fails(f.user.answer(f.id, pending.request.requestId, {operationKey: 'old-entry', answer: {option: '单候选（默认）'}}), 'channel-changed');
  const nativeUser = {entry: 'main-agent'};
  const one = await f.main.answer(f.id, pending.request.requestId,
    {operationKey: 'one', answer: {option: '单候选（默认）'}}, nativeUser);
  const single = {...candidate, decision: {count: 1, sequence: one.sequence}};
  const a = await f.main.delegate(f.id, candidate);
  assert.equal(a.slot, 'A');
  assert.equal(a.status, 'assigned');
  assert.equal(a.decision.ref.eventId, one.eventId);
  assert.equal((await f.main.delegate(f.id, single)).operationId, a.operationId);
  await fails(f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: one.sequence}}), 'candidate-choice-conflict');
  await fails(f.main.delegate(f.id, {...candidate, decision: {count: 3, sequence: one.sequence}}), 'unsupported-candidate-count');
  assert.equal(f.state.starts.length, 1);

  const reply = await f.main.message(f.id, {operationKey: 'switch', text: '这一轮改为两个独立候选。'}, nativeUser);
  const dual = {...candidate, decision: {count: 2, sequence: reply.sequence, quote: '两个独立候选'}};
  const held = await f.main.delegate(f.id, dual);
  assert.equal(held.status, 'extension-unavailable');
  assert.equal(held.decision.ref.eventId, reply.eventId);
  assert.equal(f.state.starts.length, 1);
  assert.equal((await f.main.delegations(f.id)).rounds[0].decisions.at(-1).count, 2);

  f.state.dualCandidate = async ({decision, task}, dispatch) => {
    assert.equal(decision.ref.eventId, reply.eventId);
    assert.equal(task.scope.baseSha, f.baseSha);
    assert.equal(task.issue, 1);
    return Promise.all([dispatch('A'), dispatch('B')]);
  };
  const doubled = await f.main.delegate(f.id, dual);
  assert.equal(doubled.status, 'handed-to-extension');
  assert.equal(doubled.extension[0].operationId, a.operationId);
  assert.equal(doubled.extension[1].slot, 'B');
  assert.equal(doubled.extension[1].status, 'assigned');
  assert.deepEqual((await f.main.delegate(f.id, dual)).extension.map(item => item.operationId),
    doubled.extension.map(item => item.operationId));
  assert.equal((await f.main.delegate(f.id, single)).status, 'choice-superseded');
  await fails(f.main.delegate(f.id, {...dual, round: 'r2', key: 'another-implementation'}), 'candidate-choice-reused');
  assert.equal(f.state.starts.length, 2);
  assert.equal(f.state.creates.length, 2);
});

test('AC4: already confirmed double uses the original user event, with no Worker when the extension is absent', async t => {
  const f = await fixture(t);
  const prior = await f.user.message(f.id, {operationKey: 'prior-choice', text: '双候选'});
  const result = await f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: prior.sequence}});
  assert.equal(result.status, 'extension-unavailable');
  assert.equal(result.decision.ref.eventId, prior.eventId);
  assert.equal((await f.main.delegate(f.id, candidate)).decision.ref.eventId, prior.eventId);
  assert.deepEqual((await f.user.view(f.id)).requests, []);
  assert.equal(f.state.creates.length, 0);
  assert.equal(f.state.starts.length, 0);
});

test('AC6: ordinary work and a Reviewer use the same ownership, path authorization and reconciliation', async t => {
  const f = await fixture(t);
  const testWork = await f.main.delegate(f.id, worker);
  assert.equal(testWork.status, 'assigned');
  const parent = f.trees.find(tree => tree.linkedIssue === 1);
  await f.git(parent.path, 'commit', '--allow-empty', '-m', 'review target');
  const sha = await f.git(parent.path, 'rev-parse', 'HEAD');
  const review = {key: 'review', kind: 'review', objective: '检查指定候选的回归与验收证据', sha, paths: worker.paths};
  await fails(f.other.delegate(f.otherId, review), 'delegation-outside-ref');
  await fails(f.main.delegate(f.id, {...review, paths: ['other.mjs']}), 'delegation-outside-scope');
  f.state.loseStart = true;
  f.state.holdReadback = true;
  const pending = await f.main.delegate(f.id, review);
  assert.equal(pending.status, 'pending-reconciliation');
  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, review);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.operationId, pending.operationId);
  assert.deepEqual(assigned.owner, testWork.owner);
  assert.equal(assigned.scope.baseSha, sha);
  assert.equal(assigned.scope.kind, 'review');
  assert.notEqual(assigned.assignee.sessionId, testWork.assignee.sessionId);
  assert.equal(f.state.starts.length, 2);
});

test('#112 AC1–AC4: only the original main session receives the full review of selected A or integrated C', async t => {
  const f = await fixture(t);
  const choice = await f.user.message(f.id, {operationKey: 'choose-two', text: '双候选'});
  f.state.dualCandidate = async (_context, dispatch) => Promise.all([dispatch('A'), dispatch('B')]);
  const {extension: [a, b]} = await f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: choice.sequence}});
  f.state.dualCandidate = undefined;
  const parent = f.trees.find(tree => tree.linkedIssue === 1 && !tree.parentWorktreeId).path;
  const program = compare => [
    'export function average(total, count) {',
    `  if (count ${compare} 0) throw new RangeError('count');`,
    '  return total / count;',
    '}',
  ].join('\n') + '\n';
  async function version(tree, body, message) {
    await mkdir(path.join(tree, 'src'), {recursive: true});
    await writeFile(path.join(tree, 'src/main.mjs'), body);
    await f.git(tree, 'add', 'src/main.mjs');
    await f.git(tree, 'commit', '-m', message);
    return f.git(tree, 'rev-parse', 'HEAD');
  }
  const shaA = await version(a.worktree.path, program('<'), 'A');
  const shaB = await version(b.worktree.path, program('<='), 'B');
  const requestA = {key: 'review-a', kind: 'review', objective: 'AC1 校验 count 为零与负数的平均值', sha: shaA,
    review: {required: true, source: '比较后选定 A'}};
  const reviewA = await f.main.delegate(f.id, requestA);
  assert.equal(reviewA.status, 'assigned');
  assert.equal(reviewA.scope.baseSha, shaA);
  assert.equal(reviewA.scope.review.diffBaseSha, f.baseSha);
  assert.ok(![MAIN, a.assignee.sessionId, b.assignee.sessionId].includes(reviewA.assignee.sessionId));
  const brief = f.state.starts.find(start => start.sessionId === reviewA.assignee.sessionId).brief;
  assert.ok(brief.includes(f.baseSha + '...' + shaA));
  assert.match(brief, /反证/);
  assert.deepEqual(await runStopGuardHook({agent: 'codex', filename: f.filename, stdinText: JSON.stringify({
    cwd: reviewA.worktree.path, hook_event_name: 'Stop', session_id: reviewA.assignee.sessionId, last_assistant_message: '审查已提交',
  })}), {action: 'allow'});
  assert.deepEqual((await f.main.delegations(f.id)).review, {
    operationId: reviewA.operationId, sha: shaA, selectedSha: shaA, required: true, enabled: true,
    status: 'awaiting-review', reason: 'missing-conclusion',
  });
  assert.deepEqual((await f.main.delegations(f.id)).delegations.filter(item => item.scope.kind === 'review')
    .map(item => item.scope.baseSha), [shaA]);

  const diff = await f.git(parent, 'diff', f.baseSha + '...' + shaA);
  assert.match(diff, /^\+  return total \/ count;$/mu);
  async function readAverage(sha) {
    const contents = await f.git(parent, 'show', sha + ':src/main.mjs');
    return (await import('data:text/javascript,' + encodeURIComponent(contents))).average;
  }
  const average = await readAverage(shaA);
  assert.equal(average(10, 0), Infinity);
  assert.throws(() => average(10, -1), RangeError);
  const finding = {path: 'src/main.mjs', line: 3, side: 'candidate', trigger: 'average(10, 0)',
    impact: '返回 Infinity', evidence: '读取候选 src/main.mjs 并执行 average(10, 0)',
    counterevidence: '第 2 行保护只覆盖负数，count 为零仍进入除法'};
  const dismissed = {suspicion: '负数也进入除法', evidence: '第 2 行在 average(10, -1) 抛出 RangeError'};
  const checks = [{criterion: 'AC1', result: '零进入除法，负数被拦截', evidence: '按固定提交读回并运行最小示例'}];
  async function submit(record, body = {}, {from, subject = REVIEW_REPORT_SUBJECT} = {}) {
    const {runId, taskId, dispatchId, sessionId} = record.assignee;
    const sequence = f.state.mail.length + 1;
    const id = 'review-mail-' + sequence;
    f.state.mail.push({id, sequence, run_id: runId, to_handle: 'run:' + runId,
      from_handle: 'orca_session_id:' + (from ?? sessionId), type: 'worker_done', subject,
      payload: JSON.stringify({taskId, dispatchId, outcome: 'succeeded'}),
      body: JSON.stringify({delegationId: record.operationId, sessionId, sha: record.scope.baseSha, checks, findings: [], ...body})});
    return f.main.collectWorkerReports(f.id, {messageId: id});
  }
  await fails(submit(reviewA, {}, {from: a.assignee.sessionId}), 'report-owner-mismatch');
  await fails(submit(a, {sha: shaA}), 'review-owner-mismatch');
  await fails(submit(reviewA, {delegationId: b.operationId}), 'review-owner-mismatch');
  await fails(submit(reviewA, {sessionId: MAIN}), 'review-owner-mismatch');
  await fails(submit(reviewA, {sha: shaB}), 'wrong-review-sha');
  await fails(submit(reviewA, {findings: [{...finding, counterevidence: ''}]}), 'invalid-review-text');
  await fails(submit(reviewA, {}, {subject: '普通交卷'}), 'review-conclusion-required');
  assert.equal((await f.main.delegations(f.id)).review.status, 'awaiting-review');
  assert.equal((await submit(reviewA, {findings: [finding], dismissed: [dismissed]})).received, 1);
  assert.equal((await submit(reviewA, {findings: [finding], dismissed: [dismissed]})).duplicates, 1);
  await fails(submit(reviewA), 'review-conclusion-conflict');
  const readA = await f.main.delegations(f.id);
  assert.equal(readA.review.status, 'completed');
  const originalReceipt = readA.delegations.find(item => item.operationId === reviewA.operationId).reviewReceipt;
  assert.equal(originalReceipt.conclusion.sha, shaA);
  assert.equal(originalReceipt.conclusion.delegationId, reviewA.operationId);
  assert.deepEqual(originalReceipt.conclusion.findings, [finding]);
  assert.deepEqual(originalReceipt.conclusion.dismissed, [dismissed]);
  assert.equal(originalReceipt.source.dispatchId, reviewA.assignee.dispatchId);
  await fails(f.user.delegations(f.id), 'scope-denied');
  const reader = await f.client('reader', {threadId: f.id, issue: 1});
  await fails(reader.delegations(f.id), 'scope-denied');
  await fails(f.other.delegations(f.id), 'scope-denied');
  assert.deepEqual((await reader.workerReports(f.id)).reports, []);
  assert.ok(!(await f.user.view(f.id)).events.some(event => JSON.stringify(event).includes('Infinity')));

  const focus = await f.main.delegate(f.id, {key: 'compare-b', kind: 'review', objective: '核对 B 的 count 保护',
    sha: shaB, review: {mode: 'focused'}});
  const averageB = await readAverage(shaB);
  assert.throws(() => averageB(10, 0), RangeError);
  const guarded = [{criterion: 'AC1', result: '零和负数都被拦截', evidence: '固定差异第 2 行与实测 RangeError'}];
  assert.equal((await submit(focus, {checks: guarded})).received, 1);
  assert.equal((await f.main.delegations(f.id)).review.selectedSha, shaA);

  const shaC = await version(parent, program('<=') + '// Integrated result\n', 'C integrates A and B');
  const averageC = await readAverage(shaC);
  assert.throws(() => averageC(10, 0), RangeError);
  const reviewC = await f.main.delegate(f.id, {...requestA, key: 'review-c', sha: shaC, review: {source: '整合 A、B 得到 C'}});
  assert.equal(reviewC.status, 'assigned');
  const waiting = await f.main.delegations(f.id);
  assert.equal(waiting.review.selectedSha, shaC);
  assert.equal(waiting.review.required, true);
  assert.equal(waiting.review.status, 'awaiting-review');
  assert.deepEqual(waiting.delegations.filter(item => item.slot).map(item => item.slot).sort(), ['A', 'B']);
  assert.deepEqual(waiting.delegations.filter(item => item.scope.review?.mode === 'full').map(item => item.scope.baseSha), [shaA, shaC]);
  assert.equal((await f.main.delegate(f.id, requestA)).status, 'review-superseded');
  await fails(submit(reviewC, {sha: shaB}), 'wrong-review-sha');
  assert.equal((await submit(reviewC, {checks: guarded})).received, 1);
  const completed = await f.main.delegations(f.id);
  assert.equal(completed.review.status, 'completed');
  assert.equal(completed.review.selectedSha, shaC);
  assert.deepEqual(completed.delegations.find(item => item.operationId === reviewC.operationId).reviewReceipt.conclusion.findings, []);
  assert.deepEqual(completed.delegations.find(item => item.operationId === reviewA.operationId).reviewReceipt, originalReceipt);
  assert.equal(f.state.starts.length, 5);
});

test('AC6: a terminal Worker is confirmed by the original durable input and target session', async t => {
  const f = await fixture(t);
  f.state.terminal = true;
  f.state.holdReadback = true;
  const pending = await f.main.delegate(f.id, worker);
  assert.equal(pending.status, 'pending-reconciliation');
  assert.equal(pending.receipt.requestId, f.state.starts[0].requestId);
  f.state.holdReadback = false;
  const assigned = await f.main.delegate(f.id, worker);
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.assignee.sessionId, f.state.starts[0].sessionId);
  assert.equal(assigned.assignee.worktreeId, assigned.worktree.id);
  assert.deepEqual(assigned.assignee.sender, {handle: f.state.starts[0].assigneeHandle, paneKey: f.state.starts[0].paneKey});
  assert.match(f.state.starts[0].brief, /协枢 Worker 报告/);
  assert.equal(f.state.starts.length, 1);
});

test('AC4/AC5: original message semantics reject negated, listed and excess quantities', async t => {
  const f = await fixture(t);
  const message = (operationKey, text) => f.user.message(f.id, {operationKey, text});
  const cited = (reply, count, quote) => ({...candidate, decision: {count, sequence: reply.sequence, quote}});

  const negative = await message('negative', '本轮不要双候选，只做单候选');
  assert.equal(candidateCountFromMessage('本轮不要双候选，只做单候选', '单候选'), 1);
  await fails(f.main.delegate(f.id, cited(negative, 2, '双候选')), 'candidate-choice-unconfirmed');
  const options = await message('options', '可选方案包括单候选、双候选');
  await fails(f.main.delegate(f.id, cited(options, 2, '双候选')), 'candidate-choice-unconfirmed');
  assert.equal(f.state.starts.length, 0);

  const serial = await message('serial', '按依赖串行以 Codex 单候选开工');
  const assigned = await f.main.delegate(f.id, cited(serial, 1, '单候选'));
  assert.equal(assigned.status, 'assigned');
  assert.equal(assigned.decision.ref.eventId, serial.eventId);
  const notAnAmendment = await message('negative-amendment', '本轮不要双候选，只做单候选');
  await fails(f.main.delegate(f.id, cited(notAnAmendment, 2, '双候选')), 'candidate-choice-unconfirmed');
  const listAmendment = await message('listed-amendment', '在单候选和双候选之间还没有选');
  await fails(f.main.delegate(f.id, cited(listAmendment, 2, '双候选')), 'candidate-choice-unconfirmed');
  const tooMany = await message('three', '本轮请做三份独立候选');
  await fails(f.main.delegate(f.id, cited(tooMany, 3, '三份独立候选')), 'unsupported-candidate-count');
  await fails(f.main.delegate(f.id, cited(tooMany, 2, '三份独立候选')), 'unsupported-candidate-count');
  const reread = await f.main.delegations(f.id);
  assert.equal(reread.delegations.length, 1);
  assert.equal(reread.delegations[0].operationId, assigned.operationId);
  assert.deepEqual(reread.rounds[0].decisions.map(item => item.count), [1]);
  assert.deepEqual((await f.user.view(f.id)).requests, []);
  assert.equal(f.state.starts.length, 1);

  const next = {...candidate, round: 'r2', key: 'next'};
  const nextQuestion = await f.main.delegate(f.id, next);
  assert.equal(nextQuestion.status, 'awaiting-choice');
  assert.equal(f.state.starts.length, 1);
});

const fullApproval = '批准五张定稿，先 #110，按依赖串行以 Codex 单候选开工';
const quotedQuestion = '> 协枢按每张卡的具体版本登记开工。对 [这五张定稿卡](review.md)，你批准以下哪一项？PR 合并仍按各自的完整 SHA 单独办理。';
for (const [format, text] of [
  ['完整批准原句', fullApproval],
  ['引用前一问后明确答复', quotedQuestion + '\n\n' + fullApproval],
]) {
  test('AC4: ' + format + '经原会话入口沿用单候选，零重复提问', async t => {
    const f = await fixture(t);
    f.store.putFlowPlugin({id: 'workbench-control', enabled: false});
    const reply = await f.main.message(f.id, {operationKey: 'approval', text}, {entry: 'main-agent'});
    const input = {...candidate, decision: {count: 1, sequence: reply.sequence, quote: '单候选'}};
    const result = await f.main.delegate(f.id, input);
    assert.equal(result.status, 'assigned');
    assert.equal(result.decision.ref.eventId, reply.eventId);
    assert.equal((await f.main.delegate(f.id, input)).operationId, result.operationId);
    assert.deepEqual((await f.main.view(f.id)).requests, []);
    assert.equal(f.state.starts.length, 1);
  });
}

test('AC4/AC5: quoted, historical, hypothetical and listed quantities cannot authorize a current dispatch', async t => {
  const f = await fixture(t);
  const references = [
    '> 本轮请做双候选\n> 也可以选单候选。\n\n批准五张定稿，先 #110',
    '> 引用上轮的答复\n本轮请做双候选',
    '```\n本轮请做双候选\n```\n\n批准五张定稿',
    '上一轮选择双候选，本轮先完成定稿',
    '上次说过，做双候选',
    '我之前说过，做双候选',
    '如果模板允许，改成双候选',
    '假设要开工，改为双候选',
    '选项有两种，可以单候选，也可以双候选',
    '举例，做双候选',
    '这个是示例，做双候选',
  ];
  for (const [index, text] of references.entries()) {
    const reply = await f.user.message(f.id, {operationKey: 'unconfirmed-' + index, text});
    await fails(f.main.delegate(f.id, {...candidate, decision: {count: 2, sequence: reply.sequence, quote: '双候选'}}),
      'candidate-choice-unconfirmed');
  }
  assert.equal(f.state.starts.length, 0);
  assert.deepEqual((await f.main.delegations(f.id)).rounds, []);

  const explicit = await f.user.message(f.id, {operationKey: 'current-with-history',
    text: '> 本轮请做双候选\n\n上一轮试过双候选，本轮只做单候选'});
  const result = await f.main.delegate(f.id, {...candidate, decision: {count: 1, sequence: explicit.sequence}});
  assert.equal(result.status, 'assigned');
  assert.equal(f.state.starts.length, 1);
});
