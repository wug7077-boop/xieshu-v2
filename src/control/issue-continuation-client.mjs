import { Client, Connection } from '@temporalio/client';
import { communicationError, onlyFields, validateOperationKey } from '../domain/communication.mjs';
import { normalizeContinuationPlan } from '../domain/issue-continuation-plan.mjs';
import { deliveryContinuationClient } from './delivery-continuation-client.mjs';
import { recordDriveContinuation } from './communication-drive.mjs';

async function onIntake(reservation, binding, action, body, actor) {
  const connection = await Connection.connect({ address: reservation.address, connectTimeout: '3s' });
  try {
    const client = new Client({ connection });
    return await connection.withDeadline(Date.now() + (action === 'read' ? 8000 : 45_000), async () => {
      const archivedRun = reservation.state === 'done' ? reservation.runId : undefined;
      const info = await client.workflow.getHandle(reservation.workflowId, archivedRun).describe();
      if ((archivedRun && (info.type !== 'issueCoordination' || info.status.name === 'RUNNING')) ||
          !['issueTaskIntake', 'issueCoordination', 'readOnlyAcceptance'].includes(info.type) ||
          info.taskQueue !== 'xieshu-v2-' + reservation.workflowId ||
          (binding.continuation && binding.continuation.intakeRunId !== info.runId)) {
        throw communicationError(409, 'continuation-owner-changed', '原工单登记 Run 无法确认');
      }
      const handle = client.workflow.getHandle(reservation.workflowId, info.runId);
      if (info.status.name !== 'RUNNING') {
        if (action !== 'read') throw communicationError(409, 'continuation-closed', '原工单登记已结束');
        if (info.status.name !== 'COMPLETED') return { mode: 'closed', reason: '原工单登记已结束', executionStatus: info.status.name };
        const result = await handle.result({ followRuns: false });
        return result?.continuation ?? { mode: 'closed', reason: '原工单登记已结束' };
      }
      if (info.type === 'issueTaskIntake' && action !== 'read') {
        throw communicationError(409, 'continuation-closed', 'V1 交付引擎已退场，请回读原登记 Run');
      }
      const { phase } = await handle.query('issueStatus');
      if (!['coordinating', 'delivering'].includes(phase)) {
        if (action === 'read') return { mode: 'unregistered', reason: '等待原登记或工作树就绪' };
        throw communicationError(409, 'continuation-not-ready', '原登记或工作树尚未就绪');
      }
      switch (action) {
        case 'read': return handle.query('issueContinuation');
        case 'register': return handle.executeUpdate('registerIssueContinuation', {
          args: [normalizeContinuationPlan(body, { issue: binding.issue, coordinationOnly: phase === 'coordinating' })],
        });
        case 'mode': return handle.executeUpdate('setIssueContinuationMode', { args: [body.mode] });
        case 'claim': return handle.executeUpdate('claimIssueContinuation', { args: [actor, body.id] });
        case 'result': return handle.executeUpdate('finishIssueContinuation', { args: [actor, body] });
      }
    });
  } finally { await connection.close(); }
}

export function issueContinuationClient(store, { open = onIntake, openV2 } = {}) {
  const onDeliveryCore = deliveryContinuationClient(store, {open: openV2});
  return async (binding, action, body, actor) => {
    const allowed = action === 'read' ? ['operator', 'agent'] :
      ['register', 'mode'].includes(action) ? ['operator'] : ['agent'];
    if (!allowed.includes(actor?.role) || (actor.role === 'agent' && actor.session !== binding.sessionId)) {
      throw communicationError(403, 'continuation-scope-denied', '续办仅由可信操作端登记，原主会话认领和回传');
    }
    if (action === 'mode') {
      onlyFields(body, ['mode'], '续办状态');
      if (!['active', 'paused', 'closed'].includes(body.mode)) throw communicationError(422, 'invalid-continuation-mode', '续办状态须为 active、paused 或 closed');
    }
    const workflowId = binding.threadId + '-intake';
    const reservation = store.operation(binding.repository, workflowId);
    const v2 = reservation?.engineVersion === 'v2';
    if (action === 'claim' || action === 'result') {
      const fields = action === 'claim' ? ['id'] : ['id', 'operationKey', 'sequence', 'outcome'];
      onlyFields(body, v2 ? [...fields, 'commandKey'] : fields, '续办办理');
      if (v2 && body.commandKey !== undefined) validateOperationKey(body.commandKey);
      validateOperationKey(body.id);
      if (action === 'result') {
        validateOperationKey(body.operationKey);
        if (!Number.isSafeInteger(body.sequence) || body.sequence < 1 || !['completed', 'blocked'].includes(body.outcome)) {
          throw communicationError(422, 'invalid-continuation-result', '须提供实际结果的事件序号及 completed 或 blocked');
        }
      }
    }
    const project = store.get(binding.repository);
    // Project health archives closed parents and completed V2 deliveries. Keep their final receipt readable on the bound Run only.
    const archivedRead = action === 'read' && reservation?.state === 'done' && !reservation.discarded &&
      reservation.runId && reservation.runId === binding.continuation?.intakeRunId && (v2
        ? !reservation.intakeRequest?.coordinationOnly && !reservation.intakeRequest?.acceptance &&
          (!reservation.intakeRequest || reservation.intakeRequest.engineVersion === 'v2')
        : reservation.intakeRequest?.coordinationOnly === true);
    if (!binding.issue || !project || reservation?.type !== 'issueTaskIntake' || reservation.workflowId !== workflowId ||
        (reservation.state !== 'reserved' && !archivedRead) || reservation.onboardPlan !== project.onboardPlan || !reservation.address) {
      throw communicationError(409, 'continuation-not-registered', '本事项缺少原普通工单或父单协调登记');
    }
    try {
      if (v2) return await onDeliveryCore(reservation, binding, action, body, actor);
      const response = await open(reservation, binding, action, body, actor);
      if (action !== 'read') recordDriveContinuation(store, binding, action, body, response);
      return response;
    } catch (error) {
      if (error.status !== undefined) throw error;
      throw communicationError(503, 'continuation-run-unavailable', '原登记 Run 暂不可达，请按同一续办操作回读');
    }
  };
}
