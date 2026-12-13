import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as communication from '@xieshu-v2/communication';
import { createHandler as createExperimentWorkbenchHandler } from '../packages/experiment-workbench/src/http.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import {
  recoverReviewRiskAcceptanceCommands,
  reviewRiskAcceptanceClient,
} from '../src/control/review-risk-acceptance-client.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { REVIEW_RISK_REASON_LIMIT, validateReviewRiskAcceptance } from '../src/domain/delivery-core.mjs';
import { normalizeReviewRiskAcceptanceInput } from '../src/domain/review-risk-acceptance.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const REPO = 'Acme/Demo';
const REPO_LOWER = REPO.toLowerCase();
const SESSION = '11111111-1111-4111-8111-111111111111';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const RUN_ID = 'run-v2-risk-001';

async function setupFixture(t, {open} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-review-risk-'));
  const stateRoot = path.join(dir, 'state');
  const storePath = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(storePath);
  store.put({
    state: 'active',
    onboardPlan: 'plan-1',
    profile: {repository: REPO, baseBranch: 'main', containers: {acceptance: {}}, workflow: 'ci.yml', job: 'checks', allowedPaths: ['src/a']},
  });

  const issue = 17;
  const taskId = issueTaskId(REPO, issue);
  const workflowId = taskId + '-intake';
  const reviewRiskAcceptances = reviewRiskAcceptanceClient(store, {open});
  const service = communicationService(store, {storePath, reviewRiskAcceptances});
  const thread = service.bind({repository: REPO, issue, session: SESSION});
  store.putCommunicationThread({...thread, continuation: {intakeRunId: RUN_ID, sessionId: SESSION}});
  store.putOperation(REPO, {
    id: workflowId,
    workflowId,
    type: 'issueTaskIntake',
    engineVersion: 'v2',
    state: 'reserved',
    onboardPlan: 'plan-1',
    address: '127.0.0.1:7233',
    runId: RUN_ID,
    repository: REPO,
    intakeRequest: {workflowId: taskId, issue, stateRoot},
  });

  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => {
    await listening.close();
    store.close();
    await rm(dir, {recursive: true, force: true});
  });

  const clientFor = (role, name, extra = {}) => {
    const env = {XIESHU_COMMUNICATION_HOME: path.join(dir, 'creds', name)};
    const granted = grantAccess(store, {role, repository: REPO_LOWER, api: listening.url, env, ...extra});
    const {token} = machineCredential(role, extra.session, env);
    return {
      file: granted.file,
      token,
      client: communicationClient(listening.url, {token, session: extra.session}),
    };
  };

  return {dir, stateRoot, storePath, store, service, listening, thread, taskId, workflowId, clientFor};
}

function rawRequest(method, urlString, {headers = {}, body} = {}) {
  const url = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method,
      headers: {
        ...(body !== undefined ? {'content-type': 'application/json'} : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null});
      });
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('输入校验严格复用 validateReviewRiskAcceptance 规则并返回原样领域错误原因', () => {
  const valid = normalizeReviewRiskAcceptanceInput({
    operationKey: 'op-1',
    decisionId: 'risk-decision-1',
    sha: SHA_A,
    reason: '  已人工复核，阻塞项为误报  ',
  });
  assert.deepEqual(valid, {
    operationKey: 'op-1',
    decisionId: 'risk-decision-1',
    sha: SHA_A,
    reason: '已人工复核，阻塞项为误报',
  });

  const maxReason = normalizeReviewRiskAcceptanceInput({
    operationKey: 'op-max',
    decisionId: 'risk-max',
    sha: SHA_A,
    reason: 'x'.repeat(REVIEW_RISK_REASON_LIMIT),
  });
  assert.equal(maxReason.reason.length, REVIEW_RISK_REASON_LIMIT);

  const expectedReasonError = validateReviewRiskAcceptance(
    {repository: REPO, sha: SHA_A, decisionId: 'd-1', reason: ''},
    {repository: REPO, sha: SHA_A},
  ).reason;
  for (const badReason of ['', '   ', 'x'.repeat(REVIEW_RISK_REASON_LIMIT + 1), 'bad\x00char']) {
    assert.throws(() => normalizeReviewRiskAcceptanceInput({
      operationKey: 'op-1', decisionId: 'd-1', sha: SHA_A, reason: badReason,
    }), {status: 400, code: 'invalid-review-risk-acceptance', message: expectedReasonError});
  }

  const expectedShaError = validateReviewRiskAcceptance(
    {repository: REPO, sha: 'not-a-sha', decisionId: 'd-1', reason: 'ok'},
    {repository: REPO, sha: SHA_A},
  ).reason;
  for (const badSha of ['', 'not-a-sha', 'A'.repeat(40)]) {
    assert.throws(() => normalizeReviewRiskAcceptanceInput({
      operationKey: 'op-1', decisionId: 'd-1', sha: badSha, reason: 'ok',
    }), {status: 400, code: 'invalid-review-risk-acceptance', message: expectedShaError});
  }

  const expectedDecisionIdError = validateReviewRiskAcceptance(
    {repository: REPO, sha: SHA_A, decisionId: '', reason: 'ok'},
    {repository: REPO, sha: SHA_A},
  ).reason;
  for (const badId of ['', '   ', 'a'.repeat(129), 'line1\nline2', ' leading']) {
    assert.throws(() => normalizeReviewRiskAcceptanceInput({
      operationKey: 'op-1', decisionId: badId, sha: SHA_A, reason: 'ok',
    }), {status: 400, code: 'invalid-review-risk-acceptance', message: expectedDecisionIdError});
  }

  assert.throws(() => normalizeReviewRiskAcceptanceInput({
    operationKey: 'op-1', decisionId: 'd-1', sha: SHA_A, reason: 'ok', extra: true,
  }), {status: 400, code: 'unknown-field'});
});

