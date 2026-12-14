import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';

const exec = promisify(execFile);
const firstTemplate = {
  repository: 'example/issue', workspaceIdentity: 'wt2:local:1',
  workflowId: 'issue-3', sliceId: 'A', operationId: 'first-start', scopeDigest: 'a'.repeat(64),
};
const secondTemplate = { ...firstTemplate, workflowId: 'issue-4', sliceId: 'B', operationId: 'second-start', scopeDigest: 'b'.repeat(64) };
const bindings = async source => {
  const db = new DatabaseSync(path.join(source, '.git', 'xieshu-v2', 'writer-claims.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT * FROM writer_bindings ORDER BY rowid').all().map(row => ({ ...row })); }
  finally { db.close(); }
};
const head = async source => (await exec('git', ['rev-parse', 'HEAD'], { cwd: source })).stdout.trim();

async function repository(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'writer-claims-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'repo');
  await exec('git', ['init', '--quiet', '-b', 'main', source]);
  await exec('git', ['-C', source, '-c', 'user.name=test', '-c', 'user.email=example@test.invalid',
    'commit', '--quiet', '--allow-empty', '-m', 'initial']);
  const checkout = path.join(root, 'second-checkout');
  await exec('git', ['-C', source, 'worktree', 'add', '--quiet', '--detach', checkout]);
  const gitDir = async cwd => (await exec('git', ['rev-parse', '--absolute-git-dir'], {cwd})).stdout.trimEnd();
  const [sourceGitDir, checkoutGitDir] = await Promise.all([gitDir(source), gitDir(checkout)]);
  return {root, source, checkout, sourceGitDir, checkoutGitDir};
}

// The IPC barrier releases both contenders before either process opens the store.
const contenderProgram = `
  import {openWriterClaims} from ${JSON.stringify(new URL('../src/agents/writer-claims.mjs', import.meta.url).href)};
  const [repo, raw] = process.argv.slice(1);
  const claim = JSON.parse(raw);
  process.once('message', async () => {
    const store = await openWriterClaims(repo);
    const acquired = store.acquire(claim);
    const launch = acquired.status === 'acquired' ? store.beginLaunch(claim).status : null;
    process.send({acquired, launch});
    // Keep the writer alive. The test hard-stops both processes without a release.
    setInterval(() => {}, 10000);
  });
  process.send('ready');
`;

async function contender(t, repo, claim) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', contenderProgram, repo, JSON.stringify(claim)], {
    env: { ...process.env, XIESHU_STATE_DIR: path.join(repo, 'arbitrary-task-state') },
    stdio: ['ignore','ignore','pipe','ipc'],
  });
  let err = '';
  child.stderr.on('data', data => { err += data; });
  const ended = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await ended; });
  function receive() {
    return Promise.race([once(child, 'message').then(([value]) => value),
      ended.then(() => { throw Error('contender exited early: ' + err); })]);
  }
  assert.equal(await receive(), 'ready');
  return { async start() { const response = receive(); child.send('go'); return response; },
    async kill() { child.kill('SIGKILL'); await ended; } };
}

test('independent processes share a Git-side claim across checkouts, crash and explicit release', {timeout: 30_000}, async t => {
  const {source, checkout, sourceGitDir} = await repository(t);
  const first = { ...firstTemplate, gitDir: sourceGitDir };
  const second = { ...secondTemplate, gitDir: sourceGitDir };
  const workers = await Promise.all([contender(t,source,first), contender(t,checkout,second)]);
  const results = await Promise.all(workers.map(worker => worker.start()));
  assert.deepEqual(results.map(r => r.acquired.status).sort(), ['acquired','busy']);
  const winnerIndex = results.findIndex(r => r.launch === 'launch');
  assert.ok(winnerIndex >= 0);
  const [winner,loser] = winnerIndex === 0 ? [first,second] : [second,first];
  assert.equal(results[1-winnerIndex].acquired.holder.operationId, winner.operationId);
  await Promise.all(workers.map(worker => worker.kill()));
  const restarted = await openWriterClaims(checkout);
  try {
    assert.equal(restarted.acquire(loser).status, 'busy');
    assert.equal(restarted.acquire(winner).status, 'resumed');
    assert.equal(restarted.beginLaunch(winner).status, 'reconcile');
    assert.equal(restarted.release(winner).reason, 'launch-receipt-unconfirmed');
    assert.equal(restarted.rememberNativeOperation(winner, 'native-start').status, 'remembered');
    assert.equal(restarted.confirmLaunch(winner, 'the-original-session').status, 'confirmed');
    assert.equal(restarted.beginLaunch(winner).status, 'confirmed');
    assert.equal(restarted.release(winner).status, 'released');
    assert.equal(restarted.acquire(loser).status, 'acquired');
    assert.equal(restarted.release(winner).status, 'already-released');
    assert.equal(restarted.acquire(winner).status, 'stale');
    assert.equal(restarted.confirmLaunch(winner, 'late').status, 'stale');
    assert.equal(restarted.inspect(first).holder.operationId, loser.operationId);
    const ledger = restarted.events(first);
    const refusal = ledger.find(event => event.status === 'busy');
    assert.equal(refusal.reason, 'worktree-held');
    assert.equal(refusal.requester.workflowId, loser.workflowId);
    assert.equal(refusal.holder.workflowId, winner.workflowId);
    assert.equal(ledger.filter(event => event.status === 'launch').length, 1);
    assert.equal(ledger.at(-1).holder.operationId, loser.operationId);
    assert.deepEqual(ledger.map(row => row.eventId), ledger.map(row => row.eventId).toSorted((a,b) => a-b));
  } finally { restarted.close(); }
});

