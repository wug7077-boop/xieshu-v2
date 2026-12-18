import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { command } from '../src/agents/native-orca.mjs';
import { managedOrca } from '../src/control/orchestrator/adapters/managed-orca.mjs';
import { createDefaultOrchestrator, singlePrDeliveryFlow } from '../src/control/orchestrator/index.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  planReviewTree, prepareReviewTree, verifyReviewTree, inspectReviewDetach, removeReviewTree,
} from '../src/agents/review-worktree.mjs';

const repository = 'acme/kit';
const writer = {sessionId:'11111111-1111-4111-8111-111111111111', workflowId:'task-518'};
const sessionId = '18753ffc-9a78-4a6e-9773-8aa263cde137';

// Real, disposable Git worktrees. Only the Orca transport is simulated.
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-tree-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const repo = {id: 'local', kind: 'git', path: path.join(root, 'source'),
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  const git = (args, cwd = repo.path) => command('git', args, cwd);
  await git(['init', '-q', '-b', 'main', repo.path], root);
  await git(['remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
  const commit = cwd => git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid',
    'commit', '-qm', 'candidate', '--allow-empty'], cwd);
  await commit();
  const parentPath = path.join(root, 'writer');
  await git(['worktree', 'add', '-q', '-b', 'writer', parentPath]);
  await commit(parentPath);
  const sha = (await git(['rev-parse', 'HEAD'], parentPath)).trim();
  const tree = (directory, branch, key) => ({
    id: repo.id + '::' + directory, path: directory, identity: {key}, repoId: repo.id,
    projectId: 'github:' + repository, branch: 'refs/heads/' + branch, linkedIssue: 518,
    isMainWorktree: false, head: sha, childWorktreeIds: [],
  });
  const parent = tree(parentPath, 'writer', 'wt2:writer');
  const state = {trees: [parent], agents: [], places: [], terminals: [], creates: 0, removes: 0};
  const claims = await openWriterClaims(repo.path);
  try {
    const {workflowId} = writer;
    const claim = {repository,workflowId,workspaceIdentity:parent.identity.key,operationId:'write',sliceId:'delivery',
      gitDir:(await git(['rev-parse','--absolute-git-dir'], parentPath)).trim(), scopeDigest:'a'.repeat(64),
      binding:{role:'delivery',baseSha:(await git(['rev-parse','HEAD'])).trim(),pathPolicy:bindWorktreeScope(repository,workflowId,['src'])}};
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim,writer.sessionId);
  } finally { claims.close(); }
  const input = {repository, writer, issue: 518, sha, opKey: 'review:run:' + sha + ':1', parentPath, parentKey: parent.identity.key};
  const run = async (program, args, cwd) => {
    if (program === 'git') return git(args, cwd);
    const flag = name => args[args.indexOf(name) + 1];
    const ok = result => JSON.stringify({ok: true, result});
    const selector = flag('--worktree');
    switch (args.slice(0, 2).join(' ')) {
      case 'repo list': return ok({repos: [repo]});
      case 'worktree list': return ok({worktrees: state.trees, truncated: Boolean(state.truncated)});
      case 'worktree show':
        return ok({worktree: state.trees.find(row =>
          selector === 'identity:' + row.identity.key || selector === 'path:' + row.path)});
      case 'worktree create': {
        state.creates++;
        assert.equal(flag('--setup'), 'skip');
        assert.equal(flag('--parent-worktree'), 'identity:wt2:writer');
        assert.equal(flag('--base-branch'), sha);
        assert.equal(flag('--issue'), '518');
        assert.ok(!args.includes('--agent'));
        if (state.unsent) return JSON.stringify({ok: false, error: {data: {requestSent: false}}});
        const target = tree(path.join(root, 'isolated'), flag('--branch'), 'wt2:review');
        target.comment = flag('--comment');
        target.parentWorktreeId = parent.id;
        await git(['worktree', 'add', '-q', '-b', flag('--branch'), target.path, flag('--base-branch')]);
        state.trees.push(target);
        if (state.lostCreate) throw new Error('lost create');
        return ok({worktree: target});
      }
      case 'agent list': {
        const agents = state.nextList?.() ?? state.agents;
        return ok({agents, truncated: state.unknown ? undefined : Boolean(state.truncatedAgents)});
      }
      case 'agent launch': {
        const target = state.trees[1];
        assert.equal(cwd, target.path);
        assert.equal(selector, 'identity:' + target.identity.key);
        state.agents = [{kind: 'chat', agent: flag('--agent'), worktreeId: target.id, orcaSessionId: sessionId}];
        state.places = [{worktreeId: target.id}];
        const text = JSON.stringify({sha, checks: [{criterion: 'AC1', result: 'pass', evidence: 'verified'}], findings: []});
        state.history = {orcaSessionId: sessionId, kind: 'chat', state: 'done', agent: flag('--agent'), entries: [
          {kind: 'message', role: 'user', text: flag('--prompt')},
          {kind: 'message', role: 'assistant', messageId: 'm1', text},
        ]};
        return ok({worktreeId: target.id, outcome: {kind: 'structured', sessionId}, prompt: {outcome: 'journaled'}});
      }
      case 'agent read': return ok(state.history);
      case 'agent show': return ok({orcaSessionId: sessionId, places: state.places});
      case 'terminal list': return ok({terminals: state.terminals, truncated: false});
      case 'worktree rm': {
        state.removes++;
        assert.equal(selector, 'identity:wt2:review');
        assert.ok(args.includes('--delete-branch') && !args.includes('--force'));
        const target = state.trees[1];
        if (state.earlyAck) return ok({removing: true});
        await git(['worktree', 'remove', target.path]);
        state.trees.pop();
        if (state.lostRemove) throw new Error('lost remove');
        return ok({removed: true, branchDeleted: false});
      }
      default: throw new Error('Unexpected native call ' + args.join(' '));
    }
  };
  return {input, state, git, run, commit, parent, root};
}

