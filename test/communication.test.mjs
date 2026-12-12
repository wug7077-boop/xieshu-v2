import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@temporalio/activity';
import { issueContinuationActivities } from '../src/control/issue-continuation-activities.mjs';
import {
  buildCommunicationContext,
  communicationThreadId,
  mergeHookOutput,
  normalizeAnswer,
  normalizeMessage,
  normalizeRequest,
  projectCommunication,
  requestStage,
} from '../src/domain/communication.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { claimContinuation, finishContinuation } from '../src/domain/delivery-core.mjs';
import { digest, grantAccess, machineCredential, permits } from '../src/control/communication-access.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { recordDriveTerminal } from '../src/control/communication-drive.mjs';
import { deliveryCoreActivities } from '../src/control/delivery-core-activities.mjs';
import { observeDeliveryTermination } from '../src/control/delivery-terminal.mjs';
import { consumeDeliveryTransitions } from '../src/control/delivery-transition-consumer.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const REPO = 'acme/demo';
const SESSION_A = 'aaaaaaaa-1111-4111-8111-111111111111';
const SESSION_B = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '33333333-3333-4333-8333-333333333333';
const agent = session => ({ role: 'agent', session });
const user = entry => ({ role: 'user', entry });
const workbench = () => user('workbench');
const mainAgent = () => user('main-agent');

async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-communication-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const filename = path.join(temp, 'registry.sqlite');
  const seed = openProjectStore(filename);
  seed.put({ profile: { repository: REPO }, state: 'active' });
  seed.close();
  const store = openProjectStore(filename);
  t.after(() => store.close());
  let clock = Date.parse('2026-11-28T00:00:00.000Z');
  const service = communicationService(store, { storePath: filename, now: () => new Date((clock += 1000)).toISOString() });
  t.after(() => setSetting('interaction.operatorChannel', 'workbench', { filename }));
  // 工单事项在定稿回执经原会话确认之前由原会话受理留言和答复；这里直接写入已确认的回执。
  const finalized = threadId => store.putCommunicationThread({ ...store.communicationThread(threadId),
    finalization: { decisionId: 'approve-1', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z' } });
  return { service, store, filename, finalized, channel: enabled => setSetting('interaction.operatorChannel', enabled ? 'workbench' : 'main-agent', { filename }) };
}

test('readonly threads tolerate legacy registries and project confirmed independent merges without Temporal', async t => {
  const {service, filename} = await fixture(t);
  const {threadId} = service.bind({repository: REPO, task: 'independent', session: SESSION_A});
  const legacy = new DatabaseSync(filename);
  legacy.exec('DROP TABLE thread_drive_snapshots; DROP TABLE communication_delivery_reservations; DROP TABLE communication_grants');
  legacy.close();
  const readOnly = openProjectStore(filename, {readOnly: true});
  t.after(() => readOnly.close());
  assert.equal(readOnly.hasDeliveryReservation(threadId), false);
  assert.equal(readOnly.hasOtherAgentScope(SESSION_A, {repository: REPO, threadId}), false);
  const reader = communicationService(readOnly);
  assert.equal(reader.events(threadId).driveState.waiting.kind, 'idle');
  const result = {phase: 'merged', pr: 1, sha: 'a'.repeat(40), mergeSha: 'b'.repeat(40)};
  recordDriveTerminal(filename, {repository: REPO, threadId}, result);
  assert.equal(reader.events(threadId).driveState.state, 'TERMINAL');
  assert.equal(reader.view(threadId).thread.mergedDelivery.mergeSha, result.mergeSha);
  assert.deepEqual(reader.threads({session: SESSION_A}), []);
  assert.equal(reader.threads({repository: REPO})[0].driveState.phase, 'merged');
});

test('a writable open upgrades the legacy session index while retaining rows, triggers and cold reads', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-release-migration-'));
  t.after(() => rm(temp, {recursive: true, force: true}));
  const file = path.join(temp, 'registry.sqlite');
  const original = openProjectStore(file);
  original.put({profile: {repository: REPO}, state: 'active'});
  const app = communicationService(original);
  const oldThread = app.bind({repository: REPO, task: 'old', session: SESSION_A});
  const message = app.message(oldThread.threadId, {operationKey: 'history', text: '原记录'}, agent(SESSION_A));
  original.putOperation(REPO, {id: oldThread.threadId, state: 'done'});
  original.close();

  const legacy = new DatabaseSync(file);
  const triggers = legacy.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='communication_threads'").all();
  legacy.exec(`CREATE TABLE legacy_threads(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
    session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    INSERT INTO legacy_threads(rowid,thread_id,repository,session_id,data)
      SELECT rowid,thread_id,repository,session_id,data FROM communication_threads;
    DROP TABLE communication_threads;
    PRAGMA legacy_alter_table=ON;
    ALTER TABLE legacy_threads RENAME TO communication_threads;
    PRAGMA legacy_alter_table=OFF;`);
  for (const {sql} of triggers) legacy.exec(sql);
  const changes = db => db.prepare('SELECT * FROM change_stream ORDER BY change_seq').all();
  const history = changes(legacy);
  legacy.close();

  const cold = openProjectStore(file, {readOnly: true});
  assert.deepEqual(cold.communicationThreadBySession(SESSION_A), oldThread);
  assert.equal(cold.communicationEvent(oldThread.threadId, message.sequence).eventId, message.eventId);
  cold.close();

  const upgraded = openProjectStore(file);
  assert.equal(upgraded.foreignKeysEnabled(), true);
  assert.deepEqual(upgraded.foreignKeyCheck(), []);
  const next = communicationService(upgraded).bind({repository: REPO, issue: 20, session: SESSION_A});
  upgraded.close();
  openProjectStore(file).close();

  const reopened = openProjectStore(file, {readOnly: true});
  const released = reopened.communicationThread(oldThread.threadId);
  assert.equal(released.sessionId, SESSION_A);
  assert.ok(released.releasedAt);
  assert.deepEqual(reopened.communicationThreadBySession(SESSION_A), next);
  assert.equal(reopened.communicationEvent(oldThread.threadId, message.sequence).eventId, message.eventId);
  reopened.close();

  const raw = new DatabaseSync(file);
  t.after(() => raw.close());
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
  const unique = raw.prepare("PRAGMA index_list('communication_threads')").all().filter(index => index.origin !== 'pk');
  assert.deepEqual(unique.map(index => [index.name, index.unique, index.partial]), [['communication_threads_active_session', 1, 1]]);
  const rows = changes(raw);
  assert.deepEqual(rows.slice(0, history.length), history);
  assert.deepEqual(rows.slice(history.length).filter(row => row.entity_kind === 'thread').map(row => [row.event_type, row.thread_id]),
    [['thread.updated', oldThread.threadId], ['thread.bound', next.threadId]]);
  assert.deepEqual({...raw.prepare('SELECT session_id, released_at FROM communication_threads WHERE thread_id=?').get(oldThread.threadId)},
    {session_id: SESSION_A, released_at: released.releasedAt});
  const legacyInsert = raw.prepare('INSERT INTO communication_threads VALUES(?,?,?,?)');
  assert.throws(() => legacyInsert.run('another', REPO, SESSION_A, '{}'),
    /UNIQUE constraint failed: communication_threads.session_id/);
});

test('a verified V1 terminal result binds the original intake reservation in the same transaction', async t => {
  const {service, store, filename} = await fixture(t);
  const issue = 29;
  const {threadId} = service.bind({repository: REPO, issue, session: SESSION_A});
  const id = threadId + '-intake';
  const reservation = {id, workflowId: id, type: 'issueTaskIntake', state: 'done'};
  store.putOperation(REPO, reservation);
  const binding = {threadId, repository: REPO, issue, intakeRunId: 'verified-v1-run'};
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  db.exec(`CREATE TRIGGER fail_terminal BEFORE INSERT ON thread_drive_snapshots
    BEGIN SELECT RAISE(ABORT, 'terminal write failed'); END`);
  assert.throws(() => recordDriveTerminal(filename, binding, {phase: 'cancelled'}), /terminal write failed/);
  assert.deepEqual(store.operation(REPO, id), reservation);
  db.exec('DROP TRIGGER fail_terminal');
  recordDriveTerminal(filename, binding, {phase: 'cancelled'});
  assert.deepEqual(store.operation(REPO, id), {...reservation, runId: binding.intakeRunId});
  assert.equal(store.threadDriveSnapshot(threadId).intakeRunId, binding.intakeRunId);
  recordDriveTerminal(filename, {...binding, intakeRunId: 'other-run'}, {phase: 'closed'});
  assert.equal(store.threadDriveSnapshot(threadId).terminal, 'cancelled');
});

test('pending report threads use the done index and scan unindexed legacy events only once', async t => {
  const {store, filename} = await fixture(t);
  const threadId = 'long-thread';
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  const event = db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for (let sequence = 1; sequence <= 2_000; sequence++) {
    event.run(threadId, sequence, 'message-' + sequence, '{}');
  }
  for (let index = 1; index <= 100; index++) {
    const operationId = 'assignment-' + index;
    db.prepare('INSERT INTO issue_delegations VALUES(?,?,?)').run(threadId, operationId, '{"status":"assigned"}');
    event.run(threadId, 2_000 + index, operationId, JSON.stringify({report: {delegationId: operationId, state: 'done'}}));
  }
  db.exec('COMMIT');

  const prepare = DatabaseSync.prototype.prepare;
  const plans = [];
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('FROM issue_delegations') && sql.includes('communication_events')) {
      plans.push(prepare.call(this, 'EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail));
    }
    return prepare.call(this, sql);
  });
  assert.deepEqual(store.pendingReportThreadIds(), []);
  assert.ok(plans[0].some(detail => detail.includes('communication_events_done_report')), plans[0].join('\n'));
  db.exec('DROP INDEX communication_events_done_report');
  const readOnly = openProjectStore(filename, {readOnly: true});
  t.after(() => readOnly.close());
  assert.deepEqual(readOnly.pendingReportThreadIds(), []);
  assert.equal(plans[1].filter(detail => /^SCAN (?:e|communication_events)\b/.test(detail)).length, 1);
  assert.ok(plans[1].every(detail => !detail.includes('CORRELATED')), plans[1].join('\n'));
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='communication_events_done_report'").get(), undefined);
  openProjectStore(filename).close();
  assert.deepEqual(store.pendingReportThreadIds(), []);
  assert.ok(plans[2].some(detail => detail.includes('communication_events_done_report')), plans[2].join('\n'));
  db.exec('DROP TABLE communication_events');
  assert.deepEqual(readOnly.pendingReportThreadIds(), [threadId]);
  db.exec('DROP TABLE issue_delegations');
  assert.deepEqual(readOnly.pendingReportThreadIds(), []);
});

