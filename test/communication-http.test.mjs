import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import http from 'node:http';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { communicationSession } from '../src/agents/communication-session.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { workbenchCommands } from '../src/control/workbench-commands.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { manageCommunicationHooks, runCommunicationHook } from '../src/control/communication-hook.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { consumeDeliveryTransitions } from '../src/control/delivery-transition-consumer.mjs';
import { communicationError, communicationThreadId } from '../src/domain/communication.mjs';
import { previewIssue } from '../src/control/issue-admission.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { containerConfigMigrationKey, openProjectStore } from '../src/control/project-store.mjs';
import { CONTAINER_CONFIG_REGISTRY } from '../src/platform/contracts/container-config.mjs';
import {
  MAX_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS, PROJECT_CONFIG_PATHS,
} from '../src/platform/contracts/platform-settings.mjs';
import { putSetting } from './fixtures/config-settings.mjs';
import { assertStopLatencyBudget, evaluateCommunicationStopLatency } from './fixtures/stop-latency-budget.mjs';
import { structuredSessionFixture, workingChat } from './fixtures/structured-session.mjs';

const repository = 'acme/demo';
const session = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

test('the task conversation HTTP timeline exposes V2 delivery milestones', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-milestones-'));
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  let listening;
  t.after(async () => {
    await listening?.close();
    store.close();
    await rm(home, {recursive: true, force: true});
  });
  store.put({state: 'active', profile: {repository}});
  const service = communicationService(store);
  const thread = service.bind({repository, issue: 7, session});
  const {threadId} = thread;
  const runId = 'original-v2-run';
  const workflowId = threadId + '-intake';
  store.putOperation(repository, {id: workflowId, workflowId, runId, engineVersion: 'v2', type: 'issueTaskIntake', state: 'reserved'});
  store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: session}});
  const sha = 'a'.repeat(40);
  const mergeSha = 'b'.repeat(40);
  const target = {pr: 17, sha, reportId: `${session}#entry:1:${sha}`};
  const phases = ['launching', 'evaluating-gates', 'evaluating-gates', 'checking-ci', 'awaiting-approval',
    'rechecking-for-merge', 'checking-ci', 'awaiting-approval', 'merged', 'merged'];
  for (const [index, phase] of phases.entries()) {
    store.appendTransitionEvent({stream: threadId, epoch: runId, workflowId, threadId, runId, repository,
      engineVersion: 'v2', sequence: index + 1, kind: 'delivery.' + phase,
      payload: {state: {phase, target, ...(phase === 'merged' && {mergeSha})},
        continuation: {mode: phase === 'merged' ? 'closed' : 'active', sessionId: session, items: []}}});
  }
  assert.equal(consumeDeliveryTransitions(store), phases.length);
  assert.equal(consumeDeliveryTransitions(store), 0);

  listening = await listenCommunication(service, {port: 0});
  const env = {XIESHU_COMMUNICATION_HOME: home};
  grantAccess(store, {role: 'workbench', repository, threadId, api: listening.url, env});
  const {token} = machineCredential('workbench', undefined, env);
  const client = communicationClient(listening.url, {token});
  const view = await client.view(threadId);
  const milestones = view.events.filter(event => event.type === 'delivery.changed');
  assert.deepEqual(milestones.map(event => event.delivery), [
    {state: 'active', phase: 'evaluating-gates', sha},
    {state: 'active', phase: 'checking-ci', pr: 17, sha},
    {state: 'active', phase: 'awaiting-approval', pr: 17, sha},
    {state: 'ended', phase: 'merged', pr: 17, sha, mergeSha},
  ]);
  assert.ok(milestones[0].sequence < milestones[1].sequence);
  assert.deepEqual(milestones.map(event => event.timelineOnly), [true, true, true, true]);
  assert.deepEqual(view.thread.mergedDelivery, {pr: 17, sha, mergeSha});
});

async function command(args, env, input, {program = process.execPath, ...options} = {}) {
  const p = spawn(program,args,{env,stdio:['pipe','pipe','pipe'],...options});
  let stdout = '',stderr = '';
  p.stdout.on('data',c => stdout += c);
  p.stderr.on('data',c => stderr += c);
  const ended = once(p,'exit');
  p.stdin.end(input);
  assert.equal((await ended)[0],0,stderr);
  return JSON.parse(stdout);
}

test('Stop gates SQLite work, reports distinct and interrupted stops once, and parks after pause', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-drive-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const filename = path.join(home, 'registry.sqlite');
  const tools = path.join(home, 'tools');
  await mkdir(tools);
  await symlink(process.execPath, path.join(tools, 'node'));
  const env = {HOME: home, PATH: [path.join(home, '.local/bin'), tools, '/usr/bin', '/bin'].join(path.delimiter),
    XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: filename, ORCA_AGENT_SESSION_ID: session};
  const source = path.join(home, 'source');
  const tree = path.join(home, 'worker');
  const cwd = path.join(tree, 'nested');
  const git = (...args) => execFileSync('git', args, {env});
  git('init', '--quiet', '--template=', '-b', 'main', source);
  git('-C', source, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  git('-C', source, 'worktree', 'add', '--quiet', '-b', 'worker', tree);
  await mkdir(cwd);
  await command(['bin/xieshu.mjs', 'injection', 'apply', '--user'], env);
  const readHooks = async file => JSON.parse(await readFile(file, 'utf8')).hooks;
  const userHooks = {claude: await readHooks(path.join(home, '.claude/settings.json')),
    codex: await readHooks(path.join(home, '.codex/hooks.json'))};
  const communicationCommand = (hooks, event) => {
    const handler = hooks[event]?.flatMap(group => group.hooks)
      .find(handler => handler.command.startsWith(`: xieshu-communication-${event.toLowerCase()}; `));
    assert.ok(handler, `缺少 ${event} 通信 Hook`);
    return handler.command;
  };
  assert.match(communicationCommand(userHooks.codex, 'Stop'), /xieshu-hook/);
  const db = openProjectStore(filename);
  db.put({state: 'active', profile: {repository}});
  let mergeReads = 0;
  const service = communicationService(db, {readMerge: () => { mergeReads++; return null; }});
  const {threadId} = service.bind({repository, issue: 7, session});
  db.putCommunicationThread({...service.binding(threadId), finalization: {decisionId: 'fixture'}});
  const report = service.reportStop;
  let loseReceipt = false;
  service.reportStop = (...args) => {
    const receipt = report(...args);
    if (loseReceipt) {
      loseReceipt = false;
      throw communicationError(503, 'fixture-lost-receipt', '模拟提交后回执丢失');
    }
    return receipt;
  };
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); });
  const client = (role, identity) => {
    grantAccess(db, {role, repository, threadId, session: identity, api: listening.url, env});
    const {token, api} = machineCredential(role, identity, env);
    return communicationClient(api, {token, session: identity});
  };
  const agent = client('agent', session);
  const user = client('workbench');
  const legacy = new DatabaseSync(path.join(home, session + '.json.turns.sqlite'));
  legacy.exec(`CREATE TABLE native_stop_wakes(native TEXT, event TEXT, PRIMARY KEY(native,event));
    INSERT INTO native_stop_wakes VALUES('drive-native','old-event')`);
  t.after(() => legacy.close());
  const inputs = [];
  const traffic = [];
  listening.server.on('request', req => traffic.push(`${req.method} ${req.url}`));
  const fire = (event = 'Stop', extra = {}, agentType = 'codex', identity = session, hooks = userHooks[agentType]) =>
    command(['-c', communicationCommand(hooks, event)], {...env, ORCA_AGENT_SESSION_ID: identity},
      JSON.stringify({hook_event_name: event, session_id: 'drive-native', cwd, ...extra}), {program: '/bin/sh', cwd});
  const add = async text => {
    const event = await user.message(threadId, {operationKey: `message-${inputs.length}`, text});
    inputs.push(event.sequence);
    return event.sequence;
  };
  const view = () => agent.view(threadId);
  const events = () => agent.events(threadId);
  await agent.message(threadId, {operationKey: 'latest-result', text: '已回传上一阶段的真实结果'});
  await refusedRoles();

  async function refusedRoles() {
    await assert.rejects(user.activeThread(), {status: 403});
    await assert.rejects(user.pause(threadId, {operationKey: 'bad', reason: '越权'}), {status: 403});
    await assert.rejects(user.reportStop(threadId, {}), {status: 403});
  }

  const first = await add('工作台留言一');
  traffic.length = 0;
  const previousMergeReads = mergeReads;
  const one = await fire();
  assert.equal(one.decision, 'block');
  assert.match(one.reason, new RegExp(`communication ack.*--sequence ${first}`));
  assert.deepEqual(traffic, ['GET /v1/active-thread']);
  assert.equal(mergeReads, previousMergeReads);
  await command(['bin/project.mjs', 'communication', 'install-hooks', tree], env);
  const claudePath = path.join(tree, '.claude/settings.json');
  const repoHooks = await readHooks(claudePath);
  traffic.length = 0;
  assert.deepEqual(await fire('Stop', {}, 'claude'), {});
  assert.deepEqual(traffic, [], '仓级 Claude Stop 已启用，用户级在访问控制端前让位');
  assert.equal((await fire('Stop', {}, 'claude', session, repoHooks)).decision, 'block');
  assert.deepEqual(traffic, ['GET /v1/active-thread'], '两级 Hook 只查询一次');
  await command(['bin/project.mjs', 'communication', 'install-hooks', source], env);
  assert.equal((await fire()).decision, 'block', 'Codex 新树尚未允许仓级 Hook，用户级继续守门');
  await command(['bin/project.mjs', 'communication', 'uninstall-hooks', source], env);
  const oldRelease = path.join(home, "previous release's files");
  await symlink(path.resolve('.'), oldRelease);
  await command(['--preserve-symlinks', '--preserve-symlinks-main', path.join(oldRelease, 'bin/project.mjs'),
    'communication', 'install-hooks', tree], env);
  const oldHooks = await readHooks(claudePath);
  assert.match(communicationCommand(oldHooks, 'Stop'), /previous release/);
  assert.deepEqual(await fire('Stop', {}, 'claude'), {}, '旧发布入口仍可运行');
  assert.equal((await fire('Stop', {}, 'claude', session, oldHooks)).decision, 'block');
  await rm(oldRelease);
  assert.equal((await fire('Stop', {}, 'claude')).decision, 'block', '旧发布入口已移除时由用户级接管');
  const saveStop = async groups => writeFile(claudePath, JSON.stringify({hooks: {...repoHooks, Stop: groups}}));
  await saveStop([]);
  assert.equal((await fire('Stop', {}, 'claude')).decision, 'block', '其他事件和其他 Agent 的 Stop 不能接管');
  const handler = repoHooks.Stop[0].hooks[0];
  for (const override of [{enabled: false}, {command: ': xieshu-communication-stop; missing-script'}]) {
    await saveStop([{hooks: [{...handler, ...override}]}]);
    assert.equal((await fire('Stop', {}, 'claude')).decision, 'block', '禁用或命令失效的仓级 Hook 不能接管');
  }
  await command(['bin/project.mjs', 'communication', 'uninstall-hooks', tree], env);
  assert.equal((await fire()).decision, 'block', '同一非续跑 Stop 的重放保留纠偏且不消耗第二次');
  const second = await add('工作台新留言改变待办指纹');
  assert.match((await fire()).reason, new RegExp(`communication ack.*--sequence ${second}`));
  const fingerprint = (await events()).driveState.fingerprint;
  assert.match((await fire()).systemMessage, /已在「任务对话」/);
  assert.match((await fire('SessionEnd', {reason: 'other'})).systemMessage, /已在「任务对话」/);
  let recorded = (await view()).events.filter(event => event.type === 'agent.stopped');
  assert.equal(recorded.length, 1);
  const [stopped] = recorded;
  assert.equal(stopped.actor.role, 'control');
  assert.deepEqual(stopped.stoppage.pending.map(item => item.sequence), inputs);
  assert.equal(stopped.stoppage.phase, 'task-conversation');
  assert.equal(stopped.stoppage.reason, 'block-limit');
  assert.equal(stopped.stoppage.lastSummary, '已回传上一阶段的真实结果');
  const key = {operationKey: stopped.operationKey, fingerprint, reason: 'block-limit'};
  assert.equal((await agent.reportStop(threadId, key)).eventId, stopped.eventId);
  await assert.rejects(agent.reportStop(threadId, {...key, reason: 'interrupted'}), {code: 'idempotency-payload-mismatch'});
  assert.equal((await user.threads({repository})).threads[0].agentStopped.sequence, stopped.sequence);
  assert.equal((await events()).agentStopped.sequence, stopped.sequence);

  const pause = await command(['bin/project.mjs', 'communication', 'pause', repository, '--issue', '7',
    '--operation-key', 'pause-test', '--reason', '需要用户提供验收环境'], env);
  assert.equal(pause.type, 'agent.paused');
  assert.equal((await agent.pause(threadId, {operationKey: 'pause-test', reason: '需要用户提供验收环境'})).duplicate, true);
  assert.equal((await view()).driveState.reason, '需要用户提供验收环境');
  assert.equal((await events()).driveState.state, 'WAITING_HUMAN');
  assert.equal((await user.threads({repository})).threads[0].agentStopped, null);
  await assert.rejects(agent.reportStop(threadId, {...key, operationKey: 'outdated-stop'}), {code: 'drive-state-changed'});
  assert.deepEqual(await fire('SessionEnd'), {});
  assert.deepEqual(await fire(), {});

  await add('验收环境已就绪');
  assert.equal((await events()).driveState.state, 'RUNNABLE');
  assert.deepEqual(await fire('Stop', {}, 'codex', other), {});
  loseReceipt = true;
  const missed = await fire('Interrupt', {turn_id: 'interrupted'});
  assert.match(missed.systemMessage, /尚未确认.*原操作键/);
  assert.match((await fire('Interrupt', {turn_id: 'interrupted'})).systemMessage, /已在「任务对话」/);
  recorded = (await view()).events.filter(event => event.type === 'agent.stopped');
  assert.deepEqual(recorded.map(event => event.stoppage.reason), ['block-limit', 'interrupted']);

  await agent.confirmRead(threadId, inputs.at(-1));
  assert.deepEqual(await fire(), {});
  const prompt = await agent.request(threadId, {kind: 'clarification', operationKey: 'ask', question: '给出具体回执'});
  await agent.pause(threadId, {operationKey: 'wait-answer', reason: '等待验收回执'});
  await user.answer(threadId, prompt.request.requestId, {operationKey: 'resume-answer', answer: {text: '回执已到'}});
  assert.equal((await events()).driveState.state, 'RUNNABLE');
  assert.match((await fire('StopFailure', {error: 'server_error'}, 'claude')).systemMessage, /已在「任务对话」/);
  assert.equal((await view()).events.at(-1).stoppage.reason, 'api-error');
  await agent.confirmRead(threadId, (await events()).lastSequence);
  assert.equal((await events()).driveState.waiting.kind, 'idle');

  const completed = await add('正在办理的留言');
  await add('保持待办的留言');
  assert.equal((await fire('Stop', {turn_id: 'first-turn'})).decision, 'block');
  await agent.confirmRead(threadId, completed);
  const resumedTurn = {turn_id: 'same-turn', stop_hook_active: true};
  assert.equal((await fire('Stop', resumedTurn)).decision, 'block', '有待办被消费后计数清零');
  assert.equal((await fire('Stop', resumedTurn)).decision, 'block');
  assert.match((await fire('Stop', resumedTurn)).systemMessage, /已在「任务对话」/);
  assert.equal((await view()).events.at(-1).stoppage.reason, 'block-limit');
  await agent.confirmRead(threadId, (await events()).lastSequence);
  assert.deepEqual(legacy.prepare('SELECT native, event FROM native_stop_wakes').all().map(row => ({...row})),
    [{native: 'drive-native', event: 'old-event'}]);

  await add('会话退出前尚有工作台待办');
  const missingWorkspace = {cwd: path.join(tree, 'removed'), reason: 'other'};
  assert.deepEqual(await fire('SessionEnd', missingWorkspace, 'claude', other), {});
  assert.match((await fire('SessionEnd', missingWorkspace, 'claude')).systemMessage, /已在「任务对话」/);
  assert.equal((await view()).events.at(-1).stoppage.reason, 'native-exit');
  await agent.confirmRead(threadId, (await events()).lastSequence);

  if (process.env.XIESHU_TEST_STOP_P95 === '1') {
    async function sample(expected) {
      const durations = [];
      traffic.length = 0;
      for (let index = 0; index < 30; index++) {
        const started = performance.now();
        const stop = await fire();
        durations.push(performance.now() - started);
        assert.equal(stop.decision, expected);
        if (expected === undefined) assert.deepEqual(stop, {});
      }
      assert.deepEqual(traffic, Array(30).fill('GET /v1/active-thread'));
      return durations.sort((a, b) => a - b)[Math.ceil(durations.length * 0.95) - 1];
    }
    const parked = await sample(undefined);
    await add('隔离延迟测试待办');
    const runnable = await sample('block');
    t.diagnostic(`两组各 30 次用户级 xieshu-hook communication Stop（含冷启动与回环 HTTP）。放行 P95 ${parked.toFixed(1)} ms，阻断 P95 ${runnable.toFixed(1)} ms`);
    assertStopLatencyBudget(
      evaluateCommunicationStopLatency({ parkedP95: parked, runnableP95: runnable }),
      { diagnostic: message => t.diagnostic(message) },
    );
  }

  await agent.confirmRead(threadId, (await events()).lastSequence);
  putSetting(db, 'interaction.operatorChannel', 'main-agent');
  const start = (await view()).events.length;
  const turn_id = 'user-hook-turn';
  await fire('UserPromptSubmit', {turn_id, prompt: '核对用户级归档'});
  await fire('Stop', {turn_id, last_assistant_message: '已从该工作树回传'});
  const archived = (await view()).events.slice(start);
  assert.deepEqual(archived.map(event => event.message?.text), ['核对用户级归档', '已从该工作树回传']);
  assert.equal(archived[1].message.replyTo, archived[0].sequence);

  // A message arriving between the Stop snapshot and report recheck has no event body in the conflict receipt.
  putSetting(db, 'interaction.operatorChannel', 'workbench');
  await add('办理中的待办');
  service.reportStop = (...args) => {
    service.message(threadId, {operationKey: 'raced-stop', text: '核对期间新增'}, {role: 'user', entry: 'workbench'});
    return report(...args);
  };
  const resumed = {turn_id: 'conflict', stop_hook_active: true};
  await fire('Stop', resumed);
  await fire('Stop', resumed);
  const conflict = await fire('Stop', resumed);
  const changedSequence = (await events()).lastSequence;
  assert.equal(conflict.decision, 'block');
  assert.match(conflict.reason, /communication read/);
  assert.match(conflict.reason, new RegExp(`communication ack.*--sequence ${changedSequence}\\b`));
  assert.match(conflict.reason, new RegExp(`communication message.*--reply-to ${changedSequence}\\b`));

  service.reportStop = report;
  db.putOperation(repository, {id: threadId + '-intake', type: 'issueTaskIntake', state: 'done'});
  service.bind({repository, issue: 8, session});
  assert.ok(db.communicationThread(threadId).releasedAt);
  const historical = await events();
  assert.equal(historical.driveState.state, 'RUNNABLE');
  await assert.rejects(agent.reportStop(threadId, {...key, operationKey: 'released-stop',
    fingerprint: historical.driveState.fingerprint}), {status: 409, code: 'thread-released'});
  assert.equal((await agent.reportStop(threadId, key)).eventId, stopped.eventId);
  assert.equal((await events()).lastSequence, historical.lastSequence);
});

