import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';
import { setSetting } from './fixtures/config-settings.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { manageStopGuardHooks, planStopGuardHooks, runStopGuardHook } from '../src/control/stop-guard-hook.mjs';
import { grantAccess, machineCredential } from '../src/control/communication-access.mjs';
import { runCommunicationHook } from '../src/control/communication-hook.mjs';
import { communicationClient, listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import {
  evaluateStopGuard, extractAssistantTextFromTranscript, formatStopOutput, parseStopPayload,
} from '../src/domain/stop-guard-hook.mjs';

import { withExclusiveLock } from './fixtures/hook-db-lock.mjs';
import { assertStopLatencyBudget, evaluateLocalStopLatency } from './fixtures/stop-latency-budget.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const script = path.join(root, 'bin', 'stop-guard-hook.mjs');
const projectScript = path.join(root, 'bin', 'project.mjs');
const repository = 'acme/stop-guard';
const workflowId = 'task-92';
const candidate = (id, sha) => `XIESHU_CANDIDATE ${id} ${sha}`;
const jsonl = (...rows) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';

function tempDirectory(t) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'xieshu-stop-guard-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

/** 交卷自检只读源仓公共目录里的 confirmed claim：默认带任务绑定，bound=false 模拟没有绑定的存量 claim。 */
function fixture(t) {
  const dir = tempDirectory(t);
  const source = path.join(dir, 'source');
  const tree = path.join(dir, 'tree');
  const filename = path.join(dir, 'registry.sqlite');
  git(dir, 'init', '-q', '-b', 'main', source);
  git(source, 'config', 'user.name', 'Test');
  git(source, 'config', 'user.email', 'test@example.invalid');
  git(source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  writeFileSync(path.join(source, 'tracked'), 'first\n');
  git(source, 'add', 'tracked');
  git(source, 'commit', '-qm', 'initial');
  git(source, 'worktree', 'add', '-qb', 'xieshu/' + workflowId, tree);
  const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
  const baseSha = git(tree, 'rev-parse', 'HEAD');
  const store = openProjectStore(filename);
  store.put({ profile: { repository }, state: 'active' });
  store.close();
  const resource = { repository, gitDir, workspaceIdentity: 'wt2:fixture' };
  // 同一棵树上每次登记用新的操作号：已释放的操作不能重新登记。
  let sequence = 0;
  return {
    dir, source, tree, filename, gitDir, baseSha,
    async release() {
      const claims = await openWriterClaims(source);
      try {
        const { holder } = claims.inspect(resource);
        return holder ? claims.release({ ...resource, ...holder }, holder).status : null;
      } finally {
        claims.close();
      }
    },
    async bind(role = 'delivery', sliceId, bound = true, writerSession = 'session') {
      const claims = await openWriterClaims(source);
      try {
        // 同一棵树同时只能有一个活跃 claim：换角色先释放上一次登记。
        const { holder } = claims.inspect(resource);
        if (holder) claims.release({ ...resource, ...holder }, holder);
        const value = { ...resource, workflowId, sliceId: sliceId ?? role,
          operationId: 'stop-guard-' + role + (sliceId ? '-' + sliceId : '') + '-' + ++sequence, scopeDigest: 'b'.repeat(64),
          ...(bound && { binding: { role, baseSha,
            pathPolicy: bindWorktreeScope(repository, workflowId + (sliceId ? '/' + sliceId : ''), ['tracked']) } }) };
        assert.equal(claims.acquire(value).status, 'acquired');
        claims.beginLaunch(value);
        claims.confirmLaunch(value, writerSession);
      } finally {
        claims.close();
      }
    },
    commit() {
      writeFileSync(path.join(tree, 'tracked'), 'second\n');
      git(tree, 'commit', '-qam', 'candidate');
      return git(tree, 'rev-parse', 'HEAD');
    },
  };
}

function invoke(f, input, program, args, env) {
  const result = spawnSync(program, args, {
    cwd: f.dir, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, ...env }, timeout: 5000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return { output: JSON.parse(result.stdout), stderr: result.stderr };
}

function cli(f, input, agent = 'codex', { filename = f.filename, scope } = {}) {
  const args = [script, '--agent', agent];
  if (scope) args.push('--scope', scope);
  return invoke(f, input, process.execPath, args, { XIESHU_PROJECT_STATE: filename });
}

function payload(f, text, opts = {}) {
  return { cwd: f.tree, session_id: 'session', last_assistant_message: text, ...opts };
}

test('a confirmed delivery writer keeps candidate Stop checks even with a runnable conversation grant', async t => {
  const f = fixture(t);
  const session = '735780ee-95dc-4c2c-8e07-20bb38153d9f';
  await f.bind('delivery', undefined, true, session);
  const store = openProjectStore(f.filename);
  const service = communicationService(store);
  const {threadId} = service.bind({repository, task: workflowId, session});
  service.message(threadId, {operationKey: 'user-note', text: '交付任务留言'}, {role: 'user', entry: 'workbench'});
  const listening = await listenCommunication(service, {port: 0});
  t.after(async () => { await listening.close(); store.close(); });
  const env = {ORCA_AGENT_SESSION_ID: session, XIESHU_COMMUNICATION_HOME: f.dir};
  grantAccess(store, {role: 'agent', repository, threadId, session, api: listening.url, env});
  const {api, token} = machineCredential('agent', session, env);
  const reader = communicationClient(api, {token, session});
  assert.equal((await reader.events(threadId)).driveState.state, 'RUNNABLE');
  // 工作台与主会话并行后，已确认的交付写入者仍不归档其原生输入和回复。
  const submitted = {cwd: f.tree, session_id: 'session', prompt: '交付 Worker 的本地输入'};
  assert.deepEqual((await runCommunicationHook({agent: 'codex', eventName: 'UserPromptSubmit', payload: submitted, env})).output, {});
  const input = payload(f, '交付 Worker 尚未交卷');
  assert.equal(cli(f, input).output.decision, 'block');
  assert.deepEqual((await runCommunicationHook({agent: 'codex', eventName: 'Stop', payload: input, env})).output, {});
  assert.deepEqual((await reader.events(threadId)).events.map(event => event.operationKey), ['user-note']);
  const antigravityInput = {hookEventName: 'Stop', conversationId: 'writer', terminationReason: 'NO_TOOL_CALL',
    cwd: f.dir, workspacePaths: [f.tree]};
  assert.deepEqual((await runCommunicationHook({agent: 'antigravity', eventName: 'Stop', payload: antigravityInput, env})).output, {});
  const head = f.commit();
  assert.deepEqual(cli(f, payload(f, candidate(workflowId, head))).output, {});
  await f.release();
  assert.equal((await runCommunicationHook({agent: 'codex', eventName: 'Stop', payload: input, env})).output.decision, 'block');
});

test('pure guard reports every gap, caps path output, and respects precisely formatted final lines', () => {
  const head = 'a'.repeat(40);
  const facts = { expectedId: workflowId, head, status: '', text: candidate(workflowId, head) };
  for (const text of ['', '`' + facts.text + '`', '```\n' + facts.text + '\n```', facts.text + ' done',
    facts.text + '\ndone', candidate('another-task', head), candidate(workflowId, 'b'.repeat(40)),
    'XIESHU_BLOCKED another-task unavailable', 'XIESHU_BLOCKED ' + workflowId + '   ']) {
    assert.equal(evaluateStopGuard({ ...facts, text }).action, 'block', text);
  }
  const status = Array.from({ length: 12 }, (_, i) => '?? path-' + String(i).padStart(2, '0')).join('\n') + '\n';
  const result = evaluateStopGuard({ ...facts, baseSha: head, status, text: candidate('wrong', 'b'.repeat(40)) });
  assert.equal(result.action, 'block');
  for (const fragment of ['path-00', 'path-09', '建树基准', '任务 ID', '候选 SHA', facts.text, 'XIESHU_BLOCKED ' + workflowId]) {
    assert.ok(result.reason.includes(fragment), fragment);
  }
  assert.doesNotMatch(result.reason, /path-10|path-11/);
  assert.deepEqual(evaluateStopGuard({ ...facts, text: '完成\n' + facts.text + '  \r\n' }), { action: 'allow' });
  assert.deepEqual(evaluateStopGuard({ ...facts, status, baseSha: head, text: 'XIESHU_BLOCKED task-92 基线已撤回' }),
    { action: 'allow' });
  assert.equal(formatStopOutput('claude', result).decision, 'block');
  assert.equal(formatStopOutput('codex', result).decision, 'block');
  assert.equal(formatStopOutput('antigravity', result).decision, 'continue');
  assert.deepEqual(parseStopPayload(JSON.stringify({ workspacePaths: ['/tree', '/other'], cwd: '/hooks',
    conversationId: 'conversation', transcriptPath: '/transcript', continuationActive: true }), 'antigravity'),
  { cwd: '/tree', sessionId: 'conversation', transcriptPath: '/transcript', assistantText: undefined, continuation: true });
});

test('CLI enforces each violation, optional base SHA, and all three worktree roles', async t => {
  const f = fixture(t);
  await f.bind('delivery');
  assert.equal(existsSync(path.join(f.gitDir, 'config.worktree')), false);
  const empty = cli(f, payload(f, candidate(workflowId, f.baseSha)));
  assert.equal(empty.output.decision, 'block');
  assert.match(empty.output.reason, /建树基准/);
  assert.deepEqual(cli(f, payload(f, 'XIESHU_BLOCKED task-92 工单前提已经失效')).output, {});

  const head = f.commit();
  const valid = candidate(workflowId, head);
  assert.deepEqual(cli(f, payload(f, valid)).output, {});
  writeFileSync(path.join(f.tree, 'untracked'), 'untracked');
  const dirty = cli(f, payload(f, valid));
  assert.equal(dirty.output.decision, 'block');
  assert.match(dirty.output.reason, /\?\? untracked/);
  assert.equal(git(f.tree, 'status', '--porcelain=v1'), '?? untracked');
  assert.equal(git(f.tree, 'rev-parse', 'HEAD'), head);
  rmSync(path.join(f.tree, 'untracked'));

  for (const [i, text] of ['', '`' + valid + '`', '```\n' + valid + '\n```', valid + ' done',
    candidate('wrong-id', head), candidate(workflowId, f.baseSha)].entries()) {
    assert.equal(cli(f, payload(f, text, { session_id: 'violation-' + i })).output.decision, 'block', text);
  }
  await f.bind('governance');
  assert.deepEqual(cli(f, payload(f, valid), 'claude').output, {});
  assert.deepEqual(cli(f, payload(f, ''), 'claude').output.decision, 'block');
  await f.bind('slice', 'docs');
  assert.deepEqual(cli(f, payload(f, candidate(workflowId + '/docs', head))).output, {});

  // 没有任务绑定的存量 claim 沿用原推断：仍按角色核对交卷，只是没有建树基准可查。
  await f.bind('delivery', undefined, false);
  assert.deepEqual(cli(f, payload(f, valid)).output, {});
  // claim 释放后工作树不再受管；工作树私有目录里没有留下任何绑定。
  assert.equal(await f.release(), 'released');
  assert.deepEqual(cli(f, payload(f, '')).output, {});
  assert.equal(existsSync(path.join(f.gitDir, 'config.worktree')), false);
});

test('CLI reads only final assistant transcript content using each runtime protocol', async t => {
  const f = fixture(t);
  await f.bind();
  const valid = candidate(workflowId, f.commit());
  const transcript = path.join(f.dir, 'transcript.jsonl');
  const encoded = JSON.stringify({ cwd: f.tree, session_id: 'transcript-session', transcript_path: transcript });
  writeFileSync(transcript, jsonl(
    { type: 'assistant', message: { content: [{ type: 'text', text: 'old answer' }] } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: valid }] } },
    { type: 'user', message: { content: 'ignored' } },
  ));
  assert.deepEqual(cli(f, encoded, 'claude').output, {});
  writeFileSync(transcript, jsonl(
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: valid }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'ignored' }] } },
  ));
  assert.deepEqual(cli(f, encoded).output, {});
  assert.equal(extractAssistantTextFromTranscript(
    jsonl({ type: 'event_msg', payload: { type: 'agent_message', message: valid } }), 'codex'), valid);
  assert.equal(cli(f, payload(f, '', { transcript_path: transcript })).output.decision, 'block');

  const antigravity = { cwd: f.source, workspacePaths: [f.tree, f.source], conversationId: 'agy-session',
    transcriptPath: transcript, terminationReason: 'NO_TOOL_CALL' };
  writeFileSync(transcript, jsonl(
    { stepType: 'PLANNER_RESPONSE', content: valid, tool_calls: [] },
    { stepType: 'PLANNER_RESPONSE', content: 'tool message', tool_calls: [{ name: 'read_file' }] },
    { stepType: 'TOOL_RESPONSE', content: 'ignored' },
  ));
  assert.deepEqual(cli(f, antigravity, 'antigravity').output, { decision: '' });
  writeFileSync(transcript, jsonl({ type: 'PLANNER_RESPONSE', content: 'missing marker' }));
  const stopped = cli(f, antigravity, 'antigravity');
  assert.equal(stopped.output.decision, 'continue');
  assert.ok(stopped.output.reason.includes(valid));
  assert.deepEqual(cli(f, { ...antigravity, terminationReason: 'ERROR' }, 'antigravity').output, { decision: '' });
  const continuing = { ...antigravity, continuationActive: true };
  assert.equal(cli(f, continuing, 'antigravity').output.decision, 'continue');
  writeFileSync(transcript, jsonl({ type: 'PLANNER_RESPONSE', content: 'second attempt without marker' }));
  assert.equal(cli(f, continuing, 'antigravity').output.decision, 'continue');
  writeFileSync(transcript, jsonl({ type: 'PLANNER_RESPONSE', content: 'third attempt without marker' }));
  const released = cli(f, continuing, 'antigravity');
  assert.deepEqual(released.output, { decision: '' });
  assert.equal(JSON.parse(released.stderr).event, 'consecutive-block-limit');
});

