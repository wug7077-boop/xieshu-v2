import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { nativeWriteUnsent, orca } from '../src/agents/native-orca.mjs';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { observeBoundCandidate, observeDeliveryCandidate, readCandidate, reconcileFeedback, sendFeedback } from '../src/agents/orca.mjs';
import { createOrcaRun, recoverOrcaRun, startOrcaWorker } from '../src/agents/worker-dispatch.mjs';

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

test('#309 native errors retain explicit pre-effect refusal from Orca', async () => {
  const envelope = JSON.stringify({ok: false, error: {code: 'session_caller_chat_not_declarable',
    message: 'A named chat is not a caller. No effects were applied.', data: {effectsApplied: false}}});
  for (const run of [async () => envelope, async () => { throw Object.assign(new Error('nonzero exit'), {stdout: envelope}); }]) {
    await assert.rejects(orca(run, ['orchestration', 'worker-start', '--from', 'orca_session_id:' + sessionId]),
      {nativeCode: 'session_caller_chat_not_declarable', effectsApplied: false});
  }
});

test('#448 nativeWriteUnsent accepts clean unsent/no-effects proofs and rejects contradictory evidence', async () => {
  const runEnvelope = envelope => async () => JSON.stringify(envelope);
  for (const [args, data] of [
    [['worktree', 'create'], {requestSent: false}],
    [['worktree', 'create'], {effectsApplied: false, receipt: {}}],
    [['orchestration', 'worker-start'], {requestSent: false}],
    [['orchestration', 'worker-start'], {effectsApplied: false}],
    [['orchestration', 'run-create'], {requestSent: false}],
  ]) {
    await assert.rejects(orca(runEnvelope({ok: false, error: {code: 'transport_unavailable', message: 'unsent', data}}), args),
      error => nativeWriteUnsent(error) === true);
  }
  assert.equal(nativeWriteUnsent(Object.assign(new Error('spawn'), {code: 'ENOENT', syscall: 'spawn orca-ide'})), true);
  assert.equal(nativeWriteUnsent(Object.assign(new Error('open'), {code: 'ENOENT', syscall: 'open'})), false);

  for (const [args, envelope] of [
    [['worktree', 'create'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, requestId: 'req-1'}}}],
    [['worktree', 'create'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, operationId: 'op-1'}}}],
    [['worktree', 'create'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, worktree: {id: 'r::/p'}}}}],
    [['worktree', 'create'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, effectsApplied: true}}}],
    [['orchestration', 'worker-start'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, turnStart: 'observed'}}}],
    [['orchestration', 'worker-start'], {ok: false, error: {code: 'x', message: 'm', data: {effectsApplied: false, turnStart: true}}}],
    [['orchestration', 'worker-start'], {ok: false, error: {code: 'x', message: 'm', data: {effectsApplied: false, recovery: {orchestrationRequestId: 'req-2'}}}}],
    [['orchestration', 'worker-start'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, recovery: {disposition: 'outcome_unknown'}}}}],
    [['orchestration', 'worker-start'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false}}, result: {mutation: {requestId: 'req-3'}}}],
    [['orchestration', 'run-create'], {ok: false, error: {code: 'x', message: 'm', data: {requestSent: false, operationId: 'op-2'}}}],
  ]) {
    await assert.rejects(orca(runEnvelope(envelope), args), error => nativeWriteUnsent(error) === false);
  }
});

test('run-create keeps the same recovery identities on successful and failed envelopes', async () => {
  for (const [result, expected] of [
    [{run: {id: 'run_42'}}, {runId: 'run_42'}],
    [{runId: 'run_42'}, {runId: 'run_42'}],
    [{requestId: 'req_42'}, {requestId: 'req_42'}],
  ]) {
    const invoke = async () => JSON.stringify({ok: false, id: 'transport', result, error: {data: {requestSent: false}}});
    await assert.rejects(createOrcaRun('term_service', 'test', tree, invoke), error => {
      assert.deepEqual(error.receipt, expected);
      return !nativeWriteUnsent(error);
    });
  }
});

test('#389 A2 run-create uses the mutation key independently of the transport envelope', async () => {
  const requestId = '92a03510-2c39-40a0-b9c1-0d9a015fd884';
  const invoke = fields => createOrcaRun('term_service', 'xieshu:issue:operation', tree, async () => {
    throw Object.assign(new Error('exit 1'), {stderr: JSON.stringify({ok: false, id: 'local', ...fields})});
  });
  for (const fields of [
    {error: {data: {orchestrationRequestId: requestId, requestId: 'transport'}}},
    {error: {data: {orchestrationRequestId: requestId, receipt: {requestId: 'transport'}}}},
    {error: {data: {receipt: {requestId: 'transport'}}}, result: {mutation: {requestId}}},
    {error: {data: {recovery: {orchestrationRequestId: requestId}}}},
    {result: {mutation: {requestId}}},
  ]) {
    await assert.rejects(invoke(fields), {receipt: {requestId}});
  }
  await assert.rejects(invoke({error: {message: 'request ' + requestId}}), error => !error.receipt);
});

test('#389 A2 an incomplete or inconsistent Run response keeps its mutation key for readback', async () => {
  const coordinator = 'term_service-389';
  const objective = 'xieshu:issue-example:operation-example';
  const requestId = 'b90c137a-859b-4fa7-bf91-921bd39580ec';
  const run = {id: 'run_original', coordinator_handle: coordinator, objective};
  for (const response of [{}, {run: {...run, id: ' '}}, {run, runId: 'run_other'},
    {run: {...run, coordinator_handle: 'term_other'}}, {run: {...run, objective: 'another goal'}}]) {
    const invoke = async () => JSON.stringify({id: 'transport', ok: true, result: {...response, mutation: {requestId}}});
    await assert.rejects(createOrcaRun(coordinator, objective, tree, invoke), {receipt: {requestId}});
  }
});

test('#389 A2 malformed pending identities cannot select an unbound Run or change the lookup command', async () => {
  const pending = {coordinator: 'term_service', objective: 'xieshu:issue:operation', requestId: 'request-1'};
  const unexpected = async () => assert.fail('invalid input reached Orca');
  for (const invalid of [{requestId: '--help'}, {requestId: null}, {coordinator: null}, {objective: ''}]) {
    await assert.rejects(recoverOrcaRun({...pending, ...invalid}, tree, unexpected), /无效|必填/);
  }
});

