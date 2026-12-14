import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {access, chmod, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {Context} from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as observerPage from '@xieshu-v2/issue-observer';
import {observerAgents, observerWorktree, runObserver} from '../src/agents/issue-observer.mjs';
import {grantAccess} from '../src/control/communication-access.mjs';
import {communicationCommand} from '../src/control/communication-cli.mjs';
import {runCommunicationHook} from '../src/control/communication-hook.mjs';
import {communicationClient, listenCommunication} from '../src/control/communication-http.mjs';
import {communicationService} from '../src/control/communication.mjs';
import {issueObserver} from '../src/control/issue-observer.mjs';
import {observerLedger} from '../src/domain/issue-observer.mjs';
import {resetAgentProfile, setAgentProfile} from '../src/control/agent-profiles.mjs';
import {openProjectStore} from '../src/control/project-store.mjs';

const repository = 'org/observer';
const issue = 9;
const session = '00000000-0000-4000-8000-000000000009';
const otherSession = '00000000-0000-4000-8000-000000000010';
const runId = '11111111-1111-4111-8111-111111111111';
const mergeUrl = `https://github.com/${repository}/pull/20`;
const mergeSha = 'a'.repeat(40);
const mount = '/xieshu/observer/';
const installed = [{id: 'claude', name: 'Claude'}, {id: 'codex', name: 'Codex CLI'}, {id: 'future-agent', name: '另一个已安装类型'}];
const draft = {title: '发布服务', goal: '在验收环境部署完成后才算整单交付。',
  items: [{id: 'D1', status: 'confirmed', text: '交付终点是验收环境部署成功。'}]};

async function fixture(t) {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'xieshu-observer-test-'));
  const store = openProjectStore(path.join(temporary, 'registry.sqlite'));
  store.put({profile: {repository}, state: 'active'});
  const state = {installed, launches: [], unavailable: false, worktreeUnavailable: false};
  const observer = issueObserver(store, {
    findWorktree: async thread => {
      if (state.worktreeUnavailable) throw new Error('Orca 关闭');
      return {local: true, identity: 'wt2:local:' + thread.issue};
    },
    listAgents: async () => {
      if (state.unavailable) throw new Error('Orca 列表暂不可用');
      return state.installed;
    },
    temporalAddress: 'fixture',
    readDelivery: async thread => ({
      workflowId: thread.threadId, runId, repository, issue: thread.issue, status: 'COMPLETED',
      binding: {workspaceFingerprint: '另一棵实施工作树'},
      evidenceEvents: {merge: 31}, pr: mergeUrl, mergeSha, githubReadback: {merged: true, mergeSha},
      ...state.deliveryOverride,
    }),
    observe: async (target, agentId, input, {model, effort}) => {
      state.launches.push({target, agentId, input, model, effort});
      return {agentId, sessionId: 'native-' + agentId, result: {
        conclusion: '已核对原工单',
        findings: [
          ...input.receipts.merge.map(id => ({state: 'fact', text: '已见合并回执', evidence: [id]})),
          ...(input.agreement && !input.receipts.deployment.length ? [
            {state: 'pending', text: '按本单约定还要核对部署回执', evidence: [input.agreement.source]},
          ] : []),
        ],
      }};
    },
  });
  const service = communicationService(store, {observer});
  const listening = await listenCommunication(service, {port: 0});
  const env = {...process.env, ORCA_AGENT_SESSION_ID: session, XIESHU_COMMUNICATION_HOME: temporary,
    XIESHU_COMMUNICATION_API: listening.url};
  const first = service.submitDraft({repository, issue, operationKey: 'draft', expectedVersion: null, draft},
    {role: 'agent', session});
  const id = first.threadId;
  // 定稿回执经原会话确认后该事项沿全局入口开放：写入确认记录，观察者情报与工作台答复发生在 E 之后。
  store.putCommunicationThread({...store.communicationThread(id),
    finalization: {decisionId: 'launch', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z'}});
  const other = service.bind({repository, issue: issue + 1, session: otherSession});
  async function grant(role, scope = {}) {
    const {file} = grantAccess(store, {role, repository, api: listening.url, env, ...scope});
    const {token} = JSON.parse(await readFile(file, 'utf8'));
    return {file, client: communicationClient(listening.url, {token, session: scope.session})};
  }
  const workbench = await grant('workbench');
  const main = (await grant('agent', {threadId: id, session})).client;
  const otherMain = (await grant('agent', {threadId: other.threadId, session: otherSession})).client;
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await listening.close();
    await observer.close();
    store.close();
    await rm(temporary, {recursive: true, force: true});
  });
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  const mountPage = () => ctx.plugin(observerPage, {api: listening.url, credentialFile: workbench.file});
  const route = (threadId = id) => origin + mount + 'api/threads/' + threadId + '/observer';
  const read = async threadId => {
    const response = await fetch(route(threadId));
    assert.equal(response.status, 200);
    return response.json();
  };
  const save = (body, from = origin) => fetch(route() + '/config', {method: 'PUT',
    headers: {Origin: from, 'Content-Type': 'application/json'}, body: JSON.stringify(body)});
  const command = (action, args = []) => communicationCommand([action, repository, '--issue', String(issue), ...args], {env});
  const hook = (eventName, payload = {}) => runCommunicationHook({agent: 'codex', eventName, env,
    payload: {session_id: 'native-main', ...payload}});
  async function waitFor(checkId) {
    for (let i = 0; i < 100; i++) {
      const {checks} = await command('observations');
      const check = checks.find(entry => entry.id === checkId);
      if (check && check.state !== 'checking') return check;
      await delay(20);
    }
    assert.fail('观察者未返回核对回执');
  }
  return {store, env, state, id, other, main, otherMain, workbench: workbench.client, hook,
    temporary, mountPage, route, read, save, command, waitFor, origin};
}

