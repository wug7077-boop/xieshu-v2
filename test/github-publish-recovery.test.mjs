import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture, git, managedWorktree } from './integration/publication-fixture.mjs';

async function setup(t, options) {
  const fixture = await createPublicationFixture(options);
  t.after(fixture.cleanup);
  return fixture;
}

test('reuses H2 already visible on both the branch and the bound PR', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: ['candidate'] });
  assert.deepEqual(await f.invoke('publishCandidate'), { pr: f.pr, head: f.candidateSha });
  const calls = await f.calls();
  assert.equal(calls.git.length, 0);
  assert.deepEqual(calls.github.map(args => args.split(' ').at(-1)), ['repos/' + f.input.repository + '/pulls/5']);
});

test('waits for the bound PR to catch up with an already-published H2', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: ['previous', 'previous', 'candidate'] });
  assert.deepEqual(await f.invoke('publishCandidate'), { pr: f.pr, head: f.candidateSha });
  const calls = await f.calls();
  assert.equal(calls.git.length, 0);
  assert.equal(calls.reads.length, 3);
});

test('pushes H2 once, then reads only the original PR until its head catches up', async t => {
  const f = await setup(t, { responses: ['previous', 'previous', 'candidate'] });
  assert.deepEqual(await f.invoke('publishCandidate'), { pr: f.pr, head: f.candidateSha });
  const calls = await f.calls();
  assert.equal(calls.git.length, 1);
  assert.deepEqual(calls.reads.map(row => row.afterPush), [false, true, true]);
  assert.equal((await git(f.repo, 'ls-remote', 'origin', 'refs/heads/' + f.input.branch)).split('\t')[0], f.candidateSha);
});

test('repair PR read failure before push permits retrying the original publication', async t => {
  const f = await setup(t, { responses: [{ unavailable: true }, 'previous', 'candidate'] });
  await assert.rejects(f.invoke('publishCandidate'), { type: 'InitialReadUnavailable' });
  assert.deepEqual((await f.calls()).git, []);
  assert.equal(await f.remoteHead(), f.previousSha);
  assert.deepEqual(await f.invoke('publishCandidate'), { pr: f.pr, head: f.candidateSha });
  assert.equal((await f.calls()).git.length, 1);
});

test('lost repair push reply requires read-only reconciliation of the applied ref', async t => {
  const f = await setup(t, { responses: ['previous', 'candidate'],
    configureTransport: ({ env, candidateSha }) => { env.LOSE_PUSH_REPLY_SHA = candidateSha; } });
  await assert.rejects(f.invoke('publishCandidate'), { type: 'RepairPublicationUncertain' });
  assert.deepEqual(await f.invoke('reconcilePublication'), {
    status: 'confirmed', pr: f.pr, head: f.candidateSha, remoteHead: f.candidateSha,
  });
  const calls = await f.calls();
  assert.equal(calls.git.length, 1);
  assert.ok(calls.github.every(args => args.endsWith('/pulls/5') && !args.includes('--method')));
});

test('受管工作树的返修候选由平台凭令牌放行，推送命令行保持不变', async t => {
  let managed;
  const f = await setup(t, { responses: ['previous', 'candidate'],
    configureTransport: async context => { managed = await managedWorktree(context); } });
  const refspec = f.candidateSha + ':refs/heads/' + f.input.branch;
  // 树内直接推送被 pre-push 拒绝，远端保持原候选。
  await assert.rejects(git(managed.tree, 'push', 'origin', refspec), /不接受直接 git push/);
  assert.equal(await f.remoteHead(), f.previousSha);
  assert.deepEqual(await f.invoke('publishCandidate'), { pr: f.pr, head: f.candidateSha });
  assert.equal(await f.remoteHead(), f.candidateSha);
  assert.deepEqual((await f.calls()).git, ['push ' + refspec]);
});

test('a misbound PR, an unknown head, or a closed PR never authorizes a push', async t => {
  for (const invalid of [
    { number: 6, sha: 'previous' }, { sha: 'third' }, { state: 'closed', sha: 'previous' },
    { branch: 'pilot/someone-elses-branch', sha: 'previous' },
  ]) {
    const f = await setup(t, { responses: [invalid] });
    await assert.rejects(f.invoke('publishCandidate'), err => err.type !== 'RepairPublicationUncertain');
    assert.equal((await f.calls()).git.length, 0);
  }
});

test('a disappeared branch stops publication instead of recreating the branch', async t => {
  const f = await setup(t, { responses: ['previous'] });
  await git(f.repo, 'push', 'origin', '--delete', f.input.branch);
  await assert.rejects(f.invoke('publishCandidate'), /远端分支与原 PR 候选不符/);
  assert.equal((await f.calls()).git.length, 0);
});

test('six old post-push heads keep H2 pending until the seventh read confirms it', async t => {
  const f = await setup(t, { responses: ['previous', ...Array(6).fill('previous'), 'candidate'] });
  await assert.rejects(f.invoke('publishCandidate'), { type: 'RepairPublicationUncertain' });
  const afterPublish = await f.calls();
  assert.equal(afterPublish.reads.filter(row => row.afterPush).length, 5);
  assert.deepEqual(await f.invoke('reconcilePublication'), {
    status: 'pending', pr: f.pr, head: f.previousSha, remoteHead: f.candidateSha, reason: 'previous-head-visible',
  });
  assert.deepEqual(await f.invoke('reconcilePublication'), {
    status: 'confirmed', pr: f.pr, head: f.candidateSha, remoteHead: f.candidateSha,
  });
  const calls = await f.calls();
  assert.deepEqual(calls.reads.filter(row => row.afterPush).map(row => row.head),
    [...Array(6).fill(f.previousSha), f.candidateSha]);
  assert.equal(calls.git.length, 1);
  assert.ok(calls.github.every(args => args.endsWith('/pulls/5') && !args.includes('--method')));
});