test('CLI silently skips unmanaged trees, disabled plugin, malformed input and missing state', async t => {
  const f = fixture(t);
  await f.bind();
  const silent = (input, agent, filename) => assert.deepEqual(cli(f, input, agent, { filename }), { output: {}, stderr: '' });
  silent(payload(f, '', { cwd: f.source }));
  silent(payload(f, '', { cwd: f.dir }));
  silent(payload(f, '', { cwd: path.join(f.dir, 'not-a-tree') }));
  silent('{malformed');
  silent(payload(f, '', { session_id: 42 }));
  silent(payload(f, ''), 'codex', path.join(f.dir, 'missing.sqlite'));
  git(f.tree, 'branch', '-m', 'xieshu/clarification/research');
  silent(payload(f, ''));
  git(f.tree, 'branch', '-m', 'xieshu/' + workflowId);
  await setSetting('guards.stop.enabled', false, { filename: f.filename, repository });
  silent(payload(f, ''));
  assert.equal(existsSync(path.join(f.gitDir, 'xieshu-stop-guard')), false);
  const enabled = await setSetting('guards.stop.enabled', true, { filename: f.filename, repository });
  assert.equal(enabled.effective.guards.stop.enabled, true);
  assert.equal(cli(f, payload(f, '')).output.decision, 'block');
});