test('AC1–AC4 AC6–AC9 配置独立，关闭页面后原会话恢复与拟交付均核对，无 Worker 工单可停用并继续交付', async t => {
  const f = await fixture(t);
  const {id, main, other, store, state} = f;
  let page = await f.mountPage();
  assert.match(await (await fetch(f.origin + mount)).text(), /<h1>观察者情报<\/h1>/);
  const asked = await main.request(id, {operationKey: 'open', kind: 'clarification', question: '验收环境可用了吗？'});
  const saved = await f.workbench.answer(id, asked.request.requestId, {operationKey: 'answer', answer: {text: '待开放'}});
  await main.confirmRead(id, saved.sequence);
  const decision = {repository, issue, decisionId: 'approved', revision: '9'.repeat(64)};
  store.transaction(() => store.putIssueApprovalDecision(decision, null));
  const binding = store.communicationThread(id);
  const ledger = store.communicationEvents(id);
  assert.equal(store.issueDelegations(id).length, 0);

  const empty = await f.read();
  assert.deepEqual(empty.config, {enabled: false, agent: null});
  assert.deepEqual(empty.agents.map(({id, name}) => ({id, name})), installed);
  assert.deepEqual(empty.checks, []);
  assert.equal((await f.save({enabled: true, agentId: 'codex'}, 'https://elsewhere.invalid')).status, 403);
  assert.equal((await fetch(f.route() + '/resume', {method: 'POST'})).status, 404);
  assert.equal((await f.save({enabled: true, agentId: 'codex'})).status, 200);
  assert.deepEqual((await f.read()).config, {enabled: true, agent: installed[1]});
  assert.deepEqual((await f.read()).checks, []);
  assert.deepEqual((await f.read(other.threadId)).config, {enabled: false, agent: null});
  assert.equal(state.launches.length, 0);

  await page.dispose();
  assert.equal((await fetch(f.route())).status, 404);
  const transcriptPath = path.join(f.temporary, 'transcript.jsonl');
  await writeFile(transcriptPath, '{}\n');
  const start = {transcript_path: transcriptPath, source: 'resume'};
  assert.equal((await f.hook('SessionStart', {...start, source: 'startup'})).delivery.observation, undefined);
  const resumed = await f.hook('SessionStart', start);
  const checkId = resumed.delivery.observation.id;
  assert.match(resumed.output.hookSpecificOutput.additionalContext, /observer:private.*communication observations/);
  assert.equal((await f.hook('SessionStart', start)).delivery.observation.id, checkId);
  const recovered = await f.waitFor(checkId);
  assert.deepEqual([recovered.trigger, recovered.state, recovered.actualAgent.id], ['resume', 'completed', 'codex']);
  assert.equal(recovered.actualAgent.sessionId, 'native-codex');
  assert.match(recovered.evidence.find(e => e.id === 'request-' + asked.sequence).label, /待回传结果/);
  assert.match(recovered.evidence.find(e => e.id === 'delivery-merge').url, new RegExp('runId=' + runId + '&event=31$'));
  assert.deepEqual(store.communicationThread(id), binding);
  assert.deepEqual(store.communicationEvents(id), ledger);
  assert.deepEqual(store.issueApproval(repository, issue), decision);
  assert.equal(state.launches.length, 1);
  await assert.rejects(f.workbench.observerInbox(id), {status: 403});
  await assert.rejects(f.workbench.resumeObservation(id, 'not-owner'), {status: 403});
  await assert.rejects(f.otherMain.observerInbox(id), {status: 403});
  assert.deepEqual(await main.view(id), await f.workbench.view(id));

  page = await f.mountPage();
  assert.equal((await f.read()).checks[0].actualAgent.id, 'codex');
  assert.equal((await f.save({enabled: true, agentId: 'claude'})).status, 200);
  assert.equal((await f.read()).config.agent.id, 'claude');
  assert.equal((await f.read()).checks[0].actualAgent.id, 'codex');
  await page.dispose();

  const args = ['--operation-key', 'delivery-1', '--text', '准备报告', '--receipt', 'merge:' + mergeUrl];
  const [first, retry] = await Promise.all([f.command('deliver', args), f.command('deliver', args)]);
  assert.equal(first.status, 'observer-review');
  assert.equal(first.observation.id, retry.observation.id);
  assert.deepEqual(store.communicationEvents(id), ledger);
  const checked = await f.waitFor(first.observation.id);
  assert.deepEqual([checked.trigger, checked.state, checked.actualAgent.id], ['delivery-ready', 'completed', 'claude']);
  assert.deepEqual(checked.receipts, {merge: ['proposed-receipt-1', 'delivery-merge'], deployment: []});
  assert.equal(checked.evidence.find(item => item.id === 'proposed-receipt-1').url, mergeUrl);
  assert.ok(checked.findings.some(item => item.state === 'pending' && item.text.includes('部署回执')));
  assert.match(state.launches[1].input.agreement.goal, /部署完成/);
  assert.equal(state.launches.length, 2);
  await assert.rejects(f.command('deliver', [...args, '--observer-receipt', checkId]), {code: 'observer-receipt-mismatch'});
  await assert.rejects(f.command('deliver', [...args, '--observer-receipt', first.observation.id, '--text', '改变正文']),
    {code: 'observer-receipt-mismatch'});
  const delivered = await f.command('deliver', [...args, '--observer-receipt', checked.id]);
  assert.equal(delivered.type, 'message.recorded');
  assert.equal((await f.command('deliver', args)).duplicate, true);
  assert.equal(store.issueDelegations(id).length, 0);

  await f.mountPage();
  assert.deepEqual((await f.read()).checks.map(check => check.actualAgent.id), ['claude', 'codex']);
  const facts = store.communicationEvents(id);
  assert.equal((await f.save({enabled: false})).status, 200);
  assert.deepEqual((await f.read()).config, {enabled: false, agent: installed[0]});
  assert.deepEqual(store.communicationThread(id), binding);
  assert.deepEqual(store.issueApproval(repository, issue), decision);
  assert.deepEqual(store.communicationEvents(id), facts);
  assert.equal((await f.command('deliver', ['--text', '按原流程交付', '--receipt', 'merge:' + mergeUrl])).type, 'message.recorded');
  assert.equal((await f.otherMain.message(other.threadId, {operationKey: 'other-delivery', text: '独立工单正常交付',
    delivery: {receipts: [{kind: 'merge', url: mergeUrl}]}})).type, 'message.recorded');
  assert.equal((await f.read()).checks.length, 2);
  assert.equal(state.launches.length, 2);
});

