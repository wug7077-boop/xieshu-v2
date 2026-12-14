import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { DatabaseSync } from 'node:sqlite';

import { planIssueWorktree, prepareIssueWorktree, readonlySessionDetached } from '../src/agents/issue-worktree.mjs';
import { configuredAgent } from '../src/agents/native-orca.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { startWorkspaceWriter } from '../src/agents/workspace-writer.mjs';
import { setAgentProfile } from '../src/control/agent-profiles.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { pendingIssueWorkspace, resolveIssueWorktreePlan } from '../src/control/run-issue-task.mjs';

const exec = promisify(execFile);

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

test('candidate launch brief carries the pinned basis, evidence requirements and stop marker', async () => {
  const {run} = fakeHost();
  const issueCard = {revision: 'a'.repeat(64), goal: '保持原有输出', scope: '修复求和',
    acceptance: '- AC1: 保留舍入误差', document: {url: `https://github.com/acme/demo/blob/${next}/spec.md`}};
  const {prompt} = await planIssueWorktree({...input, issueCard}, {run});
  for (const part of [
    `工单版本 ${issueCard.revision}`, issueCard.document.url, issueCard.goal, issueCard.scope, issueCard.acceptance,
    `登记基准 ${base}`, '自行安排探索、实现、复现和验证的顺序', '可以先试实现再取证',
    '登记基准上的原反例', '同一输入在候选上的结果及相关回归', '版本、夹具和环境', '纯新增能力',
    '| AC 编号 | 候选完整 SHA | 实际结果 | 证据 |', '评审从平台按同一 SHA 回读 PR 和 CI 证据',
    '原 Run、原工作树和本会话', '可复现输入、复核命令与实际结果、冲突条目和待决定的行为',
    `XIESHU_BLOCKED ${input.workflowId} <具体原因>`, `XIESHU_CANDIDATE ${input.workflowId} <完整SHA>`,
  ]) assert.ok(prompt.includes(part), part);
  assert.doesNotMatch(prompt, /先运行.*测试|完成后运行测试/);
  assert.equal(prompt.includes('\n排除\n'), false);

  const withExcluded = {...issueCard, excluded: '- 严禁修改 src/engine/\n- 不调整表结构'};
  const {prompt: excludedPrompt} = await planIssueWorktree({...input, issueCard: withExcluded}, {run});
  assert.ok(excludedPrompt.includes('排除\n' + withExcluded.excluded));
});

test('managed launch brief gives the original agent the scoped task conversation commands', async () => {
  const {run} = fakeHost();
  const plan = await planIssueWorktree({...input, communicationControlRoot: "/trusted/control's source"}, {run});
  const prefix = "npm --prefix '/trusted/control'\\''s source' run --silent project -- communication";
  assert.ok(plan.prompt.includes(prefix + ' show acme/demo --issue 14'));
  assert.ok(plan.prompt.includes(prefix + ' message acme/demo --issue 14 --operation-key'));
  // 授权可能由启动异步完成：只允许再核对一次，失败后转由协调者或控制端转述。
  assert.match(plan.prompt, /再核对一次/);
  assert.match(plan.prompt, /停止重试.*收尾报告.*转述/);
  assert.doesNotMatch(plan.prompt, /稍候沿同一命令核对/);
  assert.doesNotMatch((await planIssueWorktree(input, {run})).prompt, /communication message/);
});

test('launch brief leaves a thread already bound to its main session to that session and asks for a relay report', async () => {
  const {run} = fakeHost();
  const owner = '44444444-4444-4444-8444-444444444444';
  const plan = await planIssueWorktree({...input, communicationControlRoot: '/trusted/control', taskConversation: {owner}}, {run});
  // 不要求 Worker 访问线程，也不留连续重试的提示。
  assert.doesNotMatch(plan.prompt, /communication (show|message)/);
  assert.doesNotMatch(plan.prompt, /再核对一次/);
  assert.match(plan.prompt, new RegExp(`原主会话 ${owner}`));
  assert.match(plan.prompt, /写进收尾报告/);
  assert.match(plan.prompt, /请由其或控制端转述/);
});

test('只读验收的提示同样按任务对话归属分支：本会话将成主会话时发结论，否则写进收尾报告待转述', async () => {
  const {run} = fakeHost();
  const owner = '44444444-4444-4444-8444-444444444444';
  const base = {...input, communicationControlRoot: '/trusted/control', acceptance: 'read-only'};
  const bound = await planIssueWorktree(base, {run});
  // 只读核对与只再核对一次的要求并存，结论仍由本会话作为一条消息发出。
  assert.match(bound.prompt, /再核对一次/);
  assert.match(bound.prompt, /逐条对照验收条件做只读核对，把结论.*作为一条消息发到任务对话/);
  assert.match(bound.prompt, /结论发出后即结案/);
  assert.match(bound.prompt, /本次不产生候选：最终回复末行不要写 XIESHU_CANDIDATE。/);
  assert.doesNotMatch(bound.prompt, /XIESHU_BLOCKED|候选完整 SHA/);
  const relay = await planIssueWorktree({...base, taskConversation: {owner}}, {run});
  assert.doesNotMatch(relay.prompt, /communication (show|message)/);
  assert.match(relay.prompt, new RegExp(`原主会话 ${owner} 承接，本结论请由其或控制端转述`));
  assert.match(relay.prompt, /本次不产生候选：最终回复末行不要写 XIESHU_CANDIDATE。/);
});

