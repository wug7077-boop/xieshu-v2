import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { readCandidate, sendFeedback } from '../src/agents/orca.mjs';

const workflowId = 'pilot-workflow';
const sessionId = '00000000-0000-4000-8000-000000000011';
const identity = 'wt2:local:00000000-0000-4000-8000-000000000012';
const projectId = 'github:wug7077-boop/xieshu-v2-pilot';
const repository = 'wug7077-boop/xieshu-v2-pilot';
const branch = 'pilot/single-pr';
const originalEnv = {};
let root;
let tree;
let head;

function git(args, cwd = tree) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function cliFixture({ finalText = `XIESHU_CANDIDATE ${workflowId} ${head}`, done = true,
  bound = true, sessions = [sessionId], reportedMessage = null } = {}) {
  return async (exe, args, options) => {
    if (exe === 'git') {
      if (args[0] === 'remote') return { stdout: 'git@github.com:wug7077-boop/xieshu-v2-pilot.git\n' };
      return { stdout: execFileSync(exe, args, { ...options, encoding: 'utf8' }) };
    }
    if (args[0] === 'worktree' && args[1] === 'show') return JSON.stringify({ ok: true, result: { worktree: {
      id: 'repo-id::/tmp/pilot', identity: { key: identity }, repoId: 'repo-id',
      projectId, path: tree, branch: `refs/heads/${branch}`, head,
    } } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: sessions.map(id => ({
      orcaSessionId: id, worktreeId: 'repo-id::/tmp/pilot', state: done ? 'done' : 'working',
    })) } });
    if (args[0] === 'agent' && args[1] === 'show') return JSON.stringify({ ok: true, result: {
      orcaSessionId: sessionId,
      places: [{ worktreeId: bound ? 'repo-id::/tmp/pilot' : 'other-worktree', state: done ? 'done' : 'working' }],
    } });
    if (args[0] === 'agent' && args[1] === 'read') return JSON.stringify({ ok: true, result: {
      orcaSessionId: sessionId, state: done ? 'done' : 'working',
      entries: [{ kind: 'message', role: 'assistant', text: finalText, messageId: null },
        ...(reportedMessage ? [{ kind: 'message', role: 'user', text: reportedMessage, messageId: 'msg_recovered' }] : [])],
    } });
    throw new Error(`unexpected Orca command: ${args.join(' ')}`);
  };
}

function input(commandRunner, overrides = {}) {
  return { workflowId, workspaceIdentity: identity, sessionId, repository, branch, commandRunner, ...overrides };
}

beforeEach(async () => {
  originalEnv.PILOT_WORKTREE = process.env.PILOT_WORKTREE;
  originalEnv.V2_RECEIPT_DIR = process.env.V2_RECEIPT_DIR;
  root = await mkdtemp(path.join(os.tmpdir(), 'xs-orca-adapter-'));
  tree = path.join(root, 'pilot');
  execFileSync('git', ['init', '-b', branch, tree], { encoding: 'utf8' });
  git(['config', 'user.email', 'adapter-test@example.invalid']);
  git(['config', 'user.name', 'Adapter Test']);
  await writeFile(path.join(tree, 'sample.txt'), 'fixture\n');
  git(['add', 'sample.txt']);
  git(['commit', '-m', 'fixture']);
  head = git(['rev-parse', 'HEAD']);
  process.env.PILOT_WORKTREE = tree;
});

afterEach(async () => {
  if (originalEnv.PILOT_WORKTREE === undefined) delete process.env.PILOT_WORKTREE;
  else process.env.PILOT_WORKTREE = originalEnv.PILOT_WORKTREE;
  if (originalEnv.V2_RECEIPT_DIR === undefined) delete process.env.V2_RECEIPT_DIR;
  else process.env.V2_RECEIPT_DIR = originalEnv.V2_RECEIPT_DIR;
  await rm(root, { recursive: true, force: true });
});

test('reads the last line of the final completed assistant answer and accepts repository slug', async () => {
  const result = await readCandidate(input(cliFixture({
    finalText: `已通过验证并提交。\n\nXIESHU_CANDIDATE ${workflowId} ${head}`,
  })));
  assert.deepEqual(result, { sha: head, reportId: `${sessionId}#entry:0:${head}` });
});

test('uses only the final answer last line and returns null for missing, repeated, unfinished, or stale candidates', async () => {
  const earlierOnly = `XIESHU_CANDIDATE ${workflowId} ${head}\n这不是最终标记行`;
  assert.equal(await readCandidate(input(cliFixture({ finalText: earlierOnly }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: 'Done.' }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: `XIESHU_CANDIDATE ${workflowId} ${head}` })), head), null);
  assert.equal(await readCandidate(input(cliFixture({ done: false }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: `XIESHU_CANDIDATE ${workflowId} ${'f'.repeat(40)}` }))), null);
});