test('AC5 AC8 进度与单候选不会启动核对；列表异常保留选择和历史，继续办理时不替换类型', async t => {
  const f = await fixture(t);
  await f.mountPage();
  assert.equal((await f.save({enabled: true, agentId: 'codex'})).status, 200);
  const root = await f.hook('SessionStart', {source: 'resume', event_id: 'resume-1'});
  await f.waitFor(root.delivery.observation.id);
  await f.command('message', ['--text', '阶段进展']);
  const candidate = await f.main.message(f.id, {operationKey: 'one-candidate', text: `XIESHU_CANDIDATE ${f.id} ${mergeSha}`});
  assert.equal(candidate.type, 'message.recorded');
  await f.hook('UserPromptSubmit', {turn_id: 'progress', prompt: '记录单个候选的进度'});
  await f.hook('Stop', {turn_id: 'progress', last_assistant_message: candidate.message.text});
  assert.equal(f.state.launches.length, 1);
  assert.equal((await f.read()).checks.length, 1);

  f.state.installed = [];
  assert.equal((await f.read()).listStatus, 'empty');
  f.state.unavailable = true;
  assert.equal((await f.read()).listStatus, 'list-unavailable');
  f.state.unavailable = false;
  f.state.worktreeUnavailable = true;
  assert.equal((await f.read()).listStatus, 'worktree-unavailable');
  f.state.worktreeUnavailable = false;
  f.state.installed = [installed[0]];
  assert.equal((await f.read()).selectionStatus, 'type-unavailable');
  assert.equal((await f.save({enabled: true, agentId: 'codex'})).status, 409);
  assert.deepEqual((await f.read()).config, {enabled: true, agent: installed[1]});
  assert.equal((await f.read()).checks[0].actualAgent.id, 'codex');

  f.state.deliveryOverride = {issue: issue + 1};
  const check = await f.command('deliver', ['--operation-key', 'unavailable', '--text', '拟交付']);
  const unavailable = await f.waitFor(check.observation.id);
  assert.equal(unavailable.state, 'unavailable');
  assert.equal(unavailable.agent.id, 'codex');
  assert.equal(unavailable.actualAgent, undefined);
  assert.equal(unavailable.deliveryRead, 'unavailable');
  assert.ok(!unavailable.evidence.some(row => row.source === '真实交付'));
  assert.equal(f.state.launches.length, 1);
  assert.deepEqual((await f.read()).checks.map(record => record.state), ['unavailable', 'completed']);
});

test('原 Worker 通知只在 issue-ready 时经同一观察步骤，准备期间无用户交付事件', async t => {
  const f = await fixture(t);
  await f.mountPage();
  assert.equal((await f.save({enabled: true, agentId: 'claude'})).status, 200);
  const sequence = f.store.communicationLastSequence(f.id) + 1;
  f.store.appendCommunicationEvent({threadId: f.id, sequence, eventId: 'candidate-reported',
    operationKey: 'worker-fixture', type: 'worker.reported', report: {state: 'done', candidate: {reportFor: f.id, sha: mergeSha}},
    actor: {role: 'worker'}, at: new Date().toISOString()});
  const notice = {reason: 'issue-ready', text: '整单交付', receipts: [{kind: 'merge', url: mergeUrl}]};
  assert.deepEqual((await f.read()).checks, []);
  const prepared = await f.main.notifyWorkerReport(f.id, sequence, notice);
  assert.equal(prepared.status, 'observer-review');
  assert.equal(f.store.communicationLastSequence(f.id), sequence);
  const checked = await f.waitFor(prepared.observation.id);
  assert.equal(checked.actualAgent.id, 'claude');
  const revised = {...notice, text: '已核对部署', receipts: [...notice.receipts,
    {kind: 'deployment', url: 'https://deploy.example.invalid/receipt/9'}]};
  await assert.rejects(f.main.notifyWorkerReport(f.id, sequence, revised, checked.id), {code: 'observer-receipt-mismatch'});
  const next = await f.main.notifyWorkerReport(f.id, sequence, revised);
  assert.notEqual(next.observation.id, checked.id);
  assert.deepEqual((await f.waitFor(next.observation.id)).receipts.deployment, ['proposed-receipt-2']);
  const sent = await f.main.notifyWorkerReport(f.id, sequence, revised, next.observation.id);
  assert.equal(sent.notice.reason, 'issue-ready');
  assert.equal(sent.sequence, sequence + 1);
});

