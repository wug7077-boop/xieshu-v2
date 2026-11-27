import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const REPO = 'acme/demo';
const SESSION = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const workbench = { role: 'user', entry: 'workbench' };
const agent = { role: 'agent', session: SESSION };

// 在隔离的登记目录上运行：每个用例各用一个临时登记库和一个临时端口上的控制端。
async function fixture(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-communication-http-'));
  const statePath = path.join(temp, 'registry.sqlite');
  const seed = openProjectStore(statePath);
  seed.put({ profile: { repository: REPO }, state: 'active' });
  seed.close();
  t.after(() => rm(temp, { recursive: true, force: true }));
  return { temp, statePath };
}

function cliEnv(statePath, url, extra = {}) {
  // 环境里可能带着本会话的 Orca 会话 ID：先去掉，再按用例需要补回。
  const env = { ...process.env, ...extra };
  if (extra.ORCA_AGENT_SESSION_ID === undefined) delete env.ORCA_AGENT_SESSION_ID;
  for (const [key, value] of Object.entries({ XIESHU_PROJECT_STATE: statePath, XIESHU_COMMUNICATION_API: url })) {
    if (value) env[key] = value; else delete env[key];
  }
  return env;
}

// 从仓库根启动一个脚本，收集标准输出与标准错误，等待退出。
function launch(args, env, { input, cwd = root } = {}) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('exit', code => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '');
  });
}

const project = path.join(root, 'bin/project.mjs');
const start = (args, env, input) => launch([project, ...args], env, { input });
const succeeded = async result => {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout);
};

async function cli(statePath, url, args, env, input) {
  return succeeded(await start(['communication', ...args], cliEnv(statePath, url, env), input));
}

// 启动独立的控制端进程，读到它的监听地址后返回。
function serve(statePath, env = {}) {
  const child = spawn(process.execPath, [project, 'communication', 'serve', '--port', '0'],
    { cwd: root, env: cliEnv(statePath, undefined, env), stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    let settled = false;
    const exited = new Promise(done => child.once('exit', (code, signal) => {
      done({ code, signal });
      if (!settled) reject(new Error(`serve 提前退出 ${code} ${stderr}`));
    }));
    child.stdout.once('data', chunk => {
      settled = true;
      resolve({ ...JSON.parse(String(chunk).split('\n')[0]), exited, child });
    });
  });
}

function raw(port, { method = 'GET', pathname = '/v1/service', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port, method, path: pathname, headers }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, headers: response.headers, body: data ? JSON.parse(data) : null }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

// 会话 Hook 在非 Git 目录里启动，只留下沟通读回这一路。
function hook(url, cwd, { agent: name = 'claude', session = SESSION, payload } = {}) {
  const env = cliEnv(undefined, url, { ORCA_AGENT_SESSION_ID: session });
  delete env.XIESHU_PROJECT_STATE;
  return launch([path.join(root, 'bin/clarification-hook.mjs'), '--agent', name], env, {
    cwd, input: JSON.stringify(payload ?? { session_id: 'native-session', hook_event_name: 'UserPromptSubmit', cwd }),
  });
}