for (const database of ['claims', 'registry']) {
  test(`Stop waits for a short ${database} lock and preserves its counter on read failure`, async t => {
    const f = fixture(t);
    await f.bind();
    const filename = database === 'registry' ? f.filename : path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
    await withExclusiveLock(filename, 350, () => {
      const {output} = cli(f, payload(f, ''));
      assert.equal(output.decision, 'block');
      assert.match(output.reason, /XIESHU_CANDIDATE/);
    });
    const counters = path.join(f.gitDir, 'xieshu-stop-guard');
    const [name] = readdirSync(counters);
    const counter = path.join(counters, name);
    const before = readFileSync(counter);
    const input = payload(f, 'changed');
    const unavailable = new RegExp(database + '-unreadable');

    const locked = new DatabaseSync(filename);
    try {
      locked.exec('BEGIN EXCLUSIVE');
      const decision = await runStopGuardHook({stdinText: JSON.stringify(input), agent: 'codex',
        filename: f.filename, readTimeoutMs: 10});
      assert.equal(decision.action, 'block');
      assert.match(decision.reason, unavailable);
    } finally { locked.close(); }
    writeFileSync(filename, 'corrupt file');
    const result = cli(f, input);
    assert.equal(result.output.decision, 'block');
    assert.match(result.output.reason, unavailable);
    assert.deepEqual(readdirSync(counters), [name]);
    assert.deepEqual(readFileSync(counter), before);
    assert.equal(git(f.tree, 'status', '--porcelain=v1'), '');
  });
}