test('a native Stop keeps its original thread, including an upgraded in-flight turn', async t => {
  for (const [name, nextRepository, legacyReceipt, eventName = 'Stop'] of [
    [repository, repository, false],
    ['acme/other', 'acme/other', false],
    ['late Interrupt after rebinding', repository, false, 'Interrupt'],
    ['late StopFailure after rebinding', 'acme/other', false, 'StopFailure'],
    ['legacy receipt with the same thread', null, true],
    ['legacy receipt after rebinding', repository, true],
  ]) {
    await t.test(name, async t => {
      const home = await mkdtemp(path.join(os.tmpdir(), 'communication-released-turn-'));
      const db = openProjectStore(path.join(home, 'registry.sqlite'));
      const env = {XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
      for (const repo of new Set([repository, nextRepository ?? repository])) db.put({state: 'active', profile: {repository: repo}});
      putSetting(db, 'interaction.operatorChannel', 'main-agent');
      const service = communicationService(db);
      const original = service.bind({repository, issue: 7, session});
      const listening = await listenCommunication(service, {port: 0});
      t.after(async () => {
        await listening.close();
        db.close();
        await rm(home, {recursive: true, force: true});
      });
      const grant = thread => grantAccess(db, {...thread, role: 'agent', session, api: listening.url, env});
      const {file} = grant(original);
      const legacy = new DatabaseSync(file + '.turns.sqlite');
      legacy.exec(`CREATE TABLE native_turns (position INTEGER PRIMARY KEY, native TEXT NOT NULL, native_turn TEXT,
        turn TEXT NOT NULL UNIQUE, signature TEXT NOT NULL, human INTEGER NOT NULL, received INTEGER,
        stopped INTEGER NOT NULL DEFAULT 0)`);
      if (legacyReceipt) {
        const token = machineCredential('agent', session, env).token;
        const client = communicationClient(listening.url, {session, token});
        const input = await client.message(original.threadId, {operationKey: 'native-user-legacy-receipt', text: '原事项输入'},
          {role: 'user', entry: 'main-agent'});
        legacy.prepare('INSERT INTO native_turns(native,native_turn,turn,signature,human,received) VALUES(?,?,?,?,?,?)')
          .run('native-rebind', 'original-turn', 'legacy-receipt', 'legacy-signature', 1, input.sequence);
      }
      legacy.close();
      const hook = (eventName, payload) => runCommunicationHook({agent: 'codex', eventName, env,
        payload: {session_id: 'native-rebind', turn_id: 'original-turn', ...payload}});
      if (!legacyReceipt) await hook('UserPromptSubmit', {prompt: '原事项输入'});
      const history = db.communicationEvents(original.threadId);
      assert.equal(history[0].actor.role, 'user');
      const stop = () => hook(eventName, {last_assistant_message: '原事项回复'});
      if (nextRepository) {
        db.putOperation(repository, {id: original.threadId + '-intake', type: 'issueTaskIntake', state: 'done'});
        const next = service.bind({repository: nextRepository, issue: 8, session});
        grant(next);
        const prompt = service.message(next.threadId, {operationKey: 'new-input', text: '下一单独立输入'}, {role: 'user', entry: 'main-agent'});
        assert.equal(prompt.sequence, history[0].sequence);
        if (eventName === 'Stop') await stop();
        else {
          assert.deepEqual((await stop()).output, {});
          assert.deepEqual((await stop()).output, {});
        }
        assert.deepEqual(db.communicationEvents(original.threadId), history);
        assert.deepEqual(db.communicationEvents(next.threadId).map(event => event.eventId), [prompt.eventId]);
      } else {
        await stop();
        await stop();
        const replies = db.communicationEvents(original.threadId).slice(history.length);
        assert.deepEqual(replies.map(({message: {replyTo, text}}) => ({replyTo, text})),
          [{replyTo: history[0].sequence, text: '原事项回复'}]);
      }
      const journal = new DatabaseSync(file + '.turns.sqlite', {readOnly: true});
      try {
        const turn = journal.prepare('SELECT received_thread_id, stopped FROM native_turns').get();
        assert.deepEqual({...turn}, {received_thread_id: legacyReceipt && nextRepository ? null : original.threadId, stopped: 1});
      } finally { journal.close(); }
    });
  }
});

test('SessionEnd with an explicit session reports within the host deadline despite slow Git discovery', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-ending-deadline-'));
  const checkout = path.join(home, 'checkout');
  execFileSync('git', ['init', '-q', checkout]);
  const tools = path.join(home, 'tools');
  await mkdir(tools);
  const gitCalls = path.join(home, 'git-calls');
  await writeFile(path.join(tools, 'git'), `#!/bin/sh
printf '%s\\n' "$*" >> "$XIESHU_TEST_GIT_CALLS"
case " $* " in
  *" rev-parse --show-toplevel "*) exec sleep 5 ;;
esac
exit 1
`, {mode: 0o700});
  const env = {HOME: home, PATH: tools + path.delimiter + process.env.PATH, XIESHU_COMMUNICATION_HOME: home,
    XIESHU_TEST_GIT_CALLS: gitCalls};
  const statePath = path.join(home, 'registry.sqlite');
  const db = openProjectStore(statePath);
  db.put({state: 'active', profile: {repository}});
  const service = communicationService(db);
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  const [dispatch] = listening.server.listeners('request');
  listening.server.removeListener('request', dispatch);
  listening.server.on('request', (request, response) => {
    if (request.url !== '/v1/active-thread') return dispatch(request, response);
    setTimeout(() => { if (!response.destroyed) dispatch(request, response); }, 900);
  });
  const hook = fileURLToPath(new URL('../bin/communication-hook.mjs', import.meta.url));
  for (const [scope, issue, sessionId] of [['directory', 7, session], ['user', 8, other]]) {
    await t.test(scope, async t => {
      const user = scope === 'user';
      const target = user ? undefined : checkout;
      const options = {user, agents: ['codex'], homeDir: home, statePath, env};
      manageCommunicationHooks('install', target, options);
      t.after(() => manageCommunicationHooks('uninstall', target, options));
      const {hooks} = JSON.parse(await readFile(path.join(user ? home : checkout, '.codex/hooks.json'), 'utf8'));
      const [handler] = hooks.SessionEnd[0].hooks;
      assert.equal(handler.timeout, 3);
      const {threadId} = service.bind({repository, issue, session: sessionId});
      db.putCommunicationThread({...service.binding(threadId), finalization: {decisionId: 'fixture'}});
      grantAccess(db, {role: 'agent', session: sessionId, repository, threadId, api: listening.url, env});
      service.message(threadId, {operationKey: 'pending', text: '退出前尚有待办'}, {role: 'user', entry: 'workbench'});
      await writeFile(gitCalls, '');
      const child = spawn(process.execPath, [hook, '--agent', 'codex', '--scope', scope], {
        cwd: checkout, env: {...env, ORCA_AGENT_SESSION_ID: sessionId}, timeout: handler.timeout * 1000,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      const exited = once(child, 'exit');
      child.stdin.end(JSON.stringify({hook_event_name: 'SessionEnd', session_id: 'native-end', cwd: checkout}));
      const [code, signal] = await exited;
      const report = service.view(threadId).events.at(-1);
      assert.equal(report.type, 'agent.stopped', `Hook 退出状态 ${signal ?? code}`);
      assert.equal(report.stoppage.reason, 'native-exit');
      assert.equal(code, 0);
      assert.equal(await readFile(gitCalls, 'utf8'), user ? 'rev-parse --show-toplevel\n' : '');
    });
  }
});

test('workbench native turns finish and keep the Stop guard active', async t => {
  for (const {agent, subject} of [
    {agent: 'codex', subject: {task: 'workbench-native'}},
    {agent: 'claude', subject: {issue: 7}},
  ]) {
    await t.test(agent, async t => {
      const home = await mkdtemp(path.join(os.tmpdir(), 'communication-workbench-turn-'));
      const db = openProjectStore(path.join(home, 'registry.sqlite'));
      const env = {XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
      db.put({state: 'active', profile: {repository}});
      const service = communicationService(db);
      const {threadId} = service.bind({repository, ...subject, session});
      if (subject.issue) db.putCommunicationThread({...service.binding(threadId), finalization: {decisionId: 'fixture'}});
      const listening = await listenCommunication(service, {port: 0});
      let journal;
      t.after(async () => {
        journal?.close();
        await listening.close();
        db.close();
        await rm(home, {recursive: true, force: true});
      });
      const scope = {repository, threadId, api: listening.url, env};
      const {file} = grantAccess(db, {role: 'agent', session, ...scope});
      grantAccess(db, {role: 'workbench', ...scope});
      const workbench = communicationClient(listening.url, {token: machineCredential('workbench', undefined, env).token});
      const client = communicationClient(listening.url, {session, token: machineCredential('agent', session, env).token});
      const reads = [];
      listening.server.prependListener('request', (req, res) => {
        if (req.url.startsWith('/v1/active-thread')) res.once('finish', () => reads.push([req.url, res.statusCode]));
      });
      const hook = (eventName, payload) => runCommunicationHook({agent, eventName, env,
        payload: {session_id: 'workbench-native', cwd: home, ...payload}});
      const turns = () => journal.prepare('SELECT native_turn, human, received, stopped FROM native_turns ORDER BY position')
        .all().map(row => ({...row}));
      const sequences = [];
      for (const index of [1, 2, 3]) {
        const turnId = agent === 'codex' ? 'turn-' + index : null;
        const identity = turnId ? {turn_id: turnId} : {};
        const cwd = index === 2 ? path.join(home, 'removed-checkout') : home;
        if (index === 2) {
          const start = await hook('SessionStart', {...identity, cwd});
          assert.match(start.output.hookSpecificOutput?.additionalContext ?? '', /待处理留言 1/);
        }
        const {sequence} = await workbench.message(threadId, {operationKey: 'workbench-' + index, text: '待处理留言 ' + index});
        sequences.push(sequence);
        const submit = await hook('UserPromptSubmit', {...identity, cwd, prompt: '真人输入 ' + index});
        assert.equal(submit.delivery?.channel, 'parallel');
        if (index === 2) assert.match(submit.output.hookSpecificOutput.additionalContext, /待处理留言 2/);
        journal ??= new DatabaseSync(file + '.turns.sqlite', {readOnly: true});
        const row = {native_turn: turnId, human: 1, received: sequence + 1, stopped: 0};
        assert.deepEqual(turns().at(-1), row);

        const stop = await hook('Stop', {...identity, last_assistant_message: '原生回复 ' + index});
        assert.deepEqual(reads.splice(0), [['/v1/active-thread?replyTo=' + row.received, 200]], stop.reason);
        assert.equal(stop.unavailable, undefined);
        assert.equal(stop.delivery.driveState.state, 'RUNNABLE');
        assert.deepEqual(turns().at(-1), {...row, stopped: 1});
        assert.equal(journal.prepare('SELECT count(*) AS count FROM native_overlapping_turns').get().count, 0);
        if (index < 3) {
          assert.equal(stop.output.decision, 'block');
          assert.match(stop.output.reason, new RegExp(`communication ack.*--sequence ${sequence}(?:\\D|$)`));
          assert.equal(stop.output.systemMessage, undefined);
          if (index === 2) {
            for (const text of ['待处理留言 1', '待处理留言 2', 'communication ack']) {
              assert.equal(stop.output.reason.split(text).length - 1, 1);
            }
            assert.doesNotMatch(stop.output.reason, /communication read/);
          }
        } else {
          assert.equal(stop.output.decision, undefined);
          assert.match(stop.output.systemMessage, /已在「任务对话」/);
        }
      }
      assert.equal(turns().length, 3);
      const {events} = await workbench.view(threadId);
      assert.deepEqual(events.map(event => event.type), [
        ...Array(9).fill('message.recorded'), 'agent.stopped',
      ]);
      for (const [index, sequence] of sequences.entries()) {
        assert.equal(events[sequence].actor.entry, 'main-agent');
        assert.equal(events[sequence].message.text, '真人输入 ' + (index + 1));
        assert.equal(events[sequence + 1].message.replyTo, sequence + 1);
      }
      assert.equal(events.at(-1).stoppage.reason, 'block-limit');
      assert.deepEqual(events.at(-1).stoppage.pending.map(item => item.sequence), sequences);

      // Other callers may pass optional sequence fields explicitly.
      assert.equal((await client.activeThread({replyTo: null, priorReplyTo: undefined})).stop.entry, 'parallel');
      assert.deepEqual(reads, [['/v1/active-thread', 200]]);
    });
  }
});

test('startup compares pending communication and open requests independently of the resume observation', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-startup-'));
  const db = openProjectStore(path.join(home, 'registry.sqlite'));
  const env = {XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
  db.put({state: 'active', profile: {repository}});
  const service = communicationService(db, {observer: {resume: () => ({observation: {id: 'resume-check'}})}});
  const thread = service.bind({repository, issue: 7, session});
  const id = thread.threadId;
  db.putCommunicationThread({...thread, finalization: {decisionId: 'approved'}, continuation: {intakeRunId: 'run'}});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  grantAccess(db, {role: 'agent', session, repository, threadId: id, api: listening.url, env});
  const hook = async (eventName, payload) => (await runCommunicationHook({agent: 'codex', eventName, env,
    payload: {session_id: 'native', ...payload}})).output;
  const submit = () => hook('UserPromptSubmit', {prompt: ''});
  const agent = {role: 'agent', session};
  const user = {role: 'user', entry: 'workbench'};
  assert.match((await hook('SessionStart')).hookSpecificOutput.additionalContext, /communication continuation/);
  for (const itemId of ['review', 'report']) {
    db.putThreadDriveSnapshot(id, {intakeRunId: 'run', observedAt: Date.now(), tracking: {mode: 'active'},
      ready: [{id: itemId}]});
    assert.deepEqual(service.events(id).driveState.pending.map(item => item.id), ['continuation:' + itemId + ':ready']);
    assert.match((await submit()).hookSpecificOutput.additionalContext, /communication continuation/);
    await hook('SessionStart');
  }
  const approval = {repository, issue: 7, decisionId: 'original', revision: 'a'.repeat(64)};
  db.putIssueApprovalDecision(approval, null);
  const {request} = service.request(id, {operationKey: 'ask', kind: 'clarification', question: '确认定稿？',
    target: {kind: 'issue-approval', id: approval.decisionId}}, agent);
  // 没有未读事件，只有工作台的待答清单发生变化。
  assert.match((await submit()).hookSpecificOutput.additionalContext, /communication continuation/);

  db.putIssueApprovalDecision({...approval, decisionId: 'revised', revision: 'b'.repeat(64)}, 'original');
  assert.throws(() => service.answer(id, request.requestId, {operationKey: 'late', answer: {text: '确认'}}, user),
    {code: 'target-invalid'});
  const message = service.message(id, {operationKey: 'new', text: '请核对新版'}, user);
  const resumed = (await hook('SessionStart', {source: 'resume'})).hookSpecificOutput.additionalContext;
  assert.match(resumed, /observer:private/);
  assert.match(resumed, /请核对新版/);
  assert.deepEqual(await submit(), {});
  const {decision, reason} = await hook('Stop');
  assert.equal(decision, 'block');
  for (const text of ['已关闭', '答复未受理', '请核对新版', 'communication ack']) {
    assert.equal(reason.split(text).length - 1, 1, reason);
  }
  assert.match(reason, new RegExp('communication ack.*--sequence ' + message.sequence + '(?:\\D|$)'));
  assert.doesNotMatch(reason, /communication read/);
  assert.match((await submit()).hookSpecificOutput.additionalContext, /请核对新版/);
  const referenced = service.message(id, {operationKey: 'pinned', text: '见定稿',
    references: [{kind: 'issue-approval', id: 'revised'}]}, user);
  const stop = await hook('Stop');
  assert.equal(stop.decision, 'block');
  assert.match(stop.reason, /communication read/);
  assert.match(stop.reason, new RegExp('communication ack.*--sequence ' + referenced.sequence + '(?:\\D|$)'));
});

test('first internal mail after SessionStart delivers changed continuation work and skips unchanged context', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-startup-mail-'));
  const db = openProjectStore(path.join(home, 'registry.sqlite'));
  db.put({state: 'active', profile: {repository}});
  const service = communicationService(db);
  const thread = service.bind({repository, issue: 7, session});
  db.putCommunicationThread({...thread, continuation: {intakeRunId: 'run'}});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  const env = {XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
  grantAccess(db, {role: 'agent', session, repository, threadId: thread.threadId, api: listening.url, env});
  const hook = async (eventName, payload = {}) => (await runCommunicationHook({agent: 'codex', eventName, env,
    payload: {session_id: 'native', ...payload}})).output;
  const mail = () => hook('UserPromptSubmit', {prompt: '──── From: WORKER (worker_done) ────\n投递反馈'});
  assert.match((await hook('SessionStart')).hookSpecificOutput.additionalContext, /communication continuation/);
  db.putThreadDriveSnapshot(thread.threadId, {intakeRunId: 'run', observedAt: Date.now(),
    tracking: {mode: 'active'}, ready: [{id: 'review'}]});
  assert.match((await mail()).hookSpecificOutput?.additionalContext ?? '', /communication continuation/);
  assert.match((await hook('SessionStart')).hookSpecificOutput.additionalContext, /communication continuation/);
  assert.deepEqual(await mail(), {});
  assert.deepEqual(service.events(thread.threadId).events, []);
});

test('structured UUID or unique native Orca terminal and pane receipts identify the original session',async () => {
  const env = {ORCA_TERMINAL_HANDLE:'term_abc',ORCA_WORKTREE_ID:'repo-id::/fixture'};
  assert.equal(await communicationSession({...env,ORCA_AGENT_SESSION_ID:session},() => assert.fail('structured session should not query terminals')),session);
  assert.equal(await communicationSession({}),undefined);
  await assert.rejects(communicationSession({ORCA_WORKTREE_ID:env.ORCA_WORKTREE_ID}), /无法.*识别/);
  const terminal = {worktreeId:env.ORCA_WORKTREE_ID,tabId:'t-7',leafId:'p-2'};
  const row = {kind:'terminal',worktreeId:terminal.worktreeId,paneKey:'t-7:p-2',orcaSessionId:session};
  const lookup = (detail,agents,truncated=false) => communicationSession({...env,ORCA_STRUCTURED_SESSION:'1'},async (_bin,args) => {
    const commands = args.slice(0,-3);
    if (commands[0] === 'terminal') {
      assert.deepEqual(commands,['terminal','show','--terminal',env.ORCA_TERMINAL_HANDLE]);
      return JSON.stringify({ok:true,result:detail});
    }
    assert.deepEqual(commands,['agent','list','--worktree','id:'+terminal.worktreeId]);
    return JSON.stringify({ok:true,result:{agents,truncated}});
  });
  assert.equal(await lookup({terminal},[{...row,paneKey:'other:leaf'},row]),session);
  await assert.rejects(lookup({...terminal,worktreeId:'foreign'},[row]));
  await assert.rejects(lookup({...terminal,leafId:null},[row]));
  for (const rows of [[],[row,{...row,orcaSessionId:other}],[{...row,kind:'chat'}],[{...row,worktreeId:'wrong'}],
    [{...row,paneKey:'t-7:p-3'}],[{...row,orcaSessionId:'invalid'}]]) await assert.rejects(lookup(terminal,rows));
  await assert.rejects(lookup(terminal,[row],true));
});

test('new client on an older controller resolves bare tasks only from the authenticated owner', async t => {
  const requests = [];
  const old = http.createServer((req, res) => {
    requests.push([req.method, req.url]);
    if (req.url.startsWith('/v1/thread-subject?')) {
      res.writeHead(404).end(JSON.stringify({code: 'not-found', error: '接口路径不存在'}));
    } else {
      assert.equal(req.url, '/v1/threads?session=' + session);
      res.end(JSON.stringify({threads: [{threadId: 'release-1', task: 'release-1', issue: null, repository}]}));
    }
  });
  old.listen(0, '127.0.0.1');
  await once(old, 'listening');
  t.after(() => new Promise(resolve => old.close(resolve)));
  const client = communicationClient('http://127.0.0.1:' + old.address().port, {token: 'a'.repeat(64), session});
  assert.equal((await client.resolveSubject({repository, task: 'release-1'})).threadId, 'release-1');
  await assert.rejects(client.resolveSubject({repository: 'other/demo', task: 'release-1'}), {code: 'thread-not-found'});
  await assert.rejects(client.resolveSubject({repository, task: 'different-task'}), {code: 'thread-not-found'});
  await assert.rejects(client.resolveSubject({repository, task: 'release-1', projectId: 'p', containerId: 'c', instanceId: 'i'}),
    {code: 'not-found'});
  assert.deepEqual(requests.map(([method]) => method), Array(7).fill('GET'));
});

test('CLI resolves a legacy task in its repository and selects the requested instance for the same issue', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-subjects-'));
  const state = path.join(home, 'registry.sqlite');
  let store;
  let server;
  t.after(async () => {
    await server?.close();
    store?.close();
    await rm(home, {recursive: true, force: true});
  });
  store = openProjectStore(state);
  store.put({state: 'active', profile: {repository, baseBranch: 'main'}});
  const {projectId} = store.projectIdentity(repository);
  store.putContainer({projectId, containerId: 'acceptance', name: 'checks', businessType: 'read-only'});
  const oldSession = '33333333-3333-4333-8333-333333333333';
  const oldThread = {repository, threadId: 'release-1', task: 'release-1', issue: null,
    sessionId: oldSession, boundAt: '2026-11-01T00:00:00Z', readSequence: 0};
  store.putCommunicationThread(oldThread);
  const service = communicationService(store);
  server = await listenCommunication(service, {port: 0});
  const env = {...process.env, XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: state, XIESHU_COMMUNICATION_API: server.url};
  const operator = grantAccess(store, {repository, role: 'operator', env, api: server.url});
  env.XIESHU_OPERATOR_CREDENTIAL = operator.file;
  const cli = (action, args, sessionId) => command(['bin/project.mjs', 'communication', action, repository, ...args],
    {...env, ORCA_AGENT_SESSION_ID: sessionId});
  const issue = ['--issue', '7'];
  const scoped = [...issue, '--project-id', projectId, '--container-id', 'acceptance', '--instance-id', 'run-7'];
  const main = await cli('bind', [...issue, '--session', session]);
  const checks = await cli('bind', [...scoped, '--session', other]);
  assert.equal(main.threadId, issueTaskId(repository, 7));
  assert.notEqual(checks.threadId, main.threadId);
  for (const [args, sessionId, text] of [[issue, session, 'delivery'], [scoped, other, 'acceptance']]) {
    await cli('grant', [...args, '--role', 'agent', '--session', sessionId]);
    await cli('message', [...args, '--operation-key', 'start', '--text', text], sessionId);
    const view = await cli('show', args, sessionId);
    assert.deepEqual(view.events.map(event => event.message.text), [text]);
    assert.equal(view.thread.sessionId, sessionId);
  }
  const aliases = [...issue, '--project-id', projectId, '--container', 'acceptance', '--instance', 'run-7'];
  assert.equal((await cli('read', aliases, other)).threadId, checks.threadId);

  const taskArgs = ['--task', oldThread.task];
  await cli('grant', [...taskArgs, '--role', 'agent', '--session', oldSession]);
  const hashed = communicationThreadId(repository, {task: oldThread.task});
  store.putCommunicationThread({...oldThread, ...hashed, sessionId: '44444444-4444-4444-8444-444444444444'});
  const question = service.message(oldThread.threadId, {operationKey: 'question', text: '请核对发布'},
    {role: 'user', entry: 'workbench'});
  const view = await cli('show', taskArgs, oldSession);
  assert.equal(view.thread.threadId, oldThread.threadId);
  assert.equal(view.events[0].message.text, '请核对发布');
  const reply = await cli('message', [...taskArgs, '--operation-key', 'reply', '--reply-to', String(question.sequence),
    '--text', '已核对'], oldSession);
  assert.equal(reply.threadId, oldThread.threadId);
  assert.equal(reply.message.replyTo, question.sequence);
  assert.equal(store.communicationEvents(hashed.threadId).length, 0);
  await assert.rejects(cli('show', scoped, session), /未获该仓库、事项或操作授权/);
});

test('trusted CLI bindings, principal-scoped API, installed native hooks, restart and explicit acknowledgement',async t => {
  const home = await mkdtemp(path.join(os.tmpdir(),'communication-native-'));
  const state = path.join(home,'registry.sqlite');
  const env = {...process.env,XIESHU_COMMUNICATION_HOME:home,XIESHU_PROJECT_STATE:state};
  delete env.ORCA_AGENT_SESSION_ID;
  delete env.ORCA_TERMINAL_HANDLE;
  delete env.ORCA_WORKTREE_ID;
  delete env.ORCA_STRUCTURED_SESSION;
  let db;
  let server;
  let ended;
  t.after(async () => {
    if (server) { server.kill(); await ended; }
    db?.close();
    await rm(home,{recursive:true,force:true});
  });
  db = openProjectStore(state);
  db.put({state:'active',profile:{repository}});
  db.put({state:'active',profile:{repository:'acme/unrelated'}});
  // 预置绑定与定稿确认记录，随后的 CLI 绑定幂等接续。
  db.putCommunicationThread({threadId: issueTaskId(repository, 7), repository, issue: 7, task: null,
    sessionId: session, boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0,
    finalization: {decisionId: 'launch', revision: 'a'.repeat(64), at: '2026-11-28T00:00:00.000Z'}});
  server = spawn(process.execPath,['bin/project.mjs','communication','serve','--port','0'],{env,stdio:['ignore','pipe','inherit']});
  ended = once(server,'exit');
  const ready = await Promise.race([once(server.stdout,'data'),ended.then(([code]) => {throw Error('serve 提前退出 ' + code);})]);
  const {url} = JSON.parse(ready[0]);
  env.XIESHU_COMMUNICATION_API = url;
  const cli = (args,native=env) => command(['bin/project.mjs','communication',...args],native);
  const grant = (role,extra=[]) => cli(['grant',repository,'--role',role,...extra]);
  env.XIESHU_OPERATOR_CREDENTIAL = (await grant('operator')).file;
  const {threadId:id} = await cli(['bind',repository,'--issue','7','--session',session]);
  const {threadId:b} = await cli(['bind',repository,'--task','second','--session',other]);
  const credential = async (role,extra,sessionId) => {
    const {file} = await grant(role,extra);
    const {token} = JSON.parse(await readFile(file));
    return {token,client:communicationClient(url,{token,session:sessionId})};
  };
  const {client:web,token:webToken} = await credential('workbench');
  const {client:agent,token} = await credential('agent',['--issue','7','--session',session],session);
  const {client:sibling} = await credential('agent',['--task','second','--session',other],other);
  const reader = (await credential('reader',['--issue','7'])).client;
  const source = (await credential('source',['--issue','7'])).client;
  const refused = (p,status=403) => assert.rejects(p,{status});
  const anonymous = communicationClient(url);
  await refused(anonymous.service(),401);
  await refused(anonymous.view(id),401);
  await refused(anonymous.bind({repository,task:'rogue',session}),401);
  assert.equal((await fetch(url+'/v1/threads/'+id,{headers:{'x-xieshu-role':'agent','x-xieshu-session':session}})).status,401);
  await refused(agent.bind({repository,issue:9,session}));
  await refused(web.bind({repository,issue:9,session}));
  await refused(web.threads({repository:'acme/unrelated'}));
  assert.deepEqual((await web.service()).repositories,[repository]);
  assert.equal((await web.service()).store,undefined);
  await refused(communicationClient(url,{token,session:other}).view(id));
  await refused(agent.view(b)); await refused(agent.events(b,0)); await refused(agent.confirmRead(b,0));
  await refused(sibling.answer(id,'request',{operationKey:'bad',answer:{text:'x'}},{entry:'main-agent'}));
  await refused(reader.view(b)); await refused(reader.message(id,{operationKey:'bad',text:'x'}));
  await refused(web.confirmRead(id,0)); await refused(source.request(id,{kind:'clarification',question:'x',operationKey:'x'}));
  // 必须是用户入口，普通来源凭据不携带审批授权。
  const approval = {decisionId:'missing',revision:'a'.repeat(64)};
  for (const denied of [agent,sibling,reader,source]) await refused(denied.approveInvestigation(id,approval));
  // Exercise the independent server directly with a valid machine credential.
  const raw = (path,method,headers,body) => new Promise((resolve,reject) => {
    const req = http.request(url + '/v1/' + path,{method,headers:{authorization:'Bearer ' + webToken,...headers}},res => {
      let text = ''; res.on('data',c => text += c);
      res.on('end',() => resolve([res.statusCode,JSON.parse(text).code]));
    });
    req.on('error',reject); req.end(body);
  });
  for (const [path,method,headers,body,status,code] of [
    ['service','GET',{Host:'elsewhere.invalid'},undefined,403,'host-rejected'],
    ['service','GET',{Origin:url},undefined,403,'origin-rejected'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'text/plain'},'{}',415,'json-required'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'application/json'},'{',400,'invalid-json'],
    ['threads/'+id+'/messages','POST',{'Content-Type':'application/json'},'x'.repeat(70_000),413,'body-too-large'],
    ['threads/'+id+'/events?after=-1','GET',{},undefined,400,'invalid-sequence'],
    ['threads?repository=acme%2Fdemo&extra=1','GET',{},undefined,400,'invalid-query'],
    ['threads?repository=acme%2Funrelated','GET',{},undefined,403,'scope-denied'],
    ['threads','POST',{'Content-Type':'application/json'},'{}',403,'scope-denied'],
    ['threads/'+id+'/investigation-approvals','GET',{},undefined,405,'method-not-allowed'],
    ['threads/'+id+'/investigation-approvals?extra=1','POST',{'Content-Type':'application/json'},JSON.stringify(approval),400,'invalid-query'],
    ['threads/'+id+'/investigation-approvals','POST',{'Content-Type':'application/json'},JSON.stringify({...approval,extra:1}),400,'unknown-field'],
    ['threads/'+id+'/investigation-approvals','POST',{'Content-Type':'application/json'},JSON.stringify(approval),409,'investigation-thread-mismatch'],
  ]) assert.deepEqual(await raw(path,method,headers,body),[status,code],path);
  const message = {operationKey:'1',text:'请核对'};
  const first = await web.message(id,message);
  const read = await cli(['read', repository, '--issue', '7'], {...env, ORCA_AGENT_SESSION_ID: session});
  assert.match(read.context, /请核对/);
  assert.deepEqual(Object.keys(read).sort(), ['channel', 'context', 'openRequests', 'pending', 'readSequence', 'threadId']);
  // An operator has its own machine credential and no native session. Viewing and cursor replay
  // use that credential; enumerating this repository never grants an agent read receipt.
  const operator = communicationClient(url,{token:JSON.parse(await readFile(env.XIESHU_OPERATOR_CREDENTIAL)).token});
  assert.deepEqual((await operator.threads({repository})).threads.map(t => t.threadId).sort(),[id,b].sort());
  assert.equal((await cli(['show',repository,'--issue','7'])).thread.readSequence,0);
  assert.equal((await cli(['show',repository,'--issue','7','--after','0'])).events[0].eventId,first.eventId);
  assert.deepEqual((await cli(['show',repository,'--issue','7','--after',String(first.sequence)])).events,[]);
  await refused(operator.confirmRead(id,first.sequence));
  await assert.rejects(cli(['ack',repository,'--issue','7','--sequence',String(first.sequence)]),/需要任务主会话/);
  const notice = await source.message(id,message);
  assert.notEqual(notice.eventId,first.eventId);
  assert.equal((await source.message(id,message)).eventId,notice.eventId);
  await refused(source.message(id,{...message,text:'改变'}),409);
  await agent.message(id,{operationKey:'reply',text:'已看到',replyTo:first.sequence});
  const ask = (client,id) => client.request(id,{kind:'choice',options:['A','B'],operationKey:'ask',question:'选哪一个？'});
  const q = await ask(agent,id);
  await ask(sibling,b);
  const body = {operationKey:'answer',answer:{option:'B'}};
  const answer = await web.answer(id,q.request.requestId,body);
  const {file} = await grant('agent',['--issue','7','--session',session]);
  assert.equal((await readFile(file,'utf8')).includes(token),true);
  await cli(['install-hooks',home]);
  const hooks = JSON.parse(await readFile(path.join(home,'.codex/hooks.json'))).hooks;
  const native = {...env,ORCA_AGENT_SESSION_ID:session};
  delete native.XIESHU_COMMUNICATION_API;
  delete native.XIESHU_OPERATOR_CREDENTIAL;
  const claudeHooks = JSON.parse(await readFile(path.join(home,'.claude/settings.json'))).hooks;
  assert.equal(hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(hooks.Interrupt[0].hooks[0].timeout, 3);
  assert.ok(claudeHooks.SessionEnd && claudeHooks.StopFailure);
  const runHook = async (event,payload={},installed=hooks) => {
    const script = installed[event][0].hooks[0].command;
    const child = spawn('sh',['-c',script],{cwd:home,env:native,stdio:['pipe','pipe','inherit']});
    let stdout=''; child.stdout.on('data',c => stdout+=c);
    const exit=once(child,'exit');
    child.stdin.end(JSON.stringify({session_id:'native-runtime',hook_event_name:event,...payload}));
    assert.equal((await exit)[0],0);
    return JSON.parse(stdout);
  };
  // Actual terminal runtime shape. Both the installed hook and acknowledgement command use the receipt join.
  delete native.ORCA_AGENT_SESSION_ID;
  native.ORCA_TERMINAL_HANDLE = 'term_fixture';
  native.ORCA_WORKTREE_ID = 'repo-id::' + home;
  native.ORCA_CLI_COMMAND = path.join(home,'fixture-orca');
  await writeFile(native.ORCA_CLI_COMMAND,`#!/usr/bin/env node
const args=process.argv.slice(2);
const worktreeId=process.env.ORCA_WORKTREE_ID;
let result;
if(args[0]==='terminal' && args[1]==='show' && args[3]===process.env.ORCA_TERMINAL_HANDLE)
  result={terminal:{worktreeId,tabId:'tab',leafId:'leaf'}};
else if(args[0]==='agent' && args[1]==='list' && args[3]==='id:'+worktreeId)
  result={agents:[{kind:'terminal',worktreeId,paneKey:'tab:leaf',orcaSessionId:'${session}'}]};
else process.exit(1);
console.log(JSON.stringify({ok:true,result}));
`,{mode:0o700});
  const stage = async () => (await web.view(id)).requests[0].stage;
  for (const installed of [hooks, claudeHooks]) {
    const start = await runHook('SessionStart', {}, installed);
    assert.match(start.hookSpecificOutput.additionalContext, /选择「B」/);
    assert.deepEqual(await runHook('UserPromptSubmit', {prompt:''}, installed), {});
    assert.equal(await stage(), 'saved');
  }
  const internal = {turn_id:'routine',prompt:'──── From: COORDINATOR (status) ────\n例行拼写复核'};
  const beforeResume = (await web.view(id)).events.length;
  const context = (await runHook('UserPromptSubmit',internal)).hookSpecificOutput.additionalContext;
  assert.match(context,/选择「B」/);
  assert.equal(await stage(),'saved');
  const stopRoutine = {turn_id:'routine',last_assistant_message:'拼写核对完成'};
  for (const installed of [hooks, claudeHooks]) {
    await runHook('SessionStart', {}, installed);
    const {reason} = await runHook('Stop', stopRoutine, installed);
    assert.equal(reason.split('选择「B」').length, 2);
    assert.equal(reason.match(new RegExp(`communication ack.*--sequence ${answer.sequence}\\b`, 'g')).length, 1);
    assert.match((await runHook('UserPromptSubmit', internal, installed)).hookSpecificOutput.additionalContext, /选择「B」/);
  }
  // 重放同一 Stop 仍提醒回读，既不增加不同指纹计数，也不把平台回执写进任务对话。
  assert.equal((await runHook('Stop',stopRoutine)).decision,'block');
  assert.equal((await web.view(id)).events.length,beforeResume);
  assert.equal(await stage(),'saved');
  await cli(['ack',repository,'--issue','7','--sequence',String(answer.sequence)],native);
  assert.equal(await stage(),'read');
  native.ORCA_AGENT_SESSION_ID = session;
  assert.deepEqual(await runHook('Stop'),{});
  await agent.message(id,{operationKey:'result',replyTo:answer.sequence,text:'结论'});
  assert.equal(await stage(),'result');
  assert.equal((await sibling.view(b)).requests[0].stage,'open');
  putSetting(db, 'interaction.operatorChannel', 'main-agent');
  assert.equal((await web.answer(id,q.request.requestId,body)).duplicate,true);
  assert.equal((await web.message(id,{operationKey:'after',text:'工作台留言'})).actor.entry,'workbench');
  await assert.rejects(web.approveInvestigation(id,approval),{status:409,code:'investigation-thread-mismatch'});
  const missingCheckout = {cwd: path.join(home, 'removed-checkout'), turn_id: 't1'};
  await runHook('UserPromptSubmit', {...missingCheckout, prompt: '普通消息'});
  await runHook('UserPromptSubmit', {...missingCheckout, prompt: '普通消息'});
  const stop = {turn_id:'t1',last_assistant_message:'已记录该消息'};
  await runHook('Stop',stop); await runHook('Stop',stop);
  const q2 = await agent.request(id,{kind:'choice',options:['C','D'],operationKey:'q2',question:'继续？'});
  await runHook('UserPromptSubmit',{turn_id:'t2',prompt:'C'});
  const saved = (await web.view(id)).requests.find(r => r.requestId === q2.request.requestId);
  assert.equal(saved.stage,'saved');
  assert.equal(saved.answer.option,'C');
  await cli(['ack',repository,'--issue','7','--sequence',String(saved.resolution.sequence)],native);
  await runHook('Stop',{turn_id:'t2',last_assistant_message:'按 C 处理'});
  const view = await web.view(id);
  assert.equal(view.requests.at(-1).stage,'result');
  assert.equal(view.events.filter(e=>e.message?.text==='普通消息').length,1);
  assert.equal(view.events.filter(e=>e.message?.text==='已记录该消息').length,1);
  assert.equal(view.events.at(-1).message.replyTo,saved.resolution.sequence);
  // A managed platform turn and its Stop must not become a user message or an answer to a prior turn.
  for (const prompt of ['──── From: WORKER (worker_done) ────\n投递反馈','=== TASK ===\n控制端派工',
    'You have 1 orchestration message. Run orca orchestration check to read it.',
    'You have 2 orchestration messages. Run orca orchestration check.']) {
    const before = (await web.view(id)).events.length;
    assert.deepEqual(await runHook('UserPromptSubmit',{prompt,turn_id:'platform'}),{});
    await runHook('Stop',{turn_id:'platform',last_assistant_message:'给协调者的回执'});
    assert.equal((await web.view(id)).events.length,before);
  }
  // Identical texts in distinct real turns survive, each retried prompt / Stop produces one pair.
  for (const turn of ['repeat-1','repeat-2',null,null]) {
    const identity = turn ? {turn_id:turn} : {session_id:'serial-native'};
    const before = (await web.view(id)).events.length;
    for (let i=0;i<2;i++) await runHook('UserPromptSubmit',{...identity,prompt:'同样的消息'});
    for (let i=0;i<2;i++) await runHook('Stop',{...identity,last_assistant_message:'同样的回复'});
    const newEvents = (await web.view(id)).events.slice(before);
    assert.deepEqual(newEvents.map(e=>e.message.text),['同样的消息','同样的回复']);
    assert.equal(newEvents[1].message.replyTo,newEvents[0].sequence);
  }
  const mail = '──── From: COORDINATOR (status) ────\n核对仓库简称';
  const submit = (runtime, turn, prompt) => runHook('UserPromptSubmit',{session_id:runtime,turn_id:turn,prompt});
  const stopTurn = (runtime, turn, text, extra={}) => runHook('Stop',{
    session_id:runtime,turn_id:turn,last_assistant_message:text,...extra,
  });
  for (const humanFirst of [true,false]) {
    for (const keyed of [true,false]) {
      const runtime = `interleave-${humanFirst}-${keyed}`;
      const h = keyed ? 'human' : undefined, m = keyed ? 'mail' : undefined;
      const before = (await web.view(id)).events.length;
      const prompts = [[h,'批准来源？'],[m,mail]];
      for (const [turn,prompt] of humanFirst ? prompts : prompts.toReversed()) await submit(runtime,turn,prompt);
      const received = (await web.view(id)).events.at(-1).sequence;
      const stops = [[h,'用户可见结论'],[m,'内部简称']];
      for (const [turn,text] of humanFirst ? stops : stops.toReversed()) {
        await stopTurn(runtime,turn,text);
        await stopTurn(runtime,turn,text);
      }
      if (!keyed) await agent.message(id,{operationKey:runtime,replyTo:received,text:'显式用户结论'});
      assert.deepEqual((await web.view(id)).events.slice(before).map(e => [e.message.text,e.message.replyTo]),[
        ['批准来源？',null],[keyed ? '用户可见结论' : '显式用户结论',received],
      ]);
    }
  }
  // 较晚解决的请求拥有自己的轮次，迟到的 Stop 只能关联较早的原提问。
  const runtime = 'late-native', start = (await web.view(id)).events.length;
  await submit(runtime,'older','较早的问题');
  const original = (await web.view(id)).events.at(-1).sequence;
  await agent.request(id,{kind:'choice',options:['甲','乙'],operationKey:'overlap-choice',question:'哪项？'});
  await submit(runtime,'newer','甲');
  const transcript = path.join(home,'overlap.jsonl');
  await writeFile(transcript,JSON.stringify({payload:{role:'assistant',content:[{type:'output_text',text:'其他轮次的回复'}]}}));
  await stopTurn(runtime,'older',undefined,{transcript_path:transcript});
  await stopTurn(runtime,'unknown','未知轮次');
  await stopTurn(runtime,'older','较早的结论');
  await stopTurn(runtime,'newer','选择结果');
  await stopTurn(runtime,'older','较早的结论');
  const late = (await web.view(id)).events.slice(start);
  assert.deepEqual(late.slice(3).map(e=>[e.message.text,e.message.replyTo]),[
    ['较早的结论',original],['选择结果',late[2].sequence],
  ]);
  // A recycled ID with different input cannot uniquely attribute a Stop, even after replay.
  const conflict = (await web.view(id)).events.length;
  await submit('conflict','same','用户提问');
  await submit('conflict','same',mail);
  await submit('conflict','same','用户提问');
  await stopTurn('conflict','same','无法分辨收件人');
  await stopTurn('conflict','same','无法分辨收件人');
  assert.deepEqual((await web.view(id)).events.slice(conflict).map(e=>e.message.text),['用户提问']);
  // 回读上一个反例中未归属的真人提问，后续转录用例只留下本轮输入。
  await agent.confirmRead(id, (await web.view(id)).thread.lastSequence);
  for (const session_id of ['resume','legacy-resume','reverse-resume']) {
    const transcript_path = path.join(home,session_id+'.jsonl');
    await writeFile(transcript_path,'');
    const fire = (event,body) => runHook(event,{session_id,transcript_path,...body},claudeHooks);
    const log = row => appendFile(transcript_path,JSON.stringify({sessionId:session_id,...row})+'\n');
    const userRow = (uuid,content) => log({type:'user',uuid,message:{role:'user',content}});
    const assistantRow = (uuid,parentUuid,text) => log({type:'assistant',uuid,parentUuid,
      message:{role:'assistant',content:[{type:'text',text}],stop_reason:'end_turn'}});
    const baseline = (await web.view(id)).events.length;
    const newUser = async () => {
      await fire('UserPromptSubmit',{prompt:'原批准来源？'});
      await userRow('asked','原批准来源？');
    };
    const newMail = async () => {
      await fire('UserPromptSubmit',{prompt:mail});
      await userRow('mail',mail);
    };
    if (session_id === 'reverse-resume') { await newMail(); await newUser(); }
    else { await newUser(); await newMail(); }
    const asked = (await web.view(id)).events.at(-1).sequence;
    await assistantRow('internal','mail','只给协调者');
    await fire('Stop',{last_assistant_message:'只给协调者'});
    await agent.message(id,{operationKey:session_id,replyTo:asked,text:'原会话已显式回复'});
    if (session_id === 'legacy-resume') {
      // 升级前真实收据的形状：提问有受理序号，后来的邮件被记为 stopped，尚无交错或转录辅助表记录。
      const journal = new DatabaseSync(file+'.turns.sqlite');
      try {
        journal.prepare('UPDATE native_turns SET stopped=1 WHERE native=? AND human=0').run(session_id);
        for (const table of ['native_overlapping_turns','native_prompt_boundaries']) {
          journal.prepare(`DELETE FROM ${table} WHERE turn IN (SELECT turn FROM native_turns WHERE native=?)`).run(session_id);
        }
      } finally { journal.close(); }
    }
    for (const round of [1,2]) {
      // 同文但各自独立。第一轮在提交 Hook 后写提问，第二轮在 Hook 前已落盘。
      const input = '新的同文提问', text = '同样的可见结论';
      if (round === 2) await userRow('h'+round,input);
      await fire('UserPromptSubmit',{prompt:input});
      await fire('UserPromptSubmit',{prompt:input});
      const received = (await web.view(id)).events.at(-1).sequence;
      await fire('Stop',{last_assistant_message:'只给协调者'});
      if (round === 1) await userRow('h'+round,input);
      await assistantRow('a'+round,'h'+round,text);
      await fire('Stop',{last_assistant_message:'只给协调者'});
      assert.equal((await web.view(id)).events.at(-1).sequence,received);
      for (let n=0;n<2;n++) await fire('Stop',{last_assistant_message:text});
      const result = (await web.view(id)).events.at(-1).message;
      assert.deepEqual([result.text,result.replyTo],[text,received]);
    }
    assert.deepEqual((await web.view(id)).events.slice(baseline).map(e=>e.message.text),
      ['原批准来源？','原会话已显式回复','新的同文提问','同样的可见结论','新的同文提问','同样的可见结论']);
  }
  db.put({state:'removed',profile:{repository}});
  await refused(agent.threads({session})); await refused(agent.view(id));
});

test('user communication hooks re-read working chat identity at SessionStart, PreInvocation and Stop', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-user-hook-'));
  const config = path.join(home, '.gemini', 'config');
  const tree = path.join(home, 'external-repo');
  await mkdir(config, {recursive: true});
  execFileSync('git', ['init', '-q', tree]);
  const statePath = path.join(home, 'registry.sqlite');
  const db = openProjectStore(statePath);
  db.put({state: 'active', profile: {repository}});
  const service = communicationService(db);
  const {threadId: agyThread} = service.bind({repository, issue: 7, session});
  const {threadId: claudeThread} = service.bind({repository, issue: 8, session: other});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  const fixture = structuredSessionFixture(home);
  const env = {...fixture.env, XIESHU_COMMUNICATION_HOME: home};
  for (const [id, threadId] of [[session, agyThread], [other, claudeThread]]) {
    grantAccess(db, {role: 'agent', session: id, repository, threadId, api: listening.url, env});
  }
  manageCommunicationHooks('install', undefined, {user: true, homeDir: home, statePath, env, agents: ['antigravity', 'claude']});
  const agyHooks = JSON.parse(await readFile(path.join(config, 'hooks.json')))['xieshu-communication'];
  const claudeHooks = JSON.parse(await readFile(path.join(home, '.claude', 'settings.json'))).hooks;
  await mkdir(path.join(tree, 'bin'));
  await symlink(fileURLToPath(new URL('../bin/communication-hook.mjs', import.meta.url)),
    path.join(tree, 'bin', 'communication-hook.mjs'));
  manageCommunicationHooks('install', tree, {agents: ['antigravity'], env});
  const repoHooks = JSON.parse(await readFile(path.join(tree, '.agents', 'hooks.json')))['xieshu-communication'];
  assert.deepEqual(await command(['-c', repoHooks.SessionStart[0].command], env, JSON.stringify({
    hookEventName: 'SessionStart', workspacePaths: [tree], conversationId: 'agy-native',
  }), {program: '/bin/sh', cwd: config}), {});
  const fire = (event, extra = {}) => command(['-c', agyHooks[event][0].command], env, JSON.stringify({
    hookEventName: event, workspacePaths: [home, tree], conversationId: 'agy-native', invocationNum: 0, ...extra,
  }), {program: '/bin/sh', cwd: config});
  const mail = (thread, operationKey, text) => service.message(thread, {operationKey, text}, {role: 'user', entry: 'main-agent'});
  mail(agyThread, 'agy-start', 'Antigravity 启动事项');
  mail(claudeThread, 'claude-start', 'Claude 启动事项');
  const agy = workingChat(tree, 'antigravity', session);
  const claude = workingChat(tree, 'claude', other);
  const irrelevant = [{...agy, worktreeId: 'folder:fixture'}, {...agy, hostId: 'remote'}];
  fixture.setAgents([agy, claude, ...irrelevant]);
  const otherTree = path.join(home, 'other-repo');
  execFileSync('git', ['init', '-q', otherTree]);
  assert.deepEqual(await fire('SessionStart', {workspacePaths: [tree, otherTree]}), {});
  const incompleteNested = path.join(tree, 'incomplete');
  await mkdir(path.join(incompleteNested, '.git'), {recursive: true});
  assert.deepEqual(await fire('SessionStart', {cwd: incompleteNested, workspacePaths: [tree, otherTree]}), {});
  const start = await fire('SessionStart');
  assert.match(JSON.stringify(start), /Antigravity 启动事项/);
  assert.doesNotMatch(JSON.stringify(start), /Claude 启动事项/);
  const claudeStart = await command(['-c', claudeHooks.SessionStart[0].hooks[0].command], env, JSON.stringify({
    hook_event_name: 'SessionStart', cwd: tree, workspacePaths: [otherTree, tree], session_id: 'claude-native',
  }), {program: '/bin/sh', cwd: config});
  assert.match(JSON.stringify(claudeStart), /Claude 启动事项/);
  assert.doesNotMatch(JSON.stringify(claudeStart), /Antigravity 启动事项/);

  mail(agyThread, 'agy-next', 'Antigravity 新事项');
  fixture.setAgents([{...agy, state: 'done'}, claude, ...irrelevant]);
  assert.deepEqual(await fire('PreInvocation', {cwd: tree, workspacePaths: [tree]}), {});
  fixture.setAgents([agy, claude, ...irrelevant]);
  assert.match(JSON.stringify(await fire('PreInvocation', {cwd: tree, workspacePaths: [tree]})), /Antigravity 新事项/);
  const stop = {terminationReason: 'NO_TOOL_CALL', cwd: home};
  fixture.setAgents([agy, {...agy, orcaSessionId: other}, claude, ...irrelevant]);
  assert.deepEqual(await fire('Stop', stop), {});
  fixture.setAgents([agy, claude, ...irrelevant]);
  assert.deepEqual(await fire('Stop', {...stop, cwd: path.join(tree, 'removed')}), {});
  const output = await fire('Stop', stop);
  assert.equal(output.decision, 'continue');
  assert.match(output.reason, /Antigravity 新事项/);

  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const view = await command([project, 'communication', 'show', repository, '--issue', '7'],
    {...env, INIT_CWD: tree, ORCA_SHARED_TOOL_PROCESS_PROVIDER: 'antigravity'}, undefined, {cwd: config});
  assert.equal(view.thread.threadId, agyThread);
  const top = await realpath(tree);
  assert.deepEqual(fixture.lookups(), Array(7).fill(top));
});