test('rejects a non-unique or unbound session and repository or branch mismatch', async () => {
  await assert.rejects(readCandidate(input(cliFixture({ sessions: [sessionId, 'other-session'] }))), /not unique/);
  await assert.rejects(readCandidate(input(cliFixture({ bound: false }))), /not bound/);
  await assert.rejects(readCandidate(input(cliFixture(), { repository: 'someone/else' })), /repository mismatch/);
  await assert.rejects(readCandidate(input(cliFixture(), { branch: 'other' })), /branch/);
});

test('throws on a mismatched Orca identity before reading a session', async () => {
  const runner = async (_exe, args) => {
    if (args[0] === 'worktree') return JSON.stringify({ result: { worktree: {
      id: 'wrong', identity: { key: 'wt2:local:wrong' }, projectId, path: tree,
    } } });
    throw new Error(`unexpected call after identity mismatch: ${args.join(' ')}`);
  };
  await assert.rejects(readCandidate(input(runner)), /identity mismatch/);
});

test('sends once with ordinary send behind an exclusive receipt and stores the local message id', async () => {
  const receipts = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = receipts;
  const calls = [];
  const fixture = cliFixture();
  const commandRunner = async (exe, args, options) => {
    if (args[0] !== 'orchestration') return fixture(exe, args, options);
    calls.push(args);
    assert.equal(args[1], 'send');
    assert.equal(args.includes('--retry-request'), false);
    return JSON.stringify({ result: { mutation: { requestId: 'native-request-1' }, message: { id: 'msg_feedback_1' } } });
  };
  const feedbackInput = input(commandRunner);
  const receipt = { key: 'check-h1', sha: head, pr: 1, checkUrl: 'https://example.invalid/check', summary: 'failed' };
  assert.deepEqual(await sendFeedback(feedbackInput, receipt), { messageId: 'msg_feedback_1' });
  assert.deepEqual(await sendFeedback(feedbackInput, receipt), { messageId: 'msg_feedback_1' });
  assert.equal(calls.length, 1);
  const files = await readdir(receipts);
  assert.equal(files.length, 1);
  const saved = JSON.parse(await readFile(path.join(receipts, files[0]), 'utf8'));
  assert.equal(saved.state, 'complete');
  assert.equal(saved.messageId, 'msg_feedback_1');
  assert.match(saved.body, new RegExp(`XIESHU_CANDIDATE ${workflowId} <完整SHA>`));
  assert.match(saved.body, /不要推送远端，也不要自行创建 PR/);
});

test('never resends an uncertain ordinary send and rereads the original session', async () => {
  const receipts = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = receipts;
  let sendCount = 0;
  let readCount = 0;
  const fixture = cliFixture();
  const feedbackInput = input(async (exe, args, options) => {
    if (args[0] === 'agent' && args[1] === 'read') readCount++;
    if (args[0] === 'orchestration' && args[1] === 'send') { sendCount++; throw new Error('simulated lost response'); }
    return fixture(exe, args, options);
  });
  const receipt = { key: 'check-lost', sha: head, summary: 'ok' };
  await assert.rejects(sendFeedback(feedbackInput, receipt), /lost response/);
  await assert.rejects(sendFeedback(feedbackInput, receipt), /outcome is unresolved/);
  assert.equal(sendCount, 1);
  assert.equal(readCount, 2);
});

test('recovers a matching original session message without another send', async () => {
  const receipts = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = receipts;
  const fixture = cliFixture();
  let sentBody;
  const feedbackInput = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sentBody = args[args.indexOf('--body') + 1];
      throw new Error('simulated lost response');
    }
    if (args[0] === 'agent' && args[1] === 'read' && sentBody) {
      return JSON.stringify({ result: { orcaSessionId: sessionId, state: 'done', entries: [
        { kind: 'message', role: 'user', text: sentBody, messageId: 'msg_recovered' },
      ] } });
    }
    return fixture(exe, args, options);
  });
  const receipt = { key: 'check-recover', sha: head };
  await assert.rejects(sendFeedback(feedbackInput, receipt), /simulated lost response/);
  assert.deepEqual(await sendFeedback(feedbackInput, receipt), { messageId: 'msg_recovered' });
});

test('requires an explicit local feedback receipt directory before sending', async () => {
  delete process.env.V2_RECEIPT_DIR;
  await assert.rejects(sendFeedback(input(cliFixture()), { key: 'k', sha: head }), /V2_RECEIPT_DIR/);
});