test('AC6 Orca 只沿原会话和正确仓库取类型，兼容已提交草稿的主树，拒绝别单/错仓/多位置', async () => {
  const thread = {threadId: 'issue-9-fixture', repository, issue, sessionId: session};
  const state = {places: [{worktreeId: 'tree'}], tree: {id: 'tree', identity: {key: 'wt2:local:one', executionHostId: 'local'},
    projectId: 'github:' + repository, isMainWorktree: true, linkedIssue: null}};
  const run = async (_program, args) => {
    const command = args.slice(0, 2).join(' ');
    let result;
    if (command === 'agent show') {
      assert.equal(args[2], 'orca_session_id:' + session);
      result = {orcaSessionId: session, places: state.places};
    } else if (command === 'worktree show') {
      assert.deepEqual(args.slice(2, 4), ['--worktree', 'id:tree']);
      result = {worktree: state.tree};
    } else {
      assert.equal(command, 'agent installed');
      assert.deepEqual(args.slice(2, 4), ['--worktree', 'identity:wt2:local:one']);
      result = {agents: installed.map(agent => ({...agent, default: false}))};
    }
    return JSON.stringify({ok: true, result});
  };
  assert.deepEqual(await observerAgents(await observerWorktree(thread, run), run), installed);
  state.tree = {...state.tree, isMainWorktree: false, linkedIssue: issue};
  assert.deepEqual(await observerAgents(await observerWorktree(thread, run), run), installed);
  state.tree.linkedIssue = issue + 1;
  await assert.rejects(observerWorktree(thread, run), /与本工单不符/);
  state.tree = {...state.tree, isMainWorktree: true, linkedIssue: null, projectId: 'github:org/other'};
  await assert.rejects(observerWorktree(thread, run), /与本工单不符/);
  state.places.push({worktreeId: 'other'});
  await assert.rejects(observerWorktree(thread, run), /无法唯一确认/);
});

test('AC7 只读执行按选定类型调用 CLI，保留原生完成回执', async () => {
  const answer = {conclusion: '待核对', findings: []};
  const target = {local: true, identity: 'wt2:local:one'};
  const input = {issue, evidence: []};
  const codex = await runObserver(target, 'codex', input, {model: 'codex-observer', effort: 'ultra', run: async (program, args, cwd, prompt) => {
    assert.equal(program, 'codex');
    assert.ok(args.includes('--sandbox') && args.includes('read-only') && args.includes('shell_tool'));
    assert.ok(args.includes('--ignore-user-config'));
    assert.equal(args[args.indexOf('-m') + 1], 'codex-observer');
    assert.ok(args.some((arg, index) => arg === '-c' && args[index + 1] === 'model_reasoning_effort="ultra"'));
    assert.equal(path.dirname(args[args.indexOf('--output-schema') + 1]), cwd);
    assert.deepEqual(JSON.parse(prompt.split('\n').at(-1)), input);
    return [
      {type: 'thread.started', thread_id: session},
      {type: 'item.completed', item: {type: 'agent_message', text: JSON.stringify(answer)}},
      {type: 'turn.completed'},
    ].map(value => JSON.stringify(value)).join('\n');
  }});
  assert.deepEqual(codex, {agentId: 'codex', sessionId: session, result: answer});
  const claude = await runObserver(target, 'claude', input, {model: 'claude-observer', effort: 'medium', run: async (program, args) => {
    assert.equal(program, 'claude');
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'user');
    assert.ok(args.includes('--strict-mcp-config') && args.includes('--safe-mode'));
    assert.equal(args[args.indexOf('--model') + 1], 'claude-observer');
    assert.equal(args[args.indexOf('--effort') + 1], 'medium');
    return JSON.stringify({type: 'result', subtype: 'success', session_id: otherSession, structured_output: answer});
  }});
  assert.deepEqual(claude, {agentId: 'claude', sessionId: otherSession, result: answer});
  await assert.rejects(runObserver(target, 'future-agent', input), /暂无只读观察者执行方式/);
  await assert.rejects(runObserver(target, 'codex', input, {run: async () =>
    JSON.stringify({type: 'thread.started', thread_id: session})}), /未返回完成回执/);
  for (const agent of ['claude', 'codex']) {
    for (const invalid of ['turbo', 'ultracode', 'high"\nother_option=true']) {
      await assert.rejects(runObserver(target, agent, input, {
        model: 'chosen', effort: invalid, run: () => assert.fail('rejected effort reached the CLI'),
      }), /思维强度无效/);
    }
  }
  await assert.rejects(runObserver(target, 'claude', input, {model: 'chosen', effort: 'ultra'}), /思维强度无效/);
  await assert.rejects(runObserver(target, 'claude', input, {effort: 'high'}), /缺少模型/);
});