async function antigravityFixture(t, workbench, {observer} = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-antigravity-'));
  const db = openProjectStore(path.join(home, 'registry.sqlite'));
  db.put({state: 'active', profile: {repository}});
  putSetting(db, 'interaction.operatorChannel', workbench ? 'workbench' : 'main-agent');
  const service = communicationService(db, {observer});
  const {threadId} = service.bind({repository, issue: 7, session});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); db.close(); await rm(home, {recursive: true, force: true}); });
  const env = {HOME: home, PATH: process.env.PATH, XIESHU_COMMUNICATION_HOME: home, ORCA_AGENT_SESSION_ID: session};
  grantAccess(db, {role: 'agent', session, repository, threadId, api: listening.url, env});
  const client = communicationClient(listening.url, {session, token: machineCredential('agent', session, env).token});
  await command(['bin/project.mjs', 'communication', 'install-hooks', home], env);
  const hooks = JSON.parse(await readFile(path.join(home, '.agents/hooks.json')))['xieshu-communication'];
  const transcriptPath = path.join(home, 'transcript.jsonl');
  const step = row => appendFile(transcriptPath, JSON.stringify(row) + '\n');
  const prompt = '请核对本单进度';
  const fire = (event, extra = {}, extraEnv = {}) => command(['-c', hooks[event][0].command], {...env, ...extraEnv}, JSON.stringify({
    hookEventName: event, cwd: home, workspacePaths: [home], conversationId: 'native-probe',
    lastUserInput: prompt, transcriptPath, invocationNum: 0, initialNumSteps: 1, ...extra,
  }), {program: '/bin/sh', cwd: home});
  const userStep = (index, text) => step({type: 'USER_INPUT', step_index: index, source: 'USER_EXPLICIT',
    content: '<USER_REQUEST>\n' + text + '\n</USER_REQUEST>'});
  const assistantStep = (index, text) => step({type: 'PLANNER_RESPONSE', step_index: index, source: 'MODEL',
    status: 'DONE', content: text});
  return {home, db, service, threadId, client, prompt, fire, userStep, assistantStep};
}

