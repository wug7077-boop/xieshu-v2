import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as communication from '@xieshu-v2/communication';
import * as containerConfig from '@xieshu-v2/container-config';
import * as investigations from '@xieshu-v2/investigations';
import { acceptanceDefinition, acceptanceDigest, acceptanceSubject } from '../src/business/acceptance/index.mjs';
import { digest, grantAccess } from '../src/control/communication-access.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { wakeGateway } from '../src/control/wake-gateway.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { reserveIssueIntake } from '../src/control/project-admission.mjs';
import { fileURLToPath } from 'node:url';

const mount = '/xieshu/communication/';
const REPO = 'acme/demo';
const SESSION = '11111111-1111-4111-8111-111111111111';
const agent = { role: 'agent', session: SESSION };

test('the task dialog page reaches the control end only as the workbench user entry', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-communication-workbench-'));
  const statePath = path.join(temp, 'registry.sqlite');
  const seed = openProjectStore(statePath);
  seed.put({ profile: { repository: REPO }, state: 'active' });
  seed.close();
  const store = openProjectStore(statePath);
  const mails = [];
  let clock = Date.now();
  const service = communicationService(store, {storePath: statePath});
  const gateway = wakeGateway(store, statePath, {now: () => clock, recordWakeOverdue: service.recordWakeOverdue,
    transport: {senderAvailable: async () => true, locate: async () => ({state: 'idle'}),
      async send(_session, mail) { mails.push(mail); return {messageId: 'msg_' + mails.length}; }},
    onError(error) { throw error; }});
  const listening = await listenCommunication(service, {port: 0, wakeGateway: gateway});
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await listening.close();
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  assert.equal((await fetch(origin + mount)).status, 404);
  const env = {XIESHU_COMMUNICATION_HOME:temp};
  const scoped = (role,extra={}) => grantAccess(store,{role,repository:REPO,api:listening.url,env,...extra});
  const config = { api: listening.url,credentialFile:scoped('workbench').file };
  const instance = await ctx.plugin(communication, config);

  const redirect = await fetch(origin + mount.slice(0, -1), { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), mount);
  const html = await (await fetch(origin + mount)).text();
  assert.match(html, /<h1>任务对话<\/h1>/);
  assert.match(html, /href="\/xieshu\/communication\/" aria-current="page"/);
  assert.doesNotMatch(html, /href="\/xieshu\/experiments\//);
  for (const asset of ['shell.css', 'communication.css', 'communication.js']) {
    const response = await fetch(origin + mount + asset);
    assert.equal(response.status, 200, asset);
    if (asset === 'communication.js') {
      const script = await response.text();
      assert.doesNotMatch(script, /\bconst\s+capabilityLabels\s*=/);
      assert.equal(script.includes('deliveryWaitLabels'), false);
    }
  }
  assert.equal((await fetch(origin + mount + 'unknown.js')).status, 404);

  const api = origin + mount + 'api/';
  const json = { Origin: origin, 'Content-type': 'application/json' };
  const write = (route, method, body, headers = json) => fetch(api + route, { method, headers, body: JSON.stringify(body) });

  const workbenchToken = JSON.parse(await readFile(config.credentialFile, 'utf8')).token;
  const workbenchGrant = store.communicationGrant(digest(workbenchToken));
  const serviceInfo = await (await fetch(api + 'service')).json();
  assert.deepEqual(serviceInfo, {
    service: 'xieshu-communication', version: 1, channel: 'parallel', entry: 'parallel', repositories: [REPO],
    waitingLabels: { 'merge-approval': '待合并批准', 'review-risk-decision': '待审查裁决' },
    actor: { role: 'user', entry: 'workbench', principal: workbenchGrant.id },
  });
  assert.equal('token' in serviceInfo, false);
  // 绑定、提问与确认已读由任务主会话办理，页面没有通往这些接口的代理。
  const bind = await write('threads', 'POST', { repository: REPO, issue: 7, session: SESSION });
  assert.equal(bind.status, 405);
  assert.equal(bind.headers.get('allow'), 'GET');
  assert.equal((await write('threads/t/read-position', 'PUT', { sequence: 1 })).status, 404);
  assert.equal((await write('threads/t/input-requests', 'POST', {})).status, 404);
  assert.equal((await write('threads/t/worker-reports', 'POST', {})).status, 404);
  assert.equal((await write('threads/t/worker-reports/1/notice', 'POST', {})).status, 404);
  assert.equal((await fetch(api + '../service')).status, 404);

  const operator = communicationClient(listening.url,{token:JSON.parse(await readFile(scoped('operator').file)).token});
  const { threadId } = await operator.bind({ repository: REPO, issue: 7, session: SESSION });
  // 未定稿即可在工作台答复、留言和重发超时提醒。
  const direct = communicationClient(listening.url,{session:SESSION,token:JSON.parse(await readFile(scoped('agent',{threadId,session:SESSION}).file)).token});
  const asked = await direct.request(threadId, { operationKey: 'ask-1', kind: 'choice', question: '采用哪个口径？', options: ['复用原结果', '重新执行'] }, agent);
  assert.equal((await (await fetch(api + 'threads?repository=' + REPO)).json()).threads[0].openRequests, 1);
  const openView = await (await fetch(api + 'threads/' + threadId)).json();
  assert.equal(openView.requests[0].stage, 'open');
  assert.deepEqual(openView.availableActions, ['answer']);
  assert.deepEqual(openView.capabilityLabels, {
    'communication-thread': '任务对话',
    'code-write': '代码派工',
    'writer-claim': '工作树写入权',
    'pr-merge': 'PR 合并',
  });

  // 工作台的边界：同源、JSON、限长；控制端的核对结果原样带回。
  assert.equal((await fetch(api + 'service', { headers: { Origin: 'https://example.invalid' } })).status, 403);
  const answer = 'threads/' + threadId + '/input-requests/' + asked.request.requestId + '/answer';
  assert.equal((await write(answer, 'PUT', {}, { Origin: origin, 'Content-type': 'text/plain' })).status, 415);
  assert.equal((await write(answer, 'PUT', { operationKey: 'big', answer: { option: '甲'.repeat(70_000) } })).status, 413);
  assert.equal((await write(answer, 'PUT', { operationKey: 'off-list', answer: { option: '不在候选内' } })).status, 400);
  const answered = await write(answer, 'PUT', { operationKey: 'answer-1', answer: { option: '复用原结果' } });
  assert.equal(answered.status, 200);
  assert.equal((await answered.json()).actor.entry, 'workbench');
  assert.equal((await write(answer, 'PUT', { operationKey: 'answer-2', answer: { option: '重新执行' } })).status, 409);

  // 页面即使带上任务主会话的身份，也只按工作台的用户入口记录。
  const forged = await write('threads/' + threadId + '/messages', 'POST', { operationKey: 'forged', text: '冒充主 Agent' },
    { ...json, 'x-xieshu-role': 'agent', 'x-xieshu-session': SESSION });
  assert.equal(forged.status, 200);
  assert.equal((await forged.json()).actor.role, 'user');
  const view = await (await fetch(api + 'threads/' + threadId)).json();
  assert.deepEqual(view.events.map(event => [event.sequence, event.type, event.actor.role]), [
    [1, 'input.requested', 'agent'], [2, 'input.resolved', 'user'], [3, 'message.recorded', 'user'],
  ]);
  assert.equal(view.requests[0].stage, 'saved');

  await gateway.poll();
  clock += 300_000;
  await gateway.poll();
  await direct.confirmRead(threadId, view.events[1].sequence);
  const partial = await (await fetch(api + 'threads/' + threadId)).json();
  const card = partial.events.at(-1);
  assert.equal(card.wakeStatus, 'claim-overdue');
  assert.deepEqual(card.pendingItemIds, ['user-message:3']);
  const nudge = {operationKey: 're-nudge-' + card.eventId, wakeKey: card.alert.wakeKey};
  const nudgeRoute = 'threads/' + threadId + '/re-nudge';
  assert.equal((await write(nudgeRoute, 'POST', nudge, {'Content-type': 'application/json'})).status, 403);
  store.putGlobalConfig({set: {'interaction.operatorChannel': 'main-agent'}}, {expectedRevision: 0});
  const retried = await write(nudgeRoute, 'POST', nudge);
  assert.equal(retried.status, 200);
  assert.deepEqual((await retried.json()).itemIds, ['user-message:3']);
  await gateway.poll();
  assert.equal(mails.length, 2);
  assert.match(mails[1].body, /user-message:3/);
  assert.doesNotMatch(mails[1].body, /user-answer:2/);
  const afterRetry = await (await fetch(api + 'threads/' + threadId)).json();
  assert.equal(afterRetry.events.at(-1).wakeStatus, 'superseded');

  // 先停止 DSH 页面，再通过原主会话 HTTP 接口沿原问题办理。
  await instance.dispose();
  assert.equal((await fetch(api + 'service')).status,404);
  const next = await direct.request(threadId,{operationKey:'native-q',kind:'clarification',question:'关闭宿主还能回答吗？'});
  const saved = await direct.answer(threadId,next.request.requestId,{operationKey:'native-a',answer:{text:'可以'}},{entry:'main-agent'});
  await direct.confirmRead(threadId,saved.sequence);
  await direct.message(threadId,{operationKey:'native-result',text:'结论',replyTo:saved.sequence});
  assert.equal((await direct.view(threadId)).requests.at(-1).stage,'result');
  const mounted = await ctx.plugin(communication, config);
  // 控制端停掉后页面保留，读写都带回启动提示；宿主与它各自独立。
  await listening.close();
  const offline = await fetch(api + 'service');
  assert.equal(offline.status, 503);
  assert.match((await offline.json()).error, /communication serve/);
  assert.equal((await write(answer, 'PUT', { operationKey: 'answer-3', answer: { option: '复用原结果' } })).status, 503);

  await mounted.dispose();
  assert.equal((await fetch(origin + mount)).status, 404);
  assert.equal((await fetch(api + 'service')).status, 404);
  // 宿主卸载不触碰控制端的记录。
  assert.equal(store.communicationEvents(threadId).length, 7);
});

