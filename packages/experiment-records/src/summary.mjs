const stages = {
  'initial-push': ['domain', '首次推送候选分支'],
  'initial-push-reconciliation': ['domain', '只读核对首次推送'],
  'approved-ci-worker-replay': ['engine', '重启 Worker 继续合并前 CI 复核'],
  'initial-push-worker-replay': ['engine', '重启 Worker 核对首次推送'],
  'candidate-read': ['pattern', '读取会话候选'],
  'feedback-reconciliation': ['pattern', '按原操作核对反馈回执'],
  'feedback-delivery': ['pattern', '回传失败反馈'],
  'publication-reconciliation': ['domain', '核对原 PR 的发布结果'],
  'initial-publication-reconciliation': ['domain', '核对首次 PR 创建回执'],
  'initial-publication-worker-replay': ['engine', '重启 Worker 等待找回首个 PR'],
  'candidate-publish': ['domain', '发布候选 PR'],
  'ci-check': ['domain', '检查当前候选'],
  'merge-reconciliation': ['domain', '只读核对合并回执'],
  merge: ['domain', '按批准的 SHA 合并'],
  'approval-request': ['engine', '受理批准请求'],
  'approval-update': ['engine', '返回批准结果'],
  'workflow-task-failed': ['engine', '工作流任务失败，Run 仍在运行'],
  workflow: ['engine', '结束工作流'],
};

// Older archive manifests retained business projections only. Preserve the distinction
// between recorded output and details that would require an original history.
export function summaryLayerTrace(scenario) {
  return {
    coverage: 'summary',
    source: 'manifest-steps',
    phase: scenario.phase ?? null,
    rows: (scenario.steps ?? []).map((step) => {
      const [layer, title] = stages[step.stage] ?? ['engine', step.stage];
      const output = Object.fromEntries(
        ['sha', 'head', 'pr', 'outcome', 'iteration', 'mergeSha', 'checkUrl', 'status', 'phase', 'pushCount', 'remoteHead', 'createPostCount', 'createPushCount', 'readNumber']
          .filter((key) => step[key] != null)
          .map((key) => [key, step[key]]),
      );
      return {
        eventId: step.eventId ?? null,
        layer,
        stage: step.stage,
        title,
        outcome: step.outcome,
        input: {},
        decision: '此归档仅保存了业务步骤结果。',
        output,
        relatedEventIds: [step.scheduledEventId, step.eventId].filter(Boolean),
        technical: false,
      };
    }),
  };
}
