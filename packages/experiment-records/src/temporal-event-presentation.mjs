const SESSION = '会话、候选与 PR';
const CHECK = '检查与批准';
const MERGE = '合并与终态';

export const appearances = {
  '已拒绝': ['⊘', 'danger'], '已恢复': ['↩', 'success'], '已释放': ['↗', 'info'],
  '已接管': ['✓', 'success'], '已保留': ['✓', 'success'],
  '未支持': ['—', 'neutral'], '已登记': ['✓', 'success'],
  '待审': ['◷', 'waiting'], '已前移': ['↻', 'waiting'], '未阻塞': ['✓', 'success'],
  '已记录': ['•', 'neutral'], '已启动': ['▶', 'info'], '已绑定': ['↔', 'success'],
  '已调度': ['◷', 'waiting'], '执行中': ['▶', 'info'], '等待中': ['◷', 'waiting'],
  '已完成': ['✓', 'success'], '已返回': ['↩', 'info'], '已取得': ['✓', 'success'],
  '已发布': ['↗', 'success'], '已创建待核验': ['↗', 'waiting'], '已通过': ['✓', 'success'], '待定': ['◷', 'waiting'],
  '需核对': ['◇', 'waiting'], '已失败': ['×', 'danger'], '已过期': ['!', 'danger'],
  '已接受': ['✓', 'success'], '已收到回执': ['↩', 'success'], '已合并': ['◆', 'success'],
  '已触发': ['◴', 'info'], '已超时': ['!', 'danger'], '已取消': ['⊘', 'neutral'],
  '待整合': ['◷', 'waiting'], '取消中': ['◷', 'waiting'], '已终止': ['■', 'danger'], '已耗尽': ['■', 'danger'],
};

export function eventStatus(status) {
  // 未登记的状态仍按原文本呈现，避免单个事件让整个详情读取失败。
  const [icon, tone] = appearances[status] ?? ['—', 'neutral'];
  return { status, icon, tone };
}

function present(status, description, group) {
  return { ...eventStatus(status), description, ...(group ? { group } : {}) };
}

const engineEvents = {
  WORKFLOW_EXECUTION_STARTED: ['已启动', 'Temporal 已开始执行工作流'],
  WORKFLOW_EXECUTION_COMPLETED: ['已返回', '工作流执行结束并返回结果'],
  WORKFLOW_EXECUTION_FAILED: ['已失败', 'Temporal 记录了工作流执行失败'],
  WORKFLOW_EXECUTION_TIMED_OUT: ['已超时', '工作流超过执行时限'],
  WORKFLOW_EXECUTION_CANCELED: ['已取消', '工作流已完成取消处理'],
  WORKFLOW_EXECUTION_TERMINATED: ['已终止', '工作流执行已终止'],
  WORKFLOW_EXECUTION_SIGNALED: ['已记录', 'Temporal 已记录发给工作流的信号'],
  WORKFLOW_EXECUTION_UPDATE_ACCEPTED: ['已接受', '工作流接受了这个 Update 请求'],
  WORKFLOW_EXECUTION_UPDATE_COMPLETED: ['已返回', '工作流已将 Update 的处理结果写入历史'],
  WORKFLOW_TASK_SCHEDULED: ['已调度', 'Temporal 已将工作流任务加入队列'],
  WORKFLOW_TASK_STARTED: ['执行中', 'Worker 已开始处理这一批工作流事件'],
  WORKFLOW_TASK_COMPLETED: ['已完成', 'Worker 已提交本轮工作流任务的结果'],
  WORKFLOW_TASK_TIMED_OUT: ['已超时', '工作流任务已超过时限'],
  WORKFLOW_TASK_FAILED: ['已失败', '本次工作流任务执行失败'],
  ACTIVITY_TASK_SCHEDULED: ['已调度', 'Temporal 已将 Activity 加入队列'],
  ACTIVITY_TASK_STARTED: ['执行中', 'Worker 已开始执行本次 Activity'],
  ACTIVITY_TASK_COMPLETED: ['已返回', 'Temporal 已收到本次 Activity 的返回结果'],
  ACTIVITY_TASK_FAILED: ['已失败', 'Activity 以失败结束'],
  ACTIVITY_TASK_TIMED_OUT: ['已超时', 'Activity 超过了指定时限'],
  ACTIVITY_TASK_CANCEL_REQUESTED: ['取消中', '工作流已请求取消 Activity'],
  ACTIVITY_TASK_CANCELED: ['已取消', 'Activity 已确认取消'],
  TIMER_STARTED: ['等待中', '工作流已启动等待计时器'],
  TIMER_FIRED: ['已触发', '等待计时器已到期'],
  TIMER_CANCELED: ['已取消', '工作流已取消等待计时器'],
};

