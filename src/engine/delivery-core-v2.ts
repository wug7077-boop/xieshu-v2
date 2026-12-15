import {
  ActivityCancellationType, ApplicationFailure, CancellationScope, allHandlersFinished, condition,
  currentUpdateInfo, defineQuery, defineSignal, defineUpdate, isCancellation, patched, proxyActivities, setHandler, sleep, workflowInfo,
} from '@temporalio/workflow';
import {
  analyzeRepairRepeat, appendRepairHistory, boundFeedbackText, buildRepairMemoryEntry, compactReviewFindings,
  DEFAULT_REVIEW_SUMMARY_LIMIT, formatReviewSummary,
} from '../domain/author-feedback.mjs';
import {
  claimContinuation, compactActivityTask, continuationReplay, DEFAULT_MAX_REVIEW_ROUNDS, deliveryWorkItemId,
  evaluateGateAdmission, evaluateSeparatedGateStage, finishContinuation, gateFailureVerdict,
  INITIAL_READ_UNAVAILABLE_DELAY_MS, isGateEvidenceValid, isHistoryBudgetNearLimit, isValidMaxReviewRounds,
  nextReadUnavailableDelayMs, normalizeGateOutcome, sameGateTarget, transitionEvent, validateReviewRiskAcceptance,
  validGateTarget,
} from '../domain/delivery-core.mjs';

type Verdict = 'pass' | 'wait' | 'reject-to-author' | 'block-for-human' | 'read-unavailable' | 'reconcile-required';
type Target = {repository: string; pr: number | null; branch: string; sha: string; baseSha: string; policyDigest: string};
type Candidate = Target & {reportId?: string};
type TargetObservation = Candidate | {workerStopped: string; previous?: Candidate};
type Gate = {timing: string; id: string; kind: 'readonly' | 'side-effect'; implementationVersion: string; paramsDigest: string};
type Manifest = {entries: Gate[]; manifestDigest: string};
type Outcome = {verdict: Verdict; operationKey?: string; reason?: string; summary?: string; receipt?: unknown; evidenceId?: string; retryableRead?: boolean};
type Task = {input: {sessionId: string; branch: string; baseSha: string}; receipt: object; plan?: Plan};
type Plan = {operationId: string; enableGitHooks?: boolean};
type Workspace = {status: 'bound'; binding: Omit<Task, 'plan'>} |
  {status: 'pending'; nativeOperationId?: string; writer?: object; reason: string;
    preCreateReadUnavailable?: boolean; preCreateReadStage?: string; createUnsent?: boolean};
type Approval = {repository: string; pr: number; sha: string; decisionId: string};
type ReviewRiskDecision = {repository: string; sha: string; decisionId: string; reason: string};
type ReviewRiskAcceptance = {sha: string; delegationId: string | null; decisionId: string; reason: string};
type ReviewRecovery = {attempt: number; priorDelegationId?: string; priorFailureSummary?: string};
type ReviewCircuitBreakerState = {
  roundCount: number;
  maxRounds: number;
  sha: string;
  delegationId: string | null;
  findings: unknown[];
  totalFindings: number;
  omittedFindings: number;
  advisoryFindings: number;
  summary: string;
  acceptedDecision: {decisionId: string; reason: string; acceptedAt: string} | null;
};
type RepairMemoryEntry = {
  round: number;
  sha: string;
  stage: string;
  gateId: string;
  reason: string;
  fingerprint: string;
  highlights: string[];
};
type RepairRepeatAnalysis = {repeatCount: number; consecutiveSame: boolean; priorRounds: number[]};
type Command = {id: string; sessionId: string; commandKey: string; operationKey?: string; sequence?: number; outcome?: string};
type Claim = {operationKey: string; at: string; answerSequence?: number};
type Result = {sequence: number; eventId: string; at: string; operationKey: string; sessionId: string; outcome: string};
type Item = {id: string; revision?: number; disposition?: string; next: string; ready: boolean; claim?: Claim; result?: Result};
type Continuation = {runId: string; sessionId?: string; mode: 'unregistered' | 'active' | 'closed'; items: Item[]};
type Response = {status: string; claim?: Claim; item?: Item; result?: Result; reason?: string};
type FinishJournal = {updateId: string; commandKey: string; response: Response};
type Input = {engineVersion: 'v2'; workflowId: string; repository: string; issue?: number; baseBranch: string;
  gateManifest: Manifest; target?: Candidate; sessionId?: string; coordinationOnly?: boolean;
  sliceDelivery?: {mode: 'split' | 'combined'}; maxRepairs?: number; maxReviewRounds?: number};
type GateContext = {instanceId: string; stage: string; round: number; target: Candidate; manifestDigest: string;
  gate: Gate; task?: Task; approval?: Approval; verification?: unknown; previousPublication?: Candidate; feedback?: Outcome;
  stageOutcomes?: Record<string, Outcome>; review?: unknown; repairHistory?: RepairMemoryEntry[];
  repeat?: RepairRepeatAnalysis; reviewRiskAcceptance?: ReviewRiskAcceptance; reviewRecovery?: ReviewRecovery};
type State = {engineVersion: 'v2'; phase: string; publishedSequence: number; target?: Candidate; stage?: string;
  gateId?: string; verdict?: Verdict; reason?: string; publicationConfirmed?: boolean; mergeSha?: string; pr?: number | null; sha?: string;
  reportId?: string; attempt?: number; reviewCircuitBreaker?: ReviewCircuitBreakerState};
type Activities = {
  planIssueWorkspace(input: Input): Promise<Plan>;
  launchIssueWorkspace(plan: Plan): Promise<Workspace>;
  recoverIssueWorkspace(plan: Plan, nativeOperationId?: string): Promise<Workspace>;
  bindDeliveryCore(task?: Task): Promise<{sessionId: string}>;
  watchDeliveryTarget(task: Task | undefined, prior?: TargetObservation): Promise<TargetObservation | null>;
  validateGateStage(context: Omit<GateContext, 'gate'>): Promise<void>;
  evaluateGate(context: GateContext): Promise<Outcome>;
  watchGate(context: GateContext, prior: Outcome): Promise<Outcome>;
  ensureGateIntent(context: GateContext): Promise<Outcome>;
  dispatchGateOnce(context: GateContext, operationKey: string): Promise<Outcome>;
  reconcileGateByOriginalKey(context: GateContext, operationKey: string): Promise<Outcome>;
  publishTransitionEvent(event: ReturnType<typeof transitionEvent>, journal?: FinishJournal): Promise<{sequence: number}>;
  sealContinuationFinishes(sessionId: string, items: Item[]): Promise<{command: Command; evidence: Omit<Result, 'outcome'>; updateId: string}[]>;
  acknowledgeContinuationFinish(journal: FinishJournal): Promise<void>;
  readContinuationResult(sessionId: string, claim: Claim, sequence: number): Promise<Omit<Result, 'outcome'> | null>;
};

const reads = proxyActivities<Activities>({startToCloseTimeout: '30 seconds', retry: {maximumAttempts: 3}});
const workspaceReads = proxyActivities<Activities>({startToCloseTimeout: '5 minutes', retry: {maximumAttempts: 3}});
const writes = proxyActivities<Activities>({startToCloseTimeout: '3 minutes', retry: {maximumAttempts: 1}});
const durable = proxyActivities<Activities>({startToCloseTimeout: '15 seconds',
  retry: {initialInterval: '1 second', maximumInterval: '30 seconds'}});
const watchOptions = {startToCloseTimeout: '6 minutes', scheduleToStartTimeout: '15 seconds',
  heartbeatTimeout: '25 seconds', retry: {maximumAttempts: 1}} as const;
const watches = proxyActivities<Activities>({...watchOptions, cancellationType: ActivityCancellationType.TRY_CANCEL});
const targetMonitor = proxyActivities<Pick<Activities, 'watchDeliveryTarget'>>({...watchOptions,
  cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED});