test('the loopback API rejects browser-originated, re-hosted and unidentified writes', async t => {
  const { statePath } = await fixture(t);
  const store = openProjectStore(statePath);
  const listening = await listenCommunication(communicationService(store, { storePath: statePath }), { port: 0 });
  t.after(async () => { await listening.close(); store.close(); });
  const client = communicationClient(listening.url);
  const port = Number(new URL(listening.url).port);
  const { threadId } = await client.bind({ repository: REPO, issue: 7, session: SESSION });
  const json = { 'content-type': 'application/json' };

  assert.deepEqual(await client.service(), { service: 'xieshu-communication', version: 1, channel: 'workbench',
    repositories: [REPO], store: statePath });
  // 浏览器只能经工作台的同源代理接入。
  assert.equal((await raw(port, { headers: { Origin: 'http://127.0.0.1:4328' } })).status, 403);
  assert.equal((await raw(port, { headers: { Origin: listening.url } })).status, 403);
  assert.equal((await raw(port, { headers: { Host: `evil.example:${port}` } })).status, 403);
  assert.equal((await raw(port, { headers: { Host: `127.0.0.1:${port + 1}` } })).status, 403);
  assert.equal((await raw(port, { headers: { Host: `localhost:${port}` } })).status, 200);
  assert.equal((await fetch(listening.url + '/v1/unknown', { method: 'POST', headers: json })).status, 404);
  assert.equal((await fetch(listening.url + '/v1/threads/UPPER/messages', { method: 'POST', headers: json })).status, 404);
  const wrongMethod = await fetch(listening.url + '/v1/service', { method: 'POST', headers: json });
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(listening.url + `/v1/threads/${threadId}/messages`, { method: 'PUT' })).status, 405);

  const messages = listening.url + `/v1/threads/${threadId}/messages`;
  const rejected = async (headers, body, status, code) => {
    const response = await fetch(messages, { method: 'POST', headers, body });
    assert.equal(response.status, status, `${status} ${JSON.stringify(headers)} ${body}`);
    assert.equal((await response.json()).code, code);
  };
  await rejected({ 'content-type': 'text/plain' }, JSON.stringify({ operationKey: 'k', text: '甲' }), 415, 'json-required');
  await rejected(json, '{broken', 400, 'invalid-json');
  await rejected({ ...json, 'x-xieshu-role': 'user', 'x-xieshu-entry': 'workbench' }, JSON.stringify({ operationKey: 'big', text: '甲'.repeat(70_000) }), 413, 'body-too-large');
  await rejected(json, JSON.stringify({ operationKey: 'k', text: '甲' }), 403, 'role-required');
  await rejected({ ...json, 'x-xieshu-role': 'tool' }, '{}', 400, 'invalid-role');
  await rejected({ ...json, 'x-xieshu-role': 'agent' }, '{}', 400, 'session-required');
  await rejected({ ...json, 'x-xieshu-role': 'user', 'x-xieshu-entry': 'terminal' }, '{}', 400, 'invalid-entry');
  await rejected({ ...json, 'x-xieshu-session': SESSION }, JSON.stringify({ operationKey: 'k', text: '甲' }), 403, 'role-required');
  await rejected({ ...json, 'x-xieshu-role': 'agent', 'x-xieshu-session': OTHER }, JSON.stringify({ operationKey: 'k', text: '甲' }), 403, 'wrong-session');

  const query = async (pathname, status, code) => {
    const response = await fetch(listening.url + pathname);
    assert.equal(response.status, status, pathname);
    if (code) assert.equal((await response.json()).code, code, pathname);
    return response;
  };
  await query('/v1/threads', 400, 'invalid-query');
  await query(`/v1/threads?repository=${REPO}&session=${SESSION}`, 400, 'invalid-query');
  await query(`/v1/threads?repository=${REPO}&scope=global`, 400, 'invalid-query');
  await query(`/v1/threads/${threadId}/events?after=abc`, 400, 'invalid-sequence');
  await query(`/v1/threads/${threadId}?after=1`, 400, 'invalid-query');
  assert.deepEqual((await (await query(`/v1/threads?repository=${REPO.toUpperCase()}`, 200)).json()).threads.map(item => item.threadId), [threadId]);
  // 带任务主会话身份的读取只放行该会话承接的对话；不带身份的读取供工作台与只读接入方使用。
  const identified = session => ({ 'x-xieshu-role': 'agent', 'x-xieshu-session': session });
  assert.equal((await fetch(listening.url + `/v1/threads/${threadId}`, { headers: identified(SESSION) })).status, 200);
  assert.equal((await fetch(listening.url + `/v1/threads/${threadId}`, { headers: identified(OTHER) })).status, 403);
  assert.equal((await fetch(listening.url + `/v1/threads/${threadId}/events`, { headers: identified(OTHER) })).status, 403);
  assert.equal((await fetch(listening.url + `/v1/threads?repository=${REPO}`, { headers: identified(SESSION) })).status, 403);
  assert.equal((await fetch(listening.url + `/v1/threads?session=${SESSION}`, { headers: identified(OTHER) })).status, 403);
  const anonymousRead = await fetch(listening.url + `/v1/threads/${threadId}/read-position`, {
    method: 'PUT', headers: { ...json, 'x-xieshu-role': 'user', 'x-xieshu-entry': 'workbench' }, body: '{"sequence":0}',
  });
  assert.equal(anonymousRead.status, 403);
  const bound = await fetch(listening.url + '/v1/threads', { method: 'POST', headers: json, body: JSON.stringify({ repository: REPO, issue: 8, session: SESSION, extra: 1 }) });
  assert.equal(bound.status, 400);

  // 同一操作经接口重试只产生一个事件，游标补读只返回之后的事件。
  const first = await client.message(threadId, { operationKey: 'once', text: '只记一次' }, workbench);
  const again = await client.message(threadId, { operationKey: 'once', text: '只记一次' }, workbench);
  assert.equal(again.duplicate, true);
  assert.equal(again.eventId, first.eventId);
  await assert.rejects(client.message(threadId, { operationKey: 'once', text: '另一个内容' }, workbench), { status: 409, code: 'operation-key-conflict' });
  assert.deepEqual((await client.events(threadId, 0)).events.map(event => event.sequence), [1]);
  assert.deepEqual((await client.events(threadId, 1)).events, []);
  assert.throws(() => communicationClient('http://example.com'), /本机回环地址/);
  await assert.rejects(communicationClient('http://127.0.0.1:1', { timeout: 2000 }).service(),
    { status: 503, code: 'control-end-unavailable', message: /communication serve/ });
});

