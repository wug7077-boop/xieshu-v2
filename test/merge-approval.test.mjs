import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as communication from '@xieshu-v2/communication';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { mergeApprovalClient, recoverMergeApprovalCommands } from '../src/control/merge-approval-client.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  buildMergeApprovalRecord,
  matchesMergeApprovalRecord,
  normalizeMergeApprovalInput,
} from '../src/domain/merge-approval.mjs';
import { issueTaskId, taskApprovalFile } from '../src/domain/issue-task.mjs';

const REPO = 'Acme/Demo';
const REPO_LOWER = REPO.toLowerCase();
const SESSION = '11111111-1111-4111-8111-111111111111';
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const PR = 42;
const RUN_ID = 'run-v2-merge-001';

async function setupFixture(t, {open, writeApproval} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-merge-approval-'));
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
  const approvalFile = taskApprovalFile(stateRoot, taskId);
  const mergeApprovals = mergeApprovalClient(store, {open, ...(writeApproval && {writeApproval})});
  const service = communicationService(store, {storePath, mergeApprovals});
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

  return {dir, stateRoot, storePath, store, service, listening, thread, taskId, workflowId, approvalFile, clientFor};
}

function rawPost(urlString, {headers = {}, body = '{}'} = {}) {
  const url = new URL(urlString);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.once('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({status: res.statusCode, body: text ? JSON.parse(text) : null});
      });
    });
    req.once('error', reject);
    req.end(body);
  });
}

test('共享校验模块严格校验 decisionId 正则与 128 字符上限以及七字段原件格式', () => {
  const valid = normalizeMergeApprovalInput({
    operationKey: 'op-1',
    decisionId: 'a'.repeat(128),
    pr: 12,
    sha: SHA_A,
  });
  assert.equal(valid.decisionId.length, 128);

  for (const bad of ['', 'a'.repeat(129), '-starts-with-dash', 'line1\nline2', 'has space', 'bad/slash', 'x\x00y']) {
    assert.throws(() => normalizeMergeApprovalInput({
      operationKey: 'op-1', decisionId: bad, pr: 12, sha: SHA_A,
    }), {status: 400, code: 'invalid-decision-id'}, JSON.stringify(bad));
  }
  assert.throws(() => normalizeMergeApprovalInput({
    operationKey: 'op-1', decisionId: 'dec-1', pr: 0, sha: SHA_A,
  }), {status: 400, code: 'invalid-pr'});
  assert.throws(() => normalizeMergeApprovalInput({
    operationKey: 'op-1', decisionId: 'dec-1', pr: 1, sha: 'A'.repeat(40),
  }), {status: 400, code: 'invalid-sha'});
  assert.throws(() => normalizeMergeApprovalInput({
    operationKey: 'op-1', decisionId: 'dec-1', pr: 1, sha: SHA_A, extra: true,
  }), {status: 400, code: 'unknown-field'});

  const taskId = issueTaskId(REPO, 17);
  const record = buildMergeApprovalRecord({
    workflowId: taskId + '-intake',
    repository: REPO,
    pr: PR,
    sha: SHA_A,
    decisionId: 'dec-1',
    source: 'operator-workbench',
  });
  assert.deepEqual(record, {
    action: 'merge',
    workflowId: taskId,
    repository: REPO,
    pr: PR,
    sha: SHA_A,
    decisionId: 'dec-1',
    source: 'operator-workbench',
  });
  assert.equal(matchesMergeApprovalRecord(record, taskId + '-intake', {
    repository: REPO, pr: PR, sha: SHA_A, decisionId: 'dec-1', source: 'operator-workbench',
  }, {strictDecisionId: true}), true);
});

