import { communicationError } from '../../../../src/domain/communication.mjs';
import { normalizeIssueDelegation } from '../domain/issue-delegation.mjs';
import { issueDelegationReadback } from '../../../../src/control/issue-delegation.mjs';
import { threadBusiness } from '../../../../src/control/communication.mjs';

export function issueDelegationClient(store, {delegate} = {}) {
  return {
    read: (id, actor) => issueDelegationReadback(store, id, actor),
    async dispatch(id, body, actor) {
      const {thread} = issueDelegationReadback(store, id, actor);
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