test('managed reviewer checks the native binding on acceptance and fences a late attachment before removal', async t => {
  const {input, state, run, root} = await fixture(t);
  const registry = openProjectStore(path.join(root, 'registry.sqlite'));
  t.after(() => registry.close());
  registry.put({profile:{repository, baseBranch:'main', workflow:'check.yml', job:'test', allowedPaths:['src']}, state:'active'});
  const store = registry.orchestrator;
  const scheduler = createDefaultOrchestrator({store});
  const {runId} = scheduler.startRun({repository, flowType:singlePrDeliveryFlow.type, input:{issue:input.issue}});
  const coder = store.upsertAgentSession({role:'coder', sessionId:writer.sessionId, workspaceKey:input.parentKey,
    worktreePath:input.parentPath, runId, status:'idle'});
  store.updateRun(runId, {status:'running', currentStep:'reviewing', context:{
    ...store.getRun(runId).context, sha:input.sha, worktreePath:input.parentPath, coderHandleId:coder.handleId,
    delivery:{workflowId:'task-518', reviewCard:{acceptanceItems:{AC1:'check'}, acceptance:'check'}},
  }});
  const adapter = managedOrca(registry, {command:run});
  const {session} = await adapter.spawn({store, run:store.getRun(runId), role:'reviewer', writable:false,
    worktreePath:input.parentPath, brief:'review', pendingOpKey:'review:' + runId + ':' + input.sha + ':0:0'});
  assert.equal(session?.workspaceKey, 'wt2:review');
  assert.equal((await adapter.observe({store, session})).state, 'review-done');
  await adapter.release({store, session});
  state.agents = [];
  state.places = [];
  let lists = 0;
  state.nextList = () => ++lists === 2 ? [{orcaSessionId:'other'}] : [];
  await adapter.collectReviewTrees();
  assert.equal(state.removes, 0);
  assert.equal(store.reviewCleanupQueue()[0].pendingOpKey, null);
  await adapter.collectReviewTrees();
  assert.equal(state.removes, 1);
  assert.deepEqual(store.reviewCleanupQueue(), []);
});