test('#309 creates a Run with a validated coordinator, objective and native receipt', async t => {
  const objective = 'xieshu:issue-example:operation-example';
  const handle = 'term_service-309';
  const inherited = {ORCA_AGENT_SESSION_ID: sessionId, ORCA_AGENT_SESSION_SPAWN_TOKEN: 'stale-token',
    ORCA_STRUCTURED_SESSION: '1', ORCA_TERMINAL_HANDLE: 'term_old'};
  for (const [key, value] of Object.entries(inherited)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  function checkCaller(environment, expected) {
    for (const key of Object.keys(inherited)) assert.equal(environment[key], expected[key]);
  }
  for (const [coordinator, result] of [[handle, {run: {id: 'run_terminal'}}],
    ['orca_session_id:' + sessionId, {runId: 'run_chat'}]]) {
    const run = async (_program, args, cwd, {environment = process.env} = {}) => {
      assert.deepEqual(args, ['orchestration', 'run-create', '--from', coordinator, '--objective', objective, '--full',
        '--json', '--environment', 'local']);
      assert.equal(cwd, tree);
      checkCaller(environment, coordinator === handle ? {} : inherited);
      return JSON.stringify({ok: true, result});
    };
    assert.deepEqual(await createOrcaRun(coordinator, objective, tree, run), {runId: result.runId ?? result.run.id});
  }
  const unexpected = async () => assert.fail('invalid input reached Orca');
  await assert.rejects(createOrcaRun('chat-name', objective, tree, unexpected), /协调身份无效/);
  await assert.rejects(createOrcaRun('term_service', ' ', tree, unexpected), /目标必填/);
  await assert.rejects(createOrcaRun('term_service', objective, tree,
    async () => JSON.stringify({ok: true, result: {runId: ' '}})), /有效的 Run ID/);
  const requestId = 'ff30d4bc-551a-4996-b2c2-604a4a85fefb';
  const lookup = async (_program, args, cwd, {environment}) => {
    assert.deepEqual(args, ['orchestration', 'request-show', '--request', requestId, '--full', '--json', '--environment', 'local']);
    assert.equal(cwd, tree);
    checkCaller(environment, {});
    return JSON.stringify({ok: true, result: {requestId, method: 'orchestration.runCreate', state: 'completed',
      receipt: {run: {id: 'run_terminal', coordinator_handle: handle, objective}, mutation: {requestId}}}});
  };
  assert.equal(await recoverOrcaRun({coordinator: handle, objective, requestId}, tree, lookup), 'run_terminal');
  const runWorker = async (_program, args, cwd, {environment}) => {
    assert.deepEqual(args.slice(0, 2), ['orchestration', 'worker-start']);
    assert.deepEqual(args.slice(4, 8), ['--run', 'run_terminal', '--from', handle]);
    assert.equal(cwd, tree);
    checkCaller(environment, {});
    return JSON.stringify({ok: true, result: {receipt: {runId: 'run_terminal', taskId: 'task_started'}}});
  };
  const receipt = await startOrcaWorker({operationKey: 'worker-operation', agent: 'codex', brief: '原冻结简报',
    coordinator: handle, runId: 'run_terminal', target: {repoId: 'repo', id: 'repo::' + tree, path: tree, identity}}, runWorker);
  assert.deepEqual(receipt, {runId: 'run_terminal', taskId: 'task_started'});
});

function git(args, cwd = tree) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function cliFixture({ finalText = `XIESHU_CANDIDATE ${workflowId} ${head}`, done = true,
  bound = true, sessions = [sessionId], reportedMessage = null, earlierEntries = [], closed = false,
  truncated = false, listWorktreeId = 'repo-id::/tmp/pilot', historySessionId = sessionId,
  placeStates = [done ? 'done' : 'working'], laterEntries = [], history = {} } = {}) {
  return async (exe, args, options) => {
    if (exe === 'git') {
      if (args[0] === 'remote') return { stdout: 'git@github.com:wug7077-boop/xieshu-v2-pilot.git\n' };
      return { stdout: execFileSync(exe, args, { ...options, encoding: 'utf8' }) };
    }
    if (args[0] === 'worktree' && args[1] === 'show') return JSON.stringify({ ok: true, result: { worktree: {
      id: 'repo-id::/tmp/pilot', identity: { key: identity }, repoId: 'repo-id',
      projectId, path: tree, branch: `refs/heads/${branch}`, head,
    } } });
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { truncated, agents: sessions.map(id => ({
      orcaSessionId: id, worktreeId: listWorktreeId, state: placeStates[0],
    })) } });
    if (args[0] === 'agent' && args[1] === 'show') return JSON.stringify({ ok: true, result: {
      orcaSessionId: sessionId,
      places: closed ? [] : placeStates.map(state => ({
        worktreeId: bound ? 'repo-id::/tmp/pilot' : 'other-worktree', state,
      })),
    } });
    if (args[0] === 'agent' && args[1] === 'read') return JSON.stringify({ ok: true, result: {
      orcaSessionId: historySessionId, state: done ? 'done' : 'working',
      entries: [...earlierEntries, { kind: 'message', role: 'assistant', text: finalText, messageId: null },
        ...(reportedMessage ? [{ kind: 'message', role: 'user', text: reportedMessage, messageId: 'msg_recovered' }] : []),
        ...laterEntries], ...history,
    } });
    throw new Error(`unexpected Orca command: ${args.join(' ')}`);
  };
}

function input(commandRunner, overrides = {}) {
  return { workflowId, workspaceIdentity: identity, sessionId, repository, branch, commandRunner, ...overrides };
}

