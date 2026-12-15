import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { command, orca, orchestrationIds, orcaModelArgs, orcaTerminalEnvironment, sessionIdFormat, terminalHandleFormat } from './native-orca.mjs';

export { terminalHandleFormat };
export const coordinatorHandleFormat = /^(?:term_[A-Za-z0-9_-]+|orca_session_id:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function validateIntent(intent) {
  assert(intent && typeof intent === 'object', 'intent 必须是对象');
  assert(typeof intent.operationKey === 'string' && intent.operationKey.trim(), 'intent.operationKey 必填');
  assert(typeof intent.brief === 'string' && intent.brief.length > 0, 'intent.brief 必须是完整冻结简报');
  assert(typeof intent.agent === 'string' && intent.agent.trim(), 'intent.agent 必填');
  assert(intent.coordinator == null || (typeof intent.coordinator === 'string' && coordinatorHandleFormat.test(intent.coordinator)),
    'intent.coordinator 无效');
  assert(intent.runId == null || (typeof intent.runId === 'string' && intent.runId), 'intent.runId 无效');
  const target = intent.target;
  assert(target && typeof target === 'object' && typeof target.identity === 'string' && target.identity &&
    typeof target.id === 'string' && target.id && typeof target.path === 'string' && path.isAbsolute(target.path) &&
    typeof target.repoId === 'string' && target.repoId, 'intent.target 必须包含 identity、id、绝对 path 和 repoId');
  assert(target.id === `${target.repoId}::${target.path}`, 'intent.target.id 与 repoId/path 不一致');
}

const receiptFields = ['requestId', 'runId', 'taskId', 'dispatchId', 'turnStart'];

function nativeIds(...sources) {
  const ids = {};
  for (const source of sources) {
    for (const key of receiptFields) {
      const value = source?.[key];
      if (typeof value === 'string' && value) {
        assert(!ids[key] || ids[key] === value, `原生回执中的 ${key} 冲突，待核对`);
        ids[key] = value;
      }
    }
  }
  return ids;
}

function mergeIds(current, incoming, label) {
  for (const key of receiptFields) {
    assert(!current[key] || !incoming[key] || current[key] === incoming[key], `${label} 的 ${key} 与原回执冲突，待核对`);
  }
  return {...current, ...incoming};
}

function coordinatorRunner(coordinator, run) {
  if (!terminalHandleFormat.test(coordinator ?? '')) return run;
  return (program, args, cwd) => {
    // An inherited caller takes precedence over --from in Orca.
    const environment = orcaTerminalEnvironment();
    delete environment.ORCA_TERMINAL_HANDLE;
    return run(program, args, cwd, {environment});
  };
}

function validOrcaId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id);
}

function validateRunIntent(coordinator, objective) {
  assert(typeof coordinator === 'string' && coordinatorHandleFormat.test(coordinator), 'Orca 协调身份无效');
  assert(typeof objective === 'string' && objective.trim(), 'Orca Run 目标必填');
}

export async function createOrcaRun(coordinator, objective, cwd, run = command) {
  validateRunIntent(coordinator, objective);
  const {result} = await orca(coordinatorRunner(coordinator, run),
    ['orchestration', 'run-create', '--from', coordinator, '--objective', objective, '--full'], cwd);
  try {
    // Older replies can contain just the ID. Never accept a contradictory binding.
    const created = result.run;
    const runId = orchestrationIds(result).runId ?? result.runId;
    assert(validOrcaId(runId), 'Orca 未返回有效的 Run ID');
    const {requestId} = nativeIds(result, result.mutation, {runId});
    assert((created?.coordinator_handle === undefined || created.coordinator_handle === coordinator) &&
      (created?.objective === undefined || created.objective === objective), 'Orca Run 的协调终端或目标不符，待核对');
    return {runId, ...(requestId && {requestId})};
  } catch (error) {
    const requestId = result.mutation?.requestId ?? result.requestId;
    if (typeof requestId === 'string' && requestId) error.receipt = {requestId};
    throw error;
  }
}