test('AC1–AC4: 合并批准核对实况、原子写原件、同决定幂等重放、异候选或已有决定返回 409 且原件不变', async t => {
  let phase = 'awaiting-approval';
  let currentPr = PR;
  let currentSha = SHA_A;
  const openCalls = [];
  const fixture = await setupFixture(t, {
    async open(reservation, action, args) {
      openCalls.push({workflowId: reservation.workflowId, runId: reservation.runId, action, args});
      if (action === 'inspect') {
        return {phase, target: {repository: REPO, pr: currentPr, sha: currentSha}, targetChanged: false};
      }
      if (action === 'approve') {
        phase = 'rechecking-for-merge';
        return {status: 'accepted', pr: args.approval.pr, sha: args.approval.sha};
      }
      throw new Error('unexpected action ' + action);
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb').client;

  // AC2: 提交错误 sha 或错误 pr 返回 409，不创建 approval.json。
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {operationKey: 'op-bad-sha', decisionId: 'dec-bad-1', pr: PR, sha: SHA_B}),
    {status: 409, code: 'merge-approval-candidate-mismatch'},
  );
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {operationKey: 'op-bad-pr', decisionId: 'dec-bad-2', pr: PR + 1, sha: SHA_A}),
    {status: 409, code: 'merge-approval-candidate-mismatch'},
  );
  await assert.rejects(stat(fixture.approvalFile), {code: 'ENOENT'});

  // AC1: 正常提交返回 accepted 回执，原子写入 7 字段原件且 source 非空。
  const first = await workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-1',
    decisionId: 'dec-merge-1',
    pr: PR,
    sha: SHA_A,
  });
  assert.equal(first.status, 'accepted');
  assert.equal(first.threadId, fixture.thread.threadId);
  assert.equal(first.workflowId, fixture.workflowId);
  assert.equal(first.runId, RUN_ID);
  assert.equal(first.repository, REPO);
  assert.equal(first.pr, PR);
  assert.equal(first.sha, SHA_A);
  assert.equal(first.decisionId, 'dec-merge-1');
  assert.equal(first.source, 'operator-workbench');
  assert.match(first.updateId, /^merge-approval-[a-f0-9]{64}$/);

  const persisted = JSON.parse(await readFile(fixture.approvalFile, 'utf8'));
  assert.deepEqual(persisted, {
    action: 'merge',
    workflowId: fixture.taskId,
    repository: REPO,
    pr: PR,
    sha: SHA_A,
    decisionId: 'dec-merge-1',
    source: 'operator-workbench',
  });
  assert.equal(matchesMergeApprovalRecord(persisted, fixture.workflowId, {
    repository: REPO, pr: PR, sha: SHA_A, decisionId: 'dec-merge-1', source: 'operator-workbench',
  }), true);
  assert.equal(phase, 'rechecking-for-merge');

  // 同 operationKey 异载荷返回 409。
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {operationKey: 'op-1', decisionId: 'dec-other', pr: PR, sha: SHA_A}),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );

  // AC3: Run 进入 rechecking-for-merge 后，同一 decisionId 用原 operationKey 或新 operationKey 重试均返回同一回执，不再向 Temporal 发 Update。
  const callsBeforeRetry = openCalls.length;
  const retrySameKey = await workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-1', decisionId: 'dec-merge-1', pr: PR, sha: SHA_A,
  });
  const retryNewKey = await workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-1-retry', decisionId: 'dec-merge-1', pr: PR, sha: SHA_A,
  });
  assert.deepEqual(retrySameKey, first);
  assert.deepEqual(retryNewKey, first);
  assert.equal(openCalls.length, callsBeforeRetry);

  // AC4: 本候选已有其他 decisionId 返回 409，原件内容不变。
  const rawBefore = await readFile(fixture.approvalFile, 'utf8');
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {operationKey: 'op-2', decisionId: 'dec-merge-2', pr: PR, sha: SHA_A}),
    {status: 409, code: 'merge-approval-conflict'},
  );
  assert.equal(await readFile(fixture.approvalFile, 'utf8'), rawBefore);

  // 返修后出现新候选（新 SHA）时，允许原子替换为新候选的批准原件。
  phase = 'awaiting-approval';
  currentSha = SHA_B;
  const second = await workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-new-sha', decisionId: 'dec-merge-sha-b', pr: PR, sha: SHA_B,
  });
  assert.equal(second.status, 'accepted');
  assert.equal(second.sha, SHA_B);
  assert.equal(JSON.parse(await readFile(fixture.approvalFile, 'utf8')).sha, SHA_B);
});

