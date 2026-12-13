import assert from 'node:assert/strict';
import { readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { observeInvestigation, startInvestigation } from '../src/agents/clarification-worker.mjs';
import { startOrcaWorker } from '../src/agents/worker-dispatch.mjs';

const brief = '查明固定草稿的可信来源并给出证据。\n不要修改文件。';
const runId = 'run_0123456789ab';
const taskId = 'task_0123456789ab';
const dispatchId = 'ctx_0123456789ab';
const sessionId = '00000000-0000-4000-8000-000000000011';
const target = {
  identity: 'wt2:local:00000000-0000-4000-8000-000000000012',
  id: 'repo-test::/tmp/xs-clarification-target',
  path: '/tmp/xs-clarification-target',
  repoId: 'repo-test',
};
const intent = {operationKey: 'clarify-01', runId, brief, target, agent: 'claude'};
const envelope = result => JSON.stringify({ok: true, result});

function observationRunner({tasks, dispatchStatus = 'dispatched', assigneeSession = sessionId,
  firstMessage = `Orca preamble\n=== TASK ===\n${brief}\n`} = {}) {
  const calls = [];
  const run = async (program, args, cwd) => {
    calls.push({program, args, cwd});
    assert.equal(cwd, target.path);
    if (args[0] === 'orchestration' && args[1] === 'task-list') {
      assert.ok(args.includes('--full'));
      assert.equal(args[args.indexOf('--run') + 1], runId);
      return envelope({runId, tasks: tasks ?? [{id: taskId, run_id: runId, spec: brief, dispatch_id: dispatchId}], truncated: false});
    }
    if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
      assert.equal(args[args.indexOf('--task') + 1], taskId);
      assert.ok(args.includes('--full'));
      return envelope({
        dispatch: {id: dispatchId, run_id: runId, task_id: taskId,
          assignee_orca_session_id: assigneeSession, status: dispatchStatus},
      });
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      return envelope({orcaSessionId: sessionId, places: [{worktreeId: target.id, state: 'working'}]});
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      assert.equal(args[args.indexOf('--limit') + 1], '100');
      return envelope({orcaSessionId: sessionId, kind: 'chat', agent: intent.agent, limited: false,
        entries: [{kind: 'message', role: 'user', text: firstMessage}]});
    }
    throw new Error(`unexpected command: ${args.join(' ')}`);
  };
  return {run, calls};
}

test('starts exactly once with a private tree-external spec file and omits --run when not yet bound', async () => {
  let specFile;
  let startCount = 0;
  const result = await startInvestigation({...intent, runId: null}, async (program, args, cwd) => {
    startCount++;
    assert.equal(args[0], 'orchestration');
    assert.equal(args[1], 'worker-start');
    assert.equal(args.includes('--run'), false);
    assert.equal(args[args.indexOf('--environment') + 1], 'local');
    assert.equal(args.filter(value => value === '--environment').length, 1);
    assert.equal(args.filter(value => value === '--json').length, 1);
    assert.equal(args[args.indexOf('--worktree') + 1], `identity:${target.identity}`);
    assert.equal(args[args.indexOf('--agent') + 1], intent.agent);
    assert.equal(cwd, target.path);
    specFile = args[args.indexOf('--spec-file') + 1];
    assert.equal(path.dirname(specFile).startsWith(os.tmpdir()), true);
    assert.equal(await readFile(specFile, 'utf8'), brief);
    assert.equal((await stat(specFile)).mode & 0o777, 0o600);
    return envelope({requestId: 'req_1', runId, taskId, dispatchId, turnStart: 'observed'});
  });
  assert.equal(startCount, 1);
  assert.deepEqual(result, {requestId: 'req_1', runId, taskId, dispatchId, turnStart: 'observed'});
  await assert.rejects(readFile(specFile), {code: 'ENOENT'});
});

test('starts in a caller-bound run and preserves native identifiers from a failed response', async () => {
  let starts = 0;
  const result = await startInvestigation(intent, async (_program, args) => {
    starts++;
    assert.equal(args[args.indexOf('--run') + 1], runId);
    return envelope({runId, taskId, dispatchId});
  });
  assert.equal(starts, 1);
  assert.deepEqual(result, {runId, taskId, dispatchId});

  const failed = Object.assign(new Error('response lost'), {
    stdout: JSON.stringify({ok: false, error: {message: 'worker start failed', data: {
      requestId: 'req_lost', runId, taskId, dispatchId, turnStart: 'accepted',
    }}}),
  });
  await assert.rejects(startInvestigation(intent, async () => { throw failed; }), error => {
    assert.notEqual(error, failed);
    assert.equal(error.message, 'worker start failed');
    assert.deepEqual(error.receipt, {requestId: 'req_lost', runId, taskId, dispatchId, turnStart: 'accepted'});
    return true;
  });
});