test('rejects mounting the task dialog page on a non-loopback host or control end', () => {
  assert.throws(() => communication.apply({ webServer: { host: '0.0.0.0', getOrigin: () => 'http://0.0.0.0:4328' } }, {}),
    /本机回环地址/);
  assert.throws(() => communication.apply({ webServer: { host: '127.0.0.1', getOrigin: () => 'http://127.0.0.1:4328' } },
    { api: 'http://example.com:4330' }), /本机回环地址/);
});

test('unloading and reassembling workbench bundles preserves both instances for the same Issue', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-workbench-in-flight-'));
  const filename = path.join(temp, 'registry.sqlite');
  const store = openProjectStore(filename);
  const service = communicationService(store);
  const listening = await listenCommunication(service, {port: 0});
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await listening.close();
    store.close();
    await rm(temp, {recursive: true, force: true});
  });
  const profile = {repository: REPO, baseBranch: 'main', containers: {acceptance: {}},
    workflow: 'ci.yml', job: 'checks', allowedPaths: ['src/a']};
  const {projectId} = store.put({profile, state: 'active', repositoryId: 4, onboardPlan: 'plan'});
  const issue = 7;
  const {threadId: delivery} = service.bind({repository: REPO, issue, session: SESSION});
  const deliveryId = delivery + '-intake';
  store.putOperation(REPO, {id: deliveryId, workflowId: deliveryId, type: 'issueTaskIntake', state: 'reserved',
    intakeRequest: {issue}});
  const scope = acceptanceSubject(REPO, projectId, issue);
  const {threadId, containerId, instanceId} = scope;
  const session = '22222222-2222-4222-8222-222222222222';
  const agent = {role: 'agent', session};
  const env = {XIESHU_COMMUNICATION_HOME: temp};
  await reserveIssueIntake(profile, {...scope, workflowId: threadId, acceptance: 'read-only', businessType: 'acceptance',
    profileDigest: acceptanceDigest(profile)}, {filename, readIssue: () => ({observed: {title: '只读验收'}})});
  assert.throws(() => service.bind({repository: REPO, issue, projectId, containerId, instanceId, session}), {code: 'thread-bound'});
  store.putResourceBinding({projectId, containerId, instanceId, bindingId: 'acceptance-tree', resourceKind: 'readonly-workspace',
    resourceKey: 'wt2:acceptance', data: {sessionId: session}});
  service.bindLaunchedIssue({...scope, session, runId: 'fixture-acceptance-run'}, {api: listening.url, env});
  service.request(threadId, {operationKey: 'same-key', kind: 'clarification', question: '验收问题'}, agent);
  service.request(delivery, {operationKey: 'same-key', kind: 'clarification', question: '交付问题'}, {role: 'agent', session: SESSION});
  const identities = () => store.instancesByExternalRef(projectId, 'issue:' + issue);
  const persisted = () => ({
    instances: identities(), operations: store.operations(REPO), threads: store.communicationThreads(REPO),
    acceptanceTree: store.resourceBinding('acceptance-tree'),
    events: [store.communicationEvents(delivery), store.communicationEvents(threadId)],
  });
  assert.deepEqual(identities().map(row => row.state), ['active', 'active']);
  const before = persisted();
  assert.equal(store.instancesByExternalRef(projectId, 'issue:' + issue).length, 2);
  assert.equal(service.view(delivery).thread.businessType, 'single-pr');
  assert.ok(service.view(delivery).thread.capabilities.includes('pr-merge'));
  assert.deepEqual(service.view(threadId).thread.capabilities, acceptanceDefinition.capabilities);
  const changes = service.readChanges({repository: REPO}).events;
  for (const kind of ['container', 'instance', 'thread']) {
    assert.ok(changes.some(event => event.entityKind === kind && event.data.businessType === 'acceptance' &&
      event.data.capabilities.includes('acceptance-report')), kind);
  }
  const {file} = grantAccess(store, {role: 'workbench', repository: REPO, api: listening.url, env});
  const configs = [{api: listening.url, credentialFile: file},
    {repository: fileURLToPath(new URL('../', import.meta.url)), statePath: filename}];
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  const api = origin + mount + 'api/';
  const views = async () => Promise.all([delivery, threadId].map(async id => {
    const response = await fetch(api + 'threads/' + id);
    assert.equal(response.status, 200);
    return response.json();
  }));
  const dialog = await ctx.plugin(communication, configs[0]);
  const detailsLink = /href="\/xieshu\/investigations\/"/;
  const config = await ctx.plugin(containerConfig, configs[0]);
  assert.doesNotMatch(await (await fetch(origin + mount)).text(), detailsLink);
  const details = await ctx.plugin(investigations, configs[1]);
  assert.match(await (await fetch(origin + mount)).text(), detailsLink);
  const first = await views();
  await config.dispose();
  assert.equal((await fetch(origin + '/xieshu/config/')).status, 404);
  assert.match(await (await fetch(origin + mount)).text(), detailsLink);
  await details.dispose();
  assert.doesNotMatch(await (await fetch(origin + mount)).text(), detailsLink);
  await dialog.dispose();
  assert.equal((await fetch(api + 'service')).status, 404);
  assert.deepEqual(persisted(), before);
  await ctx.plugin(containerConfig, configs[0]);
  await ctx.plugin(communication, configs[0]);
  await ctx.plugin(investigations, configs[1]);
  assert.match(await (await fetch(origin + mount)).text(), detailsLink);
  assert.deepEqual(await views(), first);
  assert.deepEqual(persisted(), before);
});