test('unreadable claims respect Stop opt-out and still block when both databases fail', async t => {
  const f = fixture(t);
  await f.bind();
  const claims = path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  const input = payload(f, 'unfinished');
  const silent = {output: {}, stderr: ''};
  await setSetting('guards.stop.enabled', false, {filename: f.filename, repository});
  const lock = new DatabaseSync(claims);
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const result = await runStopGuardHook({stdinText: JSON.stringify(input), agent: 'codex',
      filename: f.filename, readTimeoutMs: 10});
    assert.equal(result.action, 'allow');
  } finally { lock.close(); }

  writeFileSync(claims, 'corrupt claims');
  assert.deepEqual(cli(f, input), silent);
  await setSetting('guards.stop.enabled', true, {filename: f.filename, repository});
  git(f.source, 'remote', 'remove', 'origin');
  assert.deepEqual(cli(f, input), silent);
  git(f.source, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  const store = openProjectStore(f.filename);
  try {
    store.put({...store.get(repository), state: 'removed'});
  } finally { store.close(); }
  assert.deepEqual(cli(f, input), silent);
  writeFileSync(f.filename, 'corrupt registry');
  const bothUnreadable = cli(f, input).output;
  assert.equal(bothUnreadable.decision, 'block');
  assert.match(bothUnreadable.reason, /claims-unreadable/);
  rmSync(f.filename);
  assert.deepEqual(cli(f, input), silent);
});

test('Stop hook quietly skips bound worktrees with removed or missing registrations', async t => {
  const f = fixture(t);
  await f.bind();
  const assertReadOnlyAllow = () => {
    const registryBefore = readFileSync(f.filename);
    const registryTime = statSync(f.filename).mtimeMs;
    assert.deepEqual(cli(f, payload(f, '未交卷')), { output: {}, stderr: '' });
    assert.equal(existsSync(path.join(f.gitDir, 'xieshu-stop-guard')), false);
    assert.deepEqual(readFileSync(f.filename), registryBefore);
    assert.equal(statSync(f.filename).mtimeMs, registryTime);
  };

  const store = openProjectStore(f.filename);
  try { store.put({...store.get(repository), state: 'removed'}); }
  finally { store.close(); }
  assertReadOnlyAllow();
  const database = new DatabaseSync(f.filename);
  try { database.prepare('DELETE FROM projects WHERE repository=?').run(repository); }
  finally { database.close(); }
  assertReadOnlyAllow();
});

