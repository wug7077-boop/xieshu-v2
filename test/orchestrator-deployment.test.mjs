import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDefaultOrchestrator } from '../src/control/orchestrator/index.mjs';
import { openOrchestratorStore } from '../src/control/store/orchestrator-store.mjs';

const repository = 'demo/fixture';
const targetSha = 'a'.repeat(40);
const previousSha = 'b'.repeat(40);
const otherSha = 'c'.repeat(40);
const smoke = { id: 'smoke', title: 'HTTP 200', status: 'pass', source: 'auto' };

function fixture(t, overrides, input = {}, filename = ':memory:') {
  let clock = Date.now();
  const deployer = {
    deploy: () => ({ ok: true, deployedSha: targetSha }),
    verify: () => ({ ok: true, items: [smoke] }),
    rollback: () => ({ ok: true, restoredSha: previousSha }),
    ...overrides,
  };
  const open = () => {
    const store = openOrchestratorStore(filename);
    const scheduler = createDefaultOrchestrator({ store, adapters: { deployer }, now: () => clock });
    return { store, scheduler };
  };
  let current = open();
  t.after(() => current.store.close());
  const { runId } = current.scheduler.startRun({
    flowType: 'deploy-verify', repository, input: { targetSha, ...input },
  });
  return {
    runId,
    get store() { return current.store; },
    restart() {
      current.store.close();
      current = open();
      current.scheduler.recoverInterruptedRuns();
    },
    async drive(count = 12) {
      for (let i = 0; i < count; i++) {
        await current.scheduler.tick();
        clock += 120_000;
      }
      return current.store.getRun(runId);
    },
    decide(action) {
      const [wait] = current.store.listOpenWaits({ runId, kind: 'approval' });
      current.scheduler.resolveWait(wait.waitId, { ...wait.binding, action, decisionId: 'operator' });
    },
  };
}

test('lost deployment and rollback replies survive SQLite reopen and delayed readback without resending', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'xieshu-deployment-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [], reads = [], checks = [];
  const send = action => ({ opKey, environment, targetSha }) => {
    const step = f.store.getStep(f.runId, action + '_staging');
    writes.push({ action, environment, targetSha, opKey, persisted: step.pendingOpKey });
    throw new Error('lost reply after applying ' + action);
  };
  const f = fixture(t, {
    deploy: send('deploy'), rollback: send('rollback'),
    readOperation(request) {
      reads.push(request);
      if (reads.length % 2) return null;
      const { opKey, action } = request;
      return action === 'deploy' ? { ok: true, opKey, deployedSha: targetSha } : { ok: true, opKey, restoredSha: previousSha };
    },
    verify({ targetSha: sha }) {
      checks.push(sha);
      return { ok: sha === previousSha, items: [smoke] };
    },
  }, { previousSha }, path.join(dir, 'orch.sqlite'));

  for (const [action, sha] of [['deploy', targetSha], ['rollback', previousSha]]) {
    await f.drive(1);
    const key = f.store.getStep(f.runId, action + '_staging').pendingOpKey;
    assert.ok(key);
    assert.deepEqual(writes.at(-1), { action, targetSha: sha, environment: 'staging', opKey: key, persisted: key });
    f.restart();
    await f.drive(1);
    assert.equal(f.store.getStep(f.runId, action + '_staging').pendingOpKey, key);
    f.restart();
    await f.drive(1);
    assert.equal(f.store.getStep(f.runId, action + '_staging').pendingOpKey, null);
    for (const request of reads.slice(-2)) {
      assert.equal(request.opKey, key);
      assert.equal(request.targetSha, sha);
      assert.equal(request.action, action);
      assert.equal(request.environment, 'staging');
      assert.equal(request.repository, repository);
      assert.equal(request.runId, f.runId);
    }
    if (action === 'deploy') await f.drive(1); // fail forward health check
  }
  assert.equal(writes.length, 2);
  assert.notEqual(writes[0].opKey, writes[1].opKey);
  assert.equal(reads.length, 4);
  assert.deepEqual(checks, [targetSha, previousSha]);
  assert.equal(f.store.getRun(f.runId).error.rolledBack, true);
  assert.deepEqual(f.store.latestArtifact(f.runId, 'verify_rollback_staging').payload.items, [smoke]);
  assert.equal(f.store.listLocks().length, 0);
});

