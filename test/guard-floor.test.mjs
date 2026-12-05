import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateManagedWrite, mergeGuardFloor } from '../src/domain/guard-floor.mjs';
import { bindWorktreeScope, bindPathPolicy, evaluateCommitPaths } from '../src/domain/path-policy.mjs';
import { prepareFlowPluginState } from '../src/control/flow-plugins.mjs';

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
  assert.throws(() => prepareFlowPluginState('delivery-verification', false, {repository: 'acme/demo'}), violation);
  assert.throws(() => prepareFlowPluginState('agent-pretool-guard', false, {repository: 'acme/demo', containerId: 'a'}), violation);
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