test('AC4: 先经 CLI 写入本候选批准原件时返回 409 且原件不被改写', async t => {
  const fixture = await setupFixture(t, {
    async open(_reservation, action) {
      if (action === 'inspect') {
        return {phase: 'awaiting-approval', target: {repository: REPO, pr: PR, sha: SHA_A}, targetChanged: false};
      }
      assert.fail('已有 CLI 原件时不应向 Temporal 发送 Update');
    },
  });
  const cliRecord = {
    action: 'merge',
    workflowId: fixture.taskId,
    repository: REPO,
    pr: PR,
    sha: SHA_A,
    decisionId: 'cli-decision-99',
    source: 'operator-cli',
  };
  await mkdir(path.dirname(fixture.approvalFile), {recursive: true});
  const originalContent = JSON.stringify(cliRecord, null, 2) + '\n';
  await writeFile(fixture.approvalFile, originalContent, 'utf8');

  const workbench = fixture.clientFor('workbench', 'wb').client;
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {operationKey: 'op-after-cli', decisionId: 'wb-decision-1', pr: PR, sha: SHA_A}),
    {status: 409, code: 'merge-approval-conflict'},
  );
  assert.equal(await readFile(fixture.approvalFile, 'utf8'), originalContent);
});

test('AC5: reader、未授权 merge-approval 的 source、agent(含 main-agent)、operator 与带 Origin 请求均返回 403', async t => {
  const openCalls = [];
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      openCalls.push(action);
      if (action === 'inspect') {
        return {phase: 'awaiting-approval', target: {repository: REPO, pr: PR, sha: SHA_A}, targetChanged: false};
      }
      return {status: 'accepted', pr: args.approval.pr, sha: args.approval.sha};
    },
  });
  const body = {operationKey: 'op-auth', decisionId: 'dec-auth-1', pr: PR, sha: SHA_A};
  const threadId = fixture.thread.threadId;

  const reader = fixture.clientFor('reader', 'reader', {threadId}).client;
  const sourcePlain = fixture.clientFor('source', 'source-plain', {threadId}).client;
  const sourceAnswerOnly = fixture.clientFor('source', 'source-answer', {threadId, userActions: ['answer']}).client;
  const sourceRiskOnly = fixture.clientFor('source', 'source-risk', {threadId, userActions: ['review-risk-acceptance']}).client;
  const sourceMerge = fixture.clientFor('source', 'source-merge', {threadId, userActions: ['merge-approval']}).client;
  const agent = fixture.clientFor('agent', 'agent', {threadId, session: SESSION}).client;
  const operator = fixture.clientFor('operator', 'operator').client;
  const workbench = fixture.clientFor('workbench', 'wb');

  for (const [label, fn] of [
    ['reader', () => reader.approveMerge(threadId, body)],
    ['source-plain', () => sourcePlain.approveMerge(threadId, body)],
    ['source-answer-only', () => sourceAnswerOnly.approveMerge(threadId, body)],
    ['source-risk-only', () => sourceRiskOnly.approveMerge(threadId, body)],
    ['agent-main-agent', () => agent.approveMerge(threadId, body, {entry: 'main-agent'})],
    ['agent-direct', () => agent.approveMerge(threadId, body)],
    ['operator', () => operator.approveMerge(threadId, body)],
  ]) {
    await assert.rejects(fn, {status: 403, code: 'scope-denied'}, label);
  }

  // 带 Origin 头一律返回 403。
  const withOrigin = await rawPost(`${fixture.listening.url}/v1/threads/${threadId}/merge-approvals`, {
    headers: {
      authorization: `Bearer ${workbench.token}`,
      origin: 'http://127.0.0.1:4328',
    },
    body: JSON.stringify(body),
  });
  assert.equal(withOrigin.status, 403);
  assert.equal(withOrigin.body.code, 'origin-rejected');
  assert.deepEqual(openCalls, []);

  // 显式授权 merge-approval 的 source 凭据可以办理，并记录对应 source 标识。
  const approved = await sourceMerge.approveMerge(threadId, body);
  assert.equal(approved.status, 'accepted');
  assert.match(approved.source, /^operator-source:/);
});

