import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { credentialPath } from '../src/control/communication-access.mjs';
import { mainAgentDrive } from '../src/domain/main-agent-drive.mjs';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
import { structuredSessionFixture, workingChat } from './fixtures/structured-session.mjs';

test('user schedule hook uses the Antigravity session for the Git checkout in workspacePaths', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'schedule-user-hook-'));
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(home, {recursive: true, force: true});
  });
  const cwd = path.join(home, '.gemini', 'config');
  const tree = path.join(home, 'repo');
  const otherTree = path.join(home, 'other-repo');
  const nested = path.join(tree, 'nested');
  await mkdir(cwd, {recursive: true});
  execFileSync('git', ['init', '-q', tree]);
  execFileSync('git', ['init', '-q', otherTree]);
  await mkdir(nested);
  const fixture = structuredSessionFixture(home);
  const session = randomUUID();
  const env = {...fixture.env, XIESHU_COMMUNICATION_HOME: home};
  const agy = workingChat(tree, 'antigravity', session);
  const claude = workingChat(tree, 'claude', randomUUID());
  fixture.setAgents([agy, claude, {...agy, worktreeId: 'folder:fixture'}]);
  const requests = [];
  const stop = {thread: {repository: 'example/probe', issue: 7, sessionId: session},
    driveState: {state: 'WAITING_EXTERNAL', waiting: {kind: 'delegation', id: 'worker-1'}}};
  server = createServer((req, res) => {
    requests.push([req.url, req.headers['x-xieshu-session']]);
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({stop}));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  await writeFile(credentialPath('agent', session, env),
    JSON.stringify({api: 'http://127.0.0.1:' + server.address().port, token: 'test'}));
  const hook = fileURLToPath(new URL('../bin/communication-hook.mjs', import.meta.url));
  async function invoke(workspace, childEnv = env) {
    const child = spawn(process.execPath, [hook, '--agent', 'antigravity', '--scope', 'user'],
      {cwd, env: childEnv, stdio: ['pipe', 'pipe', 'inherit']});
    const exit = once(child, 'close');
    child.stdin.end(JSON.stringify({hookEventName: 'PreToolUse', conversationId: 'native-schedule',
      ...workspace, toolCall: {name: 'schedule'}}));
    const chunks = [];
    for await (const chunk of child.stdout) chunks.push(chunk);
    assert.equal((await exit)[0], 0);
    return JSON.parse(Buffer.concat(chunks));
  }
  assert.match((await invoke({cwd: home, workspacePaths: [home, tree]})).reason, /worker-1/);
  const ambiguous = {cwd: home, workspacePaths: [tree, otherTree]};
  assert.deepEqual(await invoke(ambiguous), {});
  assert.deepEqual(await invoke(ambiguous, {...env, ORCA_AGENT_SESSION_ID: session}), {});
  const incompleteNested = path.join(nested, 'incomplete');
  const incompleteCwd = path.join(incompleteNested, 'subdir');
  await mkdir(path.join(incompleteNested, '.git'), {recursive: true});
  await mkdir(incompleteCwd);
  assert.equal(execFileSync('git', ['-C', incompleteCwd, 'rev-parse', '--show-toplevel'], {encoding: 'utf8'}).trimEnd(),
    await realpath(tree));
  assert.deepEqual(await invoke({cwd: incompleteCwd, workspacePaths: [otherTree, tree]}), {});
  assert.deepEqual(await invoke({cwd: home, workspacePaths: [incompleteCwd, tree]}), {});
  await writeFile(path.join(otherTree, '.git', 'config'), '[broken\n');
  assert.deepEqual(await invoke({cwd: home, workspacePaths: [otherTree, tree]}), {});
  assert.deepEqual(await invoke({cwd: home, workspacePaths: [tree, otherTree]}), {});
  assert.deepEqual(await invoke({cwd: otherTree, workspacePaths: [tree]}), {});
  const incompleteTree = path.join(home, 'incomplete');
  await mkdir(path.join(incompleteTree, '.git'), {recursive: true});
  assert.deepEqual(await invoke({cwd: home, workspacePaths: [incompleteTree, tree]}), {});
  assert.equal((await invoke({cwd: nested, workspacePaths: [otherTree, tree]})).decision, 'deny');
  assert.equal((await invoke({workspacePaths: [tree, nested]})).decision, 'deny');
  fixture.setAgents([agy, claude, {...agy, orcaSessionId: randomUUID()}]);
  assert.deepEqual(await invoke({workspacePaths: [tree]}), {});
  assert.deepEqual(requests, Array(3).fill(['/v1/active-thread', session]));
  const top = await realpath(tree);
  assert.deepEqual(fixture.lookups(), [top, await realpath(nested), top, top]);
});

