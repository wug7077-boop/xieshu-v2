import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openProjectStore } from '../src/control/project-store.mjs';
import { test } from 'node:test';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';
import { createDefaultOrchestrator, createGitHubDeliveryAdapter, singlePrDeliveryFlow } from '../src/control/orchestrator/index.mjs';

const repository = 'demo/fixture';
const sha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const mergeSha = 'c'.repeat(40);

for (const result of [undefined, null, {}, { status: 'unknown' }]) {
  test('invalid step result ends the run without unlocking downstream actions: ' + JSON.stringify(result), async t => {
    const store = openOrchestratorStore(':memory:');
    t.after(() => store.close());
    const actions = [];
    const flow = {
      type: 'receipt-test', version: 1,
      initialPlan: () => ({ steps: [
        { stepId: 'verify', label: '核对' },
        { stepId: 'publish', label: '发布', dependsOn: ['verify'] },
      ] }),
      executeStep(step, run) {
        actions.push(step.stepId);
        store.acquireLock('worktree:/fixture', run.runId);
        return result;
      },
      onTransition: () => ({}),
    };
    const scheduler = createDefaultOrchestrator({ store, extraFlows: [flow] });
    const { runId } = scheduler.startRun({ flowType: flow.type, repository });
    for (let i = 0; i < 3; i++) await scheduler.tick();
    assert.deepEqual(actions, ['verify']);
    assert.equal(store.getRun(runId).status, 'failed');
    assert.equal(store.getRun(runId).error.code, 'invalid-step-result');
    assert.equal(store.getStep(runId, 'verify').status, 'failed');
    assert.equal(store.listLocks().length, 0);
    assert.deepEqual(store.runTreeView(runId).events.filter(e => ['step.completed', 'run.failed'].includes(e.eventType))
      .map(e => e.eventType), ['run.failed']);
  });
}

