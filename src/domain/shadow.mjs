// Pure policy over observed v1 facts. This module never performs or schedules an action.
const handoffRoles = new Map([['assign-topic-lead', 'coordinator'], ['accept-topic-lead', 'lead']]);
const observed = (action, reason) => ({disposition:'observe', action, reason});
const reject = (action, reason) => ({disposition:'reject', action, reason});

export function shadowDeliveryStep({
  view, command, attemptedAction, expectedDigest, appliedDigest, decision,
  expectedGeneration, appliedGeneration,
}) {
  const next = view?.next;
  const action = attemptedAction || next?.action || null;
  const apply = appliedDigest != null;
  const currentDigest = view?.actionDigest ?? expectedDigest;
  if (apply && currentDigest && currentDigest !== appliedDigest) {
    return reject(action, '本次 apply 使用了旧摘要，需原身份重读当前步骤');
  }
  if (apply && (expectedGeneration != null || appliedGeneration != null) && expectedGeneration !== appliedGeneration) {
    return reject(action, '派发代际失配');
  }
  const recorded = next?.decision;
  if (next?.action === 'plan-confirm' && next.state === 'decision' &&
      recorded?.status === 'declined-reference' && recorded.candidate &&
      (next.candidate == null || next.candidate === recorded.candidate)) {
    return {disposition:'external-wait',action:'plan-confirm',reason:'此版计划被拒绝，等待修订或新决定，停止自动复查'};
  }
  if (!next || !action) return observed(action, '缺少办理前的流程快照');
  if (apply && !currentDigest) return observed(action, '缺少办理前摘要');
  if (apply && action !== next.action) return reject(action, '请求动作与当前步骤不一致');

  const requiredRole = handoffRoles.get(action);
  if (requiredRole && apply) {
    // The rehearsal recorder label can name the coordinator even in a lead session.
    const caller = view.actor;
    if (!caller) return observed(action, '缺少当前角色');
    if (caller !== requiredRole) return reject(action, '当前角色不能办理该动作');
    if (next.state === 'work') return {disposition:'allow',action,reason:'此角色的当前动作和摘要匹配'};
  }
  if (apply && next.state !== 'work') return reject(action, '当前阶段不接受该 apply');
  if (next.authorization && apply) {
    const scope = decision?.scope ?? decision;
    if (decision?.state !== 'approval-reference' || !scope || scope.stage !== next.authorization ||
        ['candidate','pr','task','run','issue'].some(key => (scope[key] ?? null) !== (next[key] ?? null))) {
      return reject(action, '缺少与候选和动作范围一致的决定');
    }
  }
  return observed(action, command === 'delivery-decision' ? '决定记录等待可信来源核对' : '只读观察当前业务步骤');
}

// Inputs must already be bound to the same hosting repository and PR by its adapter.
export function candidateMergeGate({repository, pr, sha, currentHead, approval, check}) {
  if (typeof repository !== 'string' || !repository || !Number.isSafeInteger(pr) || pr < 1 ||
      !/^[a-f0-9]{40}$/.test(sha ?? '') || currentHead !== sha) return 'stale-candidate';
  if (approval?.repository !== repository || approval.pr !== pr || approval.sha !== sha ||
      typeof approval.decisionId !== 'string' || !approval.decisionId.trim()) return 'missing-approval';
  if (check?.status === 'pending' && check.head === sha) return 'pending-check';
  if (check?.status !== 'passed' || check.head !== sha) return 'unverified-candidate';
  return 'eligible';
}