test('counter deduplicates the last blocked state, caps distinct attempts, and clears on completion', async t => {
  const f = fixture(t);
  await f.bind();
  const head = f.commit();
  const attempt = (text = '未交卷', extra = {}) => cli(f, payload(f, text, extra));
  assert.deepEqual(attempt('', { stop_hook_active: true }).output, {});
  assert.equal(attempt().output.decision, 'block');
  const states = path.join(f.gitDir, 'xieshu-stop-guard');
  const [state] = readdirSync(states);
  const file = path.join(states, state);
  const read = () => JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const first = read();
  assert.equal(first.count, 1);
  assert.match(first.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(attempt('不同正文\n未交卷\n\n', { stop_hook_active: true }).output.decision, 'block');
  assert.deepEqual(read(), first);
  assert.equal(attempt('新的末行').output.decision, 'block');
  const second = read();
  assert.equal(second.count, 2);
  assert.notEqual(second.fingerprint, first.fingerprint);
  assert.equal(attempt('新的末行').output.decision, 'block');
  assert.deepEqual(read(), second);
  const untracked = path.join(f.tree, 'untracked');
  writeFileSync(untracked, '');
  for (const continuation of [true, false]) {
    const third = attempt('新的末行', { stop_hook_active: continuation });
    assert.deepEqual(third.output, {});
    assert.deepEqual(JSON.parse(third.stderr), {
      hook: 'xieshu-stop-guard-hook', event: 'consecutive-block-limit', expectedId: workflowId, limit: 2,
    });
  }
  rmSync(untracked);
  assert.equal(attempt('', { session_id: 'another-session' }).output.decision, 'block');
  assert.deepEqual(cli(f, payload(f, candidate(workflowId, head))).output, {});
  assert.equal(existsSync(file), false);
  assert.equal(attempt().output.decision, 'block');
  assert.deepEqual(attempt('XIESHU_BLOCKED task-92 工单前提失效').output, {});
  assert.equal(existsSync(file), false);
  assert.equal(git(f.tree, 'status', '--porcelain=v1'), '');
  assert.equal(git(f.tree, 'rev-parse', 'HEAD'), head);
});

test('counter upgrades a count-only state and counts changed HEAD with the same status and last line', async t => {
  const f = fixture(t);
  await f.bind();
  assert.equal(cli(f, payload(f, '')).output.decision, 'block');
  const states = path.join(f.gitDir, 'xieshu-stop-guard');
  const file = path.join(states, readdirSync(states)[0]);
  writeFileSync(file, JSON.stringify({ count: 1 }));
  assert.equal(cli(f, payload(f, '')).output.decision, 'block');
  const upgraded = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(upgraded.count, 2);
  assert.match(upgraded.fingerprint, /^[a-f0-9]{64}$/);
  f.commit();
  const third = cli(f, payload(f, ''));
  assert.deepEqual(third.output, {});
  assert.equal(JSON.parse(third.stderr).event, 'consecutive-block-limit');
});

for (const [agent, configPath] of [
  ['claude', '.claude/settings.json'], ['codex', '.codex/hooks.json'], ['antigravity', '.agents/hooks.json'],
]) {
  test(`user Stop scope checks whether the ${agent} repo hook can guard the worktree`, async t => {
    const f = fixture(t);
    await f.bind();
    const config = path.join(f.tree, configPath);
    manageStopGuardHooks('install', f.tree, { statePath: f.filename, agents: [agent] });
    const localConfig = readFileSync(config, 'utf8');
    const antigravity = agent === 'antigravity';
    const home = path.join(f.dir, 'home');
    mkdirSync(home);
    const env = { HOME: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
    const user = manageStopGuardHooks('install', undefined, {user: true, homeDir: home, statePath: f.filename, agents: [agent], env});
    const userConfig = JSON.parse(readFileSync(user.agents[agent].configPath, 'utf8'));
    const hook = antigravity ? userConfig['xieshu-stop-guard'].Stop[0] : userConfig.hooks.Stop[0].hooks[0];
    assert.ok(hook.command.includes(path.join(home, '.local/bin/xieshu-hook')));
    assert.ok(hook.command.includes(` stop-guard --agent ${agent} --scope user`));
    const cwd = path.dirname(config);
    const transcriptPath = path.join(f.dir, 'transcript.json');
    const run = (text, scope) => {
      if (antigravity) writeFileSync(transcriptPath, JSON.stringify({ type: 'PLANNER_RESPONSE', content: text }));
      const input = antigravity ? { workspacePaths: [cwd], conversationId: 'session', transcriptPath }
        : payload(f, text, { cwd });
      if (scope === 'user') return invoke(f, input, '/bin/sh', ['-c', hook.command], env);
      return cli(f, input, agent, { scope });
    };
    const allowed = { output: antigravity ? { decision: '' } : {}, stderr: '' };
    const blocked = antigravity ? 'continue' : 'block';
    const states = path.join(f.gitDir, 'xieshu-stop-guard');

    if (agent === 'codex') {
      const toml = path.join(env.CODEX_HOME, 'config.toml');
      manageStopGuardHooks('install', f.source, { statePath: f.filename, agents: [agent] });
      const file = path.join(f.source, configPath);
      const project = `[projects.${JSON.stringify(f.source)}]\ntrust_level = "trusted"\n`;
      const disabled = `[hooks.state.${JSON.stringify(file + ':stop:0:0')}]\nenabled = false\n`;
      for (const [reason, trust] of [['仓级 Hook 尚未授权', project], ['仓级 Hook 已禁用', project + disabled]]) {
        writeFileSync(toml, trust);
        assert.equal(run('', 'user').output.decision, blocked, reason + '时由用户级检查交卷');
        assert.equal(readFileSync(toml, 'utf8'), trust);
      }
    } else {
      assert.deepEqual(run('', 'user'), allowed);
      assert.equal(existsSync(states), false);
    }
    assert.equal(run('', 'directory').output.decision, blocked);
    const filename = path.join(states, readdirSync(states)[0]);
    if (agent !== 'codex') {
      const previous = readFileSync(filename, 'utf8');
      const mtime = statSync(filename).mtimeMs;
      assert.deepEqual(run('不同的末行', 'user'), allowed);
      assert.equal(readFileSync(filename, 'utf8'), previous);
      assert.equal(statSync(filename).mtimeMs, mtime);
    }

    if (antigravity) {
      const disabled = JSON.parse(localConfig);
      disabled['xieshu-stop-guard'].enabled = false;
      writeFileSync(config, JSON.stringify(disabled));
      assert.equal(run('', 'user').output.decision, blocked);
    }
    writeFileSync(config, '{malformed');
    assert.equal(run('', 'user').output.decision, blocked);
    writeFileSync(config, '{}');
    assert.equal(run('', 'user').output.decision, blocked);
    rmSync(config);
    assert.equal(run('', 'user').output.decision, blocked);
    const head = f.commit();
    assert.deepEqual(run(candidate(workflowId, head), 'user'), allowed);
    assert.equal(existsSync(filename), false);
  });
}

test('confirmed writer claim is read-only without any worktree config', async t => {
  const f = fixture(t);
  const head = f.commit();
  const claimsFile = path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite');
  const claim = { repository, gitDir: f.gitDir, workspaceIdentity: 'wt2:fixture', workflowId,
    sliceId: 'delivery', operationId: 'slice-' + 'a'.repeat(64), scopeDigest: 'b'.repeat(64) };
  assert.deepEqual(cli(f, payload(f, '')).output, {});
  const writer = await openWriterClaims(f.source);
  try {
    assert.equal(writer.acquire(claim).status, 'acquired');
    assert.deepEqual(cli(f, payload(f, '')).output, {});
    writer.beginLaunch(claim);
    assert.equal(writer.confirmLaunch(claim, 'session').status, 'confirmed');
    const previous = readFileSync(claimsFile);
    const mtime = statSync(claimsFile).mtimeMs;
    assert.equal(cli(f, payload(f, candidate(workflowId, head))).output.decision, 'block');
    assert.deepEqual(cli(f, payload(f, candidate(workflowId + '/delivery', head))), { output: {}, stderr: '' });
    assert.deepEqual(readFileSync(claimsFile), previous);
    assert.equal(statSync(claimsFile).mtimeMs, mtime);
    assert.equal(existsSync(path.join(f.gitDir, 'config.worktree')), false);
  } finally {
    writer.close();
  }
});

// Stop 延迟指标量的是进程冷启动耗时，共享机器上其它会话的负载会让它成倍波动。
// 只在负载可控的运行器（CI，或显式要求）上测量，并重复 5 轮各 10 次取各轮 P95 的中位数。
// 保留 200ms 优化目标：<=200ms 正常，(200ms, 300ms] 输出可见告警并通过，严格 >300ms 失败。
const measureLatency = process.env.CI === 'true' || process.env.XIESHU_STOP_GUARD_LATENCY === '1';

test('Stop 门禁单次调用的 P95 中位数目标 200ms、上限 300ms', { skip: measureLatency ? false : '仅在 CI 或 XIESHU_STOP_GUARD_LATENCY=1 时测量' },
  async t => {
    const f = fixture(t);
    const head = f.commit();
    const claim = { repository, gitDir: f.gitDir, workspaceIdentity: 'wt2:fixture', workflowId,
      sliceId: 'delivery', operationId: 'slice-' + 'a'.repeat(64), scopeDigest: 'b'.repeat(64) };
    const writer = await openWriterClaims(f.source);
    try {
      assert.equal(writer.acquire(claim).status, 'acquired');
      writer.beginLaunch(claim);
      assert.equal(writer.confirmLaunch(claim, 'session').status, 'confirmed');
      const allowed = payload(f, candidate(workflowId + '/delivery', head));
      const rounds = Array.from({ length: 5 }, () => {
        const times = Array.from({ length: 10 }, () => {
          const start = performance.now();
          assert.deepEqual(cli(f, allowed), { output: {}, stderr: '' });
          return performance.now() - start;
        }).sort((a, b) => a - b);
        return times[Math.ceil(times.length * 0.95) - 1];
      }).sort((a, b) => a - b);
      const median = rounds[Math.floor(rounds.length / 2)];
      t.diagnostic(`每轮 10 次 Stop CLI 调用，各轮 P95 ${rounds.map(ms => ms.toFixed(1)).join(' / ')} ms，` +
        `中位数 ${median.toFixed(1)} ms，load average ${os.loadavg().map(value => value.toFixed(2)).join(' / ')}`);
      assertStopLatencyBudget(
        evaluateLocalStopLatency({ medianP95: median, roundP95s: rounds }),
        { diagnostic: message => t.diagnostic(message) },
      );
    } finally {
      writer.close();
    }
  });

test('legacy claim without a binding falls back to the role inference and ignores leftover private config', async t => {
  const f = fixture(t);
  const head = f.commit();
  // 残留的工作树私有配置不再参与核对：换角色、写坏配置或删掉它，交卷自检都只读 claim。
  const config = path.join(f.gitDir, 'config.worktree');
  const claim = { repository, gitDir: f.gitDir, workspaceIdentity: 'wt2:fixture', workflowId,
    sliceId: 'delivery', operationId: 'delivery-fixture', scopeDigest: 'b'.repeat(64) };
  const writer = await openWriterClaims(f.source);
  t.after(() => writer.close());
  assert.equal(writer.acquire(claim).status, 'acquired');
  writer.beginLaunch(claim);
  assert.equal(writer.confirmLaunch(claim, 'session').status, 'confirmed');
  for (const configText of [undefined, '[xieshu]\n\trole = delivery\n', '[xieshu]\n\tworkflowId = "bad id"\n']) {
    if (configText) writeFileSync(config, configText);
    const result = cli(f, payload(f, ''));
    assert.equal(result.output.decision, 'block');
    assert.match(result.output.reason, new RegExp(candidate(workflowId, head)));
    assert.deepEqual(cli(f, payload(f, candidate(workflowId, head))).output, {});
    if (configText) assert.equal(readFileSync(config, 'utf8'), configText);
    else assert.equal(existsSync(config), false);
  }
});

test('project CLI installs idempotently in both scopes and preserves pre-existing Orca and clarification hooks', t => {
  const f = fixture(t);
  const home = path.join(f.dir, 'isolated-home');
  mkdirSync(home);
  const orca = { type: 'command', command: 'orca hook stop', timeout: 4 };
  const clarification = { type: 'command', command: ': xieshu-clarification-hook; run-clarification' };
  const grouped = { hooks: { Stop: [{ matcher: '', hooks: [orca] }, { hooks: [] }],
    UserPromptSubmit: [{ hooks: [clarification] }] }, customConfig: true };
  const antigravity = { orca: { Stop: [orca] }, 'xieshu-clarification': { PreInvocation: [clarification] } };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [projectScript, 'stop-guard-hooks', ...args],
    { cwd: f.tree, encoding: 'utf8', env: { ...process.env, HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
      XIESHU_PROJECT_STATE: f.filename } }));
  for (const [target, scope, agyFile] of [[home, '--user', '.gemini/config/hooks.json'], [f.tree, f.tree, '.agents/hooks.json']]) {
    const files = new Map([['.claude/settings.json', grouped], ['.codex/hooks.json', grouped], [agyFile, antigravity]]);
    for (const [file, config] of files) {
      const filename = path.join(target, file);
      mkdirSync(path.dirname(filename), { recursive: true });
      writeFileSync(filename, JSON.stringify(config));
    }
    assert.equal(cli('status', scope).installed, false);
    assert.equal(cli('install', scope).installed, true);
    const installed = [...files.keys()].map(file => readFileSync(path.join(target, file), 'utf8'));
    if (scope === '--user') {
      for (const [index, file] of [...files.keys()].entries()) {
        assert.match(installed[index], /--scope user/);
        writeFileSync(path.join(target, file), installed[index].replace(' --scope user', ''));
      }
      assert.equal(cli('status', scope).installed, true);
    } else {
      for (const config of installed) assert.doesNotMatch(config, /--scope user/);
    }
    assert.equal(cli('install', scope).installed, true);
    assert.deepEqual([...files.keys()].map(file => readFileSync(path.join(target, file), 'utf8')), installed);
    assert.ok(installed.every(text => text.match(/xieshu-stop-guard-hook/g)?.length === 1));
    const agy = JSON.parse(installed[2])['xieshu-stop-guard'].Stop[0];
    const result = execFileSync('sh', ['-c', agy.command], { cwd: path.dirname(path.join(target, agyFile)),
      input: '{}', encoding: 'utf8' });
    assert.deepEqual(JSON.parse(result), { decision: '' });
    assert.equal(cli('uninstall', scope).installed, false);
    for (const [file, config] of files) {
      assert.deepEqual(JSON.parse(readFileSync(path.join(target, file), 'utf8')), config);
    }
    assert.equal(cli('uninstall', scope).installed, false);
  }
  for (const file of ['.claude/settings.json', '.codex/hooks.json', '.agents/hooks.json']) {
    const config = readFileSync(path.join(root, file), 'utf8');
    assert.match(config, /xieshu-clarification-hook/);
    assert.match(config, /xieshu-stop-guard-hook/);
    assert.ok(!config.includes(root));
  }
});

