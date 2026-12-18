import test from 'node:test';
import assert from 'node:assert/strict';
import { combineDeliverySources } from '../packages/experiment-records/src/delivery-sources.mjs';

const olderRun = '11111111-1111-4111-8111-111111111111';
const currentRun = '22222222-2222-4222-8222-222222222222';

function record(runId, evidenceSource, phase) {
  return {
    workflowId: 'task-1',
    runId,
    evidenceSource,
    phase,
    timeline: [{ key: phase, source: evidenceSource }],
  };
}

test('在途执行覆盖旧归档作为任务默认入口，显式 Run ID 保持事件链接稳定', async () => {
  const archived = record(olderRun, 'history', 'merged');
  const live = record(currentRun, 'live', 'awaiting-approval');
  const archive = {
    list: async () => [{ workflowId: 'task-1', runId: olderRun }],
    read: async () => archived,
    event: async (_id, key) => ({ runId: olderRun, key, source: 'history' }),
  };
  const running = {
    list: async () => [{ workflowId: 'task-1', runId: currentRun }],
    read: async (_id, runId) => {
      if (runId !== undefined) assert.equal(runId, currentRun);
      return live;
    },
    event: async (_id, key, runId) => ({ runId, key, source: 'live' }),
  };
  const deliveries = combineDeliverySources(archive, running);

  assert.deepEqual(await deliveries.list(), [{ workflowId: 'task-1', runId: currentRun }]);
  assert.equal((await deliveries.read('task-1')).phase, 'awaiting-approval');
  assert.deepEqual(await deliveries.read('task-1', olderRun), archived);
  assert.deepEqual(await deliveries.event('task-1', 'merged', olderRun), {
    runId: olderRun,
    key: 'merged',
    source: 'history',
  });
  assert.deepEqual(await deliveries.event('task-1', 'awaiting-approval', currentRun), {
    runId: currentRun,
    key: 'awaiting-approval',
    source: 'live',
  });
});

test('同一 Workflow 与 Run 的已签收证据优先，并且列表去重', async () => {
  const archived = record(currentRun, 'history', 'merged');
  const archive = {
    list: async () => [{ workflowId: 'task-1', runId: currentRun }],
    read: async () => archived,
    event: async () => ({ source: 'history' }),
  };
  const running = {
    list: async () => [{ workflowId: 'task-1', runId: currentRun }],
    read: async () => record(currentRun, 'live', 'merged'),
    event: async () => ({ source: 'live' }),
  };
  const deliveries = combineDeliverySources(archive, running);

  assert.equal((await deliveries.list()).length, 1);
  assert.equal((await deliveries.read('task-1', currentRun)).evidenceSource, 'history');
  assert.deepEqual(await deliveries.event('task-1', '1', currentRun), { source: 'history' });
});

test('实时数据源离线时签收记录仍可读并报告状态', async () => {
  const archived = record(olderRun, 'history', 'merged');
  const archive = {
    list: async () => [{ workflowId: 'task-1', runId: olderRun }],
    read: async () => archived,
    event: async () => ({ source: 'history' }),
  };
  const running = {
    list: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
    read: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
    event: async () => { throw Object.assign(new Error('Orchestrator unavailable'), { status: 503 }); },
  };
  const deliveries = combineDeliverySources(archive, running);

  assert.deepEqual(await deliveries.list(), [{ workflowId: 'task-1', runId: olderRun }]);
  const status = await deliveries.listWithStatus();
  assert.deepEqual(status.deliveries, [{ workflowId: 'task-1', runId: olderRun }]);
  assert.equal(status.liveStatus.status, 'offline');
  assert.ok(status.liveStatus.message);
  assert.deepEqual(await deliveries.read('task-1'), archived);
});

test('签收机只有索引时仍可从同一 Run 回看完整轨迹及未列为重点的事件', async () => {
  const index = {
    workflowId: 'task-1', runId: olderRun, evidenceSource: 'index', repository: 'org/repo',
    pr: 'https://github.com/org/repo/pull/4', candidateSha: 'a'.repeat(40), mergeSha: 'b'.repeat(40),
    eventCount: 2, events: [{ eventId: 1 }], timeline: [{ key: '1', source: 'index' }],
  };
  const archive = {
    list: async () => [index],
    read: async () => index,
    event: async () => { throw Object.assign(new Error('不在签收摘要中'), {status: 404}); },
  };
  const live = {
    list: async () => [{ workflowId: 'task-1', runId: olderRun, repository: index.repository, issue: 78 }],
    read: async () => ({ ...index, issue: 78, evidenceSource: 'live', phase: 'merged',
      timeline: ['1', '2'].map(key => ({ key, source: 'live', time: null })),
    }),
    event: async (id, key, runId) => ({ id, key, runId }),
  };
  const catalog = combineDeliverySources(archive, live);
  assert.equal((await catalog.list())[0].issue, 78);
  const detail = await catalog.read('task-1', olderRun);
  assert.equal(detail.issue, 78);
  assert.deepEqual(detail.timeline.map(row => [row.key, row.highlighted]), [['1', true], ['2', false]]);
  assert.deepEqual(await catalog.event('task-1', '2', olderRun), {id: 'task-1', key: '2', runId: olderRun});
});