function activityResult(fields, recheck, readResult) {
  if (fields.reviewStatus === 'awaiting-review') return present('待审', '等待该候选的独立审查', SESSION);
    if (fields.gateId && fields.verdict === 'reconcile-required')
      return present('需核对', '沿原门禁操作键核对外部回执');
    if (fields.gateId && fields.verdict === 'read-unavailable')
      return present('需核对', '门禁所需证据暂不可用');
  switch (fields.activity) {
    case 'readCandidate':
      if (fields.candidateSha) return present('已取得', '取得候选', SESSION);
      if (readResult) return present('等待中', '本次读取未取得新候选', SESSION);
      break;
    case 'readPrePublishReview':
    case 'readIssueReview':
      if (fields.head && fields.head !== fields.reviewSha) return present('已过期', '本地 HEAD 已变化，重新发现候选', SESSION);
      if (fields.reviewStatus === 'completed') return present('已完成', '核对到该候选的独立审查回执', SESSION);
      break;
    case 'checkPreReviewBaseDrift':
      if (fields.drifted === true) return present('已前移', '审查前发现目标分支已前移，转入主线同步', SESSION);
      if (fields.drifted === false) return present('未阻塞', '审查前核对目标分支未触发同步恢复', SESSION);
      break;
    case 'pushInitialCandidate':
      if (fields.candidateSha && fields.head === fields.candidateSha)
        return present('已完成', '取得首次推送的候选分支回执', SESSION);
      if (fields.candidateSha && fields.head) return present('需核对', '分支回执与原候选 SHA 不符', SESSION);
      break;
    case 'reconcileInitialPush':
      if (fields.status === 'confirmed' && fields.remoteHead && fields.remoteHead === fields.candidateSha)
        return present('已收到回执', '只读核对确认原远端分支指向候选 SHA', SESSION);
      if (fields.status === 'conflict') return present('需核对', '首次推送绑定冲突，需人工核对', SESSION);
      if (fields.status === 'pending') return present('需核对', '尚未取得原远端分支的候选 SHA', SESSION);
      break;
    case 'publishCandidate':
      if (fields.status === 'created' && fields.pr)
        return present('已创建待核验', 'GitHub 已返回 PR 编号，详情与候选尚待核对', SESSION);
      if (fields.candidateSha && fields.head !== fields.candidateSha)
        return present('需核对', 'PR 的实际 head 与发布候选不符', SESSION);
      if (fields.pr && fields.head) return present('已发布', '发布 PR', SESSION);
      break;
    case 'confirmCreatedPublication':
      if (fields.status === 'confirmed' && fields.pr && fields.head === fields.candidateSha &&
          fields.remoteHead === fields.candidateSha)
        return present('已收到回执', '按原 PR 编号确认仓库、分支与完整候选 SHA', SESSION);
      if (fields.status === 'conflict') return present('需核对', '原 PR 编号对应的详情与任务绑定冲突', SESSION);
      if (fields.status === 'pending') return present('需核对', '原 PR 编号已保存，详情尚未完整读回', SESSION);
      break;
    case 'requestVerificationRerun':
      if (fields.status === 'requested') return present('已触发', '已请求第 ' + fields.expectedAttempt + ' 轮合并前重测', CHECK);
      break;
    case 'inspectVerificationRerun':
    case 'inspectCandidate': {
      const stage = fields.activity === 'inspectVerificationRerun' ? '合并前重测' :
        (fields.verificationAttempt || fields.verificationStage === 'candidate') ? '候选验证' : recheck ? '合并前复核' : 'CI';
      switch (fields.status) {
        case 'passed':
          if (fields.verificationStage === 'candidate' && !fields.verificationAttempt)
            return present('需核对', '候选验证缺少本轮回执', CHECK);
          if (fields.candidateSha && fields.head !== fields.candidateSha)
            return present('需核对', stage + '读回的 head 与候选不符', CHECK);
          return present('已通过', stage === '合并前复核' ? stage : stage === 'CI' ? 'CI 通过' : stage + '通过', CHECK);
        case 'failed': return present('已失败', stage + '未通过', CHECK);
        case 'pending': return present('待定', stage + '仍在等待检查结果', CHECK);
        case 'stale': return present('已过期', stage + '对应的候选已变化', CHECK);
      }
      break;
    }
    case 'reconcileInitialPublication':
      if (fields.status === 'confirmed' && fields.pr && fields.head === fields.candidateSha)
        return present('已收到回执', '只读核对找回原任务 PR，完整候选 SHA 匹配', SESSION);
      if (fields.status === 'conflict')
        return present('需核对', '找回的 PR 或候选与原任务绑定冲突，转人工核对', SESSION);
      if (fields.status === 'pending')
        return present('需核对', '尚未取得完整 PR 证据，原 Run 继续等待', SESSION);
      break;
    case 'reconcileMerge':
      if (fields.status === 'confirmed' && fields.mergeSha && fields.head === fields.candidateSha)
        return present('已收到回执', '只读核对确认原 PR 已合并', MERGE);
      if (fields.status === 'conflict') return present('需核对', '合并证据冲突，需人工核对', MERGE);
      if (fields.status === 'pending') return present('需核对', '合并证据尚未齐备，原 Run 继续等待', MERGE);
      break;
    case 'mergeCandidate':
      if (fields.mergeSha) return present('已收到回执', '取得 GitHub 合并回执', MERGE);
      break;
    case 'sendFeedback':
      if (fields.messageFingerprint) return present('已收到回执', '取得原会话的反馈发送回执');
      break;
  }
}

