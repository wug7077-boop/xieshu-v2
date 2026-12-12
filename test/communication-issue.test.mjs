import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as workbench from '@xieshu-v2/communication';
import { grantAccess } from '../src/control/communication-access.mjs';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';

const repository = 'acme/demo';
const issue = 107;
const session = '11111111-1111-4111-8111-111111111111';
const otherSession = '22222222-2222-4222-8222-222222222222';
const id = issueTaskId(repository, issue);
const exec = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/xieshu.mjs', import.meta.url));
const draft = {
  title: '重试说明',
  goal: '明确客户端的重试行为。',
  items: [{ id: 'D1', status: 'confirmed', text: '说明默认三次重试。' },
    { id: 'D2', status: 'open', text: '是否提供命令行示例？' }],
};

async function cli(env, args, input) {
  const child = spawn(process.execPath, ['bin/project.mjs', 'communication', ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  assert.equal((await ended)[0], 0, stderr);
  return JSON.parse(stdout);
}

test('工单草稿与原主会话经过已授权的两个入口完成修改、答复和交付', async t => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-issue-dialog-'));
  const filename = path.join(temp, 'registry.sqlite');
  const store = openProjectStore(filename);
  const ctx = new Context();
  let listening;
  t.after(async () => {
    await ctx.fiber.dispose();
    await listening?.close();
    store.close();
    await rm(temp, { recursive: true, force: true });
  });
  for (const repo of [repository, 'acme/other']) store.put({ profile: { repository: repo }, state: 'active' });
  listening = await listenCommunication(communicationService(store), { port: 0 });
  const env = { ...process.env, XIESHU_PROJECT_STATE: filename, XIESHU_COMMUNICATION_API: listening.url,
    XIESHU_COMMUNICATION_HOME: temp, ORCA_AGENT_SESSION_ID: session };
  const provision = async (role, extra = {}) => {
    const { file } = grantAccess(store, { role, repository, api: listening.url, env, ...extra });
    const { token } = JSON.parse(await readFile(file, 'utf8'));
    return { file, client: communicationClient(listening.url, { token, session: extra.session }) };
  };
  const { file: workbenchCredential, client: web } = await provision('workbench');
  const { client: other } = await provision('agent', { issue, threadId: id, session: otherSession });
  await cli(env, ['grant', repository, '--role', 'agent', '--issue', String(issue), '--session', session]);
  const { client: direct } = await provision('agent', { issue, threadId: id, session });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  await ctx.plugin(workbench, { api: listening.url, credentialFile: workbenchCredential });
  const api = ctx.webServer.getOrigin() + '/xieshu/communication/api/';
  const get = async route => (await fetch(api + route)).json();
  const write = (route, method, body) => fetch(api + route, { method, body: JSON.stringify(body),
    headers: { Origin: ctx.webServer.getOrigin(), 'Content-Type': 'application/json' } });
  const control = enabled => setSetting('interaction.operatorChannel', enabled ? 'workbench' : 'main-agent', { filename });
  const main = (action, extra = [], input) => cli(env, [action, repository, '--issue', String(issue), ...extra], input);
  const hook = (eventName, turn_id, extra) => runCommunicationHook({ agent: 'codex', env, eventName,
    payload: { session_id: 'native-main', turn_id, ...extra } });
  const initial = { repository, issue, expectedVersion: null, draft, operationKey: 'draft-1' };

  await t.test('AC1 首版提交原子绑定；旧轮次、越权请求和失败提交均不出现在工作台', async () => {
    await control(false);
    await hook('UserPromptSubmit', 'private-1', { prompt: '还在考虑重试次数。' });
    await hook('Stop', 'private-1', { last_assistant_message: '预讨论答复' });
    await hook('UserPromptSubmit', 'private-2', { prompt: '方向议定，请提交草稿。' });
    assert.deepEqual((await get('threads?repository=' + repository)).threads, []);
    assert.equal((await write('issue-drafts', 'POST', initial)).status, 404);
    await assert.rejects(web.submitDraft(initial), { status: 403, code: 'scope-denied' });
    await assert.rejects(direct.submitDraft({ ...initial, repository: 'acme/other' }), { status: 403, code: 'scope-denied' });
    await assert.rejects(direct.submitDraft({ ...initial, issue: issue + 1 }), { status: 403, code: 'scope-denied' });
    await assert.rejects(direct.submitDraft({ ...initial, expectedVersion: 1 }), { status: 409, code: 'draft-version-changed' });
    assert.deepEqual((await get('threads?repository=' + repository)).threads, []);

    const first = await main('submit-draft', ['--operation-key', 'draft-1'], { expectedVersion: null, draft });
    assert.deepEqual([first.threadId, first.thread.repository, first.thread.issue, first.thread.sessionId, first.draft.version],
      [id, repository, issue, session, 1]);
    await exec('git', ['init', '-q', temp]);
    await exec('git', ['-C', temp, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git']);
    const local = (args, overrides = {}) => exec(process.execPath, [launcher, 'communication', ...args],
      {cwd: temp, env: {...env, ...overrides}});
    assert.equal(JSON.parse((await local(['show', String(issue)])).stdout).thread.threadId, id);
    assert.equal(JSON.parse((await local(['read', String(issue)])).stdout).threadId, id);
    await assert.rejects(local(['show', String(issue), '--issue=108']), {stderr: /工单与会话由 xieshu/});
    await assert.rejects(local(['show', String(issue)], {ORCA_AGENT_SESSION_ID: otherSession}), {code: 1});
    await hook('Stop', 'private-2', { last_assistant_message: '本轮先前的私人内容。' });
    await hook('UserPromptSubmit', 'private-2', { prompt: '方向议定，请提交草稿。' });
    const repeated = await direct.submitDraft({ ...initial, repository: 'Acme/Demo' });
    assert.deepEqual(repeated, { ...first, duplicate: true });
    await assert.rejects(other.submitDraft(initial), { status: 409, code: 'thread-bound' });
    const view = await get('threads/' + id);
    assert.deepEqual(view.events.map(event => [event.sequence, event.type]), [[1, 'draft.submitted']]);
    assert.deepEqual(view.events[0].draft.items, draft.items);
  });

  let answer;
  let asked;
  const question = { operationKey: 'clarify-example', decisionKey: 'docs:retry-example', kind: 'choice',
    question: '是否提供命令行示例？', options: ['提供', '省略'] };
  await t.test('AC2 工作台提出对草稿条目的修改，原主会话修订；两个入口各受理一次答复', async () => {
    // 定稿回执经原会话确认后该事项沿全局入口开放：这里写入确认记录，模拟 E 之后的任务对话。
    store.putCommunicationThread({...store.communicationThread(id),
      finalization: {decisionId: 'launch', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z'}});
    await control(true);
    assert.equal((await write('threads/' + id + '/messages', 'POST',
      { operationKey: 'bad-item', text: '建议修改', replyTo: 1, draftItem: 'D3' })).status, 422);
    // 调查审批卡上的批准经任务对话页面转给控制端：这条对话没有审批卡时带回控制端的拒绝原因。
    const unlinked = await write('threads/' + id + '/investigation-approvals', 'POST',
      { decisionId: 'missing', revision: 'a'.repeat(64) });
    assert.equal(unlinked.status, 409);
    assert.equal((await unlinked.json()).code, 'investigation-thread-mismatch');
    const proposed = { operationKey: 'proposal', text: '请在默认值旁说明可配置。', replyTo: 1, draftItem: 'D1' };
    const response = await write('threads/' + id + '/messages', 'POST', proposed);
    assert.equal(response.status, 200);
    const proposal = await response.json();
    const { delivery } = await hook('SessionStart');
    assert.deepEqual(delivery.pending.map(event => event.eventId), [proposal.eventId]);
    assert.match(delivery.context, /提议修改事件 #1 的草稿条目 D1/);
    await main('ack', ['--sequence', String(proposal.sequence)]);
    const revised = { ...draft, items: [{ ...draft.items[0], text: '默认三次，支持配置。' }, draft.items[1]] };
    const revision = await main('submit-draft', ['--operation-key', 'draft-2'],
      { expectedVersion: 1, draft: revised, replyTo: proposal.sequence });
    assert.deepEqual([revision.draft.version, revision.draft.replyTo, revision.draft.items[0].text], [2, proposal.sequence, revised.items[0].text]);
    await assert.rejects(direct.submitDraft({ ...initial, operationKey: 'stale', expectedVersion: 1 }), { status: 409, code: 'draft-version-changed' });
    assert.equal((await direct.submitDraft(initial)).draft.version, 1);

    asked = await main('ask', ['--operation-key', question.operationKey, '--decision-key', question.decisionKey,
      '--kind', 'choice', '--question', question.question, '--option', '提供', '--option', '省略']);
    const route = 'threads/' + id + '/input-requests/' + asked.request.requestId + '/answer';
    const result = await write(route, 'PUT', { operationKey: 'choose', answer: { option: '提供' } });
    assert.equal(result.status, 200);
    answer = await result.json();
    assert.equal(answer.actor.entry, 'workbench');
    assert.equal((await write(route, 'PUT', { operationKey: 'again', answer: { option: '省略' } })).status, 409);

    await control(false);
    const inSession = await direct.request(id, { ...question, decisionKey: 'docs:release-note', operationKey: 'ask-native',
      question: '发布说明包含示例吗？', options: ['附上示例', '不用'] });
    const oldEntry = await write('threads/' + id + '/input-requests/' + inSession.request.requestId + '/answer', 'PUT',
      { operationKey: 'old-entry', answer: { option: '不用' } });
    assert.equal((await oldEntry.json()).code, 'channel-changed');
    const nativeInput = { prompt: '附上示例' };
    await hook('UserPromptSubmit', 'native-1', nativeInput);
    await hook('UserPromptSubmit', 'native-1', nativeInput);
    await hook('Stop', 'native-1', { last_assistant_message: '已把示例纳入发布说明。' });
    const nativeAnswer = await direct.decision(id, 'docs:release-note');
    assert.equal(nativeAnswer.reply.actor.entry, 'main-agent');
    assert.equal(nativeAnswer.request.stage, 'result');
    const view = await get('threads/' + id);
    assert.equal(view.channel, 'main-agent');
    assert.deepEqual(view.events.filter(event => event.type === 'input.resolved').map(event => event.actor.entry), ['workbench', 'main-agent']);
  });

  await t.test('AC4 扩展回读原主会话与原答复；重试与内部来信不产生新的用户问题', async () => {
    const { client: reader } = await provision('reader', { threadId: id });
    const otherThread = issueTaskId(repository, issue + 1);
    await assert.rejects(reader.decision(otherThread, question.decisionKey), { status: 403, code: 'scope-denied' });
    await assert.rejects(reader.request(id, question), { status: 403, code: 'scope-denied' });
    const unresolved = await reader.decision(id, 'docs:unasked');
    assert.equal(unresolved.thread.sessionId, session);
    assert.equal(unresolved.request, null);
    const before = (await direct.view(id)).thread.lastSequence;
    await hook('UserPromptSubmit', 'internal', { prompt: '──── From: 实施扩展 (status) ────\n内部问题 docs:retry-example 需要决策。' });
    await hook('Stop', 'internal', { last_assistant_message: '内部回信，沿原决定接续。' });
    const [repeated, again] = await Promise.all(['retry-1', 'retry-2'].map(operationKey => direct.request(id, { ...question, operationKey })));
    for (const receipt of [repeated, again]) assert.deepEqual(receipt, { ...asked, duplicate: true });
    await assert.rejects(direct.request(id, { ...question, operationKey: 'conflict', question: '另一条问题' }),
      { status: 409, code: 'decision-key-conflict' });
    const decision = await cli({ ...env, ORCA_AGENT_SESSION_ID: otherSession },
      ['decision', repository, '--issue', String(issue), '--decision-key', question.decisionKey, '--role', 'reader']);
    assert.deepEqual(decision, await reader.decision(id, question.decisionKey));
    assert.deepEqual(decision.reply, await direct.decision(id, question.decisionKey).then(view => view.reply));
    assert.deepEqual([decision.thread.threadId, decision.thread.sessionId, decision.request.requestId, decision.reply.eventId, decision.request.answer.option],
      [id, session, asked.request.requestId, answer.eventId, '提供']);
    assert.equal((await get('threads/' + id)).events.find(event => event.eventId === answer.eventId).sequence, decision.reply.sequence);
    assert.equal((await direct.view(id)).thread.lastSequence, before);
  });

  await t.test('AC3 交付由原主会话发布，保留原业务回执链接', async () => {
    const { client: source } = await provision('source', { threadId: id });
    await assert.rejects(source.message(id, { operationKey: 'false-delivery', text: '假交付', delivery: { receipts: [] } }),
      { status: 403, code: 'agent-required' });
    await assert.rejects(direct.message(id, { operationKey: 'false-link', text: '交付', delivery: { receipts: [{ kind: 'merge', url: 'javascript:alert(1)' }] } }),
      { status: 400, code: 'invalid-delivery-receipt' });
    const merge = `http://127.0.0.1:4328/xieshu/experiments/deliveries?repo=acme%2Fdemo&delivery=${id}&runId=${otherSession}&event=42`;
    const deployment = 'https://deploy.example.test/environments/demo/runs/831';
    const { delivery } = await hook('SessionStart');
    assert.equal(delivery.openRequests.length, 0);
    await main('ack', ['--sequence', String(delivery.pending.at(-1).sequence)]);
    const args = ['--operation-key', 'delivery', '--reply-to', String(answer.sequence), '--text', '已修订说明和示例。', '--receipt', 'merge:' + merge,
      '--receipt', 'deployment:' + deployment];
    const result = await main('deliver', args);
    assert.deepEqual(await main('deliver', args), { ...result, duplicate: true });
    const { events } = await get('threads/' + id);
    const last = events.at(-1);
    assert.deepEqual([last.eventId, last.actor.session, last.message.replyTo], [result.eventId, session, answer.sequence]);
    assert.deepEqual(last.message.delivery.receipts, [{ kind: 'merge', url: merge }, { kind: 'deployment', url: deployment }]);
  });
});
