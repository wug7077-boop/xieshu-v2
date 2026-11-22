import { describeTemporalEvents, eventStatus } from './temporal-event-presentation.mjs';

// Legacy manifests contain business outcomes, without the underlying event fields.
const summaryStatuses = new Map(Object.entries({
  'candidate-observed': '已取得', 'branch-ready': '已完成', 'created-pending-readback': '已创建待核验', published: '已发布', delivered: '已完成',
  'ci-passed': '已通过', 'ci-failed': '已失败', 'ci-pending': '待定',
  accepted: '已接受', approved: '已完成', 'approval-failed': '已失败', pending: '等待中',
  'run-still-running': '已失败', 'activity-completed': '已返回', 'activity-failed': '已失败', 'activity-timed-out': '已超时',
  'activity-canceled': '已取消', 'workflow-failed': '已失败', 'workflow-terminated': '已终止',
}));

function historyStatus(describe, { stage, input = {}, output = {}, eventId }) {
  if (typeof stage !== 'string') return '已记录';
  if (stage === 'approved-ci-worker-replay' || (stage === 'activity-mergeCandidate-failed' && output.ciStatus === 'pending')) return '等待中';
  if (stage === 'initial-publication-worker-replay' || stage === 'initial-push-worker-replay') return '需核对';
  if (stage === 'activity-pushInitialCandidate-failed' && output.pushUncertain) return '需核对';
  if (stage === 'activity-reconcileInitialPush-completed') {
    if (output.status === 'confirmed' && output.remoteHead === input.candidateSha) return '已收到回执';
    if (['pending', 'conflict'].includes(output.status)) return '需核对';
  }
  if (stage === 'activity-publishCandidate-failed' && output.acknowledgement === 'lost' && output.creationApplied === true) return '需核对';
  if (stage === 'activity-publishCandidate-completed' && output.status === 'created') return '已创建待核验';
  if (stage === 'activity-confirmCreatedPublication-completed') {
    if (output.status === 'confirmed' && output.remoteHead === input.candidateSha && output.head === input.candidateSha) return '已收到回执';
    if (['pending', 'conflict'].includes(output.status)) return '需核对';
  }
  if (stage === 'activity-reconcileInitialPublication-completed') {
    if (output.status === 'confirmed') return '已收到回执';
    if (['pending', 'conflict'].includes(output.status)) return '需核对';
  }
  if (stage === 'merge-worker-replay' || (stage === 'activity-mergeCandidate-failed' && (output.acknowledgement === 'lost' || output.receiptUncertain))) return '需核对';
  if (stage === 'recovery-reconciliation') {
    if (output.intentState === 'complete' && output.messageIdMatched === true) return '已完成';
    return output.phase === 'reconciliation-required' || output.intentState === 'pending' ? '需核对' : '已记录';
  }
  if (stage === 'workflow-execution-update-completed' && output.success === false) return '已失败';
  if (stage === 'activity-sendFeedback-completed' && output.receiptPresent === true) return '已收到回执';

  const activity = /^activity-([^-]+)-(.+)$/.exec(stage);
  let lifecycle = stage;
  if (activity) lifecycle = 'activity-task-' + activity[2];
  else if (stage === 'workflow-started' || stage === 'workflow-completed') {
    lifecycle = stage.replace('workflow-', 'workflow-execution-');
  }
  const eventType = 'EVENT_TYPE_' + lifecycle.replaceAll('-', '_').toUpperCase();
  const head = output.returnedSha ?? output.headSha ?? output.head;
  const candidate = output.candidateSha ?? input.candidateSha ?? input.approvalSha;
  const fields = {
    activity: activity?.[1], status: output.ciStatus ?? output.status, head: typeof head === 'string' ? head.toLowerCase() : undefined,
    candidateSha: typeof candidate === 'string' ? candidate.toLowerCase() : undefined,
    pr: output.pr ?? input.pr, update: input.updateName, mergeSha: output.mergeSha, phase: output.phase,
  };
  return describe({ eventType, eventId }, fields, output.candidatePresent === false).status;
}