export async function recoverOrcaRun({coordinator, objective, requestId}, cwd, run = command) {
  validateRunIntent(coordinator, objective);
  if (requestId !== undefined) {
    assert(validOrcaId(requestId), '原 run-create 请求号无效，待核对');
    const {result} = await orca(coordinatorRunner(coordinator, run),
      ['orchestration', 'request-show', '--request', requestId, '--full'], cwd);
    assert(result.requestId === requestId && result.method === 'orchestration.runCreate' && result.state === 'completed',
      '原 run-create 请求号、方法或完成状态不符，待核对');
    const created = result.receipt?.run;
    assert(validOrcaId(created?.id) && created.coordinator_handle === coordinator && created.objective === objective,
      '原 run-create 回执的 Run、协调终端或目标不符，待核对');
    nativeIds(result, result.receipt, result.receipt.mutation, {runId: created.id});
    return created.id;
  }

  let cursor, match;
  const cursors = new Set();
  do {
    const args = ['orchestration', 'run-list', '--full', '--limit', '100'];
    if (cursor) args.push('--cursor', cursor);
    const {result} = await orca(run, args, cwd);
    assert(Array.isArray(result.runs), 'Orca Run 清单不可核对');
    for (const entry of result.runs) {
      if (entry.objective !== objective || entry.coordinator_handle !== coordinator) continue;
      assert(validOrcaId(entry.id) && (!match || match === entry.id), '原委托的 Orca Run 无法唯一确认');
      match = entry.id;
    }
    cursor = result.nextCursor;
    assert((!cursor && !result.truncated) || (typeof cursor === 'string' && cursor && !cursors.has(cursor)), 'Orca Run 清单不完整');
    cursors.add(cursor);
  } while (cursor);
  return match;
}

