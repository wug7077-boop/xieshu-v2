import test from 'node:test';
import assert from 'node:assert/strict';
import { compareScenarios, projectScenario, slicePrExternalEvidence, slicePrSourceEvent } from '@xieshu-v2/experiment-trace';
import { projectLayerTrace } from '@xieshu-v2/experiment-trace/layers';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';

test('早期基准实际拒绝发布入口，参与首处分叉并保留 CLI 证据范围', () => {
  const baseline = {scenario: 'slice-pr-split', history: null, slicePrDelivery: {
    report: {status: 'unsupported', mode: 'split', repository: 'example/fixture', sourceWorkflowId: 'parallel-slices-trial',
      sourceRunId: null, source: {status: 'unsupported', slices: []}},
    transport: [], cli: [{step: 'publish', exitCode: 1, worker: 'publish', observedError: '/private/config'}],
    collectionHistory: null, children: [],
  }};
  const prior = projectScenario(baseline);
  const trace = withExperimentStatus(projectLayerTrace(baseline));
  assert.equal(trace.coverage, 'cli');
  assert.equal(trace.display[0].status, '未支持');
  assert.equal(trace.rows[0].eventId, 'cli-1');
  assert.deepEqual(slicePrExternalEvidence(baseline.slicePrDelivery, 'cli-1'),
    {source: 'cli', ordinal: 1, step: 'publish', worker: 'publish', exitCode: 1});
  const candidate = {...prior, phase: 'merged', evidenceSource: 'slice-pr-history', verdict: 'passed',
    historyStatus: 'available', stateStatus: 'available', steps: [{...prior.steps[0], outcome: 'registered'}]};
  assert.equal(compareScenarios(prior, candidate).firstDifference.index, 0);
  assert.equal(compareScenarios({...prior, evidenceSource: undefined}, candidate).status, 'incomparable');
  baseline.slicePrDelivery.transport.push({action: 'create-pr'});
  assert.throws(() => projectScenario(baseline), /S14 切片 PR 证据不符/);
});

test('同一个事件编号只能回读指定的交付子 Run 或归集 Run', () => {
  const event = (id, value) => ({eventId: id, value});
  const source = {
    collectionHistory: {events: [event('1', 'collection')]},
    report: {deliveries: [{workflowId: 'release-A', runId: 'a'}, {workflowId: 'release-B', runId: 'b'}]},
    children: [
      {workflowId: 'release-A', runId: 'not-a', history: {events: [event('1', 'wrong run')]}},
      {workflowId: 'release-B', runId: 'b', history: {events: [event('1', 'B')]}},
      {workflowId: 'release-A', runId: 'a', history: {events: [event('1', 'A')]}},
    ],
  };
  assert.equal(slicePrSourceEvent(source, 'child-1-1').value, 'A');
  assert.equal(slicePrSourceEvent(source, 'child-2-1').value, 'B');
  assert.equal(slicePrSourceEvent(source, 'collection-1').value, 'collection');
  assert.equal(slicePrSourceEvent(source, 'child-1-2'), undefined);
});