beforeEach(async () => {
  originalEnv.XIESHU_WRITER_BINDING = process.env.XIESHU_WRITER_BINDING;
  delete process.env.XIESHU_WRITER_BINDING;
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
  if (originalEnv.XIESHU_WRITER_BINDING === undefined) delete process.env.XIESHU_WRITER_BINDING;
  else process.env.XIESHU_WRITER_BINDING = originalEnv.XIESHU_WRITER_BINDING;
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

test('rechecks the full checkout only for a mismatch between valid HEADs', async t => {
  const stale = 'f'.repeat(40);
  for (const [label, snapshots, expectedWaits, error] of [
    ['aligns on second reread', [{head: stale}, {head: stale}, {}], [400, 800]],
    ['still diverges', [{head: stale}, {head: stale}, {head: stale}], [400, 800], 'Git HEAD and Orca worktree HEAD do not match'],
    ['invalid HEAD', [{head: 'short'}], [], 'Git HEAD and Orca worktree HEAD do not match'],
    ['wrong branch', [{head: stale, branch: 'other'}], [], 'Git and Orca branch do not match the requested branch'],
    ['wrong path', [{head: stale, path: root}], [], 'PILOT_WORKTREE does not resolve to the path returned by Orca for this identity'],
    ['branch changed on reread', [{head: stale}, {branch: 'other'}], [400], 'Git and Orca branch do not match the requested branch'],
  ]) {
    await t.test(label, async () => {
      const fixture = cliFixture();
      const waits = [];
      let shows = 0, gitHeads = 0;
      const runner = async (exe, args, options) => {
        const reply = await fixture(exe, args, options);
        if (exe === 'git' && args[1] === 'HEAD') gitHeads++;
        if (args[0] !== 'worktree') return reply;
        const response = JSON.parse(reply);
        Object.assign(response.result.worktree, snapshots[shows++]);
        return response;
      };
      const result = readCandidate(input(runner, {waitForHead: ms => waits.push(ms)}));
      if (error) await assert.rejects(result, {message: error});
      else assert.equal((await result).sha, head);
      assert.deepEqual(waits, expectedWaits);
      assert.equal(shows, snapshots.length);
      assert.equal(gitHeads, shows);
    });
  }
});

test('candidate watch bounds valid HEAD lag and stops immediately on a changed binding or invalid SHA', async t => {
  for (const [label, change, error] of [
    ['persistent lag', null, /HEAD do not match/],
    ['identity changed', {identity: {key: 'other'}}, /identity mismatch/],
    ['invalid head', {head: head.slice(0, 8)}, /HEAD do not match/],
  ]) {
    await t.test(label, async () => {
      const fixture = cliFixture();
      const waits = [];
      const runner = async (exe, args, options) => {
        assert.notEqual(args[0], 'agent');
        const reply = await fixture(exe, args, options);
        if (args[0] !== 'worktree') return reply;
        const response = JSON.parse(reply);
        response.result.worktree.head = 'f'.repeat(40);
        if (change && waits.length === 3) Object.assign(response.result.worktree, change);
        return response;
      };
      const watch = {heartbeat() {}, signal: new AbortController().signal};
      await assert.rejects(observeDeliveryCandidate(input(runner, {waitForHead: ms => waits.push(ms)}),
        undefined, tree, watch), error);
      if (change) assert.equal(waits.length, 3);
      else {
        const elapsed = waits.reduce((total, ms) => total + ms, 0);
        assert.ok(elapsed >= 43_000 && elapsed < 60_000);
      }
    });
  }
});

test('cancelling a candidate watch stops the HEAD wait before another checkout read', async () => {
  const controller = new AbortController();
  const fixture = cliFixture();
  let shows = 0;
  const runner = async (exe, args, options) => {
    assert.equal(options.signal, controller.signal);
    const reply = await fixture(exe, args, options);
    if (args[0] !== 'worktree') return reply;
    shows++;
    const response = JSON.parse(reply);
    response.result.worktree.head = 'f'.repeat(40);
    return response;
  };
  const watch = {heartbeat: () => controller.abort(), signal: controller.signal};
  await assert.rejects(observeDeliveryCandidate(input(runner), undefined, tree, watch), {name: 'AbortError'});
  assert.equal(shows, 1);
});

test('reads a completed candidate when its single panel remains working', async () => {
  const target = input(cliFixture({ placeStates: ['working'] }));
  const report = { reportFor: workflowId, sha: head, reportId: `${sessionId}#entry:0:${head}` };
  assert.deepEqual({
    candidate: await readCandidate(target),
    observation: await observeBoundCandidate(target),
  }, { candidate: { sha: head, reportId: report.reportId }, observation: { done: true, head, report } });
  assert.equal(await readCandidate(target, head), null);
});

test('a bound done panel and a final error identify one stopped turn even without history.state', async () => {
  const progress = {kind: 'message', role: 'assistant', text: '正在验证候选'};
  const error = {kind: 'error'};
  const stopped = {state: undefined, entries: [progress, error]};
  const sample = (history, options) => observeDeliveryCandidate(input(cliFixture({...options, history})));
  const first = await sample(stopped);
  assert.equal(first.head, head);
  assert.equal(first.candidate, null);
  assert.match(first.workerStopped, /^[a-f0-9]{64}$/);
  assert.deepEqual(await sample(stopped), first);
  assert.equal(await readCandidate(input(cliFixture({history: stopped}))), null);
  const next = await sample({...stopped, entries: [...stopped.entries, {kind: 'message', role: 'user', id: 'resume'}, error]});
  assert.notEqual(next.workerStopped, first.workerStopped);
  const old = {kind: 'message', role: 'assistant', text: `XIESHU_CANDIDATE ${workflowId} ${head}`};
  assert.equal((await sample({entries: [old, error]})).candidate, null);
  for (const [history, options] of [
    [{...stopped, truncated: true}], [{...stopped, hasMore: true}], [{...stopped, state: 'working'}],
    [stopped, {placeStates: ['working']}], [stopped, {placeStates: ['done', 'done']}],
    [{entries: [old, error, {kind: 'message', role: 'user', text: '继续'}]}],
    [{entries: [error, progress]}], [{entries: [{...progress, text: 'error'}]}],
    [{entries: [error, {...old, text: `XIESHU_CANDIDATE wrong-task ${head}`}]}],
  ]) assert.deepEqual(await sample(history, options), {head, candidate: null});
  await assert.rejects(sample(stopped, {bound: false}), /not bound/);
  await assert.rejects(sample(stopped, {truncated: true}), /not unique/);
  const resumed = await sample({entries: [error, {...old, id: 'resumed-report'}]}, {placeStates: ['working']});
  assert.deepEqual(resumed, {head, candidate: {sha: head, reportId: 'resumed-report'}});
});

test('does not treat a working panel as complete without the exact final candidate evidence', async () => {
  const cases = [
    { done: false },
    { laterEntries: [{ kind: 'message', role: 'user', text: 'follow-up' }] },
    { laterEntries: [{ kind: 'tool', role: 'assistant', text: 'tool result' }] },
    { finalText: 'Done.' },
    { finalText: `XIESHU_BLOCKED ${workflowId} blocked` },
    { finalText: `XIESHU_CANDIDATE other-workflow ${head}` },
    { finalText: `XIESHU_CANDIDATE ${workflowId} ${'f'.repeat(40)}` },
    { placeStates: ['error'] },
    { placeStates: ['working', 'working'] },
  ];
  for (const options of cases) {
    const target = input(cliFixture({ placeStates: ['working'], ...options }));
    assert.equal(await readCandidate(target), null, JSON.stringify(options));
    assert.deepEqual(await observeBoundCandidate(target), { done: false, head, report: null }, JSON.stringify(options));
  }
});

function closedPanel(options = {}) {
  return cliFixture({ closed: true, sessions: [], ...options });
}

async function recordWriter(t, claimOverrides = {}, { phase = 'confirmed', writerSessionId = sessionId } = {}) {
  const store = await openWriterClaims(tree);
  t.after(() => store.close());
  const claim = { repository, workspaceIdentity: identity, workflowId, gitDir: git(['rev-parse', '--absolute-git-dir']),
    sliceId: 'delivery', operationId: 'closed-panel-launch', scopeDigest: 'a'.repeat(64), ...claimOverrides };
  assert.equal(store.acquire(claim).status, 'acquired');
  assert.equal(store.beginLaunch(claim).status, 'launch');
  if (phase === 'attempted') return;
  assert.equal(store.confirmLaunch(claim, writerSessionId).status, 'confirmed');
  if (phase === 'released') assert.equal(store.release(claim).status, 'released');
}

test('reads the completed candidate from a closed panel with a confirmed writer claim', async t => {
  await recordWriter(t);
  const target = input(closedPanel());
  const reportId = `${sessionId}#entry:0:${head}`;
  assert.deepEqual(await readCandidate(target), {sha: head, reportId});
  assert.deepEqual(await observeBoundCandidate(target), {done: true, head, report: {reportFor: workflowId, sha: head, reportId}});
  assert.equal(await readCandidate(target, head), null);
  assert.equal(await readCandidate(input(closedPanel({finalText: `XIESHU_CANDIDATE ${workflowId} ${'f'.repeat(40)}`}))), null);
});

test('rejects a closed panel without a matching confirmed writer claim', async t => {
  for (const [label, overrides, writer] of [
    ['no database'],
    ['another session', {}, {writerSessionId: '00000000-0000-4000-8000-000000000099'}],
    ['another Workflow', {workflowId: 'other-workflow'}],
    ['another workspace identity', {workspaceIdentity: 'wt2:local:other'}],
    ['another repository', {repository: 'somewhere/else'}],
    ['another Git worktree', {}],
    ['attempted claim', {}, {phase: 'attempted'}],
    ['released claim', {}, {phase: 'released'}],
  ]) {
    await t.test(label, async t => {
      if (label === 'another Git worktree') {
        const other = path.join(root, 'other');
        git(['worktree', 'add', '-b', 'other', other]);
        overrides.gitDir = git(['rev-parse', '--absolute-git-dir'], other);
      }
      if (overrides) await recordWriter(t, overrides, writer);
      const target = input(closedPanel());
      await assert.rejects(readCandidate(target), /confirmed writer claim/);
      await assert.rejects(observeBoundCandidate(target), /confirmed writer claim/);
      if (!overrides) await assert.rejects(readdir(path.join(tree, '.git', 'xieshu-v2')), {code: 'ENOENT'});
    });
  }
});

test('checks history and rejects competing or inconsistent active sessions even with a confirmed claim', async t => {
  await recordWriter(t);
  await assert.rejects(readCandidate(input(closedPanel({done: false}))), /completed history/);
  await assert.rejects(readCandidate(input(closedPanel({historySessionId: 'wrong-session'}))), /not bound/);
  for (const options of [
    {sessions: ['other-session']},
    {sessions: [sessionId, 'other-session']},
    {truncated: true},
    {sessions: [sessionId], listWorktreeId: 'other-worktree'},
  ]) {
    await assert.rejects(readCandidate(input(closedPanel(options))), /not unique/);
  }
  const working = input(cliFixture({done: false}));
  assert.equal(await readCandidate(working), null);
  assert.deepEqual(await observeBoundCandidate(working), {done: false, head, report: null});
});

test('a closed panel with a confirmed writer claim is still unavailable for feedback', async t => {
  await recordWriter(t);
  const receiptDir = path.join(root, 'receipts');
  await assert.rejects(sendFeedback(input(closedPanel()), {key: 'closed', sha: head}, {receiptDir}), /not unique/);
  await assert.rejects(readdir(receiptDir), {code: 'ENOENT'});
});

test('uses only the final answer last line and returns null for missing, repeated, unfinished, or stale candidates', async () => {
  const earlierOnly = `XIESHU_CANDIDATE ${workflowId} ${head}\n这不是最终标记行`;
  assert.equal(await readCandidate(input(cliFixture({ finalText: earlierOnly }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: 'Done.' }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: `XIESHU_CANDIDATE ${workflowId} ${head}` })), head), null);
  assert.equal(await readCandidate(input(cliFixture({ done: false }))), null);
  assert.equal(await readCandidate(input(cliFixture({ finalText: `XIESHU_CANDIDATE ${workflowId} ${'f'.repeat(40)}` }))), null);
});

