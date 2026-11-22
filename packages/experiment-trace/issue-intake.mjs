// This fixed scenario observes one registration Run. Delivery event numbers belong to its child.
export const ISSUE_INTAKE = 'issue-worktree-intake';

function requireProof(ok, reason) {
  if (!ok) throw new Error('S11 工单登记证据缺失：' + reason);
}

function payload(container) {
  const item = container?.payloads?.[0];
  if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==') return undefined;
  return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
}

function step(event, layer, stage, title, outcome, decision, input, output, related = []) {
  return {
    eventId: event ? String(event.eventId) : null, layer, stage, title, outcome, decision, input, output,
    relatedEventIds: related.filter(Boolean).map(e => String(e.eventId)), technical: false,
    evidence: event ? 'intake' : 'cli',
  };
}

export function issueIntakeRows(history, observation) {
  const { report, transport, deliveryHistory } = observation ?? {};
  requireProof(report?.issue === 17 && report.repository === 'example/intake-trial' && Array.isArray(transport), '工单号、仓库和传输账本');
  const { repository, issue } = report;
  const requests = transport.filter(row => row.action === 'create-request');
  const creates = transport.filter(row => row.action === 'tree-and-session-created');
  if (report.status === 'unsupported') {
    requireProof(Number.isSafeInteger(report.exitCode) && report.exitCode > 0 && report.creates === 0 && report.sessions === 0 &&
      transport.length === 0 && !history?.events?.length,
      '旧 CLI 已拒绝入口且未创建工作树');
    return [step(null, 'pattern', 'issue-intake', '从已有工单发起任务', 'unsupported',
      '实际运行旧版 task --issue，CLI 要求先提供 Orca 启动回执。传输账本为空，本次没有登记 Workflow。',
      { repository, issue }, { exitCode: report.exitCode, createCount: 0 })];
  }
  requireProof(report.status === 'passed', '候选验收结果');
  const events = history?.events ?? [];
  const start = events[0];
  const startAttrs = start?.workflowExecutionStartedEventAttributes;
  const request = payload(startAttrs?.input);
  requireProof(startAttrs?.workflowType?.name === 'issueTaskIntake' && request?.repository === repository &&
    request.issue === issue && startAttrs.originalExecutionRunId === report.registration?.runId, '原登记 Run');
  const schedules = events.filter(e => e.activityTaskScheduledEventAttributes);
  function resultFor(name, terminal) {
    const schedule = schedules.find(e => e.activityTaskScheduledEventAttributes.activityType.name === name);
    const event = schedule && events.find(e => String(e[terminal]?.scheduledEventId) === String(schedule.eventId));
    requireProof(event, name);
    return { schedule, event, result: payload(event[terminal].result) };
  }
  const planned = resultFor('planIssueWorkspace', 'activityTaskCompletedEventAttributes');
  const launch = resultFor('launchIssueWorkspace', 'activityTaskTimedOutEventAttributes');
  const recovered = resultFor('recoverIssueWorkspace', 'activityTaskCompletedEventAttributes');
  const bound = recovered.result?.binding;
  const child = events.find(e => e.childWorkflowExecutionStartedEventAttributes?.workflowExecution?.runId === report.delivery?.runId);
  const childStart = deliveryHistory?.events?.[0]?.workflowExecutionStartedEventAttributes;
  const input = payload(childStart?.input);
  requireProof(planned.result?.operationId && recovered.result?.status === 'bound' &&
    bound?.receipt?.recovery?.operationId === planned.result.operationId &&
    child && childStart?.parentWorkflowExecution?.runId === report.registration.runId &&
    input?.workflowId === report.delivery.id && input.workflowId === request.workflowId && input.issue === issue &&
    input.repository === repository && typeof input.branch === 'string' && /^[a-z0-9][a-z0-9._/-]{0,199}$/i.test(input.branch) &&
    /^[a-f0-9]{40}$/.test(input.baseSha),
    '同一登记操作的回读和子 Workflow');
  requireProof(requests.length === 1 && requests[0].issue === issue && requests[0].branch === input.branch &&
    creates.length === 1 && creates[0].sessionId === input.sessionId && creates[0].identity === input.workspaceIdentity &&
    transport.indexOf(requests[0]) < transport.indexOf(creates[0]) && creates[0].head === input.baseSha && report.advancedHead !== input.baseSha &&
    report.duplicateBinding?.workspace === input.workspaceIdentity, '唯一一次创建和重复启动绑定');
  const launches = transport.filter(row => row.action === 'agent-launch-request');
  const protocol = planned.result.writerProtocol;
  const combined = protocol === undefined && requests[0].agent === 'claude' && launches.length === 0;
  const separate = protocol === 1 && requests[0].agent === null && launches.length === 1 &&
    launches[0].agent === 'claude' && launches[0].surface === 'chat' &&
    launches[0].worktreeSelector === 'identity:' + input.workspaceIdentity &&
    transport.indexOf(requests[0]) < transport.indexOf(launches[0]) && transport.indexOf(launches[0]) < transport.indexOf(creates[0]);
  requireProof(combined || separate, '原工作树上唯一一次 Claude 会话启动请求');
  requireProof(report.concurrentRegistrations?.length === 2 &&
    report.concurrentRegistrations.every(row => row.registration === report.registration.id), '两次并发请求指向同一登记');
  const checkpoint = report.initialReadCheckpointEvent;
  if (checkpoint !== undefined) {
    const read = deliveryHistory.events.find(e => String(e.eventId) === checkpoint)?.activityTaskCompletedEventAttributes;
    const schedule = deliveryHistory.events.find(e => String(e.eventId) === read?.scheduledEventId);
    requireProof(/^[1-9]\d{0,11}$/.test(checkpoint) && schedule?.activityTaskScheduledEventAttributes?.activityType?.name === 'readCandidate',
      '子交付初次读取候选的事件编号');
  }
  const publication = {};
  const hasPublication = report.pr !== undefined || report.phaseAfterPublication !== undefined;
  requireProof(report.phase === 'discovering-candidate', '子交付在原会话等候候选的检查点');
  if (hasPublication) {
    const pullWrites = transport.filter(row => row.action === 'create-pr');
    const deliveryEvents = deliveryHistory.events;
    const confirmSchedules = new Set(deliveryEvents.filter(e =>
      e.activityTaskScheduledEventAttributes?.activityType?.name === 'confirmCreatedPublication').map(e => String(e.eventId)));
    const confirmed = deliveryEvents.find(e => {
      const attrs = e.activityTaskCompletedEventAttributes;
      if (!attrs || !confirmSchedules.has(String(attrs.scheduledEventId))) return false;
      const result = payload(attrs.result);
      return result?.status === 'confirmed' && result.pr === report.pr && result.head === report.candidateSha;
    });
    requireProof(report.phase === 'discovering-candidate' && report.phaseAfterPublication === 'checking-ci' &&
      report.pr === 37 && /^[a-f0-9]{40}$/.test(report.candidateSha) && confirmed && pullWrites.length === 1 && pullWrites[0].pr === report.pr &&
      pullWrites[0].sha === report.candidateSha && pullWrites[0].closes?.includes('Closes #' + issue),
      '子交付的 PR 详情回读和工单关联');
    Object.assign(publication, { pr: report.pr, childPrEventId: String(confirmed.eventId), candidateSha: report.candidateSha });
  }
  const issueRef = { repository, issue };
  return [
    step(start, 'engine', 'issue-intake', '登记已有工单', 'registered',
      '两个进程并发请求同一工单，Temporal 接回同一个登记 Workflow。', issueRef, { registrationCount: 1 }),
    step(planned.event, 'domain', 'issue-workspace-plan', '记录工作树创建操作', 'planned',
      '先记录工作树、分支和起始提交的创建计划，再发出 Orca 请求。', issueRef, { initialHead: input.baseSha }, [start, planned.schedule]),
    step(launch.event, 'pattern', 'issue-workspace-launch', '创建已生效，进程丢失回执', 'receipt-lost',
      (combined ? '模拟 Orca 收到一次建树请求，随请求启动一个 Claude 会话。' :
        '模拟 Orca 收到一次单独建树请求，再收到一次面向该树的 Claude 会话启动请求。') +
        '两个 CLI 进程在会话回执返回前终止，Temporal 记录创建活动超时。',
      issueRef, { createCount: requests.length, sessionCount: creates.length, agent: 'claude', separateLaunchRequests: launches.length }, [launch.schedule]),
    step(recovered.event, 'pattern', 'issue-workspace-recovery', '只读找回工作树和会话', 'bound',
      '新进程核对原操作、工单和原会话。即使工作树已产生新提交，仍以原始建树提交作为交付起点。',
      { issue, initialHead: input.baseSha }, { createCount: 1, branch: input.branch }, [launch.event, recovered.schedule]),
    step(child, 'engine', 'issue-delivery-start', '接回同一笔单 PR 交付', report.phaseAfterPublication ?? report.phase,
      hasPublication
        ? '重复启动接回原树。子 Run 先在原会话等候候选，随后确认模拟 GitHub PR #37。建 PR 传输账本包含 Closes #17。'
        : '登记 Run 启动唯一交付子 Workflow。重复启动接回原树，取证时子 Run 正在原会话等候候选。',
      { issue, branch: input.branch }, { deliveryCount: 1, createCount: 1, sessionCount: 1,
        initialPhase: report.phase, childCandidateReadEventId: report.initialReadCheckpointEvent, ...publication }, [recovered.event]),
  ];
}