test('Antigravity cross-instance resume keeps observer private hint when archiving a main-agent human turn', async t => {
  const resumedKeys = [];
  const checks = new Map();
  const observer = {
    resume(_thread, {operationKey}) {
      resumedKeys.push(operationKey);
      if (!checks.has(operationKey)) checks.set(operationKey, {id: 'obs-' + checks.size, state: 'checking'});
      return {observation: checks.get(operationKey)};
    },
  };
  const {fire, userStep} = await antigravityFixture(t, false, {observer});
  await userStep(0, '首轮');
  await fire('SessionStart', {}, {ORCA_AGENT_LAUNCH_TOKEN: 'launch-a'});
  await fire('PreInvocation', {lastUserInput: '首轮', initialNumSteps: 1}, {ORCA_AGENT_LAUNCH_TOKEN: 'launch-a'});
  assert.deepEqual(resumedKeys, []);

  await userStep(2, '恢复后继续核对');
  const resumed = await fire('PreInvocation', {lastUserInput: '恢复后继续核对', initialNumSteps: 3},
    {ORCA_AGENT_LAUNCH_TOKEN: 'launch-b'});
  assert.match(JSON.stringify(resumed), /\[xieshu:observer:private\] 工单恢复核对 obs-0/);
  assert.equal(checks.size, 1);
  assert.match(resumedKeys[0], /^resume-[a-f0-9]{64}$/);
  assert.ok(resumedKeys.every(key => key === resumedKeys[0]));

  await userStep(3, '同实例下一轮');
  const next = await fire('PreInvocation', {lastUserInput: '同实例下一轮', initialNumSteps: 4},
    {ORCA_AGENT_LAUNCH_TOKEN: 'launch-b'});
  assert.doesNotMatch(JSON.stringify(next), /\[xieshu:observer:private\]/);
  assert.equal(checks.size, 1);
});