test('CLI, session hook and workbench share one control end that outlives a stopped host', async t => {
  const { statePath, temp } = await fixture(t);
  const control = await serve(statePath);
  t.after(async () => { control.child.kill('SIGTERM'); await control.exited; });
  const url = control.url;
  assert.equal(control.store, statePath);
  const client = communicationClient(url);
  const thread = await cli(statePath, url, ['bind', REPO, '--issue', '7'], { ORCA_AGENT_SESSION_ID: SESSION.toUpperCase() });
  const { threadId } = thread;
  assert.equal(thread.sessionId, SESSION);
  // 重复启动沿用同一登记库上已在运行的控制端。
  assert.deepEqual(await cli(statePath, url, ['serve', '--port', String(new URL(url).port)]), { alreadyRunning: true, url });
  const other = await mkdtemp(path.join(os.tmpdir(), 'xieshu-communication-other-'));
  t.after(() => rm(other, { recursive: true, force: true }));
  const busy = await start(['communication', 'serve', '--port', new URL(url).port], cliEnv(path.join(other, 'registry.sqlite'), undefined));
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /已被其他进程占用/);

  // AC1：用户先发普通消息，任务主 Agent 关联原消息答复，并在同一线程提出待答问题。
  const greeting = await client.message(threadId, { operationKey: 'user-1', text: '请确认重试口径。' }, workbench);
  const reply = await cli(statePath, url, ['message', REPO, '--issue', '7', '--reply-to', String(greeting.sequence), '--text', '-'],
    { ORCA_AGENT_SESSION_ID: SESSION }, '收到，我先核对代码，再请你选一个口径。');
  assert.equal(reply.message.replyTo, greeting.sequence);
  const asked = await cli(statePath, url, ['ask', REPO, '--issue', '7', '--kind', 'choice', '--question', '采用哪个口径？',
    '--option', '复用原结果', '--option', '重新执行', '--operation-key', 'ask-1'], { ORCA_AGENT_SESSION_ID: SESSION });
  const requestId = asked.request.requestId;
  assert.equal((await cli(statePath, url, ['ask', REPO, '--issue', '7', '--kind', 'choice', '--question', '采用哪个口径？',
    '--option', '复用原结果', '--option', '重新执行', '--operation-key', 'ask-1'], { ORCA_AGENT_SESSION_ID: SESSION })).duplicate, true);

  // AC2：工作台答复一次先见“已保存”；原会话恢复时由会话 Hook 自行读回同一答复并确认已读，再回传结果。
  const answered = await client.answer(threadId, requestId, { operationKey: 'answer-1', answer: { option: '复用原结果' } }, workbench);
  const stage = async () => (await client.view(threadId)).requests[0].stage;
  assert.equal(await stage(), 'saved');
  assert.equal((await hook(url, temp, { session: OTHER })).stdout.trim(), '{}');
  assert.equal(await stage(), 'saved');
  const resumed = await hook(url, temp);
  assert.equal(resumed.code, 0, resumed.stderr);
  const injection = JSON.parse(resumed.stdout).hookSpecificOutput;
  assert.equal(injection.hookEventName, 'UserPromptSubmit');
  assert.match(injection.additionalContext, /事件 #4 用户答复了请求 `[0-9a-f-]{36}`（事件 #3）：选择「复用原结果」/);
  assert.match(injection.additionalContext, /当前入口：工作台管控已开启。/);
  assert.match(injection.additionalContext, /communication message acme\/demo --issue 7 --reply-to <所答复事件的序号> --text <结果>/);
  assert.equal(await stage(), 'read');
  assert.equal((await hook(url, temp)).stdout.trim(), '{}');
  const result = await cli(statePath, url, ['message', REPO, '--issue', '7', '--reply-to', String(answered.sequence), '--text', '已按原结果处理。'],
    { ORCA_AGENT_SESSION_ID: SESSION });
  assert.equal(await stage(), 'result');
  const view = await client.view(threadId);
  assert.deepEqual(view.requests[0].result, { sequence: result.sequence });
  assert.equal(view.thread.readSequence, answered.sequence);
  assert.deepEqual(view.events.map(event => event.sequence), [1, 2, 3, 4, 5]);

  // AC5：已答复后冲突答复不能再次终结；撤回原因可回看；同键重试取回原回执。
  await assert.rejects(client.answer(threadId, requestId, { operationKey: 'answer-2', answer: { option: '重新执行' } }, workbench), { status: 409, code: 'request-not-open' });
  assert.equal((await client.answer(threadId, requestId, { operationKey: 'answer-1', answer: { option: '复用原结果' } }, workbench)).duplicate, true);
  const second = await cli(statePath, url, ['ask', REPO, '--issue', '7', '--kind', 'clarification', '--question', '缓存 TTL 多长？'], { ORCA_AGENT_SESSION_ID: SESSION });
  const closed = await cli(statePath, url, ['close', REPO, '--issue', '7', '--request', second.request.requestId, '--reason', 'withdrawn', '--detail', '暂不需要'],
    { ORCA_AGENT_SESSION_ID: SESSION });
  assert.equal(closed.closure.reason, 'withdrawn');
  assert.deepEqual((await cli(statePath, url, ['show', REPO, '--issue', '7', '--after', '5'])).events.map(event => [event.sequence, event.type]),
    [[6, 'input.requested'], [7, 'input.closed']]);
  const readBack = await cli(statePath, url, ['read', REPO, '--issue', '7'], { ORCA_AGENT_SESSION_ID: SESSION });
  assert.equal(readBack.context, '');
  // 主 Agent 自己的后续事件不需要确认，读点停在已读的用户答复。
  assert.equal(readBack.readSequence, answered.sequence);

  // AC3：待答期间关闭管控，工作台入口的新增答复被拒；主会话里答一次即完成记录与已读。
  const third = await cli(statePath, url, ['ask', REPO, '--issue', '7', '--kind', 'clarification', '--question', '超时阈值设为多少秒？'], { ORCA_AGENT_SESSION_ID: SESSION });
  await start(['flow-plugins', 'disable', 'workbench-control'], cliEnv(statePath, undefined));
  await assert.rejects(client.message(threadId, { operationKey: 'stale-page', text: '旧工作台页面的新增答复' }, workbench),
    { status: 409, code: 'channel-changed', channel: 'main-agent', message: /工作台管控已停用/ });
  await assert.rejects(client.answer(threadId, third.request.requestId, { operationKey: 'stale-answer', answer: { text: '30 秒' } }, workbench),
    { status: 409, code: 'channel-changed' });
  const inSession = await cli(statePath, url, ['answer', REPO, '--issue', '7', '--request', third.request.requestId, '--text', '30 秒'],
    { ORCA_AGENT_SESSION_ID: SESSION });
  assert.equal(inSession.actor.entry, 'main-agent');
  assert.equal(inSession.readSequence, inSession.sequence);
  const closedChannel = await client.view(threadId);
  assert.equal(closedChannel.channel, 'main-agent');
  assert.equal(closedChannel.requests.at(-1).stage, 'read');
  const settledAgain = await start(['communication', 'answer', REPO, '--issue', '7', '--request', third.request.requestId, '--text', '再次作答'],
    cliEnv(statePath, url, { ORCA_AGENT_SESSION_ID: SESSION }));
  assert.equal(settledAgain.code, 1);
  assert.match(settledAgain.stderr, /请求已答复，冲突答复不能再次终结请求/);
  // 管控关闭且仍有待答请求时，每次恢复都提醒主 Agent 在会话里收集并记录答复。
  const fourth = await cli(statePath, url, ['ask', REPO, '--issue', '7', '--kind', 'clarification', '--question', '重试次数上限？'], { ORCA_AGENT_SESSION_ID: SESSION });
  const reminded = JSON.parse((await hook(url, temp)).stdout).hookSpecificOutput.additionalContext;
  assert.match(reminded, /当前入口：工作台管控已关闭。/);
  assert.match(reminded, new RegExp(`仍在待答的请求：\n- \`${fourth.request.requestId}\`（事件 #10）：重试次数上限？`));
  const antigravity = JSON.parse((await hook(url, temp, { agent: 'antigravity', session: SESSION,
    payload: { workspacePaths: [temp], conversationId: 'native-session', hookEventName: 'PreInvocation' } })).stdout);
  assert.match(antigravity.injectSteps[0].systemMessage.systemMessage, /当前入口：工作台管控已关闭。/);
  await start(['flow-plugins', 'enable', 'workbench-control'], cliEnv(statePath, undefined));

  // 命令行用法与未启动时的提示。
  const noSession = await start(['communication', 'message', REPO, '--issue', '7', '--text', '甲'], cliEnv(statePath, url));
  assert.equal(noSession.code, 1);
  assert.match(noSession.stderr, /需要任务主会话 ID/);
  const unknown = await start(['communication', 'bogus'], cliEnv(statePath, url));
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /沟通事件/);
  const help = await start(['communication', '--help'], cliEnv(statePath, url));
  assert.equal(help.code, 0);
  assert.match(help.stdout, /communication serve/);
  const wrongSession = await start(['communication', 'read', REPO, '--issue', '7'], cliEnv(statePath, url, { ORCA_AGENT_SESSION_ID: OTHER }));
  assert.equal(wrongSession.code, 1);
  assert.match(wrongSession.stderr, /未绑定到当前任务主会话/);
  const peek = await start(['communication', 'show', REPO, '--issue', '7'], cliEnv(statePath, url, { ORCA_AGENT_SESSION_ID: OTHER }));
  assert.equal(peek.code, 1);
  assert.match(peek.stderr, /不是该事项绑定的任务主 Agent/);
  const offline = await start(['communication', 'show', REPO, '--issue', '7'], cliEnv(statePath, 'http://127.0.0.1:1'));
  assert.equal(offline.code, 1);
  assert.match(offline.stderr, /控制端沟通接口未启动或不可达/);

  // 停掉控制端后，接口与适配器都不再可用；工作台宿主本就与此进程无关。
  control.child.kill('SIGTERM');
  assert.deepEqual(await control.exited, { code: 0, signal: null });
  await assert.rejects(client.view(threadId), { status: 503, code: 'control-end-unavailable' });
  assert.equal((await hook(url, temp)).stdout.trim(), '{}');
  assert.deepEqual(await runCommunicationHook({ sessionId: 'native-session', agent: 'claude', eventName: 'UserPromptSubmit',
    env: { XIESHU_COMMUNICATION_API: 'http://127.0.0.1:1', ORCA_AGENT_SESSION_ID: SESSION } }), { output: {}, unavailable: true });
  const registry = openProjectStore(statePath, { readOnly: true });
  try {
    assert.equal(registry.communicationEvents(threadId).length, 10);
    assert.equal(registry.communicationThread(threadId).readSequence, inSession.sequence);
  } finally { registry.close(); }
});