test('latest communication sequence uses the covering primary key and tolerates a missing legacy table', async t => {
  const {store, filename} = await fixture(t);
  const db = new DatabaseSync(filename);
  t.after(() => db.close());
  const insert = db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)');
  insert.run('thread', 1, 'first', '{}');
  insert.run('thread', 8, 'last', '{}');
  insert.run('other', 21, 'other-event', '{}');
  const prepare = DatabaseSync.prototype.prepare;
  let plan;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (/^SELECT COALESCE\(MAX\(sequence\), 0\)/.test(sql)) {
      plan = prepare.call(this, 'EXPLAIN QUERY PLAN ' + sql).all('thread').map(row => row.detail).join('\n');
    }
    return prepare.call(this, sql);
  });
  assert.equal(store.latestCommunicationSequence('thread'), 8);
  assert.match(plan, /SEARCH communication_events USING COVERING INDEX sqlite_autoindex_communication_events_1 \(thread_id=\?\)/);
  assert.equal(store.latestCommunicationSequence('empty'), 0);
  db.exec('DROP TABLE communication_events');
  const legacy = openProjectStore(filename, {readOnly: true});
  t.after(() => legacy.close());
  assert.equal(legacy.latestCommunicationSequence('thread'), 0);
});

function approval(decisionId, revision) {
  return { decisionId, repository: REPO, issue: 7, revision: revision.repeat(64), card: { title: decisionId },
    source: { type: 'test' }, decidedAt: '2026-11-28T00:00:00.000Z' };
}

test('verified merge closes new user messages and preserves prior receipts and history', async t => {
  const { service, store, finalized } = await fixture(t);
  const {threadId} = await service.bind({repository: REPO, issue: 33, session: SESSION_A});
  finalized(threadId);
  const old = {operationKey: 'start', text: '请开工'};
  const first = service.message(threadId, old, workbench());
  service.message(threadId, {operationKey: 'unverified-result', text: '交付结果',
    delivery: {receipts: [{kind: 'merge', url: 'https://github.com/acme/demo/commit/' + 'a'.repeat(40)}]}}, agent(SESSION_A));
  assert.equal(service.view(threadId, workbench()).thread.mergedDelivery, undefined);

  const merged = {pr: 34, sha: 'b'.repeat(40), mergeSha: 'c'.repeat(40)};
  const verifying = communicationService(store, {readMerge: async () => merged});
  await verifying.refreshMergedDelivery(threadId, workbench());
  const reopenedService = communicationService(store);
  const view = reopenedService.view(threadId, workbench());
  assert.deepEqual(view.thread.mergedDelivery, merged);
  assert.ok(view.thread.releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A), null);
  assert.equal(view.events.length, 2);
  assert.throws(() => reopenedService.message(threadId, {operationKey: 'new', text: '新留言'}, workbench()),
    {status: 409, code: 'thread-released'});
  assert.throws(() => reopenedService.message(threadId, {operationKey: 'another', text: '原会话留言'}, mainAgent()),
    {status: 409, code: 'thread-released'});
  assert.deepEqual(reopenedService.message(threadId, old, workbench()), {...first, duplicate: true});
  assert.equal(reopenedService.view(threadId, workbench()).events.length, 2);
});

test('reserving the next issue releases a completed intake and keeps its original credential and history', async t => {
  const {service, store, filename} = await fixture(t);
  const options = {api: 'http://127.0.0.1:4330', env: {XIESHU_COMMUNICATION_HOME: path.dirname(filename)}};
  const launch = {repository: REPO, issue: 7, session: SESSION_B, coordinatorSession: SESSION_A, runId: 'first'};
  const first = service.bindLaunchedIssue(launch, options);
  const originalAgent = agent(SESSION_A);
  const deployment = {kind: 'deployment', url: 'https://github.com/acme/demo/deployments/17'};
  const note = {operationKey: 'before-release', text: '已经发出的进展', delivery: {receipts: [deployment]}};
  const recorded = service.message(first.threadId, note, originalAgent);
  const pause = {operationKey: 'pause-before-release', reason: '记录原阻塞'};
  const paused = service.pause(first.threadId, pause, originalAgent);
  const credential = machineCredential('agent', SESSION_A, options.env);
  const intakeId = first.threadId + '-intake';
  store.putOperation(REPO, {id: intakeId, workflowId: intakeId, type: 'issueTaskIntake', state: 'done', runId: launch.runId});
  const workflowId = issueTaskId(REPO, 8);
  assert.equal(service.reserveLaunchOwner({repository: REPO, issue: 8, workflowId}, SESSION_A), SESSION_A);
  assert.equal(service.bindLaunchedIssue({...launch, issue: 8, runId: 'next'}, options).sessionId, SESSION_A);
  const grant = store.communicationGrant(digest(credential.token));
  assert.ok(permits(grant, REPO, first.threadId));
  assert.ok(permits(grant, REPO, workflowId));
  assert.deepEqual(machineCredential('agent', SESSION_A, options.env), credential);

  const history = service.view(first.threadId, originalAgent);
  assert.equal(history.thread.sessionId, SESSION_A);
  assert.ok(history.thread.releasedAt);
  assert.deepEqual(history.events.map(event => event.eventId), [first.eventId, recorded.eventId, paused.eventId]);
  assert.deepEqual(service.message(first.threadId, note, originalAgent), {...recorded, duplicate: true});
  assert.deepEqual(service.pause(first.threadId, pause, originalAgent), {...paused, duplicate: true});
  const released = {status: 409, code: 'thread-released'};
  assert.throws(() => service.pause(first.threadId, {...pause, operationKey: 'pause-after-release'}, originalAgent), released);
  for (const actor of [originalAgent, workbench(), mainAgent(), {role: 'source'}]) {
    assert.throws(() => service.message(first.threadId, {operationKey: 'new', text: '普通留言'}, actor), released);
  }
  assert.throws(() => service.submitDraft({repository: REPO, issue: 7, operationKey: 'draft', expectedVersion: null,
    draft: {title: '新草稿', goal: '说明变更'}}, originalAgent), released);
  assert.throws(() => service.request(first.threadId, {operationKey: 'ask', kind: 'clarification', question: '继续吗？'}, originalAgent), released);
  assert.throws(() => service.message(first.threadId, {operationKey: 'empty', text: '空回执', delivery: {receipts: []}}, originalAgent), released);
  const mergeSha = 'a'.repeat(40);
  const merge = {kind: 'merge', url: `https://github.com/Acme/Demo/commit/${mergeSha}`};
  const send = receipts => service.message(first.threadId, {operationKey: 'late-result', text: '补录交付', delivery: {receipts}}, originalAgent);
  assert.throws(() => send([{kind: 'deployment', url: 'https://example.invalid/'}]), released);
  assert.throws(() => send([merge]), released);
  const observation = service.recordControllerObservation(first.threadId, {intakeRunId: launch.runId, operationKey: 'merged',
    delivery: {state: 'ended', phase: 'merged', pr: 3, sha: 'b'.repeat(40), mergeSha}}, {role: 'controller'});
  assert.throws(() => send([{kind: 'merge', url: `https://github.com/acme/other/commit/${mergeSha}`}]), released);
  assert.throws(() => send([{kind: 'merge', url: `https://github.com/${REPO}/commit/${'c'.repeat(40)}`}]), released);
  assert.throws(() => send([deployment]), released);
  assert.throws(() => send([merge, deployment]), released);
  const result = send([merge]);
  assert.equal(result.sequence, observation.sequence + 1);
  assert.deepEqual(result.message.delivery, {receipts: [merge]});
  assert.deepEqual(send([merge]), {...result, duplicate: true});
  assert.equal(store.communicationThread(first.threadId).releasedAt, history.thread.releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, workflowId);
});

test('a grant can release a closed instance before the new issue binds', async t => {
  const {service, store, filename} = await fixture(t);
  const old = service.bind({repository: REPO, task: 'closed-instance', session: SESSION_A});
  const {projectId} = store.projectIdentity(REPO);
  const instance = store.instanceByLegacyThreadId(projectId, old.threadId);
  store.putInstance({...instance, state: 'closed'});
  const threadId = issueTaskId(REPO, 8);
  grantAccess(store, {role: 'agent', repository: REPO, threadId, issue: 8, session: SESSION_A,
    api: 'http://127.0.0.1:4330', env: {XIESHU_COMMUNICATION_HOME: path.dirname(filename)}});
  assert.ok(store.communicationThread(old.threadId).releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A), null);
  assert.throws(() => service.bind({repository: REPO, issue: 9, session: SESSION_A}), {status: 409, code: 'session-bound'});
  assert.equal(service.bind({repository: REPO, issue: 8, session: SESSION_A}).threadId, threadId);
});

test('terminal observations keep a session occupied until its last open request is answered', async t => {
  const {service, store, finalized} = await fixture(t);
  const {threadId} = service.bind({repository: REPO, issue: 7, session: SESSION_A});
  finalized(threadId);
  const intakeRunId = 'original-run';
  const intakeId = threadId + '-intake';
  store.putOperation(REPO, {id: intakeId, workflowId: intakeId, type: 'issueTaskIntake', state: 'reserved', runId: intakeRunId});
  const {request: {requestId}} = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '是否重试？'}, agent(SESSION_A));
  const observation = {operationKey: 'terminal', intakeRunId, delivery: {state: 'ended', phase: 'TIMED_OUT'}};
  const controller = {role: 'controller'};
  const terminal = service.recordControllerObservation(threadId, observation, controller);
  assert.equal(store.communicationThread(threadId).releasedAt, undefined);
  assert.equal(service.reserveLaunchOwner({repository: REPO, issue: 8, workflowId: issueTaskId(REPO, 8)}, SESSION_A), null);
  assert.throws(() => service.bind({repository: REPO, issue: 9, session: SESSION_A}), {status: 409, code: 'session-bound'});

  const answer = {operationKey: 'answer', answer: {text: '稍后重试'}};
  const confirmed = service.answer(threadId, requestId, answer, workbench());
  const {releasedAt} = store.communicationThread(threadId);
  assert.ok(releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A), null);
  assert.deepEqual(service.answer(threadId, requestId, answer, workbench()), {...confirmed, duplicate: true});
  assert.throws(() => service.answer(threadId, requestId, {...answer, operationKey: 'different'}, workbench()),
    {status: 409, code: 'thread-released'});
  assert.deepEqual(service.recordControllerObservation(threadId, observation, controller), {...terminal, duplicate: true});
  assert.equal(store.communicationThread(threadId).releasedAt, releasedAt);
  assert.equal(service.bind({repository: REPO, issue: 9, session: SESSION_A}).sessionId, SESSION_A);
});