test('Antigravity archives human input after startup and resumes after Stop', async t => {
  const {db, service, threadId, prompt, fire, userStep} = await antigravityFixture(t, true);
  db.putCommunicationThread({...service.binding(threadId), finalization: {decisionId: 'fixture'}});
  assert.equal(service.view(threadId).channel, 'parallel');
  service.message(threadId, {operationKey: 'workbench-start', text: '工作台未读事项'},
    {role: 'user', entry: 'workbench'});
  await userStep(0, prompt);
  assert.match(JSON.stringify(await fire('SessionStart')), /工作台未读事项/);
  assert.match(JSON.stringify(await fire('PreInvocation')), /请核对本单进度/);
  assert.equal(service.view(threadId).events.at(-1).message.text, prompt);
  assert.equal((await fire('Stop', {terminationReason: 'NO_TOOL_CALL'})).decision, 'continue');
  await userStep(1, '下一轮');
  assert.match(JSON.stringify(await fire('PreInvocation', {lastUserInput: '下一轮',
    initialNumSteps: 2})), /工作台未读事项/);
});

test('Antigravity 真实配置入口按回合核收沟通，内部回信不归档为真人输入', async t => {
  const {home, service, threadId, client, prompt, fire, userStep, assistantStep} = await antigravityFixture(t, false);
  const workspacePaths = ['repo', 'other-repo'].map(name => path.join(home, name));
  for (const directory of workspacePaths) execFileSync('git', ['init', '-q', directory]);
  service.message(threadId, {operationKey: 'earlier', text: '先前的未读留言'}, {role: 'user', entry: 'main-agent'});
  assert.match(JSON.stringify(await fire('SessionStart', {workspacePaths})), /先前的未读留言/);
  assert.deepEqual(await fire('PreInvocation'), {});
  await userStep(0, prompt);
  await fire('SessionStart');
  assert.match(JSON.stringify(await fire('PreInvocation', {workspacePaths})), /请核对本单进度/, '归档首条真人输入后摘要已变化');
  assert.deepEqual(await fire('PreInvocation', {invocationNum: 1}), {});
  const work = await fire('Stop', {terminationReason: 'NO_TOOL_CALL'});
  assert.equal(work.decision, 'continue');
  assert.equal(work.reason.match(/communication ack/g).length, 1);
  assert.equal(work.reason.split(prompt).length, 2);

  const reply = '已核对本单';
  await assistantStep(1, reply);
  await fire('Stop', {terminationReason: 'NO_TOOL_CALL'});
  const mail = '──── From: TEST (worker_done) ────\nSubject: 实验回执';
  await userStep(2, mail);
  await fire('PreInvocation', {lastUserInput: mail, initialNumSteps: 3});
  await assistantStep(3, '已处理内部回信');
  await fire('Stop', {lastUserInput: mail, terminationReason: 'NO_TOOL_CALL'});
  await userStep(4, prompt);
  await fire('PreInvocation', {initialNumSteps: 5});
  await fire('PreInvocation', {initialNumSteps: 5});
  await fire('Stop', {lastUserInput: mail, terminationReason: 'NO_TOOL_CALL'});
  const nextReply = '已核对新进度';
  await assistantStep(5, nextReply);
  await fire('Stop', {terminationReason: 'NO_TOOL_CALL'});
  const messages = (await client.view(threadId)).events.filter(event => event.type === 'message.recorded' && event.operationKey !== 'earlier');
  assert.deepEqual(messages.map(event => event.message.text), [prompt, reply, prompt, nextReply]);
  assert.equal(messages[1].message.replyTo, messages[0].sequence);
  assert.equal(messages[3].message.replyTo, messages[2].sequence);

  for (const [index, terminationReason, reason] of [[6, 'USER_CANCELED', 'interrupted'], [7, 'ERROR', 'api-error']]) {
    const text = '新待办 ' + index;
    await userStep(index, text);
    await fire('PreInvocation', {lastUserInput: text, initialNumSteps: index + 1});
    const ending = {lastUserInput: text, terminationReason};
    await fire('Stop', ending);
    await fire('Stop', ending);
    const stops = (await client.view(threadId)).events.filter(event => event.stoppage?.reason === reason);
    assert.equal(stops.length, 1);
    await client.confirmRead(threadId, stops[0].sequence);
    await client.message(threadId, {operationKey: 'handled-' + index, text: '上轮事项已办理',
      replyTo: stops[0].stoppage.pending[0].sequence});
  }
});

test('command receipts replay normalized HTTP writes and serialize answers from independent servers', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'command-receipts-'));
  const filename = path.join(home, 'registry.sqlite');
  const env = {...process.env, XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: filename};
  const store = openProjectStore(filename);
  const db = new DatabaseSync(filename, {readOnly: true});
  let server;
  let second;
  let exited;
  t.after(async () => {
    if (second) { second.kill(); await exited; }
    await server?.close();
    db.close();
    store.close();
    await rm(home, {recursive: true, force: true});
  });
  store.put({state: 'active', profile: {repository}});
  const service = communicationService(store);
  const thread = service.bind({repository, issue: 7, session});
  const {threadId} = thread;
  server = await listenCommunication(service, {port: 0});
  const client = (role, directory, url = server.url) => {
    const access = {...env, XIESHU_COMMUNICATION_HOME: path.join(home, directory)};
    grantAccess(store, {role, repository, threadId, session: role === 'agent' ? session : undefined, api: url, env: access});
    const {token} = machineCredential(role, session, access);
    return communicationClient(url, {token, session: role === 'agent' ? session : undefined});
  };
  const user = client('workbench', 'user');
  const agent = client('agent', 'agent');
  const message = {operationKey: 'same-key', text: '内容'};
  const first = await user.message(threadId, message);
  const mismatch = {status: 409, code: 'idempotency-payload-mismatch'};
  await assert.rejects(user.message(threadId, {...message, text: '改动'}), mismatch);
  const changes = () => db.prepare('SELECT count(*) AS n FROM change_stream WHERE thread_id=?').get(threadId).n;
  const initialCount = changes();
  assert.deepEqual(await user.message(threadId, {...message, text: '  内容  '}), {...first, duplicate: true});
  assert.equal(changes(), initialCount);
  assert.equal(store.communicationEvents(threadId).length, 1);
  const saved = db.prepare('SELECT payload_digest, receipt_json FROM command_receipts WHERE scope_key=? AND operation_key=?')
    .get(threadId, message.operationKey);
  assert.match(saved.payload_digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(saved.receipt_json), first);

  const ask = {operationKey: 'request', kind: 'choice', question: '选择一项', options: ['甲', '乙']};
  const asked = await agent.request(threadId, ask);
  await assert.rejects(agent.message(threadId, {operationKey: ask.operationKey, text: '另一命令'}), mismatch);
  second = spawn(process.execPath, ['bin/project.mjs', 'communication', 'serve', '--port', '0'],
    {env, stdio: ['ignore', 'pipe', 'inherit']});
  exited = once(second, 'exit');
  const [ready] = await Promise.race([once(second.stdout, 'data'), exited.then(([code]) => { throw Error('serve 提前退出 ' + code); })]);
  const otherUser = client('agent', 'second-agent', JSON.parse(ready).url);
  const compete = (sender, option) => sender.answer(threadId, asked.request.requestId,
    {operationKey: 'answer', answer: {option}}, sender === otherUser ? {entry: 'main-agent'} : undefined);
  const attempts = await Promise.allSettled([compete(user, '甲'), compete(otherUser, '乙')]);
  const successes = attempts.filter(a => a.status === 'fulfilled');
  const failures = attempts.filter(a => a.status === 'rejected');
  assert.equal(successes.length, 1);
  const winner = successes[0].value;
  const webWon = winner.actor.entry === 'workbench';
  assert.deepEqual(await compete(webWon ? user : otherUser, webWon ? '甲' : '乙'), {...winner, duplicate: true});
  assert.deepEqual((await otherUser.events(threadId)).openRequests, []);
  assert.equal((await user.view(threadId)).requests[0].state, 'resolved');
  assert.deepEqual(failures.map(({reason}) => [reason.status, reason.code]), [[409, 'request-not-open']]);
  assert.deepEqual(store.communicationEvents(threadId).filter(e => e.type === 'input.resolved').map(e => e.eventId),
    [successes[0].value.eventId]);

  const draft = {repository, issue: 7, expectedVersion: null, operationKey: 'draft-1', draft: {title: '草稿', goal: '验收'}};
  const submitted = await agent.submitDraft(draft);
  assert.equal(submitted.draft.version, 1);
  const count = changes();
  await assert.rejects(agent.submitDraft({...draft, operationKey: 'draft-stale'}), {status: 409, code: 'draft-version-changed'});
  assert.deepEqual(await agent.submitDraft(draft), {...submitted, duplicate: true});
  assert.equal(changes(), count);
});

async function workbenchControlFixture(t, { request, now } = {}) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'workbench-control-writes-'));
  const filename = path.join(home, 'registry.sqlite');
  const env = {...process.env, XIESHU_COMMUNICATION_HOME: home, XIESHU_PROJECT_STATE: filename};
  const store = openProjectStore(filename);
  const db = new DatabaseSync(filename);
  let server;
  t.after(async () => {
    await server?.close();
    db.close();
    store.close();
    await rm(home, {recursive: true, force: true});
  });
  store.put({state: 'active', profile: {repository}});
  store.put({state: 'active', profile: {repository: 'other/repo'}});
  const service = communicationService(store);
  server = await listenCommunication(service, {port: 0, workbenchCommands: workbenchCommands(store, {request, now})});
  const credential = (role, repo, directory, options = {}) => {
    const accessEnv = {...env, XIESHU_COMMUNICATION_HOME: path.join(home, directory)};
    grantAccess(store, {role, repository: repo, api: server.url, env: accessEnv, ...options});
    return machineCredential(role, options.session ?? options.threadId, accessEnv).token;
  };
  async function post(token, route, body, headers = {}) {
    const response = await fetch(server.url + '/v1/' + route, {
      method: 'POST', headers: {authorization: 'Bearer ' + token, 'content-type': 'application/json', ...headers},
      body: JSON.stringify(body),
    });
    return {status: response.status, body: await response.json()};
  }
  async function get(token, route, query, headers = {}) {
    const response = await fetch(server.url + '/v1/' + route + '?' + new URLSearchParams(query), {
      headers: {authorization: 'Bearer ' + token, ...headers},
    });
    return {status: response.status, body: await response.json()};
  }
  return {home, env, store, db, service, server, credential, post, get};
}

const configContainerId = 'single-pr-default';

