export const DRIVE_SNAPSHOT_TTL_MS = 20_000;

export const AGENT_STOP_REASONS = Object.freeze(['block-limit', 'native-exit', 'interrupted', 'api-error']);

const deliveryWaits = {
  'discovering-candidate': '等待交付 Worker 提交候选',
  'awaiting-repair-candidate': '等待交付 Worker 提交返修候选',
  'awaiting-base-sync': '等待交付 Worker 同步最新主线并提交候选',
  'awaiting-review': '等待独立审查',
  'checking-ci': '等待当前候选的 CI',
  'rechecking-for-merge': '等待合并前 CI 复核',
  'publishing': '等待原交付 Workflow 发布候选',
  'pushing-initial-candidate': '等待原交付 Workflow 推送候选',
  'creating-initial-pr': '等待原交付 Workflow 建立 PR',
  'confirming-created-pr': '等待原交付 Workflow 核对 PR',
  'sending-feedback': '等待原交付 Workflow 投递返修反馈',
  'merging': '等待原交付 Workflow 合并',
};

const userInput = event => event.actor?.role === 'user' &&
  ['message.recorded', 'input.resolved', 'investigation.approved'].includes(event.type);
const terminalReasons = { merged: '本事项已合并', closed: '本事项已结项', cancelled: '本事项已取消',
  failed: '本事项执行失败', timed_out: '本事项执行超时' };

export function deliveryTerminalPhase({state, phase} = {}) {
  if (['merged', 'closed', 'cancelled'].includes(phase)) return phase;
  if (state !== 'ended') return;
  // V1 can persist the original Temporal status when the child Run has no result.
  if (['CANCELLED', 'TERMINATED'].includes(phase)) return 'cancelled';
  if (['failed', 'FAILED', 'timed_out', 'TIMED_OUT'].includes(phase)) return phase.toLowerCase();
}

function continuationPending(snapshot, fresh, replies, readSequence) {
  const {tracking, ready = []} = snapshot ?? {};
  if (!['active', 'paused'].includes(tracking?.mode)) return [];
  const items = new Map((fresh && tracking.mode === 'active' ? ready : []).map(item => [item.id, item]));
  for (const item of tracking.items ?? []) {
    if (item.result) items.delete(item.id);
    else if (item.claim) items.set(item.id, {...items.get(item.id), ...item});
  }
  return [...items.values()].filter(item => item.claim || !item.answerSequence ||
    item.answerSequence > readSequence || !replies.has(item.answerSequence)).map(item => ({
    id: `continuation:${item.id}:${item.claim ? 'claimed' : 'ready'}`, kind: 'continuation', itemId: item.id,
    reason: item.claim ? `核对已认领的续办 ${item.id} 并登记结果` : `认领续办 ${item.id}`,
    ...(item.verifyMerge && tracking.mode === 'active' && {verifyMerge: true}),
    next: item.next, claim: item.claim, answerSequence: item.answerSequence,
  }));
}

