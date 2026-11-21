import test from 'node:test';
import assert from 'node:assert/strict';
import { observeCreateReceipt } from '../src/domain/create-receipt.mjs';

const binding = {
  repository: 'owner/repo', baseBranch: 'main', branch: 'pilot/task',
  sha: '1'.repeat(40), marker: '<!-- workflow task -->',
};

function pull(overrides = {}) {
  return {
    number: 42,
    state: 'open',
    head: { repo: { full_name: binding.repository }, ref: binding.branch, sha: binding.sha },
    base: { repo: { full_name: binding.repository }, ref: binding.baseBranch },
    body: `summary\n${binding.marker}`,
    ...overrides,
  };
}

function classify(pullRequests, remoteHead = binding.sha) {
  return observeCreateReceipt({ ...binding, remoteHead, pullRequests });
}

test('分支与唯一绑定 PR 都确认候选时才找回原 PR', () => {
  const result = classify([pull()]);
  assert.deepEqual(result, { status: 'confirmed', pr: 42, head: binding.sha, remoteHead: binding.sha });
});

test('列表尚未出现原 PR 或证据不全时保持等待', () => {
  assert.deepEqual(classify([]), { status: 'pending', pr: null, head: null, remoteHead: binding.sha, reason: 'pull-request-not-visible' });
  for (const incomplete of [
    () => [pull({ head: { repo: { full_name: binding.repository }, ref: binding.branch } })],
    () => [pull({ number: '42' })],
    () => [pull({ state: undefined })],
  ]) {
    const result = classify(incomplete());
    assert.equal(result.status, 'pending');
    assert.equal(result.pr, null);
  }
  assert.equal(observeCreateReceipt({ ...binding, pullRequests: [] }).reason, 'create-evidence-incomplete');
  assert.equal(observeCreateReceipt({ ...binding, remoteHead: binding.sha }).reason, 'create-evidence-incomplete');
});

test('推送已生效后的分支异常是明确冲突', () => {
  assert.equal(classify([pull()], null).reason, 'branch-missing');
  assert.equal(classify([pull()], '2'.repeat(40)).reason, 'unexpected-head');
  assert.equal(classify([pull()], 'not-a-sha').reason, 'unexpected-head');
});

test('占用分支或候选但绑定不符的 PR 转人工', () => {
  assert.equal(classify([pull({ state: 'closed' })]).reason, 'pull-request-closed');
  assert.equal(classify([pull(), pull({ number: 43 })]).reason, 'multiple-matching-pull-requests');
  assert.equal(classify([pull({ head: { repo: { full_name: binding.repository }, ref: binding.branch, sha: '3'.repeat(40) } })]).reason, 'unexpected-head');
  assert.equal(classify([pull({ head: { repo: { full_name: binding.repository }, ref: binding.branch, sha: binding.sha }, base: { repo: { full_name: binding.repository }, ref: 'dev' } })]).reason, 'base-branch-mismatch');
  assert.equal(classify([{ ...pull(), body: '另一个工作流' }]).reason, 'workflow-marker-mismatch');
  assert.equal(classify([{ ...pull(), head: { ...pull().head, repo: { full_name: 'other/repo' } } }]).reason, 'head-repository-mismatch');
});

test('无关 PR 不影响等待，也不产生冲突', () => {
  const unrelated = [pull({ head: { repo: { full_name: binding.repository }, ref: 'pilot/other', sha: '4'.repeat(40) } })];
  assert.equal(classify(unrelated).status, 'pending');
  assert.equal(classify(unrelated).reason, 'pull-request-not-visible');
});