function seedConfigurationContainer(store) {
  return store.save({state: 'active', profile: {repository, baseBranch: 'main',
    workflow: 'ci.yml', job: 'checks', allowedPaths: ['src']}}).projectId;
}

test('configuration HTTP reads shadow state and rejects all writes before authority moves', async t => {
  const {store, db, credential, get, post} = await workbenchControlFixture(t);
  db.prepare('DELETE FROM config_migrations WHERE migration_key = ?').run(containerConfigMigrationKey);
  const full = credential('workbench', repository, 'full');
  credential('workbench', 'global', 'full');
  const projectId = seedConfigurationContainer(store);
  const cases = [
    ['global', {}, {'orca.worktreeDisplayName': false}, 'orca.worktreeDisplayName'],
    ['project', {repository}, {'clarification.enabled': true}, 'clarification.enabled'],
    ['container', {repository, containerId: configContainerId}, {'candidates.dualCandidate': true}, 'candidates.dualCandidate'],
  ];
  const counts = () => ['global_config', 'project_config', 'container_config_overrides', 'change_stream', 'command_receipts']
    .map(table => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n);
  for (const phase of ['legacy', 'shadow']) {
    if (phase === 'shadow') {
      store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase});
      store.putProjectConfig(projectId, {set: {'review.dispatchEnabled': false}}, {expectedRevision: 0});
    }
    const before = counts();
    for (const [scope, target, set, path] of cases) {
      const route = 'config/' + scope;
      const {status, body} = await get(full, route, target);
      assert.equal(status, 200, JSON.stringify(body));
      assert.equal(body.scope, scope);
      assert.equal(body.authorityPhase, phase);
      assert.equal(body.writable, false);
      for (const key of ['declared', 'overrides', 'effective', 'source', 'revision', 'effectiveRevision', 'mandatoryNodes']) {
        assert.ok(Object.hasOwn(body, key), scope + ' response missing ' + key);
      }
      if (scope !== 'global' && phase === 'shadow') assert.equal(body.effective.review.dispatchEnabled, false);
      if (scope === 'container') {
        assert.equal(body.businessType, 'single-pr');
        assert.equal(body.projectId, projectId);
        assert.equal(body.containerId, configContainerId);
        assert.ok(body.mandatoryNodes.includes('path-policy'));
      }
      for (const [action, patch] of [['set', {set}], ['unset', {unset: [path]}]]) {
        const result = await post(full, route, {...target, operationKey: phase + '-' + scope + '-' + action,
          expectedRevision: body.revision, ...patch});
        assert.deepEqual([result.status, result.body.code], [409, 'config-authority-legacy']);
      }
    }
    assert.deepEqual(counts(), before);
  }
});

test('configuration HTTP checks scopes and atomically applies optimistic idempotent patches', async t => {
  const {store, db, server, credential, get, post} = await workbenchControlFixture(t);
  const limited = credential('workbench', repository, 'limited');
  const full = credential('operator', repository, 'full');
  credential('operator', 'other/repo', 'full');
  const projectId = seedConfigurationContainer(store);
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  const global = {operationKey: 'global-1', expectedRevision: 0, set: {'orca.worktreeDisplayName': false}};
  assert.equal((await get(limited, 'config/global', {})).status, 403);
  assert.equal((await post(limited, 'config/global', global)).status, 403);
  assert.equal((await post(limited, 'config/global', {...global, repository})).status, 400);
  assert.equal((await post(full, 'config/global', global)).status, 403);
  assert.equal(credential('operator', 'global', 'full'), full);
  const globalOnly = credential('operator', 'global', 'global-only');
  assert.equal((await get(globalOnly, 'config/global', {})).status, 200);
  assert.equal((await get(globalOnly, 'config/project', {repository})).status, 403);
  assert.equal((await get(limited, 'config/project', {repository: 'other/repo'})).status, 403);
  assert.equal((await post(limited, 'config/container', {...global, repository: 'other/repo',
    containerId: configContainerId})).status, 403);
  const extra = await post(full, 'config/global', {...global, extra: true});
  assert.deepEqual([extra.status, extra.body.code], [400, 'unknown-field']);
  const unknownQuery = await get(full, 'config/global', {extra: 'true'});
  assert.deepEqual([unknownQuery.status, unknownQuery.body.code], [400, 'invalid-query']);
  const origin = await post(full, 'config/global', global, {Origin: server.url});
  assert.deepEqual([origin.status, origin.body.code], [403, 'origin-rejected']);
  const streamCount = () => db.prepare('SELECT count(*) AS n FROM change_stream').get().n;
  const first = await post(full, 'config/global', global);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.authorityPhase, 'cutover-frozen');
  assert.equal(first.body.writable, true);
  assert.equal(first.body.revision, 1);
  assert.equal(first.body.effective.orca.worktreeDisplayName, false);
  const afterFirst = streamCount();
  const same = await post(full, 'config/global', {...global, operationKey: 'global-noop', expectedRevision: 1});
  assert.equal(same.status, 200);
  assert.equal(same.body.revision, 1);
  assert.equal(same.body.effectiveRevision, first.body.effectiveRevision);
  assert.equal(streamCount(), afterFirst);
  const clear = await post(full, 'config/global', {operationKey: 'global-2', expectedRevision: 1,
    unset: ['orca.worktreeDisplayName']});
  assert.equal(clear.status, 200);
  assert.equal(clear.body.revision, 2);
  assert.equal(clear.body.effective.orca.worktreeDisplayName, true);
  assert.equal(db.prepare("SELECT config_json FROM global_config WHERE scope_key='global'").get().config_json, '{}');
  const afterClear = streamCount();
  assert.deepEqual(await post(full, 'config/global', global), first);
  const mismatch = await post(full, 'config/global', {...global, expectedRevision: 2});
  assert.deepEqual([mismatch.status, mismatch.body.code], [409, 'idempotency-payload-mismatch']);
  const stale = await post(full, 'config/global', {...global, operationKey: 'global-stale'});
  assert.deepEqual([stale.status, stale.body.code, stale.body.revision], [409, 'revision-conflict', 2]);
  assert.equal(streamCount(), afterClear);

  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'retired'});
  const target = {repository, containerId: configContainerId};
  const beforeInheritance = await get(limited, 'config/container', target);
  assert.equal(beforeInheritance.status, 200);
  const project = await post(limited, 'config/project', {operationKey: 'project-1', repository,
    expectedRevision: 0, set: {'review.dispatchEnabled': false}});
  assert.equal(project.status, 200, JSON.stringify(project.body));
  assert.equal(project.body.authorityPhase, 'retired');
  const inherited = await get(limited, 'config/container', target);
  assert.equal(inherited.body.effective.review.dispatchEnabled, false);
  assert.equal(inherited.body.source['review.dispatchEnabled'], 'project');
  assert.equal(inherited.body.revision, beforeInheritance.body.revision);
  assert.notEqual(inherited.body.effectiveRevision, beforeInheritance.body.effectiveRevision);
  const override = await post(limited, 'config/container', {...target, operationKey: 'container-1',
    expectedRevision: 0, set: {'review.dispatchEnabled': true, guardFloor: {allow: ['src/a']}}});
  assert.equal(override.status, 200, JSON.stringify(override.body));
  assert.equal(override.body.effective.review.dispatchEnabled, true);
  assert.equal(override.body.source['review.dispatchEnabled'], 'container');
  assert.deepEqual(override.body.effectivePathFloor.allow, ['src/a']);

  const incompatible = {...store.get(repository), pathAllowlist: {enabled: true, paths: ['src/b']}};
  assert.throws(() => store.save(incompatible), {code: 'config-child-conflict'});
  // Reproduce a conflicting path policy left by a writer that did not validate children.
  db.prepare('UPDATE projects SET data=? WHERE repository=?').run(JSON.stringify(incompatible), repository);
  const beforeConflict = streamCount();
  const receipts = db.prepare('SELECT count(*) AS n FROM command_receipts');
  const beforeReceipts = receipts.get().n;
  const conflict = await post(limited, 'config/project', {operationKey: 'project-conflict', repository,
    expectedRevision: 1, set: {'clarification.enabled': true}});
  assert.deepEqual([conflict.status, conflict.body.code], [422, 'config-child-conflict']);
  assert.deepEqual(conflict.body.conflicts.map(child => child.containerId), [configContainerId]);
  assert.equal(store.projectConfig(projectId).revision, 1);
  assert.equal(streamCount(), beforeConflict);
  assert.equal(receipts.get().n, beforeReceipts);
  const independent = await post(globalOnly, 'config/global', {
    operationKey: 'global-independent', expectedRevision: 2, set: {'orca.worktreeDisplayName': false},
  });
  assert.equal(independent.status, 200);
  assert.equal(independent.body.revision, 3);
  assert.equal(independent.body.effective.orca.worktreeDisplayName, false);
  assert.ok(!('conflicts' in independent.body));
  assert.equal(store.projectConfig(projectId).revision, 1);

  const scope = {projectId, containerId: configContainerId};
  const {generation} = store.beginContainerDrain(scope);
  const {blockers, tombstone} = store.completeContainerTombstone(scope, generation);
  assert.deepEqual(blockers, []);
  store.completeLifecycleTombstone(tombstone.tombstoneId);
  assert.equal((await get(limited, 'config/container', target)).status, 404);
  assert.deepEqual((await get(limited, 'config/project', {repository})).body.containers, []);
  const afterRetirement = await post(limited, 'config/project', {
    operationKey: 'project-after-tombstone', repository, expectedRevision: 1, set: {'clarification.enabled': true},
  });
  assert.equal(afterRetirement.status, 200, JSON.stringify(afterRetirement.body));
  assert.equal(afterRetirement.body.revision, 2);
  assert.deepEqual(store.containerConfigOverride(projectId, configContainerId).document.guardFloor.allow, ['src/a']);
});

test('retired workbench routes reject reads and writes without issuing receipts or events', async t => {
  const {db, credential, get, post} = await workbenchControlFixture(t);
  const token = credential('workbench', repository, 'allowed');
  const counts = () => ['change_stream', 'command_receipts']
    .map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  const before = counts();
  for (const [route, body] of [
    ['flow-plugins/state', {id: 'issue-revision-admission', enabled: true, repository, operationKey: 'retired-state'}],
    ['flow-plugins/configure', {id: 'issue-review', repository, model: 'sonnet', operationKey: 'retired-configure'}],
  ]) {
    assert.deepEqual([(await get(token, route, {})).status,
      (await post(token, route, body)).status], [404, 404], route);
  }
  assert.deepEqual(counts(), before);
});

