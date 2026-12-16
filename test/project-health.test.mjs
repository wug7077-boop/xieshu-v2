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

test('accessCheck allows GitHub merge_queue branch rules while still blocking required_linear_history', async () => {
  const baseSha = 'a'.repeat(40);
  const workflowBlob = 'b'.repeat(40);
  const workflowText = 'name: ci\non: [pull_request]\njobs:\n  checks:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n';
  const profile = {
    repository: 'example/merge-queue-repo',
    baseBranch: 'main',
    workflow: 'ci.yml',
    job: 'checks',
    allowedPaths: ['src'],
  };
  const registered = {
    profile,
    state: 'active',
    repositoryId: 42,
    workflowBlob,
  };
  let rules = [{type: 'merge_queue'}];
  let protection = {required_status_checks: {contexts: ['checks']}};
  const request = async (_repo, endpoint) => {
    if (endpoint === '') {
      return {id: 42, full_name: profile.repository, archived: false, disabled: false,
        allow_merge_commit: true, permissions: {push: true}};
    }
    if (endpoint === 'git/ref/heads/main') return {object: {sha: baseSha}};
    if (endpoint === 'contents/.github/workflows/ci.yml?ref=' + baseSha) {
      return {sha: workflowBlob, content: Buffer.from(workflowText).toString('base64'), encoding: 'base64'};
    }
    if (endpoint === 'actions/workflows/ci.yml') {
      return {state: 'active', path: '.github/workflows/ci.yml'};
    }
    if (endpoint === 'issues?state=open&per_page=1' || endpoint === 'pulls?state=open&per_page=1') return [];
    if (endpoint === 'actions/runs?per_page=1' || endpoint.startsWith('actions/workflows/ci.yml/runs')) return {workflow_runs: []};
    if (endpoint === 'branches/main') return {name: 'main', protected: true};
    if (endpoint === 'rules/branches/main') return rules;
    if (endpoint === 'branches/main/protection') return protection;
    throw new Error('unexpected endpoint: ' + endpoint);
  };
  const inspect = () => projectHealth(registered, {
    request,
    address: 'fixture:7233',
    findOrca: async () => ({id: 'repo-1', path: '/tmp/repo'}),
    inspectTemporal: async () => ({name: 'Temporal', status: 'pass', detail: 'ok'}),
    inspectSender: async () => ({name: '4330 唤醒发件身份', status: 'pass', detail: 'ready'}),
  });

  // merge_queue alone MUST pass and record mergeQueue: true in evidence
  const withQueue = await inspect();
  const accessQueue = withQueue.checks.find(check => check.name === 'GitHub 访问');
  assert.equal(accessQueue.status, 'pass');
  assert.deepEqual(accessQueue.evidence.rules, ['merge_queue']);
  assert.equal(accessQueue.evidence.mergeQueue, true);

  // required_linear_history (even alongside merge_queue) MUST remain blocked
  rules = [{type: 'merge_queue'}, {type: 'required_linear_history'}];
  const withLinear = await inspect();
  const accessLinear = withLinear.checks.find(check => check.name === 'GitHub 访问');
  assert.equal(accessLinear.status, 'blocked');
  assert.match(accessLinear.detail, /线性历史/);
  assert.doesNotMatch(accessLinear.detail, /合并队列/);

  // Branch protection required_linear_history.enabled also stays blocked
  rules = [{type: 'merge_queue'}];
  protection = {required_linear_history: {enabled: true}};
  const withProtectionLinear = await inspect();
  assert.equal(withProtectionLinear.checks.find(check => check.name === 'GitHub 访问').status, 'blocked');
});