test('an operation fixes its worktree, owner, scope and session; independent trees can proceed', async t => {
  const {source, sourceGitDir, checkoutGitDir} = await repository(t);
  const first = { ...firstTemplate, gitDir: sourceGitDir };
  const second = { ...secondTemplate, gitDir: sourceGitDir };
  const store = await openWriterClaims(source);
  try {
    const otherTree = { ...second, workspaceIdentity: 'wt2:local:2', gitDir: checkoutGitDir };
    const reserved = store.acquire(first);
    assert.equal(reserved.status, 'acquired');
    assert.equal(store.acquire(otherTree).status, 'acquired');
    assert.equal(store.acquire({ ...first, repository: 'EXAMPLE/ISSUE' }).status, 'resumed');
    assert.equal(store.acquire({ ...first, scopeDigest: second.scopeDigest }).reason, 'scope-mismatch');
    assert.equal(store.acquire({ ...first, workspaceIdentity: otherTree.workspaceIdentity }).reason, 'operation-binding-mismatch');
    assert.equal(store.release({ ...first, sliceId: 'B' }).status, 'conflict');
    assert.equal(store.confirmLaunch(first, 'session-A').reason, 'launch-not-attempted');
    assert.equal(store.beginLaunch(first).status, 'launch');
    assert.equal(store.beginLaunch(otherTree).status, 'launch');
    assert.equal(store.rememberNativeOperation(first, 'native-key').status, 'remembered');
    assert.equal(store.rememberNativeOperation(first, 'other-key').status, 'conflict');
    assert.equal(store.confirmLaunch(first, 'session-A').status, 'confirmed');
    assert.equal(store.confirmLaunch(first, 'changed-session').status, 'conflict');
    assert.equal(store.inspect(first).holder.sessionId, 'session-A');
    const staleObservation = store.release(first, reserved.holder);
    assert.equal(staleObservation.status, 'pending');
    assert.equal(staleObservation.reason, 'owner-state-changed');
    assert.equal(staleObservation.holder.sessionId, 'session-A');
    const note = store.note(first, 'release', 'busy', 'session-still-attached');
    assert.equal(note.holder.sessionId, 'session-A');
    assert.equal(store.events(first).at(-1).reason, 'session-still-attached');
    assert.throws(() => store.note(first, 'release', 'released', 'session-attached'));
    assert.equal(store.inspect(first).status, 'held');
    assert.equal(store.confirmLaunch(otherTree, 'session-B').status, 'confirmed');
    assert.equal(store.release(first, note.holder).status, 'released');
    assert.equal(store.inspect(first).status, 'free');
    assert.equal(store.inspect(otherTree).holder.sessionId, 'session-B');
  } finally { store.close(); }
});

test('two native identities for one physical worktree contend even through a symlink', {timeout: 30_000}, async t => {
  const {root, source, checkout, sourceGitDir, checkoutGitDir} = await repository(t);
  const alias = path.join(root, 'alias-to-worktree-git-dir');
  await symlink(checkoutGitDir, alias, 'dir');
  const claims = [
    {...firstTemplate, gitDir: checkoutGitDir},
    {...secondTemplate, workspaceIdentity: 'wt2:local:alias', gitDir: alias},
  ];
  const contenders = await Promise.all([contender(t,source,claims[0]), contender(t,checkout,claims[1])]);
  const results = await Promise.all(contenders.map(worker => worker.start()));
  assert.deepEqual(results.map(r => r.acquired.status).sort(), ['acquired','busy']);
  const winnerIndex = results.findIndex(r => r.launch === 'launch');
  const winner = claims[winnerIndex];
  const loser = claims[1-winnerIndex];
  const refusal = results[1-winnerIndex].acquired;
  assert.equal(refusal.reason, 'physical-worktree-held');
  assert.equal(refusal.workspaceIdentity, loser.workspaceIdentity);
  assert.equal(refusal.holder.workspaceIdentity, winner.workspaceIdentity);
  assert.equal(refusal.gitDirKey, refusal.holder.gitDirKey);
  await Promise.all(contenders.map(worker => worker.kill()));

  const store = await openWriterClaims(source);
  try {
    assert.equal(store.inspect(loser).holder.operationId, winner.operationId);
    assert.deepEqual(store.events(loser), store.events(winner));
    assert.equal(store.acquire({...winner, gitDir: sourceGitDir}).reason, 'operation-binding-mismatch');
    store.confirmLaunch(winner, 'original');
    assert.equal(store.release(winner, store.inspect(winner).holder).status, 'released');
    assert.equal(store.acquire(loser).status, 'acquired');
    assert.equal(store.release(winner).status, 'already-released');
    assert.equal(store.inspect(winner).holder.workspaceIdentity, loser.workspaceIdentity);
    assert.throws(() => store.acquire({...firstTemplate, gitDir: root}), /共享仓库不符/);
  } finally { store.close(); }
});

