const SHA = /^[a-f0-9]{40}$/i;

const reasons = {
  'github-read-unavailable': 'GitHub 本轮回读未能取得 PR',
  'approval-record-unavailable': '原批准记录暂不可读',
  'delivery-context-unavailable': '交付绑定暂不可读',
  'merge-evidence-incomplete': 'GitHub 回读缺少合并证据字段',
  'merge-receipt-not-confirmed': 'GitHub 尚未返回完整合并回执',
  'approval-binding-mismatch': '批准与原交付绑定冲突',
  'delivery-binding-mismatch': '当前工作树与交付绑定冲突',
  'pull-request-number-mismatch': '回读的 PR 编号与批准不符',
  'head-repository-mismatch': '来源仓库与批准不符',
  'base-repository-mismatch': '目标仓库与批准不符',
  'head-branch-mismatch': '来源分支与批准不符',
  'base-branch-mismatch': '目标分支与批准不符',
  'workflow-marker-mismatch': 'PR 的工作流标记与原任务不符',
  'approved-candidate-changed': '当前 head 与获批候选不符',
  'pull-request-closed-without-merge': 'PR 已关闭且未合并',
  'merged-pull-request-state-inconsistent': 'GitHub 返回互相冲突的合并状态',
};

export function mergeReceiptReason(result) {
  return Object.hasOwn(reasons, result?.reason) ? reasons[result.reason] : undefined;
}

// Only a receipt for the bound target and approved head can substantiate a merge.
export function mergeReceiptStatus(result, binding, approval) {
  if (!binding?.repository || !binding.baseBranch || !approval?.decisionId ||
      approval.repository !== binding.repository || !Number.isSafeInteger(approval.pr) || approval.pr < 1 ||
      !SHA.test(approval.sha) || !result) return undefined;
  if (result.status === 'conflict') return 'conflict';
  if (result.repository !== binding.repository || result.baseBranch !== binding.baseBranch || result.pr !== approval.pr) return undefined;
  if (result.status === 'pending') return 'pending';
  if (result.status === 'confirmed' && result.head === approval.sha && SHA.test(result.mergeSha)) return 'confirmed';
  return undefined;
}

// A failed Workflow Task can leave its Run open and its business state unqueryable.
export function runningAfterMergeFailure(observed, events) {
  if (observed?.status !== 'RUNNING' || !Array.isArray(events)) return null;
  const taskId = String(observed.workflowTaskFailedEventId);
  const failureId = String(observed.mergeActivityFailedEventId);
  if (!/^\d{1,12}$/.test(taskId) || !/^\d{1,12}$/.test(failureId) || Number(taskId) <= Number(failureId)) return null;
  if (events.some(e => /^EVENT_TYPE_WORKFLOW_EXECUTION_(COMPLETED|FAILED|TERMINATED|CANCELED|TIMED_OUT|CONTINUED_AS_NEW)$/.test(e.eventType))) return null;
  const eventAt = (id, type) => events.find(e => String(e.eventId) === id && e.eventType === 'EVENT_TYPE_' + type);
  const failure = eventAt(failureId, 'ACTIVITY_TASK_FAILED');
  const scheduled = eventAt(String(failure?.activityTaskFailedEventAttributes?.scheduledEventId), 'ACTIVITY_TASK_SCHEDULED');
  if (scheduled?.activityTaskScheduledEventAttributes?.activityType?.name !== 'mergeCandidate' || !eventAt(taskId, 'WORKFLOW_TASK_FAILED')) return null;
  return { status: 'RUNNING', workflowTaskFailedEventId: taskId, mergeActivityFailedEventId: failureId };
}