test('normalizes native transport, concise failure, and successful full-view receipts from worker-start', async () => {
  const orchestrationRequestId = 'ef62e19a-c756-4d46-93f2-978ab510d812';
  const scenarios = [
    {
      name: 'transport error',
      response: {ok: false, error: {code: 'runtime_timeout', message: 'test transport boundary', data: {
        orchestrationRequestId,
        recovery: {orchestrationRequestId, disposition: 'outcome_unknown', workerDeathInferred: false},
      }}},
      expectedReceipt: {requestId: orchestrationRequestId},
      failed: true,
    },
    {
      name: 'nonzero concise worker-start result',
      response: {ok: false, result: {state: 'failed', failedStage: 'agent_readiness', runId, taskId, dispatchId}},
      expectedReceipt: {runId, taskId, dispatchId},
      failed: true,
    },
    {
      name: 'successful full worker-start view',
      response: {ok: true, result: {runId, taskId, dispatchId, mutation: {requestId}}},
      expectedReceipt: {requestId, runId, taskId, dispatchId},
    },
  ];

  for (const scenario of scenarios) {
    let starts = 0;
    const run = async (_program, args, cwd) => {
      starts++;
      assert.equal(args[0], 'orchestration');
      assert.equal(args[1], 'worker-start');
      assert.equal(args.includes('--run'), false);
      assert.equal(args[args.indexOf('--worktree') + 1], `identity:${target.identity}`);
      assert.equal(args[args.indexOf('--agent') + 1], intent.agent);
      assert.ok(args.includes('--full'));
      assert.deepEqual(args.slice(-3), ['--json', '--environment', 'local']);
      assert.equal(cwd, target.path);
      const output = JSON.stringify(scenario.response);
      if (scenario.failed) throw Object.assign(new Error('native worker-start exited nonzero'), {stdout: output});
      return output;
    };

    if (scenario.failed) {
      await assert.rejects(startInvestigation({...intent, runId: null}, run), error => {
        assert.equal(error.message, scenario.response.error?.message ?? 'Orca 未返回有效回执');
        assert.deepEqual(error.receipt, scenario.expectedReceipt, scenario.name);
        return true;
      });
    } else {
      assert.deepEqual(await startInvestigation({...intent, runId: null}, run), scenario.expectedReceipt, scenario.name);
    }
    assert.equal(starts, 1, scenario.name);
  }
});

test('observes only a unique exact task, linked dispatch, same target session and separated frozen brief', async () => {
  const {run, calls} = observationRunner();
  assert.deepEqual(await observeInvestigation(intent, {runId, taskId, dispatchId}, run), {
    runId, taskId, dispatchId, sessionId, worktreeId: target.id,
  });
  assert.deepEqual(calls.map(call => call.args.slice(0, 2)), [
    ['orchestration', 'task-list'], ['orchestration', 'dispatch-show'], ['agent', 'show'], ['agent', 'read'],
  ]);
});

test('uses the receipt Run when intent is unbound and refuses missing or conflicting Run identity', async () => {
  const {run} = observationRunner();
  assert.equal((await observeInvestigation({...intent, runId: null}, {runId}, run)).runId, runId);
  await assert.rejects(observeInvestigation({...intent, runId: null}, {}, run), /不足以唯一恢复 Run/);
  await assert.rejects(observeInvestigation(intent, {runId: 'run_different'}, run), /冲突/);
});

test('accepts ready-like status only with matching TASK journal, and rejects ambiguous or mismatched evidence', async () => {
  const duplicate = [{id: taskId, run_id: runId, spec: brief}, {id: 'task_other', run_id: runId, spec: brief}];
  await assert.rejects(observeInvestigation(intent, {}, observationRunner({tasks: duplicate}).run), /没有唯一匹配/);
  assert.equal((await observeInvestigation(intent, {}, observationRunner({dispatchStatus: 'ready'}).run)).dispatchId, dispatchId);
  await assert.rejects(observeInvestigation(intent, {}, observationRunner({assigneeSession: null}).run), /缺少原 requestId/);
  await assert.rejects(observeInvestigation(intent, {}, observationRunner({firstMessage: `Orca preamble\n=== TASK ===\nprepended ${brief}`} ).run), /TASK 正文/);
  await assert.rejects(observeInvestigation(intent, {}, observationRunner({firstMessage: `Orca preamble\n=== TASK ===\n${brief}\nappended`} ).run), /TASK 正文/);
  await assert.rejects(observeInvestigation(intent, {}, observationRunner({tasks: [
    {id: taskId, run_id: runId, spec: brief, dispatch_id: 'ctx_wrong'},
  ]}).run), /Dispatch ID 不一致/);
  const fixture = observationRunner();
  const run = async (program, args, cwd) => {
    const text = await fixture.run(program, args, cwd);
    if (args[0] === 'agent' && args[1] === 'show') {
      return envelope({orcaSessionId: sessionId, places: [{worktreeId: 'other-tree'}]});
    }
    return text;
  };
  await assert.rejects(observeInvestigation(intent, {}, run), /目标工作树/);
});