test('a confirmed V2 terminal Run frees its original main session for the next issue', async t => {
  const {service, store, filename} = await fixture(t);
  const old = service.bind({repository: REPO, issue: 7, session: SESSION_A});
  const {threadId} = old;
  const runId = 'original-v2-run';
  const workflowId = threadId + '-intake';
  const reservation = {id: workflowId, workflowId, runId, engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved'};
  store.putOperation(REPO, reservation);
  store.putCommunicationThread({...old, continuation: {intakeRunId: runId, sessionId: SESSION_A}});
  const previous = service.message(threadId, {operationKey: 'history', text: '原记录'}, agent(SESSION_A));

  const owner = {repository: REPO, workflowId, threadId, runId};
  observeDeliveryTermination(filename, {...owner, runId: 'another-run'}, 'TIMED_OUT');
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, threadId);
  observeDeliveryTermination(filename, owner, 'TIMED_OUT');
  const {releasedAt} = store.communicationThread(threadId);
  assert.ok(releasedAt);
  assert.equal(consumeDeliveryTransitions(store), 1);
  assert.equal(store.threadDriveSnapshot(threadId).terminal, 'failed');
  assert.deepEqual(store.operation(REPO, workflowId), reservation);
  assert.deepEqual(store.latestTerminalDeliveryObservation(threadId).delivery, {state: 'ended', phase: 'failed'});
  observeDeliveryTermination(filename, owner, 'TIMED_OUT');
  assert.equal(store.communicationThread(threadId).releasedAt, releasedAt);

  // An older controller could have persisted the transition without releasing the slot.
  const legacy = new DatabaseSync(filename);
  legacy.prepare("UPDATE communication_threads SET data=json_remove(data,'$.releasedAt') WHERE thread_id=?").run(threadId);
  legacy.close();
  const next = issueTaskId(REPO, 8);
  assert.equal(service.reserveLaunchOwner({repository: REPO, issue: 8, workflowId: next}, SESSION_A), SESSION_A);
  assert.ok(store.communicationThread(threadId).releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, next);
  const projection = service.view(threadId, agent(SESSION_A)).events;
  assert.deepEqual(projection.map(event => [event.type, event.message?.text ?? event.delivery]), [
    ['message.recorded', '原记录'], ['delivery.changed', {state: 'ended', phase: 'failed'}]]);
  assert.equal(projection.at(-1).timelineOnly, true);
  assert.deepEqual(store.pendingWakeOutbox(threadId), []);
});

test('the task conversation thread list is ordered by latest activity', async t => {
  const {service, store} = await fixture(t);
  const issueThread = service.bind({repository: REPO, issue: 7, session: SESSION_A}).threadId;
  const taskThread = service.bind({repository: REPO, task: 'follow-up', session: SESSION_B}).threadId;
  assert.deepEqual(service.threads({repository: REPO}).map(thread => thread.threadId), [taskThread, issueThread]);
  service.message(issueThread, {operationKey: 'issue-progress', text: '交付进展'}, agent(SESSION_A));
  assert.deepEqual(service.threads({repository: REPO}).map(thread => thread.threadId), [issueThread, taskThread]);

  // 同一时间戳按 lastSequence 降序、threadId 升序稳定排序。
  const frozen = communicationService(store, {now: () => '2026-11-28T01:00:00.000Z'});
  frozen.message(taskThread, {operationKey: 'task-a', text: '任务进展'}, agent(SESSION_B));
  frozen.message(taskThread, {operationKey: 'task-b', text: '任务进展'}, agent(SESSION_B));
  assert.deepEqual(service.threads({repository: REPO}).map(thread => thread.threadId), [taskThread, issueThread]);
  frozen.message(issueThread, {operationKey: 'issue-a', text: '交付进展'}, agent(SESSION_A));
  frozen.message(issueThread, {operationKey: 'issue-b', text: '交付进展'}, agent(SESSION_A));
  const summaries = service.threads({repository: REPO});
  assert.deepEqual(summaries.map(thread => thread.threadId), [issueThread, taskThread]);
  assert.deepEqual(summaries.map(thread => [thread.lastSequence, thread.updatedAt]),
    [[3, '2026-11-28T01:00:00.000Z'], [2, '2026-11-28T01:00:00.000Z']]);
});

test('a confirmed V2 cancellation keeps the slot occupied while a request is open', async t => {
  const {service, store, filename, finalized} = await fixture(t);
  const {threadId} = service.bind({repository: REPO, issue: 7, session: SESSION_A});
  finalized(threadId);
  const runId = 'original-v2-run';
  const workflowId = threadId + '-intake';
  store.putOperation(REPO, {id: workflowId, workflowId, runId, engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved'});
  const {request: {requestId}} = service.request(threadId, {operationKey: 'pending', kind: 'clarification', question: '确认取消？'}, agent(SESSION_A));
  observeDeliveryTermination(filename, {repository: REPO, workflowId, threadId, runId}, 'CANCELLED');
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, threadId);
  assert.throws(() => service.bind({repository: REPO, issue: 8, session: SESSION_A}), {code: 'session-bound'});

  service.answer(threadId, requestId, {operationKey: 'confirm', answer: {text: '已确认'}}, workbench());
  assert.ok(store.communicationThread(threadId).releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A), null);
});

test('a V2 merge receipt frees the main session before the communication projection runs', async t => {
  const {service, store, filename} = await fixture(t);
  const {threadId} = service.bind({repository: REPO, issue: 7, session: SESSION_A});
  const runId = 'original-v2-run';
  const workflowId = threadId + '-intake';
  store.putOperation(REPO, {id: workflowId, workflowId, runId, engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved'});
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId: runId, sessionId: SESSION_A}});
  const terminal = {stream: threadId, epoch: runId, workflowId, runId, threadId, repository: REPO,
    engineVersion: 'v2', kind: 'delivery.merged'};
  const transition = mergeSha => ({state: {phase: 'merged', target: {pr: 3, sha: 'a'.repeat(40)}, mergeSha},
    continuation: {mode: 'closed', sessionId: SESSION_A, items: []}});
  store.appendTransitionEvent({...terminal, sequence: 1, payload: transition(undefined)});
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, threadId);
  store.appendTransitionEvent({...terminal, sequence: 2, payload: transition('b'.repeat(40))});
  assert.equal(store.threadDriveSnapshot(threadId), null);
  assert.equal(store.communicationThread(threadId).mergedDelivery, undefined);
  assert.equal(store.communicationThreadBySession(SESSION_A), null);

  // Exercise the same persisted receipt in a registry written by the older controller.
  const legacy = new DatabaseSync(filename);
  legacy.prepare("UPDATE communication_threads SET data=json_remove(data,'$.releasedAt') WHERE thread_id=?").run(threadId);
  legacy.close();
  const next = issueTaskId(REPO, 8);
  assert.equal(service.reserveLaunchOwner({repository: REPO, issue: 8, workflowId: next}, SESSION_A), SESSION_A);
  assert.equal(store.hasDeliveryReservation(next), false);
  assert.ok(store.communicationThread(threadId).releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, next);
  const merge = {receipts: [{kind: 'merge', url: `https://github.com/${REPO}/commit/${'b'.repeat(40)}`}]};
  const result = {operationKey: 'merge-result', text: '补录合并', delivery: merge};
  const recorded = service.message(threadId, result, agent(SESSION_A));
  assert.deepEqual(recorded.message.delivery, merge);
  assert.equal(consumeDeliveryTransitions(store), 2);
  assert.deepEqual(store.communicationThread(threadId).mergedDelivery, {pr: 3, sha: 'a'.repeat(40), mergeSha: 'b'.repeat(40)});
  assert.deepEqual(service.message(threadId, result, agent(SESSION_A)), {...recorded, duplicate: true});
  assert.deepEqual(service.message(threadId, {...result, operationKey: 'after-projection'}, agent(SESSION_A)).message.delivery, merge);
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, next);
});

test('a released V2 thread still accepts original claim results during Run closure', async t => {
  const {service, store, filename, finalized} = await fixture(t);
  const owner = agent(SESSION_A);
  const subject = {repository: REPO, issue: 7};
  const {threadId} = service.bind({...subject, session: SESSION_A});
  finalized(threadId);
  const {request: {requestId}} = service.request(threadId, {operationKey: 'ask', kind: 'clarification', question: '确认？'}, owner);
  const answer = service.answer(threadId, requestId, {operationKey: 'answer', answer: {text: '已确认'}}, workbench());
  const runId = 'original-v2-run';
  const workflowId = threadId + '-intake';
  store.putOperation(REPO, {id: workflowId, workflowId, runId, engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved'});
  store.putCommunicationThread({...store.communicationThread(threadId), continuation: {intakeRunId: runId, sessionId: SESSION_A}});

  const active = {runId, sessionId: SESSION_A, mode: 'active', items: [
    {id: 'delivery:review', ready: true}, {id: 'reply:' + requestId, ready: true, answerSequence: answer.sequence},
    {id: 'delivery:unfinished', ready: true},
  ]};
  const items = active.items.map(({id}) => ({
    ...claimContinuation(active, {id, sessionId: SESSION_A, commandKey: id}, answer.at).item, ready: false,
  }));
  const continuation = {...active, mode: 'closed', items};
  const state = {phase: 'merged', target: {pr: 3, sha: 'a'.repeat(40)}, mergeSha: 'b'.repeat(40)};
  const terminal = {stream: threadId, epoch: runId, workflowId, runId, threadId, repository: REPO, engineVersion: 'v2'};
  store.appendTransitionEvent({...terminal, sequence: 1, kind: 'delivery.merged', payload: {state, continuation}});
  const {releasedAt} = store.communicationThread(threadId);
  assert.ok(releasedAt);
  const next = issueTaskId(REPO, 8);
  assert.equal(service.reserveLaunchOwner({repository: REPO, issue: 8, workflowId: next}, SESSION_A), SESSION_A);

  const [review, reply, unfinished] = items;
  const message = {operationKey: review.claim.operationKey, text: '已核对实际结果'};
  const draft = {...subject, operationKey: reply.claim.operationKey, expectedVersion: null,
    draft: {title: '按答复补录', goal: '说明变更'}};
  const released = {status: 409, code: 'thread-released'};
  assert.throws(() => service.message(threadId, {...message, operationKey: 'ordinary'}, owner), released);
  assert.throws(() => service.message(threadId, message, workbench()), released);
  assert.throws(() => service.request(threadId, {operationKey: review.claim.operationKey, kind: 'clarification', question: '继续吗？'}, owner), released);
  assert.throws(() => service.message(threadId, {...message, delivery: {receipts: [
    {kind: 'deployment', url: 'https://example.invalid/'},
  ]}}, owner), released);
  const recorded = service.message(threadId, message, owner);
  assert.throws(() => service.submitDraft({...draft, replyTo: answer.sequence}, owner), released);
  service.confirmRead(threadId, answer.sequence, owner);
  assert.throws(() => service.submitDraft(draft, owner), released);
  const submitted = service.submitDraft({...draft, replyTo: answer.sequence}, owner);

  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId, runId}}}));
  const activities = deliveryCoreActivities({filename, workflowId, threadId, repository: REPO, runId, providers: []});
  const settled = [recorded, submitted].map((receipt, index) => {
    const {id, claim} = items[index];
    const {sequence, eventId} = receipt;
    const observed = activities.readContinuationResult(SESSION_A, claim, sequence);
    const result = finishContinuation(continuation, {id, sessionId: SESSION_A, operationKey: claim.operationKey,
      sequence, outcome: 'completed'}, observed);
    assert.equal(result.status, 'settled');
    assert.equal(result.result.eventId, eventId);
    return {...items[index], result: result.result};
  });
  store.appendTransitionEvent({...terminal, sequence: 2, kind: 'continuation.closed', payload: {state,
    continuation: {...continuation, items: [...settled, {...unfinished, disposition: 'continuation-abandoned'}]}}});
  assert.throws(() => service.message(threadId, {...message, operationKey: unfinished.claim.operationKey}, owner), released);
  assert.deepEqual(service.message(threadId, message, owner), {...recorded, duplicate: true});
  assert.equal(store.communicationThread(threadId).releasedAt, releasedAt);
  assert.equal(store.communicationThreadBySession(SESSION_A).threadId, next);
});