// An inspection is a pre-merge recheck only when its schedule follows the accepted
// approval for this PR and candidate. The archive can retain just the read-back head.
export function describeTemporalEvents(index, indexOnly) {
  let approval;
  return function describe(event, fields, hasBusinessResult = false) {
    const type = event.eventType.slice('EVENT_TYPE_'.length);
    switch (type) {
      case 'WORKFLOW_EXECUTION_STARTED':
        if (fields.sessionFingerprint || (indexOnly && fields.workflowType === 'autoSinglePr' && index.binding?.sessionFingerprint))
          return present('已绑定', '绑定会话', SESSION);
        break;
      case 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED':
        if (fields.update === 'reconcileMerge') return present('已接受', '接受合并回执核对请求', MERGE);
        if (fields.update === 'acceptReviewRisk') return present('已接受', '接收指定 SHA 的审查风险放行请求', CHECK);
        if (fields.update === 'approve') {
          const indexedDecision = indexOnly && fields.decisionId && fields.decisionId === index.decisionId;
          const sha = fields.candidateSha ?? (indexedDecision ? index.candidateSha : null);
          if (sha) {
            approval = { id: Number(event.eventId), repo: fields.repository, pr: fields.pr, sha };
            return present('已接受', '接受指定 SHA 的批准', CHECK);
          }
          return present('已接受', '工作流接受合并批准请求', CHECK);
        }
        break;
      case 'ACTIVITY_TASK_TIMED_OUT':
      case 'ACTIVITY_TASK_FAILED':
        if (fields.activity === 'requestVerificationRerun') {
          if (fields.status === 'uncertain') return present('需核对', '合并前重测请求的回执待核对', CHECK);
          if (fields.status === 'failed') return present('已失败', '合并前重测请求失败', CHECK);
        }
        if (fields.pushUncertain) return present('需核对', 'Worker 未取得首次推送回执', SESSION);
        if (fields.receiptUncertain) return present('需核对', 'Worker 未取得可靠的合并回执', MERGE);
        break;
      case 'ACTIVITY_TASK_COMPLETED': {
        const sameCandidate = approval && fields.scheduledEventId > approval.id &&
          (fields.candidateSha ?? fields.head) === approval.sha &&
          fields.repository === approval.repo && fields.pr === approval.pr;
        const result = activityResult(fields, sameCandidate, hasBusinessResult);
        if (result) return result;
        break;
      }
      case 'WORKFLOW_EXECUTION_UPDATE_COMPLETED':
        if (event.workflowExecutionUpdateCompletedEventAttributes?.outcome?.failure)
          return present('已失败', 'Update 请求返回失败结果');
        if (fields.mergeSha && (fields.update === 'approve' || (approval && fields.acceptedEventId === approval.id)))
          return present('已完成', '批准请求完成', MERGE);
        if (fields.update === 'approve' && fields.status === 'accepted')
          return present('已接受', '批准已登记，进入合并前复核', CHECK);
        if (fields.update === 'acceptReviewRisk' && fields.status === 'accepted')
          return present('已接受', '审查风险接受决定已登记，重新执行发布前门禁', CHECK);
        break;
      case 'WORKFLOW_EXECUTION_COMPLETED':
        if (fields.phase === 'merged') return present('已合并', '工作流返回 merged', MERGE);
        if (fields.phase === 'reconciliation-required') return present('需核对', '工作流返回待核对状态', MERGE);
        if (fields.phase === 'repair-budget-exhausted') return present('已耗尽', '工作流已用完本次返修次数', MERGE);
        break;
    }
    return present(...(engineEvents[type] ?? ['已记录', 'Temporal 历史记录了此事件']));
  };
}