const requestId = '80ba12b3-263f-405e-983a-e7f03233846a';
const assigneeHandle = 'structworker_c645ccfb-3e2f-4897-adda-7e45fbe7396d';

function durableRecoveryRunner({request = {}, worker = {}, tasks, journal = null, released = true,
  missingShowSession = false, missingHistoryIdentity = false} = {}) {
  const calls = [];
  const requestRecord = {
    requestId, state: 'completed', method: 'orchestration.workerStart',
    receipt: {runId, taskId, dispatchId, stage: 'input_accepted', turnStart: 'observed',
      effects: [{kind: 'dispatch_input', id: assigneeHandle, state: 'accepted'}]},
    ...request,
  };
  const workerRecord = {
    dispatch: {id: dispatchId, runId, taskId, assigneeHandle},
    worker: {dispatchId, worktreeId: target.id},
    projection: {runId, taskId, dispatchId, workspace: {id: target.id}, evidence: {durable: true}},
    ...worker,
  };
  return {
    calls,
    run: async (program, args, cwd) => {
      calls.push(args);
      assert.equal(cwd, target.path);
      if (args[0] === 'orchestration' && args[1] === 'request-show') return envelope(requestRecord);
      if (args[0] === 'orchestration' && args[1] === 'task-list') {
        const ids = requestRecord.receipt;
        return envelope({runId: ids.runId, truncated: false, tasks: tasks ?? [
          {id: ids.taskId, run_id: ids.runId, spec: brief, dispatch_id: ids.dispatchId},
        ]});
      }
      if (args[0] === 'orchestration' && args[1] === 'dispatch-show') {
        const ids = requestRecord.receipt;
        return envelope({dispatch: {id: ids.dispatchId, run_id: ids.runId, task_id: ids.taskId,
          assignee_handle: assigneeHandle, assignee_orca_session_id: sessionId}});
      }
      if (args[0] === 'agent' && args[1] === 'show') {
        return envelope({...(missingShowSession ? {} : {orcaSessionId: sessionId}), places: released ? [] : [{worktreeId: target.id}]});
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        if (released) throw new Error('session history unavailable');
        return envelope({...(missingHistoryIdentity ? {} : {orcaSessionId: sessionId, kind: 'chat', agent: intent.agent}), limited: true,
          entries: [{kind: 'message', role: 'user', text: journal}]});
      }
      if (args[0] === 'orchestration' && args[1] === 'worker-show') return envelope(workerRecord);
      throw new Error(`unexpected command: ${args.join(' ')}`);
    },
  };
}

test('uses a complete workerStart request receipt and durable worker projection when the session journal is unavailable', async () => {
  const fixture = durableRecoveryRunner();
  const result = await observeInvestigation({...intent, runId: null}, {requestId}, fixture.run);
  assert.deepEqual(result, {runId, taskId, dispatchId, sessionId, worktreeId: target.id});
  assert.equal(fixture.calls.filter(args => args[1] === 'request-show').length, 2);
  assert.equal(fixture.calls.filter(args => args[1] === 'worker-show').length, 1);
});

test('recovers a missing Run through the supplied original taskId or dispatchId only', async () => {
  for (const source of ['task', 'dispatch']) {
    const fixture = durableRecoveryRunner({released: false, journal: `preamble\n=== TASK ===\n${brief}`});
    let recoveredLookup = false;
    const run = async (program, args, cwd) => {
      if (args[0] === 'orchestration' && source === 'task' && args[1] === 'dispatch-show' && !recoveredLookup) {
        recoveredLookup = true;
        assert.equal(args[args.indexOf('--task') + 1], taskId);
        return envelope({dispatch: {id: dispatchId, run_id: runId, task_id: taskId}});
      }
      if (args[0] === 'orchestration' && source === 'dispatch' && args[1] === 'worker-show') {
        recoveredLookup = true;
        assert.equal(args[args.indexOf('--dispatch') + 1], dispatchId);
        return envelope({dispatch: {id: dispatchId, runId, taskId}, projection: {
          runId, taskId, dispatchId, workspace: {id: target.id}, evidence: {durable: true},
        }});
      }
      return fixture.run(program, args, cwd);
    };
    const originalId = source === 'task' ? {taskId} : {dispatchId};
    const result = await observeInvestigation({...intent, runId: null}, originalId, run);
    assert.equal(result.runId, runId);
    assert.equal(recoveredLookup, true);
  }
});