test('Stop installer plans and applies only the selected adapter', t => {
  const f = fixture(t);
  const options = { statePath: f.filename, controlRoot: root, agents: ['claude'] };

  const plan = planStopGuardHooks('install', f.tree, options);
  assert.equal(plan.agents.claude.change, 'install');
  assert.deepEqual(Object.keys(plan.agents), ['claude']);
  assert.equal(existsSync(path.join(f.tree, '.claude', 'settings.json')), false);

  const applied = manageStopGuardHooks('install', f.tree, options);
  assert.equal(applied.agents.claude.status, 'pass');
  assert.deepEqual(Object.keys(applied.agents), ['claude']);
  assert.equal(existsSync(path.join(f.tree, '.codex', 'hooks.json')), false);
  assert.equal(existsSync(path.join(f.tree, '.agents', 'hooks.json')), false);
});

test('交卷前健康只读区分任务绑定、有效安装、插件停用，逐端保留两种作用域', async t => {
  const {default: provider} = await import('../src/control/gate-providers/agent-stop-guard.mjs');
  const f = fixture(t);
  const homeDir = path.join(f.dir, 'home');
  mkdirSync(homeDir);
  const options = {statePath: f.filename, homeDir, env: {}};
  const context = {...options, registration: {profile: {repository}}, tree: {path: f.tree}};
  const health = () => provider.health(context);
  const missing = await health();
  assert.equal(missing.status, 'invalid');
  assert.equal(missing.evidence.binding.status, 'invalid');
  assert.deepEqual(readdirSync(homeDir), []);
  await f.bind('slice', 'slice1');
  const uninstalled = await health();
  assert.equal(uninstalled.evidence.binding.expectedId, workflowId + '/slice1');
  assert.equal(uninstalled.status, 'uninstalled');
  manageStopGuardHooks('install', f.tree, {...options, agents: ['codex']});
  manageStopGuardHooks('install', f.tree, {...options, user: true, agents: ['claude', 'antigravity']});
  const installed = await health();
  assert.equal(installed.status, 'pending');
  for (const agent of ['codex', 'claude', 'antigravity']) {
    assert.equal(installed.evidence.hooks.user.agents[agent].status, agent === 'codex' ? 'missing' : 'pass');
    assert.equal(installed.evidence.hooks.repository.agents[agent].status, agent === 'codex' ? 'pass' : 'missing');
  }
  const antigravityConfig = installed.evidence.hooks.repository.agents.antigravity.configPath;
  mkdirSync(path.dirname(antigravityConfig), {recursive: true});
  for (const config of ['{malformed', '{"xieshu-stop-guard":{"enabled":false}}']) {
    writeFileSync(antigravityConfig, config);
    const fallback = await health();
    assert.equal(fallback.status, 'pending');
    assert.match(fallback.detail, /antigravity 用户级已安装/);
  }
  await f.bind('delivery');
  const mismatched = await provider.health({...context, tree: {...context.tree, linkedIssue: 17, branch: 'refs/heads/xieshu/wrong'}});
  assert.equal(mismatched.evidence.binding.status, 'invalid');
  // 任务绑定里的建树基准损坏：配置失效，不降级成待验证。
  const database = new DatabaseSync(path.join(f.source, '.git', 'xieshu-v2', 'writer-claims.sqlite'));
  try { database.exec("UPDATE writer_bindings SET base_sha='not-a-sha'"); } finally { database.close(); }
  const broken = await health();
  assert.equal(broken.status, 'invalid');
  assert.match(broken.evidence.binding.detail, /建树基准 SHA 无效/);
  await setSetting('guards.stop.enabled', false, {filename: f.filename, repository});
  const files = [f.filename,
    ...Object.values(installed.evidence.hooks).flatMap(({agents}) =>
      Object.values(agents).filter(row => row.installed).map(row => row.configPath))];
  const before = files.map(file => readFileSync(file));
  const disabled = await health();
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.inactive, true);
  assert.equal(disabled.evidence.binding.status, 'invalid');
  assert.deepEqual(files.map(file => readFileSync(file)), before);
  assert.equal(existsSync(path.join(f.gitDir, 'xieshu-stop-guard')), false);
  assert.equal(existsSync(path.join(f.gitDir, 'config.worktree')), false);
});

