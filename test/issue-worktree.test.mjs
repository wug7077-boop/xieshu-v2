import assert from 'node:assert/strict';
import test from 'node:test';

import { planIssueWorktree, prepareIssueWorktree } from '../src/agents/issue-worktree.mjs';

const input = { repository: 'acme/demo', issue: 14, workflowId: 'issue-14',
  baseBranch: 'main', issueTitle: 'Sparse input', allowedPaths: ['src/sum.mjs'] };
const repo = { id: 'repo-1', kind: 'git', path: '/sources/demo',
  gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } };
const base = '1'.repeat(40);
const next = '2'.repeat(40);
const sessionId = '19730531-22be-4b68-9740-61071c7271cc';

test('issue tree plans freeze the registered display title independently of the launch brief', async () => {
  const {run} = fakeHost();
  const plan = await planIssueWorktree({...input, displayTitle: '  修复中文 / 标题  '}, {run});
  assert.equal(plan.displayName, '#14 修复中文 / 标题');
  assert.match(plan.prompt, /Sparse input/);
  const invalid = await planIssueWorktree({...input, displayTitle: 'Invalid\nTitle'}, {run});
  assert.equal(invalid.displayName, undefined);
  const disabled = await planIssueWorktree({...input, displayTitle: '修复中文 / 标题', enableDisplayName: false}, {run});
  assert.equal(disabled.displayName, undefined);
  assert.match(disabled.prompt, /Sparse input/);
});

function fakeHost() {
  const state = { repos: [repo], origin: 'git@github.com:acme/demo.git', trees: [], agents: [],
    history: [], creation: base + ' branch: Created from refs/remotes/origin/main', launches: [] };
  async function run(executable, args, cwd) {
    const [group, action] = args;
    if (executable === 'git') {
      if (group === 'remote' && cwd === repo.path) return state.origin;
      if (group === 'rev-parse' && cwd === repo.path) return base;
      if (group === 'merge-base' && action === '--is-ancestor' && cwd === state.trees[0].path) {
        assert.deepEqual(args.slice(2), [base, state.creationHead]);
        if (!state.fastForward) throw new Error('not an ancestor');
        return '';
      }
      if (group === 'branch' && cwd === repo.path) return '';
      if (group === 'reflog' && cwd === state.trees[0].path) return state.creation;
    }
    const ok = result => JSON.stringify({ ok: true, result });
    if (group === 'repo' && action === 'list') return ok({ repos: state.repos });
    if (group === 'worktree' && action === 'create') {
      state.launches.push(args);
      if (state.failure) throw state.failure;
      return ok({ worktree: state.trees[0], launch: {
        worktreeId: state.trees[0].id, outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' },
      } });
    }
    if (group === 'worktree' && action === 'list') return ok({ worktrees: state.trees });
    if (group === 'worktree' && action === 'show') return ok({ worktree: state.trees[0] });
    if (group === 'agent' && action === 'list') return ok({ agents: state.agents });
    if (group === 'agent' && action === 'show') return ok({ orcaSessionId: sessionId, places: state.agents });
    if (group === 'agent' && action === 'read') return ok({ orcaSessionId: sessionId, kind: 'chat', agent: 'claude', entries: state.history });
    throw new Error('unexpected command ' + args.join(' '));
  }
  return { state, run };
}

// These saved plans used the original atomic Orca create/launch RPC. S11 exercises new plans through the CLI.
async function historicPlan(host) {
  const {writerProtocol, ...plan} = await planIssueWorktree(input, host);
  assert.equal(writerProtocol, 1);
  return plan;
}

function observed(plan, state) {
  const tree = { repoId: repo.id, projectId: 'github:' + plan.repository, linkedIssue: input.issue,
    id: 'repo-1::/trees/issue-14', identity: { key: 'wt2:local:tree14' }, path: '/trees/issue-14',
    branch: 'refs/heads/' + plan.branch, head: next, baseRef: plan.baseRef, comment: 'xieshu-issue-intake ' + plan.operationId };
  state.trees.push(tree);
  state.agents.push({ kind: 'chat', agent: 'claude', worktreeId: tree.id, orcaSessionId: sessionId });
  state.history.push({ kind: 'message', role: 'user', text: plan.prompt });
}