test('does not use durable fallback when a present first TASK message contradicts the frozen brief', async () => {
  const fixture = durableRecoveryRunner({released: false, journal: `preamble\n=== TASK ===\n${brief} changed`});
  await assert.rejects(observeInvestigation({...intent, runId: null}, {requestId}, fixture.run), /正文与冻结简报不一致/);
  assert.equal(fixture.calls.filter(args => args[1] === 'request-show').length, 1);
  assert.equal(fixture.calls.some(args => args[1] === 'worker-show'), false);
});

test('uses durable evidence when journal fields are missing instead of treating partial readback as success', async () => {
  const fixture = durableRecoveryRunner({released: false, missingShowSession: true, missingHistoryIdentity: true,
    journal: `preamble\n=== TASK ===\n${brief}`});
  const result = await observeInvestigation({...intent, runId: null}, {requestId}, fixture.run);
  assert.deepEqual(result, {runId, taskId, dispatchId, sessionId, worktreeId: target.id});
  assert.equal(fixture.calls.some(args => args[1] === 'worker-show'), true);
});

test('requires exact request acceptance and durable target projection for fallback delivery evidence', async () => {
  for (const options of [
    {request: {requestId: 'req_other'}},
    {request: {method: 'orchestration.send'}},
    {request: {state: 'pending'}},
    {request: {receipt: {runId: 'run_other', taskId, dispatchId, stage: 'input_accepted', turnStart: 'observed',
      effects: [{kind: 'dispatch_input', id: assigneeHandle, state: 'accepted'}]}}},
    {request: {receipt: {runId, taskId, dispatchId, stage: 'setup', turnStart: 'observed',
      effects: [{kind: 'dispatch_input', id: assigneeHandle, state: 'accepted'}]}}},
    {request: {receipt: {runId, taskId, dispatchId, stage: 'input_accepted', turnStart: 'observed',
      effects: [{kind: 'dispatch_input', id: 'other-handle', state: 'accepted'}]}}},
    {worker: {projection: {runId, taskId, dispatchId, workspace: {id: 'other-tree'}, evidence: {durable: true}}}},
  ]) {
    const fixture = durableRecoveryRunner(options);
    await assert.rejects(observeInvestigation({...intent, runId: null}, {requestId}, fixture.run));
  }
});

test('leaves missing task/dispatch identity pending when recovered Run has non-unique exact specs', async () => {
  const fixture = durableRecoveryRunner({
    request: {receipt: {runId, stage: 'input_accepted', turnStart: 'observed',
      effects: [{kind: 'dispatch_input', id: assigneeHandle, state: 'accepted'}]}},
    tasks: [
      {id: taskId, run_id: runId, spec: brief, dispatch_id: dispatchId},
      {id: 'task_retry', run_id: runId, spec: brief, dispatch_id: 'ctx_retry'},
    ],
  });
  await assert.rejects(observeInvestigation({...intent, runId: null}, {requestId}, fixture.run), /没有唯一匹配/);
  assert.equal(fixture.calls.some(args => args[1] === 'worker-show'), false);
});

test('startOrcaWorker cleans up 0600 frozen brief directory when worker-start rejects', async () => {
  let specFile;
  await assert.rejects(
    startOrcaWorker({operationKey: 'gap-operation', runId, brief, target, agent: 'claude'},
      async (_program, args) => {
        specFile = args[args.indexOf('--spec-file') + 1];
        assert.equal(await readFile(specFile, 'utf8'), brief);
        assert.equal((await stat(specFile)).mode & 0o777, 0o600);
        throw Object.assign(new Error('worker-start timed out'), {killed: true});
      }),
    {message: 'worker-start timed out'},
  );
  const directory = path.dirname(specFile);
  assert.match(directory, /xieshu-worker-/);
  await assert.rejects(readdir(directory), {code: 'ENOENT'});
  await assert.rejects(stat(specFile), {code: 'ENOENT'});
});