test('AC1–AC3: 核对熔断候选、错误原因与 validateReviewRiskAcceptance 一致、同决定幂等重放、异决定返回 409', async t => {
  let phase = 'awaiting-review-risk-decision';
  let currentSha = SHA_A;
  let acceptedDecision = null;
  const openCalls = [];
  const fixture = await setupFixture(t, {
    async open(reservation, action, args) {
      openCalls.push({workflowId: reservation.workflowId, runId: reservation.runId, action, args});
      if (action === 'inspect') {
        return {
          phase,
          target: {repository: REPO, pr: null, sha: currentSha},
          targetChanged: false,
          reviewCircuitBreaker: {
            sha: currentSha,
            round: 3,
            maxRounds: 3,
            ...(acceptedDecision && {acceptedDecision}),
          },
        };
      }
      if (action === 'accept') {
        phase = 'publishing';
        acceptedDecision = {decisionId: args.decision.decisionId, reason: args.decision.reason};
        return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
      }
      throw new Error('unexpected action ' + action);
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb').client;

  // AC2: reason 为空或超长返回 400，响应原因与 validateReviewRiskAcceptance 一致，不触达 Run。
  const domainReasonMsg = validateReviewRiskAcceptance(
    {repository: REPO, sha: SHA_A, decisionId: 'dec-empty', reason: ''},
    {repository: REPO, sha: SHA_A},
  ).reason;
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-empty', decisionId: 'dec-empty', sha: SHA_A, reason: '   ',
    }),
    {status: 400, code: 'invalid-review-risk-acceptance', message: domainReasonMsg},
  );
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-long', decisionId: 'dec-long', sha: SHA_A, reason: 'x'.repeat(REVIEW_RISK_REASON_LIMIT + 1),
    }),
    {status: 400, code: 'invalid-review-risk-acceptance', message: domainReasonMsg},
  );
  assert.equal(openCalls.length, 0);
  assert.equal(phase, 'awaiting-review-risk-decision');

  // AC2: sha 与熔断候选不同返回 409，响应原因与 validateReviewRiskAcceptance 一致，Run 状态不变。
  const domainShaMsg = validateReviewRiskAcceptance(
    {repository: REPO, sha: SHA_B, decisionId: 'dec-wrong-sha', reason: '已人工核对'},
    {repository: REPO, sha: SHA_A},
  ).reason;
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-wrong-sha', decisionId: 'dec-wrong-sha', sha: SHA_B, reason: '已人工核对',
    }),
    {status: 409, code: 'review-risk-acceptance-candidate-mismatch', message: domainShaMsg},
  );
  assert.equal(openCalls.filter(c => c.action === 'accept').length, 0);
  assert.equal(phase, 'awaiting-review-risk-decision');

  // AC1: 正常提交当前 sha 与合法 reason 返回 accepted 回执，Run 进入 publishing。
  const first = await workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-risk-1',
    decisionId: 'dec-risk-1',
    sha: SHA_A,
    reason: '  已逐项核对审查发现，按低风险放行  ',
  });
  assert.equal(first.status, 'accepted');
  assert.equal(first.threadId, fixture.thread.threadId);
  assert.equal(first.workflowId, fixture.workflowId);
  assert.equal(first.runId, RUN_ID);
  assert.equal(first.repository, REPO);
  assert.equal(first.sha, SHA_A);
  assert.equal(first.decisionId, 'dec-risk-1');
  assert.equal(first.reason, '已逐项核对审查发现，按低风险放行');
  assert.equal(first.source, 'operator-workbench');
  assert.match(first.updateId, /^review-risk-acceptance-[a-f0-9]{64}$/);
  assert.equal(phase, 'publishing');

  // 同 operationKey 异载荷返回 409。
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-risk-1', decisionId: 'dec-other', sha: SHA_A, reason: '已逐项核对审查发现，按低风险放行',
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-risk-1', decisionId: 'dec-risk-1', sha: SHA_A, reason: '换了理由',
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );

  // AC3: Run 进入 publishing 后，同一 decisionId 同理由（原/新 operationKey）重试均返回原回执，不再向 Temporal 发 Update。
  const callsBeforeRetry = openCalls.length;
  const retrySameKey = await workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-risk-1', decisionId: 'dec-risk-1', sha: SHA_A, reason: '已逐项核对审查发现，按低风险放行',
  });
  const retryNewKey = await workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-risk-1-retry', decisionId: 'dec-risk-1', sha: SHA_A, reason: '  已逐项核对审查发现，按低风险放行  ',
  });
  assert.deepEqual(retrySameKey, first);
  assert.deepEqual(retryNewKey, first);
  assert.equal(openCalls.length, callsBeforeRetry);

  // 同 decisionId、异 operationKey、异 reason 不得静默重放原回执，须返回 409。
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-risk-1-diff-reason', decisionId: 'dec-risk-1', sha: SHA_A, reason: '换了不同理由',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );
  assert.equal(openCalls.length, callsBeforeRetry);

  // AC3: 同一候选换 decisionId 提交返回 409。
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-risk-2', decisionId: 'dec-risk-2', sha: SHA_A, reason: '换一个决定 ID',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );

  // 新候选再次熔断时：复用旧 decisionId 返回 409；新 decisionId 可正常放行。
  phase = 'awaiting-review-risk-decision';
  currentSha = SHA_B;
  acceptedDecision = null;
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-reuse-id', decisionId: 'dec-risk-1', sha: SHA_B, reason: '复用旧决定 ID',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );
  const second = await workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-risk-sha-b', decisionId: 'dec-risk-sha-b', sha: SHA_B, reason: '新候选确认放行',
  });
  assert.equal(second.status, 'accepted');
  assert.equal(second.sha, SHA_B);
  assert.equal(second.decisionId, 'dec-risk-sha-b');
});

