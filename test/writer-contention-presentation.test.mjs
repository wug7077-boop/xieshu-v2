import test from 'node:test';
import assert from 'node:assert/strict';
import {compareScenarios, projectScenario, writerEvidence} from '../packages/experiment-trace/index.mjs';
import {projectLayerTrace} from '../packages/experiment-trace/layers.mjs';

const scenario = 'writer-contention';
function baseline() {
  const report = {repository: 'example/trial', status: 'unsupported',
    resources: {left: 'tree-left', right: 'tree-right'}, probeStep: 'independent-left'};
  return {scenario, writerContention: {report, ledger: [], transport: [],
    cli: ['right','left'].map(side => ({step: 'independent-' + side, action: 'start',
      workspaceIdentity: 'tree-' + side, exitCode: 1, stderr: 'private value'}))}};
}

test('旧版本的拒绝链接到实际 CLI 调用次序，资源序号和 Temporal 事件不能混用', () => {
  const capture = baseline();
  const previous = projectScenario(capture);
  const trace = projectLayerTrace(capture);
  const row = trace.rows[0];
  assert.equal(previous.historyStatus, 'not-applicable');
  assert.equal(row.eventId, 'cli-2');
  assert.deepEqual(row.sourceRefs, ['cli-1','cli-2']);
  const evidence = writerEvidence(capture.writerContention, row.eventId);
  assert.equal(evidence.workspaceIdentity, 'tree-left');
  assert.equal(evidence.step, 'independent-left');
  assert.equal(evidence.exitCode, 1);
  assert.ok(!JSON.stringify(evidence).includes('private'));
  for (const key of ['2', 'ledger-2', 'cli-0', 'cli-02', 'transport-1'])
    assert.equal(writerEvidence(capture.writerContention, key), null);
  const current = {...previous, evidenceSource: 'writer-ledger', phase: 'writer-transferred', verdict: 'passed',
    steps: [{stage: 'writer-independent', outcome: 'both-held', eventId: 'ledger-6'}]};
  assert.equal(compareScenarios(previous, current).firstDifference.index, 0);
});

test('入口未支持须在两棵树分别观察到拒绝且没有外部传输记录', () => {
  for (const alter of [
    c => { c.cli[0].exitCode = 0; },
    c => { c.cli = c.cli.slice(1); },
    c => { c.transport.push({action:'launch'}); },
    c => { c.report.status = 'passed'; },
  ]) {
    const capture = baseline();
    alter(capture.writerContention);
    assert.throws(() => projectScenario(capture), /S12 写入权证据不符/);
  }
});

test('同一序号按来源回读，原始字段只公开观测所需的证据', () => {
  const owner = {workflowId:'task-a', sliceId:'one', operationId:'a1', prompt:'private'};
  const capture = {cli:[{step:'restart-owner', exitCode:0, requester:owner, result:{eventId:1}}],
    transport:[{action:'launch', sessionId:'session', ...owner}],
    ledger:[{eventId:1, workspaceIdentity:'tree', repository:'example/trial', action:'acquire', status:'busy',
      reason:'worktree-held', requester:owner, holder:{...owner, workflowId:'task-b', workspaceIdentity:'wt2:alternate', scopeDigest:'private'}}]};
  const records = ['ledger-1','cli-1','transport-1'].map(key => writerEvidence(capture, key));
  assert.deepEqual(records.map(r => r.source), ['sqlite','cli','transport']);
  assert.equal(records[0].holder.workflowId, 'task-b');
  assert.equal(records[0].holder.workspaceIdentity, 'wt2:alternate');
  assert.equal(records[1].ledgerEventId, 1);
  assert.equal(records[2].sessionId, 'session');
  assert.ok(!JSON.stringify(records).includes('private'));
});
