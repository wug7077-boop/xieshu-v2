import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHandler } from '../packages/experiment-workbench/src/http.mjs';

const runId = '22222222-2222-4222-8222-222222222222';

async function serve(t, deliveries) {
  const server = createServer((req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    return createHandler({ deliveries }, origin)(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  return `http://127.0.0.1:${port}/xieshu/experiments/api/deliveries`;
}

test('真实任务列表提供实时数据源状态，旧 API 保持数组', async (t) => {
  const deliveries = {
    list: async () => [{ workflowId: 'task-1', runId }],
    listWithStatus: async () => ({
      deliveries: [{ workflowId: 'task-1', runId }],
      liveStatus: { status: 'available' },
    }),
    read: async () => ({ workflowId: 'task-1', runId }),
    event: async () => ({ runId }),
  };
  const url = await serve(t, deliveries);

  const legacy = await fetch(url);
  assert.equal(legacy.status, 200);
  assert.deepEqual(await legacy.json(), [{ workflowId: 'task-1', runId }]);
  const status = await fetch(url + '?withStatus=1');
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), {
    deliveries: [{ workflowId: 'task-1', runId }],
    liveStatus: { status: 'available' },
  });
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('详情与事件路由把显式 Run ID 交给只读记录服务', async (t) => {
  const calls = [];
  const deliveries = {
    list: async () => [],
    read: async (...args) => { calls.push(['read', ...args]); return { runId: args[1] }; },
    event: async (...args) => { calls.push(['event', ...args]); return { runId: args[2] }; },
  };
  const url = await serve(t, deliveries);

  assert.deepEqual(await (await fetch(url + '/task-1?runId=' + runId)).json(), { runId });
  assert.deepEqual(await (await fetch(url + '/task-1/events/7?runId=' + runId)).json(), { runId });
  assert.deepEqual(calls, [
    ['read', 'task-1', runId],
    ['event', 'task-1', '7', runId],
  ]);
});

test('数据源不可用时保留 503 状态', async (t) => {
  const deliveries = {
    list: async () => [],
    listWithStatus: async () => { throw Object.assign(new Error('Temporal unavailable'), { status: 503 }); },
    read: async () => { throw Object.assign(new Error('Temporal unavailable'), { status: 503 }); },
    event: async () => { throw Object.assign(new Error('Temporal unavailable'), { status: 503 }); },
  };
  const url = await serve(t, deliveries);
  assert.equal((await fetch(url + '?withStatus=1')).status, 503);
  assert.equal((await fetch(url + '/task-1?runId=' + runId)).status, 503);
});