test('a stop report in the bound session supplies no candidate even with an earlier matching HEAD', async () => {
  const result = await readCandidate(input(cliFixture({
    earlierEntries: [{kind: 'message', role: 'assistant', text: `XIESHU_CANDIDATE ${workflowId} ${head}`}],
    finalText: `AC1 和 AC2 对同一输入要求不同输出。\nXIESHU_BLOCKED ${workflowId} AC1 与 AC2 冲突`,
  })));
  assert.equal(result, null);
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

test('an explicit feedback check only reads the matching attempted operation', async () => {
  const dir = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = dir;
  let sends = 0;
  const fixture = cliFixture();
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sends++;
      throw new Error('response lost');
    }
    return fixture(exe, args, options);
  });
  const feedback = { key: 'original', sha: head, pr: 42, summary: 'CI failed' };
  const pending = { status: 'pending' };
  assert.deepEqual(await reconcileFeedback(target, feedback), pending);
  await assert.rejects(readdir(dir), { code: 'ENOENT' });
  await assert.rejects(sendFeedback(target, feedback), /response lost/);
  const [name] = await readdir(dir);
  const file = path.join(dir, name);
  const original = await readFile(file, 'utf8');
  await assert.rejects(reconcileFeedback(target, { ...feedback, sha: '1'.repeat(40) }), /different feedback/);
  await assert.rejects(reconcileFeedback(target, { ...feedback, pr: 43 }), /different feedback/);
  assert.deepEqual(await reconcileFeedback(target, { ...feedback, key: 'different' }), pending);
  assert.deepEqual(await reconcileFeedback(target, feedback), pending);
  assert.equal(await readFile(file, 'utf8'), original);
  const legacy = JSON.parse(original);
  delete legacy.attemptedAt;
  const legacyBytes = JSON.stringify(legacy);
  await writeFile(file, legacyBytes);
  assert.deepEqual(await reconcileFeedback(target, feedback), pending);
  assert.equal(await readFile(file, 'utf8'), legacyBytes);
  assert.deepEqual(await readdir(dir), [name]);
  assert.equal(sends, 1);
});

test('recovers the original Orca inbox message, rejecting quotes, other subjects and recipients', async () => {
  process.env.V2_RECEIPT_DIR = path.join(root, 'receipts');
  const fixture = cliFixture();
  let body, subject;
  const entries = [];
  let sends = 0;
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sends++;
      body = args[args.indexOf('--body') + 1];
      subject = args[args.indexOf('--subject') + 1];
      assert.equal(args[args.indexOf('--type') + 1], 'handoff');
      throw new Error('response lost');
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ result: { orcaSessionId: sessionId, state: 'done', entries } });
    }
    return fixture(exe, args, options);
  });
  const feedback = { key: 'original', sha: head, pr: 42, summary: 'CI failed' };
  await assert.rejects(sendFeedback(target, feedback), /response lost/);
  const envelope = [
    '──── From: ORCA_SESSION_ID:SENDER (orca_session_id:sender) (status) ────',
    'Subject: ' + subject, body,
    `[Reply: orca orchestration reply --id msg_6f3565aec662 --from orca_session_id:${sessionId} --body "..."]`,
    '────────────────────────────────────────────────────────────',
  ].join('\n');
  entries.push(
    { kind: 'message', role: 'assistant', text: body, messageId: 'quotedByAssistant' },
    { kind: 'message', role: 'assistant', text: envelope },
    { kind: 'message', role: 'user', text: 'Forwarded:\n' + body, messageId: 'quotedByUser' },
    { kind: 'message', role: 'user', text: envelope.replace('Subject: ' + subject, 'Subject: other') },
    { kind: 'message', role: 'user', text: envelope.replace(sessionId, '00000000-0000-4000-8000-000000000099') },
    { kind: 'message', role: 'user', text: body }, // no message ID
  );
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'pending' });
  entries.push({ kind: 'message', role: 'user', text: envelope });
  entries.push({ kind: 'message', role: 'user', text: body, messageId: 'msg_conflicting' });
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'pending' });
  entries.pop();
  const confirmed = { status: 'confirmed', messageId: 'msg_6f3565aec662' };
  assert.deepEqual(await reconcileFeedback(target, feedback), confirmed);
  entries.length = 0;
  assert.deepEqual(await reconcileFeedback(target, feedback), confirmed);
  assert.equal(sends, 1);
});

test('competing senders reserve one attempt and a late send error preserves a recovered receipt', async () => {
  const dir = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  const enteredTransport = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let sends = 0;
  let body;
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sends++;
      body = args[args.indexOf('--body') + 1];
      enteredTransport.resolve();
      await finish.promise;
      throw new Error('late transport timeout');
    }
    if (body && args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ result: { orcaSessionId: sessionId, entries: [
        { kind: 'message', role: 'user', text: body, messageId: 'msg_receipt' },
      ] } });
    }
    return fixture(exe, args, options);
  });
  const feedback = { key: 'one-operation', sha: head };
  const attempts = Promise.allSettled(Array.from({ length: 5 }, () => sendFeedback(target, feedback)));
  try {
    await enteredTransport.promise;
    assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'confirmed', messageId: 'msg_receipt' });
  } finally {
    finish.resolve();
  }
  const results = await attempts;
  assert.equal(sends, 1);
  assert.equal(results.filter(r => r.reason?.message === 'late transport timeout').length, 1);
  const [name] = await readdir(dir);
  const record = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
  assert.equal(record.state, 'complete');
  assert.equal(record.messageId, 'msg_receipt');
});

