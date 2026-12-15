import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspectOperations, projectHealth } from '../src/control/project-health.mjs';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'example/project-health';

test('projectHealth checks xieshu-daemon as non-blocking without any Temporal dependency', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const project = { profile: { repository, baseBranch: 'main' }, state: 'active', repositoryId: 17 };
  store.put(project);

  const probedApis = [];
  const report = await projectLifecycle(store, {
    readWriters: async () => [],
    request: async () => { throw new Error('offline'); },
    health: (row, options) => projectHealth(row, {
      ...options,
      daemonApi: 'http://127.0.0.1:4399',
      inspectDaemon: async api => {
        probedApis.push(api);
        return { name: 'xieshu-daemon', status: 'pass', detail: 'ok' };
      },
      findOrca: async () => ({ id: 'repo-1', path: '/tmp/repo' }),
      inspectSender: async () => ({ name: '4330 唤醒发件身份', status: 'pass', detail: 'ready' }),
    }),
  }).doctor(repository);

  assert.deepEqual(probedApis, ['http://127.0.0.1:4399']);
  assert.equal(report.project.health.checks.some(c => c.name === 'Temporal'), false);
  const daemonCheck = report.project.health.checks.find(c => c.name === 'xieshu-daemon');
  assert.equal(daemonCheck.status, 'pass');
  assert.equal(daemonCheck.blocking, false);
});

test('inspectOperations reads run completion directly from SQLite orchestrator store', async t => {
  const store = openProjectStore(':memory:');
  t.after(() => store.close());
  const run = store.orchestrator.createRun({
    runId: 'run-health-1',
    flowType: 'single-pr-delivery',
    repository,
    status: 'running',
    context: {},
    steps: [],
  });
  const op = { id: 'op-1', workflowId: run.runId, runId: run.runId, repository, type: 'issueTaskIntake', state: 'reserved' };

  const active = await inspectOperations([op], { store });
  assert.deepEqual(active.map(r => r.state), ['reserved']);

  store.orchestrator.updateRun(run.runId, { status: 'completed' });
  const done = await inspectOperations([op], { store });
  assert.deepEqual(done.map(r => r.state), ['done']);
});
