import { communicationError, onlyFields, SESSION_ID_PATTERN } from './communication.mjs';

export const STARTUP_CONTINUATION_PLAN = {
  replies: true,
  steps: [{id: 'verify-candidate', when: 'candidate',
    next: '只读核对本工单原交付 Run、Worker 原报告与候选完整 SHA。记录核对结果，或记录阻塞原因和实际发布状态。'}],
};

const deliveryConditions = ['candidate', 'ci-passed', 'ci-failed'];
const childPhases = ['merged', 'repair-budget-exhausted', 'reconciliation-required'];
const childActions = ['verify', 'verify-merge', 'deployment', 'start-issue'];
const stepId = /^[a-z][a-z0-9-]{0,47}$/;
const fail = message => { throw communicationError(422, 'invalid-continuation', message); };
const issueNumber = value => Number.isSafeInteger(value) && value > 0;

export function normalizeContinuationPlan(input, { issue, coordinationOnly }) {
  onlyFields(input, ['steps', 'replies'], '工单续办计划');
  const { steps = [], replies = true } = input;
  if (typeof replies !== 'boolean' || !Array.isArray(steps) || steps.length > 20 || (!steps.length && !replies)) {
    fail('须登记答复续办或至少一项接续条件，单次至多 20 项');
  }
  const ids = new Set();
  const normalized = steps.map(step => {
    const child = step?.when === 'child-terminal';
    onlyFields(step, ['id', 'when', 'next', ...(child ? ['childIssue', 'childRunId', 'phase', 'action', 'targetIssue', 'authorization'] : [])], '续办步骤');
    const { id, when, next } = step;
    if (typeof id !== 'string' || !stepId.test(id) || ids.has(id) || typeof next !== 'string' || !next.trim() || next.length > 2000) {
      fail('每项须有唯一的小写步骤键和具体下一步');
    }
    ids.add(id);
    const common = { id, when, next: next.trim() };
    if (!child) {
      if (coordinationOnly || !deliveryConditions.includes(when)) fail('候选和 CI 须登记在原单 PR 工单');
      return common;
    }
    const { childIssue, childRunId, phase, action, targetIssue, authorization } = step;
    if (!coordinationOnly || !issueNumber(childIssue) || childIssue === issue || typeof childRunId !== 'string' || !SESSION_ID_PATTERN.test(childRunId) ||
        !childPhases.includes(phase) || !childActions.includes(action)) {
      fail('父单步骤须固定子工单、交付 Run、终点和后续动作');
    }
    if (action === 'verify-merge' && phase !== 'merged') fail('核对合入须指定 merged 终点');
    if (action === 'start-issue' ? !issueNumber(targetIssue) || targetIssue === issue || targetIssue === childIssue : targetIssue !== undefined) {
      fail('后续开工须固定另一张工单');
    }
    if (authorization !== undefined) {
      onlyFields(authorization, ['requestId', 'option'], '续办授权来源');
      if (typeof authorization.requestId !== 'string' || !SESSION_ID_PATTERN.test(authorization.requestId) || typeof authorization.option !== 'string' ||
          !authorization.option.trim() || authorization.option.length > 300) fail('授权须指向本线程的原请求和准确选项');
    }
    return { ...common, childIssue, childRunId, phase, action, ...(targetIssue !== undefined && { targetIssue }),
      ...(authorization && { authorization: { requestId: authorization.requestId, option: authorization.option } }) };
  });
  return { steps: normalized, replies };
}