export function withExperimentStatus(trace) {
  const describe = describeTemporalEvents({}, false);
  const display = trace.rows.map((row) => {
    if (trace.coverage === 'writer') {
      const statuses = { 'writer-unsupported': '未支持', 'writer-busy': '已拒绝', 'writer-denied': '已拒绝',
        'writer-protected': '已保留', 'writer-transferred': '已接管', 'writer-released': '已释放',
        'writer-pending': '需核对', 'writer-resumed': '已恢复', 'both-held': '已取得', 'writer-held': '已取得',
        busy: '已拒绝', stale: '已过期', conflict: '已拒绝', acquired: '已取得',
        resumed: '已恢复', confirmed: '已绑定', launch: '已登记', released: '已释放' };
      return eventStatus(statuses[row.outcome] ?? '已记录');
    }
    if (row.evidence === 'slice-collection') {
      return eventStatus({
        unsupported: '未支持', registered: '已登记', confirmed: '已绑定', accepted: '已接受', rejected: '已拒绝',
        'duplicate-report': '已恢复', 'ready-for-integration': '待整合',
      }[row.outcome] ?? '已记录');
    }
    if (row.evidence === 'slice-pr-delivery') {
      const statuses = {unsupported: '未支持', registered: '已登记', prepared: '已完成',
        published: '已发布', 'ci-passed': '已通过', accepted: '已接受', rejected: '已拒绝', merged: '已合并'};
      return eventStatus(statuses[row.outcome] ?? '已记录');
    }
    if (row.stage === 'issue-intake') return eventStatus(row.outcome === 'unsupported' ? '未支持' : '已登记');
    if (row.stage === 'issue-workspace-plan') return eventStatus('已完成');
    if (row.stage === 'issue-workspace-launch') return eventStatus('需核对');
    if (row.stage === 'issue-workspace-recovery') return eventStatus('已绑定');
    if (row.stage === 'issue-delivery-start') return eventStatus('已启动');
    if (trace.coverage !== 'summary') return eventStatus(historyStatus(describe, row));
    if (row.stage === 'workflow' && row.outcome === 'workflow-completed') {
      return eventStatus(historyStatus(describe, { stage: 'workflow-completed', output: { phase: trace.phase } }));
    }
    if (['initial-publication-worker-replay', 'initial-push-worker-replay'].includes(row.stage)) return eventStatus('需核对');
    if (row.stage === 'approved-ci-worker-replay' || row.outcome === 'ci-pending-before-merge') return eventStatus('等待中');
    if (row.stage === 'known-pr-readback-worker-replay') return eventStatus('需核对');
    if (row.stage === 'candidate-publish' && row.outcome === 'created-pending-readback') return eventStatus('已创建待核验');
    if (row.stage === 'created-publication-confirmation') {
      if (row.outcome === 'confirmed') return eventStatus('已收到回执');
      if (['pending', 'conflict'].includes(row.outcome)) return eventStatus('需核对');
    }
    if (row.stage === 'initial-push-reconciliation') {
      if (row.outcome === 'confirmed') return eventStatus('已收到回执');
      if (['pending', 'conflict'].includes(row.outcome)) return eventStatus('需核对');
    }
    if (row.stage === 'initial-publication-reconciliation') {
      if (row.outcome === 'confirmed' && row.output?.pr && row.output?.head) return eventStatus('已收到回执');
      if (['pending', 'conflict'].includes(row.outcome)) return eventStatus('需核对');
    }
    if (row.stage === 'merge-reconciliation') {
      if (row.outcome === 'confirmed' && row.output?.mergeSha) return eventStatus('已收到回执');
      if (['pending', 'conflict'].includes(row.outcome)) return eventStatus('需核对');
    }
    if (row.stage === 'merge' && row.outcome === 'merged') {
      return eventStatus(row.output.mergeSha ? '已收到回执' : '已返回');
    }
    return eventStatus(summaryStatuses.get(row.outcome) ?? '已记录');
  });
  return { ...trace, display };
}
