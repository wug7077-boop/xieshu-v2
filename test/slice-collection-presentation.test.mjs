import test from 'node:test';
import assert from 'node:assert/strict';
import { compareScenarios, projectScenario, sliceCollectionEvidence } from '@xieshu-v2/experiment-trace';
import { projectLayerTrace } from '@xieshu-v2/experiment-trace/layers';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';

test('双切片场景以实际基准 CLI 的拒绝作为首步对照，并能回读该调用', () => {
  const baseline = {scenario: 'parallel-slice-collection', history: null, sliceCollection: {
    report: {status: 'unsupported', repository: 'example/fixture', workflowId: 'trial', executions: []},
    transport: [], cli: [{step: 'first', exitCode: 1, worker: 'first', observedError: '/private/config'}],
  }};
  const prior = projectScenario(baseline);
  const trace = withExperimentStatus(projectLayerTrace(baseline));
  assert.equal(trace.coverage, 'cli');
  assert.equal(trace.display[0].status, '未支持');
  assert.equal(trace.rows[0].eventId, 'cli-1');
  assert.deepEqual(sliceCollectionEvidence(baseline.sliceCollection, 'cli-1'),
    {source: 'cli', ordinal: 1, step: 'first', exitCode: 1, worker: 'first'});
  assert.equal(sliceCollectionEvidence(baseline.sliceCollection, '1'), null);
  const candidate = {...prior, phase: 'ready-for-integration', evidenceSource: 'slice-history', verdict: 'passed',
    historyStatus: 'available', stateStatus: 'available', steps: [{...prior.steps[0], outcome: 'registered'}]};
  assert.equal(compareScenarios(prior, candidate).firstDifference.index, 0);
  assert.equal(compareScenarios({...prior, evidenceSource: undefined}, candidate).status, 'incomparable');
  baseline.sliceCollection.transport.push({action: 'launch'});
  assert.throws(() => projectScenario(baseline), /S13 双切片证据不符/);
});
