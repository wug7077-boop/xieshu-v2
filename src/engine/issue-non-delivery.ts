import {
  ActivityCancellationType, ApplicationFailure, allHandlersFinished, condition, defineQuery,
  defineSignal, defineUpdate, patched, proxyActivities, setHandler, sleep,
} from '@temporalio/workflow';
import { issueContinuation, type ContinuationSetup } from './issue-continuation';

type Intake = {
  workflowId: string; repository: string; issue: number; issueTitle: string; baseBranch: string;
  profileDigest: string; coordinationOnly?: true; bindTaskConversation?: true; acceptance?: 'read-only';
};
type AcceptanceBaseline = { sessionId: string; sequence: number };
type AcceptanceConclusion = { sequence: number; eventId: string | null; at: string | null; operationKey: string | null };
type Plan = { operationId: string };
type Conversation = { workflowId: string; sessionId: string };
type Observation = { status: 'bound'; binding: { input: Conversation; receipt: object } }
  | { status: 'pending'; reason: string; writer?: object; nativeOperationId?: string };
type Activities = {
  planIssueWorkspace(request: Intake): Promise<Plan>;
  launchIssueWorkspace(plan: Plan): Promise<Observation>;
  recoverIssueWorkspace(plan: Plan, nativeOperationId?: string): Promise<Observation>;
  attachIssueConversation(input: Conversation): Promise<ContinuationSetup | undefined>;
  readAcceptanceBaseline(): Promise<AcceptanceBaseline | null>;
  readAcceptanceConclusion(baseline: AcceptanceBaseline): Promise<AcceptanceConclusion | null>;
};
type Status = {
  phase: 'registered' | 'awaiting-worktree-plan' | 'launching' | 'awaiting-worktree-reconciliation'
    | 'awaiting-task-conversation' | 'read-only-acceptance' | 'coordinating';
  workflowId: string; issue: number; operationId?: string; reason?: string; receipt?: object; writer?: object;
};

const reads = proxyActivities<Activities>({ startToCloseTimeout: '5 minutes', retry: { maximumAttempts: 3 } });
const writes = proxyActivities<Activities>({
  startToCloseTimeout: '3 minutes', heartbeatTimeout: '25 seconds', retry: { maximumAttempts: 1 },
});
const acceptanceWatch = proxyActivities<{
  watchAcceptanceConclusion(baseline: AcceptanceBaseline, prior: AcceptanceConclusion | null): Promise<boolean>;
}>({
  scheduleToStartTimeout: '10 seconds', startToCloseTimeout: '12 minutes', heartbeatTimeout: '25 seconds',
  cancellationType: ActivityCancellationType.TRY_CANCEL, retry: { maximumAttempts: 1 },
});
const ACCEPTANCE_RETRY = '1 minute';
const issueStatus = defineQuery<Status>('issueStatus');
const recheckIssue = defineSignal('recheckIssueWorktree');
const delegate = defineUpdate<{ status: 'blocked'; reason: string }, [unknown]>('delegateIssueWork');

export async function readOnlyAcceptance(request: Intake) {
  if (request?.acceptance !== 'read-only' || request.coordinationOnly) {
    throw ApplicationFailure.nonRetryable('只读验收需要 acceptance: read-only，且不能用于父单协调');
  }
  let state: Status = { phase: 'registered', workflowId: request.workflowId, issue: request.issue };
  let rechecks = 0;
  setHandler(recheckIssue, () => { rechecks++; });
  setHandler(issueStatus, () => state);
  setHandler(delegate, () => ({ status: 'blocked', reason: '只读验收不受理派工' }));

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
    // 建树已发起，Worker 可能在 Orca 返回回执前退出。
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
  if (request.bindTaskConversation) {
    for (;;) {
      const checked = rechecks;
      try {
        await reads.attachIssueConversation({ workflowId: input.workflowId, sessionId: input.sessionId });
        break;
      } catch (error) {
        const cause = error instanceof Error ? error.cause : undefined;
        const reason = cause instanceof Error ? cause.message : '任务对话接入未确认';
        state = { ...state, phase: 'awaiting-task-conversation', reason };
        await condition(() => rechecks > checked);
      }
    }
  }
  state = { phase: 'read-only-acceptance', workflowId: request.workflowId, issue: request.issue,
    operationId: plan.operationId, receipt, reason: '只读验收：等待任务对话回读结束回执' };
  const baseline = await reads.readAcceptanceBaseline();
  if (!baseline) return { phase: 'closed', acceptance: { status: 'unbound', reason: '未登记任务对话，无法回读结束回执' } };
  let conclusion: AcceptanceConclusion | null = null;
  while (!conclusion) {
    const checked = rechecks;
    try {
      conclusion = await reads.readAcceptanceConclusion(baseline);
      if (!conclusion) await acceptanceWatch.watchAcceptanceConclusion(baseline, null);
    } catch {
      if (patched('read-only-acceptance-recheck-retry-v1')) {
        await condition(() => rechecks > checked, ACCEPTANCE_RETRY);
      } else {
        await sleep(ACCEPTANCE_RETRY);
      }
    }
  }
  await condition(allHandlersFinished);
  return { phase: 'closed', acceptance: { status: 'read-back', sessionId: baseline.sessionId, ...conclusion } };
}

export async function issueCoordination(request: Intake) {
  if (request?.coordinationOnly !== true || request.acceptance) {
    throw ApplicationFailure.nonRetryable('父单协调需要 coordinationOnly: true');
  }
  const state: Status = { phase: 'coordinating', workflowId: request.workflowId, issue: request.issue };
  setHandler(issueStatus, () => state);
  // 保留原登记接受复核信号的语义。父单没有待核对的建树操作。
  setHandler(recheckIssue, () => {});
  const continuation = issueContinuation();
  await continuation.run();
  await condition(allHandlersFinished);
  return { phase: 'closed', continuation: continuation.status() };
}