test('a native request confirms only its original send, target and full feedback body', async () => {
  const dir = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  let request;
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') throw new Error('response lost');
    if (args[0] === 'orchestration' && args[1] === 'request-show') {
      assert.equal(args[args.indexOf('--request') + 1], 'recoverable-request');
      return JSON.stringify({ result: request });
    }
    return fixture(exe, args, options);
  });
  const feedback = { key: 'native', sha: head };
  await assert.rejects(sendFeedback(target, feedback), /response lost/);
  const [name] = await readdir(dir);
  const file = path.join(dir, name);
  const record = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...record, nativeRequestId: 'recoverable-request' }));
  const message = { id: 'msg_native', to_handle: 'orca_session_id:' + sessionId,
    subject: '候选反馈 ' + feedback.key, body: record.body };
  request = { state: 'completed', method: 'orchestration.send', requestId: 'recoverable-request' };
  for (const change of [{ to_handle: 'different' }, { subject: 'different' }, { body: 'different' }]) {
    request.receipt = { message: { ...message, ...change } };
    assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'pending' });
  }
  request.receipt = { message };
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'confirmed', messageId: 'msg_native' });
});

test('legacy unattempted intents can still reserve their first transport exactly once', async () => {
  const dir = path.join(root, 'receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  let sends = 0;
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sends++;
      throw new Error('simulated transport timeout');
    }
    return fixture(exe, args, options);
  });
  const feedback = { key: 'old-format', sha: head };
  await assert.rejects(sendFeedback(target, feedback), /timeout/);
  const [name] = await readdir(dir);
  const file = path.join(dir, name);
  const record = JSON.parse(await readFile(file, 'utf8'));
  delete record.attemptedAt;
  await writeFile(file, JSON.stringify(record));
  sends = 0;
  const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () => sendFeedback(target, feedback)));
  assert.equal(outcomes.filter(result => result.reason?.message === 'simulated transport timeout').length, 1);
  assert.equal(outcomes.filter(result => result.reason?.message.includes('unresolved')).length, 3);
  assert.equal(sends, 1);
  assert.ok(JSON.parse(await readFile(file, 'utf8')).attemptedAt);
});

test('delivery startup checks the current owner and fences released receipts without creating a legacy store', async t => {
  const target = input();
  const legacy = await bindDeliveryWriter(tree, target, {});
  assert.equal(legacy.operationId, null);
  await assert.rejects(readdir(path.join(tree, '.git', 'xieshu-v2')), {code: 'ENOENT'});

  const store = await openWriterClaims(tree);
  t.after(() => store.close());
  const owner = {...target, gitDir: git(['rev-parse', '--absolute-git-dir']), sliceId: 'delivery',
    operationId: 'issue-launch-1', scopeDigest: 'a'.repeat(64)};
  store.acquire(owner);
  await assert.rejects(bindDeliveryWriter(tree, target, {}), /写入权/);
  store.beginLaunch(owner);
  await assert.rejects(bindDeliveryWriter(tree, target, {}), /写入权/);
  const writer = store.confirmLaunch(owner, sessionId);
  const captured = await bindDeliveryWriter(tree, target, {writer});
  assert.equal(captured.operationId, owner.operationId);
  assert.deepEqual(await bindDeliveryWriter(tree, target, {}), captured);
  for (const bad of [{sessionId: 'other'}, {workflowId: 'other'}, {workspaceIdentity: 'wt2:alias'}, {repository: 'other/repo'}]) {
    await assert.rejects(bindDeliveryWriter(tree, {...target, ...bad}, {}), /写入权/);
  }
  for (const bad of [{operationId: 'other'}, {sliceId: 'other'}]) {
    await assert.rejects(bindDeliveryWriter(tree, target, {writer: {...writer, holder: {...writer.holder, ...bad}}}), /写入权/);
  }
  store.release(owner);
  await assert.rejects(bindDeliveryWriter(tree, target, {}), /写入权/);
  await assert.rejects(bindDeliveryWriter(tree, target, {writer}), /写入权/);
});

test('feedback checks the active writer at send time after a legacy startup, release, and reassignment', async t => {
  let sends = 0;
  const fixture = cliFixture();
  const target = input(async (exe, args, options) => {
    if (args[0] !== 'orchestration') return fixture(exe, args, options);
    sends++;
    return JSON.stringify({result: {message: {id: 'msg_managed'}}});
  });
  const feedback = {key: 'failed', sha: head};
  process.env.V2_RECEIPT_DIR = path.join(root, 'receipts');
  process.env.XIESHU_WRITER_BINDING = JSON.stringify(await bindDeliveryWriter(tree, target, {}));
  const store = await openWriterClaims(tree);
  t.after(() => store.close());
  const claim = {...target, gitDir: git(['rev-parse', '--absolute-git-dir']), sliceId: 'delivery',
    operationId: 'issue-launch-1', scopeDigest: 'a'.repeat(64)};
  store.acquire(claim);
  await assert.rejects(sendFeedback(target, feedback), /写入权/);
  store.beginLaunch(claim);
  const writer = store.confirmLaunch(claim, sessionId);
  await assert.rejects(sendFeedback(target, feedback), /写入权/);
  assert.equal(sends, 0);
  await assert.rejects(readdir(process.env.V2_RECEIPT_DIR), {code: 'ENOENT'});

  process.env.XIESHU_WRITER_BINDING = JSON.stringify(await bindDeliveryWriter(tree, target, {writer}));
  assert.deepEqual(await sendFeedback(target, feedback), {messageId: 'msg_managed'});
  store.release(claim);
  const next = {...claim, operationId: 'issue-launch-2', sliceId: 'next'};
  store.acquire(next);
  store.beginLaunch(next);
  const currentWriter = store.confirmLaunch(next, sessionId);
  await assert.rejects(bindDeliveryWriter(tree, target, {}), /释放记录/);
  await assert.rejects(bindDeliveryWriter(tree, target, {writer}), /写入权/);
  assert.equal((await bindDeliveryWriter(tree, target, {writer: currentWriter})).operationId, next.operationId);
  await assert.rejects(sendFeedback(target, {...feedback, key: 'later'}), /写入权/);
  // Existing transport evidence is still readable without issuing another send.
  assert.deepEqual(await sendFeedback(target, feedback), {messageId: 'msg_managed'});
  assert.equal(sends, 1);
});

