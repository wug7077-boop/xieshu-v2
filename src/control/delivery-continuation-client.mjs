import { Client, Connection } from '@temporalio/client';
import { communicationError } from '../domain/communication.mjs';
import { finishContinuation } from '../domain/delivery-core.mjs';
import { digest } from './communication-access.mjs';

/** A closed Run can only return a successful Update receipt confirmed in its history. */
export async function readClosedContinuationUpdate(handle, updateId) {
  const {events} = await handle.fetchHistory();
  const last = events.at(-1);
  if (!(last?.workflowExecutionCompletedEventAttributes || last?.workflowExecutionFailedEventAttributes ||
        last?.workflowExecutionCanceledEventAttributes || last?.workflowExecutionTerminatedEventAttributes ||
        last?.workflowExecutionTimedOutEventAttributes || last?.workflowExecutionContinuedAsNewEventAttributes)) {
    throw new Error('未能确认原 Run 的完整终态历史');
  }
  const acceptedId = events.find(event =>
    event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.meta?.updateId === updateId)?.eventId?.toString();
  const completed = events.find(({workflowExecutionUpdateCompletedEventAttributes: receipt}) => receipt &&
    (receipt.meta?.updateId === updateId || (acceptedId && receipt.acceptedEventId?.toString() === acceptedId)));
  if (!completed) return null;
  const {outcome} = completed.workflowExecutionUpdateCompletedEventAttributes;
  if (outcome?.failure) return null;
  if (!outcome?.success) throw new Error('未能确认原 Run 的 Update 回执');
  return handle.getUpdateHandle(updateId).result();
}

async function onOriginalRun(reservation, action, command, updateId, store) {
  const connection = await Connection.connect({address: reservation.address, connectTimeout: '3s'});
  try {
    const client = new Client({connection});
    return await connection.withDeadline(Date.now() + (action === 'read' ? 8000 : 45_000), async () => {
      const handle = client.workflow.getHandle(reservation.workflowId, reservation.runId);
      const info = await handle.describe();
      if (info.type !== 'deliveryCoreV2' || info.runId !== reservation.runId ||
          info.taskQueue !== 'xieshu-v2-' + reservation.workflowId ||
          (reservation.state === 'done' && info.status.name === 'RUNNING')) {
        throw communicationError(409, 'continuation-owner-changed', '原 v2 工单 Run 无法确认');
      }
      if (info.status.name !== 'RUNNING') {
        if (action !== 'read') {
          const prior = await connection.withDeadline(Date.now() + 1500, () => readClosedContinuationUpdate(handle, updateId));
          if (prior) return prior;
        }
        const terminal = info.status.name === 'COMPLETED'
          ? (await handle.result({followRuns: false})).continuation
          : {...store.latestTransitionEvent(reservation.workflowId.slice(0, -'-intake'.length), reservation.runId)?.payload.continuation,
            mode: 'closed', executionStatus: info.status.name};
        if (action === 'read') return terminal;
        if (action === 'finish' && terminal?.items) {
          const response = finishContinuation(terminal, command, undefined);
          if (response.status !== 'read-result') return response;
        }
        return {status: 'blocked', reason: 'continuation-run-closed', executionStatus: info.status.name};
      }
      if (action !== 'read') {
        return handle.executeUpdate(action === 'claim' ? 'claimContinuation' : 'finishContinuation', {updateId, args: [command]});
      }
      return handle.query('continuationState');
    });
  } finally { await connection.close(); }
}

export function deliveryContinuationClient(store, {open = (reservation, action, command, updateId) => onOriginalRun(reservation, action, command, updateId, store)} = {}) {
  return async (reservation, binding, action, body, actor) => {
    if (!reservation.runId || reservation.runId !== binding.continuation?.intakeRunId ||
        binding.sessionId !== binding.continuation.sessionId) {
      throw communicationError(409, 'continuation-owner-changed', '未确认原 v2 工单 Run 与主会话');
    }
    if (action === 'read') return open(reservation, action);
    if (!['claim', 'result'].includes(action)) {
      throw communicationError(409, 'continuation-plan-pinned', 'v2 续办待办由原交付 Run 的跃迁生成');
    }
    const commandKey = body.commandKey ?? (action === 'claim' ? body.id : body.operationKey);
    const key = {threadId: binding.threadId, runId: reservation.runId,
      action: action === 'claim' ? 'claim' : 'finish', operationKey: commandKey};
    const command = {...body, commandKey, sessionId: actor.session};
    const updateId = 'continuation-' + digest(JSON.stringify([key.threadId, key.runId, key.action, key.operationKey]));
    const commandRow = store.transaction(() => {
      const thread = store.communicationThread(binding.threadId);
      if (thread?.sessionId !== actor.session || thread.continuation?.intakeRunId !== key.runId) {
        throw communicationError(409, 'continuation-owner-changed', '原 v2 工单主会话已变化');
      }
      return store.reserveContinuationCommand(key, updateId, command);
    });
    if (commandRow.status !== 'pending') return commandRow.result;
    const response = await open(reservation, key.action, command, updateId);
    return store.finishContinuationCommand(key, updateId, response.status === 'blocked' ? 'rejected' : 'applied', response);
  };
}

/** Resume committed requests after a daemon restart, using the original owner and Update ID. */
export async function recoverDeliveryContinuationCommands(store, {open = (reservation, action, command, updateId) => onOriginalRun(reservation, action, command, updateId, store)} = {}) {
  await Promise.all(store.pendingContinuationCommands().map(async row => {
    const thread = store.communicationThread(row.threadId);
    const workflowId = row.threadId + '-intake';
    const reservation = thread && store.operation(thread.repository, workflowId);
    const project = thread && store.get(thread.repository);
    if (reservation?.engineVersion !== 'v2' || reservation.workflowId !== workflowId ||
        reservation.onboardPlan !== project?.onboardPlan || reservation.address == null || reservation.state !== 'reserved' ||
        reservation.runId !== row.runId || thread.continuation?.intakeRunId !== row.runId ||
        thread.sessionId !== row.command.sessionId) {
      store.finishContinuationCommand(row, row.updateId, 'rejected', {status: 'blocked', reason: 'continuation-owner-changed'});
      return;
    }
    let response;
    try { response = await open(reservation, row.action, row.command, row.updateId); }
    catch (error) {
      if (error.status !== 409) {
        store.deferContinuationCommand(row.updateId);
        return;
      }
      response = {status: 'blocked', reason: error.code ?? 'continuation-owner-changed'};
    }
    store.finishContinuationCommand(row, row.updateId, response.status === 'blocked' ? 'rejected' : 'applied', response);
  }));
}