test('a task binding is written with the first claim of an operation and is never rewritten', async t => {
  const {source, sourceGitDir, checkoutGitDir} = await repository(t);
  const baseSha = await head(source);
  const taskId = { delivery: 'issue-3', governance: 'issue-3', slice: 'issue-4/B' };
  const bound = (role, claim = firstTemplate) => ({ gitDir: sourceGitDir, ...claim,
    binding: { role, baseSha, pathPolicy: bindWorktreeScope('example/issue', taskId[role], ['tracked']) } });
  const store = await openWriterClaims(source);
  try {
    assert.equal(store.acquire(bound('delivery')).status, 'acquired');
    // 同一操作再次登记时沿用首次的绑定：带的绑定不同也不改写。
    assert.equal(store.acquire(bound('governance')).status, 'resumed');
    assert.equal(store.acquire({ ...firstTemplate, gitDir: sourceGitDir }).status, 'resumed');
    assert.equal(store.acquire(bound('slice', { ...secondTemplate, workspaceIdentity: 'wt2:local:2', gitDir: checkoutGitDir })).status, 'acquired');
  } finally { store.close(); }
  assert.deepEqual(await bindings(source), ['delivery', 'slice'].map(role => ({ operation_id: role === 'slice' ? 'second-start' : 'first-start',
    role, base_sha: baseSha, path_policy: JSON.stringify(bound(role).binding.pathPolicy) })));
});

test('a claim registered without a binding stays unmanaged when the same operation is resumed with one', async t => {
  const {source, sourceGitDir} = await repository(t);
  const legacy = { ...firstTemplate, gitDir: sourceGitDir };
  const store = await openWriterClaims(source);
  try {
    assert.equal(store.acquire(legacy).status, 'acquired');
    assert.deepEqual(await bindings(source), []);
    assert.equal(store.acquire({ ...legacy, binding: { role: 'delivery', baseSha: await head(source),
      pathPolicy: bindWorktreeScope('example/issue', 'issue-3', ['tracked']) } }).status, 'resumed');
    assert.deepEqual(await bindings(source), []);
  } finally { store.close(); }
});

test('a binding that does not name its role, base SHA and the path policy of this task is rejected before the claim is registered', async t => {
  const {source, sourceGitDir} = await repository(t);
  const baseSha = await head(source);
  const policy = bindWorktreeScope('example/issue', 'issue-3', ['tracked']);
  const binding = { role: 'delivery', baseSha, pathPolicy: policy };
  const invalid = [
    { ...binding, role: 'review' },
    { ...binding, baseSha: 'HEAD' },
    { ...binding, baseSha: undefined },
    { role: 'delivery', baseSha },
    { ...binding, pathPolicy: { ...policy, allowlist: ['other'] } },
    { ...binding, pathPolicy: bindWorktreeScope('example/issue', 'issue-3/A', ['tracked']) },
    { ...binding, role: 'slice' },
    { ...binding, role: 'governance', pathPolicy: bindWorktreeScope('example/issue', 'issue-4', ['tracked']) },
    null, 'delivery',
  ];
  const store = await openWriterClaims(source);
  try {
    invalid.forEach((value, index) => assert.throws(() => store.acquire({ ...firstTemplate, gitDir: sourceGitDir,
      operationId: 'invalid-' + index, binding: value }), /任务绑定须为 delivery、slice 或 governance/));
    assert.equal(store.inspect({ ...firstTemplate, gitDir: sourceGitDir }).status, 'free');
  } finally { store.close(); }
  assert.deepEqual(await bindings(source), []);
});