test('review tree pins a separate checkout to the unpublished candidate and safely removes only that checkout', async t => {
  const {input, state, git, run} = await fixture(t);
  const plan = JSON.parse(JSON.stringify(await planReviewTree(input, run)));
  assert.equal(state.creates, 0);
  const binding = await prepareReviewTree(plan, {run});
  assert.equal(binding.identity, 'wt2:review');
  assert.notEqual(binding.gitDir, plan.parent.gitDir);
  assert.equal((await git(['rev-parse', 'HEAD'], binding.path)).trim(), input.sha);
  assert.deepEqual(await verifyReviewTree(plan, binding, run), binding);
  assert.equal(await inspectReviewDetach(plan, binding, sessionId, run), true);
  assert.equal(await removeReviewTree(plan, binding, {run, sessionId}), true);
  assert.equal(state.removes, 1);
  assert.equal((await git(['rev-parse', 'HEAD'], input.parentPath)).trim(), input.sha);
});

test('uncertain review create and removal only reconcile the original operation after restart', async t => {
  const {input, state, run} = await fixture(t);
  const plan = await planReviewTree(input, run);
  await assert.rejects(prepareReviewTree(plan, {run, recover: true}), error => !error.createUnsent);
  assert.equal(state.creates, 0);
  state.lostCreate = true;
  await assert.rejects(prepareReviewTree(plan, {run}), error => !error.createUnsent);
  const recover = () => prepareReviewTree(plan, {run, recover: true});
  const binding = await recover();
  state.truncated = true;
  await assert.rejects(recover());
  state.truncated = false;
  state.trees.push({...state.trees[1], identity: {key: 'wt2:other'}});
  await assert.rejects(recover());
  state.trees.pop();
  assert.equal(state.creates, 1);
  await assert.rejects(removeReviewTree(plan, binding, {run, recover: true}));
  assert.equal(state.removes, 0);
  state.lostRemove = true;
  await assert.rejects(removeReviewTree(plan, binding, {run}), error => !error.removeUnsent);
  assert.equal(await removeReviewTree(plan, binding, {run, recover: true}), true);
  assert.equal(state.removes, 1);
});

test('preflight rejection and proven unsent create are distinct from an unknown native receipt', async t => {
  const {input, state, run, parent} = await fixture(t);
  await assert.rejects(planReviewTree({...input, parentKey: 'wt2:other'}, run));
  await assert.rejects(planReviewTree({...input, writer:{...writer,sessionId}}, run));
  await assert.rejects(planReviewTree({...input, writer:{...writer,workflowId:'wrong'}}, run));
  await assert.rejects(planReviewTree({...input, sha: input.sha.slice(0, 8)}, run));
  const plan = await planReviewTree(input, run);
  parent.head = 'a'.repeat(40);
  await assert.rejects(prepareReviewTree(plan, {run}), {createUnsent: true});
  assert.equal(state.creates, 0);
  parent.head = input.sha;
  state.unsent = true;
  await assert.rejects(prepareReviewTree(plan, {run}), {createUnsent: true});
  assert.equal(state.creates, 1);
});

test('a removal acknowledgement without an observed deletion cannot release the original binding', async t => {
  const {input, state, run, git} = await fixture(t);
  const plan = await planReviewTree({...input, parentKey: undefined}, run);
  const binding = await prepareReviewTree(plan, {run});
  const remove = recover => removeReviewTree(plan, binding, {run, recover});
  state.earlyAck = true;
  await assert.rejects(remove(false), error => !error.removeUnsent);
  state.trees.pop();
  await assert.rejects(remove(true));
  await git(['worktree', 'remove', binding.path]);
  await writeFile(binding.path, 'another owner');
  await assert.rejects(remove(true));
  assert.equal(state.removes, 1);
});