test('AC3 (CLI 先行): 先经 CLI 放行同一候选时，4330 拒绝另一 decisionId 返回 409', async t => {
  const fixture = await setupFixture(t, {
    async open(_reservation, action) {
      if (action === 'inspect') {
        return {
          phase: 'publishing',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {
            sha: SHA_A,
            acceptedDecision: {decisionId: 'cli-risk-1', reason: 'cli accepted'},
          },
        };
      }
      assert.fail('已有 CLI 风险接受决定时不应再向 Temporal 发送 Update');
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb').client;
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-after-cli', decisionId: 'wb-risk-1', sha: SHA_A, reason: 'workbench retry',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-after-cli-same-id-diff-reason', decisionId: 'cli-risk-1', sha: SHA_A, reason: 'different reason',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );
});

test('AC4: reader、未授权 source、agent(含 main-agent)、operator 与带 Origin 返回 403；experiment-workbench 真实交付 POST 仍返回 405', async t => {
  const openCalls = [];
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      openCalls.push(action);
      if (action === 'inspect') {
        return {
          phase: 'awaiting-review-risk-decision',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {sha: SHA_A},
        };
      }
      return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
    },
  });
  const body = {operationKey: 'op-auth', decisionId: 'dec-auth-1', sha: SHA_A, reason: '已人工确认放行'};
  const threadId = fixture.thread.threadId;

  const reader = fixture.clientFor('reader', 'reader', {threadId}).client;
  const sourcePlain = fixture.clientFor('source', 'source-plain', {threadId}).client;
  const sourceAnswerOnly = fixture.clientFor('source', 'source-answer', {threadId, userActions: ['answer']}).client;
  const sourceMergeOnly = fixture.clientFor('source', 'source-merge', {threadId, userActions: ['merge-approval']}).client;
  const sourceRisk = fixture.clientFor('source', 'source-risk', {threadId, userActions: ['review-risk-acceptance']}).client;
  const agent = fixture.clientFor('agent', 'agent', {threadId, session: SESSION}).client;
  const operator = fixture.clientFor('operator', 'operator').client;
  const workbench = fixture.clientFor('workbench', 'wb');

  for (const [label, fn] of [
    ['reader', () => reader.acceptReviewRisk(threadId, body)],
    ['source-plain', () => sourcePlain.acceptReviewRisk(threadId, body)],
    ['source-answer-only', () => sourceAnswerOnly.acceptReviewRisk(threadId, body)],
    ['source-merge-only', () => sourceMergeOnly.acceptReviewRisk(threadId, body)],
    ['agent-main-agent', () => agent.acceptReviewRisk(threadId, body, {entry: 'main-agent'})],
    ['agent-direct', () => agent.acceptReviewRisk(threadId, body)],
    ['operator', () => operator.acceptReviewRisk(threadId, body)],
  ]) {
    await assert.rejects(fn, {status: 403, code: 'scope-denied'}, label);
  }

  // 带 Origin 头返回 403；GET 方法返回 405。
  const withOrigin = await rawRequest('POST', `${fixture.listening.url}/v1/threads/${threadId}/review-risk-acceptances`, {
    headers: {authorization: `Bearer ${workbench.token}`, origin: 'http://127.0.0.1:4328'},
    body: JSON.stringify(body),
  });
  assert.equal(withOrigin.status, 403);
  assert.equal(withOrigin.body.code, 'origin-rejected');

  const getMethod = await rawRequest('GET', `${fixture.listening.url}/v1/threads/${threadId}/review-risk-acceptances`, {
    headers: {authorization: `Bearer ${workbench.token}`},
  });
  assert.equal(getMethod.status, 405);
  assert.equal(getMethod.headers.allow, 'POST');
  assert.deepEqual(openCalls, []);

  // 独立任务非受管单 PR 返回 409 unsupported；只读验收线程缺乏 pr-merge 能力返回 403 capability-denied。
  const taskThread = fixture.service.bind({
    repository: REPO,
    task: 'standalone-task-1',
    session: '22222222-2222-4222-8222-222222222222',
  });
  await assert.rejects(
    workbench.client.acceptReviewRisk(taskThread.threadId, body),
    {status: 409, code: 'review-risk-acceptance-unsupported'},
  );
  const project = fixture.store.projectByRepository(REPO);
  const acceptanceSubject = fixture.service.resolveSubject({
    repository: REPO,
    issue: 17,
    projectId: project.projectId,
    containerId: 'acceptance',
    instanceId: 'acc-1',
  });
  fixture.store.putCommunicationThread({
    ...acceptanceSubject,
    sessionId: '33333333-3333-4333-8333-333333333333',
    boundAt: new Date().toISOString(),
    readSequence: 0,
  });
  await assert.rejects(
    workbench.client.acceptReviewRisk(acceptanceSubject.threadId, body),
    {status: 403, code: 'capability-denied'},
  );

  // 显式授权 review-risk-acceptance 的 source 凭据可以办理，并记录对应 source 标识。
  const accepted = await sourceRisk.acceptReviewRisk(threadId, body);
  assert.equal(accepted.status, 'accepted');
  assert.match(accepted.source, /^operator-source:/);

  // AC4: packages/experiment-workbench 真实交付路由 POST 仍返回 405。
  const expServer = http.createServer();
  await new Promise(resolve => expServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => expServer.close(resolve)));
  const expOrigin = `http://127.0.0.1:${expServer.address().port}`;
  const expHandler = createExperimentWorkbenchHandler(
    {deliveries: {list: async () => [], listWithStatus: async () => [], read: async () => ({}), event: async () => ({})}},
    expOrigin,
  );
  expServer.on('request', expHandler);

  for (const deliveryRoute of [
    `${expOrigin}/xieshu/experiments/api/deliveries`,
    `${expOrigin}/xieshu/experiments/api/deliveries/${threadId}`,
  ]) {
    const res = await rawRequest('POST', deliveryRoute, {
      headers: {origin: expOrigin},
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 405, deliveryRoute);
    assert.equal(res.headers.allow, 'GET, HEAD', deliveryRoute);
  }
});

