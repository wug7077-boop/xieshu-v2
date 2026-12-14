import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@temporalio/activity';
import { communicationService } from '../src/control/communication.mjs';
import { deliveryCoreActivities } from '../src/control/delivery-core-activities.mjs';
import { consumeDeliveryTransitions } from '../src/control/delivery-transition-consumer.mjs';
import { issueContinuationActivities } from '../src/control/issue-continuation-activities.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { slicePrActivities } from '../src/control/slice-pr-activities.mjs';
import { parseGateManifest, transitionEvent } from '../src/domain/delivery-core.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { createHandler as createExperimentHandler, mount as experimentMount } from '../packages/experiment-workbench/src/http.mjs';
import { createHandler as createGateHandler, mount as gateMount } from '../packages/gate-diagnostics/src/http.mjs';

function extractInterfaceMethods(tsSource, typeName) {
  const re = new RegExp(`type\\s+${typeName}\\s*=\\s*\\{([\\s\\S]*?)\\n\\};`);
  const match = re.exec(tsSource);
  assert.ok(match, `未找到 ${typeName} 声明`);
  return [...match[1].matchAll(/^\s*([A-Za-z0-9_]+)\s*\(/gm)].map((m) => m[1]).sort();
}

async function startLocal(t, makeHandler) {
  let origin = '';
  const server = createServer((req, res) => makeHandler(origin)(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  origin = `http://127.0.0.1:${server.address().port}`;
  return origin;
}

test('Temporal Workflow 声明的 Activity 清单与控制层实际工厂导出完全对齐', () => {
  const coreTs = readFileSync(new URL('../src/engine/delivery-core-v2.ts', import.meta.url), 'utf8');
  const declaredCore = extractInterfaceMethods(coreTs, 'Activities');
  const issueCoreInstance = issueDeliveryCoreActivities({
    request: {
      workflowId: 'issue-1-000000000000000000000000',
      repository: 'owner/repo',
      issue: 1,
      baseBranch: 'main',
      stateRoot: '/tmp',
      gateManifest: issueDeliveryManifest,
    },
    project: { repository: 'owner/repo', baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
    managed: {},
    filename: ':memory:',
    runId: '11111111-1111-4111-8111-111111111111',
  });
  const providedOrdinaryCore = new Set([
    'planIssueWorkspace', 'launchIssueWorkspace', 'recoverIssueWorkspace',
    ...Object.keys(issueCoreInstance),
  ]);
  const missingOrdinary = declaredCore.filter((name) => !providedOrdinaryCore.has(name));
  assert.deepEqual(missingOrdinary, [], `deliveryCoreV2 存在未装配的 Activity：${missingOrdinary.join(', ')}`);

  const sliceParentTs = readFileSync(new URL('../src/engine/slice-pr-delivery.ts', import.meta.url), 'utf8');
  assert.match(sliceParentTs, /prepareSliceIntegration\s*\(\)/);
  const sliceInstance = slicePrActivities({
    request: {
      workflowId: 'slice-pr-1',
      sourceWorkflowId: 'slices-1',
      sourceRunId: '22222222-2222-4222-8222-222222222222',
      repository: 'owner/repo',
      mode: 'split',
      deliveries: [],
    },
    targets: new Map(),
    project: { repository: 'owner/repo', baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
    approvalRoot: '/tmp',
    handle: {},
    runId: '33333333-3333-4333-8333-333333333333',
    managed: {},
  });
  for (const name of [
    'prepareSliceIntegration', 'validateGateStage', 'evaluateGate', 'watchGate',
    'ensureGateIntent', 'dispatchGateOnce', 'reconcileGateByOriginalKey', 'watchDeliveryTarget',
  ]) {
    assert.equal(typeof sliceInstance[name], 'function', `slicePrActivities 缺少 Activity ${name}`);
  }

  const contTs = readFileSync(new URL('../src/engine/issue-continuation.ts', import.meta.url), 'utf8');
  const declaredCont = extractInterfaceMethods(contTs, 'Activity');
  const contInstance = issueContinuationActivities({
    request: { workflowId: 'issue-1-000000000000000000000000', repository: 'owner/repo', issue: 1 },
    runId: '44444444-4444-4444-8444-444444444444',
    client: {},
    filename: ':memory:',
    address: '127.0.0.1:7233',
  });
  const missingCont = declaredCont.filter((name) => typeof contInstance[name] !== 'function');
  assert.deepEqual(missingCont, [], `issueContinuation 存在未装配的 Activity：${missingCont.join(', ')}`);
});

test('CLI 入口 bin/xieshu.mjs 与控制端命令表对齐，bin/delivery.mjs 退场命令稳定返回退出码 1', () => {
  const xieshuSrc = readFileSync(new URL('../bin/xieshu.mjs', import.meta.url), 'utf8');
  const commCliSrc = readFileSync(new URL('../src/control/communication-cli.mjs', import.meta.url), 'utf8');
  const clarifSrc = readFileSync(new URL('../src/control/requirement-clarification.mjs', import.meta.url), 'utf8');

  const commMatch = /const communicationActions = \[([^\]]+)\]/.exec(xieshuSrc);
  assert.ok(commMatch, '未找到 communicationActions 声明');
  const commActions = [...commMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(commActions.length >= 10);
  for (const action of commActions) {
    assert.match(commCliSrc, new RegExp(`case '${action}':`), `communication-cli.mjs 缺少子命令 ${action}`);
  }

  for (const listName of ['clarificationReads', 'clarificationInputs', 'clarificationDecisions']) {
    const m = new RegExp(`const ${listName} = \\[([^\\]]+)\\]`).exec(xieshuSrc);
    assert.ok(m, `未找到 ${listName}`);
    const items = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
    for (const op of items) {
      assert.match(clarifSrc, new RegExp(`\\b${op}\\b`), `requirement-clarification.mjs 缺少澄清子命令 ${op}`);
    }
  }

  const deliveryBin = fileURLToPath(new URL('../bin/delivery.mjs', import.meta.url));
  for (const retired of ['worker', 'start', 'stop-base-sync', 'reconcile-feedback', 'reconcile-publication', 'reconcile-merge', 'event']) {
    let failed = null;
    try {
      execFileSync(process.execPath, [deliveryBin, retired], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      failed = err;
    }
    assert.ok(failed, `bin/delivery.mjs ${retired} 应以非零退出码拒绝`);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /V1 交付子命令 .* 已退场/);
  }
});

test('混大小写仓库经 publishTransitionEvent -> consumeDeliveryTransitions -> communication 全表联动一致', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'xieshu-seam-case-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'registry.sqlite');

  const repository = 'Acme/Demo';
  const issue = 55;
  const threadId = issueTaskId(repository, issue);
  const workflowId = threadId + '-intake';
  const runId = '66666666-6666-4666-8666-666666666666';
  const sessionId = '77777777-7777-4777-8777-777777777777';
  const sha = 'a'.repeat(40);
  const mergeSha = 'b'.repeat(40);

  const store = openProjectStore(filename);
  t.after(() => store.close());
  store.put({
    profile: { repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['README.md'] },
    state: 'active',
    onboardPlan: 'plan-v2',
  });
  store.putOperation(repository, {
    id: workflowId,
    workflowId,
    repository,
    type: 'issueTaskIntake',
    engineVersion: 'v2',
    state: 'reserved',
    onboardPlan: 'plan-v2',
    runId,
  });

  const service = communicationService(store);
  const thread = service.bind({ repository, issue, session: sessionId });
  assert.equal(thread.repository, 'acme/demo');
  store.putCommunicationThread({
    ...thread,
    continuation: { intakeRunId: runId, sessionId, workspaceIdentity: 'wt2:local:seam' },
  });

  t.mock.method(Context, 'current', () => ({
    info: { workflowExecution: { workflowId, runId } },
    heartbeat: () => {},
  }));
  const activities = deliveryCoreActivities({
    filename, workflowId, threadId, repository, runId, manifest: parseGateManifest([]), providers: [],
  });
  const target = { repository, pr: 12, branch: 'xieshu/' + threadId, sha, baseSha: 'c'.repeat(40), policyDigest: 'd'.repeat(64) };

  await activities.publishTransitionEvent(transitionEvent(
    threadId, runId, 1, 'delivery.awaiting-approval',
    {
      state: { engineVersion: 'v2', phase: 'awaiting-approval', pr: 12, sha, target, publishedSequence: 1 },
      continuation: { runId, sessionId, mode: 'active', items: [] },
    },
    '2026-12-14T10:00:00.000Z',
  ));
  consumeDeliveryTransitions(store);
  const waitingView = service.view(threadId, { role: 'user', entry: 'workbench' });
  assert.equal(waitingView.driveState.state, 'WAITING_HUMAN');
  assert.equal(waitingView.driveState.waiting?.kind, 'merge-approval');
  assert.equal(waitingView.thread.releasedAt, undefined);

  await activities.publishTransitionEvent(transitionEvent(
    threadId, runId, 2, 'delivery.merged',
    {
      state: { engineVersion: 'v2', phase: 'merged', pr: 12, sha, mergeSha, target, publishedSequence: 2 },
      continuation: { runId, sessionId, mode: 'closed', items: [] },
    },
    '2026-12-14T10:05:00.000Z',
  ));
  consumeDeliveryTransitions(store);
  const mergedView = service.view(threadId, { role: 'user', entry: 'workbench' });
  assert.deepEqual(mergedView.thread.mergedDelivery, { pr: 12, sha, mergeSha });
  assert.ok(mergedView.thread.releasedAt);
});

test('gate-diagnostics 与 experiment-workbench 错误体统一输出 { error } 且客户端读取 .error', async (t) => {
  const gateOrigin = await startLocal(t, (origin) => createGateHandler(origin, {}, () => []));
  const gateRes = await fetch(`${gateOrigin}${gateMount}/api/health?unknown=1`);
  assert.equal(gateRes.status, 400);
  const gateBody = await gateRes.json();
  assert.equal(typeof gateBody.error, 'string');
  assert.ok(gateBody.error.length > 0);
  assert.equal(Object.hasOwn(gateBody, 'message'), false);

  const expOrigin = await startLocal(t, (origin) => createExperimentHandler(
    { list: async () => ({ runs: [] }), deliveries: { list: async () => [] } },
    origin,
    () => undefined,
  ));
  const expRes = await fetch(`${expOrigin}${experimentMount}/api/does-not-exist`);
  assert.equal(expRes.status, 404);
  const expBody = await expRes.json();
  assert.equal(typeof expBody.error, 'string');
  assert.ok(expBody.error.length > 0);
  assert.equal(Object.hasOwn(expBody, 'message'), false);

  const appClient = readFileSync(new URL('../packages/experiment-workbench/client/app.js', import.meta.url), 'utf8');
  assert.match(appClient, /body\.error/);
  const deliveriesClient = readFileSync(new URL('../packages/experiment-workbench/client/deliveries.js', import.meta.url), 'utf8');
  assert.match(deliveriesClient, /fallback\?\.error/);
  const gateClient = readFileSync(new URL('../packages/gate-diagnostics/client/gate-diagnostics.js', import.meta.url), 'utf8');
  assert.match(gateClient, /fallback\?\.error/);
});