test('binds an issue and its delivery task to one thread and keeps one subject per main session', async t => {
  const { service, store, filename } = await fixture(t);
  assert.deepEqual(await service.bind({ repository: REPO.toUpperCase(), issue: 7, session: SESSION_A.toUpperCase() }), {
    threadId: issueTaskId(REPO, 7), repository: REPO, issue: 7, task: null,
    sessionId: SESSION_A, boundAt: '2026-11-28T00:00:01.000Z', readSequence: 0,
  });
  // Issue 与它的交付任务共用同一身份：按交付任务 ID 重放绑定返回原线程。
  assert.deepEqual(await service.bind({ repository: REPO, task: issueTaskId(REPO, 7), session: SESSION_A }),
    await service.bind({ repository: REPO, issue: 7, session: SESSION_A }));
  assert.throws(() => service.bind({ repository: REPO, issue: 7, session: SESSION_B }), { status: 409, code: 'thread-bound' });
  assert.throws(() => service.bind({ repository: REPO, task: 'retry-config', session: SESSION_A }), { status: 409, code: 'session-bound' });
  const independent = communicationThreadId(REPO, {task: 'retry-config'}).threadId;
  assert.equal((await service.bind({ repository: REPO, task: 'retry-config', session: SESSION_B })).threadId, independent);

  store.put({ profile: { repository: 'acme/retired' }, state: 'removed' });
  assert.throws(() => service.bind({ repository: 'acme/missing', issue: 1, session: OUTSIDER }), { status: 403, code: 'repository-not-registered' });
  assert.throws(() => service.bind({ repository: 'acme/retired', issue: 1, session: OUTSIDER }), { status: 403, code: 'repository-not-registered' });
  assert.throws(() => service.bind({ repository: REPO, issue: 1, task: 'x', session: OUTSIDER }), { status: 400, code: 'invalid-subject' });
  assert.throws(() => service.bind({ repository: REPO, issue: 1, session: 'not-a-uuid' }), { status: 400, code: 'invalid-session' });
  assert.deepEqual((await service.threads({ session: SESSION_A })).map(row => [row.threadId, row.openRequests, row.unread]), [[issueTaskId(REPO, 7), 0, 0]]);
  assert.deepEqual((await service.threads({ repository: REPO })).map(row => row.threadId).sort(), [issueTaskId(REPO, 7), independent].sort());
  assert.throws(() => service.threads({}), { status: 400, code: 'invalid-query' });
  assert.throws(() => service.threads({ repository: 'acme/missing' }), { status: 403, code: 'repository-not-registered' });
  assert.equal((await service.service()).channel, 'workbench');
  assert.equal((await service.service()).store, filename);
});

test('resolves a legacy bare task thread by its bound session when a scoped task thread also exists', async t => {
  const {service, store} = await fixture(t);
  const task = 'release-1';
  const scoped = communicationThreadId(REPO, {task});
  store.putCommunicationThread({...scoped, sessionId: SESSION_A, boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0});
  store.putCommunicationThread({...scoped, threadId: task, sessionId: SESSION_B,
    boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0});

  assert.equal(service.bind({repository: REPO, task, session: SESSION_B}).threadId, task);
});

test('one issue has independent threads, sessions and instances in two containers', async t => {
  const {service, store, filename} = await fixture(t);
  const {projectId} = store.projectIdentity(REPO);
  const issue = 7;
  const instanceId = 'run-1';
  const bind = (containerId, session) => service.bind({repository: REPO, issue, projectId, containerId, instanceId, session});
  const threads = ['single-pr', 'read-only'].map((containerId, i) => {
    store.putContainer({projectId, containerId, businessType: containerId, name: 'test'});
    return bind(containerId, [SESSION_A, SESSION_B][i]);
  });
  assert.notEqual(threads[0].threadId, threads[1].threadId);
  for (const {threadId, sessionId, containerId} of threads) {
    assert.equal(bind(containerId, sessionId).threadId, threadId);
    const row = store.instanceByLegacyThreadId(projectId, threadId);
    assert.deepEqual([row.containerId, row.instanceId, row.externalRef], [containerId, instanceId, 'issue:7']);
    service.message(threadId, {operationKey: 'start', text: containerId}, agent(sessionId));
    assert.throws(() => service.bind({repository: REPO, issue: 8, session: sessionId, projectId, containerId, instanceId}),
      {code: 'thread-subject-conflict'});
  }
  const reopened = openProjectStore(filename);
  t.after(() => reopened.close());
  assert.equal(reopened.instancesByExternalRef(projectId, 'issue:7').length, 2);
  for (const {threadId, sessionId, containerId} of threads) {
    assert.equal(reopened.communicationThreadBySession(sessionId).threadId, threadId);
    assert.deepEqual(reopened.communicationEvents(threadId).map(event => event.message.text), [containerId]);
  }
  assert.throws(() => service.bind({repository: REPO, issue, session: OUTSIDER, containerId: 'read-only'}),
    {code: 'invalid-instance'});
});

test('the same independent task name coexists in two repositories and resolves a legacy bare task only in its owner', async t => {
  const {service, store} = await fixture(t);
  const repos = ['org-a/app', 'org-b/app'];
  const task = 'release-1';
  const threads = repos.map((repository, i) => {
    store.put({state: 'active', profile: {repository, baseBranch: 'main'}});
    return service.bind({repository, task, session: [SESSION_A, SESSION_B][i]});
  });
  assert.notEqual(threads[0].threadId, threads[1].threadId);
  for (const {threadId, repository, sessionId} of threads) {
    const {projectId} = store.projectIdentity(repository);
    assert.equal(store.instanceByLegacyThreadId(projectId, threadId).externalRef, 'task:release-1');
    assert.equal(store.communicationThread(threadId).repository, repository);
    assert.equal(service.resolveSubject({repository, task}).threadId, threadId);
    service.message(threadId, {operationKey: 'start', text: repository}, agent(sessionId));
    assert.deepEqual(store.communicationEvents(threadId).map(event => event.message.text), [repository]);
  }

  const legacyTask = 'old-release';
  store.putCommunicationThread({repository: repos[0], task: legacyTask, issue: null, threadId: legacyTask,
    sessionId: OUTSIDER, boundAt: '2026-11-01T00:00:00Z', readSequence: 0});
  assert.equal(service.resolveSubject({repository: repos[0], task: legacyTask}).threadId, legacyTask);
  assert.equal(service.bind({repository: repos[0], task: legacyTask, session: OUTSIDER}).threadId, legacyTask);
  assert.notEqual(service.resolveSubject({repository: repos[1], task: legacyTask}).threadId, legacyTask);
});

test('launch announcement preserves the existing main session and replays once per intake run', async t => {
  const { service, filename } = await fixture(t);
  const { threadId } = service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  const launch = { repository: REPO, issue: 7, session: SESSION_B, runId: 'original-run' };
  const options = { api: 'http://127.0.0.1:4330', env: {XIESHU_COMMUNICATION_HOME: filename} };
  const first = service.bindLaunchedIssue(launch, options);
  const repeated = service.bindLaunchedIssue(launch, options);
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.eventId, first.eventId);
  assert.equal(service.binding(threadId).sessionId, SESSION_A);
  const [launchEvent] = service.view(threadId).events;
  assert.equal(launchEvent.operationKey, 'issue-start:original-run');
  const {pending} = projectCommunication([launchEvent]);
  assert.deepEqual(pending, []);
  assert.equal(buildCommunicationContext({thread: service.binding(threadId), channel: 'workbench', pending}), '');
  assert.equal(service.view(threadId).events.length, 1);
  assert.equal(service.threads({session: SESSION_A})[0].unread, 0);
  const message = service.message(threadId, {operationKey: 'question', text: '请回报进度'}, workbench());
  assert.equal(service.threads({session: SESSION_A})[0].unread, 1);
  assert.deepEqual(service.events(threadId, {after: 0}).events.map(event => event.actor.role), ['control', 'user']);
  service.confirmRead(threadId, message.sequence, agent(SESSION_A));
  assert.equal(service.threads({session: SESSION_A})[0].unread, 0);
  // 开工接入的工单立即沿全局入口受理，不等定稿确认。
  assert.deepEqual([service.view(threadId).channel, service.view(threadId).entry, service.events(threadId, {after: 0}).entry], ['workbench', 'workbench', 'workbench']);
});

test('a pre-authorized issue keeps its session before a draft creates the thread', async t => {
  const {service, store, filename} = await fixture(t);
  const options = {api: 'http://localhost:4330', env: {XIESHU_COMMUNICATION_HOME: path.dirname(filename)}};
  const request = issue => ({repository: REPO, issue, workflowId: issueTaskId(REPO, issue)});
  grantAccess(store, {role: 'agent', session: SESSION_A, issue: 7, repository: REPO,
    threadId: request(7).workflowId, ...options});
  assert.equal(store.communicationThreadBySession(SESSION_A), null);
  assert.equal(service.reserveLaunchOwner(request(8), SESSION_A), null);
  const launch = {repository: REPO, issue: 9, session: OUTSIDER, coordinatorSession: SESSION_A, runId: 'legacy'};
  assert.equal(service.bindLaunchedIssue(launch, options).sessionId, OUTSIDER);
  assert.equal(service.reserveLaunchOwner(request(7), SESSION_A), SESSION_A);
  assert.equal(service.bindLaunchedIssue({...launch, issue: 7, runId: 'original'}, options).sessionId, SESSION_A);
  assert.equal(service.bindLaunchedIssue({...launch, issue: 8, session: SESSION_B}, options).sessionId, SESSION_B);
});