test('workbench communication proxy transparently relays read-only codeGovernanceSummary without blocking merge approvals', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-comm-wb-gov-'));
  const statePath = path.join(temp, 'registry.sqlite');
  const store = openProjectStore(statePath);
  const sha = 'c'.repeat(40);
  const intakeRunId = 'run-wb-gov-1';
  store.put({ profile: { repository: REPO, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['src'] }, state: 'active' });
  const submittedApprovals = [];
  const service = communicationService(store, {
    storePath: statePath,
    mergeApprovals: async (_thread, body) => {
      submittedApprovals.push(body);
      return { status: 'accepted', pr: body.pr, sha: body.sha, decisionId: body.decisionId };
    },
    codeGovernanceSummary: ({ candidateSha }) => ({
      candidateSha,
      repository: REPO,
      governanceUrl: '/xieshu/repo-governance/?repository=acme%2Fdemo',
      binding: { repository: REPO, template: 'node-js-ts@1', traits: [], tier: 'strict', manifestPath: 'docs/code-governance.json' },
      report: {
        commitSha: candidateSha,
        mode: 'ci',
        generatedAt: '2026-12-16T00:00:00Z',
        total: 2,
        passed: 2,
        failed: 0,
        warned: 0,
        skipped: 0,
        durationMs: 3200,
        gates: [
          { id: 'architecture', status: 'pass', durationMs: 1100, skipped: false, violationCount: 0 },
          { id: 'test', status: 'pass', durationMs: 2100, skipped: false, violationCount: 0 },
        ],
      },
      conflicts: [{ code: 'binding-mismatch', field: 'tier', expected: 'strict', actual: 'observe', message: '禁止降级管控档位' }],
    }),
  });
  const { threadId } = service.bind({ repository: REPO, issue: 475, session: SESSION });
  store.putCommunicationThread({ ...store.communicationThread(threadId), continuation: { intakeRunId, sessionId: SESSION } });
  store.putThreadDriveSnapshot(threadId, {
    intakeRunId,
    revision: 1,
    observedAt: Date.now(),
    delivery: { state: 'active', phase: 'awaiting-approval', pr: 475, sha },
  });
  const listening = await listenCommunication(service, { port: 0 });
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await listening.close();
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const origin = ctx.webServer.getOrigin();
  const env = { XIESHU_COMMUNICATION_HOME: temp };
  const cred = grantAccess(store, { role: 'workbench', repository: REPO, api: listening.url, env });
  await ctx.plugin(communication, { api: listening.url, credentialFile: cred.file });

  const viewResp = await fetch(origin + mount + 'api/threads/' + threadId);
  assert.equal(viewResp.status, 200);
  const viewBody = await viewResp.json();
  assert.equal(viewBody.codeGovernanceSummary.candidateSha, sha);
  assert.equal(viewBody.codeGovernanceSummary.report.passed, 2);
  assert.equal(viewBody.codeGovernanceSummary.conflicts[0].code, 'binding-mismatch');

  // Read-only governance summary does not alter or block merge approval submission contract.
  const approveResp = await fetch(origin + mount + 'api/threads/' + threadId + '/merge-approvals', {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationKey: 'op-approve-475', decisionId: 'merge-475', pr: 475, sha }),
  });
  assert.equal(approveResp.status, 200);
  assert.equal(submittedApprovals.length, 1);
  assert.equal(submittedApprovals[0].decisionId, 'merge-475');
});
