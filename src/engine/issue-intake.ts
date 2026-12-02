import { ActivityCancellationType, allHandlersFinished, condition, defineQuery, defineSignal, defineUpdate, patched, proxyActivities, setHandler, sleep, startChild } from '@temporalio/workflow';
import { issueContinuation, type ContinuationSetup } from './issue-continuation';

type Intake = { workflowId: string; repository: string; issue: number; issueTitle: string; baseBranch: string; profileDigest: string; coordinationOnly?: true; bindTaskConversation?: true;
  acceptance?: 'read-only' };
type AcceptanceBaseline = { sessionId: string; sequence: number };
type AcceptanceConclusion = { sequence: number; eventId: string | null; at: string | null; operationKey: string | null };
type Plan = { operationId: string };
type Bound = {
  input: { workflowId: string; workspaceIdentity: string; branch: string; sessionId: string };
  receipt: object;
};
type Observation = { status: 'bound'; binding: Bound } | { status: 'pending'; reason: string; writer?: object; nativeOperationId?: string };
type Delegation = { actor: object; delegation: object } | { candidateReview: { sha: string; reportId: string; diffBaseSha?: string } };
type Activities = {
  planIssueWorkspace(request: Intake): Promise<Plan>;
  launchIssueWorkspace(plan: Plan): Promise<Observation>;
  recoverIssueWorkspace(plan: Plan, nativeOperationId?: string): Promise<Observation>;
  attachIssueConversation(input: Pick<Bound['input'], 'workflowId' | 'sessionId'>): Promise<ContinuationSetup | undefined>;
  delegateIssueWork(binding: Bound['input'], command: Delegation, plan: Plan): Promise<object>;
  readAcceptanceBaseline(): Promise<AcceptanceBaseline | null>;
  readAcceptanceConclusion(baseline: AcceptanceBaseline): Promise<AcceptanceConclusion | null>;
};
type Status = {
  phase: 'registered' | 'awaiting-worktree-plan' | 'launching' | 'awaiting-worktree-reconciliation' | 'awaiting-task-conversation' | 'delivering' | 'coordinating'
    | 'read-only-acceptance';
  workflowId: string; issue: number; operationId?: string; reason?: string; childRunId?: string; receipt?: object; writer?: object;
};
const reads = proxyActivities<Activities>({ startToCloseTimeout: '5 minutes', retry: {maximumAttempts: 3} });
// 观察失败（含登记进程中断后已超时的观察）后隔这段时间重新读取，登记不因此结束。
const ACCEPTANCE_RETRY = '1 minute';
// 只读验收等待任务对话的回读，观察放在带心跳的 Activity 内，不按轮询次数写历史。
const acceptanceWatch = proxyActivities<{ watchAcceptanceConclusion(baseline: AcceptanceBaseline,
  prior: AcceptanceConclusion | null): Promise<boolean> }>({
  scheduleToStartTimeout: '10 seconds', startToCloseTimeout: '12 minutes', heartbeatTimeout: '25 seconds',
  cancellationType: ActivityCancellationType.TRY_CANCEL, retry: {maximumAttempts: 1},
});
const writes = proxyActivities<Activities>({ startToCloseTimeout: '3 minutes', heartbeatTimeout: '25 seconds', retry: {maximumAttempts: 1} });
const issueStatus = defineQuery<Status>('issueStatus');

const recheckIssue = defineSignal('recheckIssueWorktree');
const delegate = defineUpdate<object, [Delegation]>('delegateIssueWork');

