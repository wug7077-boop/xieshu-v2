import assert from 'node:assert/strict';
import test from 'node:test';
import { git } from './integration/publication-fixture.mjs';
import { createCreateFixture } from './integration/create-fixture.mjs';

async function setup(t, options) {
  const fixture = await createCreateFixture(options);
  t.after(fixture.cleanup);
  return fixture;
}

function createPosts(calls) {
  return calls.ledger.filter(call => call.method === 'POST' && call.endpoint?.endsWith('/pulls'));
}

test('建 PR 生效后丢响应归类为待核对，随后只读找回唯一原 PR', async t => {
  const f = await setup(t, {});
  await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
  const first = await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
  assert.deepEqual(first, { status: 'pending', pr: null, head: null, remoteHead: f.candidateSha, reason: 'pull-request-not-visible' });
  const second = await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
  assert.deepEqual(second, { status: 'confirmed', pr: f.pr, head: f.candidateSha, remoteHead: f.candidateSha });
  const calls = await f.calls();
  assert.equal(createPosts(calls).length, 1);
  assert.ok(createPosts(calls).every(call => call.applied));
  assert.equal(calls.pushes, 1);
  assert.ok(calls.ledger.filter(call => call.afterCreate).every(call => call.method === 'GET'));
});

test('首次发布推送前不再重复列表核对之外的写入', async t => {
  const f = await setup(t, {});
  await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
  const calls = await f.calls();
  const beforePost = calls.ledger.filter(call => call.method === 'GET' && !call.afterCreate);
  assert.equal(beforePost.length, 1);
  assert.equal(calls.pushes, 1);
});

test('列表中的明确冲突转人工，读不到证据保持等待', async t => {
  for (const [observation, reason] of [
    ['closed', 'pull-request-closed'],
    ['duplicate', 'multiple-matching-pull-requests'],
    ['third', 'unexpected-head'],
    ['foreign-base', 'base-branch-mismatch'],
    ['other-marker', 'workflow-marker-mismatch'],
    ['other-repo', 'head-repository-mismatch'],
  ]) {
    const f = await setup(t, { readbacks: [observation] });
    await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
    const result = await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, reason);
    assert.equal(createPosts(await f.calls()).length, 1);
  }
  const unavailable = await setup(t, { readbacks: ['unavailable', 'unique'] });
  await assert.rejects(unavailable.invoke('publishCandidate', unavailable.input, unavailable.candidateSha), { type: 'CreatePublicationUncertain' });
  const pending = await unavailable.invoke('reconcileCreatePublication', unavailable.input, unavailable.candidateSha);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.reason, 'read-unavailable');
});

test('分支消失或本地候选变化是核对冲突，不再补写', async t => {
  const f = await setup(t, { readbacks: ['unique'] });
  await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
  await git(f.repo, 'push', 'origin', '--delete', f.input.branch);
  const missing = await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
  assert.equal(missing.status, 'conflict');
  assert.equal(missing.reason, 'branch-missing');

  const detached = await setup(t, { readbacks: ['unique'] });
  await assert.rejects(detached.invoke('publishCandidate', detached.input, detached.candidateSha), { type: 'CreatePublicationUncertain' });
  await git(detached.repo, 'checkout', '--detach', detached.previousSha);
  const moved = await detached.invoke('reconcileCreatePublication', detached.input, detached.candidateSha);
  assert.equal(moved.status, 'conflict');
  assert.equal(moved.reason, 'binding-or-scope');
  for (const fixture of [f, detached]) {
    assert.equal(createPosts(await fixture.calls()).length, 1);
    assert.equal((await fixture.calls()).pushes, 1);
  }
});

test('绑定不符的输入或候选直接冲突，且不触发任何外部写入', async t => {
  const f = await setup(t, { readbacks: ['unique'] });
  await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
  const baseline = await f.calls();
  for (const input of [
    { ...f.input, workspaceIdentity: 'wt2:test:other' },
    { ...f.input, branch: 'pilot/other-branch' },
  ]) {
    const result = await f.invoke('reconcileCreatePublication', input, f.candidateSha);
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'binding-or-scope');
  }
  assert.equal((await f.calls()).ledger.length, baseline.ledger.length);
});

test('核对找回原 PR 后，同一 PR 上的合并门禁照常放行', async t => {
  const f = await setup(t, { readbacks: ['empty', 'unique'] });
  await assert.rejects(f.invoke('publishCandidate', f.input, f.candidateSha), { type: 'CreatePublicationUncertain' });
  await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
  const confirmed = await f.invoke('reconcileCreatePublication', f.input, f.candidateSha);
  assert.equal(confirmed.status, 'confirmed');
  const merged = await f.invoke('mergeCandidate', { ...f.input, approval: f.approval }, f.pr, f.candidateSha);
  assert.equal(merged.mergeSha, f.mergeSha);
  const calls = await f.calls();
  assert.equal(createPosts(calls).length, 1);
  assert.equal(calls.ledger.filter(call => call.method === 'PUT').length, 1);
  assert.equal(calls.pushes, 1);
});