test('AC5: Update 发出后、回执落库前重启，启动恢复按原 updateId 取得同一回执且不重复发送', async t => {
  let capturedUpdateId;
  const calls = [];
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      calls.push({action, updateId: args?.updateId});
      if (action === 'inspect') {
        return {
          phase: 'awaiting-review-risk-decision',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {sha: SHA_A},
        };
      }
      if (action === 'accept') {
        capturedUpdateId = args.updateId;
        throw new Error('simulated crash before persisting receipt');
      }
      throw new Error('unexpected ' + action);
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb').client;
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-crash',
      decisionId: 'dec-crash-1',
      sha: SHA_A,
      reason: '崩溃前已提交风险放行',
    }),
    {status: 503, code: 'review-risk-acceptance-run-unavailable'},
  );
  assert.ok(capturedUpdateId);
  const pending = fixture.store.pendingReviewRiskAcceptanceCommands();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].updateId, capturedUpdateId);

  // 模拟 4330 重启：恢复仅调用 recover，按原 updateId 取回同一回执，不调用 accept。
  const recoveryCalls = [];
  await recoverReviewRiskAcceptanceCommands(fixture.store, {
    async open(_reservation, action, args) {
      recoveryCalls.push({action, updateId: args.updateId, decision: args.decision});
      assert.equal(action, 'recover');
      assert.equal(args.updateId, capturedUpdateId);
      assert.deepEqual(args.decision, {
        repository: REPO,
        sha: SHA_A,
        decisionId: 'dec-crash-1',
        reason: '崩溃前已提交风险放行',
      });
      return {status: 'accepted', sha: SHA_A, decisionId: 'dec-crash-1'};
    },
  });
  assert.equal(recoveryCalls.length, 1);
  assert.deepEqual(fixture.store.pendingReviewRiskAcceptanceCommands(), []);

  // 恢复后再次以原键或同一 decisionId 重试，直接返回同一回执且不再调用 Temporal。
  const callsAfterRecovery = calls.length;
  const replayed = await workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-crash',
    decisionId: 'dec-crash-1',
    sha: SHA_A,
    reason: '崩溃前已提交风险放行',
  });
  assert.equal(replayed.status, 'accepted');
  assert.equal(replayed.updateId, capturedUpdateId);
  assert.equal(replayed.decisionId, 'dec-crash-1');
  assert.equal(replayed.reason, '崩溃前已提交风险放行');
  assert.equal(calls.length, callsAfterRecovery);
});