test('base-drift feedback omits pr, includes drift metadata, and classifies closed panel before intent as FeedbackTargetUnavailable', async () => {
  const dir = path.join(root, 'base-drift-receipts');
  process.env.V2_RECEIPT_DIR = dir;
  let sentBody = '';
  const fixture = cliFixture();
  const baseDrift = {
    sha: head, baseSha: '1'.repeat(40), remoteBaseSha: '2'.repeat(40), baseBranch: 'main', round: 1, reason: 'base-diverged',
  };
  const feedback = {
    key: 'drift-1', sha: head, checkUrl: null, baseDrift, summary: '首次推送前目标分支已前移',
  };
  const okTarget = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sentBody = args[args.indexOf('--body') + 1];
      return JSON.stringify({ result: { message: { id: 'msg_drift_1' } } });
    }
    return fixture(exe, args, options);
  });
  assert.deepEqual(await sendFeedback(okTarget, feedback), { messageId: 'msg_drift_1' });
  assert.doesNotMatch(sentBody, /^pr:/m);
  assert.match(sentBody, /baseDrift:/);
  assert.match(sentBody, /XIESHU_BLOCKED/);

  // 面板关闭（agents: []）且尚无发送意图时明确返回 FeedbackTargetUnavailable，且不落意图文件。
  const closedDir = path.join(root, 'closed-panel-receipts');
  process.env.V2_RECEIPT_DIR = closedDir;
  let closedSends = 0;
  const closedTarget = input(async (exe, args, options) => {
    if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ result: { agents: [] } });
    if (args[0] === 'orchestration') { closedSends++; return JSON.stringify({ result: { message: { id: 'unexpected' } } }); }
    return fixture(exe, args, options);
  });
  await assert.rejects(
    sendFeedback(closedTarget, { ...feedback, key: 'drift-closed' }),
    error => error.constructor.name === 'FeedbackTargetUnavailable'
  );
  assert.equal(closedSends, 0);
  await assert.rejects(readdir(closedDir), { code: 'ENOENT' });

  // 若此前已创建待核对意图（发送后回执丢失），即使面板随后关闭也不误判为 FeedbackTargetUnavailable。
  let lostOnce = false;
  const lostThenClosed = input(async (exe, args, options) => {
    if (lostOnce && args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ result: { agents: [] } });
    if (args[0] === 'orchestration' && args[1] === 'send') {
      lostOnce = true;
      throw new Error('response lost');
    }
    return fixture(exe, args, options);
  });
  await assert.rejects(sendFeedback(lostThenClosed, { ...feedback, key: 'drift-lost-then-closed' }), /response lost/);
  await assert.rejects(
    sendFeedback(lostThenClosed, { ...feedback, key: 'drift-lost-then-closed' }),
    error => error.constructor.name !== 'FeedbackTargetUnavailable'
  );
});

test('#444 base-drift feedback distinguishes pre-publish (pr: null) from published PR (pr: 439) and leaves non-baseDrift prompt unchanged', async () => {
  const dir = path.join(root, 'base-drift-pr-prompt-receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  const sentBodies = new Map();
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const subject = args[args.indexOf('--subject') + 1];
      sentBodies.set(subject, args[args.indexOf('--body') + 1]);
      return JSON.stringify({ result: { message: { id: `msg_444_${sentBodies.size}` } } });
    }
    return fixture(exe, args, options);
  });
  const baseDrift = {
    sha: head, baseSha: '1'.repeat(40), remoteBaseSha: '2'.repeat(40), baseBranch: 'main', round: 1, reason: 'base-diverged',
  };

  // Pre-publish (pr: null): preserves existing "rebase 或 merge" prompt and omits pr: line.
  await sendFeedback(target, {
    key: 'drift-pre-publish', sha: head, pr: null, checkUrl: null, baseDrift, summary: '首次推送前目标分支已前移',
  });
  const prePublishBody = sentBodies.get('候选反馈 drift-pre-publish');
  assert.doesNotMatch(prePublishBody, /^pr:/m);
  assert.match(prePublishBody, /baseDrift:/);
  assert.match(prePublishBody, /同步最新目标分支（rebase 或 merge）/);
  assert.doesNotMatch(prePublishBody, /严禁 rebase/);
  assert.match(prePublishBody, /XIESHU_BLOCKED/);

  // Published PR (pr: 439): requires git merge, forbids rebase/history rewrite, and checks remote PR head vs receipt.sha.
  await sendFeedback(target, {
    key: 'drift-published-pr', sha: head, pr: 439, checkUrl: null, baseDrift, summary: '已有 PR 目标分支已前移',
  });
  const publishedBody = sentBodies.get('候选反馈 drift-published-pr');
  assert.match(publishedBody, /^pr: 439$/m);
  assert.match(publishedBody, /baseDrift:/);
  assert.match(publishedBody, /使用 git merge 同步最新目标分支/);
  assert.match(publishedBody, /严禁 rebase、commit --amend 或任何改写已发布 PR #439 历史的操作/);
  assert.match(publishedBody, new RegExp(`git fetch origin ${branch} 核对远端分支 origin/${branch}`));
  assert.match(publishedBody, new RegExp(`未必与本次候选 ${head} 相同`));
  assert.match(publishedBody, new RegExp(`保留 PR #439 远端已发布头提交（若 ${head} 已发布则为 ${head}；若 ${head} 未包含 origin/${branch}，须先合入或基于 origin/${branch} 恢复其祖先关系）与最新目标分支为祖先`));
  assert.doesNotMatch(publishedBody, /原已发布提交/);
  assert.doesNotMatch(publishedBody, /rebase 或 merge/);
  assert.match(publishedBody, /XIESHU_BLOCKED/);

  // Published PR with unpublished amended candidate SHA (B != remote PR head A) and refs/heads/ branch input:
  // must not mislabel B as the published PR head and must direct ancestry recovery against normalized origin/<branch>.
  const amendedSha = 'b'.repeat(40);
  await sendFeedback({ ...target, branch: `refs/heads/${branch}` }, {
    key: 'drift-published-pr-amended',
    sha: amendedSha,
    pr: 439,
    checkUrl: null,
    baseDrift: { ...baseDrift, sha: amendedSha },
    summary: '未发布返修候选基线漂移',
  });
  const amendedBody = sentBodies.get('候选反馈 drift-published-pr-amended');
  assert.match(amendedBody, /^pr: 439$/m);
  assert.match(amendedBody, new RegExp(`^sha: ${amendedSha}$`, 'm'));
  assert.match(amendedBody, new RegExp(`git fetch origin ${branch} 核对远端分支 origin/${branch}`));
  assert.doesNotMatch(amendedBody, /origin\/refs\/heads\//);
  assert.doesNotMatch(amendedBody, /原已发布提交/);
  assert.match(amendedBody, new RegExp(`未必与本次候选 ${amendedSha} 相同`));
  assert.match(amendedBody, new RegExp(`若 ${amendedSha} 未包含 origin/${branch}，须先合入或基于 origin/${branch} 恢复其祖先关系`));

  // Non-baseDrift feedback on an existing PR keeps the original prompt unchanged.
  await sendFeedback(target, {
    key: 'normal-pr-439', sha: head, pr: 439, checkUrl: 'https://example.invalid/check', summary: 'CI failed',
  });
  const normalBody = sentBodies.get('候选反馈 normal-pr-439');
  assert.match(normalBody, /^pr: 439$/m);
  assert.doesNotMatch(normalBody, /baseDrift:/);
  assert.match(normalBody, /请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：/);
});