test('project pause enforces repository grants and records idempotent changes', async t => {
  const {home, env, store, db, server, credential, post} = await workbenchControlFixture(t);
  const authorized = credential('workbench', repository, 'allowed');
  const otherRepo = credential('workbench', 'other/repo', 'other');
  const count = () => db.prepare('SELECT count(*) AS n FROM change_stream').get().n;
  const start = count();
  const pause = {repository, operationKey: 'pause-project'};
  const firstPause = await post(authorized, 'projects/pause', pause);
  assert.equal(firstPause.status, 200);
  assert.equal(firstPause.body.state, 'paused');
  assert.equal(store.get(repository).state, 'paused');
  assert.deepEqual(await post(authorized, 'projects/pause', pause), firstPause);
  assert.equal(count(), start + 1);
  assert.equal((await post(otherRepo, 'projects/pause', {repository})).status, 403);
  assert.equal((await post(authorized, 'projects/pause', {repository: 'ungranted/repo'})).status, 403);
  const readerEnv = {...env, XIESHU_COMMUNICATION_HOME: path.join(home, 'reader')};
  grantAccess(store, {role: 'reader', repository, api: server.url, env: readerEnv});
  assert.equal((await post(machineCredential('reader', undefined, readerEnv).token, 'projects/pause', {repository})).status, 403);
  credential('workbench', 'other/repo', 'allowed');
  const pauseConflict = await post(authorized, 'projects/pause', {repository: 'other/repo', operationKey: 'pause-project'});
  assert.equal(pauseConflict.status, 409);
  assert.equal(pauseConflict.body.code, 'idempotency-payload-mismatch');
  db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts
    BEGIN SELECT RAISE(ABORT, 'fixture: receipt write failed'); END`);
  assert.equal((await post(authorized, 'projects/pause', {repository: 'other/repo', operationKey: 'rollback'})).status, 500);
  assert.equal(store.get('other/repo').state, 'active');
  assert.equal(count(), start + 1);

  const stream = await fetch(server.url + '/v1/events?afterSeq=' + start + '&repository=' + encodeURIComponent(repository), {
    headers: {authorization: 'Bearer ' + authorized}, signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 200);
  let frames = '';
  for await (const chunk of stream.body) {
    frames += Buffer.from(chunk).toString();
    if (frames.includes('"state":"paused"') && frames.endsWith('\n\n')) break;
  }
  const changes = frames.split('\n').filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)));
  assert.deepEqual(changes.map(change => change.entityKind), ['project']);
});

test('path allowlist writes atomically with receipts and ordered SSE changes', async t => {
  const {store, db, server, credential, post} = await workbenchControlFixture(t);
  const workbench = credential('workbench', repository, 'allowed');
  const operator = credential('operator', repository, 'operator');
  const highWater = () => db.prepare('SELECT max(change_seq) AS seq FROM change_stream').get().seq;
  const start = highWater();
  const route = 'projects/path-allowlist';
  const paths = {repository, enabled: true, paths: 'test/demo.mjs\nREADME.md\nREADME.md', operationKey: 'allowlist'};
  const receipt = await post(workbench, route, paths);
  assert.equal(receipt.status, 200);
  assert.deepEqual(receipt.body.pathAllowlist, {enabled: true, paths: ['README.md', 'test/demo.mjs']});
  assert.deepEqual(store.get(repository).pathAllowlist, receipt.body.pathAllowlist);

  // Both actors may use the same operation key in their own scope.
  const disabled = await post(operator, route, {...paths, enabled: false, paths: ''});
  assert.equal(disabled.status, 200);
  assert.deepEqual(disabled.body.pathAllowlist, {enabled: false, paths: []});
  assert.deepEqual(await post(workbench, route, {...paths, repository: repository.toUpperCase()}), receipt);
  const conflict = await post(workbench, route, {...paths, paths: '../outside'});
  assert.deepEqual([conflict.status, conflict.body.code], [409, 'idempotency-payload-mismatch']);

  db.exec(`CREATE TRIGGER reject_receipt BEFORE INSERT ON command_receipts
    BEGIN SELECT RAISE(ABORT, 'fixture: receipt write failed'); END`);
  assert.equal((await post(workbench, route, {...paths, operationKey: 'rollback'})).status, 500);
  assert.deepEqual(store.get(repository).pathAllowlist, disabled.body.pathAllowlist);
  assert.equal(highWater(), start + 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM command_receipts WHERE scope_key='workbench-commands'").get().n, 2);

  const query = new URLSearchParams({repository, afterSeq: start});
  const stream = await fetch(server.url + '/v1/events?' + query, {
    headers: {authorization: 'Bearer ' + workbench}, signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 200);
  const changes = [];
  let pending = '';
  for await (const chunk of stream.body) {
    pending += Buffer.from(chunk).toString();
    const frames = pending.split('\n\n');
    pending = frames.pop();
    for (const frame of frames) {
      const [id, event, data] = frame.split('\n');
      if (event !== 'event: change') continue;
      const change = JSON.parse(data.slice(6));
      assert.equal(id, 'id: ' + change.changeSeq);
      changes.push([change.changeSeq, change.entityKind, change.repository]);
    }
    if (changes.length >= 2) break;
  }
  assert.deepEqual(changes, [
    [start + 1, 'project', repository],
    [start + 2, 'project', repository],
  ]);
});

test('path allowlist uses one SQLite transaction without savepoints', async t => {
  const {credential, post} = await workbenchControlFixture(t);
  const token = credential('workbench', repository, 'allowed');
  const statements = [];
  const exec = DatabaseSync.prototype.exec;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    statements.push(sql);
    return exec.call(this, sql);
  });

  const payload = {repository, enabled: true, paths: 'README.md'};
  const keyed = {...payload, operationKey: 'path-allowlist'};
  for (const body of [payload, keyed, keyed]) {
    statements.length = 0;
    const response = await post(token, 'projects/path-allowlist', body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(statements, ['BEGIN IMMEDIATE', 'COMMIT']);
  }
});

test('path allowlist rejects unauthorized and invalid HTTP requests', async t => {
  const {store, credential, post} = await workbenchControlFixture(t);
  const workbench = credential('workbench', repository, 'allowed');
  const operator = credential('operator', repository, 'operator');
  const issue = 326;
  const {threadId} = communicationThreadId(repository, {issue});
  const denied = [
    [credential('agent', repository, 'agent', {issue, threadId, session}), {'x-xieshu-session': session}],
    [credential('reader', repository, 'reader')],
    [credential('source', repository, 'source')],
    [credential('controller', repository, 'controller', {issue, threadId})],
    [credential('workbench', 'other/repo', 'other')],
    [workbench, {'x-xieshu-entry': 'main-agent'}],
    [operator, {'x-xieshu-entry': ''}],
  ];
  const route = 'projects/path-allowlist';
  const paths = {repository, enabled: true, paths: 'README.md', operationKey: 'invalid-allowlist'};
  for (const [token, headers] of denied) {
    const response = await post(token, route, paths, headers);
    assert.deepEqual([response.status, response.body.code], [403, 'scope-denied']);
  }
  assert.equal((await post(workbench, route, {...paths, repository: 'unknown/repo'})).status, 403);
  for (const invalid of [{repository: undefined}, {repository: 'bad'}, {operationKey: false}, {confirmed: true},
    {enabled: 'on'}, {paths: ['README.md']}, {paths: undefined}]) {
    assert.equal((await post(workbench, route, {...paths, ...invalid})).status, 400);
  }
  for (const invalid of ['../outside', '  \n']) {
    const response = await post(workbench, route, {...paths, paths: invalid});
    assert.deepEqual([response.status, response.body.code], [422, 'invalid-path-allowlist']);
  }
  store.put({state: 'installing', profile: {repository}});
  assert.equal((await post(workbench, route, paths)).status, 422);
  assert.equal(store.get(repository).pathAllowlist, undefined);
});

test('removed projects deny workbench writes and receipt replay', async t => {
  const {store, credential, post} = await workbenchControlFixture(t);
  const token = credential('workbench', repository, 'allowed');
  const pause = {repository, operationKey: 'pause'};
  const allowlist = {repository, enabled: true, paths: 'README.md', operationKey: 'allowlist'};
  assert.equal((await post(token, 'projects/pause', pause)).status, 200);
  assert.equal((await post(token, 'projects/path-allowlist', allowlist)).status, 200);

  store.put({state: 'removed', profile: {repository}});
  for (const [route, body] of [
    ['projects/pause', pause],
    ['projects/pause', {...pause, operationKey: 'new-pause'}],
    ['projects/path-allowlist', allowlist],
    ['projects/path-allowlist', {...allowlist, operationKey: 'new-allowlist'}],
  ]) {
    const response = await post(token, route, body);
    assert.deepEqual([response.status, response.body.code], [403, 'scope-denied']);
  }
  assert.equal(store.get(repository).state, 'removed');
});

test('configuration HTTP rolls back Git Hook demand during an uninstall lease', async t => {
  const {store, db, credential, post} = await workbenchControlFixture(t);
  const full = credential('operator', repository, 'full');
  const projectId = seedConfigurationContainer(store);
  const set = {'gitHooks.installationRequested': false};
  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'cutover-frozen'});
  store.putProjectConfig(projectId, {set}, {expectedRevision: 0});
  store.putContainerConfigOverride(projectId, configContainerId, {set}, {expectedRevision: 0});
  const {leaseId} = store.acquireInjectionLease({repository, intent: 'uninstall'});
  assert.ok(leaseId);
  const counts = () => ['change_stream', 'command_receipts']
    .map(table => db.prepare('SELECT count(*) AS n FROM ' + table).get().n);
  const before = counts();
  const project = {repository, expectedRevision: 1};
  const container = {...project, containerId: configContainerId};
  const enable = {set: {'gitHooks.installationRequested': true}};
  const unset = {unset: ['gitHooks']};
  const requests = [
    ['project', {...project, ...enable, operationKey: 'project-set'}],
    ['project', {...project, ...unset, operationKey: 'project-unset'}],
    ['container', {...container, ...enable, operationKey: 'container-set'}],
  ];
  for (const [scope, body] of requests) {
    const conflict = await post(full, 'config/' + scope, body);
    assert.deepEqual([conflict.status, conflict.body.code], [409, 'uninstall-active']);
  }
  assert.deepEqual(counts(), before);
  store.releaseInjectionLease(leaseId);
  const unblocked = await post(full, 'config/project', requests[1][1]);
  assert.equal(unblocked.status, 200);
  assert.equal(unblocked.body.effective.gitHooks.installationRequested, true);

  store.putConfigMigration({migrationKey: containerConfigMigrationKey, phase: 'retired'});
  const retired = store.acquireInjectionLease({repository, intent: 'uninstall'});
  const inherited = await post(full, 'config/container', {...container, ...unset, operationKey: 'container-unset'});
  assert.deepEqual([inherited.status, inherited.body.code], [409, 'uninstall-active']);
  assert.equal(store.containerConfigOverride(projectId, configContainerId).revision, 1);
  const safe = await post(full, 'config/project', {...project, expectedRevision: 2, set, operationKey: 'project-disable'});
  assert.equal(safe.status, 200);
  store.releaseInjectionLease(retired.leaseId);
});

test('AC1–AC3: thread view and events project availableActions and capabilityLabels by capability, waiting kind and caller grant', async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'communication-available-actions-'));
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  const service = communicationService(store);
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => {
    await listening.close();
    store.close();
    await rm(home, {recursive: true, force: true});
  });

  const profile = {repository, baseBranch: 'main', containers: {acceptance: {}}, workflow: 'ci.yml', job: 'checks', allowedPaths: ['src/a']};
  const {projectId} = store.put({state: 'active', profile, repositoryId: 9, onboardPlan: 'plan'});
  store.putContainer({projectId, containerId: 'standalone-task', name: 'standalone', businessType: 'standalone-task', config: {}});

  const third = '33333333-3333-4333-8333-333333333333';
  const singlePr = service.bind({repository, issue: 7, session});
  const acceptanceSubject = communicationThreadId(repository, {
    issue: 8, projectId, containerId: 'acceptance', instanceId: 'issue:8',
  });
  store.putCommunicationThread({...acceptanceSubject, sessionId: other, boundAt: new Date().toISOString(), readSequence: 0});
  const acceptance = store.communicationThread(acceptanceSubject.threadId);
  const standalone = service.bind({
    repository, task: 'local-1', projectId, containerId: 'standalone-task', instanceId: 'task:local-1', session: third,
  });

  const sha = 'a'.repeat(40);
  const setWait = (thread, delivery) => {
    const runId = 'v2-' + thread.threadId;
    store.putCommunicationThread({...store.communicationThread(thread.threadId), continuation: {intakeRunId: runId, sessionId: thread.sessionId}});
    store.putThreadDriveSnapshot(thread.threadId, {intakeRunId: runId, observedAt: Date.now(), engineVersion: 'v2', delivery});
  };
  const clientFor = (role, name, extra = {}) => {
    const env = {XIESHU_COMMUNICATION_HOME: path.join(home, name)};
    grantAccess(store, {role, repository, api: listening.url, env, ...extra});
    const {token} = machineCredential(role, extra.session, env);
    return communicationClient(listening.url, {token, session: extra.session});
  };

  const workbench = clientFor('workbench', 'workbench');
  const reader = clientFor('reader', 'reader', {threadId: singlePr.threadId});
  const sourcePlain = clientFor('source', 'source-plain', {threadId: singlePr.threadId, userActions: ['answer']});
  const sourceMerge = clientFor('source', 'source-merge', {threadId: singlePr.threadId, userActions: ['merge-approval']});
  const sourceRisk = clientFor('source', 'source-risk', {threadId: singlePr.threadId, userActions: ['review-risk-acceptance']});
  const agent = clientFor('agent', 'agent', {threadId: singlePr.threadId, session});
  const operator = clientFor('operator', 'operator');

  // AC1 & AC2: single-pr thread waiting for merge-approval.
  setWait(singlePr, {state: 'active', phase: 'awaiting-approval', pr: 17, sha});
  const workbenchMergeView = await workbench.view(singlePr.threadId);
  const workbenchMergeEvents = await workbench.events(singlePr.threadId, 0);
  assert.deepEqual(workbenchMergeView.driveState.waiting, {kind: 'merge-approval', pr: 17, sha});
  assert.deepEqual(workbenchMergeView.availableActions, ['merge-approval']);
  assert.deepEqual(workbenchMergeEvents.availableActions, ['merge-approval']);
  assert.deepEqual(workbenchMergeView.capabilityLabels, {
    'communication-thread': '任务对话',
    'code-write': '代码派工',
    'writer-claim': '工作树写入权',
    'pr-merge': 'PR 合并',
  });
  assert.deepEqual(workbenchMergeEvents.capabilityLabels, workbenchMergeView.capabilityLabels);

  assert.deepEqual((await sourceMerge.view(singlePr.threadId)).availableActions, ['merge-approval']);
  assert.deepEqual((await sourceMerge.events(singlePr.threadId, 0)).availableActions, ['merge-approval']);
  for (const [label, read] of [
    ['reader', () => reader.view(singlePr.threadId)],
    ['reader-events', () => reader.events(singlePr.threadId, 0)],
    ['source-without-merge', () => sourcePlain.view(singlePr.threadId)],
    ['source-risk-only', () => sourceRisk.view(singlePr.threadId)],
    ['agent-main-agent', () => agent.view(singlePr.threadId, {entry: 'main-agent'})],
    ['agent-main-agent-events', () => agent.events(singlePr.threadId, 0, {entry: 'main-agent'})],
    ['agent-direct', () => agent.view(singlePr.threadId)],
    ['operator', () => operator.view(singlePr.threadId)],
  ]) {
    const result = await read();
    assert.deepEqual(result.availableActions, [], label);
  }

  // AC3: single-pr thread waiting for review-risk-decision -> workbench gets only review-risk-acceptance.
  setWait(singlePr, {state: 'active', phase: 'awaiting-review-risk-decision', sha});
  const workbenchRiskView = await workbench.view(singlePr.threadId);
  const workbenchRiskEvents = await workbench.events(singlePr.threadId, 0);
  assert.deepEqual(workbenchRiskView.driveState.waiting, {kind: 'review-risk-decision', sha});
  assert.deepEqual(workbenchRiskView.availableActions, ['review-risk-acceptance']);
  assert.deepEqual(workbenchRiskEvents.availableActions, ['review-risk-acceptance']);
  assert.deepEqual((await sourceRisk.view(singlePr.threadId)).availableActions, ['review-risk-acceptance']);
  assert.deepEqual((await sourceMerge.view(singlePr.threadId)).availableActions, []);
  assert.deepEqual((await reader.view(singlePr.threadId)).availableActions, []);
  assert.deepEqual((await agent.view(singlePr.threadId, {entry: 'main-agent'})).availableActions, []);

  // Waiting on an open request still grants 'answer' to workbench, main-agent, and answer-authorized source.
  const asked = await agent.request(singlePr.threadId, {operationKey: 'ask-action', kind: 'clarification', question: '确认方案？'});
  assert.deepEqual((await workbench.view(singlePr.threadId)).availableActions, ['answer']);
  assert.deepEqual((await agent.view(singlePr.threadId, {entry: 'main-agent'})).availableActions, ['answer']);
  assert.deepEqual((await sourcePlain.view(singlePr.threadId)).availableActions, ['answer']);
  assert.deepEqual((await reader.view(singlePr.threadId)).availableActions, []);
  await agent.close(singlePr.threadId, asked.request.requestId, {operationKey: 'close-action', reason: 'withdrawn'});

  // AC3: acceptance & standalone-task (without pr-merge) never emit merge-approval or review-risk-acceptance.
  for (const [label, target, expectedLabels] of [
    ['acceptance', acceptance, {
      'read-only-workspace': '只读工作树',
      'communication-thread': '任务对话',
      'acceptance-report': '验收报告',
    }],
    ['standalone-task', standalone, {
      'communication-thread': '任务对话',
      'code-write': '代码派工',
      'writer-claim': '工作树写入权',
    }],
  ]) {
    assert.deepEqual((await workbench.view(target.threadId)).capabilityLabels, expectedLabels, label);
    for (const delivery of [
      null,
      {state: 'active', phase: 'awaiting-approval', pr: 17, sha},
      {state: 'active', phase: 'awaiting-review-risk-decision', sha},
    ]) {
      setWait(target, delivery);
      const view = await workbench.view(target.threadId);
      const events = await workbench.events(target.threadId, 0);
      assert.equal(view.availableActions.includes('merge-approval'), false, label);
      assert.equal(view.availableActions.includes('review-risk-acceptance'), false, label);
      assert.deepEqual(view.availableActions, [], label);
      assert.deepEqual(events.availableActions, [], label);
    }
  }
});

test('AC1, AC2, AC7: GET /v1/config/* returns scope-appropriate fields while POST receipts and effectiveRevision stay unchanged', async t => {
  const {store, db, credential, get, post} = await workbenchControlFixture(t);
  const full = credential('operator', repository, 'full');
  credential('operator', 'global', 'full');
  const {projectId} = store.save({
    state: 'active',
    profile: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'checks', allowedPaths: ['src'], containers: {acceptance: {}}},
  });
  store.putContainer({projectId, containerId: 'standalone-task', name: 'standalone', businessType: 'standalone-task', config: {}});

  // AC1: single-pr, acceptance, standalone-task container views
  const singlePr = await get(full, 'config/container', {repository, containerId: configContainerId});
  assert.equal(singlePr.status, 200);
  assert.ok(Array.isArray(singlePr.body.fields));
  for (const item of singlePr.body.fields) {
    for (const key of ['path', 'label', 'kind', 'group', 'scopes']) {
      assert.ok(Object.hasOwn(item, key), `missing ${key} on ${item.path}`);
    }
  }
  assert.deepEqual(singlePr.body.fields.map(item => item.path), [...CONTAINER_CONFIG_REGISTRY['single-pr'].fields]);
  const floorField = singlePr.body.fields.find(item => item.path === 'guardFloor');
  assert.equal(floorField.kind, 'floor-json');
  assert.equal(floorField.group, 'guards');
  assert.deepEqual(floorField.scopes, ['container']);
  const roundsField = singlePr.body.fields.find(item => item.path === 'review.maxReviewRounds');
  assert.deepEqual([roundsField.kind, roundsField.min, roundsField.max], ['integer', MIN_MAX_REVIEW_ROUNDS, MAX_MAX_REVIEW_ROUNDS]);

  const acceptance = await get(full, 'config/container', {repository, containerId: 'acceptance'});
  assert.equal(acceptance.status, 200);
  assert.deepEqual(acceptance.body.fields.map(item => [item.path, item.kind]), [['guardFloor', 'floor-json']]);

  const standalone = await get(full, 'config/container', {repository, containerId: 'standalone-task'});
  assert.equal(standalone.status, 200);
  assert.deepEqual(standalone.body.fields.map(item => item.path), [...CONTAINER_CONFIG_REGISTRY['standalone-task'].fields]);

  // AC2: project and global views
  const project = await get(full, 'config/project', {repository});
  assert.equal(project.status, 200);
  assert.deepEqual(project.body.fields.map(item => item.path), [...PROJECT_CONFIG_PATHS]);
  const global = await get(full, 'config/global', {});
  assert.equal(global.status, 200);
  assert.deepEqual(global.body.fields.map(item => [item.path, item.editable]), [
    ['orca.worktreeDisplayName', true],
    ['interaction.operatorChannel', false],
  ]);

  // AC7: effectiveRevision matches baseline hashes; POST receipts and command_receipts exclude fields
  assert.equal(global.body.effectiveRevision, 'a9f23845afe25b1f461c2c0436473d5c4d4ea72ee970665ec09defd9d623e9e8');
  assert.equal(project.body.effectiveRevision, '9d76cfac70155bb325600053d066488a57edb73a85dc8f0938a5b52b086ae58d');
  assert.equal(singlePr.body.effectiveRevision, 'f4e351534049ff40bda73f1dd3bfd3a7b67fc1bfdc54cd304fd03c91ab777b73');

  const globalWrite = await post(full, 'config/global', {
    operationKey: 'ac7-global', expectedRevision: 0, set: {'orca.worktreeDisplayName': false},
  });
  const projectWrite = await post(full, 'config/project', {
    operationKey: 'ac7-project', repository, expectedRevision: 0, set: {'review.maxReviewRounds': 5},
  });
  const containerWrite = await post(full, 'config/container', {
    operationKey: 'ac7-container', repository, containerId: configContainerId, expectedRevision: 0, set: {'candidates.dualCandidate': true},
  });
  assert.equal(globalWrite.status, 200);
  assert.equal(projectWrite.status, 200);
  assert.equal(containerWrite.status, 200);
  assert.equal(projectWrite.body.effectiveRevision, 'ad50c1d886e5eb7ea0b313ba51d1958faff3fea12d9ca808a36a44c89802fe6b');
  assert.deepEqual(Object.keys(globalWrite.body), [
    'authorityPhase', 'writable', 'scope', 'declared', 'effective', 'source', 'mandatoryNodes', 'overrides', 'revision', 'effectiveRevision', 'changed',
  ]);
  assert.deepEqual(Object.keys(projectWrite.body), [
    'authorityPhase', 'writable', 'scope', 'repository', 'projectId', 'declared', 'effective', 'source', 'mandatoryNodes', 'containers', 'overrides', 'revision', 'effectiveRevision', 'changed',
  ]);
  assert.deepEqual(Object.keys(containerWrite.body), [
    'authorityPhase', 'writable', 'scope', 'repository', 'projectId', 'containerId', 'businessType', 'declared', 'effective', 'source', 'mandatoryNodes', 'effectivePathFloor', 'overrides', 'revision', 'effectiveRevision', 'changed',
  ]);
  for (const key of ['ac7-global', 'ac7-project', 'ac7-container']) {
    const row = db.prepare('SELECT receipt_json FROM command_receipts WHERE operation_key = ?').get(key);
    assert.ok(row, key);
    const receipt = JSON.parse(row.receipt_json);
    assert.equal(Object.hasOwn(receipt, 'fields'), false, key);
  }
});

test('projects/issue-approval records workbench approver, enforces idempotency/4xx guards, and advances thread finalization (AC1-AC5)', async t => {
  const readyBody = '## 目标\n完成工作台批准\n## 范围\n控制端与工作台\n## 验收条件\n- AC1: 记录批准人';
  const incompleteBody = '## 目标\n缺少验收条件\n## 范围\n控制端与工作台';
  const issueBodies = new Map([
    [`${repository}#42`, {title: 'Ready issue 42', body: readyBody}],
    [`${repository}#43`, {title: 'Incomplete issue 43', body: incompleteBody}],
    [`${repository}#44`, {title: 'Unbound issue 44', body: readyBody}],
    [`other/repo#42`, {title: 'Other repo issue 42', body: readyBody}],
  ]);
  let githubCalls = 0;
  const fakeRequest = async (repo, endpoint) => {
    githubCalls++;
    const num = Number(endpoint.split('/')[1]);
    const item = issueBodies.get(`${repo.toLowerCase()}#${num}`);
    if (!item) throw new Error('HTTP 404: Not Found');
    return {
      number: num, state: 'open', title: item.title, body: item.body,
      html_url: `https://github.com/${repo}/issues/${num}`,
    };
  };
  let clock = 0;
  const now = () => `2026-12-14T08:00:${String(++clock).padStart(2, '0')}.000Z`;
  const {home, env, store, db, service, server, credential, post} = await workbenchControlFixture(t, {request: fakeRequest, now});

  const workbenchToken = credential('workbench', repository, 'wb');
  const workbenchGrant = service.grant(
    (await import('../src/control/communication-access.mjs')).digest(workbenchToken),
  );
  const readerToken = credential('reader', repository, 'reader');

  // Bind a task conversation thread for #42 with a confirmed draft (waiting for E finalization),
  // plus an unrelated thread #99 bound to hostSession.
  const threadId = issueTaskId(repository, 42);
  const unrelatedThreadId = issueTaskId(repository, 99);
  store.putCommunicationThread({
    threadId, repository, issue: 42, task: null, sessionId: session, boundAt: now(), readSequence: 0,
  });
  store.putCommunicationThread({
    threadId: unrelatedThreadId, repository, issue: 99, task: null, sessionId: other, boundAt: now(), readSequence: 0,
  });
  const agentToken = credential('agent', repository, 'agent', {threadId, session});
  const submitDraft = await post(agentToken, 'issue-drafts', {
    repository, issue: 42, operationKey: 'draft-42', expectedVersion: null,
    draft: {title: 'Ready issue 42', goal: '完成工作台批准', items: [{id: 'goal', text: '完成工作台批准', status: 'confirmed'}]},
  }, {'x-xieshu-session': session});
  assert.equal(submitDraft.status, 200, JSON.stringify(submitDraft.body));
  const beforeDrive = service.view(threadId, {role: 'agent', session}).driveState;
  assert.equal(beforeDrive.state, 'WAITING_HUMAN');
  assert.equal(beforeDrive.reason, '等待 E 工单定稿');
  assert.equal(beforeDrive.waiting?.kind, 'finalization');

  // Set host ORCA_AGENT_SESSION_ID to unrelated thread's session to prove isolation (AC4).
  const previousHostSession = process.env.ORCA_AGENT_SESSION_ID;
  process.env.ORCA_AGENT_SESSION_ID = other;
  t.after(() => {
    if (previousHostSession === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
    else process.env.ORCA_AGENT_SESSION_ID = previousHostSession;
  });

  const preview42 = await previewIssue(repository, 42, {request: fakeRequest});
  assert.equal(preview42.status, 'ready');
  const rev42 = preview42.card.revision;

  // AC2: revision mismatch and non-ready preview return 4xx without writing decision.
  const wrongRev = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-wrong-rev', repository, issue: 42, revision: '0'.repeat(64), decisionId: 'dec-wrong-rev',
  });
  assert.equal(wrongRev.status, 409);
  assert.equal(wrongRev.body.code, 'revision-mismatch');
  assert.equal(store.issueApproval(repository, 42), null);

  const preview43 = await previewIssue(repository, 43, {request: fakeRequest});
  assert.equal(preview43.status, 'needs-attention');
  const notReady = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-not-ready', repository, issue: 43, revision: preview43.revision, decisionId: 'dec-not-ready',
  });
  assert.equal(notReady.status, 422);
  assert.equal(notReady.body.code, 'issue-not-ready');
  assert.equal(store.issueApproval(repository, 43), null);

  // AC5: reader & agent credentials return 403; unregistered & removed projects return 4xx.
  assert.equal((await post(readerToken, 'projects/issue-approval', {
    operationKey: 'op-reader', repository, issue: 42, revision: rev42, decisionId: 'dec-reader',
  })).status, 403);
  assert.equal((await post(agentToken, 'projects/issue-approval', {
    operationKey: 'op-agent', repository, issue: 42, revision: rev42, decisionId: 'dec-agent',
  }, {'x-xieshu-session': session})).status, 403);
  assert.equal((await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-unreg', repository: 'unregistered/repo', issue: 42, revision: rev42, decisionId: 'dec-unreg',
  })).status, 403);

  // AC1 & AC4: workbench credential approves ready issue, records source {type:'workbench', actorScope}, advances thread.finalization & driveState.
  githubCalls = 0;
  const payload = {
    operationKey: 'op-approve-42', repository, issue: 42, revision: rev42, decisionId: 'wb-dec-42',
  };
  const first = await post(workbenchToken, 'projects/issue-approval', payload);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.decisionId, 'wb-dec-42');
  assert.equal(first.body.revision, rev42);
  assert.deepEqual(first.body.source, {type: 'workbench', actorScope: workbenchGrant.id});
  assert.equal('conversation' in first.body, false);
  assert.deepEqual(store.issueApproval(repository, 42), first.body);
  assert.equal(githubCalls, 1);

  const finalizedThread = store.communicationThread(threadId);
  assert.equal(finalizedThread.finalization?.decisionId, 'wb-dec-42');
  assert.equal(finalizedThread.finalization?.revision, rev42);
  const afterDrive = service.view(threadId, {role: 'agent', session}).driveState;
  assert.notEqual(afterDrive.reason, '等待 E 工单定稿');
  assert.notEqual(afterDrive.waiting?.kind, 'finalization');
  assert.equal(store.communicationThread(unrelatedThreadId).finalization, undefined);

  // AC3: same operationKey + same payload replays receipt without rereading GitHub;
  // same operationKey + different payload returns 409; same decisionId on different target returns 409.
  const replay = await post(workbenchToken, 'projects/issue-approval', {...payload, repository: repository.toUpperCase()});
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.body, first.body);
  assert.equal(githubCalls, 1);

  const keyConflict = await post(workbenchToken, 'projects/issue-approval', {...payload, decisionId: 'wb-dec-42-other'});
  assert.equal(keyConflict.status, 409);
  assert.equal(keyConflict.body.code, 'idempotency-payload-mismatch');

  const decisionConflictIssue = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-reuse-decision-other-issue', repository, issue: 44, revision: rev42, decisionId: 'wb-dec-42',
  });
  assert.equal(decisionConflictIssue.status, 409);
  assert.equal(decisionConflictIssue.body.code, 'decision-id-conflict');
  assert.equal(githubCalls, 1);

  const decisionConflictRev = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-reuse-decision-other-rev', repository, issue: 42, revision: 'f'.repeat(64), decisionId: 'wb-dec-42',
  });
  assert.equal(decisionConflictRev.status, 409);
  assert.equal(decisionConflictRev.body.code, 'decision-id-conflict');

  credential('workbench', 'other/repo', 'wb');
  const decisionConflictRepo = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-reuse-decision-other-repo', repository: 'other/repo', issue: 42, revision: rev42, decisionId: 'wb-dec-42',
  });
  assert.equal(decisionConflictRepo.status, 409);
  assert.equal(decisionConflictRepo.body.code, 'decision-id-conflict');

  // Unbound issue #44 succeeds and records only decision.
  const preview44 = await previewIssue(repository, 44, {request: fakeRequest});
  const unbound = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-approve-44', repository, issue: 44, revision: preview44.card.revision, decisionId: 'wb-dec-44',
  });
  assert.equal(unbound.status, 200);
  assert.equal(store.communicationThread(issueTaskId(repository, 44)), null);
  assert.equal(store.issueApproval(repository, 44)?.decisionId, 'wb-dec-44');

  // Regression (Finding 1): CLI approves R1 without bound session -> GitHub drifts to R2 (or non-ready) ->
  // workbench submitting R1 + CLI decisionId under a NEW operationKey must NOT replay CLI receipt or finalize thread.
  issueBodies.set(`${repository}#45`, {title: 'CLI then drifted #45', body: readyBody});
  const thread45 = issueTaskId(repository, 45);
  const session45 = '55555555-5555-4555-8555-555555555555';
  store.putCommunicationThread({
    threadId: thread45, repository, issue: 45, task: null, sessionId: session45, boundAt: now(), readSequence: 0,
  });
  const agent45 = credential('agent', repository, 'agent45', {threadId: thread45, session: session45});
  assert.equal((await post(agent45, 'issue-drafts', {
    repository, issue: 45, operationKey: 'draft-45', expectedVersion: null,
    draft: {title: 'CLI then drifted #45', goal: '完成工作台批准', items: [{id: 'goal', text: '完成工作台批准', status: 'confirmed'}]},
  }, {'x-xieshu-session': session45})).status, 200);
  const preview45R1 = await previewIssue(repository, 45, {request: fakeRequest});
  const {approveIssue: directApproveIssue} = await import('../src/control/issue-approval.mjs');
  const cli45 = await directApproveIssue(repository, 45, preview45R1.card.revision, 'cli-dec-45', {
    store, request: fakeRequest, now,
  });
  assert.equal(cli45.source.type, 'project-cli');
  assert.equal(store.communicationThread(thread45).finalization, undefined);
  assert.equal(service.view(thread45, {role: 'agent', session: session45}).driveState.reason, '等待 E 工单定稿');
  // Drift #45 on GitHub to R2.
  issueBodies.set(`${repository}#45`, {title: 'CLI then drifted #45', body: readyBody + '\n- AC2: 变更后版本'});
  const cliHijack = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-workbench-reuse-cli-45', repository, issue: 45,
    revision: preview45R1.card.revision, decisionId: 'cli-dec-45',
  });
  assert.equal(cliHijack.status, 409);
  assert.equal(cliHijack.body.code, 'decision-id-conflict');
  assert.equal(store.communicationThread(thread45).finalization, undefined);
  assert.equal(service.view(thread45, {role: 'agent', session: session45}).driveState.reason, '等待 E 工单定稿');
  assert.deepEqual(store.issueApproval(repository, 45), cli45);

  // Same workbench grant reusing its own unbound decisionId under a NEW operationKey after thread binding + GitHub drift
  // must run live preview and reject with 409 revision-mismatch without finalizing thread.
  const thread44 = issueTaskId(repository, 44);
  store.putCommunicationThread({
    threadId: thread44, repository, issue: 44, task: null,
    sessionId: '33333333-3333-4333-8333-333333333333', boundAt: now(), readSequence: 0,
  });
  issueBodies.set(`${repository}#44`, {title: 'Unbound issue 44', body: readyBody + '\n- AC2: 变更'});
  const driftedReuse = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-wb-reuse-drifted-44', repository, issue: 44,
    revision: preview44.card.revision, decisionId: 'wb-dec-44',
  });
  assert.equal(driftedReuse.status, 409);
  assert.equal(driftedReuse.body.code, 'revision-mismatch');
  assert.equal(store.communicationThread(thread44).finalization, undefined);
  // Restore #44 body for the atomic rollback check below.
  issueBodies.set(`${repository}#44`, {title: 'Unbound issue 44', body: readyBody});

  // AC5: removed project returns 4xx even when grant existed previously.
  store.put({...store.get('other/repo'), state: 'removed'});
  const removedResp = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-removed', repository: 'other/repo', issue: 42, revision: rev42, decisionId: 'wb-dec-removed',
  });
  assert.equal(removedResp.status, 403);
  assert.equal(store.issueApproval('other/repo', 42), null);

  // Atomic rollback: command_receipts trigger rolls back decision and thread finalization.
  db.exec(`CREATE TRIGGER reject_issue_approval_receipt BEFORE INSERT ON command_receipts
    BEGIN SELECT RAISE(ABORT, 'fixture: receipt write failed'); END`);
  const rolledBack = await post(workbenchToken, 'projects/issue-approval', {
    operationKey: 'op-rollback', repository, issue: 44, revision: preview44.card.revision, decisionId: 'wb-dec-rollback',
  });
  assert.equal(rolledBack.status, 500);
  assert.equal(store.issueApprovalDecision('wb-dec-rollback'), null);
  assert.equal(store.communicationThread(thread44).finalization, undefined);
});

