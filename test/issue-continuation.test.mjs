import { putSetting } from './fixtures/config-settings.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Context } from '@temporalio/activity';
import { continuationItems } from '../src/domain/issue-continuation.mjs';
import { normalizeContinuationPlan } from '../src/domain/issue-continuation-plan.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { issueContinuationOrca } from '../src/agents/issue-continuation-orca.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { communicationService, continuationCommunicationFacts } from '../src/control/communication.mjs';
import { issueContinuationActivities } from '../src/control/issue-continuation-activities.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const repository = 'example/continuation';
const sessionId = randomUUID();
const childRunId = randomUUID();
const authorityRequest = randomUUID();
const candidateSha = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const childStep = { id: 'deploy', when: 'child-terminal', childIssue: 107, childRunId, phase: 'merged',
  action: 'deployment', next: '提交已授权部署到原入口', authorization: { requestId: authorityRequest, option: '部署固定版本' } };

test('开工接入沿原发起会话续办并释放已有历史终态的线程', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-attach-released-'));
  const filename = path.join(root, 'registry.sqlite');
  const env = {XIESHU_COMMUNICATION_HOME: root};
  const store = openProjectStore(filename);
  t.after(() => { store.close(); rmSync(root, {recursive: true, force: true}); });
  store.put({profile: {repository}, state: 'active'});
  const service = communicationService(store);
  const old = service.bind({repository, issue: 105, session: sessionId});
  grantAccess(store, {role: 'agent', repository, issue: 105, threadId: old.threadId, session: sessionId,
    api: 'http://127.0.0.1:4330', env});
  const legacy = new DatabaseSync(filename);
  const historical = {threadId: old.threadId, eventId: randomUUID(), operationKey: 'older-version', sequence: 1,
    actor: {role: 'control'}, type: 'delivery.changed', delivery: {state: 'ended', phase: 'closed'}};
  legacy.prepare('INSERT INTO communication_events VALUES(?,?,?,?)')
    .run(old.threadId, historical.sequence, historical.operationKey, JSON.stringify(historical));
  legacy.close();

  const issue = 106;
  const workflowId = issueTaskId(repository, issue);
  const intakeId = workflowId + '-intake';
  const runId = 'intake-original';
  const worker = randomUUID();
  const starter = {sessionId, workspaceIdentity: 'original-worktree'};
  const request = {repository, issue, workflowId, bindTaskConversation: true, startupContinuation: {starter}};
  store.putOperation(repository, {id: intakeId, workflowId: intakeId, type: 'issueTaskIntake', state: 'reserved', runId});
  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId: intakeId, runId}}}));
  const orca = {async locate(repo, session, identity) {
    assert.deepEqual([repo, session, identity], [repository, sessionId, starter.workspaceIdentity]);
    return {state: 'idle', workspaceIdentity: identity};
  }};
  const activities = issueContinuationActivities({request, runId, filename, env, orca});
  const result = await activities.attachIssueConversation({workflowId, sessionId: worker});
  assert.equal(result.registration?.sessionId, sessionId, result.reason);
  assert.equal(store.communicationThreadBySession(sessionId).threadId, workflowId);
  const releasedAt = store.communicationThread(old.threadId).releasedAt;
  assert.ok(releasedAt);
  assert.deepEqual(store.communicationEvents(old.threadId), [historical]);
  assert.equal(machineCredential('agent', worker, env), null);
  assert.deepEqual(await activities.attachIssueConversation({workflowId, sessionId: worker}), result);
  assert.equal(store.communicationThread(old.threadId).releasedAt, releasedAt);
});

test('交卷和 CI 条件各自匹配同一个完整候选，CI 复核期间保留等待', () => {
  const plan = { steps: [{ id: 'report', when: 'candidate' }, { id: 'review', when: 'ci-passed' }], replies: false };
  const delivery = { state: 'active', runId: childRunId, sha: candidateSha, pr: 82, reportId: 'original-report',
    phase: 'checking-ci', check: 'pending' };
  const items = continuationItems(plan, { delivery });
  assert.equal(items[0].ready, true);
  assert.match(items[1].reason, /CI/);
  delivery.check = 'passed';
  assert.equal(continuationItems(plan, { delivery })[1].ready, undefined);
  delivery.phase = 'awaiting-approval';
  assert.equal(continuationItems(plan, { delivery })[1].evidence.reportId, delivery.reportId);
  assert.equal(continuationItems(plan, { delivery })[1].ready, true);
});