// 在同一份本地事实之上计算投影。时间由调用方提供，不能用快照的刷新或系统报警当作业务推进。
export function mainAgentDrive({thread, events = [], requests = [], investigations = [], delegations = [],
  awaitingFinalization = false, snapshot, terminal, now}) {
  const age = now - snapshot?.observedAt;
  const fresh = snapshot?.engineVersion === 'v2' || age >= 0 && age <= DRIVE_SNAPSHOT_TTL_MS;
  const delivery = fresh ? snapshot?.delivery : null;
  const final = thread.mergedDelivery || snapshot?.delivery?.phase === 'merged' ? 'merged' : terminal ?? snapshot?.terminal ??
    deliveryTerminalPhase(snapshot?.delivery ?? undefined);
  const phase = final ?? delivery?.phase ?? 'task-conversation';
  const state = (state, reason, details = {}) => ({state, phase, reason, pending: [], agentStopped: null, ...details});
  if (Object.hasOwn(terminalReasons, final)) return state('TERMINAL', terminalReasons[final]);

  const input = events.findLast(userInput);
  const pause = events.findLast(event => event.type === 'agent.paused' && event.actor.session === thread.sessionId);
  if (pause && pause.sequence > (input?.sequence ?? 0)) {
    return state('WAITING_HUMAN', pause.pause.reason, {waiting: {kind: 'pause', sequence: pause.sequence}});
  }

  const replies = new Set(events.filter(event => event.actor?.role === 'agent' && event.actor.session === thread.sessionId)
    .map(event => (event.message ?? event.draft)?.replyTo).filter(Boolean));
  const received = new Set(events.filter(event => event.type === 'worker.received').map(event => event.reception.reportSequence));
  const pending = [];
  for (const event of events) {
    const {sequence, type} = event;
    if (type === 'worker.reported' && !received.has(sequence)) {
      const {delegationId} = event.report;
      pending.push({id: `worker-report:${sequence}`, kind: 'worker-report', sequence, delegationId,
        reason: `核收 Worker 报告 #${sequence}（委托 ${delegationId}）`});
    } else if (sequence > thread.readSequence && !replies.has(sequence) && type === 'review.reported') {
      pending.push({id: `review:${sequence}`, kind: 'review', sequence, delegationId: event.review.delegationId,
        reason: `核收独立审查结论 #${sequence}（候选 ${event.review.sha}）`});
    } else if (sequence > thread.readSequence && !replies.has(sequence) && type === 'delivery.changed' && !event.timelineOnly) {
      pending.push({id: `delivery:${sequence}`, kind: 'delivery', sequence, reason: `核对交付变化 #${sequence}（${event.delivery.phase}）`});
    } else if (sequence > thread.readSequence && event.actor?.role === 'user' &&
        !(event.actor.entry === 'main-agent' && replies.has(sequence))) {
      if (type === 'message.recorded') pending.push({id: `user-message:${sequence}`, kind: 'user-message', sequence,
        reason: `处理用户留言 #${sequence}`});
      if (type === 'input.resolved') pending.push({id: `user-answer:${sequence}`, kind: 'user-answer', sequence,
        reason: `处理请求 ${event.resolution.requestId} 的用户答复 #${sequence}`});
    }
  }
  for (const {id, topic, status} of investigations) {
    if (status === 'approved' || status === 'reconciling') {
      const reason = status === 'approved' ? '接续派发已批准的调查' : '核对调查的原派发回执';
      pending.push({id: `investigation:${id}:${status}`, kind: 'investigation', decisionId: id, topic, status,
        reason: `${reason} ${id}`});
    }
  }
  pending.push(...continuationPending(snapshot, fresh, replies, thread.readSequence));
  if (pending.length) {
    const lastStop = events.findLast(event => event.type === 'agent.stopped');
    const ids = new Set(pending.map(item => item.id));
    const active = lastStop && lastStop.sequence > (pause?.sequence ?? 0) && lastStop.stoppage.pending.every(item => ids.has(item.id));
    const agentStopped = active ? {sequence: lastStop.sequence, at: lastStop.at, reason: lastStop.stoppage.reason} : null;
    return state('RUNNABLE', '有待主 Agent 办理的事项', {pending, agentStopped});
  }

  const open = requests.filter(request => request.state === 'open');
  if (open.length) return state('WAITING_HUMAN', '等待用户答复', {waiting: {kind: 'request', ids: open.map(r => r.requestId)}});
  const approval = investigations.find(investigation => investigation.status === 'pending');
  if (approval) return state('WAITING_HUMAN', `等待用户批准调查 ${approval.id}`, {waiting: {kind: 'investigation-approval', id: approval.id}});
  if (awaitingFinalization) return state('WAITING_HUMAN', '等待 E 工单定稿', {waiting: {kind: 'finalization'}});
  if (delivery?.state === 'active' && phase === 'awaiting-approval') {
    return state('WAITING_HUMAN', '等待当前候选的人工合并批准', {waiting: {kind: 'merge-approval', pr: delivery.pr, sha: delivery.sha}});
  }
  if (delivery?.state === 'active' && phase === 'awaiting-review-protocol-recovery') {
    return state('WAITING_HUMAN', '未取得有效审查回执，请排查故障后重新派审或取消交付',
      {waiting: {kind: 'review-protocol-error', sha: delivery.sha}});
  }
  if (delivery?.state === 'active' && phase === 'awaiting-review-risk-decision') {
    return state('WAITING_HUMAN', '审查停损候选等待维护者裁决，可接受风险、打回返修或取消交付',
      {waiting: {kind: 'review-risk-decision', sha: delivery.sha}});
  }

  if (delivery?.state === 'active' && Object.hasOwn(deliveryWaits, phase)) {
    return state('WAITING_EXTERNAL', deliveryWaits[phase], {waiting: {kind: 'delivery', runId: delivery.runId,
      ...(snapshot.tracking?.mode === 'active' && {continuationActive: true})}});
  }
  const child = fresh && snapshot?.children?.find(item => item.state === 'active');
  if (child) return state('WAITING_EXTERNAL', `等待子工单 #${child.issue} 的原交付 Run`, {waiting: {kind: 'child', ...child}});
  const investigation = investigations.find(item => item.status === 'dispatched');
  if (investigation) return state('WAITING_EXTERNAL', `等待调查 Worker ${investigation.id} 汇报`,
    {waiting: {kind: 'investigation', id: investigation.id}});
  const delegation = delegations[0];
  if (delegation) return state('WAITING_EXTERNAL', `等待${delegation.kind === 'review' ? '独立审查' : '委托 Worker'} ${delegation.id} 汇报`,
    {waiting: {kind: 'delegation', id: delegation.id}});
  return state('WAITING_HUMAN', '没有可办理的待办', {waiting: {kind: 'idle'}});
}