function fakeHost() {
  const state = { repos: [repo], origin: 'git@github.com:acme/demo.git', trees: [], agents: [],
    history: [], historyAgent: 'claude', creation: base + ' branch: Created from refs/remotes/origin/main', launches: [] };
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
    if (group === 'agent' && action === 'read') return ok({ orcaSessionId: sessionId, kind: 'chat', agent: state.historyAgent, entries: state.history });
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

function observed(plan, state, agent = 'claude') {
  const tree = { repoId: repo.id, projectId: 'github:' + plan.repository, linkedIssue: input.issue,
    id: 'repo-1::/trees/issue-14', identity: { key: 'wt2:local:tree14' }, path: '/trees/issue-14',
    branch: 'refs/heads/' + plan.branch, head: next, baseRef: plan.baseRef, comment: 'xieshu-issue-intake ' + plan.operationId };
  state.trees.push(tree);
  state.historyAgent = agent;
  state.agents.push({ kind: 'chat', agent, worktreeId: tree.id, orcaSessionId: sessionId });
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

test('managed plans freeze delivery and acceptance profiles, including for legacy launch and readback', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worktree-profile-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const filename = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(filename);
  store.put({profile: {repository: input.repository}, state: 'active'});
  store.close();
  const configure = (role, agent, model, effort) => setAgentProfile({role, repository: input.repository, agent, model, effort}, {filename});
  await configure('delivery', 'codex', 'delivery-model', 'high');
  await configure('acceptance', 'claude', 'accept-model', 'medium');
  const {run, state} = fakeHost();
  const options = {stateFile: filename, readTitle: () => input.issueTitle, readConfig: () => ({enableDisplayName: false, enableGitHooks: false}),
    planWorktree: args => planIssueWorktree(args, {run})};
  const delivery = await resolveIssueWorktreePlan(input, input, null, options);
  const readonly = await resolveIssueWorktreePlan({...input, acceptance: 'read-only'}, input, null, options);
  assert.deepEqual([readonly.role, readonly.agent, readonly.model, readonly.effort], ['read-only-acceptance', 'claude', 'accept-model', 'medium']);
  assert.deepEqual([delivery.agent, delivery.model, delivery.effort], ['codex', 'delivery-model', 'high']);
  await configure('delivery', 'antigravity', 'later-model', 'low');
  const {writerProtocol, ...plan} = delivery;
  assert.equal(writerProtocol, 1);
  observed(plan, state, 'codex');
  assert.equal((await prepareIssueWorktree(plan, {run})).result.launch.outcome.sessionId, sessionId);
  const [args] = state.launches;
  assert.deepEqual(['--agent', '--model', '--effort'].map(name => args[args.indexOf(name) + 1]), ['codex', 'delivery-model', 'high']);
  assert.equal((await prepareIssueWorktree(plan, {run, recover: true})).result.launch.outcome.sessionId, sessionId);
  assert.equal(state.launches.length, 1);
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

function withOrcaAgent(t, value) {
  const previous = process.env.XIESHU_ORCA_AGENT;
  t.after(() => {
    if (previous === undefined) delete process.env.XIESHU_ORCA_AGENT;
    else process.env.XIESHU_ORCA_AGENT = previous;
  });
  if (value === undefined) delete process.env.XIESHU_ORCA_AGENT;
  else process.env.XIESHU_ORCA_AGENT = value;
}

test('XIESHU_ORCA_AGENT=antigravity controls launch and read-only session recovery', async t => {
  withOrcaAgent(t, 'antigravity');
  assert.equal(configuredAgent(), 'antigravity');
  const host = fakeHost();
  const plan = await historicPlan(host);
  observed(plan, host.state, 'antigravity');
  const launched = await prepareIssueWorktree(plan, host);
  assert.equal(launched.result.launch.outcome.sessionId, sessionId);
  const args = host.state.launches[0];
  assert.equal(args[args.indexOf('--agent') + 1], 'antigravity');

  const recovered = await prepareIssueWorktree(plan, { run: host.run, recover: true });
  assert.equal(recovered.result.launch.outcome.sessionId, sessionId);
  assert.equal(recovered.recovery.source, 'orca-workspace-session-readback');

  host.state.agents[0].agent = 'claude';
  await assert.rejects(prepareIssueWorktree(plan, { run: host.run, recover: true }), /会话尚不能唯一确认/);
  host.state.agents[0].agent = 'antigravity';
  host.state.historyAgent = 'codex';
  await assert.rejects(prepareIssueWorktree(plan, { run: host.run, recover: true }), /派发简报/);
  assert.equal(host.state.launches.length, 1);
});

test('workspace writer launch passes configured XIESHU_ORCA_AGENT to Orca', async t => {
  withOrcaAgent(t, 'antigravity');
  const root = await mkdtemp(path.join(os.tmpdir(), 'issue-worktree-agent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'repo');
  await exec('git', ['init', '--quiet', '-b', 'main', source]);
  const gitDir = (await exec('git', ['rev-parse', '--absolute-git-dir'], { cwd: source })).stdout.trimEnd();
  const launches = [];
  const target = {
    repo: { path: source },
    tree: { id: 'repo-1::' + source, identity: { key: 'wt2:local:tree14' } },
    resource: { repository: 'acme/demo', workspaceIdentity: 'wt2:local:tree14', gitDir },
  };
  const owner = { workflowId: 'issue-14', sliceId: 'delivery', operationId: 'op-antigravity' };
  const run = async (_executable, args) => {
    const [group, action] = args;
    if (group === 'agent' && action === 'list') return JSON.stringify({ ok: true, result: { agents: [] } });
    if (group === 'agent' && action === 'launch') {
      launches.push(args);
      return JSON.stringify({ ok: true, result: {
        worktreeId: target.tree.id, outcome: { kind: 'structured', sessionId }, prompt: { outcome: 'journaled' },
      } });
    }
    throw new Error('unexpected command ' + args.join(' '));
  };
  const writer = await startWorkspaceWriter(target, owner, 'dispatch brief', run);
  assert.equal(writer.status, 'confirmed');
  assert.equal(launches.length, 1);
  assert.equal(launches[0][launches[0].indexOf('--agent') + 1], 'antigravity');
});

test('invalid XIESHU_ORCA_AGENT is explicitly rejected before launch or recovery', async t => {
  withOrcaAgent(t, 'unknown-agent');
  assert.throws(() => configuredAgent(), /不支持的 Orca 执行 Agent：unknown-agent/);
  const { run, state } = fakeHost();
  const plan = await historicPlan({ run });
  observed(plan, state, 'claude');
  await assert.rejects(prepareIssueWorktree(plan, { run }), /不支持的 Orca 执行 Agent：unknown-agent/);
  await assert.rejects(prepareIssueWorktree(plan, { run, recover: true }), /不支持的 Orca 执行 Agent：unknown-agent/);
  await assert.rejects(startWorkspaceWriter(
    { repo: { path: '/nonexistent' }, tree: { id: 'repo-1::/nonexistent', identity: { key: 'wt2:local:tree14' } },
      resource: { repository: 'acme/demo', workspaceIdentity: 'wt2:local:tree14', gitDir: '/nonexistent/.git' } },
    { workflowId: 'issue-14', sliceId: 'delivery', operationId: 'op-invalid' }, 'dispatch brief', run),
    /不支持的 Orca 执行 Agent：unknown-agent/);
  assert.equal(state.launches.length, 0);
});

// 真实 Git 对象加 Orca 命令替身：显示名的拒绝、回读超时与写入不生效由 state 控制。
async function claimedTree(t, { hooks = false } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'issue-worktree-hooks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'repo');
  const treePath = path.join(root, 'tree');
  const gitDir = path.join(source, '.git', 'worktrees', 'tree');
  await exec('git', ['init', '--quiet', '-b', 'main', source]);
  for (const [key, value] of [['user.name', 'Issue Tree'], ['user.email', 'issue@example.invalid']]) {
    await exec('git', ['config', key, value], {cwd: source});
  }
  await exec('git', ['commit', '--allow-empty', '--quiet', '-m', 'base'], {cwd: source});
  const base = (await exec('git', ['rev-parse', 'HEAD'], {cwd: source})).stdout.trim();
  await exec('git', ['update-ref', 'refs/remotes/origin/main', base], {cwd: source});
  const git = async (args, cwd) => args[0] === 'remote' ? 'git@github.com:acme/demo.git'
    : (await exec('git', args, {cwd})).stdout;
  const repos = JSON.stringify({ok: true, result: {repos: [{id: repo.id, kind: 'git', path: source,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/acme/demo'}}]}});
  const plain = await planIssueWorktree(input, {run: (program, args, cwd) => program === 'git' ? git(args, cwd) : repos});
  const plan = await planIssueWorktree({...input, ...(hooks && {enableGitHooks: true})}, {run: (program, args, cwd) =>
    program === 'git' ? git(args, cwd) : repos});
  const state = {rejectSet: false, silentSet: false, failShows: 0, failList: false};
  const events = [];
  let tree;
  const run = async (program, args, cwd) => {
    if (program === 'git') return git(args, cwd);
    const [group, action] = args;
    events.push(group === 'agent' ? action : group);
    if (group === 'repo') return repos;
    if (group === 'worktree' && action === 'create') {
      await exec('git', ['worktree', 'add', '--quiet', '-b', plan.branch, treePath, plan.baseRef], {cwd: source});
      tree = {repoId: repo.id, projectId: 'github:' + plan.repository, linkedIssue: plan.issue, id: 'repo-1::' + treePath,
        identity: {key: 'wt2:local:tree14'}, path: treePath, branch: 'refs/heads/' + plan.branch, head: plan.baseSha,
        baseRef: plan.baseRef, comment: 'xieshu-issue-intake ' + plan.operationId, displayName: plan.workflowId};
      return JSON.stringify({ok: true, result: {worktree: tree}});
    }
    if (group === 'worktree' && action === 'list') return JSON.stringify({ok: true, result: {worktrees: tree ? [tree] : []}});
    if (group === 'worktree' && action === 'show') {
      if (state.failShows-- > 0) throw Object.assign(new Error('Orca 回读超时'), {killed: true});
      return JSON.stringify({ok: true, result: {worktree: tree}});
    }
    if (group === 'worktree' && action === 'set') {
      if (state.rejectSet) throw new Error('Orca 拒绝修改显示名');
      if (!state.silentSet) tree = {...tree, displayName: args[args.indexOf('--display-name') + 1]};
      return JSON.stringify({ok: true, result: {worktree: tree}});
    }
    if (group === 'agent' && action === 'list') {
      if (state.failList) throw new Error('Orca 会话列表不可用');
      return JSON.stringify({ok: true, result: {agents: []}});
    }
    if (group === 'agent' && action === 'launch') return JSON.stringify({ok: true, result: {worktreeId: tree.id,
      outcome: {kind: 'structured', sessionId}, prompt: {outcome: 'journaled'}}});
    throw new Error('unexpected command ' + args.join(' '));
  };
  return {plan, plain, run, state, events, gitDir, source};
}

test('任务绑定由控制端注入的回调给出：随 claim 首次登记写入源仓公共目录，工作树私有目录保持原状', async t => {
  const f = await claimedTree(t, {hooks: true});
  assert.deepEqual([f.plan.enableGitHooks, f.plain.enableGitHooks], [true, false]);
  const policy = bindWorktreeScope(f.plan.repository, f.plan.workflowId, ['src/sum.mjs']);
  const bases = [];
  const receipt = await prepareIssueWorktree(f.plan, {run: f.run, binding: baseSha => {
    f.events.push('binding');
    bases.push(baseSha);
    return {role: 'delivery', baseSha, pathPolicy: policy};
  }});
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  // 绑定在工作树确认之后、读取执行会话与启动之前给出，基准取原建树的 HEAD。
  assert.deepEqual(bases, [f.plan.baseSha]);
  assert.ok(f.events.indexOf('binding') > f.events.indexOf('worktree'));
  assert.deepEqual(f.events.slice(-3), ['binding', 'list', 'launch']);
  // 绑定随 claim 首次登记写入源仓公共目录的 claims 库：项目级钩子与交卷自检都从这里只读。
  const db = new DatabaseSync(path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite'), {readOnly: true});
  try {
    const row = db.prepare('SELECT role, base_sha AS baseSha, path_policy AS pathPolicy FROM writer_bindings').get();
    assert.deepEqual({...row}, {role: 'delivery', baseSha: f.plan.baseSha, pathPolicy: JSON.stringify(policy)});
    const claim = db.prepare('SELECT operation_id AS operationId, phase FROM writer_operations').get();
    assert.deepEqual({...claim}, {operationId: f.plan.operationId, phase: 'confirmed'});
  } finally {
    db.close();
  }
  // 工作树私有目录不再写入钩子脚本、任务身份、路径快照或 config.worktree。
  for (const name of ['xieshu-precommit', 'config.worktree']) {
    assert.equal(await access(path.join(f.gitDir, name)).then(() => true, () => false), false, name);
  }
  assert.equal(await exec('git', ['config', '--local', '--get', 'extensions.worktreeConfig'], {cwd: f.source})
    .then(() => 'enabled', () => 'absent'), 'absent');
  // AC1：新树按工单原题命名，回执带回 Orca 回读确认的命名结果。
  assert.deepEqual([receipt.result.naming.status, receipt.result.naming.reason, receipt.result.worktree.displayName],
    ['confirmed', 'orca-readback', '#14 Sparse input']);
});

test('#123 AC5: Orca 拒绝、回读超时或写入后回读不明时显示名记为待补，开工照常推进', async t => {
  // 回读阶段就失败时没有发出写入，attempted 保持空。
  for (const [flag, value, reason, attempted] of [['rejectSet', true, 'orca-rejected', true],
    ['failShows', 1, 'orca-timeout', undefined], ['silentSet', true, 'receipt-unconfirmed', true]]) {
    await t.test(reason, async t => {
      const f = await claimedTree(t);
      f.state[flag] = value;
      const warn = t.mock.method(console, 'warn', () => {});
      const receipt = await prepareIssueWorktree(f.plan, {run: f.run});
      assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
      assert.deepEqual([receipt.result.naming.status, receipt.result.naming.reason, receipt.result.naming.attempted, receipt.result.worktree.displayName],
        ['pending', reason, attempted, f.plan.workflowId]);
      assert.deepEqual(f.events.slice(-2), ['list', 'launch']);
      assert.equal(warn.mock.callCount(), 1);
      assert.match(warn.mock.calls[0].arguments[0], new RegExp(`^\\[${f.plan.workflowId}\\] Orca 工作树显示名待补 ${reason} `));
    });
  }
});

test('#123 AC5: 命名结果在建树后立即交给控制端落库，早于执行会话启动；启动待核对时这次尝试也不丢', async t => {
  const f = await claimedTree(t);
  [f.state.rejectSet, f.state.failList] = [true, true];
  const warn = t.mock.method(console, 'warn', () => {});
  const noted = [];
  await assert.rejects(prepareIssueWorktree(f.plan, {run: f.run, noteNaming: async (tree, naming) => {
    noted.push([tree.identity.key, naming.status, naming.reason, naming.attempted, f.events.includes('launch')]);
  }}), /工作树写入权待核对/);
  assert.deepEqual(noted, [['wt2:local:tree14', 'pending', 'orca-rejected', true, false]]);
  assert.equal(warn.mock.callCount(), 1);
});

const refusedLaunch = JSON.stringify({ok: false, error: {
  code: 'invalid_agent_model', message: 'model unavailable', data: {effectsApplied: false},
}});

test('a definite writer launch refusal leaves the original claim reserved for another attempt', async t => {
  const f = await claimedTree(t);
  const plan = {...f.plan, agent: 'codex', model: 'writer-model', effort: 'high'};
  let launches = 0;
  const run = (program, args, cwd) => {
    if (args[0] === 'agent' && args[1] === 'launch' && ++launches === 1) return refusedLaunch;
    return f.run(program, args, cwd);
  };
  await assert.rejects(prepareIssueWorktree(plan, {run}), error => {
    assert.equal(error.writer?.status, 'launch-refused');
    assert.equal(error.writer?.holder.launchState, 'reserved');
    return true;
  });
  const receipt = await prepareIssueWorktree(plan, {run, recover: true});
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  assert.equal(launches, 2);
});

test('a writer launch refusal with a native operation key stays pending on that key', async t => {
  const f = await claimedTree(t);
  const operationId = 'op-invalid-launch';
  let launches = 0;
  const run = (program, args, cwd) => {
    if (args[0] !== 'agent' || args[1] !== 'launch') return f.run(program, args, cwd);
    launches++;
    return JSON.stringify({ok: false, error: {
      code: 'invalid_launch', message: 'model unavailable', data: {effectsApplied: false, operationId},
    }});
  };
  const checkPending = error => {
    const {status, reason, holder} = error.writer;
    assert.equal(status, 'pending');
    assert.equal(reason, 'launch-receipt-unconfirmed');
    assert.equal(holder.launchState, 'attempted');
    assert.equal(holder.operationId, f.plan.operationId);
    assert.equal(holder.nativeOperationId, operationId);
    return true;
  };
  await assert.rejects(prepareIssueWorktree(f.plan, {run}), checkPending);
  await assert.rejects(prepareIssueWorktree(f.plan, {run, recover: true}), checkPending);
  assert.equal(launches, 1);
});

test('只读建树重用未启动的身份，确认后只回读，结束时解除两端绑定', async t => {
  const {bindDeliveryWriter} = await import('../src/agents/delivery-writer-binding.mjs');
  const f = await claimedTree(t);
  const plan = {...f.plan, role: 'read-only-acceptance', agent: 'codex', model: 'accept-model', effort: 'high'};
  const {withReadonlyLaunch, releaseReadonlyIssueWorkspaces} = await import('../src/control/run-issue-task.mjs');
  const filename = path.join(f.source, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({profile: {repository: plan.repository}, state: 'active'});
  const scope = {projectId, containerId: 'accept', instanceId: 'test'};
  store.putContainer({...scope, name: 'accept', businessType: 'accept'});
  store.putInstance({...scope, legacyWorkflowId: plan.workflowId + '-intake'});
  const reserveReadonlyLaunch = resource => store.reserveReadonlyWorkspace({...scope, bindingId: plan.operationId, ...resource});
  const options = {run: f.run, reserveReadonlyLaunch,
    withReadonlyLaunch: launch => withReadonlyLaunch(filename, plan.operationId, launch)};
  await assert.rejects(prepareIssueWorktree(plan, {...options, reserveReadonlyLaunch(resource) {
    reserveReadonlyLaunch(resource);
    throw new Error('interrupted before launch');
  }}), /interrupted before launch/);
  const retry = {...options, recover: true};
  const launchRefused = (program, args, cwd) => args[0] === 'agent' && args[1] === 'launch'
    ? refusedLaunch : f.run(program, args, cwd);
  await assert.rejects(prepareIssueWorktree(plan, {...retry, run: launchRefused}), /model unavailable/);
  const reset = store.resourceBinding(plan.operationId).data;
  assert.equal(reset.awaitingReceipt, false);
  assert.equal(reset.nativeOperationId, undefined);
  assert.equal(reset.ownerPid, undefined);
  await assert.rejects(prepareIssueWorktree(plan, {...retry, run: (program, args, cwd) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      const {awaitingReceipt, operationKey} = store.resourceBinding(plan.operationId).data;
      assert.deepEqual([awaitingReceipt, operationKey], [true, plan.operationId]);
      return JSON.stringify({ok: false, error: {code: 'runtime_unavailable', message: 'receipt lost',
        data: {operationId: 'native-launch-id'}}});
    }
    return f.run(program, args, cwd);
  }}), {operationId: 'native-launch-id'});
  await assert.rejects(prepareIssueWorktree(plan, {...retry, run: launchRefused}), /model unavailable/);
  assert.equal(store.resourceBinding(plan.operationId).data.awaitingReceipt, true);
  assert.equal(store.resourceBinding(plan.operationId).data.nativeOperationId, 'native-launch-id');
  const receipt = await prepareIssueWorktree(plan, {...retry, run: (program, args, cwd) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      assert.deepEqual(['--agent', '--model', '--effort', '--retry-launch'].map(name => args[args.indexOf(name) + 1]),
        ['codex', 'accept-model', 'high', 'native-launch-id']);
    }
    return f.run(program, args, cwd);
  }});
  assert.equal(store.resourceBinding(plan.operationId).data.sessionId, receipt.result.launch.outcome.sessionId);
  await assert.rejects(prepareIssueWorktree(plan, retry), /待核对/);
  assert.equal(f.events.filter(event => event === 'launch').length, 1);
  const [row] = store.resourceBindings(projectId, 'accept', 'test');
  assert.equal(row.resourceKind, 'readonly-workspace');
  assert.equal(row.resourceKey, receipt.result.worktree.identity.key);
  assert.equal(reserveReadonlyLaunch({workspaceIdentity: row.resourceKey, gitDir: f.gitDir, operationKey: plan.operationId}), false);
  await assert.rejects(bindDeliveryWriter(receipt.result.worktree.path, {}, receipt), /只读/);
  const source = new DatabaseSync(path.join(f.source, '.git/xieshu-v2/writer-claims.sqlite'), {readOnly: true});
  t.after(() => source.close());
  const markerCount = () => source.prepare('SELECT count(*) AS n FROM readonly_workspaces').get().n;
  assert.equal(markerCount(), 1);
  const {openWriterClaims} = await import('../src/agents/writer-claims.mjs');
  const writers = await openWriterClaims(f.source, {registryFilename: path.join(f.source, 'registry.sqlite')});
  try {
    assert.throws(() => writers.acquire({workspaceIdentity: 'other', gitDir: f.gitDir, scopeDigest: 'a'.repeat(64)}),
      {code: 'guard-floor-violation'});
  } finally { writers.close(); }
  assert.equal(source.prepare('SELECT count(*) AS n FROM writer_bindings').get().n, 0);
  assert.equal(source.prepare('SELECT count(*) AS n FROM writer_operations').get().n, 0);
  const request = {workflowId: plan.workflowId, repository: plan.repository, acceptance: 'read-only'};
  const draining = store.beginInstanceDrain(scope);
  for (const state of ['attached', 'incomplete', 'detached']) {
    const run = (_program, args) => JSON.stringify({ok: true, result: args[1] === 'list'
      ? {agents: state === 'attached' ? [{orcaSessionId: sessionId, state: 'working'}] : [], truncated: state === 'incomplete'}
      : {orcaSessionId: sessionId, places: []}});
    await releaseReadonlyIssueWorkspaces(filename, request, {sessionDetached: row => readonlySessionDetached(row, run)});
    if (state !== 'detached') {
      assert.equal(store.resourceBinding(plan.operationId).state, 'active');
      assert.equal(markerCount(), 1);
      assert.deepEqual(store.acquireInjectionLease({repository: plan.repository, intent: 'uninstall'}),
        {busyRepositories: [plan.repository]});
    }
  }
  await releaseReadonlyIssueWorkspaces(filename, request);
  assert.equal(store.resourceBinding(plan.operationId).state, 'released');
  assert.equal(markerCount(), 0);
  assert.deepEqual(store.completeInstanceTombstone(scope, draining.generation).blockers, []);
  assert.equal(store.instance(scope.projectId, scope.containerId, scope.instanceId).state, 'tombstone');
});

test('AC4 read-only acceptance launches Antigravity, binds readonly_workspaces and enforces Antigravity PreToolUse guard', async t => {
  const {openProjectStore} = await import('../src/control/project-store.mjs');
  const {withReadonlyLaunch, releaseReadonlyIssueWorkspaces} = await import('../src/control/run-issue-task.mjs');
  const {pretoolHookOutput} = await import('../src/control/pretool-guard-runtime.mjs');
  withOrcaAgent(t, 'antigravity');
  const f = await claimedTree(t);
  const filename = path.join(f.source, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({profile: {repository: f.plan.repository}, state: 'active'});
  const scope = {projectId, containerId: 'accept', instanceId: 'agy-readonly'};
  store.putContainer({...scope, name: 'accept', businessType: 'accept'});
  store.putInstance({...scope, legacyWorkflowId: f.plan.workflowId + '-intake'});
  const plan = {...f.plan, role: 'read-only-acceptance', agent: 'antigravity', model: 'agy-accept', effort: 'medium'};
  let launchArgs = null;
  const receipt = await prepareIssueWorktree(plan, {
    run: (program, args, cwd) => {
      if (args[0] === 'agent' && args[1] === 'launch') launchArgs = args;
      return f.run(program, args, cwd);
    },
    reserveReadonlyLaunch: resource => store.reserveReadonlyWorkspace({...scope, bindingId: plan.operationId, ...resource}),
    withReadonlyLaunch: launch => withReadonlyLaunch(filename, plan.operationId, launch),
  });
  assert.equal(receipt.role, 'read-only-acceptance');
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  assert.deepEqual(['--agent', '--model', '--effort'].map(name => launchArgs[launchArgs.indexOf(name) + 1]),
    ['antigravity', 'agy-accept', 'medium']);
  assert.equal(store.resourceBinding(plan.operationId).state, 'active');

  const treePath = receipt.result.worktree.path;
  const invokeAgy = (name, args) => JSON.parse(pretoolHookOutput('antigravity', JSON.stringify({
    hookEventName: 'PreToolUse',
    cwd: treePath,
    workspacePaths: [treePath],
    toolCall: {name, args},
  }), {filename}));
  for (const [tool, args] of [
    ['write_file', {Path: path.join(treePath, 'README.md')}],
    ['replace_file_content', {TargetFile: path.join(treePath, 'README.md')}],
    ['run_command', {CommandLine: 'echo x > README.md'}],
    ['run_command', {CommandLine: 'git commit -m nope'}],
    ['send_command_input', {CommandId: 'c1', Input: 'yes\n'}],
    ['run_workflow', {ScriptPath: path.join(treePath, 'run.sh')}],
    ['notebook_execution', {NotebookPath: path.join(treePath, 'nb.ipynb')}],
  ]) {
    const out = invokeAgy(tool, args);
    assert.equal(out.decision, 'deny', tool);
    assert.match(out.reason, /只读验收工作树禁止写入/, tool);
  }
  assert.deepEqual(invokeAgy('read_file', {Path: path.join(treePath, 'README.md')}), {decision: 'allow'});
  assert.deepEqual(invokeAgy('run_command', {CommandLine: 'git status'}), {decision: 'allow'});

  await releaseReadonlyIssueWorkspaces(filename, {...plan, acceptance: 'read-only'}, {sessionDetached: async () => true});
  assert.equal(store.resourceBinding(plan.operationId).state, 'released');

  await assert.rejects(prepareIssueWorktree({...f.plan, role: 'read-only-acceptance', agent: 'unsupported'}, {
    run: f.run, reserveReadonlyLaunch: () => {}, withReadonlyLaunch: callback => callback({}, () => {}),
  }), /只读验收.*PreToolUse.*unsupported/);
});

test('terminal cleanup releases an unconfirmed launch only after a complete empty Orca listing', async t => {
  const {openProjectStore} = await import('../src/control/project-store.mjs');
  const {withReadonlyLaunch, releaseReadonlyIssueWorkspaces} = await import('../src/control/run-issue-task.mjs');
  const f = await claimedTree(t);
  const plan = {...f.plan, role: 'read-only-acceptance'};
  const filename = path.join(f.source, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({profile: {repository: plan.repository}, state: 'active'});
  const scope = {projectId, containerId: 'accept', instanceId: 'cancelled'};
  store.putContainer({...scope, name: 'accept', businessType: 'accept'});
  store.putInstance({...scope, legacyWorkflowId: plan.workflowId + '-intake'});
  let launches = 0;
  const run = (program, args, cwd) => {
    if (args[0] === 'agent' && args[1] === 'launch') {
      launches++;
      throw new Error('lost native response');
    }
    return f.run(program, args, cwd);
  };
  const options = {run,
    reserveReadonlyLaunch: resource => store.reserveReadonlyWorkspace({...scope, bindingId: plan.operationId, ...resource}),
    withReadonlyLaunch: launch => withReadonlyLaunch(filename, plan.operationId, launch),
  };
  await assert.rejects(prepareIssueWorktree(plan, options), /lost native response/);
  await assert.rejects(prepareIssueWorktree(plan, {...options, recover: true}), /等待原会话回执/);
  assert.equal(launches, 1);
  const readBinding = () => store.resourceBinding(plan.operationId);
  assert.equal(readBinding().data.awaitingReceipt, true);
  assert.equal(readBinding().data.sessionId, undefined);
  const claims = new DatabaseSync(path.join(f.source, '.git/xieshu-v2/writer-claims.sqlite'), {readOnly: true});
  t.after(() => claims.close());
  const markerCount = () => claims.prepare('SELECT count(*) AS n FROM readonly_workspaces').get().n;
  async function release(list, beforeResult) {
    await releaseReadonlyIssueWorkspaces(filename, {...plan, acceptance: 'read-only'}, {
      sessionDetached: row => readonlySessionDetached(row, (_program, args) => {
        assert.deepEqual(args.slice(0, 4), ['agent', 'list', '--worktree', 'identity:' + row.resourceKey]);
        beforeResult?.();
        return JSON.stringify({ok: true, result: list});
      }),
    });
  }
  await release({agents: [{orcaSessionId: sessionId}]});
  await release({agents: [], truncated: true});
  assert.equal(readBinding().state, 'active');
  assert.equal(markerCount(), 1);
  await release({agents: []}, () => {
    // A new attempt can complete without learning the session ID while readback is in flight.
    store.beginReadonlyLaunch(plan.operationId);
    store.markReadonlyLaunchAttempt(plan.operationId, plan.operationId);
    store.finishReadonlyLaunch(plan.operationId, {});
  });
  assert.equal(readBinding().state, 'active');
  assert.equal(markerCount(), 1);
  await release({agents: []});
  assert.equal(readBinding().state, 'released');
  assert.equal(markerCount(), 0);
});

test('SIGKILL after committing the original launch intent keeps the guard until the same session is read back', async t => {
  const {openProjectStore} = await import('../src/control/project-store.mjs');
  const {withReadonlyLaunch, releaseReadonlyIssueWorkspaces} = await import('../src/control/run-issue-task.mjs');
  const f = await claimedTree(t);
  const plan = {...f.plan, role: 'read-only-acceptance'};
  const filename = path.join(f.source, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({profile: {repository: plan.repository}, state: 'active'});
  const scope = {projectId, containerId: 'accept', instanceId: 'crash'};
  store.putContainer({...scope, name: 'accept', businessType: 'accept'});
  store.putInstance({...scope, legacyWorkflowId: plan.workflowId + '-intake'});
  const reserveReadonlyLaunch = resource => store.reserveReadonlyWorkspace({...scope, bindingId: plan.operationId, ...resource});
  const options = {run: f.run, reserveReadonlyLaunch,
    withReadonlyLaunch: launch => withReadonlyLaunch(filename, plan.operationId, launch)};
  const controller = new URL('../src/control/run-issue-task.mjs', import.meta.url).href;
  await assert.rejects(prepareIssueWorktree(plan, {...options, withReadonlyLaunch() {
    const crashed = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { withReadonlyLaunch } from ${JSON.stringify(controller)};
      const [registry, key] = process.argv.slice(1);
      await withReadonlyLaunch(registry, key, (_, mark) => {
        mark(key);
        process.kill(process.pid, 'SIGKILL');
      });
    `, filename, plan.operationId], {timeout: 10_000, encoding: 'utf8'});
    assert.equal(crashed.signal, 'SIGKILL', crashed.stderr);
    throw new Error('lost native response');
  }}), /lost native response/);
  const attempt = store.resourceBinding(plan.operationId);
  assert.equal(attempt.data.operationKey, plan.operationId);
  assert.equal(attempt.data.awaitingReceipt, true);
  await assert.rejects(prepareIssueWorktree(plan, {...options, recover: true}), /等待原会话回执/);
  await releaseReadonlyIssueWorkspaces(filename, {...plan, acceptance: 'read-only'}, {
    sessionDetached: row => readonlySessionDetached(row, () => { throw new Error('Orca is not available'); }),
  });
  assert.equal(store.resourceBinding(plan.operationId).state, 'active');
  const {result: {worktree}} = JSON.parse(await f.run('orca', ['worktree', 'show'], f.source));
  const agent = {orcaSessionId: sessionId, agent: configuredAgent(), kind: 'chat', worktreeId: worktree.id};
  const receipt = await prepareIssueWorktree(plan, {...options, recover: true, run: (program, args, cwd) => {
    const result = args[0] === 'agent' && {
      list: {agents: [agent]}, show: {orcaSessionId: sessionId, places: [agent]},
      read: {...agent, entries: [{kind: 'message', role: 'user', text: plan.prompt}]},
    }[args[1]];
    return result ? JSON.stringify({ok: true, result}) : f.run(program, args, cwd);
  }});
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  assert.equal(store.resourceBinding(plan.operationId).data.awaitingReceipt, false);
  assert.equal(f.events.filter(event => event === 'launch').length, 0, 'never starts a second native session');
});

test('#447 AC1: pre-create repo list and Git query failures carry preCreateReadUnavailable and recover with the same frozen plan', async t => {
  const f = await claimedTree(t);
  let creates = 0;
  let launches = 0;
  let fault = null;
  const run = async (program, args, cwd) => {
    if (program === 'git' && args[0] === 'remote' && fault === 'git-remote-origin') {
      throw new Error('transient git remote query failure');
    }
    if (program === 'git' && args[0] === 'branch' && args[1] === '--list' && fault === 'git-branch-list') {
      throw new Error('transient git branch list failure');
    }
    if (program !== 'git' && args[0] === 'repo' && args[1] === 'list') {
      if (fault === 'repo-list-throw') throw new Error('transient orca repo list failure');
      if (fault === 'repo-list-envelope') {
        return JSON.stringify({ok: false, error: {code: 'daemon_unavailable', message: 'orca restarting'}});
      }
      if (fault === 'repo-list-malformed') {
        return JSON.stringify({ok: true, result: {}});
      }
    }
    if (program !== 'git' && args[0] === 'worktree' && args[1] === 'create') creates++;
    if (program !== 'git' && args[0] === 'agent' && args[1] === 'launch') launches++;
    return f.run(program, args, cwd);
  };

  for (const [mode, stage] of [
    ['repo-list-throw', 'orca-repo-list'],
    ['repo-list-envelope', 'orca-repo-list'],
    ['repo-list-malformed', 'orca-repo-list'],
    ['git-remote-origin', 'git-remote-origin'],
    ['git-branch-list', 'git-branch-list'],
  ]) {
    fault = mode;
    await assert.rejects(prepareIssueWorktree(f.plan, {run}), error => {
      assert.equal(error.code, 'ISSUE_WORKTREE_PENDING', mode);
      assert.equal(error.preCreateReadUnavailable, true, mode);
      assert.equal(error.preCreateReadStage, stage, mode);
      assert.equal(error.operationId, undefined, mode);
      assert.equal(error.writer, undefined, mode);
      return true;
    });
  }
  assert.equal(creates, 0);
  assert.equal(launches, 0);

  fault = null;
  const receipt = await prepareIssueWorktree(f.plan, {run});
  assert.equal(receipt.ok, true);
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  assert.equal(receipt.result.worktree.comment, 'xieshu-issue-intake ' + f.plan.operationId);
  assert.equal(creates, 1);
  assert.equal(launches, 1);

  // Legacy plan (without writerProtocol) also distinguishes pre-create git branch failure from create errors.
  const host = fakeHost();
  const legacyPlan = await historicPlan(host);
  let failBranch = true;
  const legacyRun = async (program, args, cwd) => {
    if (program === 'git' && args[0] === 'branch' && failBranch) {
      failBranch = false;
      throw new Error('transient legacy git branch query failure');
    }
    return host.run(program, args, cwd);
  };
  await assert.rejects(prepareIssueWorktree(legacyPlan, {run: legacyRun}), error => {
    assert.equal(error.code, 'ISSUE_WORKTREE_PENDING');
    assert.equal(error.preCreateReadUnavailable, true);
    assert.equal(error.preCreateReadStage, 'git-branch-list');
    return true;
  });
  assert.equal(host.state.launches.length, 0);
});

test('only a definitely unsent worktree create can retry the frozen plan before starting its writer', async t => {
  const f = await claimedTree(t);
  const attempts = [];
  const run = (program, args, cwd) => {
    if (args[0] === 'worktree' && args[1] === 'create') {
      attempts.push(args);
      if (attempts.length === 1) return JSON.stringify({ok: false, error: {
        message: 'transport unavailable', data: {requestSent: false},
      }});
    }
    return f.run(program, args, cwd);
  };
  await assert.rejects(prepareIssueWorktree(f.plan, {run}), error => {
    assert.equal(error.code, 'ISSUE_WORKTREE_PENDING');
    assert.equal(error.createUnsent, true);
    assert.equal(error.preCreateReadUnavailable, undefined);
    assert.equal(error.operationId, undefined);
    assert.equal(pendingIssueWorkspace(error, {recover: false}).createUnsent, true);
    for (const options of [{recover: true}, {recover: false, prepared: true}, {recover: false, acceptance: 'read-only'}]) {
      assert.equal(pendingIssueWorkspace(error, options).createUnsent, undefined);
    }
    return true;
  });
  assert.equal(f.events.includes('launch'), false);
  const receipt = await prepareIssueWorktree(f.plan, {run});
  assert.equal(receipt.result.launch.outcome.sessionId, sessionId);
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[1], attempts[0]);
  assert.equal(f.events.filter(event => event === 'launch').length, 1);
});

test('saved atomic create-and-launch plans require unambiguous evidence before a fresh attempt', async () => {
  const host = fakeHost();
  const plan = await historicPlan(host);
  for (const [data, expected] of [
    [{effectsApplied: false}, true],
    [{requestSent: false, operationId: 'native-intent'}, undefined],
    [{requestSent: false, receipt: {requestId: 'native-request'}}, undefined],
    [{requestSent: false, effectsApplied: true}, undefined],
    [{}, undefined],
  ]) {
    host.state.failure = Object.assign(new Error('create failed'), {stdout: JSON.stringify({ok: false, error: {data}})});
    await assert.rejects(prepareIssueWorktree(plan, host), error => {
      assert.equal(error.createUnsent, expected);
      assert.equal(error.operationId, data.operationId);
      assert.equal(error.preCreateReadUnavailable, undefined);
      return true;
    });
  }
});

test('#447 AC2: identity changes, branch conflicts, post-create errors and recovery reads never set preCreateReadUnavailable', async t => {
  const f = await claimedTree(t);
  let creates = 0;
  let gitOriginCalls = 0;
  let repoOverride = null;
  let originOverride = null;
  let failAfterCreate = false;
  let failCreate = false;
  let failRecoveryRead = null;
  const run = async (program, args, cwd) => {
    if (program === 'git' && args[0] === 'remote') {
      gitOriginCalls++;
      if (failRecoveryRead === 'git-origin') throw new Error('recovery git origin read failed');
      if (originOverride !== null) return originOverride;
    }
    if (program !== 'git' && args[0] === 'repo' && args[1] === 'list') {
      if (failRecoveryRead === 'repo-list') throw new Error('recovery repo list failed');
      if (repoOverride !== null) return JSON.stringify({ok: true, result: repoOverride});
    }
    if (program !== 'git' && args[0] === 'worktree' && args[1] === 'list' && failRecoveryRead === 'worktree-list') {
      throw new Error('recovery worktree list failed');
    }
    if (program !== 'git' && args[0] === 'worktree' && args[1] === 'create') {
      creates++;
      if (failCreate) throw new Error('lost create receipt');
    }
    return f.run(program, args, cwd);
  };

  const assertNotPreCreate = (label, pattern) => error => {
    assert.equal(error.code, 'ISSUE_WORKTREE_PENDING', label);
    assert.equal(error.createUnsent, undefined, label);
    assert.equal(error.preCreateReadUnavailable, undefined, label);
    assert.equal(error.preCreateReadStage, undefined, label);
    if (pattern) assert.match(error.message, pattern, label);
    return true;
  };

  // Identity changes: missing repo, changed repo.id, duplicate repo, truncated listing, moved repo.path, mismatched origin.
  const baseRepo = {id: repo.id, kind: 'git', path: f.source,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/acme/demo'}};
  for (const [label, override, pattern] of [
    ['missing-repo', {repos: []}, /唯一对应/],
    ['changed-repo-id', {repos: [{...baseRepo, id: 'repo-changed'}]}, /唯一对应/],
    ['duplicate-repo', {repos: [baseRepo, baseRepo]}, /唯一对应/],
    ['truncated-list', {repos: [baseRepo], truncated: true}, /唯一对应/],
    ['moved-repo-path', {repos: [{...baseRepo, path: '/moved/nonexistent-demo'}]}, /源仓库身份已改变/],
  ]) {
    repoOverride = override;
    const originBefore = gitOriginCalls;
    await assert.rejects(prepareIssueWorktree(f.plan, {run}), assertNotPreCreate(label, pattern));
    if (label === 'moved-repo-path') {
      assert.equal(gitOriginCalls, originBefore, 'path change must be rejected before probing git origin');
    }
  }
  repoOverride = null;

  originOverride = 'https://github.com/acme/other-repo.git';
  await assert.rejects(prepareIssueWorktree(f.plan, {run}), assertNotPreCreate('origin-mismatch', /origin 不一致/));
  originOverride = null;

  // Same-name branch conflict.
  await exec('git', ['branch', f.plan.branch, f.plan.baseSha], {cwd: f.source});
  await assert.rejects(prepareIssueWorktree(f.plan, {run}), assertNotPreCreate('branch-conflict', /指定工单分支已存在/));
  await exec('git', ['branch', '-D', f.plan.branch], {cwd: f.source});
  assert.equal(creates, 0);

  // Create itself throws / receipt lost.
  failCreate = true;
  await assert.rejects(prepareIssueWorktree(f.plan, {run}), assertNotPreCreate('create-receipt-lost', /lost create receipt/));
  assert.equal(creates, 1);
  failCreate = false;

  // Post-create repo list failure (inside writerWorkspace after worktree create succeeded) must NOT be preCreateReadUnavailable.
  const createsBeforePostCreate = creates;
  failAfterCreate = true;
  await assert.rejects(prepareIssueWorktree(f.plan, {run: (program, args, cwd) => {
    if (program !== 'git' && args[0] === 'repo' && args[1] === 'list' && failAfterCreate && creates > createsBeforePostCreate) {
      return JSON.stringify({ok: false, error: {message: 'post-create repo list failed', data: {requestSent: false}}});
    }
    return run(program, args, cwd);
  }}), assertNotPreCreate('post-create-repo-list', /post-create repo list failed/));
  assert.equal(creates, createsBeforePostCreate + 1);
  failAfterCreate = false;

  // Recovery mode reads must NEVER set preCreateReadUnavailable even when repo list / git origin / worktree list fail.
  for (const mode of ['repo-list', 'git-origin', 'worktree-list']) {
    failRecoveryRead = mode;
    await assert.rejects(prepareIssueWorktree(f.plan, {run, recover: true}), assertNotPreCreate('recover-' + mode));
  }
  assert.equal(creates, 2);
});