test('a dropped post-push GET permits a read-only check, a known third head or closed PR does not', async t => {
  for (const [response, uncertain] of [[{ unavailable: true }, true], [{ sha: 'third' }, false],
    [{ sha: 'previous', state: 'closed' }, false], [{ number: 17, sha: 'previous' }, false]]) {
    const f = await setup(t, { responses: ['previous', response] });
    await assert.rejects(f.invoke('publishCandidate'), err => (err.type === 'RepairPublicationUncertain') === uncertain);
    assert.equal((await f.calls()).git.length, 1);
  }
});

test('read-only reconciliation reports conflicts on the bound PR and distinguishes unavailable evidence', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: [
    { state: 'closed', sha: 'previous' }, { sha: 'third' }, { number: 6, sha: 'candidate' },
    { unavailable: true }, 'candidate',
  ] });
  for (const [reason,status] of [['pr-closed','conflict'],['unexpected-head','conflict'],['pr-binding','conflict'],
    ['read-unavailable','pending']]) {
    const result = await f.invoke('reconcilePublication');
    assert.equal(result.status, status);
    assert.equal(result.reason, reason);
  }
  await git(f.repo, 'push', 'origin', '--delete', f.input.branch);
  assert.equal((await f.invoke('reconcilePublication')).reason, 'branch-missing');
  assert.equal((await f.calls()).git.length, 0);
});

test('a SHA already on GitHub cannot bypass local identity, diff or base checks during readback', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: ['candidate'] });
  const args = [f.candidateSha, { pr: f.pr, previousSha: f.previousSha }];
  for (const input of [
    { ...f.input, workspaceIdentity: 'other' }, { ...f.input, baseSha: f.candidateSha.slice(1) },
  ]) {
    const result = await f.invoke('reconcilePublication', input, ...args);
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'binding-or-scope');
  }
  await git(f.repo, 'checkout', '--detach', f.previousSha);
  assert.equal((await f.invoke('reconcilePublication')).status, 'conflict');
  assert.equal((await f.calls()).git.length, 0);
});

test('readback checks the actual changed paths, even after a write timeout', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: ['candidate'], candidatePath: 'unapproved.txt' });
  const result = await f.invoke('reconcilePublication');
  assert.equal(result.status, 'conflict');
  assert.equal(result.reason, 'binding-or-scope');
  assert.equal(result.head, f.candidateSha);
  assert.equal(result.remoteHead, f.candidateSha);
  assert.deepEqual((await f.calls()).git, []);
});

test('both H1 heads remain pending; a PR claiming H2 with an H1 branch conflicts', async t => {
  const f = await setup(t, { responses: ['previous', 'candidate'] });
  const pending = await f.invoke('reconcilePublication');
  assert.deepEqual(pending, { status: 'pending', pr: f.pr, head: f.previousSha, remoteHead: f.previousSha, reason: 'previous-head-visible' });
  const conflict = await f.invoke('reconcilePublication');
  assert.deepEqual(conflict, { status: 'conflict', pr: f.pr, head: f.candidateSha, remoteHead: f.previousSha, reason: 'unexpected-head' });
  assert.deepEqual((await f.calls()).git, []);
});

test('a remote base advanced by another clone cannot hide a closed PR or confirm a diverged H2', async t => {
  const f = await setup(t, { remoteAtCandidate: true, responses: [
    { sha: 'candidate', state: 'closed' }, 'third', 'candidate', { unavailable: true },
  ] });
  const writer = path.join(path.dirname(f.repo), 'other-clone');
  await git(f.repo, 'clone', '--branch', 'main', await git(f.repo, 'remote', 'get-url', 'origin'), writer);
  await git(writer, 'config', 'user.name', 'Other checkout');
  await git(writer, 'config', 'user.email', 'other@example.invalid');
  await writeFile(path.join(writer, 'sum.mjs'), 'export const unrelated = true;\n');
  await git(writer, 'commit', '-am', 'independent main advance');
  await git(writer, 'push', 'origin', 'main');
  const newBase = await git(writer, 'rev-parse', 'HEAD');
  await assert.rejects(git(f.repo, 'cat-file', '-e', newBase + '^{commit}'));
  const originalRefs = await git(f.repo, 'show-ref');
  const fetchHead = path.join(f.repo, '.git', 'FETCH_HEAD');
  await writeFile(fetchHead, 'operator-owned FETCH_HEAD\n');
  const result = () => f.invoke('reconcilePublication');

  assert.equal((await result()).reason, 'pr-closed');
  assert.equal((await result()).reason, 'unexpected-head');
  await assert.rejects(git(f.repo, 'cat-file', '-e', newBase + '^{commit}'));
  assert.deepEqual(await result(), { status: 'conflict', pr: f.pr, head: f.candidateSha, remoteHead: f.candidateSha,
    reason: 'base-diverged' });
  assert.equal((await result()).reason, 'read-unavailable');
  assert.equal(await git(f.repo, 'show-ref'), originalRefs);
  assert.equal(await readFile(fetchHead, 'utf8'), 'operator-owned FETCH_HEAD\n');
  assert.equal((await f.calls()).git.length, 0);
});