const stateQuery = defineQuery('state');
const issueStatus = defineQuery('issueStatus');
const continuationQuery = defineQuery('continuationState');
const targetChanged = defineSignal<[Candidate]>('deliveryTargetChanged');
const recheck = defineSignal('recheckIssueWorktree');
const approve = defineUpdate<{status: 'accepted'; pr: number; sha: string}, [Approval]>('approve');
const acceptReviewRisk = defineUpdate<{status: 'accepted'; sha: string; decisionId: string}, [ReviewRiskDecision]>('acceptReviewRisk');
const claimUpdate = defineUpdate<Response, [Command]>('claimContinuation');
const finishUpdate = defineUpdate<Response, [Command]>('finishContinuation');

const SHA = /^[a-f0-9]{40}$/;
const COMMAND_KEY = /^[\w.:-]{1,128}$/;
const MAX_REVIEW_RECOVERY_RETRIES = 1;
const stagePhase: Record<string, string> = {'pre-publish': 'publishing', candidate: 'checking-ci', 'pre-merge': 'rechecking-for-merge',
  feedback: 'sending-feedback'};
const sameCandidate = (left?: Candidate, right?: Candidate) => sameGateTarget(left, right) && left?.reportId === right?.reportId;

function recoverableReviewFailure(outcome?: Outcome): {priorDelegationId?: string; summary: string} | null {
  if (outcome?.verdict !== 'block-for-human') return null;
  const receipt = outcome.receipt && typeof outcome.receipt === 'object'
    ? outcome.receipt as Record<string, unknown>
    : null;
  if (receipt?.recoverable !== true) return null;
  if (!['review-malformed-submission', 'review-worker-exited'].includes(String(receipt.kind ?? ''))) return null;
  const priorDelegationId = typeof receipt.delegationId === 'string' && receipt.delegationId ? receipt.delegationId : undefined;
  const summary = typeof outcome.reason === 'string' && outcome.reason.trim()
    ? boundFeedbackText(outcome.reason.trim(), 500)
    : String(receipt.kind);
  return {priorDelegationId, summary};
}

function confirmedMergeSha(outcome?: Outcome) {
  const sha = (outcome?.receipt as {mergeSha?: string} | undefined)?.mergeSha;
  const canonical = typeof sha === 'string' ? sha.toLowerCase() : '';
  return outcome?.verdict === 'pass' && SHA.test(canonical) ? canonical : undefined;
}

function confirmedPublicationPr(outcome: Outcome | undefined, target: Candidate) {
  const {pr, head} = (outcome?.receipt ?? {}) as {pr?: number; head?: string};
  if (outcome?.verdict === 'pass' && typeof pr === 'number' && Number.isSafeInteger(pr) && pr > 0 &&
      (target.pr === null || target.pr === pr) && typeof head === 'string' && head.toLowerCase() === target.sha) return pr;
}