test('launch requires an empty review tree and acceptance requires the sole bound reviewer', async t => {
  const {input, state, run} = await fixture(t);
  const plan = await planReviewTree(input, run);
  const binding = await prepareReviewTree(plan, {run});
  const verify = owner => verifyReviewTree(plan, binding, run, owner);
  await verify();
  const own = {kind: 'chat', worktreeId: binding.id, orcaSessionId: sessionId};
  state.agents = [own];
  await assert.rejects(verify());
  state.places = [{worktreeId: binding.id}];
  await verify(sessionId);
  state.places.push({worktreeId: plan.parent.id});
  await assert.rejects(verify(sessionId));
  state.places.pop();
  await assert.rejects(verify('other'));
  state.agents.push({...own, orcaSessionId: 'other'});
  await assert.rejects(verify(sessionId));
  state.agents = [{...own, worktreeId: plan.parent.id}];
  await assert.rejects(verify(sessionId));
  state.agents = [];
  await assert.rejects(verify(sessionId));
  state.truncatedAgents = true;
  await assert.rejects(verify());
});

test('never remove an attached, moved, reused or dirty review workspace', async t => {
  const {input, state, run, commit} = await fixture(t);
  const plan = await planReviewTree(input, run);
  const binding = await prepareReviewTree(plan, {run});
  const remove = () => removeReviewTree(plan, binding, {run, sessionId});
  for (const field of ['agents', 'places', 'terminals']) {
    state[field] = [{worktreeId: binding.id, orcaSessionId: sessionId, state: 'done'}];
    assert.equal(await inspectReviewDetach(plan, binding, sessionId, run), false);
    await assert.rejects(remove(), {removeUnsent: true});
    state[field] = [];
  }
  state.truncatedAgents = true;
  await assert.rejects(remove());
  state.truncatedAgents = false;
  state.unknown = true;
  await assert.rejects(remove());
  state.unknown = false;
  await assert.rejects(removeReviewTree({...plan, opKey: 'unrelated'}, binding, {run}));
  await assert.rejects(verifyReviewTree({...plan, opKey: 'unrelated'}, binding, run));
  const target = state.trees[1];
  for (const [key, value] of Object.entries({comment: 'other', parentWorktreeId: 'other', childWorktreeIds: ['other'],
    linkedIssue: 123, isMainWorktree: true, head: 'a'.repeat(40)})) {
    const before = target[key];
    target[key] = value;
    await assert.rejects(remove());
    target[key] = before;
  }
  await assert.rejects(verifyReviewTree(plan, {...binding, gitDir: plan.parent.gitDir}, run));
  const dirty = path.join(binding.path, 'untracked');
  await writeFile(dirty, 'preserve');
  await assert.rejects(verifyReviewTree(plan, binding, run));
  await assert.rejects(remove());
  await rm(dirty);
  const ignored = path.join(binding.path, '.env');
  await writeFile(path.join(binding.gitDir, '..', '..', 'info', 'exclude'), '.env\n');
  await writeFile(ignored, 'preserve');
  await assert.rejects(remove());
  await rm(ignored);
  await commit(binding.path);
  await assert.rejects(verifyReviewTree(plan, binding, run));
  await assert.rejects(remove());
  assert.equal(state.removes, 0);
});

test('a changed writer invalidates acceptance without preventing safe review cleanup', async t => {
  const {input, run, commit} = await fixture(t);
  const plan = await planReviewTree(input, run);
  const binding = await prepareReviewTree(plan, {run});
  const dirty = path.join(input.parentPath, 'uncommitted');
  await writeFile(dirty, 'keep');
  await assert.rejects(planReviewTree(input, run));
  await assert.rejects(verifyReviewTree(plan, binding, run));
  await rm(dirty);
  await commit(input.parentPath);
  await assert.rejects(verifyReviewTree(plan, binding, run));
  assert.equal(await removeReviewTree(plan, binding, {run}), true);
});
