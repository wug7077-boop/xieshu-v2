import test from 'node:test';
import assert from 'node:assert/strict';
import { observeMergeReceipt } from '../src/domain/merge-receipt.mjs';

const binding = {
  repository: 'owner/repo', baseBranch: 'main', branch: 'pilot/task',
  pr: 42, sha: '1'.repeat(40), marker: '<!-- workflow task -->',
};

function pull(overrides = {}) {
  return {
    number: binding.pr,
    state: 'closed',
    merged: true,
    head: { repo: { full_name: binding.repository }, ref: binding.branch, sha: binding.sha },
    base: { repo: { full_name: binding.repository }, ref: binding.baseBranch },
    body: `summary\n${binding.marker}`,
    merge_commit_sha: '2'.repeat(40),
    ...overrides,
  };
}

function classify(value) {
  return observeMergeReceipt({ ...binding, pull: value });
}

test('完整且绑定一致的已合并回执才确认', () => {
  const result = classify(pull());
  assert.equal(result.status, 'confirmed');
  assert.equal(result.head, binding.sha);
  assert.equal(result.mergeSha, '2'.repeat(40));
});

test('缺少绑定字段或合并字段时保持 pending', () => {
  const incomplete = [
    value => { delete value.number; },
    value => { delete value.head.repo.full_name; },
    value => { delete value.head.sha; },
    value => { delete value.head.ref; },
    value => { delete value.base.repo.full_name; },
    value => { delete value.base.ref; },
    value => { delete value.body; },
    value => { delete value.merged; },
    value => { delete value.merge_commit_sha; },
  ];
  for (const omit of incomplete) {
    const response = pull();
    omit(response);
    const result = classify(response);
    assert.equal(result.status, 'pending');
    assert.equal(result.mergeSha, null);
  }
});

test('开放 PR 的预合并 SHA 不会作为合并回执', () => {
  const result = classify(pull({ state: 'open', merged: false }));
  assert.equal(result.status, 'pending');
  assert.equal(result.mergeSha, null);
});

test('已关闭且 merged 明确为 false 才确认为未合并冲突', () => {
  const missing = classify(pull({ merged: undefined }));
  assert.equal(missing.status, 'pending');
  const notMerged = classify(pull({ merged: false }));
  assert.equal(notMerged.status, 'conflict');
  assert.equal(notMerged.reason, 'pull-request-closed-without-merge');
});

test('只对响应中实际出现且不匹配的绑定值报告冲突', () => {
  assert.equal(classify(pull({ base: { repo: { full_name: 'other/repo' }, ref: binding.baseBranch } })).reason,
    'base-repository-mismatch');
  assert.equal(classify(pull({ body: 'other workflow' })).reason, 'workflow-marker-mismatch');
  assert.equal(classify(pull({ number: 43 })).reason, 'pull-request-number-mismatch');
});