export async function deliveryCoreV2(input: Input) {
  const {workflowId, runId} = workflowInfo();
  const manifest = input.gateManifest;
  const slicePublication = !!input.sliceDelivery && patched('delivery-core-v2-slice-publication-v1');
  const concurrentSliceRepair = slicePublication && input.sliceDelivery?.mode === 'split' && input.maxRepairs === 1 &&
    patched('delivery-core-v2-slice-feedback-watch-v1');
  const preparedOnly = !!input.target && !slicePublication;
  const legacyReviewPin = Array.isArray(manifest?.entries) && manifest.entries.some(gate =>
    ['candidate-review', 'merge-review'].includes(gate?.id) &&
    ['v1', 'v2', 'v3'].includes(gate?.implementationVersion));
  const reviewCircuitBreaker = !slicePublication && !preparedOnly && !legacyReviewPin &&
    patched('delivery-core-v2-review-circuit-breaker-v1');
  const hasReviewResiliencePin = Array.isArray(manifest?.entries) && manifest.entries.some(gate =>
    gate?.id === 'candidate-review' && !['v1', 'v2', 'v3', 'v4'].includes(gate?.implementationVersion));
  const reviewRecoveryEnabled = !slicePublication && !preparedOnly && hasReviewResiliencePin &&
    patched('delivery-core-v2-review-recovery-v1');
  // Check canonical order and digest even when an Issue has yet to produce a candidate.
  const startupTarget = input.target ?? {repository: input.repository, pr: null, branch: input.baseBranch,
    sha: 'unselected', baseSha: 'unselected', policyDigest: 'unselected'};
  if (input.engineVersion !== 'v2' || !input.workflowId ||
      (input.maxReviewRounds !== undefined && (!isValidMaxReviewRounds(input.maxReviewRounds) || legacyReviewPin)) ||
      (input.target && (input.target.repository !== input.repository || !SHA.test(input.target.sha) || !SHA.test(input.target.baseSha))) ||
      (!input.target && workflowId !== input.workflowId + '-intake') ||
      (slicePublication && (workflowId !== input.workflowId || input.target?.pr !== null || !input.target.reportId)) ||
      evaluateGateAdmission(manifest, startupTarget).verdict !== 'pass') {
    throw ApplicationFailure.nonRetryable('交付核缺少有效启动绑定或有序门禁清单', 'DeliveryCoreAdmissionRejected');
  }
  const maxReviewRounds = input.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;

  let state: State = {engineVersion: 'v2', phase: 'registered', publishedSequence: 0};
  let continuation: Continuation = {runId, mode: 'unregistered', items: []};
  const byUpdateId = new Map();
  const byOperation = new Map();
  let desired: Candidate | undefined;
  let revision = 0;
  let rechecks = 0;
  let watching: CancellationScope | undefined;
  let task: Task | undefined;
  let compactTaskEnabled = false;
  let accepted: {revision: number; decision: Approval} | undefined;
  let reviewRiskAccepted: {revision: number; sha: string; delegationId: string | null; decision: ReviewRiskDecision} | undefined;
  let reviewRejectionCount = 0;
  let lastCountedReviewKey: string | undefined;
  let repairHistory: RepairMemoryEntry[] = [];
  let published: Candidate | undefined;
  let queue = Promise.resolve();
  let plan: Plan | undefined;

  function exclusive<T>(action: () => Promise<T>): Promise<T> {
    const next = queue.then(action);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async function persist(kind: string, patch: Partial<State>, nextContinuation = continuation, journal?: FinishJournal) {
    const sequence = state.publishedSequence + 1;
    const next = {...state, ...patch, publishedSequence: sequence};
    const receipt = await durable.publishTransitionEvent(transitionEvent(input.workflowId, runId, sequence, kind,
      {state: next, continuation: nextContinuation,
        ...(sequence === 1 && {manifestDigest: manifest.manifestDigest})}), ...(journal ? [journal] : []));
    if (receipt.sequence !== sequence) throw ApplicationFailure.nonRetryable('跃迁回执序号不同', 'DeliveryTransitionReceiptMismatch');
    state = next;
    continuation = nextContinuation;
  }

  function transition(kind: string, patch: Partial<State>, work?: Item | null, stillCurrent?: () => boolean) {
    return exclusive(async () => {
      if (stillCurrent && !stillCurrent()) return false;
      let items = continuation.items.filter(item => item.claim || item.result || item.id === work?.id)
        .map(item => ({...item, ready: item.id === work?.id}));
      if (work && continuation.mode === 'active' && !items.some(item => item.id === work.id)) items = [...items, work];
      await persist(kind, patch, {...continuation, items});
      return true;
    });
  }

  function cancelRead() {
    watching?.cancel();
  }

  function observeTarget(target: Candidate) {
    if (!validGateTarget(target) || target.repository.toLowerCase() !== input.repository.toLowerCase() ||
        target.branch !== (task?.input.branch ?? input.target?.branch)) return;
    const canonical = {...target, repository: input.repository, sha: target.sha.toLowerCase(), baseSha: target.baseSha.toLowerCase()};
    if (!SHA.test(canonical.sha) || !SHA.test(canonical.baseSha)) return;
    if (!sameGateTarget(target, canonical)) {
      if (!patched('delivery-core-v2-published-report-v1')) return;
      target = canonical;
    }
    if (sameCandidate(target, desired) || (desired?.reportId && target.reportId &&
        sameGateTarget(target, published) && sameGateTarget(target, desired) &&
        patched('delivery-core-v2-published-report-v1'))) return;
    desired = target;
    revision++;
    cancelRead();
  }

  function recordPublication(target: Candidate, pr: number, version: number) {
    // Keep the receipt bound to the original write even when a newer candidate is waiting.
    published = {...target, pr};
    if (version !== revision && desired && desired.pr !== pr) observeTarget({...desired, pr});
  }

  setHandler(stateQuery, () => ({...state, manifest, workflowId, runId, targetChanged: !sameCandidate(desired, state.target) && !!desired}));
  setHandler(issueStatus, () => ({...state, workflowId: input.workflowId, issue: input.issue, operationId: plan?.operationId}));
  setHandler(continuationQuery, () => continuation);
  setHandler(recheck, () => { rechecks++; cancelRead(); });
  // A prepared-target Run can receive a replacement target from its controller. Issue Runs
  // get the same invalidation from trusted workspace/target observations.
  setHandler(targetChanged, target => { if (preparedOnly) observeTarget(target); });

  function commandUpdate(action: 'claim' | 'finish', command: Command) {
    const updateId = currentUpdateInfo()?.id;
    return exclusive(async () => {
      if (!command || !COMMAND_KEY.test(command.commandKey ?? '') || !COMMAND_KEY.test(command.id ?? '')) {
        return {status: 'blocked', reason: 'invalid-continuation-command'};
      }
      if (!continuation.sessionId || command.sessionId !== continuation.sessionId) {
        return {status: 'blocked', reason: 'continuation-session-mismatch'};
      }
      const replay = continuationReplay(byUpdateId, byOperation, action, command, updateId);
      if (replay.response) return replay.response;
      let response: Response;
      if (action === 'claim') {
        response = continuation.items.some(item => item.id === command.id && item.revision === revision)
          ? claimContinuation(continuation, command, new Date().toISOString())
          : {status: 'blocked', reason: 'continuation-not-ready'};
      } else {
        response = finishContinuation(continuation, command, undefined);
        if (response.status === 'read-result') {
          const evidence = await durable.readContinuationResult(command.sessionId, response.claim!, command.sequence!);
          response = finishContinuation(continuation, command, evidence);
        }
      }
      const item = continuation.items.find(item => item.id === command.id);
      if (response.status === 'claimed' || (response.status === 'settled' && !item?.result && action === 'finish')) {
        const items = continuation.items.map(item => item.id === command.id
          ? {...item, ...(response.claim && {claim: response.claim}), ...(response.result && {result: response.result}), ready: false}
          : item);
        await persist(action === 'claim' ? 'continuation.claimed' : 'continuation.finished', {}, {...continuation, items});
      }
      const record = {binding: replay.binding, response};
      byUpdateId.set(updateId, record);
      byOperation.set(replay.key, record);
      return response;
    });
  }
  setHandler(claimUpdate, command => commandUpdate('claim', command));
  setHandler(finishUpdate, command => commandUpdate('finish', command));

  setHandler(approve, (decision: Approval) => exclusive(async () => {
    const target = state.target;
    if (state.phase !== 'awaiting-approval' || !target?.pr || !sameCandidate(target, desired) ||
        decision?.repository !== target.repository || decision.pr !== target.pr || decision.sha !== target.sha ||
        typeof decision.decisionId !== 'string' || !decision.decisionId.trim()) {
      throw ApplicationFailure.nonRetryable('批准须对应原仓库、PR 和当前完整候选 SHA', 'InvalidApproval');
    }
    if (accepted?.revision === revision && accepted.decision.decisionId !== decision.decisionId) {
      throw ApplicationFailure.nonRetryable('候选已有原始批准', 'InvalidApproval');
    }
    if (accepted?.revision !== revision) {
      const version = revision;
      await persist('delivery.approved', {phase: 'rechecking-for-merge', verdict: undefined},
        {...continuation, items: continuation.items.filter(item => item.claim || item.result).map(item => ({...item, ready: false}))});
      accepted = {revision: version, decision};
    }
    return {status: 'accepted' as const, pr: target.pr, sha: target.sha};
  }));

  setHandler(acceptReviewRisk, (decision: ReviewRiskDecision) => exclusive(async () => {
    const target = state.target;
    if (!reviewCircuitBreaker || !target) {
      throw ApplicationFailure.nonRetryable('风险接受决定须对应当前熔断候选', 'InvalidReviewRiskAcceptance');
    }
    const validated = validateReviewRiskAcceptance(decision, {repository: target.repository, sha: target.sha});
    if (!validated.valid || !validated.decision) {
      throw ApplicationFailure.nonRetryable(validated.reason ?? '风险接受决定无效', 'InvalidReviewRiskAcceptance');
    }
    const normalized = validated.decision;
    if (reviewRiskAccepted?.revision === revision && reviewRiskAccepted.sha === target.sha && desired?.sha === target.sha) {
      if (reviewRiskAccepted.decision.decisionId === normalized.decisionId) {
        return {status: 'accepted' as const, sha: target.sha, decisionId: normalized.decisionId};
      }
      throw ApplicationFailure.nonRetryable('当前候选已有原始风险接受决定', 'InvalidReviewRiskAcceptance');
    }
    if (state.phase !== 'awaiting-review-risk-decision' || !sameCandidate(target, desired) ||
        !state.reviewCircuitBreaker || state.reviewCircuitBreaker.sha !== target.sha) {
      throw ApplicationFailure.nonRetryable('风险接受决定须对应当前处于审查停损待人工裁决状态的候选', 'InvalidReviewRiskAcceptance');
    }
    const version = revision;
    const acceptedDecision = {
      decisionId: normalized.decisionId,
      reason: normalized.reason,
      acceptedAt: new Date().toISOString(),
    };
    const nextBreaker: ReviewCircuitBreakerState = {
      ...state.reviewCircuitBreaker,
      acceptedDecision,
    };
    const delegationId = state.reviewCircuitBreaker.delegationId ?? null;
    await persist('delivery.review-risk-accepted', {
      phase: 'publishing',
      verdict: undefined,
      reason: undefined,
      reviewCircuitBreaker: nextBreaker,
    }, {
      ...continuation,
      items: continuation.items.filter(item => item.claim || item.result).map(item => ({...item, ready: false})),
    });
    reviewRiskAccepted = {revision: version, sha: target.sha, delegationId, decision: normalized};
    return {status: 'accepted' as const, sha: target.sha, decisionId: normalized.decisionId};
  }));

  async function openWorkspace() {
    while (!plan) {
      const checked = rechecks;
      try { plan = await workspaceReads.planIssueWorkspace(input); }
      catch {
        await transition('workspace.plan-unavailable', {phase: 'awaiting-worktree-plan', verdict: 'read-unavailable'});
        await condition(() => rechecks !== checked);
      }
    }
    await transition('workspace.launching', {phase: 'launching', verdict: undefined});
    let found: Workspace;
    let preCreateDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
    for (;;) {
      const checked = rechecks;
      try { found = await writes.launchIssueWorkspace(plan); }
      catch { found = {status: 'pending', reason: 'Orca 创建活动未取得回执'}; }
      if (found.status !== 'pending' || found.nativeOperationId || found.writer ||
          (found.preCreateReadUnavailable !== true && found.createUnsent !== true) ||
          !patched('delivery-core-v2-pre-create-launch-retry-v1')) break;
      const event = found.createUnsent === true ? 'workspace.create-unsent' : 'workspace.launch-read-unavailable';
      if (state.phase !== 'launching' || state.verdict !== 'read-unavailable' || state.reason !== found.reason) {
        await transition(event, {phase: 'launching', verdict: 'read-unavailable', reason: found.reason});
      }
      if (rechecks !== checked) {
        preCreateDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
        continue;
      }
      if (isHistoryBudgetNearLimit(workflowInfo())) {
        if (state.verdict !== 'read-unavailable' || state.reason !== 'history-budget-paused') {
          await transition(event, {phase: 'launching', verdict: 'read-unavailable', reason: 'history-budget-paused'});
        }
        preCreateDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
        if (rechecks === checked) await condition(() => rechecks !== checked);
        continue;
      }
      await condition(() => rechecks !== checked, preCreateDelayMs);
      preCreateDelayMs = rechecks === checked
        ? nextReadUnavailableDelayMs(preCreateDelayMs)
        : INITIAL_READ_UNAVAILABLE_DELAY_MS;
    }
    let nativeOperationId: string | undefined;
    while (found.status === 'pending') {
      nativeOperationId = found.nativeOperationId ?? nativeOperationId;
      await transition('workspace.reconciling', {phase: 'awaiting-worktree-reconciliation', verdict: 'reconcile-required', reason: found.reason});
      const checked = rechecks;
      try { found = await workspaceReads.recoverIssueWorkspace(plan, nativeOperationId); }
      catch { found = {status: 'pending', reason: '暂时无法核对原 Orca 操作'}; }
      if (found.status === 'pending') await condition(() => rechecks !== checked, '30 seconds');
    }
    return {...found.binding, plan};
  }

  async function bindContinuation() {
    for (;;) {
      let owner;
      try { owner = input.target ? {sessionId: slicePublication ? undefined : input.sessionId} : await workspaceReads.bindDeliveryCore(task); }
      catch {
        const checked = rechecks;
        await transition('conversation.unavailable', {phase: 'awaiting-task-conversation', verdict: 'read-unavailable'});
        await condition(() => rechecks !== checked, '30 seconds');
        continue;
      }
      await exclusive(() => persist('delivery.bound', {phase: input.coordinationOnly ? 'coordinating' : 'discovering-candidate',
        verdict: undefined, reason: undefined}, {...continuation, ...owner, mode: owner.sessionId ? 'active' : 'unregistered'}));
      return;
    }
  }

  function backgroundTransition(
    watchScope: CancellationScope,
    kind: string,
    patch: Partial<State>,
    stillCurrent: () => boolean,
    work?: Item,
  ) {
    return CancellationScope.nonCancellable(() =>
      transition(kind, patch, work, () => !watchScope.consideredCancelled && stillCurrent()));
  }

  async function monitorTarget(bound: Task, scope: CancellationScope) {
    try {
      await scope.run(async () => {
        let lastSampled: TargetObservation | undefined;
        let lastStop: string | undefined;
        let beforeStop: Pick<State, 'verdict' | 'reason'> | undefined;
        let errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
        let monitorPaused = false;
        for (;;) {
          const checked = rechecks;
          let sampled: TargetObservation | null;
          try {
            // Join the in-flight Activity before closing the Run. Existing schedules replay with TRY_CANCEL.
            const observer = patched('delivery-core-v2-await-target-cancellation-v1') ? targetMonitor : watches;
            sampled = await observer.watchDeliveryTarget(bound, lastSampled);
            if (scope.consideredCancelled) return; // A final sample can race the cancellation request.
          } catch {
            if (scope.consideredCancelled) return;
            if (patched('delivery-core-v2-monitor-backoff-v1')) {
              if (rechecks !== checked) {
                errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
                continue;
              }
              if (isHistoryBudgetNearLimit(workflowInfo())) {
                const paused = await backgroundTransition(scope, 'candidate.watch-paused',
                  {verdict: 'read-unavailable', reason: 'history-budget-paused'},
                  () => state.phase === 'discovering-candidate' && state.reason !== 'worker-session-stopped' &&
                    (state.verdict !== 'read-unavailable' || state.reason !== 'history-budget-paused'));
                if (scope.consideredCancelled) return;
                if (paused) monitorPaused = true;
                if (rechecks === checked) await condition(() => rechecks !== checked);
                errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
              } else {
                await condition(() => rechecks !== checked, errorDelayMs);
                errorDelayMs = rechecks === checked
                  ? nextReadUnavailableDelayMs(errorDelayMs)
                  : INITIAL_READ_UNAVAILABLE_DELAY_MS;
              }
            } else {
              await sleep('5 seconds');
            }
            continue;
          }
          errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
          if (sampled && 'workerStopped' in sampled) {
            const {workerStopped} = sampled;
            const version = revision;
            const waiting = () => revision === version && (state.phase === 'discovering-candidate' ||
              state.verdict === 'reject-to-author' || (state.stage === 'feedback' && state.verdict === 'pass') ||
              state.reason === 'worker-session-stopped');
            if (workerStopped !== lastStop && waiting()) {
              const work = continuation.sessionId !== bound.input.sessionId
                ? itemFor('candidate', 'worker', version, workerStopped, '交付 Worker 异常停止，未交卷。请核对原工作树和原会话并沿原会话续办。')
                : undefined;
              const prior = monitorPaused ? {verdict: undefined, reason: undefined} : {verdict: state.verdict, reason: state.reason};
              if (await backgroundTransition(scope, 'candidate.worker-stopped',
                {verdict: 'block-for-human', reason: 'worker-session-stopped'}, waiting, work)) {
                lastStop = workerStopped;
                beforeStop ??= prior;
              }
            }
          } else {
            if (beforeStop) {
              await backgroundTransition(scope, 'candidate.worker-resumed', beforeStop,
                () => state.reason === 'worker-session-stopped');
              beforeStop = undefined;
            }
            if (sampled) observeTarget({...sampled, pr: published?.pr ?? null});
          }
          // A stop is only a watch cursor. It can never be selected as a candidate or authorize a write.
          if (sampled || (lastSampled && 'workerStopped' in lastSampled)) lastSampled = sampled ?? undefined;
          if (monitorPaused) {
            monitorPaused = false;
            await backgroundTransition(scope, 'candidate.watch-resumed',
              {verdict: undefined, reason: undefined},
              () => state.phase === 'discovering-candidate' &&
                state.verdict === 'read-unavailable' &&
                state.reason === 'history-budget-paused');
            if (scope.consideredCancelled) return;
          }
          if (!sampled) await sleep('5 seconds');
        }
      });
    } catch (error) {
      if (!isCancellation(error)) throw error;
    }
  }

  async function waitForSliceRepair(target: Candidate) {
    const watchScope = CancellationScope.current();
    let errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
    let repairPaused = false;
    const publishPaused = async () => {
      const paused = await backgroundTransition(watchScope, 'candidate.watch-paused',
        {verdict: 'read-unavailable', reason: 'history-budget-paused'},
        () => state.phase === 'awaiting-repair-candidate' &&
          (state.verdict !== 'read-unavailable' || state.reason !== 'history-budget-paused'));
      if (watchScope.consideredCancelled) await condition(() => false);
      if (paused) repairPaused = true;
    };
    for (;;) {
      const checked = rechecks;
      let sampled: TargetObservation | null;
      let readFailed = false;
      try {
        sampled = await watches.watchDeliveryTarget(undefined, target);
      } catch (error) {
        if (isCancellation(error)) throw error;
        sampled = null;
        readFailed = true;
      }
      if (!readFailed) {
        errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
        if (repairPaused) {
          repairPaused = false;
          await backgroundTransition(watchScope, 'candidate.watch-resumed',
            {verdict: 'wait', reason: undefined},
            () => state.phase === 'awaiting-repair-candidate' &&
              state.verdict === 'read-unavailable' &&
              state.reason === 'history-budget-paused');
          if (watchScope.consideredCancelled) await condition(() => false);
        }
        if (sampled && !('workerStopped' in sampled) && sampled.sha !== target.sha && sampled.reportId) {
          const selected = revision;
          observeTarget({...sampled, pr: target.pr});
          if (selected !== revision) return;
        }
        await sleep('5 seconds');
        continue;
      }
      if (patched('delivery-core-v2-slice-repair-backoff-v1')) {
        if (rechecks !== checked) {
          errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
          continue;
        }
        if (isHistoryBudgetNearLimit(workflowInfo())) {
          if (state.phase === 'awaiting-repair-candidate') {
            await publishPaused();
          } else {
            await condition(() => rechecks !== checked || state.phase === 'awaiting-repair-candidate');
            if (rechecks === checked && state.phase === 'awaiting-repair-candidate') {
              await publishPaused();
            }
          }
          if (rechecks === checked) await condition(() => rechecks !== checked);
          errorDelayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
        } else {
          await condition(() => rechecks !== checked, errorDelayMs);
          errorDelayMs = rechecks === checked
            ? nextReadUnavailableDelayMs(errorDelayMs)
            : INITIAL_READ_UNAVAILABLE_DELAY_MS;
        }
      } else {
        await sleep('5 seconds');
      }
    }
  }

  async function evaluateSliceFeedback(candidate: Candidate, version: number, failure: Outcome) {
    const scope = new CancellationScope();
    const repair = scope.run(() => waitForSliceRepair(candidate)).catch(error => {
      if (!isCancellation(error)) throw error;
    });
    try {
      const feedback = await evaluateStage('feedback', candidate, version, version, {feedback: failure});
      if (revision !== version) return;
      if (feedback?.outcome?.verdict !== 'pass') return await blocked(feedback?.outcome ?? failure);
      await transition('delivery.awaiting-repair', {phase: 'awaiting-repair-candidate', verdict: 'wait'}, null,
        () => revision === version);
      await repair;
    } finally {
      scope.cancel();
      await repair;
    }
  }

  function itemFor(stage: string, gateId: string, round: number, condition: string, next: string): Item {
    const id = deliveryWorkItemId(round, stage, gateId, condition, next);
    return {id, revision: round, next, ready: true};
  }

  function gateChanged(context: GateContext, outcome: Outcome, stillCurrent?: () => boolean) {
    if (state.stage === context.stage && state.gateId === context.gate.id && state.verdict === outcome.verdict &&
        state.reason === outcome.reason && sameCandidate(state.target, context.target)) return Promise.resolve(stillCurrent?.() ?? true);
    const work = outcome.verdict === 'block-for-human' || outcome.verdict === 'reject-to-author'
      ? itemFor(context.stage, context.gate.id, context.round, outcome.verdict, outcome.reason ?? outcome.verdict) : undefined;
    const phase = ['candidate-review', 'merge-review'].includes(context.gate.id) ? 'awaiting-review'
      : context.gate.id === 'publication-readback' ? 'confirming-created-pr' : stagePhase[context.stage] ?? 'evaluating-gates';
    return transition('gate.evaluated', {phase, target: context.target,
      stage: context.stage, gateId: context.gate.id, verdict: outcome.verdict, reason: outcome.reason}, work, stillCurrent);
  }

  async function executeEffect(context: GateContext, version: number, passedReads: Outcome[]) {
    let outcome: Outcome;
    try { outcome = await reads.ensureGateIntent(context); }
    catch (error) { return {verdict: gateFailureVerdict(error, 'read-unavailable')} as Outcome; }
    const operationKey = outcome.operationKey;
    if (!operationKey) return {verdict: 'block-for-human', reason: 'gate-intent-key-missing'} as Outcome;
    if (outcome.verdict === 'wait') {
      if (version !== revision || passedReads.some(evidence => !isGateEvidenceValid(evidence, context.target, Date.now()))) {
        return {verdict: 'read-unavailable', reason: 'gate-evidence-changed'} as Outcome;
      }
      try { outcome = await writes.dispatchGateOnce(context, operationKey); }
      catch (error) { outcome = {verdict: gateFailureVerdict(error, 'reconcile-required'), operationKey}; }
    }
    if (outcome.verdict !== 'reconcile-required') return outcome;
    // Hold the original target/key across drift and across uncertain read receipts.
    // Once the author submits a newer candidate SHA/report, pending feedback for the superseded candidate is obsolete.
    const feedbackSuperseded = () => context.stage === 'feedback' && revision !== version &&
      Boolean(desired && (desired.sha !== context.target.sha || desired.reportId !== context.target.reportId));
    let delayMs = 5_000;
    do {
      if (feedbackSuperseded() && patched('delivery-core-v2-feedback-drift-v1')) {
        return {verdict: 'read-unavailable', reason: 'feedback-superseded-by-new-target', operationKey} as Outcome;
      }
      await gateChanged(context, outcome);
      const checked = rechecks;
      const obsoleteFeedback = concurrentSliceRepair && context.stage === 'feedback' ? new CancellationScope() : undefined;
      if (obsoleteFeedback && feedbackSuperseded()) {
        return {verdict: 'read-unavailable', reason: 'feedback-superseded-by-new-target', operationKey} as Outcome;
      }
      const readOriginal = () => reads.reconcileGateByOriginalKey(context, operationKey);
      try {
        if (obsoleteFeedback) watching = obsoleteFeedback;
        outcome = await (obsoleteFeedback ? obsoleteFeedback.run(readOriginal) : readOriginal());
      } catch (error) {
        outcome = {verdict: gateFailureVerdict(error, 'read-unavailable'), operationKey};
      } finally {
        if (obsoleteFeedback && watching === obsoleteFeedback) watching = undefined;
      }
      if (obsoleteFeedback && feedbackSuperseded()) {
        return {verdict: 'read-unavailable', reason: 'feedback-superseded-by-new-target', operationKey} as Outcome;
      }
      if (outcome.verdict === 'wait') outcome = {verdict: 'reconcile-required', operationKey};
      if (outcome.retryableRead) return outcome;
      if (outcome.verdict === 'read-unavailable' || outcome.verdict === 'reconcile-required') {
        await gateChanged(context, outcome);
        if (feedbackSuperseded() && patched('delivery-core-v2-feedback-drift-v1')) {
          return {verdict: 'read-unavailable', reason: 'feedback-superseded-by-new-target', operationKey} as Outcome;
        }
        if (patched('delivery-core-v2-reconcile-backoff-v1')) {
          const supersedeOnAuthorMove = context.stage === 'feedback' && patched('delivery-core-v2-feedback-drift-v1');
          if (rechecks === checked && !(supersedeOnAuthorMove && feedbackSuperseded())) {
            if (isHistoryBudgetNearLimit(workflowInfo()) && patched('delivery-core-v2-reconcile-history-guard-v1')) {
              await gateChanged(context, {verdict: 'read-unavailable', reason: 'history-budget-paused', operationKey});
              delayMs = INITIAL_READ_UNAVAILABLE_DELAY_MS;
              if (rechecks === checked && !(supersedeOnAuthorMove && feedbackSuperseded())) {
                await condition(() => rechecks !== checked || (supersedeOnAuthorMove && feedbackSuperseded()));
              }
            } else {
              await condition(() => rechecks !== checked || (supersedeOnAuthorMove && feedbackSuperseded()), delayMs);
              delayMs = Math.min(delayMs * 2, 60_000);
            }
          } else {
            delayMs = Math.min(delayMs * 2, 60_000);
          }
        } else await sleep('5 seconds');
      } else return outcome;
    } while (true);
  }

  async function readGate(context: GateContext, prior?: Outcome) {
    const scope = new CancellationScope();
    watching = scope;
    try {
      return normalizeGateOutcome(context.gate,
        await scope.run(() => prior ? watches.watchGate(context, prior) : reads.evaluateGate(context)),
        context.target, Date.now()) as Outcome;
    } catch (error) {
      if (isCancellation(error) && scope.consideredCancelled) {
        if (CancellationScope.current().consideredCancelled) throw error;
        return undefined;
      }
      return {verdict: gateFailureVerdict(error, 'read-unavailable'), reason: 'gate-read-unavailable'} as Outcome;
    } finally {
      if (watching === scope) watching = undefined;
    }
  }

  async function evaluateStage(stage: string, target: Candidate, round: number, version: number, extras: Partial<GateContext> = {}) {
    const common = {instanceId: runId, stage, target, round, manifestDigest: manifest.manifestDigest, task,
      previousPublication: published, ...extras};
    const gates = manifest.entries.filter(gate => gate.timing === stage);
    const effects = new Map<string, Outcome>();
    const retainedEffects = () => effects.size > 0 && patched('delivery-core-v2-confirmed-effects-v1')
      ? {staleEffects: effects} : undefined;
    let watched: {id: string; outcome: Outcome; recheck: number} | undefined;
    let readUnavailableBackoff: {gateId: string; delayMs: number} | undefined;

    async function waitReadUnavailable(context: GateContext, gateId: string, expectedVersion: number, checked: number) {
      if (expectedVersion !== revision || checked !== rechecks) {
        readUnavailableBackoff = undefined;
        return;
      }
      if (isHistoryBudgetNearLimit(workflowInfo())) {
        await gateChanged(context, {verdict: 'read-unavailable', reason: 'history-budget-paused'});
        readUnavailableBackoff = undefined;
        if (expectedVersion === revision && checked === rechecks) {
          await condition(() => expectedVersion !== revision || checked !== rechecks);
        }
        return;
      }
      const delayMs = readUnavailableBackoff?.gateId === gateId
        ? readUnavailableBackoff.delayMs : INITIAL_READ_UNAVAILABLE_DELAY_MS;
      await condition(() => expectedVersion !== revision || checked !== rechecks, delayMs);
      if (expectedVersion === revision && checked === rechecks) {
        readUnavailableBackoff = {gateId, delayMs: nextReadUnavailableDelayMs(delayMs)};
      } else {
        readUnavailableBackoff = undefined;
      }
    }

    while (revision === version) {
      const checked = rechecks;
      try {
        if (evaluateGateAdmission(manifest, target).verdict !== 'pass') throw new Error('invalid-stage-target');
        await reads.validateGateStage(compactTaskEnabled
          ? {instanceId: common.instanceId, stage: common.stage, target: common.target, round: common.round,
              manifestDigest: common.manifestDigest}
          : common);
      } catch {
        await transition('stage.unavailable', {phase: stagePhase[stage] ?? 'evaluating-gates', stage,
          verdict: 'block-for-human', reason: 'gate-stage-admission-failed'},
          itemFor(stage, 'admission', round, 'block-for-human', '核对固定门禁实现'));
        await condition(() => version !== revision || checked !== rechecks);
        continue;
      }
      const outcomes: Record<string, Outcome> = Object.create(null);
      const passedReads: Outcome[] = [];
      let retry = false;
      for (const gate of gates) {
        if (revision !== version) return {staleEffects: effects};
        if (passedReads.some(evidence => !isGateEvidenceValid(evidence, target, Date.now()))) {
          retry = true;
          break;
        }
        const context = {...common, gate, stageOutcomes: {...outcomes}};
        const cached = watched?.id === gate.id ? watched : undefined;
        if (cached) watched = undefined;
        const stillCurrent = cached && (() => revision === version && cached.recheck === rechecks &&
          ((!cached.outcome.evidenceId && ['read-unavailable', 'reconcile-required'].includes(cached.outcome.verdict)) ||
            isGateEvidenceValid(cached.outcome, target, Date.now())));
        const observed = stillCurrent?.() ? cached!.outcome : undefined;
        const outcome = gate.kind === 'readonly'
          ? observed ?? await readGate(context) : effects.get(gate.id) ?? await executeEffect(context, version, passedReads);
        if (!outcome) {
          if (readUnavailableBackoff?.gateId === gate.id) readUnavailableBackoff = undefined;
          retry = true;
          break;
        }
        if (outcome.verdict !== 'read-unavailable' && readUnavailableBackoff?.gateId === gate.id) {
          readUnavailableBackoff = undefined;
        }
        outcomes[gate.id] = outcome;
        if (gate.kind === 'side-effect' && outcome.verdict === 'pass') effects.set(gate.id, outcome);
        const pr = !preparedOnly && stage === 'pre-publish' && gate.id === 'publish-candidate' && gate.kind === 'side-effect'
          ? confirmedPublicationPr(outcome, target) : undefined;
        const publicationRecorded = pr !== undefined && patched('delivery-core-v2-confirmed-effects-v1');
        if (publicationRecorded) {
          recordPublication(target, pr, version);
          if (revision === version) desired = published;
        }
        const finalEffect = !preparedOnly && gate === gates.at(-1) && gate.kind === 'side-effect';
        const merged = finalEffect && stage === 'pre-merge' && gate.id === 'merge-candidate' &&
          confirmedMergeSha(outcome) && patched('delivery-core-v2-confirmed-effects-v1');
        const stageConfirmed = merged || (publicationRecorded && finalEffect);
        if (revision !== version && !stageConfirmed) return {staleEffects: effects};
        if (outcome.verdict !== 'pass') {
          if (reviewRecoveryEnabled && stage === 'pre-publish' && gate.id === 'candidate-review') {
            const currentAttempt = extras.reviewRecovery?.attempt ?? 0;
            const recoverable = currentAttempt < MAX_REVIEW_RECOVERY_RETRIES ? recoverableReviewFailure(outcome) : null;
            if (recoverable) {
              return {outcome, outcomes, reviewRetryNeeded: recoverable, ...retainedEffects()};
            }
          }
          if (!await gateChanged(context, outcome, observed ? stillCurrent : undefined)) {
            retry = true;
            break;
          }
          if (outcome.verdict === 'reject-to-author' || (slicePublication && outcome.verdict === 'block-for-human')) {
            return {outcome, outcomes, ...retainedEffects()};
          }
          if (version !== revision) return retainedEffects();
          if (gate.kind === 'readonly' && (outcome.verdict === 'wait' || outcome.verdict === 'read-unavailable')) {
            const next = await readGate(context, outcome);
            if (revision !== version || checked !== rechecks) {
              readUnavailableBackoff = undefined;
            } else if (next && next.verdict !== 'pass') {
              if (outcome.verdict === 'read-unavailable' && next.verdict === 'read-unavailable' &&
                  patched('delivery-core-v2-read-unavailable-backoff-v1')) {
                if (next.reason !== outcome.reason && !isHistoryBudgetNearLimit(workflowInfo())) {
                  await gateChanged(context, next);
                }
                await waitReadUnavailable(context, gate.id, version, checked);
              } else {
                if (next.verdict !== 'read-unavailable' && readUnavailableBackoff?.gateId === gate.id) {
                  readUnavailableBackoff = undefined;
                }
                // Apply a watch verdict on the next ordered pass. Fresh reads still fence every write.
                if (next.verdict !== outcome.verdict || next.reason !== outcome.reason) watched = {id: gate.id, outcome: next, recheck: checked};
                else if (next.verdict === 'read-unavailable') await condition(() => version !== revision || checked !== rechecks, '5 seconds');
              }
            } else if (next?.verdict === 'pass' && readUnavailableBackoff?.gateId === gate.id) {
              readUnavailableBackoff = undefined;
            }
          } else if (gate.kind === 'side-effect' && outcome.verdict === 'read-unavailable') {
            if (patched('delivery-core-v2-read-unavailable-backoff-v1')) {
              await waitReadUnavailable(context, gate.id, version, checked);
            } else {
              await condition(() => version !== revision || checked !== rechecks, '5 seconds');
            }
          } else await condition(() => version !== revision || checked !== rechecks);
          retry = true;
          break;
        }
        if (state.stage === stage && state.gateId === gate.id && state.verdict !== 'pass') await gateChanged(context, outcome);
        // An irreversible final write has already been fenced by the reads at dispatch.
        if (stageConfirmed) return revision === version ? {outcome, outcomes} : {staleEffects: effects};
        if (gate.kind === 'readonly') passedReads.push(outcome);
        if ((task || slicePublication) && gate.id === 'publication-readback' && !state.publicationConfirmed) {
          await transition('candidate.published', {phase: 'checking-ci', publicationConfirmed: true, verdict: 'wait', reason: undefined});
        }
      }
      if (retry) continue;
      if (version !== revision) {
        const stale = retainedEffects();
        if (stale) return stale;
      }
      const aggregate = evaluateSeparatedGateStage(manifest, outcomes, {...target, stage}, Date.now());
      if (aggregate.verdict === 'pass') return {outcome: {...aggregate, verdict: 'pass' as const}, outcomes};
    }
    return retainedEffects();
  }

  const unsettled = () => continuation.items.some(item => item.claim && !item.result && !item.disposition);

  async function close(phase: string, patch: Partial<State> = {}, grace = true) {
    await exclusive(() => persist('delivery.' + phase, {...patch, phase, verdict: phase === 'merged' || phase === 'closed' ? 'pass' : patch.verdict},
      {...continuation, mode: 'closed', items: continuation.items.filter(item => item.claim || item.result)
        .map(item => ({...item, ready: false}))}));
    if (unsettled()) {
      if (grace) await condition(() => !unsettled(), '30 seconds');
      if (unsettled()) await exclusive(async () => {
        if (!unsettled()) return;
        const openItems = continuation.items.filter(item => item.claim && !item.result && !item.disposition);
        const pending = await durable.sealContinuationFinishes(continuation.sessionId!, openItems);
        for (const {command, evidence, updateId} of pending) {
          const replay = continuationReplay(byUpdateId, byOperation, 'finish', command, updateId);
          if (replay.response) continue;
          const response = finishContinuation(continuation, command, evidence);
          if (response.status !== 'settled') continue;
          const journal = {updateId, commandKey: command.commandKey, response};
          if (continuation.items.find(item => item.id === command.id)?.result) {
            await durable.acknowledgeContinuationFinish(journal);
          } else {
            await persist('continuation.finished', {}, {...continuation, items: continuation.items.map(item =>
              item.id === command.id ? {...item, result: response.result} : item)}, journal);
          }
          const record = {binding: replay.binding, response};
          byUpdateId.set(updateId, record);
          byOperation.set(replay.key, record);
        }
        if (unsettled()) await persist('continuation.closed', {}, {...continuation,
          items: continuation.items.map(item => item.result ? item : {...item, disposition: 'continuation-abandoned'})});
      });
    }
    if (grace) await condition(allHandlersFinished);
    return {...state, continuation};
  }

  function blocked(outcome?: Outcome) {
    return close('reconciliation-required', {verdict: 'block-for-human', reason: outcome?.reason});
  }

  function rejectedGateId(result: {outcome?: Outcome; outcomes?: Record<string, Outcome>} | undefined, fallback: string) {
    if (result?.outcomes) {
      for (const [id, outcome] of Object.entries(result.outcomes)) {
        if (outcome?.verdict === 'reject-to-author') return id;
      }
    }
    return state.gateId ?? fallback;
  }

  function isCandidateReviewRejection(result: {outcome?: Outcome; outcomes?: Record<string, Outcome>} | undefined) {
    return result?.outcome?.verdict === 'reject-to-author' && (
      result.outcome.reason === 'review-findings' ||
      result.outcomes?.['candidate-review']?.verdict === 'reject-to-author'
    );
  }

  function buildCircuitBreakerState(
    result: {outcome?: Outcome; outcomes?: Record<string, Outcome>},
    sha: string,
    roundCount: number,
    maxRounds: number,
  ): ReviewCircuitBreakerState {
    const reviewOutcome = result.outcomes?.['candidate-review'] ?? result.outcome;
    const receipt = reviewOutcome?.receipt && typeof reviewOutcome.receipt === 'object'
      ? reviewOutcome.receipt as Record<string, unknown>
      : null;
    const dispatchReceipt = result.outcomes?.['review-dispatch']?.receipt;
    const dispatchOpId = dispatchReceipt && typeof dispatchReceipt === 'object' &&
      typeof (dispatchReceipt as {operationId?: unknown}).operationId === 'string' &&
      (dispatchReceipt as {operationId: string}).operationId
      ? (dispatchReceipt as {operationId: string}).operationId
      : null;
    const delegationId = (typeof receipt?.delegationId === 'string' && receipt.delegationId ? receipt.delegationId : null) ?? dispatchOpId;
    const compacted = compactReviewFindings(Array.isArray(receipt?.findings) ? receipt.findings : []);
    const totalFindings = typeof receipt?.totalFindings === 'number' && Number.isSafeInteger(receipt.totalFindings) &&
      receipt.totalFindings >= compacted.findings.length
      ? receipt.totalFindings
      : compacted.totalFindings;
    const omittedFindings = typeof receipt?.omittedFindings === 'number' && Number.isSafeInteger(receipt.omittedFindings) &&
      receipt.omittedFindings >= 0
      ? Math.max(receipt.omittedFindings, totalFindings - compacted.findings.length)
      : Math.max(0, totalFindings - compacted.findings.length);
    const advisoryFindings = typeof receipt?.advisoryFindings === 'number' && Number.isSafeInteger(receipt.advisoryFindings) &&
      receipt.advisoryFindings > 0
      ? receipt.advisoryFindings
      : 0;
    const rawSummary = typeof reviewOutcome?.summary === 'string' ? reviewOutcome.summary.trim() : '';
    const summary = rawSummary
      ? boundFeedbackText(rawSummary, DEFAULT_REVIEW_SUMMARY_LIMIT)
      : formatReviewSummary({...compacted, totalFindings, omittedFindings});
    return {
      roundCount,
      maxRounds,
      sha,
      delegationId,
      findings: compacted.findings,
      totalFindings,
      omittedFindings,
      advisoryFindings,
      summary,
      acceptedDecision: null,
    };
  }

  async function sendRejectionFeedback(
    stage: string,
    target: Candidate,
    version: number,
    result: {outcome?: Outcome; outcomes?: Record<string, Outcome>},
  ) {
    const failure = result.outcome!;
    if (!reviewCircuitBreaker) {
      return await evaluateStage('feedback', target, version, version, {feedback: failure});
    }
    const gateId = rejectedGateId(result, stage);
    const currentEntry = buildRepairMemoryEntry({round: version, sha: target.sha, stage, gateId, outcome: failure});
    const previousFailures = [...repairHistory];
    const repeat = analyzeRepairRepeat(previousFailures, currentEntry);
    const feedback = await evaluateStage('feedback', target, version, version, {
      feedback: failure,
      repairHistory: previousFailures,
      repeat,
    });
    repairHistory = appendRepairHistory(repairHistory, currentEntry);
    return feedback;
  }

  const monitorScope = new CancellationScope();
  let monitor: Promise<void> | undefined;
  try {
    if (!desired && input.target) observeTarget(input.target);
    await transition('delivery.registered', {});
    if (!input.target && !input.coordinationOnly) task = await openWorkspace();
    compactTaskEnabled = !!task && patched('delivery-core-v2-compact-activity-task-v1');
    if (compactTaskEnabled) task = compactActivityTask(task) as Task;
    await bindContinuation();

    if (input.coordinationOnly) {
      // New coordination-only registrations use issueCoordination.
      return close('closed');
    }

    if (task) monitor = monitorTarget(task, monitorScope);
    let completed = 0;
    for (;;) {
      await condition(() => !!desired && revision !== completed);
      const target = desired!;
      const version = completed = revision;
      await transition('delivery.target-selected', {target, pr: target.pr, sha: target.sha,
        ...(slicePublication && {attempt: version}),
        reportId: target.reportId, phase: input.target || target.reportId ? 'evaluating-gates' : 'discovering-candidate',
        stage: undefined, gateId: undefined, verdict: undefined, reason: undefined, publicationConfirmed: undefined,
        ...(reviewCircuitBreaker && state.reviewCircuitBreaker && {reviewCircuitBreaker: undefined})}, null);
      if (!input.target && !target.reportId) continue;
      if (preparedOnly) {
        let rejected = false;
        for (const stage of new Set(manifest.entries.map(gate => gate.timing))) {
          const result = await evaluateStage(stage, target, version, version);
          if (result?.outcome?.verdict === 'reject-to-author') rejected = true;
          if (rejected || version !== revision) break;
          await transition('stage.passed', {stage, verdict: 'pass', reason: undefined});
        }
        if (!rejected && version === revision) return await close('closed');
        continue;
      }

      let activeRiskAcceptance: ReviewRiskAcceptance | undefined;
      let activeReviewRecovery: ReviewRecovery | undefined;
      let publish = await evaluateStage('pre-publish', target, version, version);
      if (reviewRecoveryEnabled) {
        while (revision === version && publish?.reviewRetryNeeded &&
            (activeReviewRecovery?.attempt ?? 0) < MAX_REVIEW_RECOVERY_RETRIES) {
          const nextAttempt = (activeReviewRecovery?.attempt ?? 0) + 1;
          activeReviewRecovery = {
            attempt: nextAttempt,
            ...(publish.reviewRetryNeeded.priorDelegationId && {priorDelegationId: publish.reviewRetryNeeded.priorDelegationId}),
            priorFailureSummary: publish.reviewRetryNeeded.summary,
          };
          const entered = await transition('review.retrying', {
            phase: 'awaiting-review',
            target,
            stage: 'pre-publish',
            gateId: 'candidate-review',
            verdict: 'wait',
            reason: 'review-auto-retry',
          }, null, () => revision === version);
          if (!entered) break;
          publish = await evaluateStage('pre-publish', target, version, version, {reviewRecovery: activeReviewRecovery});
        }
      }
      let pr = confirmedPublicationPr(publish?.outcomes?.['publish-candidate'] ??
        publish?.staleEffects?.get('publish-candidate'), target);
      if (pr) recordPublication(target, pr, version);
      if (version !== revision) continue;
      if (slicePublication && (publish?.outcome?.verdict === 'block-for-human' || publish?.outcome?.verdict === 'reject-to-author')) {
        return await blocked(publish.outcome);
      }
      if (reviewCircuitBreaker && isCandidateReviewRejection(publish)) {
        const reviewKey = JSON.stringify([target.sha, target.reportId ?? null]);
        if (reviewKey !== lastCountedReviewKey) {
          reviewRejectionCount++;
          lastCountedReviewKey = reviewKey;
        }
        if (reviewRejectionCount >= maxReviewRounds) {
          const currentEntry = buildRepairMemoryEntry({
            round: version, sha: target.sha, stage: 'pre-publish', gateId: 'candidate-review', outcome: publish!.outcome!,
          });
          repairHistory = appendRepairHistory(repairHistory, currentEntry);
          const breaker = buildCircuitBreakerState(publish!, target.sha, reviewRejectionCount, maxReviewRounds);
          const work = itemFor('pre-publish', 'candidate-review', version, 'review-round-limit-reached',
            `发布前独立审查已连续打回 ${reviewRejectionCount}/${maxReviewRounds} 轮（候选 ${target.sha}），等待维护者决定风险接受放行或退回拆单`);
          const entered = await transition('delivery.review-circuit-broken', {
            phase: 'awaiting-review-risk-decision',
            stage: 'pre-publish',
            gateId: 'candidate-review',
            verdict: 'block-for-human',
            reason: 'review-round-limit-reached',
            reviewCircuitBreaker: breaker,
          }, work, () => revision === version);
          if (!entered) continue;
          await condition(() =>
            (reviewRiskAccepted?.revision === version && reviewRiskAccepted.sha === target.sha) ||
            revision !== version,
          );
          if (revision !== version) continue;
          activeRiskAcceptance = {
            sha: target.sha,
            delegationId: reviewRiskAccepted!.delegationId,
            decisionId: reviewRiskAccepted!.decision.decisionId,
            reason: reviewRiskAccepted!.decision.reason,
          };
          publish = await evaluateStage('pre-publish', target, version, version, {
            reviewRiskAcceptance: activeRiskAcceptance,
            ...(activeReviewRecovery && {reviewRecovery: activeReviewRecovery}),
          });
          pr = confirmedPublicationPr(publish?.outcomes?.['publish-candidate'] ??
            publish?.staleEffects?.get('publish-candidate'), target);
          if (pr) recordPublication(target, pr, version);
          if (version !== revision) continue;
          if (isCandidateReviewRejection(publish)) {
            const checked = rechecks;
            await transition('delivery.review-risk-not-honored', {
              phase: 'awaiting-review-risk-decision',
              stage: 'pre-publish',
              gateId: 'candidate-review',
              verdict: 'block-for-human',
              reason: 'review-risk-acceptance-not-honored',
            }, itemFor('pre-publish', 'candidate-review', version, 'review-risk-acceptance-not-honored', '审查门禁未放行已登记的风险接受决定，请人工核对'),
            () => revision === version);
            await condition(() => revision !== version || rechecks !== checked);
            continue;
          }
        }
      }
      if (publish?.outcome?.verdict === 'reject-to-author') {
        await sendRejectionFeedback('pre-publish', target, version, publish);
        continue;
      }
      if (!published || published.sha !== target.sha) {
        await transition('publication.unconfirmed', {verdict: 'reconcile-required', reason: 'publication-receipt-missing'});
        continue;
      }
      const candidate = desired = {...target, pr: published.pr};
      await transition('candidate.publication-recorded', {target: candidate, pr: candidate.pr, phase: 'confirming-created-pr', verdict: 'wait'}, null);
      const checks = await evaluateStage('candidate', candidate, version, version);
      if (version !== revision) continue;
      if (slicePublication && checks?.outcome?.verdict === 'block-for-human') return await blocked(checks.outcome);
      if (checks?.outcome?.verdict === 'reject-to-author') {
        if (slicePublication && (version !== 1 || input.sliceDelivery?.mode !== 'split' || input.maxRepairs !== 1)) {
          return await blocked(checks.outcome);
        }
        if (concurrentSliceRepair) {
          const blockedResult = await evaluateSliceFeedback(candidate, version, checks.outcome);
          if (blockedResult) return blockedResult;
          continue;
        }
        const feedback = await sendRejectionFeedback('candidate', candidate, version, checks);
        if (slicePublication) {
          if (feedback?.outcome?.verdict !== 'pass') return await blocked(feedback?.outcome ?? checks.outcome);
          await transition('delivery.awaiting-repair', {phase: 'awaiting-repair-candidate', verdict: 'wait'}, null);
          await waitForSliceRepair(candidate);
        }
        continue;
      }

      await transition('delivery.awaiting-approval', {phase: 'awaiting-approval', verdict: 'wait'},
        patched('delivery-core-v2-human-approval-v1') ? null :
          itemFor('approval', 'decision', version, 'awaiting-approval', '请核对固定候选并等待人工合并批准'));
      await condition(() => accepted?.revision === version || revision !== version);
      if (revision !== version) continue;
      const mergeRiskAcceptance = reviewCircuitBreaker && activeRiskAcceptance && activeRiskAcceptance.sha === candidate.sha
        ? activeRiskAcceptance
        : undefined;
      const merge = await evaluateStage('pre-merge', candidate, version, version,
        {approval: accepted!.decision, verification: checks?.outcomes?.['candidate-verification']?.receipt,
          review: publish?.outcomes?.['review-dispatch']?.receipt,
          ...(mergeRiskAcceptance && {reviewRiskAcceptance: mergeRiskAcceptance})});
      const mergeSha = confirmedMergeSha(merge?.outcomes?.['merge-candidate'] ?? merge?.staleEffects?.get('merge-candidate'));
      if (mergeSha) return await close('merged', {target: candidate, mergeSha});
      if (slicePublication && (merge?.outcome?.verdict === 'block-for-human' || merge?.outcome?.verdict === 'reject-to-author')) {
        return await blocked(merge.outcome);
      }
      if (version === revision && merge?.outcome?.verdict === 'reject-to-author') {
        await sendRejectionFeedback('pre-merge', candidate, version, merge);
      }
    }
  } catch (error) {
    const phase = isCancellation(error) ? 'cancelled' : 'failed';
    await CancellationScope.nonCancellable(() => close(phase, {}, false));
    throw error;
  } finally {
    monitorScope.cancel();
    try { await monitor; }
    catch (error) { if (!isCancellation(error)) throw error; }
  }
}