test('Stop CLI reads the project guard setting across archive retirement', async t => {
  const f = fixture(t);
  await f.bind();
  const store = openProjectStore(f.filename);
  try {
    const {projectId} = store.projectIdentity(repository);
    const migration = phase => store.putConfigMigration({migrationKey: 'container-config-v1', phase});
    store.putProjectConfig(projectId, {set: {'guards.stop.enabled': false}}, {expectedRevision: 0});
    migration('cutover-frozen');
    const db = new DatabaseSync(f.filename);
    t.after(() => db.close());
    db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
      INSERT INTO flow_plugins VALUES('agent-stop-guard', 'repository:${repository}', '{"enabled":true}');`);
    assert.deepEqual(cli(f, payload(f, '')).output, {});
    migration('retired');
    db.exec('DROP TABLE flow_plugins');
    assert.deepEqual(cli(f, payload(f, '')).output, {});
    store.putProjectConfig(projectId, {unset: ['guards.stop.enabled']}, {expectedRevision: 1});
    assert.equal(cli(f, payload(f, '')).output.decision, 'block');
  } finally { store.close(); }
});

test('bin/stop-guard-hook.mjs preserves Antigravity protocol fallback when parseArgs fails', () => {
  const hookScript = fileURLToPath(new URL('../bin/stop-guard-hook.mjs', import.meta.url));
  for (const args of [['--agent', 'antigravity', '--unknown-flag'], ['--agent=antigravity', '--unknown-flag']]) {
    const res = spawnSync(process.execPath, [hookScript, ...args], {
      input: '{}',
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(JSON.parse(res.stdout), {decision: ''});
  }
});
