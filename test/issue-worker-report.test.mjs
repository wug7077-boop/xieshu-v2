import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {communicationThreadId} from '../src/domain/communication.mjs';
import {WORKER_REPORT_SUBJECT} from '../src/domain/issue-worker-report.mjs';
import {REVIEW_REPORT_SUBJECT} from '../src/domain/issue-review.mjs';
import {grantAccess} from '../src/control/communication-access.mjs';
import {runCommunicationHook} from '../src/control/communication-hook.mjs';
import {communicationClient, listenCommunication} from '../src/control/communication-http.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {collectIssueWorkerMail} from '../src/control/issue-worker-mail.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';

import {wakeGateway} from '../src/control/wake-gateway.mjs';

const repository = 'org/report-fixture';
const session = number => `00000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const mainSession = session(1);
const otherSession = session(2);
const nativeRun = 'run_fixture';
const at = '2026-11-28T09:05:12Z';
const sha = 'a'.repeat(40);
const expectedMailbox = `run:${nativeRun}`;

function assignment(issue, slot, workerSession, main = mainSession) {
  const {threadId} = communicationThreadId(repository, {issue});
  const operationId = `operation-${issue}-${slot ?? 'test'}`;
  const worktreeId = `worktree-${operationId}`;
  const assignee = {runId: nativeRun, taskId: `task_${operationId}`, dispatchId: `ctx_${operationId}`,
    sessionId: workerSession, worktreeId, sender: {handle: `structworker_${operationId}`,
      paneKey: `structured-agent-session-${workerSession}:${session(99)}`}};
  return {threadId, repository, issue, operationId, status: 'assigned', owner: {mainSessionId: main, runId: `intake-${issue}`},
    target: {id: worktreeId}, scope: {kind: slot ? 'candidate' : 'test', baseSha: 'c'.repeat(40)}, assignee,
    ...(slot && {slot, round: 'r1'})};
}

function mail(record, id, state, {key = id, note = `Worker ${state}`, outputs = [], candidate, plain} = {}) {
  const {taskId, dispatchId, sender, sessionId} = record.assignee;
  const type = state === 'done' ? 'worker_done' : state === 'needs_input' ? 'question' : 'status';
  const report = {sessionId, state, note, outputs};
  return {id, run_id: nativeRun, to_handle: expectedMailbox, delivery_contract: 'current_delivery',
    from_handle: sender.handle, sender_pane_key: sender.paneKey, subject: plain ? '原生完成样例' : WORKER_REPORT_SUBJECT,
    type, sequence: Number(id.split('-').at(-1)), created_at: at,
    payload: JSON.stringify({taskId, dispatchId, ...(type === 'worker_done' && {outcome: 'succeeded'}), ...plain}),
    body: plain ? note : JSON.stringify({key, delegationId: record.operationId, report, candidate})};
}

// #408: Orca generated the escalation itself. It carried a handle and session but no sender pane.
function escalation(record, id, overrides = {}) {
  const {taskId, dispatchId, sender, sessionId} = record.assignee;
  return {...mail(record, id, 'stuck'), type: 'escalation', sender_pane_key: null,
    subject: 'Worker stopped on an error without reporting', body: 'untrusted-body',
    payload: JSON.stringify({taskId, dispatchId, handle: sender.handle, sessionId, turnOutcome: 'failure',
      failureKind: 'providerResponseFailed', error: 'untrusted-error', requestId: 'untrusted-request', ...overrides})};
}

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worker-report-'));
  const filename = path.join(temp, 'registry.sqlite');
  const store = openProjectStore(filename);
  store.put({profile: {repository}, state: 'active'});
  const A = assignment(111, 'A', session(11));
  const B = assignment(111, 'B', session(12));
  // Both issues can have assignments in a shared native coordinator Run.
  const foreign = assignment(112, 'A', session(13), otherSession);
  const state = {mail: [], reads: [], dispatchReads: [], cap: Infinity, offline: false};
  const run = async (_program, args) => {
    const option = flag => args[args.indexOf(flag) + 1];
    const action = args.slice(0, 2).join(' ');
    assert.ok(args.includes('--full'));
    let result;
    if (action === 'orchestration inbox') {
      assert.equal(option('--terminal'), expectedMailbox);
      const limit = Number(option('--limit'));
      state.reads.push(limit);
      if (state.offline) throw Error('Orca 已退出');
      const messages = state.mail.toReversed().slice(0, Math.min(limit, state.cap));
      result = {messages, count: messages.length};
    } else {
      assert.equal(action, 'orchestration dispatch-show');
      const taskId = option('--task');
      state.dispatchReads.push(taskId);
      const {assignee} = state.legacy;
      assert.equal(taskId, assignee.taskId);
      result = {dispatch: {id: assignee.dispatchId, runId: assignee.runId, taskId,
        assigneeHandle: assignee.sender.handle, assigneePaneKey: assignee.sender.paneKey}};
    }
    return JSON.stringify({ok: true, result});
  };

  const service = communicationService(store, {run});
  for (const record of [A, B, foreign]) store.putIssueDelegation(record);
  for (const {issue, owner} of [A, foreign]) service.bind({repository, issue, session: owner.mainSessionId});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => {
    await listening.close();
    store.close();
    await rm(temp, {recursive: true, force: true});
  });
  const env = {XIESHU_COMMUNICATION_HOME: path.join(temp, 'grants')};
  async function client(role, scope) {
    const {file} = grantAccess(store, {role, repository, api: listening.url, env, ...scope});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    return communicationClient(listening.url, {token, session: scope?.session});
  }
  const id = A.threadId;
  return {A, B, foreign, id, state, store, service, filename, run, env,
    main: await client('agent', {threadId: id, session: mainSession}),
    other: await client('agent', {threadId: foreign.threadId, session: otherSession}),
    user: await client('workbench'), reader: await client('reader', {threadId: id})};
}

test('AC1/AC2/AC4 AO reports use original native sender, recipient and delegation and deduplicate by report key', async t => {
  const {A, B, foreign, id, state, main, other, user} = await fixture(t);
  const outputs = [
    {kind: 'artifact', reference: 'test/results.txt', label: '回归结果'},
    {kind: 'pr_created', reference: 'https://github.com/org/report-fixture/pull/8'},
    {kind: 'pr_reviewed', reference: 'https://gitlab.com/team/repo/-/merge_requests/9'},
  ];
  const candidate = `XIESHU_CANDIDATE ${id} ${sha}`;
  const first = mail(A, 'msg-1', 'checkpoint', {outputs});
  const done = mail(A, 'msg-4', 'done', {outputs, candidate});
  state.mail.push(first, mail(B, 'msg-2', 'needs_input'), mail(B, 'msg-3', 'stuck'), done);
  const collected = await Promise.all([main.collectWorkerReports(id), main.collectWorkerReports(id)]);
  assert.equal(collected[0].received + collected[1].received, 4);
  assert.equal(collected[0].duplicates + collected[1].duplicates, 4);
  const view = await user.view(id);
  assert.deepEqual(view.events.map(event => event.report.state), ['checkpoint', 'needs_input', 'stuck', 'done']);
  assert.equal(view.requests.length, 0);
  for (const event of view.events) {
    const original = event.report.delegationId === A.operationId ? A : B;
    assert.equal(event.actor.session, original.assignee.sessionId);
    assert.equal(event.report.owner.mainSessionId, mainSession);
    assert.equal(event.report.owner.runId, original.owner.runId);
    assert.equal(event.report.source.dispatchId, original.assignee.dispatchId);
    assert.equal(event.report.source.runId, nativeRun);
    assert.equal(event.report.worktreeId, original.target.id);
    assert.equal(event.report.note, `Worker ${event.report.state}`);
  }
  assert.deepEqual(view.events[0].report.outputs, outputs);
  assert.deepEqual(view.events.at(-1).report.candidate, {reportFor: id, sha});

  const forged = {...mail(B, 'msg-5', 'checkpoint'), sender_pane_key: A.assignee.sender.paneKey};
  const wrongSession = mail(A, 'msg-6', 'checkpoint');
  const wrongBody = JSON.parse(wrongSession.body);
  wrongBody.report.sessionId = B.assignee.sessionId;
  wrongSession.body = JSON.stringify(wrongBody);
  const wrongDelegation = mail(A, 'msg-7', 'checkpoint');
  wrongDelegation.body = JSON.stringify({...JSON.parse(wrongDelegation.body), delegationId: B.operationId});
  state.mail.push(forged, wrongSession, wrongDelegation, mail(foreign, 'msg-8', 'checkpoint'),
    {...mail(A, 'msg-9', 'checkpoint'), to_handle: 'run:elsewhere'},
    mail(A, 'msg-10', 'checkpoint', {outputs, key: 'msg-1'}),
    mail(A, 'msg-11', 'checkpoint', {outputs, key: 'msg-1', note: '变更了首次报告'}),
    mail(A, 'msg-12', 'done', {candidate: `XIESHU_CANDIDATE ${foreign.threadId} ${sha}`}),
    mail(A, 'msg-13', 'done', {candidate: `XIESHU_CANDIDATE ${id} ${sha.slice(0, 7)}`}),
    mail(A, 'msg-14', 'checkpoint', {note: ' '}),
    mail(A, 'msg-15', 'future_state'),
    mail(A, 'msg-16', 'stuck', {outputs: [{kind: 'pr', reference: 'https://github.com/org/repo/pull/1'}]}),
    mail(A, 'msg-17', 'stuck', {outputs: [{kind: 'pr_reviewed', reference: 'https://github.com/org/repo'}]}),
    mail(A, 'msg-18', 'stuck', {outputs: [{kind: 'artifact', reference: ''}]}),
    mail(A, 'msg-19', 'done'));
  for (const messageId of ['msg-5', 'msg-6', 'msg-7']) {
    await assert.rejects(main.collectWorkerReports(id, {messageId}), {status: 403, code: 'report-owner-mismatch'});
  }
  for (const messageId of ['msg-8', 'msg-9']) {
    await assert.rejects(main.collectWorkerReports(id, {messageId}), {status: 404, code: 'worker-report-not-found'});
  }
  await assert.rejects(other.collectWorkerReports(id), {status: 403, code: 'scope-denied'});
  await assert.rejects(user.collectWorkerReports(id), {status: 403, code: 'scope-denied'});
  assert.equal((await main.collectWorkerReports(id, {messageId: 'msg-10'})).duplicates, 1);
  await assert.rejects(main.collectWorkerReports(id, {messageId: 'msg-11'}), {status: 409, code: 'idempotency-payload-mismatch'});
  const rejected = (await main.collectWorkerReports(id)).rejected;
  assert.deepEqual(rejected.slice(-8).map(error => error.code), ['wrong-report-candidate', 'wrong-report-candidate',
    'invalid-worker-report', 'invalid-worker-report', 'invalid-report-output', 'invalid-report-output',
    'invalid-worker-report', 'report-candidate-required']);
  assert.equal((await user.view(id)).events.length, 4);
  assert.deepEqual((await other.workerReports(foreign.threadId)).reports, []);
});

test('AC3/AC5/AC6 main receives and notifies only in the three issue cases, with durable per-delegation readback', async t => {
  const {A, B, id, state, main, user, reader, foreign, store, env, filename, run} = await fixture(t);
  // 交付通知和待裁决提醒从绑定起即向两端呈现。
  const done = mail(A, 'msg-1', 'done', {candidate: `XIESHU_CANDIDATE ${id} ${sha}`,
    outputs: [{kind: 'artifact', reference: 'reports/a.json'}]});
  state.mail.push(done, mail(B, 'msg-2', 'checkpoint', {outputs: [{kind: 'artifact', reference: 'reports/b.txt'}]}));
  const hookEnv = {...env, ORCA_AGENT_SESSION_ID: mainSession};
  const {delivery} = await runCommunicationHook({agent: 'codex', eventName: 'UserPromptSubmit', env: hookEnv,
    payload: {prompt: '──── From: WORKER ────\n内部收件', session_id: 'native-main', turn_id: 'native-report'}});
  assert.deepEqual(delivery.pending.map(event => event.report.state), ['done', 'checkpoint']);
  assert.match(delivery.context, /receive-report/);
  assert.match(delivery.context, /notify-report/);
  const before = await user.view(id);
  assert.deepEqual(before.events.map(event => event.type), ['worker.reported', 'worker.reported']);
  assert.deepEqual(before.requests, []);
  const a = before.events[0].sequence;
  await main.confirmRead(id, before.thread.lastSequence);
  const stopped = await runCommunicationHook({agent: 'codex', eventName: 'Stop', env: hookEnv,
    payload: {session_id: 'native-main', turn_id: 'native-report'}});
  assert.equal(stopped.output.decision, 'block');
  assert.match(stopped.output.reason, new RegExp(`communication receive-report.*--sequence ${a}`));
  assert.equal((await main.workerReports(id, A.operationId)).reports[0].received, null);
  await assert.rejects(user.receiveWorkerReport(id, a, {note: '工作台用户不能核收'}), {status: 403});
  const received = await main.receiveWorkerReport(id, a, {note: '已核 A 的 SHA，B 继续验证'});
  assert.equal(received.actor.session, mainSession);
  assert.equal((await main.receiveWorkerReport(id, a, {note: '已核 A 的 SHA，B 继续验证'})).eventId, received.eventId);

  state.mail.push(mail(B, 'msg-3', 'needs_input'), mail(B, 'msg-4', 'stuck'));
  await main.collectWorkerReports(id);
  const report = (await main.workerReports(id, B.operationId)).reports;
  const question = {reason: 'user-decision', question: '采用哪项验收口径？', options: ['方案一', '方案二']};
  await assert.rejects(user.notifyWorkerReport(id, report[1].sequence, question), {status: 403});
  const asked = await main.notifyWorkerReport(id, report[1].sequence, question);
  assert.equal(asked.notice.channel, 'parallel');
  assert.equal(asked.actor.session, mainSession);
  const sessionContext = async () => (await runCommunicationHook({agent: 'codex', eventName: 'SessionStart',
    env: hookEnv, payload: {session_id: 'native-main'}})).delivery.context;
  assert.match(await sessionContext(), /采用哪项验收口径.*方案一.*方案二/);
  assert.deepEqual((await user.view(id)).requests[0].options, question.options);
  await user.answer(id, asked.request.requestId, {operationKey: 'choose-1', answer: {option: '方案一'}});
  assert.equal((await main.decision(id, asked.request.decisionKey)).reply.resolution.answer.option, '方案一');

  putSetting(store, 'interaction.operatorChannel', 'main-agent');
  const impact = {reason: 'commitment-at-risk', commitment: '按原定日期提交', impact: '外部验证受阻，原日期受影响'};
  const warned = await main.notifyWorkerReport(id, report[2].sequence, impact);
  assert.equal(warned.notice.channel, 'parallel');
  assert.match(warned.message.text, /按原定日期提交.*原日期受影响/s);
  assert.equal(warned.actor.session, mainSession);
  assert.equal((await main.notifyWorkerReport(id, report[1].sequence, question)).eventId, asked.eventId);
  assert.equal((await main.notifyWorkerReport(id, report[2].sequence, impact)).eventId, warned.eventId);

  putSetting(store, 'interaction.operatorChannel', 'workbench');
  await assert.rejects(main.notifyWorkerReport(id, a, {reason: 'issue-ready', text: 'A 已交卷', receipts: []}),
    {status: 422, code: 'delivery-receipt-required'});
  const ready = {reason: 'issue-ready', text: '整单通过模拟业务验收', receipts: [
    {kind: 'merge', url: 'https://github.com/org/report-fixture/pull/9'},
    {kind: 'deployment', url: 'https://example.test/releases/fixture-9'},
  ]};
  const delivered = await main.notifyWorkerReport(id, a, ready);
  assert.deepEqual(delivered.message.delivery.receipts, ready.receipts);
  assert.equal(delivered.notice.channel, 'parallel');
  assert.equal(delivered.actor.session, mainSession);
  const context = await sessionContext();
  assert.match(context, /交付通知.*原日期受影响.*交付通知.*整单通过模拟业务验收/s);
  assert.doesNotMatch(context, /仍在待答的请求/);
  assert.equal((await main.notifyWorkerReport(id, report[2].sequence, ready)).eventId, delivered.eventId);

  state.mail.push({...done, id: 'msg-5', sequence: 5});
  assert.equal((await main.collectWorkerReports(id, {messageId: 'msg-5'})).duplicates, 1);
  state.offline = true;
  const reopened = openProjectStore(filename, {readOnly: true});
  t.after(() => reopened.close());
  const [byA, byB] = await Promise.all([reader.workerReports(id, A.operationId), reader.workerReports(id, B.operationId)]);
  const replayA = communicationService(reopened, {run}).workerReports(id, A.operationId, {role: 'reader'});
  assert.deepEqual(byA, replayA);
  assert.equal(byA.reports[0].received.eventId, received.eventId);
  assert.equal(byA.reports[0].eventId, before.events[0].eventId);
  assert.equal(byA.reports[0].report.outputs[0].reference, 'reports/a.json');
  assert.equal(byB.reports[0].report.outputs[0].reference, 'reports/b.txt');
  assert.deepEqual(byB.reports.map(item => item.report.state), ['checkpoint', 'needs_input', 'stuck']);
  assert.deepEqual(await reader.workerReports(id, B.operationId), byB);
  await assert.rejects(reader.workerReports(foreign.threadId), {status: 403, code: 'scope-denied'});
  const final = await user.view(id);
  assert.equal(final.events.filter(event => event.type === 'worker.reported').length, 4);
  assert.deepEqual(final.events.filter(event => event.notice).map(event => event.eventId),
    [asked.eventId, warned.eventId, delivered.eventId]);
});

test('AC1/AC2 exact native ID recovers outside the first inbox window and replays from SQLite after Orca exit', async t => {
  const {id, A, main, state, store, filename, run} = await fixture(t);
  const legacy = assignment(A.issue, null, session(15));
  state.legacy = legacy;
  const {sender, ...previousAssignee} = legacy.assignee;
  store.putIssueDelegation({...legacy, assignee: previousAssignee});
  const original = mail(legacy, 'msg-1', 'done', {note: '已核对固定 Git blob', plain: {reportPath: 'reports/native.json'}});
  state.mail.push(original, ...Array.from({length: 201}, (_, index) => ({...original, id: `noise-${index + 2}`,
    sequence: index + 2, type: 'status', subject: '普通信件', body: '其他任务的在途消息'})));
  state.cap = 200;
  await assert.rejects(main.collectWorkerReports(id, {messageId: original.id}), {status: 503, code: 'worker-mail-incomplete'});
  assert.deepEqual(state.reads, [200, 400]);
  assert.equal((await main.workerReports(id)).reports.length, 0);

  state.cap = Infinity;
  state.reads.length = 0;
  const result = await main.collectWorkerReports(id, {messageId: original.id});
  assert.deepEqual(state.reads, [200, 400]);
  assert.deepEqual(state.dispatchReads, [legacy.assignee.taskId]);
  assert.equal(result.received, 1);
  const [saved] = (await main.workerReports(id)).reports;
  assert.equal(saved.report.source.messageId, original.id);
  assert.equal(saved.report.note, original.body);
  assert.equal(saved.report.outputs[0].reference, 'reports/native.json');

  state.offline = true;
  const reopened = openProjectStore(filename);
  t.after(() => reopened.close());
  const retry = communicationService(reopened, {run}).collectWorkerReports(id, {messageId: original.id}, {role: 'agent', session: mainSession});
  assert.equal((await retry).duplicates, 1);
  assert.deepEqual(state.reads, [200, 400]);
  assert.equal((await main.workerReports(id)).reports.length, 1);
});

test('#389 A3: #408 形态的审查告警只进时间线，离线收件仍只认正式结论', async t => {
  const {B, service, store, state, main, user, id, run, filename} = await fixture(t);
  const review = {...B, scope: {...B.scope, kind: 'review', review: {mode: 'full'}}};
  store.putIssueDelegation(review);
  const original = escalation(review, 'msg-1');
  state.mail.push(original);
  const offline = openProjectStore(filename, {readOnly: true});
  t.after(() => offline.close());
  const conclusions = [];
  const readReview = () => collectIssueWorkerMail(offline, offline.communicationThread(id), {}, (_, report) => {
    conclusions.push(report);
    return {duplicate: false};
  }, {operationId: review.operationId, run});
  assert.equal((await readReview()).received, 0);
  const before = await main.view(id);
  await service.collectWakeReports();
  const view = await user.view(id);
  assert.deepEqual(view.events.map(item => item.type), ['worker.alerted']);
  const [event] = view.events;
  assert.equal(event.timelineOnly, true);
  assert.deepEqual(event.actor, {role: 'control'});
  assert.deepEqual(event.alert, {delegationId: review.operationId, role: 'reviewer', reason: 'providerResponseFailed',
    source: {messageId: original.id, runId: nativeRun, taskId: review.assignee.taskId,
      dispatchId: review.assignee.dispatchId, at, sequence: 1}});
  assert.doesNotMatch(JSON.stringify(store.communicationEvents(id)), /untrusted|Worker stopped/);
  assert.deepEqual(view.driveState, before.driveState);
  assert.deepEqual(store.pendingWakeOutbox(id), []);
  assert.deepEqual(service.stopContext(mainSession, {}, {role: 'agent', session: mainSession}).pending, []);
  assert.deepEqual((await main.workerReports(id)).reports, []);
  assert.deepEqual(store.issueDelegations(id).find(d => d.operationId === B.operationId), review);
  assert.deepEqual((await main.events(id, 0)).events, view.events);
  await assert.rejects(main.receiveWorkerReport(id, 1, {note: '尝试核收告警'}), {code: 'worker-report-not-found'});

  const conclusion = {delegationId: review.operationId, sha: review.scope.baseSha, sessionId: review.assignee.sessionId,
    checks: [{criterion: 'AC3', result: '通过', evidence: '记录'}], findings: []};
  state.mail.push({...mail(review, 'msg-2', 'done'), subject: REVIEW_REPORT_SUBJECT, body: JSON.stringify(conclusion)});
  assert.equal((await readReview()).received, 1);
  assert.deepEqual(conclusions.map(item => item.sha), [review.scope.baseSha]);
  assert.equal(store.communicationLastSequence(id), 1);
  const result = await main.collectWorkerReports(id);
  assert.equal(result.received, 1);
  assert.equal(result.alertDuplicates, 1);
  assert.deepEqual((await main.view(id)).events.map(item => item.type), ['worker.alerted', 'review.reported']);
  assert.deepEqual(store.pendingWakeOutbox(id).map(row => row.itemIds), [['review:2']]);
});

test('#389 A3: 告警按邮件和派发原因分别去重，重启后可以按原邮件离线核对', async t => {
  const {A, B, store, state, main, id, run, filename} = await fixture(t);
  const unknown = {...escalation(A, 'msg-3', {failureKind: 'untrusted-kind', turnOutcome: 'untrusted-outcome'}),
    subject: 'untrusted-subject', created_at: 'untrusted-time'};
  state.mail.push(escalation(A, 'msg-1'), escalation(A, 'msg-2'), unknown, escalation(B, 'msg-4'));
  const results = await Promise.all([main.collectWorkerReports(id), main.collectWorkerReports(id)]);
  assert.equal(results[0].alerts + results[1].alerts, 3);
  assert.equal(results[0].alertDuplicates + results[1].alertDuplicates, 5);
  for (const result of results) {
    assert.equal(result.received, 0);
    assert.equal(result.duplicates, 0);
    assert.deepEqual(result.rejected, []);
  }
  const events = store.communicationEvents(id);
  assert.deepEqual(events.map(e => [e.alert.role, e.alert.source.messageId, e.alert.reason]), [
    ['worker', 'msg-1', 'providerResponseFailed'], ['worker', 'msg-3', 'escalation'], ['worker', 'msg-4', 'providerResponseFailed'],
  ]);
  assert.doesNotMatch(JSON.stringify(events), /untrusted/);
  assert.deepEqual(store.pendingWakeOutbox(id), []);
  state.offline = true;
  const reads = state.reads.length;
  const reopened = openProjectStore(filename);
  t.after(() => reopened.close());
  const service = communicationService(reopened, {run});
  for (const messageId of ['msg-1', 'msg-2']) {
    const replay = await service.collectWorkerReports(id, {messageId}, {role: 'agent', session: mainSession});
    assert.equal(replay.alertDuplicates, 1);
    assert.equal(replay.received, 0);
    assert.equal(replay.duplicates, 0);
  }
  assert.equal(state.reads.length, reads);
  assert.deepEqual(reopened.communicationEvents(id), events);
});

test('#389 A3: 错归属和冒用的无窗格告警不入库，结构化 escalation 仍按原规则核收', async t => {
  const {A, B, foreign, id, state, main, store} = await fixture(t);
  const structured = {...mail(B, 'msg-9', 'stuck'), type: 'escalation'};
  state.mail.push({...escalation(A, 'msg-1'), from_handle: B.assignee.sender.handle},
    {...escalation(A, 'msg-2'), sender_pane_key: B.assignee.sender.paneKey},
    escalation(A, 'msg-3', {sessionId: B.assignee.sessionId}), escalation(A, 'msg-4', {handle: B.assignee.sender.handle}),
    escalation(A, 'msg-5', {sessionId: undefined}), escalation(foreign, 'msg-6'),
    {...escalation(A, 'msg-7'), to_handle: 'run:wrong'}, escalation(A, 'msg-8', {taskId: B.assignee.taskId}),
    structured, {...structured, id: 'msg-10', sender_pane_key: null, sequence: 10});
  const result = await main.collectWorkerReports(id);
  assert.equal(result.alerts, 0);
  assert.equal(result.received, 1);
  assert.deepEqual(result.rejected.map(e => e.messageId), ['msg-1', 'msg-2', 'msg-3', 'msg-4', 'msg-5', 'msg-10']);
  assert.ok(result.rejected.every(e => e.code === 'report-owner-mismatch'));
  assert.deepEqual(store.communicationEvents(id).map(e => e.report.state), ['stuck']);
  assert.deepEqual(store.pendingWakeOutbox(id).map(row => row.itemIds), [['worker-report:1']]);
});

test('#389 A3: 告警写入失败不阻塞同批报告，原件可以重试，写入前复核委托', async t => {
  const {A, B, store, state, main, id, run} = await fixture(t);
  const original = escalation(A, 'msg-1');
  state.mail.push(original, mail(B, 'msg-2', 'checkpoint'));
  const append = store.appendCommunicationEvent.bind(store);
  store.appendCommunicationEvent = event => {
    if (event.type === 'worker.alerted') throw Error('untrusted-failure');
    return append(event);
  };
  const result = await main.collectWorkerReports(id);
  assert.equal(result.received, 1);
  assert.equal(result.alerts, 0);
  assert.equal(result.rejected[0].code, 'worker-alert-unavailable');
  assert.doesNotMatch(JSON.stringify(result), /untrusted/);
  await assert.rejects(main.collectWorkerReports(id, {messageId: original.id}), {status: 503, code: 'worker-alert-unavailable'});
  store.appendCommunicationEvent = append;
  assert.equal((await main.collectWorkerReports(id, {messageId: original.id})).alerts, 1);
  const late = {...escalation(B, 'msg-3'), sender_pane_key: B.assignee.sender.paneKey};
  state.mail.push(late);
  const service = communicationService(store, {run: async (...args) => {
    const reply = await run(...args);
    store.putIssueDelegation({...B, status: 'withdrawn'});
    return reply;
  }});
  await assert.rejects(service.collectWorkerReports(id, {messageId: late.id}, {role: 'agent', session: mainSession}),
    {status: 403, code: 'report-owner-mismatch'});
  assert.deepEqual(store.communicationEvents(id).map(item => item.type), ['worker.reported', 'worker.alerted']);
});

test('#389 A3: 旧委托的告警发送者暂不可查时，同批正式报告仍可独立核对', async t => {
  const {A, store, state, id, run} = await fixture(t);
  state.legacy = A;
  const {sender, ...assignee} = A.assignee;
  store.putIssueDelegation({...A, assignee});
  state.mail.push(escalation(A, 'msg-1'), escalation(A, 'msg-2'), mail(A, 'msg-3', 'checkpoint'));
  let lookups = 0;
  const service = communicationService(store, {run: async (program, args) => {
    if (args[1] === 'dispatch-show' && ++lookups === 1) throw Error('briefly unavailable');
    return run(program, args);
  }});
  const actor = {role: 'agent', session: mainSession};
  const batch = await service.collectWorkerReports(id, {}, actor);
  assert.equal(batch.received, 1);
  assert.equal(lookups, 2);
  assert.deepEqual(batch.rejected.map(e => e.code), ['report-sender-unavailable', 'report-sender-unavailable']);
  const recovered = await service.collectWorkerReports(id, {}, actor);
  assert.equal(recovered.alerts, 1);
  assert.equal(recovered.alertDuplicates, 1);
  assert.equal(recovered.duplicates, 1);
  assert.equal(lookups, 3);
  assert.deepEqual(store.communicationEvents(id).map(e => e.type), ['worker.reported', 'worker.alerted']);
});

test('休眠时后台核对活跃委托，Worker 和独立审查入库后均进入待办', async t => {
  const {A, B, service, store, state, main, id} = await fixture(t);
  const review = {...B, scope: {...B.scope, kind: 'review', review: {mode: 'full'}}};
  store.putIssueDelegation(review);
  const conclusion = {delegationId: review.operationId, sha: review.scope.baseSha, sessionId: review.assignee.sessionId,
    checks: [{criterion: 'AC2', result: '通过', evidence: '记录'}], findings: []};
  state.mail.push(mail(A, 'msg-1', 'checkpoint'), {...mail(review, 'msg-2', 'done'), subject: REVIEW_REPORT_SUBJECT,
    body: JSON.stringify(conclusion)});
  await service.collectWakeReports();
  await service.collectWakeReports();
  const view = await main.view(id);
  assert.deepEqual(view.events.map(e => e.type), ['worker.reported', 'review.reported']);
  assert.deepEqual(view.driveState.pending.map(item => item.kind), ['worker-report', 'review']);
  await main.confirmRead(id, 2);
  assert.deepEqual((await main.view(id)).driveState.pending.map(item => item.kind), ['worker-report']);
});

test('后台采集在 stuck 后继续轮询，恢复与交卷报告仍唤醒主会话', async t => {
  const {A, service, state, main, id, store, filename} = await fixture(t);
  const deliveries = [];
  const gateway = wakeGateway(store, filename, {collectWakeReports: service.collectWakeReports,
    onError(error) { throw error; }, transport: {
      senderAvailable: async () => true,
      locate: async () => ({state: 'idle', workspaceIdentity: 'main-worktree'}),
      async send(owner, mail) {
        assert.equal(owner, mainSession);
        deliveries.push(mail);
        return {messageId: 'msg_delivered_' + deliveries.length};
      },
    }});
  const reports = [mail(A, 'msg-1', 'stuck'), mail(A, 'msg-2', 'checkpoint'),
    mail(A, 'msg-3', 'done', {candidate: `XIESHU_CANDIDATE ${id} ${sha}`})];
  for (const report of reports) {
    state.mail.push(report);
    await gateway.poll();
    const sequence = state.mail.length;
    assert.equal(deliveries.length, sequence);
    assert.ok(deliveries.at(-1).body.includes('worker-report:' + sequence));
  }
  await gateway.poll();
  assert.equal(deliveries.length, 3);
  const view = await main.view(id);
  assert.deepEqual(view.events.map(event => event.report.state), ['stuck', 'checkpoint', 'done']);
  assert.equal(view.driveState.pending.filter(item => item.kind === 'worker-report').length, 3);
});