test('#444 reconciles pre-upgrade published-PR baseDrift intents byte-for-byte via inbox and native request without resending', async () => {
  const dir = path.join(root, 'legacy-drift-reconcile-receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  const baseDrift = {
    sha: head, baseSha: '1'.repeat(40), remoteBaseSha: '2'.repeat(40), baseBranch: 'main', round: 1, reason: 'base-diverged',
  };
  const feedback = {
    key: 'drift-pr-439-upgrade', sha: head, pr: 439, checkUrl: null, baseDrift, summary: '已有 PR 目标分支已前移',
  };
  const legacyBody = [
    `workflowId: ${workflowId}`,
    `key: ${feedback.key}`,
    `sha: ${head}`,
    'pr: 439',
    `baseDrift: ${JSON.stringify(baseDrift)}`,
    'checkUrl: ',
    `summary: ${feedback.summary}`,
    '',
    '请根据以上反馈在当前工作树同步最新目标分支（rebase 或 merge），处理冲突并重新完成验证。若新主线导致原定契约或验收条件必须调整，请按任务卡输出 XIESHU_BLOCKED 并停止交卷；验证通过后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${workflowId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');

  // Seed an attempted intent file, then rewrite its body to the exact pre-#444 payload to simulate an in-flight upgrade.
  let sends = 0;
  let newBody = '';
  const entries = [];
  let nativeRequest = null;
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sends++;
      newBody = args[args.indexOf('--body') + 1];
      throw new Error('response lost');
    }
    if (args[0] === 'orchestration' && args[1] === 'request-show') {
      return JSON.stringify({ result: nativeRequest });
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ result: { orcaSessionId: sessionId, state: 'done', entries } });
    }
    return fixture(exe, args, options);
  });

  await assert.rejects(sendFeedback(target, feedback), /response lost/);
  assert.equal(sends, 1);
  assert.notEqual(newBody, legacyBody);
  const [name] = await readdir(dir);
  const file = path.join(dir, name);
  const seeded = JSON.parse(await readFile(file, 'utf8'));
  await writeFile(file, JSON.stringify({ ...seeded, body: legacyBody }, null, 2) + '\n');

  // Before delivery appears: reconcile stays pending, sendFeedback refuses to resend, and mismatched targets still fail.
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'pending' });
  await assert.rejects(sendFeedback(target, feedback), /outcome is unresolved/);
  await assert.rejects(reconcileFeedback(target, { ...feedback, pr: 440 }), /different feedback/);
  await assert.rejects(reconcileFeedback(target, { ...feedback, sha: '9'.repeat(40) }), /different feedback/);
  await assert.rejects(reconcileFeedback(target, { ...feedback, summary: 'different' }), /different feedback/);
  assert.equal(sends, 1);

  // When Orca inbox holds the exact pre-upgrade envelope, reconcileFeedback and sendFeedback confirm without resending.
  const envelope = [
    '──── From: ORCA_SESSION_ID:SENDER (orca_session_id:sender) (status) ────',
    'Subject: 候选反馈 ' + feedback.key,
    legacyBody,
    `[Reply: orca orchestration reply --id msg_legacy_drift_inbox --from orca_session_id:${sessionId} --body "..."]`,
    '────────────────────────────────────────────────────────────',
  ].join('\n');
  entries.push({ kind: 'message', role: 'user', text: envelope });
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'confirmed', messageId: 'msg_legacy_drift_inbox' });
  assert.deepEqual(await sendFeedback(target, feedback), { messageId: 'msg_legacy_drift_inbox' });
  assert.equal(sends, 1);
  const completed = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(completed.state, 'complete');
  assert.equal(completed.body, legacyBody);

  // Native request-show reconciliation matches the original recorded legacyBody and rejects a mismatched body.
  entries.length = 0;
  await writeFile(file, JSON.stringify({
    ...seeded, body: legacyBody, state: 'pending', nativeRequestId: 'req-legacy-drift',
  }, null, 2) + '\n');
  nativeRequest = {
    state: 'completed', method: 'orchestration.send', requestId: 'req-legacy-drift',
    receipt: { message: { id: 'msg_wrong_body', to_handle: 'orca_session_id:' + sessionId, subject: '候选反馈 ' + feedback.key, body: newBody } },
  };
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'pending' });
  nativeRequest.receipt.message = {
    id: 'msg_legacy_drift_native', to_handle: 'orca_session_id:' + sessionId, subject: '候选反馈 ' + feedback.key, body: legacyBody,
  };
  assert.deepEqual(await reconcileFeedback(target, feedback), { status: 'confirmed', messageId: 'msg_legacy_drift_native' });
  assert.equal(sends, 1);

  // Pre-upgrade unattempted intent (no attemptedAt) stays pending on reconcile and upgrades to the merge-only prompt on first send.
  let unattemptedSentBody = '';
  let unattemptedSends = 0;
  const unattemptedTarget = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      unattemptedSends++;
      unattemptedSentBody = args[args.indexOf('--body') + 1];
      return JSON.stringify({ result: { message: { id: 'msg_upgraded_send' } } });
    }
    return fixture(exe, args, options);
  });
  const unattemptedRecord = { ...seeded, body: legacyBody, state: 'pending' };
  delete unattemptedRecord.attemptedAt;
  await writeFile(file, JSON.stringify(unattemptedRecord, null, 2) + '\n');
  assert.deepEqual(await reconcileFeedback(unattemptedTarget, feedback), { status: 'pending' });
  assert.equal(unattemptedSends, 0);
  assert.deepEqual(await sendFeedback(unattemptedTarget, feedback), { messageId: 'msg_upgraded_send' });
  assert.equal(unattemptedSends, 1);
  assert.equal(unattemptedSentBody, newBody);
  const upgraded = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(upgraded.state, 'complete');
  assert.equal(upgraded.body, newBody);
});

test('sendFeedback resolves coordinator --from with clean env and rolls back only explicit pre-send refusals', async t => {
  const dir = path.join(root, 'coordinator-feedback-receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const inherited = {
    ORCA_AGENT_SESSION_ID: sessionId,
    ORCA_AGENT_SESSION_SPAWN_TOKEN: 'stale-token',
    ORCA_STRUCTURED_SESSION: '1',
    ORCA_TERMINAL_HANDLE: 'term_stale_parent',
  };
  for (const [key, value] of Object.entries(inherited)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }

  const fixture = cliFixture();
  const handle = 'term_coordinator_4330';
  let sendAttempts = 0;

  // 1. Coordinator unavailable before reserving intent -> FeedbackTargetUnavailable & zero receipt file.
  await assert.rejects(
    sendFeedback(input(fixture), { key: 'no-coord', sha: head }, { resolveCoordinator: async () => null }),
    error => error.constructor.name === 'FeedbackTargetUnavailable'
  );
  await assert.rejects(readdir(dir), { code: 'ENOENT' });

  // 2. Explicit pre-send refusal (no_active_sender_terminal without requestId) -> rolls back intent & retries cleanly.
  const transientRefusal = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sendAttempts++;
      assert.equal(args[args.indexOf('--from') + 1], handle);
      for (const key of Object.keys(inherited)) assert.equal(options?.env?.[key], undefined);
      if (sendAttempts === 1) {
        const envelope = JSON.stringify({
          ok: false,
          error: { code: 'no_active_sender_terminal', message: 'Could not determine the calling terminal' },
        });
        throw Object.assign(new Error('nonzero exit'), { stdout: envelope });
      }
      return JSON.stringify({ result: { message: { id: 'msg_coord_ok' } } });
    }
    return fixture(exe, args, options);
  });
  await assert.rejects(
    sendFeedback(transientRefusal, { key: 'retry-after-refusal', sha: head }, { resolveCoordinator: async () => handle }),
    error => error.constructor.name === 'FeedbackTargetUnavailable'
  );
  assert.deepEqual(await readdir(dir), []);
  assert.deepEqual(
    await sendFeedback(transientRefusal, { key: 'retry-after-refusal', sha: head }, { resolveCoordinator: async () => handle }),
    { messageId: 'msg_coord_ok' }
  );
  assert.equal(sendAttempts, 2);

  // 3. Refusal carrying a requestId is NOT rolled back and never resends.
  let withReqAttempts = 0;
  const withRequestId = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      withReqAttempts++;
      const envelope = JSON.stringify({
        ok: false,
        error: { code: 'no_active_sender_terminal', message: 'ambiguous', data: { orchestrationRequestId: 'req_123' } },
      });
      throw Object.assign(new Error('nonzero exit'), { stdout: envelope });
    }
    return fixture(exe, args, options);
  });
  await assert.rejects(
    sendFeedback(withRequestId, { key: 'with-request-id', sha: head }, { resolveCoordinator: async () => handle }),
    error => error.constructor.name !== 'FeedbackTargetUnavailable' && error.receipt?.requestId === 'req_123'
  );
  await assert.rejects(
    sendFeedback(withRequestId, { key: 'with-request-id', sha: head }, { resolveCoordinator: async () => handle }),
    /outcome is unresolved/
  );
  assert.equal(withReqAttempts, 1);
});