/** Start exactly one Orca worker using the frozen brief from the intent. */
export async function startOrcaWorker(intent, run = command) {
  validateIntent(intent);
  const modelArgs = orcaModelArgs(intent);
  assert(!terminalHandleFormat.test(intent.coordinator ?? '') || intent.runId, 'Orca 终端派工必须指定原 Run ID');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-worker-'));
  const specFile = path.join(directory, 'brief.txt');
  try {
    await writeFile(specFile, intent.brief, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    const args = ['orchestration', 'worker-start', '--spec-file', specFile];
    if (intent.runId) args.push('--run', intent.runId);
    if (intent.coordinator) args.push('--from', intent.coordinator);
    args.push('--worktree', `identity:${intent.target.identity}`, '--agent', intent.agent, '--full');
    args.push(...modelArgs);
    const {result} = await orca(coordinatorRunner(intent.coordinator, run), args, intent.target.path);
    const ids = nativeIds(result, result.receipt, result.mutation, orchestrationIds(result));
    const boundIds = intent.runId ? mergeIds(ids, {runId: intent.runId}, 'intent') : ids;
    return {
      ...boundIds,
    };
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}

function taskIdFrom(task) { return task?.id ?? task?.task_id; }
function dispatchIdFrom(task) { return task?.dispatch_id ?? task?.dispatchId; }
function runIdFromDispatch(dispatch) { return dispatch?.run_id ?? dispatch?.runId; }
function taskIdFromDispatch(dispatch) { return dispatch?.task_id ?? dispatch?.taskId; }
function dispatchIdFromDispatch(dispatch) { return dispatch?.id ?? dispatch?.dispatch_id ?? dispatch?.dispatchId; }

function firstFrozenBrief(message, brief) {
  if (typeof message !== 'string') return null;
  const delimiter = '\n=== TASK ===\n';
  const delimiterIndex = message.lastIndexOf(delimiter);
  if (delimiterIndex < 0) return null;
  if (message.indexOf(delimiter) !== delimiterIndex) return false;
  const body = message.slice(delimiterIndex + delimiter.length);
  const withoutOneFinalNewline = value => value.replace(/\r?\n$/u, '');
  return withoutOneFinalNewline(body) === withoutOneFinalNewline(brief);
}

function sessionIdFrom(dispatch) {
  const direct = dispatch?.assignee_orca_session_id ?? dispatch?.assigneeOrcaSessionId;
  if (direct != null) {
    assert(typeof direct === 'string' && sessionIdFormat.test(direct), 'Dispatch 的 assignee session ID 无效，待核对');
    return direct;
  }
  const pane = dispatch?.assignee_pane_key ?? dispatch?.assigneePaneKey;
  return typeof pane === 'string'
    ? /^structured-agent-session-([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}):/i.exec(pane)?.[1]
    : undefined;
}

function dispatchSender(dispatch) {
  const handle = dispatch.assignee_handle ?? dispatch.assigneeHandle;
  const paneKey = dispatch.assignee_pane_key ?? dispatch.assigneePaneKey;
  return {...(handle && {handle}), ...(paneKey && {paneKey})};
}

// Earlier delegation receipts have no sender snapshot. Re-read only the original dispatch.
export async function readOrcaWorkerSender({assignee, target, agent}, run = command) {
  const {result: {dispatch}} = await orca(run, ['orchestration', 'dispatch-show', '--task', assignee.taskId, '--full']);
  assert(dispatchIdFromDispatch(dispatch) === assignee.dispatchId && runIdFromDispatch(dispatch) === assignee.runId &&
    taskIdFromDispatch(dispatch) === assignee.taskId, '原 Worker 发送身份的 Run、Task 或 Dispatch 不符');
  const sessionId = sessionIdFrom(dispatch) ?? await terminalSession({target, agent, allowTerminal: true}, dispatch, run);
  assert(sessionId?.toLowerCase() === assignee.sessionId.toLowerCase(), '原 Worker 发送会话已变化');
  return dispatchSender(dispatch);
}

const TERMINATED_LIVENESS = new Set(['exited', 'dead']);
const TERMINATED_TERMINAL_STATES = new Set(['released', 'exited', 'closed']);
const TERMINATED_WORKER_STATES = new Set(['failed', 'exited', 'terminated', 'cancelled', 'canceled']);

function firstNonEmptyText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Read-only lifecycle probe for a dispatched Orca worker. Never mistakes an unreachable probe for exit. */
export async function inspectOrcaWorkerLifecycle(dispatchId, cwd, run = command) {
  if (!validOrcaId(dispatchId)) {
    return {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null, reason: 'invalid-dispatch-id'};
  }
  try {
    const read = (program, args, directory) => run(program, args, directory, {timeout: 5000});
    const {result} = await orca(read, ['orchestration', 'worker-show', '--dispatch', dispatchId], cwd);
    const observedId = firstNonEmptyText(
      result?.dispatchId,
      dispatchIdFromDispatch(result?.dispatch),
      result?.worker?.dispatchId,
      result?.projection?.dispatchId,
    );
    if (observedId && observedId !== dispatchId) {
      return {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null, reason: 'dispatch-id-mismatch'};
    }
    const state = firstNonEmptyText(result?.state, result?.worker?.state, result?.dispatch?.state, result?.projection?.state);
    const stage = firstNonEmptyText(result?.stage, result?.worker?.stage, result?.dispatch?.stage, result?.projection?.stage);
    const liveness = firstNonEmptyText(
      result?.liveness,
      result?.worker?.liveness,
      result?.observation?.liveness,
      result?.projection?.liveness,
    );
    const terminalState = firstNonEmptyText(
      result?.terminalState,
      result?.terminal_state,
      result?.worker?.terminalState,
      result?.worker?.terminal_state,
      result?.observation?.terminalState,
      result?.observation?.terminal_state,
      result?.projection?.terminalState,
      result?.projection?.terminal_state,
    );
    if (state === null && stage === null && liveness === null && terminalState === null) {
      return {status: 'unavailable', state: null, stage: null, liveness: null, terminalState: null, reason: 'empty-lifecycle'};
    }
    return {status: 'available', state, stage, liveness, terminalState};
  } catch (error) {
    return {
      status: 'unavailable',
      state: null,
      stage: null,
      liveness: null,
      terminalState: null,
      reason: error?.nativeCode ?? error?.code ?? 'worker-show-unavailable',
    };
  }
}

export function isOrcaWorkerTerminated(lifecycle) {
  if (!lifecycle || lifecycle.status !== 'available') return false;
  const liveness = typeof lifecycle.liveness === 'string' ? lifecycle.liveness.trim().toLowerCase() : '';
  const terminalState = typeof lifecycle.terminalState === 'string' ? lifecycle.terminalState.trim().toLowerCase() : '';
  const state = typeof lifecycle.state === 'string' ? lifecycle.state.trim().toLowerCase() : '';
  return TERMINATED_LIVENESS.has(liveness) ||
    TERMINATED_TERMINAL_STATES.has(terminalState) ||
    TERMINATED_WORKER_STATES.has(state);
}

async function terminalSession(intent, dispatch, run) {
  const pane = dispatch?.assignee_pane_key ?? dispatch?.assigneePaneKey;
  if (!intent.allowTerminal || typeof pane !== 'string') return undefined;
  const {result} = await orca(run, ['agent', 'list', '--worktree', 'identity:' + intent.target.identity], intent.target.path);
  assert(Array.isArray(result.agents) && !result.truncated, '原承办终端的会话清单不完整，待核对');
  const matches = result.agents.filter(agent => agent.kind === 'terminal' && agent.paneKey === pane &&
    agent.worktreeId === intent.target.id && agent.agent === intent.agent);
  return matches.length === 1 ? matches[0].orcaSessionId : undefined;
}

async function verifyDurableDelivery(intent, ids, dispatch, run) {
  assert(ids.requestId, '首发 journal 不可读且缺少原 requestId，待核对');
  const cwd = intent.target.path;
  const {result: request} = await orca(run, ['orchestration', 'request-show', '--request', ids.requestId, '--full'], cwd);
  assert(request.requestId === ids.requestId && request.method === 'orchestration.workerStart' && request.state === 'completed',
    '原 worker-start request 的 ID、method 或 state 未完整匹配，待核对');
  const receipt = request.receipt;
  assert(receipt?.runId === ids.runId && receipt.taskId === ids.taskId && receipt.dispatchId === ids.dispatchId &&
    receipt.stage === 'input_accepted' && receipt.turnStart === 'observed',
  '原 worker-start receipt 缺少匹配的 Run/Task/Dispatch 或已接受首发证据，待核对');
  mergeIds(ids, nativeIds(request, receipt), 'request-show');
  const handle = dispatch?.assignee_handle ?? dispatch?.assigneeHandle;
  const inputs = receipt.effects?.filter(effect => effect?.kind === 'dispatch_input') ?? [];
  assert(typeof handle === 'string' && inputs.length === 1 && inputs[0].state === 'accepted' && inputs[0].id === handle,
    '原 request 未证明向该 assignee 接受首发输入，待核对');

  const {result: worker} = await orca(run, ['orchestration', 'worker-show', '--dispatch', ids.dispatchId, '--full'], cwd);
  const projection = worker.projection;
  assert(projection?.evidence?.durable === true && projection.runId === ids.runId &&
    projection.taskId === ids.taskId && projection.dispatchId === ids.dispatchId &&
    projection.workspace?.id === intent.target.id,
  '原 worker 的 durable projection 未绑定到目标树及原 Run/Task/Dispatch，待核对');
  const workerDispatch = worker.dispatch;
  if (workerDispatch) {
    const observed = nativeIds(workerDispatch, {
      runId: workerDispatch.run_id ?? workerDispatch.runId,
      taskId: taskIdFromDispatch(workerDispatch),
      dispatchId: dispatchIdFromDispatch(workerDispatch),
    });
    mergeIds(ids, observed, 'worker-show');
    const observedHandle = workerDispatch.assignee_handle ?? workerDispatch.assigneeHandle;
    assert(!observedHandle || observedHandle === handle, 'worker-show assignee 与原首发回执不一致，待核对');
  }
  if (worker.worker?.dispatchId) assert(worker.worker.dispatchId === ids.dispatchId, 'worker-show worker dispatchId 不一致，待核对');
  if (worker.worker?.worktreeId) assert(worker.worker.worktreeId === intent.target.id, 'worker-show worker 工作树不一致，待核对');
  return sessionIdFrom(dispatch) ?? sessionIdFrom(workerDispatch) ?? await terminalSession(intent, dispatch, run);
}

async function recoverRunId(intent, ids, run) {
  let recovered = {...ids};
  const cwd = intent.target.path;
  if (!recovered.runId && recovered.requestId) {
    const {result} = await orca(run, ['orchestration', 'request-show', '--request', recovered.requestId, '--full'], cwd);
    assert(result.requestId === recovered.requestId, 'request-show 返回了不同的 requestId，待核对');
    assert(result.method === 'orchestration.workerStart', '原 request 不是 orchestration.workerStart，待核对');
    assert(result.state === 'completed', '原 worker-start request 尚未完成，待核对');
    recovered = mergeIds(recovered, nativeIds({requestId: result.requestId}, result, result.receipt), 'request-show');
  }
  if (!recovered.runId && recovered.taskId) {
    const {result} = await orca(run, ['orchestration', 'dispatch-show', '--task', recovered.taskId, '--full'], cwd);
    const dispatch = result.dispatch;
    assert(dispatch && taskIdFromDispatch(dispatch) === recovered.taskId, '原 taskId 未唯一对应 dispatch-show 记录，待核对');
    recovered = mergeIds(recovered, nativeIds(result, {
      runId: runIdFromDispatch(dispatch),
      taskId: taskIdFromDispatch(dispatch),
      dispatchId: dispatchIdFromDispatch(dispatch),
    }), 'dispatch-show');
  }
  if (!recovered.runId && recovered.dispatchId) {
    const {result} = await orca(run, ['orchestration', 'worker-show', '--dispatch', recovered.dispatchId, '--full'], cwd);
    const dispatch = result.dispatch;
    const projection = result.projection;
    assert(projection?.evidence?.durable === true && projection.workspace?.id === intent.target.id,
      '原 worker-show 缺少 durable 目标工作树证据，待核对');
    const observed = nativeIds(result, projection, {
      runId: runIdFromDispatch(dispatch),
      taskId: taskIdFromDispatch(dispatch),
      dispatchId: dispatchIdFromDispatch(dispatch) ?? projection?.dispatchId,
    });
    assert(observed.dispatchId === recovered.dispatchId, '原 dispatchId 未对应 worker-show 记录，待核对');
    recovered = mergeIds(recovered, observed, 'worker-show');
  }
  if (!recovered.runId && intent.coordinator && !terminalHandleFormat.test(intent.coordinator)) {
    const {result} = await orca(run, ['orchestration', 'run-current', '--from', intent.coordinator, '--full'], cwd);
    recovered = mergeIds(recovered, nativeIds({runId: result.run?.id}), 'run-current');
  }
  assert(typeof recovered.runId === 'string' && recovered.runId, '原生 request/task/dispatch 记录仍不足以唯一恢复 Run，待核对');
  return recovered;
}

/** Read the original Run and require unique task, dispatch, target session, and frozen brief evidence. */
export async function observeOrcaWorker(intent, receipt = {}, run = command) {
  validateIntent(intent);
  let ids = nativeIds(receipt);
  if (intent.runId) ids = mergeIds(ids, {runId: intent.runId}, 'intent');
  ids = await recoverRunId(intent, ids, run);
  const {runId} = ids;
  const cwd = intent.target.path;
  const listed = (await orca(run, ['orchestration', 'task-list', '--run', runId, '--full'], cwd)).result;
  const tasks = listed.tasks;
  assert(Array.isArray(tasks) && listed.runId === runId && listed.truncated !== true,
    '原 Run 的 task-list 不完整或 Run ID 不匹配，待核对');
  const candidates = tasks.filter(task => task?.run_id === runId && task?.spec === intent.brief);
  const requestedTaskId = ids.taskId;
  const matchingTasks = candidates.filter(task =>
    (!requestedTaskId || taskIdFrom(task) === requestedTaskId) &&
    (!ids.dispatchId || dispatchIdFrom(task) === ids.dispatchId));
  assert(matchingTasks.length === 1, '原 Run 中没有唯一匹配精确冻结简报/原生 task ID 的 Task，待核对');
  const task = matchingTasks[0];
  const taskId = taskIdFrom(task);
  assert(typeof taskId === 'string' && taskId, '匹配 Task 缺少原生 ID，待核对');

  const detail = (await orca(run, ['orchestration', 'dispatch-show', '--task', taskId, '--full'], cwd)).result;
  const dispatch = detail.dispatch;
  const dispatchId = dispatchIdFromDispatch(dispatch);
  assert(runIdFromDispatch(dispatch) === runId && taskIdFromDispatch(dispatch) === taskId && dispatchId &&
    dispatchIdFrom(task) === dispatchId, '原 task-list 与 dispatch 的 Run、Task 或 Dispatch ID 不一致，待核对');
  if (detail.run) assert((detail.run.id ?? detail.run.run_id) === runId, 'dispatch-show 的附加 Run 信息不一致，待核对');
  if (detail.task) assert(taskIdFrom(detail.task) === taskId && detail.task.run_id === runId &&
    detail.task.spec === intent.brief && dispatchIdFrom(detail.task) === dispatchId,
  'dispatch-show 的附加 Task 信息不一致，待核对');
  assert(!ids.dispatchId || ids.dispatchId === dispatchId, 'receipt.dispatchId 与原 Dispatch 不一致，待核对');
  const sessionId = sessionIdFrom(dispatch);
  let boundToTarget = false;
  let journalEvidence = false;
  if (sessionId) {
    const session = `orca_session_id:${sessionId}`;
    const [showResult, readResult] = await Promise.allSettled([
      orca(run, ['agent', 'show', session], cwd).then(reply => reply.result),
      orca(run, ['agent', 'read', session, '--limit', '100'], cwd).then(reply => reply.result),
    ]);
    if (showResult.status === 'fulfilled') {
      const shown = showResult.value;
      assert(!shown.orcaSessionId || shown.orcaSessionId === sessionId, 'agent show 返回了不同 session，待核对');
      const places = shown.places ?? [];
      assert(places.length === 0 || places.every(place => place.worktreeId === intent.target.id),
        'assignee session 绑定到了其他目标工作树，待核对');
      boundToTarget = shown.orcaSessionId === sessionId && places.length > 0;
    }
    if (readResult.status === 'fulfilled') {
      const history = readResult.value;
      assert(!history.orcaSessionId || history.orcaSessionId === sessionId, 'agent read 返回了不同 session，待核对');
      assert(!history.agent || history.agent === intent.agent, '原 assignee session 的 agent 不一致，待核对');
      if (!(intent.allowTerminal && history.kind === 'terminal')) {
        assert(!history.kind || history.kind === 'chat', '原 assignee session 不是 chat，待核对');
        const first = history.entries?.[0];
        let evidence = first?.kind === 'message' && first.role === 'user'
          ? firstFrozenBrief(first.text, intent.brief) : null;
        if (evidence === null && history.limited !== true && first?.kind === 'message' && first.role === 'user') evidence = false;
        assert(evidence !== false, '原会话首发 TASK 正文与冻结简报不一致，待核对');
        journalEvidence = history.orcaSessionId === sessionId && history.kind === 'chat' &&
          history.agent === intent.agent && evidence === true;
      }
    }
  }
  const sender = intent.coordinator ? dispatchSender(dispatch) : undefined;
  const assignment = {runId, taskId, dispatchId, worktreeId: intent.target.id, ...(sender && {sender})};
  if (journalEvidence && boundToTarget) return {...assignment, sessionId};

  const durableIds = mergeIds(ids, {runId, taskId, dispatchId}, 'task-list/dispatch-show');
  const durableSessionId = await verifyDurableDelivery(intent, durableIds, dispatch, run);
  const confirmedSessionId = sessionId ?? durableSessionId;
  assert(typeof confirmedSessionId === 'string' && sessionIdFormat.test(confirmedSessionId),
    '缺少可核实的原 assignee session ID，待核对');
  return {...assignment, sessionId: confirmedSessionId};
}