test('续办计划限制归属，子单须绑定原 Run、终点和动作，开工须固定目标', () => {
  const context = { issue: 105, coordinationOnly: true };
  assert.deepEqual(normalizeContinuationPlan({ steps: [childStep], replies: false }, context).steps, [childStep]);
  assert.throws(() => normalizeContinuationPlan({ steps: [childStep] }, { ...context, coordinationOnly: false }));
  assert.throws(() => normalizeContinuationPlan({ steps: [{ ...childStep, childIssue: 105 }] }, context));
  assert.throws(() => normalizeContinuationPlan({ steps: [{ ...childStep, childRunId: [childRunId] }] }, context));
  assert.throws(() => normalizeContinuationPlan({ steps: [{ ...childStep, action: 'start-issue' }] }, context));
  const child = { state: 'ended', phase: 'merged', pr: 115, sha: candidateSha, mergeSha };
  const plan = { steps: [childStep], replies: false };
  assert.match(continuationItems(plan, { children: { deploy: child } })[0].reason, /独立授权/);
  const authorities = { deploy: { requestId: authorityRequest, sequence: 2 } };
  assert.equal(continuationItems(plan, { children: { deploy: { ...child, mergeSha: null } }, authorities })[0].invalid, true);
  assert.equal(continuationItems(plan, { children: { deploy: child }, authorities })[0].ready, true);
});

