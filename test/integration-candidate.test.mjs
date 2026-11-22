import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { prepareIntegrationCandidate } from '../src/agents/integration-candidate.mjs';
import { command } from '../src/agents/native-orca.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';

const repository = 'example/integration';
const profile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'check',
  allowedPaths: ['left.txt', 'right.txt', 'shared.txt']};

async function fixture(t, {conflict = false} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-slice-integration-'));
  t.after(() => rm(root, {force: true, recursive: true}));
  const integration = path.join(root, 'integrated worktree');
  const git = (cwd, ...args) => command('git', args, cwd);
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'config', 'user.name', 'Integration Test');
  await git(root, 'config', 'user.email', 'integration@example.invalid');
  await writeFile(path.join(root, 'shared.txt'), 'base\n');
  await git(root, 'add', '--', 'shared.txt');
  await git(root, 'commit', '-qm', 'initial base');
  const baseSha = (await git(root, 'rev-parse', 'HEAD')).trim();
  const slices = [];
  for (const [id, file] of [['left', 'left.txt'], ['right', 'right.txt']]) {
    const branch = 'slice-' + id;
    const cwd = path.join(root, branch);
    await git(root, 'worktree', 'add', '-q', '-b', branch, cwd, baseSha);
    await writeFile(path.join(cwd, conflict ? 'shared.txt' : file), id + '\n');
    await git(cwd, 'add', '--', conflict ? 'shared.txt' : file);
    await git(cwd, 'commit', '-qm', 'candidate ' + id);
    const sha = (await git(cwd, 'rev-parse', 'HEAD')).trim();
    slices.push({id, branch, workspaceIdentity: 'wt2:local:' + id, baseSha, sha});
  }
  await git(root, 'worktree', 'add', '-q', '-b', 'integration', integration, baseSha);
  const gitDir = (await git(integration, 'rev-parse', '--absolute-git-dir')).trim();
  const target = {tree: {path: integration, branch: 'refs/heads/integration'}, repo: {path: root},
    resource: {repository, workspaceIdentity: 'wt2:local:integration', gitDir}};
  return {
    input: {project: profile, target, slices, baseSha, operationId: 'combine-source-run', workflowId: 'delivery-run'},
    git: (...args) => git(integration, ...args),
    invoke: run => prepareIntegrationCandidate({project: profile, target, slices, baseSha,
      operationId: 'combine-source-run', workflowId: 'delivery-run'}, {run: run ?? fakeOrca}),
  };
}

function orcaAgents(agents) {
  return JSON.stringify({ok: true, result: {agents, truncated: false}});
}

function fakeOrca(program, args, cwd) {
  if (program === 'git') return command(program, args, cwd);
  assert.deepEqual(args.slice(0, 4), ['agent', 'list', '--worktree', 'identity:wt2:local:integration']);
  return orcaAgents([]);
}

test('an isolated integration checkout produces one reproducible SHA with all three parents', async t => {
  const {input, git, invoke} = await fixture(t);
  const first = await invoke();
  assert.equal(first.status, 'prepared');
  assert.equal((await git('rev-parse', 'HEAD')).trim(), first.sha);
  assert.deepEqual((await git('show', '-s', '--format=%P', first.sha)).trim().split(' '),
    [input.baseSha, ...input.slices.map(slice => slice.sha)]);
  assert.match(await git('show', '-s', '--format=%B', first.sha), /Xieshu-Integration: combine-source-run/);
  assert.equal(await git('show', 'HEAD:left.txt'), 'left\n');
  assert.equal(await git('show', 'HEAD:right.txt'), 'right\n');
  assert.equal(await git('status', '--porcelain'), '');
  assert.deepEqual(await invoke(), first);
  assert.equal((await git('reflog', '--format=%gs', 'integration')).trim().split('\n')
    .filter(line => line.includes('Fast-forward')).length, 1);
});

test('a conflict identifies the paths without moving the integration branch or either source', async t => {
  const {input, git, invoke} = await fixture(t, {conflict: true});
  assert.deepEqual(await invoke(), {status: 'blocked', reason: 'integration-conflict', paths: ['shared.txt'], sliceId: 'right'});
  assert.equal((await git('rev-parse', 'HEAD')).trim(), input.baseSha);
  for (const slice of input.slices) {
    assert.equal((await git('rev-parse', slice.branch)).trim(), slice.sha);
  }
  assert.equal(await git('status', '--porcelain'), '');
});

test('scope limits, a local checkout edit and an attached Orca agent all prevent integration', async t => {
  const {input, git, invoke} = await fixture(t);
  const scoped = {...input, project: {...profile, allowedPaths: ['left.txt']}};
  assert.deepEqual(await prepareIntegrationCandidate(scoped, {run: fakeOrca}),
    {status: 'blocked', reason: 'integration-outside-allowed-paths'});
  assert.deepEqual(await invoke((program, args, cwd) => program === 'git' ? command(program, args, cwd) : orcaAgents([{}])),
    {status: 'blocked', reason: 'integration-session-attached'});
  await writeFile(path.join(input.target.tree.path, 'ignored-by-plan.txt'), 'operator work\n');
  assert.deepEqual(await invoke(), {status: 'blocked', reason: 'integration-worktree-dirty'});
  assert.equal((await git('rev-parse', 'HEAD')).trim(), input.baseSha);
});

test('other resource owners are fenced, and a receipt lost after checkout resumes without another write', async t => {
  const {input, git, invoke} = await fixture(t);
  const store = await openWriterClaims(input.target.repo.path);
  t.after(() => store.close());
  const foreign = {...input.target.resource, workflowId: 'another-delivery', sliceId: 'left', operationId: 'other-claim',
    scopeDigest: createHash('sha256').update('other-claim').digest('hex')};
  const other = store.acquire(foreign);
  assert.equal(other.status, 'acquired');
  const blocked = await invoke();
  assert.deepEqual([blocked.status, blocked.reason], ['blocked', 'worktree-held']);
  assert.equal(store.release(foreign, other.holder).status, 'released');

  let writes = 0;
  await assert.rejects(invoke(async (program, args, cwd) => {
    const output = await fakeOrca(program, args, cwd);
    if (args.includes('--ff-only')) {
      writes++;
      throw new Error('simulated lost checkout receipt');
    }
    return output;
  }), /lost checkout receipt/);
  assert.equal(store.inspect(input.target.resource).holder.operationId, input.operationId);
  const prepared = await invoke(async (program, args, cwd) => {
    if (args.includes('--ff-only')) writes++;
    return fakeOrca(program, args, cwd);
  });
  assert.equal(prepared.status, 'prepared');
  assert.equal(writes, 1);
  assert.equal((await git('rev-parse', 'HEAD')).trim(), prepared.sha);
  assert.equal(store.inspect(input.target.resource).status, 'free');
});

test('same-operation overlap waits without duplicating checkout writes', async t => {
  const {invoke} = await fixture(t);
  let started;
  const entered = new Promise(resolve => { started = resolve; });
  let release;
  const resume = new Promise(resolve => { release = resolve; });
  const one = invoke(async (program, args, cwd) => {
    if (program !== 'git') {
      started();
      await resume;
    }
    return fakeOrca(program, args, cwd);
  });
  await entered;
  try {
    assert.deepEqual(await invoke(), {status: 'pending', reason: 'integration-in-progress'});
  } finally {
    release();
  }
  const prepared = await one;
  assert.equal(prepared.status, 'prepared');
  assert.deepEqual(await invoke(), prepared);
});
