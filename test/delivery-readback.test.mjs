// 门禁管理读取单个 Run：区分 API 可读状态与实际执行状态，签收记录不伪造绑定。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryReadback } from '../packages/precommit-workbench/src/delivery-readback.mjs';

const repository = 'example/intake-trial';
const workflowId = 'issue-17-00991b7f496b1733b7c072a0';
const runId = '01a212c1-1ea1-7217-885d-0e341158345e';
const binding = {branch: 'xieshu/issue-17', workspaceFingerprint: '0123456789ab',
  workspaceIdentity: 'wt2:local:should-not-leak'};
const gateEvidence = {blocks: [], scopeRejections: [], publication: null, ci: null, approval: null, merge: null};

function readback(row) {
  const records = {read: async () => row};
  const service = deliveryReadback(() => records, message => {
    throw Object.assign(new Error(message), {status: 400});
  });
  return service.run(repository, workflowId, runId);
}

test('在线 Run 分开返回 API 状态与实际执行状态，绑定只给分支与指纹', async () => {
  const result = await readback({repository, workflowId, runId, issue: 17, evidenceSource: 'live',
    gateEvidence, candidateSha: 'a'.repeat(40), pr: 'https://github.com/example/intake-trial/pull/37',
    status: 'RUNNING', phase: 'checking-ci', binding});
  assert.equal(result.status, 'available');
  assert.equal(result.executionStatus, 'RUNNING');
  assert.equal(result.phase, 'checking-ci');
  assert.deepEqual(result.binding, {branch: binding.branch, workspaceFingerprint: binding.workspaceFingerprint});
  assert.equal(JSON.stringify(result).includes('should-not-leak'), false);
});

test('签收记录没有执行状态时按最后一条带阶段的事件取阶段', async () => {
  const result = await readback({repository, workflowId, runId, issue: 61, evidenceSource: 'index', gateEvidence,
    candidateSha: 'b'.repeat(40), pr: null, binding,
    events: [{eventId: 12, phase: 'publishing'}, {eventId: 24, phase: 'merged'}, {eventId: 25}]});
  assert.equal(result.status, 'available');
  assert.equal(result.phase, 'merged');
  assert.equal(result.executionStatus, null);
  assert.deepEqual(result.binding, {branch: binding.branch, workspaceFingerprint: binding.workspaceFingerprint});
});

test('缺少候选证据或不属于此项目的 Run 返回缺失，不返回半份结果', async () => {
  const missing = await readback({repository, workflowId, runId, evidenceSource: 'live', gateEvidence: null});
  assert.equal(missing.status, 'missing');
  assert.equal(missing.gateEvidence, undefined);
  const foreign = await readback({repository: 'example/other', workflowId, runId, evidenceSource: 'live', gateEvidence});
  assert.equal(foreign.status, 'missing');
  const otherRun = await readback({repository, workflowId, runId: '01a212c2-6768-7697-ad98-ff64a281dca5',
    evidenceSource: 'live', gateEvidence});
  assert.equal(otherRun.status, 'missing');
});

test('记录服务不可用时如实说明，不把读取失败当成通过', async () => {
  const service = deliveryReadback(() => undefined, () => {});
  const result = await service.run(repository, workflowId, runId);
  assert.equal(result.status, 'unavailable');
  assert.match(result.reason, /未装配/);
  const failing = deliveryReadback(() => ({read: async () => {
    throw Object.assign(new Error('timeout'), {status: 503});
  }}), () => {});
  const offline = await failing.run(repository, workflowId, runId);
  assert.equal(offline.status, 'unavailable');
  assert.match(offline.reason, /Temporal/);
});