test('a rollback already applied after rejection needs only its receipt and a healthy restored version', async t => {
  let owners = 0, writes = 0, checks = 0;
  const f = fixture(t, {
    readDeployment() { owners++; return { runId: f.runId, deployedSha: targetSha }; },
    rollback() { writes++; throw new Error('timeout'); },
    readOperation({ opKey }) { return { ok: true, opKey, restoredSha: previousSha }; },
    verify({ targetSha: sha }) {
      if (sha === previousSha && ++checks === 1) throw new Error('health temporarily unavailable');
      return { ok: true, items: [smoke] };
    },
  }, { previousSha, prodEnv: 'production' });
  await f.drive();
  f.decide('reject');
  assert.equal((await f.drive()).error.rolledBack, true);
  assert.deepEqual({ owners, writes, checks }, { owners: 1, writes: 1, checks: 2 });
});

test('a lost production reply cannot be confirmed by another operation or by replaying the deployment', async t => {
  for (const readOperation of [undefined, () => ({ ok: true, opKey: 'other', deployedSha: targetSha })]) {
    const writes = [];
    const f = fixture(t, {
      deploy({ environment }) {
        writes.push(environment);
        if (environment === 'production') throw new Error('lost');
        return { ok: true, deployedSha: targetSha };
      },
      readOperation,
      rollback() { writes.push('rollback'); },
    }, { previousSha, prodEnv: 'production' });
    await f.drive();
    f.decide('approve');
    const run = await f.drive();
    assert.equal(run.status, 'failed');
    assert.ok(f.store.getStep(f.runId, 'deploy_prod').pendingOpKey);
    assert.deepEqual(writes, ['staging', 'production']);
    assert.equal(f.store.latestArtifact(f.runId, 'deploy_production'), null);
    assert.equal(f.store.listLocks().length, 0);
  }
});

test('a deployment with missing or contradictory evidence cannot start verification or compensation', async t => {
  for (const receipt of [
    { ok: true }, { ok: true, deployedSha: otherSha }, { ok: 'true', deployedSha: targetSha },
    { ok: true, deployedSha: targetSha, environment: 'other' },
    { ok: true, deployedSha: targetSha, runId: 'other' },
    { ok: true, deployedSha: targetSha, opKey: 'foreign' },
  ]) {
    const calls = [];
    const f = fixture(t, {
      deploy: () => receipt,
      verify() { calls.push('verify'); return { ok: true }; },
      rollback() { calls.push('rollback'); return { ok: true, restoredSha: previousSha }; },
    }, { previousSha });
    const run = await f.drive();
    assert.equal(run.status, 'failed', JSON.stringify(receipt));
    assert.deepEqual(calls, []);
    assert.equal(f.store.latestArtifact(f.runId, 'deploy_staging'), null);
    assert.equal(f.store.listLocks().length, 0);
  }
});

test('contradictory or malformed health evidence blocks promotion even when ok is true', async t => {
  for (const evidence of [
    { items: [smoke, { ...smoke, id: 'second', status: 'fail' }] },
    { items: [{ ...smoke, status: 'pending' }] }, { items: [{ status: 'pass' }] },
    { items: {} }, { items: null }, { environment: 'prod' }, { deployedSha: otherSha },
    { targetSha: otherSha }, { repository: 'elsewhere/app' },
  ]) {
    const f = fixture(t, { verify: () => ({ ok: true, ...evidence }) }, { prodEnv: 'prod' });
    const run = await f.drive();
    assert.equal(run.status, 'failed', JSON.stringify(evidence));
    assert.equal(f.store.latestArtifact(f.runId, 'verify_staging'), null);
    assert.deepEqual(f.store.listOpenWaits({ runId: f.runId }), []);
    assert.equal(f.store.listLocks().length, 0);
  }
});