export async function issueTaskIntake(request: Intake) {
  let state: Status = { phase: 'registered', workflowId: request.workflowId, issue: request.issue };
  let rechecks = 0;
  setHandler(recheckIssue, () => { rechecks++; });
  setHandler(issueStatus, () => state);
  if (request.coordinationOnly) {
    state = { ...state, phase: 'coordinating' };
    const continuation = issueContinuation();
    await continuation.run();
    await condition(allHandlersFinished);
    return { phase: 'closed', continuation: continuation.status() };
  }
  let plan: Plan | undefined;
  while (!plan) {
    const checked = rechecks;
    try {
      plan = await reads.planIssueWorkspace(request);
    } catch {
      state = { ...state, phase: 'awaiting-worktree-plan', reason: '未能核对开放工单、Orca 仓库与工作树基准' };
      await condition(() => rechecks > checked);
    }
  }
  state = { phase: 'launching', workflowId: request.workflowId, issue: request.issue, operationId: plan.operationId };
  let observation: Observation;
  try {
    observation = await writes.launchIssueWorkspace(plan);
  } catch {
    // A Worker may have disappeared after Orca accepted the launch.
    observation = { status: 'pending', reason: 'Orca 创建活动未取得回执' };
  }
  let nativeOperationId: string | undefined;
  while (observation.status === 'pending') {
    nativeOperationId = observation.nativeOperationId ?? nativeOperationId;
    state = { ...state, phase: 'awaiting-worktree-reconciliation', reason: observation.reason, writer: observation.writer };
    const checked = rechecks;
    try {
      observation = await reads.recoverIssueWorkspace(plan, nativeOperationId);
    } catch {
      observation = { status: 'pending', reason: '暂时无法核对原 Orca 操作' };
    }
    if (observation.status === 'pending') {
      state = { ...state, reason: observation.reason, writer: observation.writer };
      await condition(() => rechecks > checked);
    }
  }

  const { input, receipt } = observation.binding;
  let startup: ContinuationSetup | undefined;
  if (request.bindTaskConversation) {
    for (;;) {
      const checked = rechecks;
      try {
        startup = await reads.attachIssueConversation({workflowId: input.workflowId, sessionId: input.sessionId});
        break;
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        const reason = cause instanceof Error ? cause.message : '任务对话接入未确认';
        state = { ...state, phase: 'awaiting-task-conversation', reason };
        await condition(() => rechecks > checked);
      }
    }
  }
  if (request.acceptance === 'read-only') {
    // 只读验收不启动交付子 Run：建树和会话派发完成后，回读任务对话即结案，零推送零 PR。
    state = { phase: 'read-only-acceptance', workflowId: request.workflowId, issue: request.issue,
      operationId: plan.operationId, receipt, reason: '只读验收：等待任务对话回读结束回执' };
    setHandler(delegate, () => ({ status: 'blocked', reason: '只读验收不受理派工' }));
    const baseline = await reads.readAcceptanceBaseline();
    if (!baseline) return { phase: 'closed', acceptance: { status: 'unbound', reason: '未登记任务对话，无法回读结束回执' } };
    let conclusion: AcceptanceConclusion | null = null;
    while (!conclusion) {
      try {
        conclusion = await reads.readAcceptanceConclusion(baseline);
        if (!conclusion) await acceptanceWatch.watchAcceptanceConclusion(baseline, null);
      } catch {
        await sleep(ACCEPTANCE_RETRY);
      }
    }
    await condition(allHandlersFinished);
    return { phase: 'closed', acceptance: { status: 'read-back', sessionId: baseline.sessionId, ...conclusion } };
  }
  const child = await startChild('autoSinglePr', {
    workflowId: request.workflowId,
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
    taskQueue: 'xieshu-v2-' + request.workflowId,
    args: [input],
  });
  state = { phase: 'delivering', workflowId: request.workflowId, issue: request.issue,
    operationId: plan.operationId, childRunId: child.firstExecutionRunId, receipt,
    ...(startup?.reason && { reason: startup.reason }) };
  let acceptingDelegations = true;
  setHandler(delegate, command => acceptingDelegations
    ? writes.delegateIssueWork(input, command, plan)
    : { status: 'blocked', reason: '原工单正在收尾，已停止受理派工' });
  const continuation = issueContinuation(child.firstExecutionRunId, startup);
  const watching = continuation.run();
  let result;
  let terminalDelivery;
  try {
    result = await child.result();
    terminalDelivery = { state: 'ended' as const, phase: result.phase, sha: result.sha, pr: result.pr,
      reportId: result.reportId, runId: child.firstExecutionRunId };
    acceptingDelegations = false;
    if (result.reportId && patched('settle-terminal-candidate-continuation-v1')) {
      await continuation.settleTerminalCandidate(terminalDelivery);
    }
  } finally {
    acceptingDelegations = false;
    continuation.end(terminalDelivery);
    await watching;
    await condition(allHandlersFinished);
  }
  return continuation.enrolled() ? { ...result, continuation: continuation.status() } : result;
}