test('AC6: Update 发出后、回执落库前重启，启动恢复按原 updateId 取得同一回执且不重复写原件或重复发送', async t => {
  let writeCount = 0;
  let capturedUpdateId;
  const calls = [];
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      calls.push({action, updateId: args?.updateId});
      if (action === 'inspect') {
        return {phase: 'awaiting-approval', target: {repository: REPO, pr: PR, sha: SHA_A}, targetChanged: false};
      }
      if (action === 'approve') {
        capturedUpdateId = args.updateId;
        // 模拟 Update 已发出到 Temporal，但 4330 在收到回执落库前中断。
        throw new Error('simulated crash before persisting receipt');
      }
      throw new Error('unexpected ' + action);
    },
    async writeApproval(filePath, record) {
      writeCount += 1;
      await mkdir(path.dirname(filePath), {recursive: true});
      await writeFile(filePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb').client;
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {
      operationKey: 'op-crash',
      decisionId: 'dec-crash-1',
      pr: PR,
      sha: SHA_A,
    }),
    {status: 503, code: 'merge-approval-run-unavailable'},
  );
  assert.equal(writeCount, 1);
  assert.ok(capturedUpdateId);
  const beforeRestartStat = await stat(fixture.approvalFile);
  const beforeRestartContent = await readFile(fixture.approvalFile, 'utf8');
  const pending = fixture.store.pendingMergeApprovalCommands();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].updateId, capturedUpdateId);
  assert.equal(pending[0].fileWritten, true);

  // 模拟 4330 重启：启动恢复仅调用 recover，按原 updateId 取回同一回执，不重复写原件也不调用 approve。
  const recoveryCalls = [];
  await recoverMergeApprovalCommands(fixture.store, {
    async open(_reservation, action, args) {
      recoveryCalls.push({action, updateId: args.updateId, approval: args.approval});
      assert.equal(action, 'recover');
      assert.equal(args.updateId, capturedUpdateId);
      return {status: 'accepted', pr: PR, sha: SHA_A};
    },
  });
  assert.equal(recoveryCalls.length, 1);
  assert.equal(writeCount, 1);
  assert.equal(await readFile(fixture.approvalFile, 'utf8'), beforeRestartContent);
  assert.equal((await stat(fixture.approvalFile)).mtimeMs, beforeRestartStat.mtimeMs);
  assert.deepEqual(fixture.store.pendingMergeApprovalCommands(), []);

  // 恢复后再次以原键或同一 decisionId 查询/提交，直接返回同一回执且不再调用 Temporal。
  const callsAfterRecovery = calls.length;
  const replayed = await workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-crash',
    decisionId: 'dec-crash-1',
    pr: PR,
    sha: SHA_A,
  });
  assert.equal(replayed.status, 'accepted');
  assert.equal(replayed.updateId, capturedUpdateId);
  assert.equal(replayed.decisionId, 'dec-crash-1');
  assert.equal(calls.length, callsAfterRecovery);
});