test('legacy launch uses the same pre-authorized session across repository case variants', async t => {
  const {store, filename} = await fixture(t);
  const repository = 'Acme/Demo';
  const issue = 7;
  const workflowId = issueTaskId(repository, issue);
  const intakeId = workflowId + '-intake';
  const runId = 'legacy-run';
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(filename)};
  const starter = {sessionId: SESSION_A, workspaceIdentity: 'starter-workspace'};
  const request = {repository, issue, workflowId, bindTaskConversation: true, startupContinuation: {starter}};
  store.putOperation(repository, {id: intakeId, workflowId: intakeId, type: 'issueTaskIntake', state: 'reserved'});
  grantAccess(store, {role: 'agent', session: SESSION_A, issue, repository: REPO, threadId: workflowId,
    api: 'http://127.0.0.1:4330', env});
  assert.equal(store.hasOtherAgentScope(SESSION_A, {repository, threadId: workflowId}), false);
  assert.equal(store.hasDeliveryReservation(workflowId), false);
  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId: intakeId, runId}}}));
  const orca = {locate: async () => ({state: 'busy', workspaceIdentity: starter.workspaceIdentity})};
  const activities = issueContinuationActivities({request, runId, filename, env, orca});
  const result = await activities.attachIssueConversation({workflowId, sessionId: SESSION_B});
  assert.equal(result.registration.sessionId, SESSION_A);
  assert.equal(store.communicationThread(workflowId).sessionId, SESSION_A);
  assert.equal(machineCredential('agent', SESSION_B, env), null);
});

test('a delivery reservation denies early bindings, drafts and credentials and pins the launched worker', async t => {
  const {service, store, filename} = await fixture(t);
  const options = {api: 'http://localhost:4330', env: {XIESHU_COMMUNICATION_HOME: path.dirname(filename)}};
  const subject = {repository: REPO, issue: 7};
  const workflowId = issueTaskId(REPO, 7);
  assert.equal(service.reserveLaunchOwner({...subject, workflowId}), null);
  assert.throws(() => service.bind({...subject, session: SESSION_A}), {code: 'thread-bound'});
  assert.throws(() => service.submitDraft({...subject, operationKey: 'draft', expectedVersion: null,
    draft: {title: '原草稿', goal: '发布服务'}}, agent(SESSION_A)), {code: 'thread-bound'});
  assert.throws(() => grantAccess(store, {...options, role: 'agent', ...subject, threadId: workflowId,
    session: SESSION_A}), {code: 'scope-denied'});
  assert.equal(machineCredential('agent', SESSION_A, options.env), null);
  const launch = {...subject, session: SESSION_B, runId: 'delivery', coordinatorSession: SESSION_A};
  assert.equal(service.bindLaunchedIssue(launch, options).sessionId, SESSION_B);
  assert.ok(machineCredential('agent', SESSION_B, options.env));
  assert.equal(service.bindLaunchedIssue(launch, options).duplicate, true);
  assert.throws(() => service.bindLaunchedIssue({...launch, session: OUTSIDER}, options), {code: 'thread-bound'});
  assert.equal(service.reserveLaunchOwner({...subject, workflowId}, SESSION_A), null);
});

test('ordinary launch grants the original coordinator and keeps its one-issue scope', async t => {
  const { service, filename } = await fixture(t);
  const env = {XIESHU_COMMUNICATION_HOME: path.dirname(filename)};
  const options = {api: 'http://127.0.0.1:4330', env};
  const launch = {repository: REPO, issue: 7, session: SESSION_B, coordinatorSession: SESSION_A, runId: 'first'};
  const first = service.bindLaunchedIssue(launch, options);
  assert.equal(first.sessionId, SESSION_A);
  assert.ok(machineCredential('agent', SESSION_A, env));
  assert.equal(machineCredential('agent', SESSION_B, env), null);
  const repeated = service.bindLaunchedIssue({...launch, expectedSession: SESSION_A.toUpperCase()}, options);
  assert.equal(repeated.eventId, first.eventId);
  assert.equal(repeated.duplicate, true);
  const next = {...launch, issue: 8, runId: 'second'};
  assert.throws(() => service.bindLaunchedIssue({...next, expectedSession: SESSION_A}, options), {code: 'thread-bound'});
  assert.throws(() => service.binding(issueTaskId(REPO, 8)), {code: 'thread-not-found'});
  assert.equal(machineCredential('agent', SESSION_B, env), null);
  const second = service.bindLaunchedIssue(next, options);
  assert.equal(second.sessionId, SESSION_B);
  assert.equal(service.binding(issueTaskId(REPO, 7)).sessionId, SESSION_A);
});