{
  const args = ['bin/xieshu.mjs', 'daemon'];
  test(args.join(' ') + ' loads managed adapters and closes cleanly', { timeout: 30_000 }, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-entry-'));
    const filename = path.join(dir, 'registry.sqlite');
    const registry = openProjectStore(filename);
    const store = registry.orchestrator;
    const { runId } = createDefaultOrchestrator({ store }).startRun({
      repository, flowType: 'single-pr-delivery', input: { issue: 7 },
    });
    const server = spawn(process.execPath, [...args, '--port', '0'], {
      env: { HOME: dir, PATH: process.env.PATH, XIESHU_PROJECT_STATE: filename,
        XIESHU_COMMUNICATION_HOME: path.join(dir, 'access'), ORCA_CLI_COMMAND: path.join(dir, 'no-orca') },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = once(server, 'exit');
    t.after(async () => {
      server.kill('SIGTERM');
      const [code] = await exited;
      registry.close();
      await rm(dir, {recursive: true, force: true});
      assert.equal(code, 0);
    });
    const [ready] = await Promise.race([once(server.stdout, 'data'), exited.then(() => assert.fail('daemon exited'))]);
    assert.match(JSON.parse(ready).url, /^http:\/\/127\.0\.0\.1:/);
    for (let i = 0; i < 100 && store.getRun(runId).status !== 'failed'; i++) await delay(50);
    assert.equal(store.getStep(runId, 'opening').error?.code, 'project-not-active');
  });
}

test('退役切片参数不能降级为普通工单', () => {
  for (const args of [['--slices'], ['--publish-slices'], ['--coordinate'], ['--issue','17','--slices','plan.json']]) {
    const result = spawnSync(process.execPath, ['bin/run-task.mjs', ...args], {
      encoding: 'utf8', env: { XIESHU_REPOSITORY: 'test/repo', XIESHU_COMMUNICATION_API: 'http://127.0.0.1:1' },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /用法：npm run task|工单只接受/);
  }
});

const target = { repository, pr: 7, sha, baseBranch: 'main', baseSha, ciRunId: 91, ciAttempt: 1, expectedAttempt: 2,
  approval: { action: 'approve', repository, pr: 7, sha, decisionId: 'fixture' } };

for (const [stepId, action] of [['rechecking', 'triggerRerun'], ['merging', 'mergePullRequest']]) {
  test(stepId + ' retries a failed preflight, persists the key before sending and only reads back afterwards', async t => {
    const store = openOrchestratorStore(':memory:');
    t.after(() => store.close());
    const run = createDefaultOrchestrator({ store }).startRun({ flowType: singlePrDeliveryFlow.type, repository });
    const step = () => store.getStep(run.runId, stepId);
    let reads = 0, writes = 0;
    const github = createGitHubDeliveryAdapter({ client: {
      async readBaseSha() {
        if (++reads === 1) throw new Error('base unavailable');
        return baseSha;
      },
      async [action]() {
        assert.ok(step().pendingOpKey);
        writes++;
        throw new Error('lost response');
      },
      readChecks: async query => ({ ...query, runId: 91, attempt: 2 }),
      getPullRequest: async () => ({ pr: 7, head: sha, merged: true, mergeSha }),
    } });
    const execute = () => singlePrDeliveryFlow.executeStep(step(), { ...run, context: target },
      { store, github, withPool: (_, work) => work() });
    await assert.rejects(execute(), /base unavailable/);
    assert.equal(step().pendingOpKey, null);
    await assert.rejects(execute(), /lost response/);
    const result = await execute();
    assert.equal(result.status, stepId === 'rechecking' ? 'wait' : 'completed');
    if (stepId === 'rechecking') assert.equal(result.pendingOpMeta.triggered, true);
    assert.deepEqual({ reads, writes }, { reads: 2, writes: 1 });
  });
}

for (const action of ['triggerRerun', 'mergePullRequest']) {
  test(action + ' reconciles a lost response without sending again during readback lag', async () => {
    let writes = 0;
    let visible = false;
    const github = createGitHubDeliveryAdapter({ client: {
      readBaseSha: async () => baseSha,
      readChecks: async query => ({ ...query, runId: 91, attempt: visible ? 2 : 1 }),
      getPullRequest: async () => ({ pr: 7, head: sha, merged: visible, state: visible ? 'closed' : 'open', mergeSha }),
      async [action]() { writes++; throw new Error('lost response'); },
    } });
    await assert.rejects(github[action](target), /lost response/);
    const retry = () => github[action]({ ...target, pendingOpKey: 'original' });
    await assert.rejects(retry(), { retryable: true });
    visible = true;
    assert.equal((await retry()).reconciled, true);
    assert.equal(writes, 1);
  });
}

test('rerun readback and polling require the original Actions run and exact next attempt', async () => {
  for (const mismatch of [{ runId: 999 }, { attempt: 3 }, { head: baseSha }, { pr: 9 }, { repository: 'other/repo' }]) {
    const github = createGitHubDeliveryAdapter({ client: {
      readBaseSha: async () => baseSha,
      readChecks: async () => ({ status: 'passed', runId: 91, attempt: 2, ...mismatch }),
    } });
    await assert.rejects(github.triggerRerun({ ...target, pendingOpKey: 'rerun' }), { retryable: false });
    await assert.rejects(github.readChecks({ ...target, runId: 91, attempt: 2, baseSha }), { retryable: false });
  }
});

test('merge readback requires the approved PR and full head SHA, not just a merge SHA', async () => {
  for (const mismatch of [{ head: baseSha }, { pr: 9 }, { repository: 'other/repo' }, { head: undefined }]) {
    const github = createGitHubDeliveryAdapter({ client: {
      getPullRequest: async () => ({ merged: true, pr: 7, head: sha, mergeSha, ...mismatch }),
    } });
    await assert.rejects(github.mergePullRequest({ ...target, pendingOpKey: 'merge' }),
      { retryable: mismatch.head === undefined && 'head' in mismatch });
  }
});