test('工作台同源代理放行 merge-approvals 路由并拒绝跨源或非 JSON 请求', async t => {
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      if (action === 'inspect') {
        return {phase: 'awaiting-approval', target: {repository: REPO, pr: PR, sha: SHA_A}, targetChanged: false};
      }
      return {status: 'accepted', pr: args.approval.pr, sha: args.approval.sha};
    },
  });
  const wb = fixture.clientFor('workbench', 'wb-proxy');
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  await ctx.plugin(communication, {api: fixture.listening.url, credentialFile: wb.file});

  const route = `${origin}/xieshu/communication/api/threads/${fixture.thread.threadId}/merge-approvals`;
  const payload = {operationKey: 'op-proxy-1', decisionId: 'dec-proxy-1', pr: PR, sha: SHA_A};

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
  assert.equal(receipt.source, 'operator-workbench');
});

test('轮询恢复与同决定并发请求不会删除或双写在途的 file_written=0 合并批准', async t => {
  const writeStarted = Promise.withResolvers();
  const allowWriteFinish = Promise.withResolvers();
  let writeCount = 0;
  let approveCount = 0;
  let recoverCount = 0;
  const fixture = await setupFixture(t, {
    async open(_reservation, action, args) {
      if (action === 'inspect') {
        return {phase: 'awaiting-approval', target: {repository: REPO, pr: PR, sha: SHA_A}, targetChanged: false};
      }
      if (action === 'approve') {
        approveCount += 1;
        return {status: 'accepted', pr: args.approval.pr, sha: args.approval.sha};
      }
      if (action === 'recover') {
        recoverCount += 1;
        return {status: 'accepted', pr: args.approval.pr, sha: args.approval.sha};
      }
      throw new Error('unexpected ' + action);
    },
    async writeApproval(filePath, record) {
      writeCount += 1;
      writeStarted.resolve();
      await allowWriteFinish.promise;
      await mkdir(path.dirname(filePath), {recursive: true});
      await writeFile(filePath, JSON.stringify(record, null, 2) + '\n', 'utf8');
    },
  });

  const workbench = fixture.clientFor('workbench', 'wb-race').client;
  const body = {operationKey: 'op-race-1', decisionId: 'dec-race-1', pr: PR, sha: SHA_A};

  const firstPromise = workbench.approveMerge(fixture.thread.threadId, body);
  await writeStarted.promise;

  // 此时 SQLite 中已有 (status='pending', file_written=0) 行，模拟 3.5s pollWakes 与同键并发请求同时到达。
  const pendingBeforePoll = fixture.store.pendingMergeApprovalCommands();
  assert.equal(pendingBeforePoll.length, 1);
  assert.equal(pendingBeforePoll[0].fileWritten, false);

  await recoverMergeApprovalCommands(fixture.store, {
    async open() { assert.fail('在途请求不应被轮询恢复接管'); },
  });
  await recoverMergeApprovalCommands(fixture.store, {
    startup: true,
    async open() { assert.fail('在途请求即使在 startup 恢复中也不应被删除或接管'); },
  });
  assert.equal(fixture.store.pendingMergeApprovalCommands().length, 1);

  const concurrentSame = workbench.approveMerge(fixture.thread.threadId, body);
  const concurrentSameDecision = workbench.approveMerge(fixture.thread.threadId, {
    operationKey: 'op-race-1-dup',
    decisionId: 'dec-race-1',
    pr: PR,
    sha: SHA_A,
  });
  await assert.rejects(
    workbench.approveMerge(fixture.thread.threadId, {
      operationKey: 'op-race-1',
      decisionId: 'dec-race-other',
      pr: PR,
      sha: SHA_A,
    }),
    {status: 409, code: 'idempotency-payload-mismatch'},
  );

  allowWriteFinish.resolve();
  const [first, second, third] = await Promise.all([firstPromise, concurrentSame, concurrentSameDecision]);
  assert.equal(first.status, 'accepted');
  assert.deepEqual(second, first);
  assert.deepEqual(third, first);
  assert.equal(writeCount, 1);
  assert.equal(approveCount, 1);
  assert.equal(recoverCount, 0);
  assert.deepEqual(fixture.store.pendingMergeApprovalCommands(), []);
  const persisted = JSON.parse(await readFile(fixture.approvalFile, 'utf8'));
  assert.equal(persisted.decisionId, 'dec-race-1');
});