test('通信事实沿原请求和答复事件，接入前已解决的答复不回填，已读与实际回传共同成立才能对账', () => {
  const store = openProjectStore(':memory:');
  try {
    store.put({ profile: { repository }, state: 'active' });
    putSetting(store, 'interaction.operatorChannel', 'workbench');
    const service = communicationService(store);
    const { threadId } = service.bind({ repository, issue: 105, session: sessionId });
    // 定稿回执经原会话确认后该事项沿全局入口开放，工作台的答复发生在定稿之后。
    store.putCommunicationThread({ ...store.communicationThread(threadId),
      finalization: { decisionId: 'approve-1', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z' } });
    const agent = { role: 'agent', session: sessionId };
    const user = { role: 'user', entry: 'workbench' };
    const request = key => service.request(threadId, { operationKey: key, kind: 'choice', question: '是否部署固定版本？',
      options: ['部署固定版本', '暂缓'] }, agent);
    const answer = (key, id, option) => service.answer(threadId, id, { operationKey: key, answer: { option } }, user);
    const old = request('old-request');
    answer('old-answer', old.request.requestId, '部署固定版本');
    const current = request('current-request');
    const registration = { startSequence: current.sequence, openRequestIds: [current.request.requestId] };
    const plan = { steps: [{ ...childStep, authorization: { requestId: current.request.requestId, option: '部署固定版本' } }], replies: true };
    const facts = () => continuationCommunicationFacts(store, service.binding(threadId), registration, plan);
    assert.deepEqual(facts().requests.map(row => row.id), [current.request.requestId]);
    assert.equal(facts().authorities.deploy, undefined);
    const settled = service.answer(threadId, current.request.requestId, { operationKey: 'accepted',
      answer: { option: '部署固定版本' } }, { role: 'user', entry: 'main-agent', session: agent.session });
    assert.throws(() => answer('late', current.request.requestId, '暂缓'), {code: 'request-not-open'});
    assert.equal(facts().authorities.deploy.sequence, settled.sequence);
    const receipt = service.message(threadId, { operationKey: 'actual-result', text: '已查到部署回执',
      replyTo: settled.sequence }, agent);
    assert.equal(facts().requests[0].result, undefined);
    service.confirmRead(threadId, settled.sequence, agent);
    assert.equal(facts().requests[0].result.sequence, receipt.sequence);
    assert.equal(facts().requests[0].answer.eventId, settled.eventId);
  } finally { store.close(); }
});

test('Orca 续办复核原结构化会话和身份，按原请求与原邮件核对丢失回执', async () => {
  const worktreeId = 'repo::/bound';
  let phase = 'done';
  let identity = 'original-workspace';
  let match = false;
  let nativeSends = 0;
  const mail = { subject: '工单续办 原键', body: '原请求的固定内容' };
  const recipient = 'orca_session_id:' + sessionId;
  const transport = issueContinuationOrca(async (_program, [group, cmd, ...argv]) => {
    let result;
    if (group === 'agent' && cmd === 'show') result = { kind: 'chat', orcaSessionId: sessionId,
      places: [{ kind: 'chat', orcaSessionId: sessionId, worktreeId, hostId: 'local', paneKey: 'original-pane', state: phase }] };
    if (group === 'agent' && cmd === 'read') result = { kind: 'chat', orcaSessionId: sessionId, state: phase,
      entries: [{ kind: 'message', role: 'user', text: match
        ? `──── From: controller (status) ────\nSubject: ${mail.subject}\n${mail.body}\n[Reply: orca orchestration reply --id msg_original --from ${recipient} --body "..."]\n────`
        : 'unrelated' }] };
    if (group === 'worktree') result = { worktree: { id: worktreeId, identity: { key: identity, executionHostId: 'local' },
      projectId: 'github:' + repository, isArchived: false } };
    if (group === 'orchestration' && cmd === 'request-show') result = { state: 'completed', requestId: 'native-original',
      method: 'orchestration.send', receipt: { message: { id: 'msg_original', to_handle: recipient,
        subject: mail.subject, body: match ? mail.body : 'different' } } };
    if (group === 'orchestration' && cmd === 'send') {
      nativeSends++;
      assert.equal(argv[argv.indexOf('--to') + 1], recipient);
      assert.equal(argv[argv.indexOf('--type') + 1], 'handoff');
      return JSON.stringify({ ok: false, error: { code: 'receipt_lost', data: { orchestrationRequestId: 'native-original' } } });
    }
    return JSON.stringify({ ok: true, result });
  }, {fromTerminal: true});
  const locate = () => transport.locate(repository, sessionId, 'original-workspace', { history: true });
  assert.equal((await locate()).state, 'idle');
  phase = 'working';
  assert.equal((await locate()).state, 'busy');
  identity = 'another-workspace';
  assert.equal((await locate()).state, 'unavailable');
  identity = 'original-workspace';
  await assert.rejects(() => transport.send(sessionId, mail), { nativeCode: 'receipt_lost', receipt: { requestId: 'native-original' } });
  const attempt = { requestId: 'native-original' };
  assert.deepEqual(await transport.receipt(sessionId, mail, attempt, (await locate()).transcript), {});
  match = true;
  assert.deepEqual(await transport.receipt(sessionId, mail, attempt), { messageId: 'msg_original' });
  assert.deepEqual(await transport.receipt(sessionId, mail, attempt, (await locate()).transcript), { messageId: 'msg_original', observed: true });
  assert.equal(nativeSends, 1);
});

test('续办只认本次 handoff 的唯一原件，兼容 Orca 单引号回执和邮件说明', async () => {
  const sender = issueContinuationOrca();
  const mail = {subject: '协枢待办 event-1', body: '请回读\n事件 #42'};
  const envelope = [
    '──── From: TERM_1 (term_1) (handoff) ────',
    'Subject: ' + mail.subject, mail.body,
    `[Reply: orca orchestration reply --id msg_42 --from orca_session_id:${sessionId} --body '...']`,
    '────────────────────────────────────────────────────────────',
    '', '[Agent mail. Status never wakes: read the task.]',
  ].join('\n');
  const observe = (...texts) => sender.receipt(sessionId, mail, {}, {
    orcaSessionId: sessionId, entries: texts.map(text => ({kind: 'message', role: 'user', text})),
  });
  assert.deepEqual(await observe(envelope), {messageId: 'msg_42', observed: true});
  assert.deepEqual(await observe(envelope, envelope.replace('msg_42', 'msg_other')), {});
  const first = envelope.split('\n\n[Agent mail.')[0].replace('handoff', 'status').replace('msg_42', 'msg_first');
  const batch = '[Orca: 2 messages, oldest first; a later message from the same sender may supersede an earlier one.]\n\n'
    + first + '\n\n' + envelope;
  assert.deepEqual(await observe(batch), {});
  assert.deepEqual(await observe(batch.replace('事件 #42', '另一条\n\n事件')), {messageId: 'msg_42', observed: true});
  assert.deepEqual(await observe(batch.replace('msg_42', 'msg_first').replace('2 messages', '3 messages')), {});
  for (const other of [envelope.replace('handoff', 'question'), envelope.replace('event-1', 'event-2'),
    envelope.replace(sessionId, '00000000-0000-4000-8000-000000000099'),
    envelope.replace('#42', '#43'), envelope + '\n引用', '转发\n' + envelope]) {
    assert.deepEqual(await observe(other), {});
  }
});

test('父单续办在普通 V2 子单被 doctor 归档后仍可沿原 Run 读取终态，错绑或废弃子单不可用', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'xieshu-archived-child-facts-'));
  const filename = path.join(root, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(() => { store.close(); rmSync(root, {recursive: true, force: true}); });
  const profileDigest = 'c'.repeat(64);
  const address = '127.0.0.1:17349';
  store.put({profile: {repository}, state: 'active', onboardPlan: 'plan-1'});
  const service = communicationService(store);
  const parentIssue = 105;
  const parentWorkflow = issueTaskId(repository, parentIssue);
  const parentIntake = parentWorkflow + '-intake';
  const parentRunId = 'parent-run-1';
  const thread = service.bind({repository, issue: parentIssue, session: sessionId});
  const registration = {intakeRunId: parentRunId, sessionId, workspaceIdentity: 'ws-parent', startSequence: 0, openRequestIds: []};
  store.putCommunicationThread({...thread, continuation: registration});
  store.putOperation(repository, {id: parentIntake, workflowId: parentIntake, type: 'issueTaskIntake', state: 'reserved',
    repository, profileDigest, onboardPlan: 'plan-1', address, runId: parentRunId, intakeRequest: {coordinationOnly: true}});

  const childIssue = 107;
  const childWorkflow = issueTaskId(repository, childIssue);
  const childIntake = childWorkflow + '-intake';
  const archivedChild = {
    id: childIntake, workflowId: childIntake, type: 'issueTaskIntake', engineVersion: 'v2', state: 'done',
    repository, profileDigest, onboardPlan: 'plan-1', address, runId: childRunId,
    intakeRequest: {repository, profileDigest, workflowId: childWorkflow, issue: childIssue, engineVersion: 'v2'},
  };
  store.putOperation(repository, archivedChild);

  const client = {
    connection: {withDeadline: async (_deadline, action) => action()},
    workflow: {
      options: {namespace: 'default'},
      workflowService: {
        getWorkflowExecutionHistory: async ({execution}) => ({
          history: {events: [{workflowExecutionStartedEventAttributes: {
            workflowType: {name: 'deliveryCoreV2'},
            originalExecutionRunId: execution.runId,
            taskQueue: {name: 'xieshu-v2-' + execution.workflowId},
            input: {payloads: [{data: Buffer.from(JSON.stringify({
              repository, issue: childIssue, workflowId: childWorkflow, baseBranch: 'main', engineVersion: 'v2',
            }))}]},
          }}]},
        }),
      },
      getHandle: () => ({
        describe: async () => ({status: {name: 'COMPLETED'}}),
        result: async () => ({phase: 'merged', pr: 115, sha: candidateSha, mergeSha}),
        query: async () => null,
      }),
    },
  };
  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId: parentIntake, runId: parentRunId}}}));
  const activities = issueContinuationActivities({
    request: {repository, issue: parentIssue, workflowId: parentWorkflow, profileDigest, coordinationOnly: true},
    runId: parentRunId, client, filename, address,
    orca: {locate: async () => ({state: 'idle', workspaceIdentity: 'ws-parent'})},
    wakeGateway: {get: async () => null},
  });
  const plan = {steps: [{id: 'verify', when: 'child-terminal', childIssue, childRunId, phase: 'merged', action: 'verify-merge', next: '核对合入'}], replies: false};

  const facts = await activities.readIssueContinuation({registration, plan});
  assert.deepEqual(facts.children.verify, {
    state: 'ended', runId: childRunId, phase: 'merged', pr: 115, sha: candidateSha, mergeSha, baseBranch: 'main',
  });

  for (const mutation of [{discarded: true}, {runId: 'other-run'}, {onboardPlan: 'other-plan'},
    {address: '127.0.0.1:9999'}, {profileDigest: 'f'.repeat(64)}, {engineVersion: undefined},
    {intakeRequest: {coordinationOnly: true, engineVersion: 'v2'}}, {state: 'unknown'}]) {
    store.putOperation(repository, {...archivedChild, ...mutation});
    const invalid = await activities.readIssueContinuation({registration, plan});
    assert.deepEqual(invalid.children.verify, {state: 'unavailable'}, JSON.stringify(mutation));
  }
});