test('Antigravity schedule guard uses authenticated work-item wait facts, including delivery phase and reply routing', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'schedule-guard-'));
  let server;
  t.after(async () => {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(cwd, {recursive: true, force: true});
  });
  const session = randomUUID();
  const env = {ORCA_AGENT_SESSION_ID: session, XIESHU_COMMUNICATION_HOME: cwd};
  const payload = {hookEventName: 'PreToolUse', workspacePaths: [cwd], cwd,
    conversationId: randomUUID(), toolCall: {name: 'schedule', args: {DurationSeconds: 420, Prompt: '查看进展'}}};
  const invoke = (input = payload, environment = env) => runCommunicationHook({
    agent: 'antigravity', eventName: 'PreToolUse', payload: input, env: environment,
  });
  const thread = {repository: 'example/probe', issue: 7, sessionId: session};
  const delegation = {state: 'WAITING_EXTERNAL', phase: 'task-conversation', waiting: {kind: 'delegation', id: 'worker-1'}};
  const reviewInMode = mode => mainAgentDrive({thread, now: 1000, snapshot: {
    observedAt: 1000, tracking: {mode, items: []}, delivery: {state: 'active', phase: 'awaiting-review', runId: 'run-1'},
  }});
  const review = reviewInMode('active');
  let stop = {thread, driveState: delegation};
  let status = 200;
  const threadId = issueTaskId(thread.repository, thread.issue);
  const continuationPath = '/v1/threads/' + threadId + '/continuation';
  let continuation;
  let continuationStatus = 200;
  const requests = [];
  server = createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization, req.headers['x-xieshu-session']]);
    const readContinuation = req.url === continuationPath;
    res.writeHead(readContinuation ? continuationStatus : status, {'content-type': 'application/json'});
    res.end(JSON.stringify(readContinuation ? continuation : {stop}));
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const allow = {output: {}};
  assert.deepEqual(await invoke(), allow);
  await writeFile(credentialPath('agent', session, env), JSON.stringify({api: 'http://127.0.0.1:' + server.address().port, token: 'test'}));
  assert.deepEqual(await invoke({...payload, toolCall: {name: 'read_file'}}), allow);
  assert.deepEqual(await invoke({...payload, hookEventName: 'PostToolUse'}), allow);
  assert.deepEqual(await invoke(payload, {...env, ORCA_AGENT_SESSION_ID: undefined}), allow);
  assert.equal(requests.length, 0);
  for (const driveState of [delegation, {...delegation, waiting: {kind: 'investigation', id: 'decision-1'}}, review]) {
    stop = {thread, driveState, continuationManaged: true};
    const {output} = await invoke();
    assert.equal(output.decision, 'deny');
    assert.match(output.reason, /example\/probe#7/);
    assert.ok(output.reason.includes(driveState.waiting.id ?? driveState.waiting.runId));
  }
  assert.deepEqual(requests[0], ['GET', '/v1/active-thread', 'Bearer test', session]);
  for (stop of [
    null, {thread: {...thread, sessionId: randomUUID()}, driveState: delegation},
    {thread: {...thread, issue: undefined}, driveState: delegation},
    {thread, driveState: {...delegation, state: 'RUNNABLE'}},
    {thread, driveState: {...delegation, waiting: {kind: 'child'}}},
    {thread, driveState: review, continuationManaged: false},
    {thread, driveState: reviewInMode('paused'), continuationManaged: true},
    {thread, driveState: reviewInMode('closed'), continuationManaged: true},
    {thread, driveState: {...review, phase: 'checking-ci'}, continuationManaged: true},
    {thread, driveState: {...review, phase: 'publishing'}, continuationManaged: true},
  ]) assert.deepEqual(await invoke(), allow);
  assert.ok(requests.every(([, url]) => url === '/v1/active-thread'));

  const registration = {intakeRunId: randomUUID(), sessionId: session, workspaceIdentity: 'workspace-1'};
  const bound = {...thread, threadId, continuation: registration};
  const legacy = {...review, waiting: {kind: 'delivery', runId: 'run-1'}};
  stop = {thread: bound, driveState: legacy, continuationManaged: true};
  const delivery = {state: 'active', runId: 'run-1', phase: 'awaiting-review'};
  const active = {mode: 'active', registration, delivery};
  continuation = active;
  assert.equal((await invoke()).output.decision, 'deny');
  assert.deepEqual(requests.slice(-2), [
    ['GET', '/v1/active-thread', 'Bearer test', session], ['GET', continuationPath, 'Bearer test', session],
  ]);
  for (continuation of [
    {...active, mode: 'paused'}, {...active, mode: 'closed'}, {mode: 'unregistered'},
    {...active, registration: {...registration, sessionId: randomUUID()}},
    {...active, registration: {...registration, intakeRunId: randomUUID()}},
    {...active, registration: {...registration, workspaceIdentity: 'different-workspace'}},
    {...active, delivery: {...delivery, state: 'ended'}},
    {...active, delivery: {...delivery, phase: 'checking-ci'}},
    {...active, delivery: {...delivery, runId: 'different-delivery'}},
  ]) assert.deepEqual(await invoke(), allow);
  continuation = active;
  continuationStatus = 503;
  assert.deepEqual(await invoke(), allow);
  continuationStatus = 200;
  for (const facts of [
    {driveState: {...legacy, waiting: {...legacy.waiting, continuationActive: false}}},
    {driveState: {...legacy, phase: 'checking-ci'}}, {continuationManaged: false},
    {thread: {...bound, continuation: {...registration, sessionId: randomUUID()}}},
  ]) {
    stop = {thread: bound, driveState: legacy, continuationManaged: true, ...facts};
    const previousCount = requests.length;
    assert.deepEqual(await invoke(), allow);
    assert.equal(requests.length, previousCount + 1);
  }
  stop = {thread, driveState: delegation};
  status = 403;
  assert.deepEqual(await invoke(), allow);
});