test('跨进程重启恢复区分未过期宽限、无原件清理与 rename 后崩溃补恢复', async t => {
  const fixture = await setupFixture(t, {
    async open() { assert.fail('本测试直接验证独立连接的重启恢复'); },
  });

  // 1. 模拟另一进程刚刚插入 (file_written=0) 且尚未落盘：周期轮询在宽限期内保留，startup 或超宽限期后清理。
  const rowNoFile = fixture.store.reserveMergeApprovalCommand({
    threadId: fixture.thread.threadId,
    runId: RUN_ID,
    operationKey: 'op-stale-no-file',
    decisionId: 'dec-stale-no-file',
    pr: PR,
    sha: SHA_A,
    updateId: 'merge-approval-stale-no-file',
    payload: {repository: REPO, pr: PR, sha: SHA_A, decisionId: 'dec-stale-no-file', source: 'operator-workbench'},
  }).row;
  assert.equal(rowNoFile.fileWritten, false);

  const freshStore = openProjectStore(fixture.storePath);
  t.after(() => freshStore.close());
  await recoverMergeApprovalCommands(freshStore, {
    staleFileWriteMs: 60_000,
    now: () => Date.parse(rowNoFile.updatedAt) + 5_000,
    async open() { assert.fail('未过期且未写盘行不应触发 Temporal 调用'); },
  });
  assert.equal(freshStore.pendingMergeApprovalCommands().length, 1);

  await recoverMergeApprovalCommands(freshStore, {
    startup: true,
    async open() { assert.fail('磁盘无原件的启动清理不应触发 Temporal 调用'); },
  });
  assert.deepEqual(freshStore.pendingMergeApprovalCommands(), []);

  // 2. 模拟原进程在 rename 写入 approval.json 之后、markMergeApprovalFileWritten 之前崩溃：
  //    重启恢复核对磁盘原件匹配后补记 file_written=1 并沿原 updateId 恢复，不遗留孤立原件锁死候选。
  const rowAfterRename = fixture.store.reserveMergeApprovalCommand({
    threadId: fixture.thread.threadId,
    runId: RUN_ID,
    operationKey: 'op-crash-after-rename',
    decisionId: 'dec-crash-after-rename',
    pr: PR,
    sha: SHA_A,
    updateId: 'merge-approval-crash-after-rename',
    payload: {repository: REPO, pr: PR, sha: SHA_A, decisionId: 'dec-crash-after-rename', source: 'operator-workbench'},
  }).row;
  await mkdir(path.dirname(fixture.approvalFile), {recursive: true});
  await writeFile(fixture.approvalFile, JSON.stringify(buildMergeApprovalRecord({
    workflowId: fixture.workflowId,
    repository: REPO,
    pr: PR,
    sha: SHA_A,
    decisionId: 'dec-crash-after-rename',
    source: 'operator-workbench',
  }), null, 2) + '\n', 'utf8');

  const recoveredCalls = [];
  await recoverMergeApprovalCommands(freshStore, {
    startup: true,
    async open(_reservation, action, args) {
      recoveredCalls.push({action, updateId: args.updateId});
      return {status: 'accepted', pr: PR, sha: SHA_A};
    },
  });
  assert.deepEqual(recoveredCalls, [{action: 'recover', updateId: rowAfterRename.updateId}]);
  assert.deepEqual(freshStore.pendingMergeApprovalCommands(), []);
  const saved = freshStore.mergeApprovalCommand({
    threadId: fixture.thread.threadId,
    runId: RUN_ID,
    operationKey: 'op-crash-after-rename',
  });
  assert.equal(saved.status, 'applied');
  assert.equal(saved.fileWritten, true);
  assert.equal(saved.result.decisionId, 'dec-crash-after-rename');
});