test('工作台同源代理放行 review-risk-acceptances 路由并拒绝跨源或非 JSON 请求', async t => {
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      if (action === 'inspect') {
        return {
          phase: 'awaiting-review-risk-decision',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {sha: SHA_A},
        };
      }
      return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
    },
  });
  const wb = fixture.clientFor('workbench', 'wb-proxy');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  await ctx.plugin(communication, {api: fixture.listening.url, credentialFile: wb.file});

  const route = `${origin}/xieshu/communication/api/threads/${fixture.thread.threadId}/review-risk-acceptances`;
  const payload = {operationKey: 'op-proxy-1', decisionId: 'dec-proxy-1', sha: SHA_A, reason: '经工作台代理放行'};

  const crossOrigin = await fetch(route, {
    method: 'POST',
    headers: {Origin: 'https://evil.invalid', 'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
  });
  assert.equal(crossOrigin.status, 403);

  const nonJson = await fetch(route, {
    method: 'POST',
    headers: {Origin: origin, 'Content-Type': 'text/plain'},
    body: JSON.stringify(payload),
  });
  assert.equal(nonJson.status, 415);

  const ok = await fetch(route, {
    method: 'POST',
    headers: {Origin: origin, 'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
  });
  assert.equal(ok.status, 200);
  const receipt = await ok.json();
  assert.equal(receipt.status, 'accepted');
  assert.equal(receipt.decisionId, 'dec-proxy-1');
  assert.equal(receipt.reason, '经工作台代理放行');
  assert.equal(receipt.source, 'operator-workbench');
});

