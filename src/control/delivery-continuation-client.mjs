import { Client, Connection } from '@temporalio/client';
import { communicationError } from '../domain/communication.mjs';
import { digest } from './communication-access.mjs';

async function onOriginalRun(reservation, action, command, updateId) {
  const connection = await Connection.connect({address: reservation.address, connectTimeout: '3s'});
  try {
    const client = new Client({connection});
    return await connection.withDeadline(Date.now() + (action === 'read' ? 8000 : 45_000), async () => {
      const handle = client.workflow.getHandle(reservation.workflowId, reservation.runId);
      const info = await handle.describe();
      if (info.type !== 'deliveryCoreV2' || info.runId !== reservation.runId ||
          info.taskQueue !== 'xieshu-v2-' + reservation.workflowId) {
        throw communicationError(409, 'continuation-owner-changed', '原 v2 工单 Run 无法确认');
      }
      if (action !== 'read') {
        // Read the same Update receipt even if the original Run closed after applying it.
        if (info.status.name !== 'RUNNING') return handle.getUpdateHandle(updateId).result();
        return handle.executeUpdate(action === 'claim' ? 'claimContinuation' : 'finishContinuation', {updateId, args: [command]});
      }
      if (info.status.name === 'COMPLETED') return (await handle.result({followRuns: false})).continuation;
      if (info.status.name !== 'RUNNING') return {mode: 'closed', executionStatus: info.status.name};
      return handle.query('continuationState');
    });
  } finally { await connection.close(); }
}

export function deliveryContinuationClient(store, {open = onOriginalRun} = {}) {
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