test('observer inherits global and repository defaults, freezes scheduled models and supports thread override and reset', async t => {
  const f = await fixture(t);
  await f.mountPage();
  const env = { filename: path.join(f.temporary, 'registry.sqlite') };
  await setAgentProfile({role: 'observer', agent: 'claude', model: 'global-observer', effort: 'medium'}, env);
  assert.equal((await f.read()).inheritedAgent, 'claude');
  assert.equal((await f.save({enabled: true})).status, 200);
  const {config} = await f.read();
  assert.deepEqual([config.agent.id, config.model, config.effort], ['claude', 'global-observer', 'medium']);
  const scope = 'thread:' + f.id;
  assert.equal(f.store.agentProfile(scope, 'observer'), null);
  await setAgentProfile({role: 'observer', repository, agent: 'codex', model: 'repo-observer', effort: 'high'}, env);
  const {observation} = await f.main.resumeObservation(f.id, 'profile-inheritance');
  assert.deepEqual([observation.agent.id, observation.model, observation.effort], ['codex', 'repo-observer', 'high']);

  const thread = {enabled: true, agentId: 'claude', model: 'thread-observer', effort: 'low'};
  assert.equal((await f.save(thread)).status, 200);
  assert.equal((await f.save({...thread, effort: 'ultracode'})).status, 422);
  assert.equal((await f.save({...thread, effort: 'turbo'})).status, 422);
  await f.waitFor(observation.id);
  assert.deepEqual(f.state.launches.map(launch => [launch.agentId, launch.model, launch.effort]),
    [['codex', 'repo-observer', 'high']]);
  assert.equal(f.store.agentProfile(scope, 'observer').model, 'thread-observer');
  assert.equal((await f.read()).inheritedAgent, null);
  assert.equal((await f.read()).config.effort, 'low');
  await resetAgentProfile({scope, repository, role: 'observer'}, env);
  assert.equal((await f.read()).config.model, 'repo-observer');

  f.store.putObserverConfig(f.id, {enabled: true, agent: {id: 'claude', name: 'Original Claude'}});
  assert.equal((await f.read()).config.agent.id, 'claude');
  await resetAgentProfile({scope, repository, role: 'observer'}, env);
  assert.equal((await f.read()).config.agent.id, 'codex');
});

test('#392 AC1: observerLedger and issueObserver preserve optional issueCard.excluded without adding keys when absent', async t => {
  const thread = {threadId: 'issue-9-fixture', repository, issue, readSequence: 0};
  const baseCard = {revision: 'a'.repeat(64), goal: '保持兼容', scope: '解析模块', acceptance: '- AC1: 通过', solution: '最小修改'};
  const withoutExcluded = observerLedger(thread, [], baseCard);
  assert.equal(Object.hasOwn(withoutExcluded.agreement, 'excluded'), false);

  const longExcluded = '严禁修改 src/engine/；' + 'x'.repeat(6500);
  const withExcluded = observerLedger(thread, [], {...baseCard, excluded: longExcluded});
  assert.equal(withExcluded.agreement.excluded.length, 6000);
  assert.ok(withExcluded.agreement.excluded.startsWith('严禁修改 src/engine/；'));

  const f = await fixture(t);
  await f.mountPage();
  assert.equal((await f.save({enabled: true, agentId: 'codex'})).status, 200);
  f.store.putOperation(repository, {
    id: f.id + '-intake', workflowId: f.id + '-intake', type: 'issueTaskIntake', state: 'reserved',
    intakeRequest: {
      workflowId: f.id, repository, issue,
      issueCard: {...baseCard, excluded: '- 严禁修改 src/engine/'},
    },
  });
  const resumed = await f.main.resumeObservation(f.id, 'excluded-check');
  await f.waitFor(resumed.observation.id);
  assert.equal(f.state.launches.at(-1).input.agreement.source, 'issue-card');
  assert.equal(f.state.launches.at(-1).input.agreement.excluded, '- 严禁修改 src/engine/');
});