test('issue dispatch checks the native source repo and its live Git origin before starting Claude', async () => {
  const { run, state } = fakeHost();
  state.repos.push({ ...repo, id: 'another-source' });
  await assert.rejects(planIssueWorktree(input, { run }), /唯一对应/);
  state.repos.pop();
  const plan = await historicPlan({run});
  state.origin = 'https://github.com/acme/another.git';
  await assert.rejects(prepareIssueWorktree(plan, { run }), /origin 不一致/);
  assert.equal(state.launches.length, 0);
});

test('issue launch preserves the initial SHA after a fast candidate and requests the native issue link', async () => {
  const host = fakeHost();
  const plan = await historicPlan(host);
  observed(plan, host.state);
  const receipt = await prepareIssueWorktree(plan, host);
  assert.equal(receipt.result.worktree.head, base);
  const args = host.state.launches[0];
  assert.equal(args[args.indexOf('--issue') + 1], '14');
  assert.equal(args[args.indexOf('--surface') + 1], 'chat');
  assert.equal(args[args.indexOf('--agent') + 1], 'claude');
  assert.equal(args[args.indexOf('--prompt') + 1], plan.prompt);
});

test('native launch error retains the host key and replays precisely that request', async () => {
  const { state, run } = fakeHost();
  const plan = await historicPlan({run});
  const key = '1795341000000-7d25dc4e7cd649d9afe44de241f186c8';
  state.failure = Object.assign(new Error('lost'), { stdout: JSON.stringify({ ok: false, error: {
    code: 'agent_session_operation_unknown', message: 'ambiguous', data: { retrySafe: true, operationId: key },
  } }) });
  await assert.rejects(prepareIssueWorktree(plan, { run }), { code: 'ISSUE_WORKTREE_PENDING', operationId: key });
  observed(plan, state);
  delete state.failure;
  const receipt = await prepareIssueWorktree(plan, { run, recover: true, nativeOperationId: key });
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  const [first, replay] = state.launches;
  const index = replay.indexOf('--retry-launch');
  assert.deepEqual(replay.slice(index, index + 2), ['--retry-launch', key]);
  assert.deepEqual(replay.toSpliced(index, 2), first);
});

test('missing receipt uses read-only evidence and never recasts a later HEAD as the baseline', async () => {
  const { run, state } = fakeHost();
  const plan = await historicPlan({run});
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /不能唯一确认/);
  observed(plan, state);
  const receipt = await prepareIssueWorktree(plan, { run, recover: true });
  assert.equal(receipt.result.worktree.head, base);
  assert.equal(receipt.recovery.source, 'orca-workspace-session-readback');
  state.creation = next + ' commit: candidate';
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /创建基准/);
  assert.equal(state.launches.length, 0);
});

test('recovery refuses a foreign issue, a different journaled prompt, and a second agent', async () => {
  const { run, state } = fakeHost();
  const plan = await historicPlan({run});
  observed(plan, state);
  state.trees[0].linkedIssue++;
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /工单、工作树或原操作绑定不一致/);
  state.trees[0].linkedIssue = plan.issue;
  state.history[0].text = 'other';
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /派发简报/);
  state.agents.push({ ...state.agents[0], orcaSessionId: '19730531-22be-4b68-9740-61071c7271cd' });
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /会话尚不能唯一确认/);
  assert.equal(state.launches.length, 0);
});

test('native remote refresh binds the fast-forward creation SHA in both launch and read-only recovery', async () => {
  const { run, state } = fakeHost();
  const plan = await historicPlan({run});
  observed(plan, state);
  state.creationHead = '3'.repeat(40);
  state.creation = [next + ' commit: candidate', state.creationHead + ' branch: Created from ' + plan.baseRef].join('\n');
  state.fastForward = true;
  for (const recover of [false, true]) {
    const receipt = await prepareIssueWorktree(plan, { run, recover });
    assert.equal(receipt.result.worktree.head, state.creationHead);
    assert.equal(receipt.recovery.observedHead, next);
  }
  state.fastForward = false;
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /未证实是登记基准的快进/);
  assert.equal(state.launches.length, 1);
});
