import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { listFlowPlugins, setFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { dispatchWorktreeHooks } from '../src/control/project-precommit.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { precommitGate } from '../src/control/precommit-gate.mjs';
import {
  evaluateStopGuard, extractAssistantTextFromTranscript, formatStopOutput, parseStopPayload,
} from '../src/domain/stop-guard-hook.mjs';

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

function fixture(t, { extension = true } = {}) {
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
  if (extension) git(source, 'config', 'extensions.worktreeConfig', 'true');
  git(source, 'worktree', 'add', '-qb', 'xieshu/' + workflowId, tree);
  const gitDir = git(tree, 'rev-parse', '--absolute-git-dir');
  const baseSha = git(tree, 'rev-parse', 'HEAD');
  const store = openProjectStore(filename);
  store.put({ profile: { repository }, state: 'active' });
  store.close();
  return {
    dir, source, tree, filename, gitDir, baseSha,
    bind(role = 'delivery', sliceId) {
      git(tree, 'config', '--worktree', 'xieshu.role', role);
      git(tree, 'config', '--worktree', 'xieshu.workflowId', workflowId);
      if (sliceId) git(tree, 'config', '--worktree', 'xieshu.sliceId', sliceId);
    },
    commit() {
      writeFileSync(path.join(tree, 'tracked'), 'second\n');
      git(tree, 'commit', '-qam', 'candidate');
      return git(tree, 'rev-parse', 'HEAD');
    },
  };
}

function cli(f, input, agent = 'codex', filename = f.filename) {
  const result = spawnSync(process.execPath, [script, '--agent', agent], {
    cwd: f.dir, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8',
    env: { ...process.env, XIESHU_PROJECT_STATE: filename }, timeout: 5000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return { output: JSON.parse(result.stdout), stderr: result.stderr };
}

function payload(f, text, opts = {}) {
  return { cwd: f.tree, session_id: 'session', last_assistant_message: text, ...opts };
}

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
  const target = { tree: { path: f.tree }, resource: { gitDir: f.gitDir, repository } };
  const mounted = await dispatchWorktreeHooks({ target, role: 'delivery', workflowId, baseSha: f.baseSha }, { enabled: () => true });
  assert.equal(mounted.status, 'mounted', mounted.detail);
  assert.equal(git(f.tree, 'config', '--worktree', '--get', 'xieshu.baseSha'), f.baseSha);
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
  f.bind('governance');
  assert.deepEqual(cli(f, payload(f, valid), 'claude').output, {});
  assert.deepEqual(cli(f, payload(f, ''), 'claude').output.decision, 'block');
  f.bind('slice', 'docs');
  assert.deepEqual(cli(f, payload(f, candidate(workflowId + '/docs', head))).output, {});

  const runGit = (cwd, args, { missing } = {}) => {
    try { return git(cwd, ...args); }
    catch (error) {
      if (!missing || error.status !== 1) throw error;
    }
  };
  await precommitGate('uninstall', { target: f.tree }, runGit);
  assert.throws(() => git(f.tree, 'config', '--worktree', '--get', 'xieshu.baseSha'), { status: 1 });
  assert.deepEqual(cli(f, payload(f, '')).output, {});
});

test('CLI reads only final assistant transcript content using each runtime protocol', t => {
  const f = fixture(t);
  f.bind();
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
  const released = cli(f, continuing, 'antigravity');
  assert.deepEqual(released.output, { decision: '' });
  assert.equal(JSON.parse(released.stderr).event, 'consecutive-block-limit');
});

test('CLI silently skips unmanaged trees, disabled plugin, malformed input and unavailable state', async t => {
  const f = fixture(t);
  f.bind();
  const silent = (input, agent, filename) => assert.deepEqual(cli(f, input, agent, filename), { output: {}, stderr: '' });
  silent(payload(f, '', { cwd: f.source }));
  silent(payload(f, '', { cwd: f.dir }));
  silent(payload(f, '', { cwd: path.join(f.dir, 'not-a-tree') }));
  silent('{malformed');
  silent(payload(f, '', { session_id: 42 }));
  silent(payload(f, ''), 'codex', path.join(f.dir, 'missing.sqlite'));
  const corrupt = path.join(f.dir, 'corrupt.sqlite');
  writeFileSync(corrupt, 'not SQLite');
  silent(payload(f, ''), 'codex', corrupt);
  git(f.tree, 'branch', '-m', 'xieshu/clarification/research');
  silent(payload(f, ''));
  git(f.tree, 'branch', '-m', 'xieshu/' + workflowId);
  await setFlowPluginEnabled('agent-stop-guard', false, { filename: f.filename, repository });
  silent(payload(f, ''));
  assert.equal(existsSync(path.join(f.gitDir, 'xieshu-stop-guard')), false);
  const enabled = await setFlowPluginEnabled('agent-stop-guard', true, { filename: f.filename, repository });
  assert.equal(enabled.enabled, true);
  const listed = await listFlowPlugins({ filename: f.filename, repository });
  assert.equal(listed.plugins.find(row => row.id === 'agent-stop-guard').enabled, true);
  assert.equal(cli(f, payload(f, '')).output.decision, 'block');
});

test('counter isolates sessions, allows third and later attempts, and clears after valid completion', t => {
  const f = fixture(t);
  f.bind();
  const head = f.commit();
  const attempt = (extra = {}) => cli(f, payload(f, '', extra));
  assert.deepEqual(attempt({ stop_hook_active: true }).output, {});
  assert.equal(attempt().output.decision, 'block');
  const states = path.join(f.gitDir, 'xieshu-stop-guard');
  const [state] = readdirSync(states);
  assert.equal(statSync(path.join(states, state)).mode & 0o777, 0o600);
  assert.equal(attempt({ stop_hook_active: true }).output.decision, 'block');
  for (const continuation of [true, false]) {
    const third = attempt({ stop_hook_active: continuation });
    assert.deepEqual(third.output, {});
    assert.deepEqual(JSON.parse(third.stderr), {
      hook: 'xieshu-stop-guard-hook', event: 'consecutive-block-limit', expectedId: workflowId, limit: 2,
    });
  }
  assert.equal(attempt({ session_id: 'another-session' }).output.decision, 'block');
  assert.deepEqual(cli(f, payload(f, candidate(workflowId, head))).output, {});
  assert.equal(attempt().output.decision, 'block');
  assert.equal(git(f.tree, 'status', '--porcelain=v1'), '');
  assert.equal(git(f.tree, 'rev-parse', 'HEAD'), head);
});

test('confirmed writer claim is read-only when worktree config is disabled, with P95 below 200 ms', async t => {
  const f = fixture(t, { extension: false });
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
    const times = Array.from({ length: 10 }, () => {
      const start = performance.now();
      assert.deepEqual(cli(f, payload(f, candidate(workflowId + '/delivery', head))), { output: {}, stderr: '' });
      return performance.now() - start;
    }).sort((a, b) => a - b);
    const p95 = times[Math.ceil(times.length * 0.95) - 1];
    t.diagnostic(`10 Stop CLI invocations, P95 ${p95.toFixed(1)} ms`);
    assert.ok(p95 < 200, `P95 ${p95.toFixed(1)} ms`);
    assert.deepEqual(readFileSync(claimsFile), previous);
    assert.equal(statSync(claimsFile).mtimeMs, mtime);
    assert.equal(existsSync(path.join(f.gitDir, 'config.worktree')), false);
  } finally {
    writer.close();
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
    { cwd: f.tree, encoding: 'utf8', env: { ...process.env, HOME: home, XIESHU_PROJECT_STATE: f.filename } }));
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