test('records a conversation in order and replays the same operation key once', async t => {
  const { service, finalized } = await fixture(t);
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  finalized(threadId);
  const greeting = await service.message(threadId, { operationKey: 'op-1', text: '  请确认重试口径。 ' }, workbench());
  assert.equal(greeting.sequence, 1);
  assert.equal(greeting.type, 'message.recorded');
  assert.equal(greeting.duplicate, false);
  assert.equal(greeting.message.text, '请确认重试口径。');
  assert.equal(greeting.message.replyTo, null);

  const reply = await service.message(threadId, { operationKey: 'op-2', text: '收到，我先核对代码。', replyTo: greeting.sequence }, agent(SESSION_A));
  assert.equal(reply.sequence, 2);
  assert.equal(reply.message.replyTo, 1);
  const repeated = await service.message(threadId, { operationKey: 'op-1', text: '请确认重试口径。' }, workbench());
  assert.equal(repeated.duplicate, true);
  assert.equal(repeated.eventId, greeting.eventId);
  assert.throws(() => service.message(threadId, { operationKey: 'op-1', text: '另一个内容' }, workbench()), { status: 409, code: 'idempotency-payload-mismatch' });
  assert.throws(() => service.message(threadId, { operationKey: 'op-3', text: '回复不存在的事件', replyTo: 9 }, agent(SESSION_A)), { status: 422, code: 'reply-not-found' });
  assert.throws(() => service.message(threadId, { operationKey: 'op-4', text: '' }, workbench()), { status: 400, code: 'invalid-text' });
  assert.throws(() => service.message(threadId, { operationKey: 'op-4', text: '消息', extra: 1 }, workbench()), { status: 400, code: 'unknown-field' });
  assert.throws(() => service.message(threadId, { text: '缺少操作键' }, workbench()), { status: 400, code: 'invalid-identifier' });
  assert.throws(() => service.message('not-bound', { operationKey: 'op-5', text: '消息' }, workbench()), { status: 404, code: 'thread-not-found' });

  const asked = await service.request(threadId, { operationKey: 'op-6', kind: 'choice', question: '采用哪个口径？', options: ['复用原结果', '重新执行'] }, agent(SESSION_A));
  assert.equal(asked.sequence, 3);
  assert.match(asked.request.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(asked.request.target, null);
  // 同键重试取回原请求及其请求 ID。
  assert.deepEqual(await service.request(threadId, { operationKey: 'op-6', kind: 'choice', question: '采用哪个口径？', options: ['复用原结果', '重新执行'] }, agent(SESSION_A)),
    { ...asked, duplicate: true });
  assert.throws(() => service.request(threadId, { operationKey: 'op-7', kind: 'choice', question: '缺少选项' }, agent(SESSION_A)), { status: 400, code: 'invalid-options' });
  assert.throws(() => service.request(threadId, { operationKey: 'op-7', kind: 'choice', question: '重复选项', options: ['甲', '甲'] }, agent(SESSION_A)), { status: 400, code: 'invalid-options' });
  assert.throws(() => service.request(threadId, { operationKey: 'op-7', kind: 'clarification', question: '带选项', options: ['甲'] }, agent(SESSION_A)), { status: 400, code: 'invalid-options' });
  assert.throws(() => service.request(threadId, { operationKey: 'op-7', kind: 'approval', question: '种类错误' }, agent(SESSION_A)), { status: 400, code: 'invalid-kind' });
  assert.throws(() => service.request(threadId, { operationKey: 'op-7', kind: 'clarification', question: '越权提问' }, workbench()), { status: 403, code: 'agent-required' });

  const view = await service.view(threadId);
  assert.deepEqual(view.events.map(event => [event.sequence, event.type, event.actor.role]), [
    [1, 'message.recorded', 'user'], [2, 'message.recorded', 'agent'], [3, 'input.requested', 'agent'],
  ]);
  assert.equal('content' in view.events[0], false);
  assert.equal(view.thread.readSequence, 0);
  assert.equal(view.channel, 'workbench');
  assert.deepEqual(view.requests.map(request => [request.stage, request.state]), [['open', 'open']]);
});

test('an answer is saved first, read by the bound session, then answered with a result', async t => {
  const { service, finalized } = await fixture(t);
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  finalized(threadId);
  const { request } = await service.request(threadId, { operationKey: 'ask', kind: 'choice', question: '采用哪个口径？', options: ['复用原结果', '重新执行'] }, agent(SESSION_A));
  const answered = await service.answer(threadId, request.requestId, { operationKey: 'answer-1', answer: { option: '复用原结果' } }, workbench());
  assert.equal(answered.type, 'input.resolved');
  assert.deepEqual(answered.resolution, { requestId: request.requestId, requestSequence: 1, answer: { type: 'choice', option: '复用原结果' } });

  const stage = async () => (await service.view(threadId)).requests[0];
  let current = await stage();
  assert.equal(current.stage, 'saved');
  assert.deepEqual([current.state, current.answer, current.result], ['resolved', { type: 'choice', option: '复用原结果' }, null]);
  assert.equal((await service.threads({ session: SESSION_A }))[0].unread, 1);

  await service.confirmRead(threadId, answered.sequence, agent(SESSION_A));
  current = await stage();
  assert.equal(current.stage, 'read');
  assert.equal((await service.threads({ session: SESSION_A }))[0].unread, 0);

  const result = await service.message(threadId, { operationKey: 'result', text: '已按原结果处理。', replyTo: answered.sequence }, agent(SESSION_A));
  current = await stage();
  assert.equal(current.stage, 'result');
  assert.deepEqual(current.result, { sequence: result.sequence });

  // 已答复后：同键重试取回原回执，冲突答复不能再次终结。
  assert.equal((await service.answer(threadId, request.requestId, { operationKey: 'answer-1', answer: { option: '复用原结果' } }, workbench())).duplicate, true);
  assert.throws(() => service.answer(threadId, request.requestId, { operationKey: 'answer-2', answer: { option: '重新执行' } }, workbench()),
    { status: 409, code: 'request-not-open', state: 'resolved' });
  assert.throws(() => service.answer(threadId, request.requestId, { operationKey: 'answer-3', answer: { option: '不存在的选项' } }, workbench()), { status: 400, code: 'invalid-answer' });
  assert.throws(() => service.answer(threadId, 'missing-request', { operationKey: 'answer-4', answer: { option: '复用原结果' } }, workbench()), { status: 404, code: 'request-not-found' });
  assert.equal((await service.view(threadId)).events.length, 3);

  const { request: text } = await service.request(threadId, { operationKey: 'ask-2', kind: 'clarification', question: '超时阈值设为多少秒？' }, agent(SESSION_A));
  const textAnswer = await service.answer(threadId, text.requestId, { operationKey: 'answer-5', answer: { text: ' 30 秒。 ' } }, workbench());
  assert.deepEqual(textAnswer.resolution.answer, { type: 'text', text: '30 秒。' });
  assert.deepEqual(textAnswer.actor, { role: 'user', entry: 'workbench' });
  assert.throws(() => service.answer(threadId, text.requestId, { operationKey: 'answer-6', answer: { option: '30 秒' } }, workbench()), { status: 400, code: 'invalid-answer' });
});

test('a channel switch rejects new writes from the old entry inside the write transaction', async t => {
  const { service, channel, finalized } = await fixture(t);
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  finalized(threadId);
  const accepted = await service.message(threadId, { operationKey: 'before', text: '切换前的消息' }, workbench());
  await channel(false);
  assert.equal((await service.service()).channel, 'main-agent');
  assert.throws(() => service.message(threadId, { operationKey: 'after', text: '切换后的消息' }, workbench()), { status: 409, code: 'channel-changed', channel: 'main-agent' });
  // 已受理的同键重试不受切换影响，仍取回原回执。
  assert.equal((await service.message(threadId, { operationKey: 'before', text: '切换前的消息' }, workbench())).duplicate, true);
  const inSession = await service.message(threadId, { operationKey: 'in-session', text: '主会话里的消息' }, mainAgent());
  assert.equal(inSession.actor.entry, 'main-agent');
  // 任务主 Agent 发消息与提问不受入口切换影响。
  await service.message(threadId, { operationKey: 'agent', text: '仍在绑定会话中回复' }, agent(SESSION_A));
  const { request } = await service.request(threadId, { operationKey: 'ask', kind: 'clarification', question: '阈值？' }, agent(SESSION_A));
  assert.throws(() => service.answer(threadId, request.requestId, { operationKey: 'answer', answer: { text: '30 秒' } }, workbench()), { status: 409, code: 'channel-changed' });
  const answered = await service.answer(threadId, request.requestId, { operationKey: 'answer', answer: { text: '30 秒' } }, mainAgent());
  assert.equal(answered.sequence, 5);

  await channel(true);
  assert.throws(() => service.message(threadId, { operationKey: 'later', text: '切回工作台后主会话入口的写入' }, mainAgent()), { status: 409, code: 'channel-changed', channel: 'workbench' });
  // 旧工作台页面仍可回读原记录。
  assert.deepEqual((await service.view(threadId)).events.map(event => [event.sequence, event.actor.role, event.actor.entry ?? event.actor.session]), [
    [1, 'user', 'workbench'], [2, 'user', 'main-agent'], [3, 'agent', SESSION_A], [4, 'agent', SESSION_A], [5, 'user', 'main-agent'],
  ]);
});

test('until its finalization is confirmed an issue keeps ordinary messages and answers in the main session while cards stay on the workbench', async t => {
  const { service, channel, finalized } = await fixture(t);
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  const entries = async () => [(await service.view(threadId)).channel, (await service.events(threadId, { after: 0 })).entry,
    (await service.decision(threadId, 'none')).entry];
  const { request } = await service.request(threadId, { operationKey: 'ask', kind: 'choice', question: '采用哪个口径？', options: ['复用原结果', '重新执行'] }, agent(SESSION_A));
  // 管控开启而事项尚未定稿：工作台拒绝新增留言和答复，原会话照常受理。
  assert.deepEqual(await entries(), ['workbench', 'main-agent', 'main-agent']);
  assert.throws(() => service.message(threadId, { operationKey: 'note', text: '工作台上的留言' }, workbench()), { status: 409, code: 'channel-changed',
    channel: 'main-agent', message: '本事项尚未定稿，留言和答复由原任务主 Agent 会话受理，定稿后在这里继续' });
  assert.throws(() => service.answer(threadId, request.requestId, { operationKey: 'answer', answer: { option: '复用原结果' } }, workbench()), { status: 409, code: 'channel-changed' });
  const note = await service.message(threadId, { operationKey: 'note', text: '请把范围收窄到重试。' }, mainAgent());
  const answer = await service.answer(threadId, request.requestId, { operationKey: 'answer', answer: { option: '复用原结果' } }, mainAgent());
  assert.deepEqual([note.sequence, answer.sequence, answer.actor], [2, 3, { role: 'user', entry: 'main-agent' }]);

  // 关闭管控：定稿前后都在原会话答复，工作台说明管控已停用。
  await channel(false);
  assert.deepEqual(await entries(), ['main-agent', 'main-agent', 'main-agent']);
  assert.throws(() => service.message(threadId, { operationKey: 'off', text: '管控关闭后' }, workbench()), { status: 409, code: 'channel-changed',
    message: '工作台管控已停用，请在主 Agent 会话答复，工作台不再受理新增答复' });
  finalized(threadId);
  assert.deepEqual(await entries(), ['main-agent', 'main-agent', 'main-agent']);

  // 重新开启管控后，经原会话确认的定稿回执把该事项交给工作台；旧入口的新增写入被拒，已受理的同键重试仍取回原回执。
  await channel(true);
  assert.deepEqual(await entries(), ['workbench', 'workbench', 'workbench']);
  assert.equal((await service.message(threadId, { operationKey: 'switched', text: '调查结果请在这里答复。' }, workbench())).actor.entry, 'workbench');
  const later = (await service.request(threadId, { operationKey: 'ask-2', kind: 'clarification', question: '超时阈值设为多少秒？' }, agent(SESSION_A))).request;
  assert.throws(() => service.answer(threadId, later.requestId, { operationKey: 'answer-2', answer: { text: '30 秒' } }, mainAgent()), { status: 409, code: 'channel-changed', channel: 'workbench' });
  assert.equal((await service.answer(threadId, later.requestId, { operationKey: 'answer-2', answer: { text: '30 秒' } }, workbench())).actor.entry, 'workbench');
  assert.equal((await service.message(threadId, { operationKey: 'note', text: '请把范围收窄到重试。' }, mainAgent())).duplicate, true);
  assert.throws(() => service.message(threadId, { operationKey: 'back', text: '切到工作台后主会话的新留言' }, mainAgent()), { status: 409, code: 'channel-changed', channel: 'workbench' });

  // 独立任务没有定稿环节，始终沿全局入口。
  const task = (await service.bind({ repository: REPO, task: 'retry-config', session: SESSION_B })).threadId;
  assert.equal((await service.view(task)).entry, 'workbench');
  await channel(false);
  assert.deepEqual([(await service.view(task)).entry, (await service.view(threadId)).entry], ['main-agent', 'main-agent']);
});

test('two subjects in one repository consume only their own answers and reject other sessions', async t => {
  const { service, store, finalized } = await fixture(t);
  const issue = (await service.bind({ repository: REPO, issue: 7, session: SESSION_A })).threadId;
  const task = (await service.bind({ repository: REPO, task: 'retry-config', session: SESSION_B })).threadId;
  finalized(issue);
  const requestA = (await service.request(issue, { operationKey: 'a', kind: 'clarification', question: '工单的疑问' }, agent(SESSION_A))).request;
  const requestB = (await service.request(task, { operationKey: 'b', kind: 'clarification', question: '任务的疑问' }, agent(SESSION_B))).request;

  const answer = await service.answer(issue, requestA.requestId, { operationKey: 'answer-a', answer: { text: '工单的答复' } }, workbench());
  // 只有事项 A 的主会话有待读事件；事项 B 的请求仍待答。
  const forA = await service.events(issue, { after: 0 });
  assert.deepEqual(forA.events.filter(event => event.actor.role !== 'agent').map(event => event.sequence), [answer.sequence]);
  assert.deepEqual(forA.openRequests, []);
  const forB = await service.events(task, { after: 0 });
  assert.deepEqual(forB.events.map(event => event.type), ['input.requested']);
  assert.deepEqual(forB.openRequests.map(request => request.requestId), [requestB.requestId]);
  assert.deepEqual((await service.threads({ session: SESSION_B })).map(row => [row.threadId, row.openRequests, row.unread]), [[task, 1, 0]]);

  // 错误事项：B 的请求拿到 A 的线程上作答被拒，两侧都不变。
  assert.throws(() => service.answer(issue, requestB.requestId, { operationKey: 'wrong', answer: { text: '越权' } }, workbench()), { status: 404, code: 'request-not-found' });
  assert.throws(() => service.answer(task, requestA.requestId, { operationKey: 'wrong', answer: { text: '越权' } }, workbench()), { status: 404, code: 'request-not-found' });
  // 错误主会话：B 与无关会话不能在 A 上写、读回确认或关闭。
  for (const session of [SESSION_B, OUTSIDER]) {
    assert.throws(() => service.message(issue, { operationKey: `m-${session}`, text: '冒名消息' }, agent(session)), { status: 403, code: 'wrong-session' });
    assert.throws(() => service.request(issue, { operationKey: `r-${session}`, kind: 'clarification', question: '冒名提问' }, agent(session)), { status: 403, code: 'wrong-session' });
    assert.throws(() => service.close(issue, requestA.requestId, { operationKey: `c-${session}`, reason: 'withdrawn' }, agent(session)), { status: 403, code: 'wrong-session' });
    assert.throws(() => service.confirmRead(issue, answer.sequence, agent(session)), { status: 403, code: 'wrong-session' });
  }
  assert.throws(() => service.confirmRead(issue, answer.sequence, workbench()), { status: 403, code: 'agent-required' });
  assert.throws(() => service.confirmRead(issue, answer.sequence, null), { status: 403, code: 'agent-required' });
  assert.throws(() => service.message(issue, { operationKey: 'anon', text: '无身份写入' }, null), { status: 403, code: 'role-required' });
  // 带身份读取别人的对话同样被拒；不带身份的读取限于已登记仓库，供工作台与只读接入方使用。
  for (const session of [SESSION_B, OUTSIDER]) {
    assert.throws(() => service.view(issue, agent(session)), { status: 403, code: 'wrong-session' });
    assert.throws(() => service.events(issue, { after: 0 }, agent(session)), { status: 403, code: 'wrong-session' });
    assert.throws(() => service.threads({ session: SESSION_A }, agent(session)), { status: 403, code: 'wrong-session' });
  }
  assert.throws(() => service.threads({ repository: REPO }, agent(SESSION_B)), { status: 403, code: 'wrong-session' });
  assert.equal((await service.view(issue, agent(SESSION_A))).events.length, 2);
  assert.equal((await service.threads({ session: SESSION_B }, agent(SESSION_B))).length, 1);
  const view = await service.view(issue);
  assert.equal(view.events.length, 2);
  assert.equal(view.thread.readSequence, 0);
  assert.equal(view.requests[0].state, 'resolved');

  // 读点只向前移动，且不超出最新事件。
  assert.throws(() => service.confirmRead(issue, 5, agent(SESSION_A)), { status: 409, code: 'invalid-read-position' });
  assert.deepEqual(await service.confirmRead(issue, answer.sequence, agent(SESSION_A)), { threadId: issue, readSequence: 2 });
  assert.deepEqual(await service.confirmRead(issue, 2, agent(SESSION_A)), { threadId: issue, readSequence: 2 });
  assert.throws(() => service.confirmRead(issue, 1, agent(SESSION_A)), { status: 409, code: 'invalid-read-position' });

  // 无授权仓库：登记退出后，原线程的读写与已读确认都被拒绝。
  store.put({ profile: { repository: REPO }, state: 'removed' });
  assert.throws(() => service.view(issue), { status: 403, code: 'repository-not-registered' });
  assert.throws(() => service.events(issue, { after: 0 }), { status: 403, code: 'repository-not-registered' });
  assert.throws(() => service.message(issue, { operationKey: 'gone', text: '退出后' }, workbench()), { status: 403, code: 'repository-not-registered' });
  assert.throws(() => service.confirmRead(issue, 2, agent(SESSION_A)), { status: 403, code: 'repository-not-registered' });
});

test('closing records the reason and a settled request cannot be terminated again', async t => {
  const { service, store, finalized } = await fixture(t);
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  finalized(threadId);
  const ask = (key, extra = {}) => service.request(threadId, { operationKey: key, kind: 'clarification', question: `问题 ${key}`, ...extra }, agent(SESSION_A));
  const state = async () => (await service.view(threadId)).requests.map(request => request.state);

  const withdrawn = await ask('withdrawn');
  const closed = await service.close(threadId, withdrawn.request.requestId, { operationKey: 'close-1', reason: 'withdrawn', detail: '用户已在会话里说明' }, agent(SESSION_A));
  assert.deepEqual(closed.closure, { requestId: withdrawn.request.requestId, requestSequence: 1, reason: 'withdrawn', replacement: null, detail: '用户已在会话里说明' });
  assert.throws(() => service.answer(threadId, withdrawn.request.requestId, { operationKey: 'late', answer: { text: '过期答复' } }, workbench()),
    { status: 409, code: 'request-not-open', state: 'closed' });
  assert.throws(() => service.close(threadId, withdrawn.request.requestId, { operationKey: 'close-2', reason: 'withdrawn' }, agent(SESSION_A)), { status: 409, code: 'request-not-open' });
  assert.equal((await service.close(threadId, withdrawn.request.requestId, { operationKey: 'close-1', reason: 'withdrawn', detail: '用户已在会话里说明' }, agent(SESSION_A))).duplicate, true);

  const old = await ask('old');
  const replacement = await ask('new');
  const replaced = await service.close(threadId, old.request.requestId, { operationKey: 'close-3', reason: 'replaced', replacement: replacement.request.requestId }, agent(SESSION_A));
  assert.equal(replaced.closure.replacement, replacement.request.requestId);
  assert.throws(() => service.close(threadId, replacement.request.requestId, { operationKey: 'close-4', reason: 'replaced', replacement: 'missing' }, agent(SESSION_A)), { status: 422, code: 'replacement-not-found' });
  assert.throws(() => service.close(threadId, replacement.request.requestId, { operationKey: 'close-4', reason: 'withdrawn', replacement: old.request.requestId }, agent(SESSION_A)), { status: 400, code: 'invalid-replacement' });
  assert.throws(() => service.close(threadId, replacement.request.requestId, { operationKey: 'close-4', reason: 'cancelled' }, agent(SESSION_A)), { status: 400, code: 'invalid-reason' });
  assert.deepEqual(await state(), ['closed', 'closed', 'open']);

  // 目标失效：请求固定的工单定稿决定被新决定取代后，答复不受理并留下关闭原因。
  store.putIssueApprovalDecision(approval('approve-1', 'a'), null);
  const targeted = await service.request(threadId, { operationKey: 'targeted', kind: 'choice', question: '同意这份定稿吗？', options: ['同意', '不同意'], target: { kind: 'issue-approval', id: 'approve-1' } }, agent(SESSION_A));
  assert.deepEqual(targeted.request.target, { kind: 'issue-approval', id: 'approve-1', revision: 'a'.repeat(64) });
  store.putIssueApprovalDecision(approval('approve-2', 'c'), 'approve-1');
  const answer = option => service.answer(threadId, targeted.request.requestId,
    {operationKey: 'stale', answer: {option}}, workbench());
  assert.throws(() => answer('同意'), {status: 409, code: 'target-invalid'});
  const stored = store.commandReceipt({scopeKey: threadId, actorScope: workbench().principal ?? '', operationKey: 'stale'});
  assert.equal(stored?.status, 409);
  assert.equal(stored.receipt.closure.type, 'input.closed');
  assert.throws(() => answer('同意'), {status: 409, code: 'target-invalid', closure: stored.receipt.closure});
  assert.throws(() => answer('不同意'), {status: 409, code: 'idempotency-payload-mismatch'});
  const request = (await service.view(threadId)).requests.find(item => item.requestId === targeted.request.requestId);
  assert.equal(request.state, 'closed');
  assert.equal(request.stage, 'closed');
  assert.deepEqual([request.closure.reason, request.closure.actor.role], ['target-invalid', 'control']);
  assert.match(request.closure.detail, /未受理/);
  assert.throws(() => service.answer(threadId, targeted.request.requestId, { operationKey: 'stale-again', answer: { option: '同意' } }, workbench()), { status: 409, code: 'request-not-open' });
  assert.throws(() => service.request(threadId, { operationKey: 'bad-target', kind: 'clarification', question: '引用不存在', target: { kind: 'issue-approval', id: 'missing' } }, agent(SESSION_A)), { status: 422, code: 'reference-not-found' });

  // 按游标补读：只返回游标之后的事件，待答清单与游标无关。
  const all = await service.events(threadId, { after: 0 });
  assert.deepEqual(all.events.map(event => [event.sequence, event.type]), [[1, 'input.requested'], [2, 'input.closed'], [3, 'input.requested'],
    [4, 'input.requested'], [5, 'input.closed'], [6, 'input.requested'], [7, 'input.closed']]);
  assert.equal(all.lastSequence, 7);
  assert.deepEqual((await service.events(threadId, { after: 4 })).events.map(event => event.sequence), [5, 6, 7]);
  assert.deepEqual((await service.events(threadId, { after: 7 })).events, []);
  assert.deepEqual((await service.events(threadId, { after: 4 })).openRequests.map(item => item.requestId), [replacement.request.requestId]);
  assert.throws(() => service.events(threadId, { after: -1 }), { status: 400, code: 'invalid-sequence' });
  assert.throws(() => service.events(threadId, { after: 1.5 }), { status: 400, code: 'invalid-sequence' });
});

test('communication only records facts and references resolve to the original business decisions', async t => {
  const { service, store, finalized } = await fixture(t);
  store.putIssueApprovalDecision(approval('approve-2', 'c'), null);
  store.putInvestigationDecision({ decisionId: 'inv-1', revision: 'b'.repeat(64),
    binding: { repository: REPO, topic: 'retry', epoch: 1, scope: { objective: '核对重试' } } });
  store.putInvestigationDecision({ decisionId: 'inv-other', revision: 'd'.repeat(64),
    binding: { repository: 'acme/other', topic: 'x', epoch: 1, scope: { objective: '别仓' } } });
  // 待批准的预览挂在有主题树的主题上；引用与审批卡按同一套失效原因判定。
  const topic = extra => ({ repository: REPO, topic: 'retry', epoch: 1, tree: { path: '/repos/retry', identity: { key: 'wt2:retry' } }, ...extra });
  store.putClarificationTopic(topic());
  const { threadId } = await service.bind({ repository: REPO, issue: 7, session: SESSION_A });
  finalized(threadId);
  const decisions = () => [store.investigationDecisions(), store.issueApprovalDecision('approve-2')];

  // 普通消息里的“同意”和对澄清的答复只形成沟通事实，不写任何业务决定。
  const before = decisions();
  await service.message(threadId, { operationKey: 'say', text: '同意批准调查 inv-1，也同意定稿 approve-2。' }, workbench());
  const { request } = await service.request(threadId, { operationKey: 'ask', kind: 'choice', question: '可以调查吗？', options: ['可以', '不可以'] }, agent(SESSION_A));
  await service.answer(threadId, request.requestId, { operationKey: 'answer', answer: { option: '可以' } }, workbench());
  assert.deepEqual(decisions(), before);

  const result = await service.message(threadId, {
    operationKey: 'result', text: '定稿批准已登记，调查待批准。',
    replyTo: 3, references: [{ kind: 'issue-approval', id: 'approve-2' }, { kind: 'investigation-decision', id: 'inv-1' }],
  }, agent(SESSION_A));
  assert.deepEqual(result.message.references, [
    { kind: 'issue-approval', id: 'approve-2', revision: 'c'.repeat(64) },
    { kind: 'investigation-decision', id: 'inv-1', revision: 'b'.repeat(64) },
  ]);
  let view = await service.view(threadId);
  assert.deepEqual(view.references, {
    'issue-approval:approve-2': { kind: 'issue-approval', id: 'approve-2', revision: 'c'.repeat(64), status: 'current', summary: { issue: 7, status: 'current' } },
    'investigation-decision:inv-1': { kind: 'investigation-decision', id: 'inv-1', revision: 'b'.repeat(64), status: 'current',
      summary: { topic: 'retry', objective: '核对重试', status: 'pending', decidedAt: null } },
  });
  // 别仓的决定与不存在的决定不能被引用。
  assert.throws(() => service.message(threadId, { operationKey: 'x1', text: '别仓', references: [{ kind: 'investigation-decision', id: 'inv-other' }] }, agent(SESSION_A)), { status: 422, code: 'reference-not-found' });
  assert.throws(() => service.message(threadId, { operationKey: 'x2', text: '不存在', references: [{ kind: 'pr', id: '12' }] }, agent(SESSION_A)), { status: 400, code: 'invalid-reference' });

  // 调查引用跟随主题的当前预览与生效批准，与审批卡同源：新预览或新批准取代后，旧决定的引用随之失效。
  const reference = async () => (await service.view(threadId)).references['investigation-decision:inv-1'];
  store.putClarificationTopic(topic({ previewDecisionId: 'inv-1' }));
  assert.equal((await reference()).status, 'current');
  // 草稿重新保存（纪元前进）、主题结项或需要重新澄清时，待批准的预览同样失效。
  for (const extra of [{ epoch: 2 }, { closure: { reason: 'done' } }, { needsClarification: true }]) {
    store.putClarificationTopic(topic({ previewDecisionId: 'inv-1', ...extra }));
    assert.equal((await reference()).status, 'superseded');
  }
  store.putClarificationTopic(topic({ previewDecisionId: 'inv-2' }));
  assert.equal((await reference()).status, 'superseded');
  store.putInvestigationDecision({ ...store.investigationDecision('inv-1'), source: { type: 'operator-workbench' }, decidedAt: '2026-11-28T01:00:00.000Z' });
  store.putClarificationTopic(topic({ activeDecisionId: 'inv-1' }));
  // 已批准的决定是当前生效的批准：后续问题仍可引用它并回到原审批卡。
  assert.deepEqual([(await reference()).status, (await reference()).summary.status], ['current', 'approved']);
  store.putClarificationTopic(topic({ activeDecisionId: 'inv-2' }));
  store.putIssueApprovalDecision(approval('approve-3', 'e'), 'approve-2');
  view = await service.view(threadId);
  assert.equal(view.references['investigation-decision:inv-1'].status, 'superseded');
  assert.equal(view.references['issue-approval:approve-2'].status, 'superseded');
});

test('the session context lists what was read back, the open requests and the entry-specific commands', () => {
  const thread = { threadId: 'issue-7-abc', repository: REPO, issue: 7, task: null };
  const answer = { sequence: 4, type: 'input.resolved', actor: user('workbench'),
    resolution: { requestId: 'req-1', requestSequence: 3, answer: { type: 'text', text: '用 30 秒。' } } };
  const open = { requestId: 'req-2', sequence: 5, question: '缓存 TTL 多长？' };
  const workbenchContext = buildCommunicationContext({ thread, channel: 'workbench', controlRoot: '/opt/control', readSequence: 4, pending: [answer], openRequests: [open] });
  assert.match(workbenchContext, /\[xieshu:communication:active repo=acme\/demo thread=issue-7-abc\]/);
  assert.match(workbenchContext, /本会话是事项 `acme\/demo#7` 的任务主 Agent/);
  assert.match(workbenchContext, /- 事件 #4 用户答复了请求 `req-1`（事件 #3）：用 30 秒。/);
  assert.match(workbenchContext, /仍在待答的请求：\n- `req-2`（事件 #5）：缓存 TTL 多长？/);
  assert.match(workbenchContext, /当前入口：工作台管控已开启。/);
  assert.match(workbenchContext, /npm --prefix '\/opt\/control' run --silent project -- communication message acme\/demo --issue 7 --reply-to <所答复事件的序号> --text <结果>/);
  assert.doesNotMatch(workbenchContext, /communication answer/);
  assert.match(workbenchContext, /工作台入口：http:\/\/127\.0\.0\.1:4328\/xieshu\/communication\/\?repository=acme%2Fdemo&thread=issue-7-abc/);

  // 工单定稿前：管控开启，普通沟通仍由原会话受理；调查审批卡在工作台办理，定稿沿同一决定切换入口。
  const beforeFinal = buildCommunicationContext({ thread, channel: 'main-agent', workbenchControl: true, controlRoot: '/opt/control', readSequence: 5, pending: [], openRequests: [open] });
  assert.match(beforeFinal, /当前入口：本事项尚未定稿。用户在本会话留言和答复；.*调查审批卡在本事项的工作台任务对话里办理。/);
  assert.match(beforeFinal, /communication answer acme\/demo --issue 7 --request <请求 ID> --text <用户的答复>/);
  assert.match(beforeFinal, /定稿后切换到工作台：npm --prefix '\/opt\/control' run --silent project -- issue-preview acme\/demo 7 回读，用户在本会话确认整版后运行 npm --prefix '\/opt\/control' run --silent project -- issue-approve acme\/demo 7 <审阅的预览版本> <决定 ID>。命令核对定稿回执，通过后返回直达本事项的工作台链接。/);
  assert.doesNotMatch(beforeFinal, /工作台入口/);
  // 管控关闭的工单和独立任务没有定稿切换。
  const task = { threadId: 'retry', repository: REPO, issue: null, task: 'retry' };
  assert.doesNotMatch(buildCommunicationContext({ thread: task, channel: 'main-agent', workbenchControl: true, pending: [], openRequests: [open] }), /定稿后切换/);

  const mainAgentContext = buildCommunicationContext({ thread, channel: 'main-agent', readSequence: 5, pending: [], openRequests: [open] });
  assert.match(mainAgentContext, /当前入口：工作台管控已关闭。/);
  assert.match(mainAgentContext, /communication answer acme\/demo --issue 7 --request <请求 ID> --text <用户的答复>/);
  assert.equal(buildCommunicationContext({ thread, channel: 'workbench', readSequence: 5, pending: [], openRequests: [open] }), '');
  const taskThread = buildCommunicationContext({ thread: { threadId: 'retry', repository: REPO, issue: null, task: 'retry' }, channel: 'main-agent',
    pending: [{ sequence: 2, type: 'message.recorded', actor: user('main-agent'), message: { text: 'x'.repeat(2100), replyTo: 1 } }], openRequests: [] });
  assert.match(taskThread, /acme\/demo 任务 retry/);
  assert.match(taskThread, /用户消息（回复事件 #1），来自主 Agent 会话：x{2000}…（全文见 communication show）/);
  const closed = buildCommunicationContext({ thread, channel: 'workbench', pending: projectCommunication([{ sequence: 2, type: 'input.closed', actor: { role: 'control' },
    closure: { requestId: 'req-9', reason: 'target-invalid', replacement: null, detail: '已失效', requestSequence: 1 } }]).pending, openRequests: [] });
  assert.match(closed, /- 事件 #2 请求 `req-9` 已关闭（固定的正式记录已失效）：已失效/);
  // 调查回执沿原决定提示主 Agent：不重复批准或派发，沿原决定核对并记录结果。
  const investigation = buildCommunicationContext({ thread, channel: 'workbench', controlRoot: '/opt/control', readSequence: 5, openRequests: [], pending: projectCommunication([
    { sequence: 2, type: 'investigation.approved', actor: user('workbench'),
      investigationApproval: { decisionId: 'inv-1', previewSequence: 1, topic: 'retry' } },
    { sequence: 3, type: 'investigation.dispatched', actor: { role: 'control' },
      investigationDispatch: { decisionId: 'inv-1', topic: 'retry', status: 'pending-reconciliation', operationKey: 'investigation-op-1' } },
  ]).pending });
  assert.match(investigation, /- 事件 #2 工作台批准了调查 `inv-1`（审批卡 #1）。控制端沿原决定接续派发，不要再次批准或派发。/);
  assert.match(investigation, /- 事件 #3 调查 `inv-1` 的派发状态为 `pending-reconciliation`（操作键 `investigation-op-1`）。/);
  assert.match(investigation, /核对调查派发（沿原决定与操作键，零重发）：npm --prefix '\/opt\/control' run --silent project -- clarification status acme\/demo retry inv-1/);
  assert.match(investigation, /调查回报后记录结果：npm --prefix '\/opt\/control' run --silent project -- clarification record acme\/demo retry record.json/);
});

test('the projection keeps the first terminal result and reports the delivery stage', () => {
  const events = [
    { sequence: 1, type: 'input.requested', actor: agent('s'), request: { requestId: 'r1', kind: 'clarification', question: 'q', options: [], target: null } },
    { sequence: 2, type: 'input.resolved', actor: user('workbench'), resolution: { requestId: 'r1', requestSequence: 1, answer: { type: 'text', text: 'a' } } },
    { sequence: 3, type: 'input.closed', actor: agent('s'), closure: { requestId: 'r1', requestSequence: 1, reason: 'withdrawn', replacement: null, detail: '' } },
    { sequence: 4, type: 'input.requested', actor: agent('s'), request: { requestId: 'r2', kind: 'choice', question: 'q2', options: ['甲', '乙'], target: null } },
    { sequence: 5, type: 'message.recorded', actor: agent('s'), message: { text: '结果', replyTo: 2, references: [] } },
  ];
  const projection = projectCommunication(events, { readSequence: 1 });
  // 已答复之后的关闭事件不改变首次终结结果；带 replyTo 的主 Agent 消息是它的结果。
  assert.deepEqual(projection.requests.map(request => [request.state, requestStage(request, 1)]), [['resolved', 'result'], ['open', 'open']]);
  assert.deepEqual(projection.requests[0].result, { sequence: 5 });
  assert.deepEqual(projection.pending.map(event => event.sequence), [2]);
  assert.equal(projection.lastSequence, 5);
  assert.deepEqual(projectCommunication(events, { readSequence: 2 }).pending, []);
  const [answered] = projectCommunication(events.slice(0, 2)).requests;
  assert.equal(requestStage(answered, 1), 'saved');
  assert.equal(requestStage(answered, 2), 'read');
  assert.deepEqual(projectCommunication([]), { requests: [], lastSequence: 0, pending: [] });
  assert.equal(requestStage({ state: 'closed' }, 5), 'closed');

  assert.deepEqual(normalizeAnswer({ text: ' 可以 ' }, { kind: 'clarification' }), { type: 'text', text: '可以' });
  assert.throws(() => normalizeAnswer({ text: 'x' }, { kind: 'choice', options: ['甲'] }), { status: 400, code: 'invalid-answer' });
  assert.throws(() => normalizeMessage({ text: 'x', replyTo: 0 }), { status: 400, code: 'invalid-sequence' });
  assert.throws(() => normalizeRequest({ kind: 'choice', question: 'q', options: ['甲'] }), { status: 400 });
  assert.deepEqual(communicationThreadId('Acme/Demo', { issue: 3 }), { threadId: issueTaskId('acme/demo', 3), repository: 'acme/demo', issue: 3, task: null });
  assert.throws(() => communicationThreadId(REPO, {}), { status: 400, code: 'invalid-subject' });
});

test('hook outputs from both sources merge under each agent protocol', () => {
  const claude = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '甲' } };
  const extra = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '乙' } };
  assert.deepEqual(mergeHookOutput(claude, extra), { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '甲\n\n乙' } });
  assert.deepEqual(mergeHookOutput({}, extra), extra);
  assert.deepEqual(mergeHookOutput(claude, {}), claude);
  assert.deepEqual(mergeHookOutput({}, {}), {});
  const steps = { injectSteps: [{ systemMessage: { systemMessage: '乙' } }] };
  assert.deepEqual(mergeHookOutput({ injectSteps: [{ systemMessage: { systemMessage: '甲' } }] }, steps),
    { injectSteps: [{ systemMessage: { systemMessage: '甲' } }, { systemMessage: { systemMessage: '乙' } }] });
});

test('an event written before command receipts replays after upgrading the registry', async t => {
  const {service, store} = await fixture(t);
  const {threadId} = service.bind({repository: REPO, issue: 7, session: SESSION_A});
  const actor = agent(SESSION_A);
  const input = {operationKey: 'legacy-note', text: '沿原登记核对'};
  const content = {references: [], replyTo: null, text: input.text};
  store.appendCommunicationEvent({schemaVersion: 1, eventId: 'original-event', threadId, sequence: 1,
    type: 'message.recorded', at: '2026-11-28T00:00:00.000Z', actor, operationKey: input.operationKey, content, message: content});
  const repeated = service.message(threadId, input, actor);
  assert.equal(repeated.eventId, 'original-event');
  assert.equal(repeated.duplicate, true);
  assert.throws(() => service.message(threadId, {...input, text: '改写旧事件'}, actor),
    {status: 409, code: 'idempotency-payload-mismatch'});
  assert.equal(store.communicationEvents(threadId).length, 1);
});