test('轮询恢复与同决定并发请求不会双发在途的审查停损风险放行', async t => {
  const acceptStarted = Promise.withResolvers();
  const allowAcceptFinish = Promise.withResolvers();
  let acceptCount = 0;
  let recoverCount = 0;
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      if (action === 'inspect') {
        return {
          phase: 'awaiting-review-risk-decision',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {sha: SHA_A},
        };
      }
      if (action === 'accept') {
        acceptCount += 1;
        acceptStarted.resolve();
        await allowAcceptFinish.promise;
        return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
      }
      if (action === 'recover') {
        recoverCount += 1;
        return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
      }
      throw new Error('unexpected ' + action);
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb-race').client;
  const body = {operationKey: 'op-race-1', decisionId: 'dec-race-1', sha: SHA_A, reason: '并发防重测试'};

  const firstPromise = workbench.acceptReviewRisk(fixture.thread.threadId, body);
  await acceptStarted.promise;

  // 在途期间轮询恢复不得接管。
  await recoverReviewRiskAcceptanceCommands(fixture.store, {
    async open() { assert.fail('在途请求不应被轮询恢复接管'); },
  });

  const concurrentSame = workbench.acceptReviewRisk(fixture.thread.threadId, body);
  const concurrentSameDecision = workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-race-1-dup',
    decisionId: 'dec-race-1',
    sha: SHA_A,
    reason: '并发防重测试',
  });
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-race-1',
      decisionId: 'dec-race-other',
      sha: SHA_A,
      reason: '并发防重测试',
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-race-1',
      decisionId: 'dec-race-1',
      sha: SHA_A,
      reason: '换了理由的并发请求',
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-race-1-diff-reason',
      decisionId: 'dec-race-1',
      sha: SHA_A,
      reason: '异键异理由的并发请求',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );

  allowAcceptFinish.resolve();
  const [first, second, third] = await Promise.all([firstPromise, concurrentSame, concurrentSameDecision]);
  assert.equal(first.status, 'accepted');
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.equal(acceptCount, 1);
  assert.equal(recoverCount, 0);
  assert.deepEqual(fixture.store.pendingReviewRiskAcceptanceCommands(), []);
});

test('首请求仍在 inspect 尚未落库时，同 decisionId 异理由并发请求返回 409 而非静默复用在途回执', async t => {
  const inspectStarted = Promise.withResolvers();
  const allowInspectFinish = Promise.withResolvers();
  let inspectCount = 0;
  let acceptCount = 0;

  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      if (action === 'inspect') {
        inspectCount += 1;
        inspectStarted.resolve();
        await allowInspectFinish.promise;
        return {
          phase: 'awaiting-review-risk-decision',
          target: {repository: REPO, pr: null, sha: SHA_A},
          targetChanged: false,
          reviewCircuitBreaker: {sha: SHA_A},
        };
      }
      if (action === 'accept') {
        acceptCount += 1;
        return {status: 'accepted', sha: args.decision.sha, decisionId: args.decision.decisionId};
      }
      throw new Error('unexpected ' + action);
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb-inspect-race').client;
  const firstPromise = workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-inspect-1',
    decisionId: 'dec-inspect-1',
    sha: SHA_A,
    reason: '原始审计理由',
  });
  await inspectStarted.promise;

  // 尚未落盘时，同 source + 同 decisionId + 异 operationKey + 异 reason 必须 409，不得复用 firstPromise。
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-inspect-2',
      decisionId: 'dec-inspect-1',
      sha: SHA_A,
      reason: '篡改后的理由',
    }),
    {status: 409, code: 'review-risk-acceptance-conflict'},
  );
  // 同 operationKey + 异 reason 返回 409 idempotency-payload-mismatch。
  await assert.rejects(
    workbench.acceptReviewRisk(fixture.thread.threadId, {
      operationKey: 'op-inspect-1',
      decisionId: 'dec-inspect-1',
      sha: SHA_A,
      reason: '同键篡改后的理由',
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );
  // 同 decisionId + 异 operationKey + 同理由（含首尾空白归一化后一致）可并发复用原在途回执。
  const concurrentSameReason = workbench.acceptReviewRisk(fixture.thread.threadId, {
    operationKey: 'op-inspect-3',
    decisionId: 'dec-inspect-1',
    sha: SHA_A,
    reason: '  原始审计理由  ',
  });

  allowInspectFinish.resolve();
  const [first, joined] = await Promise.all([firstPromise, concurrentSameReason]);
  assert.equal(first.status, 'accepted');
  assert.equal(first.reason, '原始审计理由');
  assert.deepEqual(joined, first);
  assert.equal(inspectCount, 1);
  assert.equal(acceptCount, 1);
});