test('projects/issue-approval concurrent same-key retry replays committed receipt even when GitHub drifts to R2 or needs-attention', async t => {
  const readyBody = '## 目标\n并发重试核对原回执\n## 范围\n控制端\n## 验收条件\n- AC1: 原键重放';
  const driftedBody = readyBody + '\n- AC2: 后续编辑改为 R2';
  const incompleteBody = '## 目标\n后续编辑缺验收条件\n## 范围\n控制端';

  const gates = new Map();
  const waitGate = key => new Promise(resolve => {
    const bucket = gates.get(key) ?? [];
    bucket.push(resolve);
    gates.set(key, bucket);
  });
  const waitForCalls = async (key, expected) => {
    while ((gates.get(key)?.length ?? 0) < expected) {
      await new Promise(resolve => setImmediate(resolve));
    }
  };
  const releaseNext = (key, result) => {
    const resolve = gates.get(key).shift();
    resolve(result);
  };

  let clock = 0;
  const now = () => `2026-12-14T09:00:${String(++clock).padStart(2, '0')}.000Z`;
  const fakeRequest = async (repo, endpoint) => {
    const num = Number(endpoint.split('/')[1]);
    return waitGate(`${repo.toLowerCase()}#${num}`);
  };
  const {store, credential, post} = await workbenchControlFixture(t, {request: fakeRequest, now});
  const workbenchToken = credential('workbench', repository, 'wb');

  for (const [issueNum, nextBody, expectedFreshStatus] of [[46, driftedBody, 409], [47, incompleteBody, 422]]) {
    const key = `${repository.toLowerCase()}#${issueNum}`;
    const r1Issue = {
      number: issueNum, state: 'open', title: `Race issue #${issueNum}`, body: readyBody,
      html_url: `https://github.com/${repository}/issues/${issueNum}`,
    };
    const nextIssue = {
      number: issueNum, state: 'open', title: `Race issue #${issueNum}`, body: nextBody,
      html_url: `https://github.com/${repository}/issues/${issueNum}`,
    };
    const previewP = previewIssue(repository, issueNum, {request: fakeRequest});
    await waitForCalls(key, 1);
    releaseNext(key, r1Issue);
    const previewR1 = await previewP;
    assert.equal(previewR1.status, 'ready');
    const rev1 = previewR1.card.revision;

    const threadId = issueTaskId(repository, issueNum);
    store.putCommunicationThread({
      threadId, repository, issue: issueNum, task: null,
      sessionId: `66666666-6666-4666-8666-6666666666${issueNum}`, boundAt: now(), readSequence: 0,
    });

    const payload = {
      operationKey: `op-race-${issueNum}`,
      repository,
      issue: issueNum,
      revision: rev1,
      decisionId: `wb-dec-race-${issueNum}`,
    };
    // Both requests pass initial receipt check before request 1 commits;
    // wait for req1 to enter fakeRequest first so gate[0] is deterministically req1 and gate[1] is req2.
    const req1 = post(workbenchToken, 'projects/issue-approval', payload);
    await waitForCalls(key, 1);
    const req2 = post(workbenchToken, 'projects/issue-approval', payload);
    await waitForCalls(key, 2);

    // Request 1 reads R1 and commits decision + thread finalization + command_receipts.
    releaseNext(key, r1Issue);
    const res1 = await req1;
    assert.equal(res1.status, 200, JSON.stringify(res1.body));
    assert.equal(store.communicationThread(threadId).finalization?.decisionId, payload.decisionId);

    // Request 2 reads the newly edited R2 (or needs-attention) after request 1 already committed.
    // Must replay res1 (200) via command_receipts instead of returning 409/422.
    releaseNext(key, nextIssue);
    const res2 = await req2;
    assert.equal(res2.status, 200, JSON.stringify(res2.body));
    assert.deepEqual(res2.body, res1.body);

    // Control check: a DIFFERENT operationKey with stale R1 still gets 409/422.
    const freshReq = post(workbenchToken, 'projects/issue-approval', {
      ...payload, operationKey: `op-race-fresh-${issueNum}`, decisionId: `wb-dec-fresh-${issueNum}`,
    });
    await waitForCalls(key, 1);
    releaseNext(key, nextIssue);
    const freshRes = await freshReq;
    assert.equal(freshRes.status, expectedFreshStatus, JSON.stringify(freshRes.body));
  }
});
