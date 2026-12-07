import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { communicationCommand } from '../src/control/communication-cli.mjs';
import { controllerWakeClient, issueCoordinatorSettings } from '../src/control/controller-wake-client.mjs';
import { inspectWakeSender } from '../src/control/project-health.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

test('controller token requires issue and original Run, has only gateway operations, and reads cached sender health', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'controller-gateway-'));
  const repository = 'example/task';
  const threadId = issueTaskId(repository, 31);
  const other = issueTaskId(repository, 32);
  const session = '11111111-1111-4111-8111-111111111111';
  const terminal = 'term_service';
  const env = {XIESHU_COMMUNICATION_HOME: home};
  const db = openProjectStore(path.join(home, 'registry.sqlite'));
  const service = communicationService(db, {storePath: 'private-registry'});
  db.put({state: 'active', profile: {repository}, onboardPlan: 'example-plan'});
  const id = threadId + '-intake';
  const reservation = {id, type: 'issueTaskIntake', workflowId: id, state: 'reserved', onboardPlan: 'example-plan', runId: 'original'};
  const calls = [];
  let state = 'sender-unavailable';
  let clock = Date.now();
  const gateway = wakeGateway(db, 'private-registry', {recordWakeOverdue: service.recordWakeOverdue, now: () => clock,
    transport: {
      senderAvailable: async () => assert.fail('use the verified handle probe'),
      senderTerminalHandle: async () => state === 'sender-unavailable' ? null : terminal,
      locate: async () => ({state: {'session-unavailable':'unavailable','session-busy':'busy', ready:'idle'}[state],
        workspaceIdentity: 'original-workspace'}),
      send: async (session, mail) => { calls.push([session, mail]); return {messageId: 'msg_' + calls.length}; },
    },
  });
  const listening = await listenCommunication(service, {port: 0, wakeGateway: gateway});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  const grant = (role, fields) => grantAccess(db, {role, repository, env, api: listening.url, ...fields});
  assert.throws(() => grant('controller'), {status: 403});
  grant('controller', {issue: 31, threadId});
  grant('controller', {issue: 32, threadId: other});
  grant('workbench', {});
  grant('reader', {});
  grant('source', {});
  env.XIESHU_OPERATOR_CREDENTIAL = grant('operator', {}).file;
  const client = (role, key) => communicationClient(listening.url,
    {token: machineCredential(role, key, env).token, ...(role === 'agent' && {session: key})});
  const scoped = client('controller', threadId);
  const workbench = client('workbench');
  const controller = controllerWakeClient(threadId, env);
  const foreground = issueCoordinatorSettings(threadId, {...env, ORCA_AGENT_SESSION_ID: session});
  const background = issueCoordinatorSettings(threadId,
    {...env, ORCA_AGENT_SESSION_ID: session, XIESHU_ISSUE_CONTROLLER_STARTER: 'null'});
  assert.equal(foreground.orcaCallerSessionId, session);
  assert.equal(background.orcaCallerSessionId, undefined);
  const intakeRunId = 'original';
  const body = {intakeRunId, operationKey: 'attempt-1', itemIds: ['delivery:example']};
  const denied = promise => assert.rejects(promise, {status: 403});
  service.bind({repository, issue: 31, session});
  grant('agent', {threadId, issue: 31, session});
  await denied(controller.submit(body));
  db.putOperation(repository, reservation);
  await denied(client('controller', other).submitWake(threadId, body));
  await denied(controller.submit({...body, intakeRunId: 'stale-run'}));
  await denied(workbench.submitWake(threadId, body));
  await denied(scoped.message(threadId, {operationKey: 'write', text: 'untrusted'}));
  await denied(scoped.bind({repository, issue: 32}));
  await denied(scoped.approveInvestigation(threadId, {}));
  await denied(scoped.renudge(threadId, {operationKey: 'retry', wakeKey: 'wake'}));
  await denied(scoped.events(threadId));
  await denied(scoped.threads({repository}));
  assert.deepEqual(calls, []);
  db.putCommunicationThread({...service.binding(threadId), continuation: {intakeRunId, workspaceIdentity: 'original-workspace'}});
  assert.equal((await controller.submit(body)).status, 'deferred');
  assert.equal((await controller.submit(body)).status, 'deferred');
  const wake = () => controller.get({intakeRunId, operationKey: body.operationKey});
  assert.deepEqual(await wake(), await controller.submit(body));
  const observed = {intakeRunId, operationKey: 'observation-original', delivery: {phase: 'checking', sha: 'a'.repeat(40)}};
  const first = await controller.sync(observed);
  assert.equal((await controller.sync(observed)).eventId, first.eventId);
  assert.equal(db.communicationEvents(threadId).at(-1).type, 'delivery.changed');
  assert.equal(db.pendingWakeOutbox(threadId).length, 2);
  for (const [next, delay] of [['sender-unavailable', 0], ['session-unavailable', 15_000],
    ['session-busy', 30_000], ['ready', 60_000]]) {
    state = next;
    clock += delay;
    await gateway.poll();
    assert.equal(calls.length, state === 'ready' ? 1 : 0);
    const expected = state === 'sender-unavailable' ? null : terminal;
    for (const authorized of [controller, client('operator')]) {
      const info = await authorized.service();
      assert.equal(info.senderHealth.state, state);
      assert.equal(Object.hasOwn(info.senderHealth, 'coordinatorHandle'), expected !== null);
      assert.equal(info.senderHealth.coordinatorHandle, expected ?? undefined);
      assert.equal(info.store, undefined);
    }
    for (const restricted of [workbench, client('reader'), client('source'), client('agent', session)]) {
      assert.equal((await restricted.service()).senderHealth, undefined);
    }
    assert.equal(await background.resolveCoordinatorHandle(), expected);
    assert.equal((await inspectWakeSender(repository, env)).detail, state);
  }
  assert.equal((await wake()).messageId, 'msg_1');
  assert.equal((await controller.submit(body)).messageId, 'msg_1');
  clock += 300_001;
  await gateway.poll();
  assert.equal(calls.length, 1);
  assert.equal((await wake()).status, 'claim-overdue');
  const alert = db.communicationEvents(threadId).at(-1);
  assert.equal(alert.type, 'claim-overdue');
  const args = ['re-nudge', repository, '--issue','31','--operation-key','operator-nudge','--wake-key',alert.alert.wakeKey];
  assert.equal((await communicationCommand(args, {env})).status, 'deferred');
  await gateway.poll();
  assert.equal((await communicationCommand(args, {env})).messageId, 'msg_2');
  await gateway.poll();
  assert.equal(calls.length, 2);
});
