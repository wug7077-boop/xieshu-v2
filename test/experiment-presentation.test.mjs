import assert from 'node:assert/strict';
import test from 'node:test';
import ExperimentRecords from '../packages/experiment-records/src/index.mjs';
import { withExperimentStatus } from '../packages/experiment-records/src/experiment-presentation.mjs';

test('固定试验按行展示执行状态、业务结果和恢复观察，各自保留原证据', () => {
  const a = 'a'.repeat(40);
  const b = 'b'.repeat(40);
  const rows = [
    { stage: 'workflow-task-scheduled' },
    { stage: 'workflow-task-started' },
    { stage: 'activity-readCandidate-completed', output: { candidatePresent: false } },
    { stage: 'activity-readCandidate-completed', output: { candidateSha: a } },
    { stage: 'activity-publishCandidate-completed', input: { candidateSha: a }, output: { returnedSha: a, pr: 4 } },
    { stage: 'activity-inspectCandidate-completed', input: { candidateSha: a }, output: { headSha: a, ciStatus: 'passed' } },
    { stage: 'activity-inspectCandidate-completed', input: { candidateSha: a }, output: { headSha: b, ciStatus: 'passed' } },
    { stage: 'activity-sendFeedback-failed', eventId: '13', output: { sendCount: 1, acknowledgement: 'lost' } },
    { stage: 'activity-sendFeedback-completed', output: { receiptPresent: true } },
    { stage: 'activity-mergeCandidate-completed', output: { mergeSha: a } },
    { stage: 'workflow-execution-update-completed', output: { success: false } },
    { stage: 'workflow-completed', output: { phase: 'reconciliation-required' } },
    { stage: 'recovery-reconciliation', relatedEventIds: ['13'], output: { intentState: 'pending' } },
    { stage: 'recovery-reconciliation', relatedEventIds: ['13'], output: { intentState: 'complete', messageIdMatched: true } },
    { stage: 'unknown', output: { secret: 'sensitive' } },
  ];
  const original = structuredClone(rows);
  const result = withExperimentStatus({ coverage: 'history', rows });
  assert.deepEqual(result.rows, original);
  assert.deepEqual(result.display.map(item => item.status), [
    '已调度', '执行中', '等待中', '已取得', '已发布', '已通过', '需核对', '已失败',
    '已收到回执', '已收到回执', '已失败', '需核对', '需核对', '已完成', '已记录',
  ]);
  assert.deepEqual(result.display[7], { status: '已失败', icon: '×', tone: 'danger' });
  for (const item of result.display) assert.deepEqual(Object.keys(item).sort(), ['icon', 'status', 'tone']);
});

test('三种来源均通过 layers 返回同序状态，旧摘要缺少结果时仅标记已记录', async () => {
  const projections = {
    live: { captureFile: 'fixture.json' },
    archived: { layerTrace: { coverage: 'history', rows: [{ eventId: '7', stage: 'timer-fired' }] } },
    legacy: { phase: 'merged', steps: [
      { stage: 'ci-check', outcome: 'ci-failed' }, { stage: 'workflow', outcome: 'workflow-completed' },
      { stage: 'feedback-delivery', outcome: 'unknown' }, { stage: 'merge', outcome: 'merged' },
      { stage: 'merge', outcome: 'merged', mergeSha: 'b'.repeat(40) },
    ] },
  };
  const service = {
    read: async () => ({ source: 'local', manifest: { sides: { candidate: { scenarios: projections } } } }),
    catalog: { capture: async () => ({ history: { events: [
      { eventId: '1', eventType: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED' },
    ] } }) },
  };
  const layers = (scenario) => ExperimentRecords.prototype.layers.call(service, 'run', 'candidate', scenario);
  const results = await Promise.all(Object.keys(projections).map(layers));
  assert.deepEqual(results.map(trace => trace.source), ['capture', 'recorded-trace', 'manifest-steps']);
  assert.deepEqual(results.map(trace => trace.display.map(item => item.status)), [
    ['已调度'], ['已触发'], ['已失败', '已合并', '已记录', '已返回', '已收到回执'],
  ]);
});