test('feedback keeps its original intent on conflicting native send receipts', async () => {
  process.env.V2_RECEIPT_DIR = path.join(root, 'feedback-conflicts');
  const fixture = cliFixture();
  for (const [key, evidence] of Object.entries({
    nested: {receipt: {message: {id: 'msg_accepted'}}},
    operation: {operationId: 'op_1'}, applied: {effectsApplied: true},
  })) {
    let attempts = 0;
    const target = input(async (exe, args, options) => {
      if (args[0] !== 'orchestration' || args[1] !== 'send') return fixture(exe, args, options);
      attempts++;
      const failure = JSON.stringify({ok: false, error: {code: 'no_active_sender_terminal',
        message: 'ambiguous', data: {requestSent: false, ...evidence}}});
      if (key === 'nested') return failure;
      throw Object.assign(new Error('exit 1'), {stderr: failure});
    });
    const send = () => sendFeedback(target, {key, sha: head});
    await assert.rejects(send, /ambiguous/);
    await assert.rejects(send, /outcome is unresolved/);
    assert.equal(attempts, 1);
  }
});

test('renders reviewFeedback block for pre-publish and pre-merge while reconciling legacy v1 intents byte-for-byte', async () => {
  const dir = path.join(root, 'review-feedback-receipts');
  process.env.V2_RECEIPT_DIR = dir;
  const fixture = cliFixture();
  const sentBodies = [];
  const target = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      sentBodies.push(args[args.indexOf('--body') + 1]);
      return JSON.stringify({ result: { message: { id: `msg_review_${sentBodies.length}` } } });
    }
    return fixture(exe, args, options);
  });

  const reviewFeedback = {
    kind: 'review',
    delegationId: 'del-review-1',
    sha: head,
    findings: [{
      path: 'src/core.mjs',
      line: 42,
      side: 'candidate',
      trigger: 'null input',
      impact: 'throws TypeError',
      evidence: 'line 42 reads input.id',
      counterevidence: 'checked caller A; no guard',
    }],
    totalFindings: 3,
    omittedFindings: 2,
  };

  // Pre-publish review rejection omits empty pr: line and renders structured block + omission notice.
  await sendFeedback(target, {
    key: 'review-pre-publish',
    sha: head,
    pr: null,
    checkUrl: null,
    summary: 'src/core.mjs:42 throws TypeError',
    reviewFeedback,
  });
  assert.doesNotMatch(sentBodies[0], /^pr:/m);
  assert.match(sentBodies[0], /delegationId: del-review-1/);
  assert.match(sentBodies[0], /1\. src\/core\.mjs:42 \(candidate\)/);
  assert.match(sentBodies[0], /trigger: null input/);
  assert.match(sentBodies[0], /impact: throws TypeError/);
  assert.match(sentBodies[0], /evidence: line 42 reads input\.id/);
  assert.match(sentBodies[0], /counterevidence: checked caller A; no guard/);
  assert.match(sentBodies[0], /omittedFindings: 2/);

  // Pre-merge review rejection retains pr: 42 and omits omittedFindings when none were dropped.
  await sendFeedback(target, {
    key: 'review-pre-merge',
    sha: head,
    pr: 42,
    checkUrl: null,
    summary: 'src/core.mjs:42 throws TypeError',
    reviewFeedback: { ...reviewFeedback, totalFindings: 1, omittedFindings: 0 },
  });
  assert.match(sentBodies[1], /^pr: 42$/m);
  assert.match(sentBodies[1], /delegationId: del-review-1/);
  assert.doesNotMatch(sentBodies[1], /omittedFindings:/);

  // Legacy v1 receipt on disk (without reviewFeedback) reconciles cleanly with exact byte-for-byte body match.
  const legacyDir = path.join(root, 'legacy-v1-receipts');
  process.env.V2_RECEIPT_DIR = legacyDir;
  let legacyBody;
  const legacyTarget = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      legacyBody = args[args.indexOf('--body') + 1];
      throw new Error('response lost');
    }
    if (args[0] === 'agent' && args[1] === 'read' && legacyBody) {
      return JSON.stringify({ result: { orcaSessionId: sessionId, state: 'done', entries: [
        { kind: 'message', role: 'user', text: legacyBody, messageId: 'msg_legacy_v1' },
      ] } });
    }
    return fixture(exe, args, options);
  });
  const legacyReceipt = { key: 'legacy-v1-key', sha: head, pr: null, checkUrl: null, summary: 'src/core.mjs:42 throws TypeError' };
  const expectedLegacyBody = [
    `workflowId: ${workflowId}`,
    'key: legacy-v1-key',
    `sha: ${head}`,
    'pr: ',
    'checkUrl: ',
    'summary: src/core.mjs:42 throws TypeError',
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${workflowId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');
  await assert.rejects(sendFeedback(legacyTarget, legacyReceipt), /response lost/);
  assert.equal(legacyBody, expectedLegacyBody);
  assert.deepEqual(await reconcileFeedback(legacyTarget, legacyReceipt), { status: 'confirmed', messageId: 'msg_legacy_v1' });

  // Empty repairHistory keeps body byte-for-byte identical; non-empty appends compact repairHistory block & repeat warning.
  const repairDir = path.join(root, 'repair-memory-receipts');
  process.env.V2_RECEIPT_DIR = repairDir;
  const repairBodies = [];
  const repairTarget = input(async (exe, args, options) => {
    if (args[0] === 'orchestration' && args[1] === 'send') {
      repairBodies.push(args[args.indexOf('--body') + 1]);
      return JSON.stringify({ result: { message: { id: `msg_rm_${repairBodies.length}` } } });
    }
    return fixture(exe, args, options);
  });
  await sendFeedback(repairTarget, {
    key: 'rm-empty', sha: head, pr: null, checkUrl: null, summary: 'src/core.mjs:42 throws TypeError',
    repairHistory: [], repeat: { repeatCount: 0, consecutiveSame: false, priorRounds: [] },
  });
  assert.equal(repairBodies[0], expectedLegacyBody.replace('legacy-v1-key', 'rm-empty'));

  await sendFeedback(repairTarget, {
    key: 'rm-repeat', sha: head, pr: null, checkUrl: null, summary: 'src/core.mjs:42 throws TypeError',
    reviewFeedback,
    repairHistory: [{
      round: 1, sha: '1'.repeat(40), stage: 'pre-publish', gateId: 'candidate-review',
      reason: 'review-findings', fingerprint: '0123456789abcdef', highlights: ['src/core.mjs:42 throws TypeError'],
    }],
    repeat: { repeatCount: 1, consecutiveSame: true, priorRounds: [1] },
  });
  assert.match(repairBodies[1], /repairHistory \(1\):/);
  assert.match(repairBodies[1], /round 1 \[pre-publish\/candidate-review\] 111111111111 review-findings/);
  assert.match(repairBodies[1], /repeatWarning:/);
  assert.match(repairBodies[1], /XIESHU_BLOCKED/);
});
