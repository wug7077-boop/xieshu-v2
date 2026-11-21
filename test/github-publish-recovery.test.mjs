import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createPublicationFixture, git } from './integration/publication-fixture.mjs';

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
  const f = await setup(t, { responses: ['candidate'] });
  await writeFile(path.join(f.repo, 'unapproved.txt'), 'outside profile');
  await git(f.repo, 'add', 'unapproved.txt');
  await git(f.repo, 'commit', '-m', 'outside allowed paths');
  const outside = await git(f.repo, 'rev-parse', 'HEAD');
  await git(f.repo, 'push', 'origin', f.input.branch);
  const result = await f.invoke('reconcilePublication', f.input, outside, { pr: f.pr, previousSha: f.previousSha });
  assert.equal(result.status, 'conflict');
  assert.equal(result.reason, 'binding-or-scope');
  assert.deepEqual((await f.calls()).github, []);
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