test('只读验收角色没有 writer claim 或任务绑定', async t => {
  const {source, sourceGitDir} = await repository(t);
  const store = await openWriterClaims(source);
  try {
    const claim = {...firstTemplate, gitDir: sourceGitDir};
    for (const role of [{role: 'read-only-acceptance'}, {binding: {role: 'read-only-acceptance'}}]) {
      assert.throws(() => store.acquire({...claim, ...role}), {status: 422, code: 'guard-floor-violation'});
    }
    assert.equal(store.inspect(claim).holder, null);
    assert.deepEqual(await bindings(source), []);
  } finally { store.close(); }
});

test('writer start 遇到只读验收时拒绝写权并结清同操作已有的控制端预留', async t => {
  const {openProjectStore} = await import('../src/control/project-store.mjs');
  const {runWriter} = await import('../src/control/run-writer.mjs');
  const {createHash} = await import('node:crypto');
  const {writeFile} = await import('node:fs/promises');
  const {root, source, checkout, checkoutGitDir} = await repository(t);
  const {repository: repo, workspaceIdentity, workflowId, sliceId, operationId} = firstTemplate;
  await exec('git', ['switch', '-c', 'accept'], {cwd: checkout});
  await exec('git', ['remote', 'add', 'origin', 'https://github.com/' + repo], {cwd: source});
  const filename = path.join(root, 'registry.sqlite');
  const previous = process.env.XIESHU_PROJECT_STATE;
  process.env.XIESHU_PROJECT_STATE = filename;
  t.after(() => { if (previous === undefined) delete process.env.XIESHU_PROJECT_STATE; else process.env.XIESHU_PROJECT_STATE = previous; });
  const profilePath = path.join(root, 'project.json');
  const brief = path.join(root, 'brief');
  const profile = {repository: repo, baseBranch: 'main', allowedPaths: ['tracked'], workflow: 'ci.yml', job: 'test'};
  await writeFile(profilePath, JSON.stringify(profile));
  await writeFile(brief, 'review');
  const store = openProjectStore(filename);
  t.after(() => store.close());
  const {projectId} = store.put({profile, state: 'active'});
  const scope = {projectId, containerId: 'single-pr-default', instanceId: 'acceptance'};
  store.putInstance(scope);
  store.reserveReadonlyWorkspace({...scope, bindingId: 'acceptance', workspaceIdentity, gitDir: checkoutGitDir});
  const id = 'writer-' + createHash('sha256').update(JSON.stringify([workspaceIdentity, workflowId, sliceId, operationId])).digest('hex');
  const run = async (program, args, cwd) => {
    if (program === 'git') return (await exec('git', args, {cwd})).stdout;
    const result = args[0] === 'repo' ? {repos: [{id: 'source', kind: 'git', path: source,
      gitRemoteIdentity: {canonicalKey: 'github.com/' + repo, remoteName: 'origin'}}]} : {worktree: {id: 'accept',
      repoId: 'source', projectId: 'github:' + repo, path: checkout, identity: {key: workspaceIdentity}, branch: 'refs/heads/accept'}};
    return JSON.stringify({ok: true, result});
  };
  const start = () => runWriter(['start', profilePath, workspaceIdentity, workflowId, sliceId, operationId, brief], {run});
  await assert.rejects(start(), {status: 422, code: 'guard-floor-violation'});
  assert.equal(store.operation(repo, id), null);
  store.putOperation(repo, {id, type: 'writer', state: 'reserved'});
  await assert.rejects(start(), {status: 422, code: 'guard-floor-violation'});
  assert.equal(store.operation(repo, id).state, 'done');
});

test('#448 resetRefusedLaunch verifies attempted state, guard callback and absence of native ids', async t => {
  const {source, sourceGitDir} = await repository(t);
  const claim = {...firstTemplate, gitDir: sourceGitDir};
  const store = await openWriterClaims(source);
  try {
    assert.equal(store.acquire(claim).status, 'acquired');
    assert.equal(store.beginLaunch(claim).status, 'launch');
    const blocked = store.resetRefusedLaunch(claim, () => false);
    assert.equal(blocked.status, 'conflict');
    assert.equal(blocked.reason, 'launch-attempt-changed');
    assert.equal(store.inspect(claim).holder.launchState, 'attempted');

    const reset = store.resetRefusedLaunch(claim, () => true);
    assert.equal(reset.status, 'launch-refused');
    assert.equal(store.inspect(claim).holder.launchState, 'reserved');

    assert.equal(store.beginLaunch(claim).status, 'launch');
    assert.equal(store.rememberNativeOperation(claim, 'native-op-448').status, 'remembered');
    const withNative = store.resetRefusedLaunch(claim, () => true);
    assert.equal(withNative.status, 'conflict');
    assert.equal(withNative.reason, 'launch-attempt-changed');
    assert.equal(store.inspect(claim).holder.launchState, 'attempted');
  } finally { store.close(); }
});
