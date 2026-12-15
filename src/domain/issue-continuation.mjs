const sha = /^[0-9a-f]{40}$/i;
const issueNumber = value => Number.isSafeInteger(value) && value > 0;

function deliveryItem(step, delivery) {
  const { phase, pr, reportId, runId, check, checkUrl } = delivery ?? {};
  const candidate = sha.test(delivery?.sha ?? '') && reportId ? delivery.sha : null;
  const item = { id: `delivery:${step.id}:${candidate ?? 'pending'}`, step, kind: 'delivery',
    evidence: { runId, phase, pr, sha: candidate, reportId, check, checkUrl } };
  if (!delivery || delivery.state === 'unavailable') return { ...item, reason: '等待核对原交付 Run' };
  if (delivery.state === 'ended') {
    if (phase === 'reconciliation-required' && candidate && pr === null && step.when === 'candidate') {
      return { ...item, ready: true, step: { ...step,
        next: '只读核对原交付 Run、Worker 回报的完整 SHA 与首次发布的阻塞，留下办理回执。' },
        reason: '首次发布待核对' };
    }
    return { ...item, invalid: true, reason: '原交付 Run 已结束' };
  }
  if (!candidate) return { ...item, reason: '等待原候选交卷' };
  if (phase === 'reconciliation-required' || delivery.blockedSha === candidate) {
    return { ...item, invalid: true, reason: '当前候选待核对或已被门禁阻断' };
  }
  if (['rechecking-for-merge', 'merging', 'awaiting-merge-reconciliation', 'merged'].includes(phase)) {
    return { ...item, reason: '原 Workflow 正按候选批准办理，等待其回执' };
  }
  if (step.when === 'candidate') {
    if (phase === 'awaiting-repair-candidate') return { ...item, reason: '等待返修交卷' };
    if (phase === 'awaiting-base-sync') return { ...item, reason: '等待同步最新主线后交卷' };
    return { ...item, ready: true };
  }
  const passed = check === 'passed' && ['awaiting-approval', 'awaiting-review'].includes(phase);
  if (!pr || !(step.when === 'ci-passed' ? passed : check === 'failed')) {
    return { ...item, reason: phase === 'awaiting-approval' ? '等待当前候选的人工合并批准' : '等待当前候选的约定 CI 结果' };
  }
  return { ...item, ready: true };
}

export function canVerifyChildMerge(item) {
  const {step, evidence} = item ?? {};
  return item?.kind === 'child' && step?.when === 'child-terminal' && step.action === 'verify-merge' &&
    step.phase === 'merged' && item.ready === true && !item.result &&
    evidence?.state === 'ended' && evidence.phase === 'merged' && evidence.issue === step.childIssue &&
    evidence.runId === step.childRunId && typeof evidence.baseBranch === 'string' && !!evidence.baseBranch;
}

function childItem(step, child, authority) {
  const item = { id: 'child:' + step.id, step, kind: 'child',
    evidence: { issue: step.childIssue, runId: step.childRunId, ...child, ...(authority && { authority }) } };
  if (!child || child.state === 'unavailable') return { ...item, reason: '等待核对指定子单原交付 Run' };
  if (!['verify', 'verify-merge'].includes(step.action) && !authority) return { ...item, reason: '等待该部署或开工动作的独立授权' };
  if (child.state !== 'ended') return { ...item, reason: '等待指定子单交付 Run 结束' };
  if (child.phase !== step.phase || (step.phase === 'merged' &&
      (!sha.test(child.sha ?? '') || !sha.test(child.mergeSha ?? '') || !issueNumber(child.pr)))) {
    return { ...item, invalid: true, reason: '子单实际终点与登记条件不符' };
  }
  return { ...item, ready: true };
}

export function continuationItems(plan, facts) {
  const steps = plan.steps.map(step => step.when === 'child-terminal'
    ? childItem(step, facts.children?.[step.id], facts.authorities?.[step.id])
    : deliveryItem(step, facts.delivery));
  if (!plan.replies || facts.delivery?.state === 'ended') return steps;
  return steps.concat((facts.requests ?? []).map(request => {
    const item = { id: 'reply:' + request.id, kind: 'reply',
      evidence: { requestId: request.id, requestSequence: request.sequence, answer: request.answer } };
    if (request.closed) return { ...item, invalid: true, reason: '原请求已关闭或固定目标失效' };
    if (request.result) return { ...item, handled: request.result };
    if (!request.answer) return { ...item, reason: '等待用户答复原请求' };
    return { ...item, ready: true };
  }));
}
