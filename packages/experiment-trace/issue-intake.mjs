import { coreCompletions, corePayload, DELIVERY_CORE, deliveryCoreActivityRow } from './delivery-core.mjs';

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
    evidence: event ? 'history' : 'cli',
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
  if (startAttrs?.workflowType?.name === DELIVERY_CORE || report.registration?.type === DELIVERY_CORE) {
    return managedIntakeRows(events, report, transport, observation.conversation);
  }
  // Older archives link the registration to a separate delivery Run.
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

function managedIntakeRows(events, report, transport, conversation) {
  const start = events[0];
  const attrs = start?.workflowExecutionStartedEventAttributes;
  const request = corePayload(attrs?.input);
  const {registration, issue, repository, branch, initialHead, workspaceIdentity, sessionId, candidateSha, pr} = report;
  requireProof(attrs?.workflowType?.name === DELIVERY_CORE && request?.engineVersion === 'v2' &&
    request.repository === repository && request.issue === issue && registration?.id === request.workflowId + '-intake' &&
    attrs.originalExecutionRunId === registration.runId && !attrs.parentWorkflowExecution &&
    !events.some(event => event.startChildWorkflowExecutionInitiatedEventAttributes), '同一个 V2 登记与交付 Run');
  const concurrent = report.concurrentRegistrations;
  const original = binding => binding?.registration === registration.id && binding.runId === registration.runId &&
    binding.workflowId === request.workflowId && binding.engineVersion === 'v2';
  requireProof(concurrent?.length === 2 && concurrent.every(original) && original(report.duplicateBinding), '并发与重复启动接回原 Run');

  const completed = coreCompletions(events);
  const planned = completed.find(({name}) => name === 'planIssueWorkspace');
  const missing = completed.find(({name, result}) => name === 'launchIssueWorkspace' && result?.status === 'pending');
  const recovered = completed.find(({name, result}) => name === 'recoverIssueWorkspace' && result?.status === 'bound');
  const {input, receipt} = recovered?.result.binding ?? {};
  requireProof(planned?.result?.operationId && missing && recovered?.input?.operationId === planned.result.operationId &&
    receipt?.recovery?.operationId === planned.result.operationId && input?.workflowId === request.workflowId &&
    input.repository === repository && input.issue === issue && /^[a-f0-9]{40}$/.test(initialHead) && input.baseSha === initialHead &&
    /^[a-z0-9][a-z0-9._/-]{0,199}$/i.test(branch) && input.branch === branch &&
    input.workspaceIdentity === workspaceIdentity && input.sessionId === sessionId, '原操作只读找回同一工作树和会话');

  const requests = transport.filter(({action}) => action === 'create-request');
  const launches = transport.filter(({action}) => action === 'agent-launch-request');
  const creates = transport.filter(({action}) => action === 'tree-and-session-created');
  requireProof(requests.length === 1 && requests[0].branch === branch && requests[0].agent === null && requests[0].issue === issue &&
    launches.length === 1 && launches[0].worktreeSelector === 'identity:' + workspaceIdentity && launches[0].agent === 'claude' &&
    launches[0].surface === 'chat' && creates.length === 1 && creates[0].head === initialHead &&
    creates[0].identity === workspaceIdentity && creates[0].sessionId === sessionId &&
    transport.indexOf(requests[0]) < transport.indexOf(launches[0]) && transport.indexOf(launches[0]) < transport.indexOf(creates[0]),
    '一次建树和一次 Claude 会话启动');

  const bound = completed.find(({name, result}) => name === 'bindDeliveryCore' && result?.sessionId === sessionId);
  const observed = completed.find(({name, result}) => name === 'watchDeliveryTarget' &&
    result?.sha === candidateSha && result.reportId && result.branch === branch && result.baseSha === initialHead);
  const confirmed = completed.find(({schedule, event}) => {
    const gate = deliveryCoreActivityRow(attrs, schedule, event);
    return gate?.stage === 'created-publication-confirmation' && gate.outcome === 'pass' && gate.input.pr === pr &&
      gate.input.candidateSha === candidateSha;
  });
  const pullWrites = transport.filter(({action}) => action === 'create-pr');
  const pullRead = transport.find(call => call.action === 'read-pr' && call.pr === pr && call.sha === candidateSha);
  requireProof(bound && conversation?.thread?.threadId === request.workflowId && conversation.thread.sessionId === sessionId &&
    conversation.event?.actor?.role === 'control' && report.phase === 'discovering-candidate', '同一会话的任务对话及候选观察入口');
  requireProof(observed && confirmed && pr === 37 && /^[a-f0-9]{40}$/.test(candidateSha) &&
    candidateSha === report.advancedHead && candidateSha !== initialHead && report.phaseAfterPublication === 'checking-ci' &&
    pullWrites.length === 1 && pullWrites[0].pr === pr && pullWrites[0].sha === candidateSha &&
    pullWrites[0].closes?.includes('Closes #' + issue) && transport.indexOf(pullRead) > transport.indexOf(pullWrites[0]),
    '原 Run 的候选发现、一次建 PR 和详情回读');
  const issueRef = {repository, issue};
  return [
    step(start, 'engine', 'issue-intake', '登记已有工单', 'registered',
      '两个进程并发请求同一工单，Temporal 返回同一个登记 Run。', issueRef, {registrationCount: 1, workflowType: DELIVERY_CORE}),
    step(planned.event, 'domain', 'issue-workspace-plan', '记录工作树创建操作', 'planned',
      '先固定建树操作、候选分支和起始提交。', issueRef, {initialHead}, [planned.schedule]),
    step(missing.event, 'pattern', 'issue-workspace-launch', '会话已启动，回执丢失', 'receipt-lost',
      '模拟 Orca 已建树并启动 Claude。原进程停止前，Workflow 记录回执待核对。',
      issueRef, {createCount: 1, sessionCount: 1, agent: 'claude'}, [missing.schedule]),
    step(recovered.event, 'pattern', 'issue-workspace-recovery', '只读找回工作树和会话', 'bound',
      '重启后沿原操作找回工作树、会话和建树时的基线。', {issue, initialHead}, {branch}, [missing.event, recovered.schedule]),
    step(bound.event, 'domain', 'issue-conversation', '接入任务对话', 'bound',
      '登记库记录原会话、任务对话和受限会话授权。', issueRef, {initialPhase: report.phase}, [bound.schedule, recovered.event]),
    step(observed.event, 'pattern', 'candidate-read', '发现原会话候选', 'observed',
      '从绑定的工作树和会话回读完整候选 SHA。', {branch, initialHead}, {candidateSha}, [observed.schedule, bound.event]),
    step(confirmed.event, 'engine', 'issue-delivery-start', '原 Run 发布并核对 PR', 'checking-ci',
      '原 Run 核对 PR、候选分支、完整 SHA 和 Closes #17，随后等待 CI。', issueRef,
      {deliveryCount: 1, pr, candidateSha}, [confirmed.schedule, observed.event]),
  ];
}
