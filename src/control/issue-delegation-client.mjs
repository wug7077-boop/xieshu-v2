import { communicationError } from '../domain/communication.mjs';
import { normalizeIssueDelegation } from '../domain/issue-delegation.mjs';
import { issueDelegationReadback, issueDelegationThread } from './issue-delegation.mjs';
import { threadBusiness } from './communication.mjs';

function delegateOnIntake(reservation) {
  const detail = reservation.intakeRequest?.coordinationOnly ? '原工单的受管工作树和会话尚未就绪'
    : 'V1 手动派工已退场，请回读已有委托';
  throw communicationError(409, 'delegation-not-ready', detail);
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