test('AC5 Antigravity 只读观察者写入仅放行 finish 的 PreToolUse 拦截器、经 stdin 传输并最佳努力清理会话', async t => {
  const answer = {conclusion: '待核对', findings: []};
  const target = {local: true, identity: 'wt2:local:one'};
  const input = {issue, evidence: [], marker: 'secret-ledger-token'};
  const agyConversationId = 'conv-agy-observer-1';
  const calls = [];
  let observedDir = null;
  const run = async (program, args, cwd, stdin, signal, options) => {
    calls.push({program, args, cwd, stdin, signal, options});
    if (args[0] === 'conversations') {
      assert.deepEqual(args, ['conversations', 'clean', '-y', '--', agyConversationId]);
      assert.equal(stdin, '');
      assert.equal(signal, undefined);
      assert.equal(options?.timeout, 10_000);
      return '';
    }
    observedDir = cwd;
    assert.equal(program, 'agy');
    assert.ok(args.includes('--disable-slash-commands'));
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]), {
      agentMode: 'plan', allowNonWorkspaceAccess: false, toolPermission: 'strict',
    });
    assert.equal(args[args.indexOf('--input-format') + 1], 'stream-json');
    assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json');
    assert.ok(args.includes('--json-schema'));
    assert.ok(args.includes('-p='));
    assert.equal(args[args.indexOf('--model') + 1], 'agy-observer');
    assert.equal(args[args.indexOf('--effort') + 1], 'high');
    // 账本内容只经 stdin 单行 NDJSON 传入，不出现在命令行参数。
    assert.ok(!args.some(arg => arg.includes('secret-ledger-token')));
    const line = stdin.trimEnd();
    assert.ok(!line.includes('\n'));
    const msg = JSON.parse(line);
    assert.equal(msg.event, 'user');
    assert.equal(msg.message.role, 'user');
    assert.deepEqual(JSON.parse(msg.message.content.split('\n').at(-1)), input);

    // 验证空临时目录内挂载的 .agents/hooks.json 仅放行 finish（输出 {"decision":"allow"}），其余一律硬阻断。
    const hooks = JSON.parse(await readFile(path.join(cwd, '.agents/hooks.json'), 'utf8'));
    const [group] = hooks['xieshu-observer-readonly'].PreToolUse;
    assert.equal(group.matcher, '*');
    assert.equal(group.hooks.length, 1);
    const fireHook = payload => {
      const res = spawnSync('/bin/sh', ['-c', group.hooks[0].command], {
        cwd, input: typeof payload === 'string' ? payload : JSON.stringify(payload), encoding: 'utf8',
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    assert.deepEqual(fireHook({hookEventName: 'PreToolUse', toolCall: {name: 'finish', args: {result: answer}}}),
      {decision: 'allow'});
    for (const tool of ['run_command', 'read_file', 'write_file', 'mcp__github__list_issues', 'spawn_agent']) {
      const blocked = fireHook({hookEventName: 'PreToolUse', toolCall: {name: tool, args: {}}});
      assert.equal(blocked.decision, 'deny', tool);
      assert.equal(blocked.hookSpecificOutput, undefined, tool);
    }
    assert.equal(fireHook('{malformed').decision, 'deny');

    // stdout 混入非 JSON 告警文本时跳过该行并继续解析完成态 result。
    return [
      'warning: experimental flag enabled',
      JSON.stringify({event: 'init', conversation_id: agyConversationId}),
      'notice: using local model',
      JSON.stringify({event: 'result', status: 'SUCCESS', conversation_id: agyConversationId, structured_output: answer}),
    ].join('\n') + '\n';
  };

  const result = await runObserver(target, 'antigravity', input, {model: 'agy-observer', effort: 'high', run});
  assert.deepEqual(result, {agentId: 'antigravity', sessionId: agyConversationId, result: answer});
  assert.equal(calls.length, 2);
  await assert.rejects(access(observedDir), {code: 'ENOENT'});

  // 清理失败不覆盖正常结果；非法 conversation_id 不进入清理命令。
  const cleanupFailResult = await runObserver(target, 'antigravity', input, {
    run: async (_program, args) => {
      if (args[0] === 'conversations') throw new Error('clean failed');
      return JSON.stringify({event: 'result', status: 'SUCCESS', conversation_id: 'conv-keep-ok', structured_output: answer});
    },
  });
  assert.deepEqual(cleanupFailResult, {agentId: 'antigravity', sessionId: 'conv-keep-ok', result: answer});

  const unsafeCleanCalls = [];
  await runObserver(target, 'antigravity', input, {
    run: async (_program, args) => {
      if (args[0] === 'conversations') { unsafeCleanCalls.push(args); return ''; }
      return JSON.stringify({event: 'result', status: 'SUCCESS', conversation_id: '../escape/id', structured_output: answer});
    },
  });
  assert.deepEqual(unsafeCleanCalls, []);

  // 回执缺失或失败时抛错，同时最佳努力清理已创建的会话（独立短超时、无 aborted signal）。
  const cleanedOnError = [];
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(runObserver(target, 'antigravity', input, {
    signal: aborted.signal,
    run: async (_program, args, _cwd, _stdin, sig, opts) => {
      if (args[0] === 'conversations') { cleanedOnError.push({args, sig, opts}); return ''; }
      return JSON.stringify({event: 'result', status: 'ERROR', conversation_id: 'conv-failed-1'});
    },
  }), /Antigravity 未返回完成回执/);
  assert.deepEqual(cleanedOnError, [{args: ['conversations', 'clean', '-y', '--', 'conv-failed-1'], sig: undefined, opts: {timeout: 10_000}}]);

  // 拒绝不支持的思维强度。
  for (const invalid of ['turbo', 'ultracode', 'ultra', 'none']) {
    await assert.rejects(runObserver(target, 'antigravity', input, {
      model: 'agy-observer', effort: invalid, run: () => assert.fail('rejected effort reached the CLI'),
    }), /思维强度无效/);
  }

  // 验证真实子进程隔离环境剥离 ORCA_* / XIESHU_* / GIT_* 及 AGY_*/GEMINI_* 会话钩子变量，保留代理与认证变量。
  const binDir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-fake-agy-'));
  t.after(() => rm(binDir, {recursive: true, force: true}));
  const envLog = path.join(binDir, 'env.json');
  const fakeAgy = path.join(binDir, 'agy');
  await writeFile(fakeAgy, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === 'conversations') process.exit(0);
const leaked = Object.keys(process.env).filter(k => /^(ORCA_|XIESHU_|GIT_|AGY_SESSION|AGY_HOOK|GEMINI_SESSION|GEMINI_PROJECT)/.test(k));
const kept = ['HOME', 'PATH', 'HTTP_PROXY', 'GEMINI_API_KEY'].filter(k => process.env[k] !== undefined);
fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify({leaked, kept}));
process.stdout.write(JSON.stringify({event:'result',status:'SUCCESS',conversation_id:'conv-env-1',structured_output:${JSON.stringify(answer)}}) + '\\n');
`);
  await chmod(fakeAgy, 0o755);
  const envKeys = ['PATH', 'ORCA_AGENT_SESSION_ID', 'XIESHU_PROJECT_STATE', 'GIT_DIR',
    'AGY_SESSION_ID', 'AGY_HOOK_EVENT', 'GEMINI_SESSION_ID', 'GEMINI_PROJECT_DIR', 'HTTP_PROXY', 'GEMINI_API_KEY'];
  const prevEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  t.after(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  process.env.PATH = binDir + path.delimiter + (prevEnv.PATH ?? '');
  process.env.ORCA_AGENT_SESSION_ID = 'leak-orca';
  process.env.XIESHU_PROJECT_STATE = '/leak/state';
  process.env.GIT_DIR = '/leak/git';
  process.env.AGY_SESSION_ID = 'leak-agy-session';
  process.env.AGY_HOOK_EVENT = 'PreToolUse';
  process.env.GEMINI_SESSION_ID = 'leak-gemini-session';
  process.env.GEMINI_PROJECT_DIR = '/leak/project';
  process.env.HTTP_PROXY = 'http://127.0.0.1:7890';
  process.env.GEMINI_API_KEY = 'keep-auth-key';
  const isolated = await runObserver(target, 'antigravity', input);
  assert.equal(isolated.sessionId, 'conv-env-1');
  assert.deepEqual(JSON.parse(await readFile(envLog, 'utf8')), {
    leaked: [],
    kept: ['HOME', 'PATH', 'HTTP_PROXY', 'GEMINI_API_KEY'],
  });
});

test('AC6 Antigravity 绑定主会话跨启动实例恢复触发一次观察者，新会话、同实例连续轮次与同边界重入不重复触发', async t => {
  const f = await fixture(t);
  f.state.installed = [...installed, {id: 'antigravity', name: 'Antigravity'}];
  await f.mountPage();
  assert.equal((await f.save({enabled: true, agentId: 'antigravity'})).status, 200);
  await f.save({enabled: true, agentId: 'antigravity'});

  const agyHook = (eventName, launchToken, payload = {}) => runCommunicationHook({
    agent: 'antigravity',
    eventName,
    env: {...f.env, ORCA_AGENT_LAUNCH_TOKEN: launchToken},
    payload: {
      hookEventName: eventName,
      conversationId: 'agy-conv-main',
      cwd: f.temporary,
      workspacePaths: [f.temporary],
      invocationNum: 0,
      ...payload,
    },
  });

  // 1. 新会话首轮（SessionStart + PreInvocation initialNumSteps: 1）及同实例连续轮次（initialNumSteps: 3）均不触发恢复观察者。
  const started = await agyHook('SessionStart', 'launch-1');
  assert.equal(started.delivery.observation, undefined);
  const firstTurn = await agyHook('PreInvocation', 'launch-1', {initialNumSteps: 1});
  assert.equal(firstTurn.delivery.observation, undefined);
  await agyHook('Stop', 'launch-1', {terminationReason: 'NO_TOOL_CALL'});
  const secondTurn = await agyHook('PreInvocation', 'launch-1', {initialNumSteps: 3});
  assert.equal(secondTurn.delivery.observation, undefined);
  assert.equal(f.state.launches.length, 0);

  // 2. 跨启动实例恢复（agy -r，无 SessionStart，直接 PreInvocation(invocationNum: 0, initialNumSteps: 5)）：触发一次恢复观察者并注入私有提示。
  const resumed = await agyHook('PreInvocation', 'launch-2', {initialNumSteps: 5});
  const checkId = resumed.delivery.observation?.id;
  assert.ok(checkId);
  assert.match(JSON.stringify(resumed.output), /\[xieshu:observer:private\].*communication observations/);
  const completed = await f.waitFor(checkId);
  assert.deepEqual([completed.trigger, completed.state, completed.actualAgent.id], ['resume', 'completed', 'antigravity']);
  assert.equal(f.state.launches.length, 1);

  // 3. 同一恢复边界重入（相同 launch-2 与 initialNumSteps: 5）：幂等返回同一核对，不启动新观察者。
  const reentered = await agyHook('PreInvocation', 'launch-2', {initialNumSteps: 5});
  assert.equal(reentered.delivery.observation?.id, checkId);
  assert.equal(f.state.launches.length, 1);

  // 4. 恢复后的同实例后续轮次（initialNumSteps: 7）及同轮次内 invocationNum: 1 不触发恢复观察者。
  const nextTurn = await agyHook('PreInvocation', 'launch-2', {initialNumSteps: 7});
  assert.equal(nextTurn.delivery.observation, undefined);
  const midTool = await agyHook('PreInvocation', 'launch-2', {invocationNum: 1, initialNumSteps: 7});
  assert.deepEqual(midTool.output, {});
  assert.equal(f.state.launches.length, 1);

  // 5. 再次跨启动实例恢复（launch-3，initialNumSteps: 9）：生成新的恢复核对。
  const resumedAgain = await agyHook('PreInvocation', 'launch-3', {initialNumSteps: 9});
  assert.ok(resumedAgain.delivery.observation?.id);
  assert.notEqual(resumedAgain.delivery.observation.id, checkId);
  await f.waitFor(resumedAgain.delivery.observation.id);
  assert.equal(f.state.launches.length, 2);

  // 6. 兼容未来上游 SessionStart 显式 source: "resume"（含缺少 event_id 与可读 transcriptPath 时仍按启动实例保持重入幂等）：
  const explicitResume = await agyHook('SessionStart', 'launch-4', {source: 'resume'});
  const explicitId = explicitResume.delivery.observation?.id;
  assert.ok(explicitId);
  assert.notEqual(explicitId, resumedAgain.delivery.observation.id);
  assert.match(JSON.stringify(explicitResume.output), /\[xieshu:observer:private\]/);
  const explicitReentry = await agyHook('SessionStart', 'launch-4', {source: 'resume'});
  assert.equal(explicitReentry.delivery.observation?.id, explicitId);
  await f.waitFor(explicitId);
  assert.equal(f.state.launches.length, 3);
  const afterExplicit = await agyHook('PreInvocation', 'launch-4', {initialNumSteps: 11});
  assert.equal(afterExplicit.delivery.observation, undefined);
  assert.equal(f.state.launches.length, 3);
});

test('P1 非 Orca 同终端二次重启 agy -r（TERM_SESSION_ID 与 ORCA_TERMINAL_HANDLE 相同但进程不同）识别为新恢复实例', async t => {
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const exec = promisify(execFile);
  const f = await fixture(t);
  f.state.installed = [...installed, {id: 'antigravity', name: 'Antigravity'}];
  await f.mountPage();
  assert.equal((await f.save({enabled: true, agentId: 'antigravity'})).status, 200);

  const hookScript = path.resolve('bin/communication-hook.mjs');
  const terminalEnv = {...f.env, TERM_SESSION_ID: 'shared-term-tab', ORCA_TERMINAL_HANDLE: 'term_shared_pane'};
  delete terminalEnv.ORCA_AGENT_LAUNCH_TOKEN;
  delete terminalEnv.ORCA_AGENT_SESSION_SPAWN_TOKEN;

  // 每个独立子进程模拟一次独立的 agy 宿主进程，内部通过 /bin/sh -c 调用 communication-hook。
  const runHostProcess = async events => {
    const driver = `
      const {spawnSync} = require('node:child_process');
      const results = [];
      for (const payload of JSON.parse(process.argv[1])) {
        const res = spawnSync('/bin/sh', ['-c', process.argv[2]], {
          input: JSON.stringify(payload), encoding: 'utf8', env: process.env,
        });
        if (res.status !== 0) throw new Error(res.stderr || 'hook failed');
        results.push(JSON.parse(res.stdout));
      }
      process.stdout.write(JSON.stringify(results));
    `;
    const cmd = `'${process.execPath}' '${hookScript}' --agent antigravity`;
    const {stdout} = await exec(process.execPath, ['-e', driver, JSON.stringify(events), cmd], {env: terminalEnv});
    return JSON.parse(stdout);
  };

  const base = {conversationId: 'agy-term-conv', cwd: f.temporary, workspacePaths: [f.temporary], invocationNum: 0};
  const firstRun = await runHostProcess([
    {...base, hookEventName: 'SessionStart'},
    {...base, hookEventName: 'PreInvocation', initialNumSteps: 1},
    {...base, hookEventName: 'PreInvocation', initialNumSteps: 3},
  ]);
  assert.ok(firstRun.every(out => !JSON.stringify(out).includes('[xieshu:observer:private]')));
  assert.equal(f.state.launches.length, 0);

  // 同终端重启 agy -r：无 SessionStart，直接 PreInvocation(initialNumSteps: 5)，应触发一次观察者，同边界重入与后续轮次不重复触发。
  const secondRun = await runHostProcess([
    {...base, hookEventName: 'PreInvocation', initialNumSteps: 5},
    {...base, hookEventName: 'PreInvocation', initialNumSteps: 5},
    {...base, hookEventName: 'PreInvocation', initialNumSteps: 7},
  ]);
  assert.match(JSON.stringify(secondRun[0]), /\[xieshu:observer:private\]/);
  assert.doesNotMatch(JSON.stringify(secondRun[2]), /\[xieshu:observer:private\]/);
  const checks = (await f.command('observations')).checks;
  assert.equal(checks.length, 1);
  await f.waitFor(checks[0].id);
  assert.equal(f.state.launches.length, 1);
});

test('disposing xieshu-v2-issue-observer aborts in-flight upstream proxy reads', async t => {
  const { createServer } = await import('node:http');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-observer-dispose-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const started = Promise.withResolvers();
  const disconnected = Promise.withResolvers();
  const upstream = createServer((_req, res) => {
    res.on('close', disconnected.resolve);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
    started.resolve();
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const api = 'http://127.0.0.1:' + upstream.address().port;
  t.after(() => { upstream.closeAllConnections(); return new Promise(resolve => upstream.close(resolve)); });
  const credentialFile = path.join(dir, 'workbench.json');
  await writeFile(credentialFile, JSON.stringify({ api, token: 'tok-observer-dispose' }));

  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const page = await ctx.plugin(observerPage, { api, credentialFile });
  const origin = ctx.webServer.getOrigin();
  const pending = fetch(origin + '/xieshu/observer/api/threads', { signal: AbortSignal.timeout(6000) }).catch(() => null);
  await started.promise;
  await page.dispose();
  const outcome = await Promise.race([disconnected.promise.then(() => 'aborted'), delay(1500, 'timeout')]);
  await pending;
  assert.equal(outcome, 'aborted');
});
