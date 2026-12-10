import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateManagedWrite, mergeGuardFloor } from '../src/domain/guard-floor.mjs';
import { bindWorktreeScope, bindPathPolicy, evaluateCommitPaths, matchesPathPolicyBinding, mergePathPolicyFloor } from '../src/domain/path-policy.mjs';
import { validStoredPathFloor } from '../src/domain/project.mjs';

const violation = {status: 422, code: 'guard-floor-violation'};
const platform = {deny: ['hooks'], allow: ['a', 'b', 'c']};
const project = {deny: ['secrets'], allow: ['b', 'c', 'd']};

test('合并独立下界，容器仅可收紧且严格白名单必须非空', () => {
  const merge = container => mergeGuardFloor({platform, project, container});
  assert.deepEqual(merge().deny, ['hooks', 'secrets']);
  assert.deepEqual(merge().allow, ['b', 'c']);
  assert.deepEqual(merge({deny: ['private', 'secrets', 'hooks'], allow: ['b']}).allow, ['b']);
  for (const container of [{deny: ['hooks']}, {allow: ['d']}, {allow: []}]) assert.throws(() => merge(container), violation);
  assert.throws(() => mergeGuardFloor({platform, project: {allow: ['other']}}), violation);
  assert.throws(() => merge({allow: ['b'], deny: ['hooks', 'secrets', 'b']}), violation);
  for (const node of ['delivery-verification', 'block-direct-push', 'pretool-r1-r4', 'path-policy']) {
    assert.throws(() => merge({nodes: {[node]: false}}), violation);
  }
  assert.deepEqual(mergeGuardFloor({role: 'clarification', stage: 'commit'}).mandatoryNodes, ['clarification-scope']);
});

test('受管固定策略缺失或损坏拒绝写，未受管与完整旧策略保留语义', () => {
  const repository = 'acme/demo', taskId = 'one';
  const policy = bindWorktreeScope(repository, taskId);
  const input = {managed: true, repository, taskId, policy, expectedDigest: policy.digest};
  assert.equal(evaluateManagedWrite(input).status, 'allowed');
  for (const fields of [{policy: null}, {expectedDigest: 'bad'}, {policy: {...policy, rules: null}}]) {
    assert.equal(evaluateManagedWrite({...input, ...fields}).status, 'blocked');
  }
  assert.equal(evaluateManagedWrite({managed: false}).status, 'unmanaged');
  const tight = bindPathPolicy(repository, taskId, {rules: [], exceptions: [], floor: {deny: ['secret/'], allow: ['a', 'b']}});
  assert.deepEqual(evaluateCommitPaths(['a', 'secret/key', 'c'], tight).outside, ['secret/key', 'c']);
  assert.equal(evaluateManagedWrite({...input, policy: tight, expectedDigest: tight.digest}).status, 'allowed');
});

test('Floor intersections pick the narrower scope and reject fully denied scopes', () => {
  const platform = {allow: ['src/', 'README.md', 'docs/index.md'], deny: ['src/private/']};
  const project = {allow: ['src/foo/', 'docs/', 'README.md', 'unrelated/'], deny: ['src/foo/generated/']};
  const merged = mergeGuardFloor({platform, project});
  assert.deepEqual(merged.allow, ['README.md', 'docs/index.md', 'src/foo/']);
  assert.deepEqual(mergeGuardFloor({platform, project, container: {allow: ['src/foo/test/']}}).allow, ['src/foo/test/']);
  assert.throws(() => mergeGuardFloor({platform, project, container: {allow: ['src/']}}), violation);
  assert.throws(() => mergePathPolicyFloor({allow: ['src//']}), violation);
  const floor = {allow: merged.allow, deny: [...merged.deny, 'src/foo']};
  const policy = bindWorktreeScope('acme/demo', 'task', ['src/', 'docs/'], floor);
  assert.deepEqual(policy.allowlist, ['docs/index.md', 'src/foo/']);
  assert.equal(validStoredPathFloor(policy), true);
  assert.ok(matchesPathPolicyBinding(policy, 'acme/demo', 'task', policy.digest));
  assert.equal(validStoredPathFloor({...policy, allowlist: ['src/']}), false);
  assert.deepEqual(evaluateCommitPaths(['src/foo', 'src/foo/ok.mjs', 'src/foo/generated/one.mjs'], policy).outside,
    ['src/foo', 'src/foo/generated/one.mjs']);
  assert.throws(() => bindWorktreeScope('acme/demo', 'task', ['src/foo/generated/'], floor), violation);
  assert.throws(() => mergePathPolicyFloor({allow: ['src/foo/'], deny: ['src/']}), violation);
});
