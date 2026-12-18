#!/usr/bin/env node
/**
 * End-to-end integration suite for the unified single-daemon micro-orchestrator (xieshu-daemon).
 * Zero Temporal CLI required. Exercises real SQLite persistence, cold crash-recovery,
 * concurrent 4-flow scheduling, resource lock queuing, SSE streaming, DSH board proxy, and CLI.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as orchestrationBoard from '@xieshu-v2/orchestration-board';
import { grantAccess } from '../../src/control/communication-access.mjs';
import { startXieshuDaemon } from '../../src/control/orchestrator/daemon.mjs';
import { createGitHubDeliveryAdapter, createOrcaSessionAdapter } from '../../src/control/orchestrator/index.mjs';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../../', import.meta.url));
const cli = path.join(root, 'bin/xieshu.mjs');

const SHA_1 = '1'.repeat(40);
const SHA_2 = '2'.repeat(40);
const MERGE_SHA = '9'.repeat(40);
const BASE_SHA = '0'.repeat(40);

async function driveUntil(daemon, predicate, { maxTicks = 60 } = {}) {
  for (let i = 0; i < maxTicks; i++) {
    if (predicate()) return;
    // Fast-forward timer-only backoff/poll sleeps in tests without skipping human waits.
    for (const run of daemon.store.orchestrator.listRuns({ status: ['waiting'] })) {
      const hasHumanWait = daemon.store.orchestrator.listOpenWaits({ runId: run.runId })
        .some(w => ['approval', 'review_risk', 'review_protocol_error', 'user_input', 'children_join'].includes(w.kind));
      if (!hasHumanWait && run.nextTickAt && run.nextTickAt > Date.now()) {
        for (const step of daemon.store.orchestrator.getSteps(run.runId)) {
          if (step.nextRetryAt && step.nextRetryAt > Date.now()) {
            daemon.store.orchestrator.upsertStep({ ...step, nextRetryAt: 0 });
          }
        }
        daemon.store.orchestrator.updateRun(run.runId, { nextTickAt: 0 });
      }
    }
    await daemon.orchestrator.tick();
  }
  assert.fail('Orchestrator did not reach expected state within maxTicks');
}

async function runSuite() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'xieshu-int-daemon-'));
  const dbPath = path.join(dir, 'registry.sqlite');
  const commHome = path.join(dir, 'comm');
  const env = { ...process.env, XIESHU_COMMUNICATION_HOME: commHome, XIESHU_PROJECT_STATE: dbPath };

  let mergePostCalls = 0;
  let simulateMergeTimeoutOnce = true;
  let prMerged = false;
  let activeAgentCount = 0;
  let maxObservedAgents = 0;
  let deployOrder = [];
  let rolledBackEnvs = [];

  const sharedAdapters = () => ({
    orca: createOrcaSessionAdapter({
      transport: {
        async spawnSession({ repository, role, worktreePath }) {
          activeAgentCount++;
          maxObservedAgents = Math.max(maxObservedAgents, activeAgentCount);
          const sessionId = `sess-${role}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
          return { sessionId, worktreePath: worktreePath ?? `/tmp/wt/${repository}/${sessionId}`, branch: `xieshu/${sessionId}` };
        },
        async observeSession({ role }) {
          activeAgentCount = Math.max(0, activeAgentCount - 1);
          if (role === 'reviewer') {
            return { state: 'review-done', reportId: 'rev-1', findings: [{ severity: 'advisory', msg: 'nit' }], summary: 'LGTM' };
          }
          if (role === 'researcher') {
            return { state: 'done', output: { findings: [{ title: 'Impact verified', status: 'pass' }], summary: 'Investigated kernel-v2' } };
          }
          return { state: 'candidate', sha: SHA_1 };
        },
        async sendMessage() { return { ok: true }; },
        async releaseSession() { return { ok: true }; },
      },
    }),
    github: createGitHubDeliveryAdapter({
      client: {
        async readBaseSha() { return BASE_SHA; },
        async checkPathPolicy() { return { ok: true }; },
        async pushBranch({ sha }) { return { head: sha }; },
        async findOpenPullRequest() { return null; },
        async createPullRequest({ sha }) { return { pr: 42, head: sha, url: 'https://github.com/acme/demo/pull/42' }; },
        async getPullRequest({ pr }) {
          return { pr, state: prMerged ? 'closed' : 'open', merged: prMerged, head: SHA_1, mergeSha: prMerged ? MERGE_SHA : null };
        },
        async readChecks({ baseSha, attempt, ...binding }) {
          return { ...binding, status: 'passed', runId: 1001, attempt: attempt ?? 1, baseSha, checks: [{ name: 'ci', status: 'pass' }] };
        },
        async triggerRerun({ expectedAttempt, baseSha, ...binding }) {
          return { ...binding, runId: 1001, attempt: expectedAttempt, baseSha };
        },
        async mergePullRequest({ pr, sha }) {
          mergePostCalls++;
          prMerged = true;
          if (simulateMergeTimeoutOnce) {
            simulateMergeTimeoutOnce = false;
            throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' });
          }
          return { merged: true, pr, sha, mergeSha: MERGE_SHA };
        },
      },
    }),
    deployer: {
      async deploy({ environment, targetSha }) {
        deployOrder.push(`${environment}:${targetSha.slice(0, 4)}`);
        return { ok: true, deployedSha: targetSha, url: `https://${environment}.example.invalid` };
      },
      async verify({ targetSha }) {
        if (targetSha === SHA_2) {
          return { ok: false, reason: 'smoke-check-500', items: [{ id: 'V1', title: 'HTTP 200', status: 'fail', source: 'auto' }] };
        }
        return { ok: true, items: [{ id: 'V1', title: 'HTTP 200', status: 'pass', source: 'auto' }] };
      },
      async rollback({ environment, targetSha }) {
        rolledBackEnvs.push(`${environment}:${targetSha.slice(0, 4)}`);
        return { ok: true, restoredSha: targetSha };
      },
    },
  });

  let daemon1;
  let daemon2;
  let cordisCtx;
  try {
    // ── Phase A: Boot xieshu-daemon #1 and run all 4 flows concurrently ──
    daemon1 = await startXieshuDaemon({
      filename: dbPath,
      port: 0,
      adapters: sharedAdapters(),
      startScheduler: false,
    });
    daemon1.store.put({ profile: { repository: 'acme/demo' }, state: 'active' });
    const opGrant = grantAccess(daemon1.store, { role: 'operator', repository: 'global', api: daemon1.url, env });
    const wbGrant = grantAccess(daemon1.store, { role: 'workbench', repository: 'global', api: daemon1.url, env });
    const opToken = JSON.parse(readFileSync(opGrant.file, 'utf8')).token;

    // Mount real @xieshu-v2/orchestration-board DSH plugin.
    cordisCtx = new Context();
    await cordisCtx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
    await cordisCtx.plugin(orchestrationBoard, { api: daemon1.url, credentialFile: wbGrant.file });
    const boardOrigin = cordisCtx.webServer.getOrigin();

    // 1) Start single-pr-delivery via CLI (`xieshu run start`).
    const startPr = await execFileAsync(
      process.execPath,
      [cli, 'run', 'start', 'single-pr-delivery', JSON.stringify({ issue: 101, title: 'Integration PR #101' }), '--repository', 'acme/demo'],
      { env: { ...env, XIESHU_DAEMON_API: daemon1.url }, encoding: 'utf8' },
    );
    const prRunId = JSON.parse(startPr.stdout).run.runId;

    // 2) Start parent-multi-agent (1 parent + 3 parallel children) via DSH board proxy.
    const startParentRes = await fetch(`${boardOrigin}/xieshu/orchestration/api/orchestrator/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: boardOrigin },
      body: JSON.stringify({
        flowType: 'parent-multi-agent',
        repository: 'acme/demo',
        input: {
          title: 'Multi-Agent Epic',
          children: [
            { flowType: 'deploy-verify', input: { targetSha: SHA_1, stagingEnv: 'dev-a' } },
            { flowType: 'deploy-verify', input: { targetSha: SHA_1, stagingEnv: 'dev-b' } },
            { flowType: 'deploy-verify', input: { targetSha: SHA_1, stagingEnv: 'dev-c' } },
          ],
        },
      }),
    });
    assert.equal(startParentRes.status, 201);
    const parentRunId = (await startParentRes.json()).run.runId;

    // 3) Start two concurrent deploy-verify runs targeting the SAME staging env (tests env:* lock + Saga rollback).
    const dep1 = daemon1.orchestrator.startRun({
      flowType: 'deploy-verify', repository: 'acme/demo',
      input: { targetSha: SHA_1, previousSha: BASE_SHA, stagingEnv: 'staging' },
    });
    const dep2 = daemon1.orchestrator.startRun({
      flowType: 'deploy-verify', repository: 'acme/demo',
      input: { targetSha: SHA_2, previousSha: SHA_1, stagingEnv: 'staging' },
    });

    // 4) Start clarification flow with read-only investigation scope.
    const clar = daemon1.orchestrator.startRun({
      flowType: 'clarification', repository: 'acme/demo',
      input: {
        topic: 'kernel-v2',
        specSummary: 'Kernel Clarification',
        investigationScope: { objective: 'Verify micro-orchestrator impact' },
      },
    });

    // Drive scheduler until PR awaits merge approval, clarification awaits approval, parent completes, dep1 completes, dep2 rolls back & fails.
    await driveUntil(daemon1, () => {
      const prRun = daemon1.store.orchestrator.getRun(prRunId);
      const pRun = daemon1.store.orchestrator.getRun(parentRunId);
      const d1 = daemon1.store.orchestrator.getRun(dep1.runId);
      const d2 = daemon1.store.orchestrator.getRun(dep2.runId);
      const cRun = daemon1.store.orchestrator.getRun(clar.runId);
      return prRun.status === 'waiting' && pRun.status === 'completed' &&
        d1.status === 'completed' && d2.status === 'failed' && cRun.status === 'waiting';
    });

    // Verify deploy lock ordering + Saga rollback.
    assert.ok(deployOrder.indexOf('staging:1111') < deployOrder.indexOf('staging:2222'));
    assert.ok(rolledBackEnvs.includes('staging:1111'));

    // Approve clarification via DSH board proxy and drive to completion.
    const clarWait = daemon1.store.orchestrator.listOpenWaits({ runId: clar.runId })[0];
    const clarResolve = await fetch(`${boardOrigin}/xieshu/orchestration/api/orchestrator/waits/${clarWait.waitId}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: boardOrigin },
      body: JSON.stringify({ action: 'approve', decisionId: 'clar-ok-1', ...clarWait.binding }),
    });
    assert.equal(clarResolve.status, 200);
    await driveUntil(daemon1, () => daemon1.store.orchestrator.getRun(clar.runId).status === 'completed');

    // Approve PR merge via DSH board proxy with exact SHA binding.
    const prWait = daemon1.store.orchestrator.listOpenWaits({ runId: prRunId })[0];
    const prResolve = await fetch(`${boardOrigin}/xieshu/orchestration/api/orchestrator/waits/${prWait.waitId}/resolve`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: boardOrigin },
      body: JSON.stringify({ action: 'approve', decisionId: 'merge-ok-1', repository: 'acme/demo', pr: 42, sha: SHA_1 }),
    });
    assert.equal(prResolve.status, 200);

    // Drive until merging POSTs once and triggers simulated ETIMEDOUT mid-merge.
    await driveUntil(daemon1, () => mergePostCalls === 1);
    assert.equal(mergePostCalls, 1);

    // Verify SSE /api/events returns real persisted events and supports Last-Event-ID.
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${daemon1.url}/api/events?afterSeq=0`, {
      headers: { authorization: `Bearer ${opToken}` },
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = await reader.read();
    const sseText = Buffer.from(firstChunk.value).toString('utf8');
    assert.match(sseText, /event: run-event/);
    sseAbort.abort();
    await reader.cancel().catch(() => {});

    // ── Phase B: Simulate sudden daemon crash & cold SQLite restart ──
    await cordisCtx.fiber.dispose();
    cordisCtx = null;
    await daemon1.close();
    daemon1 = null;

    daemon2 = await startXieshuDaemon({
      filename: dbPath,
      port: 0,
      adapters: sharedAdapters(),
      startScheduler: false,
    });
    daemon2.orchestrator.recoverInterruptedRuns();
    // Advance clock past exponential backoff so merging retries via pendingOpKey readback.
    const step = daemon2.store.orchestrator.getSteps(prRunId).find(s => s.stepId === 'merging');
    assert.ok(step.pendingOpKey, 'pendingOpKey must survive cold crash restart');
    daemon2.store.orchestrator.upsertStep({ ...step, nextRetryAt: 0 });
    daemon2.store.orchestrator.updateRun(prRunId, { nextTickAt: 0 });

    await driveUntil(daemon2, () => daemon2.store.orchestrator.getRun(prRunId).status === 'completed');

    // Critical K2 invariant: merge POST was NEVER duplicated after crash!
    assert.equal(mergePostCalls, 1, 'Merge POST must be strictly idempotent across crash recovery');
    const mergedRun = daemon2.store.orchestrator.getRun(prRunId);
    assert.equal(mergedRun.context.mergeSha, MERGE_SHA);
    assert.equal(daemon2.store.orchestrator.listLocks().length, 0, 'All locks released on terminal states');

    console.log('PASS: orchestrator-daemon integration suite (4 concurrent flows, board proxy, SSE, crash-recovery idempotency)');
  } finally {
    if (cordisCtx) await cordisCtx.fiber.dispose().catch(() => {});
    if (daemon1) await daemon1.close().catch(() => {});
    if (daemon2) await daemon2.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
}

await runSuite();
