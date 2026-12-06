import { Client, Connection } from '@temporalio/client';
import { communicationError } from '../domain/communication.mjs';
import { normalizeIssueDelegation } from '../domain/issue-delegation.mjs';
import { issueDelegationReadback, issueDelegationThread } from './issue-delegation.mjs';
import { threadBusiness } from './communication.mjs';

async function delegateOnIntake(reservation, command) {
  const connection = await Connection.connect({address: reservation.address, connectTimeout: '3s'});
  try {
    const client = new Client({connection});
    const handle = client.workflow.getHandle(reservation.workflowId);
    return await connection.withDeadline(Date.now() + 185_000, async () => {
      const execution = await handle.describe();
      if (!['issueTaskIntake', 'issueCoordination', 'readOnlyAcceptance'].includes(execution.type) ||
          execution.status.name !== 'RUNNING') {
        throw communicationError(409, 'delegation-not-ready', '原普通工单 Run 未在办理，请回读已有委托');
      }
      const original = client.workflow.getHandle(reservation.workflowId, execution.runId);
      const state = await original.query('issueStatus');
      if (execution.type !== 'issueTaskIntake' || state.phase !== 'delivering') {
        throw communicationError(409, 'delegation-not-ready', execution.type === 'readOnlyAcceptance' || state.phase === 'read-only-acceptance'
          ? '只读验收不受理派工' : '原工单的受管工作树和会话尚未就绪');
      }
      return original.executeUpdate('delegateIssueWork', {args: [command]});
    });
  } finally {
    await connection.close();
  }
}

export function issueDelegationClient(store, {delegate = delegateOnIntake} = {}) {
  return {
    read: (id, actor) => issueDelegationReadback(store, id, actor),
    async dispatch(id, body, actor) {
      const thread = issueDelegationThread(store, id, actor);
      if (!threadBusiness(store, thread).capabilities.includes('code-write')) {
        throw communicationError(403, 'delegation-not-authorized', '该业务没有代码派工权限');
      }
      const delegation = normalizeIssueDelegation(body);
      const project = store.get(thread.repository);
      const reservation = store.operation(thread.repository, id + '-intake');
      if (!project || !['active', 'paused'].includes(project.state) || reservation?.type !== 'issueTaskIntake' ||
          reservation.workflowId !== id + '-intake' || reservation.state !== 'reserved' ||
          reservation.onboardPlan !== project.onboardPlan) {
        throw communicationError(403, 'delegation-not-authorized', '本单缺少在办的普通工单登记授权');
      }
      try {
        return await delegate(reservation, {actor, delegation});
      } catch (error) {
        if (error.status !== undefined) throw error;
        throw communicationError(503, 'delegation-run-unavailable',
          '暂未取得原工单派工回执。请按原委托键回读或重试。');
      }
    },
  };
}