test('rollback needs the observed previous SHA and a passing health check before recording success', async t => {
  for (const [receipt, health] of [
    [{ ok: true }, null],
    [{ ok: true, restoredSha: otherSha }, null],
    [{ ok: true, restoredSha: previousSha, environment: 'qa' }, null],
    [{ ok: true, restoredSha: previousSha }, { ok: false }],
    [{ ok: true, restoredSha: previousSha }, { ok: true, deployedSha: otherSha }],
    [{ ok: true, restoredSha: previousSha }, { ok: true, items: [{ ...smoke, status: 'fail' }] }],
  ]) {
    const checks = [];
    const f = fixture(t, {
      verify({ targetSha: sha }) {
        checks.push(sha);
        return sha === targetSha ? { ok: false } : health;
      },
      rollback: () => receipt,
    }, { previousSha });
    const run = await f.drive();
    assert.equal(run.status, 'failed');
    assert.notEqual(run.error.rolledBack, true);
    assert.deepEqual(checks, health ? [targetSha, previousSha] : [targetSha]);
    assert.equal(f.store.latestArtifact(f.runId, 'rollback_staging'), null);
    assert.equal(f.store.listLocks().length, 0);
  }
});

test('resuming a pre-upgrade deployment with a divergent recorded version blocks health checks and approval', async t => {
  let checks = 0;
  const f = fixture(t, {
    verify() { checks++; return { ok: true, items: [smoke] }; },
  }, { previousSha, prodEnv: 'prod' });
  await f.drive(1);
  const deployed = f.store.getStep(f.runId, 'deploy_staging');
  f.store.upsertStep({ ...deployed, output: { ...deployed.output, deployedSha: otherSha } });
  const run = await f.drive();
  assert.equal(checks, 0);
  assert.equal(run.error.code, 'deployment-target-mismatch');
  assert.equal(f.store.getStep(f.runId, 'rollback_staging'), null);
  assert.deepEqual(f.store.listOpenWaits({ runId: f.runId }), []);
});

test('readback must identify the original operation even when the requested version matches', async t => {
  for (const readOperation of [
    () => ({ ok: true, deployedSha: targetSha }),
    ({ opKey }) => ({ ok: true, opKey, deployedSha: targetSha, action: 'rollback' }),
    ({ opKey }) => ({ ok: true, opKey, deployedSha: otherSha }),
    () => ({ status: 'pending', opKey: 'another' }),
  ]) {
    let writes = 0;
    const f = fixture(t, { deploy() { writes++; return null; }, readOperation });
    const run = await f.drive();
    assert.equal(run.status, 'failed');
    assert.equal(writes, 1);
    assert.ok(f.store.getStep(f.runId, 'deploy_staging').pendingOpKey);
    assert.equal(f.store.latestArtifact(f.runId, 'deploy_staging'), null);
  }
});

test('a failed production checklist triggers verified rollback in both environments in reverse order', async t => {
  const calls = [];
  const f = fixture(t, {
    verify({ environment, phase, targetSha: sha }) {
      calls.push([phase, environment, sha]);
      const status = environment === 'live' && sha === targetSha ? 'fail' : 'pass';
      return { ok: true, items: [{ ...smoke, status }] };
    },
    readDeployment() { return { runId: f.runId, deployedSha: targetSha }; },
  }, { previousSha, stagingEnv: 'qa', prodEnv: 'live' });
  await f.drive();
  f.decide('approve');
  assert.equal((await f.drive()).error.rolledBack, true);
  assert.deepEqual(calls, [
    ['deploy', 'qa', targetSha], ['deploy', 'live', targetSha],
    ['rollback', 'live', previousSha], ['rollback', 'qa', previousSha],
  ]);
  for (const env of ['live', 'qa']) {
    assert.equal(f.store.latestArtifact(f.runId, 'rollback_' + env).payload.targetSha, previousSha);
    assert.deepEqual(f.store.latestArtifact(f.runId, 'verify_rollback_' + env).payload.items, [smoke]);
  }
});

test('rollback preflight rejects another environment even if its release owner and SHA match', async t => {
  let writes = 0;
  const f = fixture(t, {
    readDeployment: () => ({ environment: 'prod', runId: f.runId, deployedSha: targetSha }),
    rollback() { writes++; return { ok: true, restoredSha: previousSha }; },
  }, { previousSha, prodEnv: 'prod' });
  await f.drive();
  f.decide('reject');
  const run = await f.drive();
  assert.equal(writes, 0);
  assert.equal(run.error.code, 'rollback-ownership-conflict');
  assert.equal(f.store.getStep(f.runId, 'rollback_staging').pendingOpKey, null);
});
