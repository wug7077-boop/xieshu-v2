import {
  ActivityCancellationType,
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TimeoutFailure,
  allHandlersFinished,
  condition,
  defineQuery,
  defineSignal,
  defineUpdate,
  patched,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import {passedNextAttempt, uncertainWrite, type Inspection, type VerificationIdentity} from './verification.js';

type AutoInput = {
  workflowId: string;
  repository: string;
  issue?: number;
  branch: string;
  baseBranch: string;
  workspaceIdentity: string;
  sessionId?: string;
  candidateSha?: string;
  sliceDelivery?: { mode: 'split' | 'combined' };
  baseSha: string;
  maxRepairs?: number;
  verifyForMerge?: true;
  pathPolicyDigest?: string;
  pathMode?: 'open' | 'strict';
};
type Candidate = { sha: string; reportId: string };
type Review = { sha: string; selectedSha: string; operationId: string | null; required: boolean; enabled: boolean;
  automatic?: true; assigned?: boolean;
  status: 'awaiting-review' | 'completed'; reason: 'disabled' | 'target-mismatch' | 'missing-conclusion' | null };
type CandidateRead = (Candidate & { review?: Review }) | { review: Review } | null;
type PrePublishReview = { head: string; review: Review | null; mailReady?: true };
type PathGate = { sha: string; baseSha: string; version: string; violations: { path: string; rule: string }[] };
type BaseDrift = {
  sha: string;
  baseSha: string;
  remoteBaseSha: string;
  baseBranch: string;
  round: number;
  reason?: string;
  stoppedBy?: string;
};
type BaseSyncRecord = {
  sha: string;
  reportId: string | null;
  baseSha: string;
  remoteBaseSha: string;
  baseBranch: string;
  round: number;
};
type StopBaseSync = { reason?: string; operator?: string };
type PreReviewBaseDriftCheck =
  | { drifted: false; remoteBaseSha?: string }
  | { drifted: true; sha: string; baseSha: string; remoteBaseSha: string; baseBranch: string };
type Feedback = { key: string; sha: string; pr?: number; checkUrl: string | null; summary: string; pathGate?: PathGate; baseDrift?: BaseDrift };
type FeedbackReceipt = { status: 'pending' } | { status: 'confirmed'; messageId: string };
type Repair = { pr: number; previousSha: string };
type PublicationRead = { status: 'pending' | 'confirmed' | 'conflict'; pr: number; head: string | null; remoteHead: string | null; reason?: string };
type PendingPublication = Repair & { sha: string; lastRead?: PublicationRead };
type PublicationTarget = Pick<AutoInput, 'repository' | 'baseBranch' | 'branch'>;
type PreparedPush = { head: string; observedPr?: number | null };
type PublishedCandidate = { pr: number; head: string } | { status: 'created'; pr: number };
type InitialPushRead = PublicationTarget & {
  status: 'pending' | 'confirmed' | 'conflict'; remoteHead: string | null; reason?: string;
};
type InitialPush = PublicationTarget & { sha: string; prCreation: 'not-started' | 'scheduled'; lastRead?: InitialPushRead };
type InitialPublicationRead = PublicationTarget & {
  status: 'pending' | 'confirmed' | 'conflict'; pr: number | null; head: string | null; remoteHead?: string | null; reason?: string;
};
type PendingInitialPublication = PublicationTarget & { sha: string; observedPr?: number; createdPr?: number; lastRead?: InitialPublicationRead };
type Approval = { repository: string; pr: number; sha: string; decisionId: string };
type MergeRead = {
  status: 'pending' | 'confirmed' | 'conflict'; repository: string; baseBranch: string;
  pr: number; head: string | null; mergeSha: string | null; reason?: string;
};
type PendingMerge = Approval & { baseBranch: string; lastRead?: MergeRead };
type ApprovedCheck = Approval & {
  status: 'pending' | 'failed' | 'stale'; observedHead: string | null; checkUrl: string | null;
};
type State = {
  phase: string; sha: string | null; pr: number | null; checkUrl: string | null;
  attempt: number; feedback: string | null; mergeSha: string | null;
  pathGate?: PathGate;
  baseDrift?: BaseDrift;
  baseSyncHistory?: BaseSyncRecord[];
  publication?: PendingPublication;
  initialPush?: InitialPush;
  initialPublication?: PendingInitialPublication;
  merge?: PendingMerge;
  approvedCheck?: ApprovedCheck;
  verification?: { stage: 'candidate' | 'premerge'; status: Inspection['status']; identity?: VerificationIdentity;
    checkUrl: string | null; summary?: string; expectedAttempt?: number };
  review?: Review;
  reportId?: string;
};

const query = defineQuery<State>('state');
const continuationEvidence = defineQuery('continuationEvidence');
const recheckIssueReview = defineSignal('recheckIssueReview');
const approve = defineUpdate<{ mergeSha: string }, [Approval]>('approve');
const reconcileFeedback = defineUpdate<FeedbackReceipt, [string]>('reconcileFeedback');
const reconcilePublication = defineUpdate<PublicationRead | InitialPublicationRead | InitialPushRead, [string]>('reconcilePublication');
const reconcileMerge = defineUpdate<MergeRead, [string]>('reconcileMerge');
const stopBaseSync = defineUpdate<{ stopped: true; phase: string; sha: string | null; reportId: string | null }, [StopBaseSync?]>('stopBaseSync');
const readActivities = proxyActivities<{
  readCandidate(input: AutoInput, previousSha: string): Promise<CandidateRead>;
  inspectCandidate(input: AutoInput, pr: number, sha: string): Promise<Inspection>;
  inspectVerificationRerun(input: AutoInput, pr: number, sha: string, verification: VerificationIdentity): Promise<Inspection>;
  readIssueReview(input: AutoInput, sha: string): Promise<Review | null>;
  readPrePublishReview(input: AutoInput, sha: string): Promise<PrePublishReview>;
  checkPreReviewBaseDrift(input: AutoInput, sha: string): Promise<PreReviewBaseDriftCheck>;
  reconcileFeedback(input: AutoInput, feedback: Feedback): Promise<FeedbackReceipt>;
  reconcileInitialPush(input: AutoInput, sha: string): Promise<InitialPushRead>;
  confirmCreatedPublication(input: AutoInput, sha: string, pr: number): Promise<InitialPublicationRead>;
  reconcileInitialPublication(input: AutoInput, sha: string): Promise<InitialPublicationRead>;
  reconcilePublication(input: AutoInput, sha: string, repair: Repair): Promise<PublicationRead>;
  reconcileMerge(input: AutoInput, approval: Approval): Promise<MergeRead>;
}>({
  // Inherit the workflow's unique queue. Schedule-to-start timeout is
  // non-retryable, so the workflow reissues safe reads after a bounded wait.
  scheduleToStartTimeout: '10 seconds', startToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 1 },
});
const writeActivities = proxyActivities<{
  pushInitialCandidate(input: AutoInput, sha: string): Promise<PreparedPush>;
  publishCandidate(input: AutoInput, sha: string, repair?: Repair, prepared?: PreparedPush & { recordCreatedPr?: true }): Promise<PublishedCandidate>;
  sendFeedback(input: AutoInput, feedback: Feedback): Promise<{ messageId: string }>;
  requestVerificationRerun(input: AutoInput, approval: Approval, pr: number, sha: string, verification: VerificationIdentity): Promise<unknown>;
  mergeCandidate(input: AutoInput & { approval: Approval; verification?: VerificationIdentity }, pr: number, sha: string): Promise<{ mergeSha: string }>;
}>({
  // Inherit the workflow's unique queue. Without a schedule-to-start timeout,
  // writes stay queued while a worker is temporarily offline.
  startToCloseTimeout: '2 minutes',
  // A timed-out write has an unknown outcome. Never let Temporal replay it automatically.
  retry: { maximumAttempts: 1 },
});
const reviewActivities = proxyActivities<{
  advanceIssueReview(input: AutoInput, candidate: Candidate & { diffBaseSha?: string }): Promise<unknown>;
}>({ startToCloseTimeout: '4 minutes', retry: { maximumAttempts: 1 } });
// 空闲等待在带心跳的观察 Activity 内进行。未变化的一段时间只增加一组历史事件，
// 不随轮询次数增长。调度与心跳超时都不可重试，由 Workflow 重新发起观察。
const watchActivities = proxyActivities<{
  watchCandidate(input: AutoInput, previousSha: string, prior: CandidateRead): Promise<boolean>;
  watchCandidateCheck(input: AutoInput, pr: number, sha: string, prior: Inspection): Promise<boolean>;
  watchVerificationRerun(input: AutoInput, pr: number, sha: string, verification: VerificationIdentity, prior: Inspection): Promise<boolean>;
  watchIssueReview(input: AutoInput, sha: string, prior: Review | null): Promise<boolean>;
  watchPrePublishReview(input: AutoInput, sha: string, prior: PrePublishReview): Promise<boolean>;
}>({
  scheduleToStartTimeout: '10 seconds', startToCloseTimeout: '12 minutes', heartbeatTimeout: '25 seconds',
  // Handler 接手后 Workflow 立即继续，不等观察 Activity 回执：取消可能落在尚未开始的
  // Activity 上，等它会一直挡住后续操作。观察只做读取，遗留的一次观察段不影响结论。
  cancellationType: ActivityCancellationType.TRY_CANCEL,
  retry: { maximumAttempts: 1 },
});
const CANDIDATE_POLL = '5 seconds';
const CI_POLL = '10 seconds';
const WATCH_RETRY = '1 minute';
// 写入前读取受阻时的退避：十秒起每次翻倍。暂时失败在这三次重试里吸收；
// 三次仍读不到就按原路径返回待核对，由原工单的只读核对待办办理。
const READ_RETRY_SECONDS = [10, 20, 40];
const SHA = /^[0-9a-f]{40}$/i;
const REVIEW_PENDING = 'IssueReviewPendingBeforeMerge';

async function recoverableRead<T>(read: () => Promise<T>, poll: Parameters<typeof sleep>[0]): Promise<T> {
  for (;;) {
    try {
      return await read();
    } catch {
      // A read error, including a non-retryable schedule-to-start timeout,
      // does not make this candidate terminal. Reissue it after a bounded wait.
      await sleep(poll);
    }
  }
}

/** 写入前的远端读取没有完成，远端尚无写入，可以沿原工单重试。 */
function readUnavailable(error: unknown): boolean {
  return error instanceof ActivityFailure && error.cause instanceof ApplicationFailure &&
    error.cause.type === 'InitialReadUnavailable';
}

function blockedPaths(error: unknown, input: AutoInput, sha: string): PathGate | undefined {
  if (!input.pathPolicyDigest || !(error instanceof ActivityFailure) ||
      !(error.cause instanceof ApplicationFailure) || error.cause.type !== 'SensitivePathsBlocked') return;
  const details = error.cause.details?.[0] as PathGate | undefined;
  if (details?.sha === sha && SHA.test(details.baseSha) && /^[a-f0-9]{64}$/.test(details.version) &&
      Array.isArray(details.violations) && details.violations.length &&
      details.violations.every(entry => typeof entry?.path === 'string' && typeof entry.rule === 'string')) return details;
}

function baseBranchDiverged(error: unknown, input: AutoInput, sha: string): Omit<BaseDrift, 'round'> | undefined {
  if (input.issue === undefined || input.sliceDelivery || !(error instanceof ActivityFailure) ||
      !(error.cause instanceof ApplicationFailure) || error.cause.type !== 'BaseBranchDiverged') return;
  const details = error.cause.details?.[0] as { sha?: string; baseSha?: string; remoteBaseSha?: string; baseBranch?: string } | undefined;
  if (details?.sha === sha && SHA.test(details.baseSha ?? '') && SHA.test(details.remoteBaseSha ?? '') &&
      details.baseBranch === input.baseBranch) {
    return { sha, baseSha: details.baseSha!, remoteBaseSha: details.remoteBaseSha!, baseBranch: details.baseBranch };
  }
}

function feedbackTargetUnavailable(error: unknown): boolean {
  return error instanceof ActivityFailure && error.cause instanceof ApplicationFailure &&
    error.cause.type === 'FeedbackTargetUnavailable';
}

function validInput(x: AutoInput): boolean {
  return !!x && [x.workflowId, x.repository, x.branch, x.baseBranch, x.workspaceIdentity].every(v => typeof v === 'string' && !!v.trim()) &&
    ((typeof x.sessionId === 'string' && !!x.sessionId.trim()) ||
      (x.sessionId === undefined && x.sliceDelivery?.mode === 'combined' && x.maxRepairs === 0 &&
        typeof x.candidateSha === 'string' && SHA.test(x.candidateSha))) &&
    typeof x.baseSha === 'string' && SHA.test(x.baseSha) &&
    (x.maxRepairs === undefined || (Number.isInteger(x.maxRepairs) && x.maxRepairs >= 0 && x.maxRepairs <= 5));
}
function safeUrl(value?: string | null): string | null {
  if (!value) return null;
  try { const u = new URL(value); u.username = ''; u.password = ''; return u.toString(); } catch { return null; }
}

/** Automatic candidate discovery and bounded repair loop. Existing singlePrWorkflow remains unchanged. */
export async function autoSinglePr(input: AutoInput): Promise<State> {
  if (!validInput(input)) throw new Error('Invalid autoSinglePr input');
  const maxRepairs = input.maxRepairs ?? 1;
  const state: State = { phase: 'discovering-candidate', sha: null, pr: null, checkUrl: null, attempt: 0, feedback: null, mergeSha: null };
  let previousSha = input.baseSha;
  let currentReport: string | null = null;
  let pendingReviewCandidate: Candidate | null = null;
  let continuationCheck: Inspection['status'] | null = null;
  const blockedCandidates = new Set<string>();
  let approvalUsed = false;
  let baseSyncStopped = false;
  let publishedReviewWaiting = false;
  let pendingFeedback: Feedback | undefined;
  let readback: Promise<FeedbackReceipt> | undefined;
  let publicationRead: Promise<PublicationRead | InitialPublicationRead | InitialPushRead> | undefined;
  let mergeRead: Promise<MergeRead> | undefined;
  let watching: CancellationScope | undefined;

  /** 等待观察 Activity 报告变化；一段时间内没有变化、Handler 接手或观察失败时返回 false。 */
  async function idleWatch(watch: () => Promise<boolean>): Promise<boolean> {
    const scope = new CancellationScope();
    watching = scope;
    let changed = false;
    let retry = false;
    try {
      changed = (await scope.run(watch)) === true;
    } catch (error) {
      // 心跳超时说明原 Worker 已失联一段时间，立即换一个 Worker 重新观察；
      // 其余失败（含一直没有 Worker 接单的调度超时）隔一段时间再发起。
      retry = !(error instanceof ActivityFailure && error.cause instanceof TimeoutFailure &&
        error.cause.timeoutType === 'HEARTBEAT');
    } finally {
      if (watching === scope) watching = undefined;
    }
    // A lost Worker or an observation that never started is reissued after a bounded wait.
    if (retry && !scope.consideredCancelled) await sleep(WATCH_RETRY);
    return changed;
  }
  const wake = () => { watching?.cancel(); };

  setHandler(continuationEvidence, () => pendingReviewCandidate
    ? { phase: state.phase, sha: pendingReviewCandidate.sha, pr: null, reportId: pendingReviewCandidate.reportId, check: null }
    : { phase: state.phase, sha: state.sha, pr: state.pr, reportId: currentReport,
        check: continuationCheck, checkUrl: state.checkUrl, blockedSha: state.pathGate?.sha });

  function newCandidate(observed: CandidateRead): Candidate | null {
    const candidate = observed && 'reportId' in observed ? observed : null;
    if (!candidate || !SHA.test(candidate.sha) || candidate.sha.toLowerCase() === previousSha.toLowerCase() ||
        !candidate.reportId || candidate.reportId === currentReport || blockedCandidates.has(candidate.sha)) return null;
    return candidate;
  }

  function tracksPublishedReview() {
    return input.issue !== undefined && !input.sliceDelivery && patched('published-issue-review-v1');
  }

  async function refreshPublishedReview(phase: string): Promise<Review | null> {
    if (!tracksPublishedReview()) return null;
    const review = await recoverableRead(() => readActivities.readIssueReview(input, state.sha!), CANDIDATE_POLL);
    // The approval handler may have taken over while the idle poll was in flight.
    if (state.phase !== phase) return null;
    if (review) state.review = review;
    else delete state.review;
    return review;
  }

  function waitForPublishedReview() {
    publishedReviewWaiting = true;
    state.phase = 'awaiting-review';
  }

  function rediscoverCandidate() {
    pendingReviewCandidate = null;
    delete state.review;
    state.phase = state.sha === null ? 'discovering-candidate'
      : state.pr === null && state.baseDrift ? 'awaiting-base-sync' : 'awaiting-repair-candidate';
  }

  async function checkPreReviewDrift(sha: string): Promise<PreReviewBaseDriftCheck | null> {
    try {
      return await readActivities.checkPreReviewBaseDrift(input, sha);
    } catch {
      return null;
    }
  }

  async function enterBaseDriftSync(
    candidate: Candidate,
    drifted: Omit<BaseDrift, 'round'>,
    { revertAttempt }: { revertAttempt: boolean },
  ): Promise<boolean> {
    currentReport = candidate.reportId;
    state.sha = candidate.sha;
    pendingReviewCandidate = null;
    delete state.review;
    delete state.pathGate;
    state.feedback = null;
    state.checkUrl = null;
    const round = (state.baseSyncHistory?.length ?? 0) + 1;
    const record: BaseDrift = { ...drifted, round, reason: 'base-diverged' };
    state.baseDrift = record;
    state.baseSyncHistory = [...(state.baseSyncHistory ?? []), {
      sha: drifted.sha, reportId: currentReport, baseSha: drifted.baseSha,
      remoteBaseSha: drifted.remoteBaseSha, baseBranch: drifted.baseBranch, round,
    }];
    blockedCandidates.add(drifted.sha);
    const feedback: Feedback = {
      key: `${input.workflowId}:${drifted.sha}:base-drift:${drifted.remoteBaseSha}`,
      sha: drifted.sha, checkUrl: null, baseDrift: record,
      summary: `首次推送前目标分支 ${drifted.baseBranch} 已前移至 ${drifted.remoteBaseSha}（远端零写入）。请在当前工作树同步最新目标分支、处理冲突并重新验证后回报新的完整 SHA。`,
    };
    if (!await deliverFeedback(feedback, { failOnUnavailableTarget: true })) {
      state.baseDrift = { ...record, reason: 'feedback-target-unavailable' };
      return false;
    }
    delete state.initialPush;
    if (revertAttempt) state.attempt -= 1;
    state.phase = 'awaiting-base-sync';
    return true;
  }

  async function advanceReview({sha, reportId}: Candidate, preReviewRemoteBase?: string): Promise<'returned' | 'candidate-changed' | 'retry'> {
    const syncedBase = preReviewRemoteBase ?? state.baseDrift?.remoteBaseSha;
    const payload: Candidate & { diffBaseSha?: string } =
      syncedBase && SHA.test(syncedBase) && syncedBase.toLowerCase() !== input.baseSha.toLowerCase() && patched('review-synced-base-v1')
        ? {sha, reportId, diffBaseSha: syncedBase}
        : {sha, reportId};
    try {
      const result = await reviewActivities.advanceIssueReview(input, payload);
      return result && typeof result === 'object' && 'status' in result && result.status === 'candidate-changed'
        ? 'candidate-changed' : 'returned';
    } catch {
      // The intake Run reconciles retries against the original SHA and delegation key.
      await sleep(CANDIDATE_POLL);
      return 'retry';
    }
  }

  setHandler(recheckIssueReview, () => {
    // A resumed pre-patch Run may still be waiting on the unbounded approval condition.
    if (state.phase === 'awaiting-approval' && tracksPublishedReview()) { wake(); state.phase = 'checking-ci'; }
  });

  async function waitForApprovedCi(decision: Approval, check: Inspection): Promise<void> {
    if (!patched('approved-ci-wait-v1')) throw new Error('Final CI readback no longer passes for the approved SHA');
    const { repository, pr, sha, decisionId } = decision;
    const status = check.head === sha && (check.status === 'pending' || check.status === 'failed')
      ? check.status : 'stale';
    state.checkUrl = safeUrl(check.checkUrl);
    state.approvedCheck = { repository, pr, sha, decisionId, status, observedHead: check.head, checkUrl: state.checkUrl };
    if (status !== 'pending') throw new Error('Final CI or PR head no longer matches the approved candidate');
    state.phase = 'rechecking-for-merge';
    if (!patched('approved-ci-watch-v1')) await sleep(CI_POLL);
    else await idleWatch(() => watchActivities.watchCandidateCheck(input, pr, sha, check));
  }

  function recordVerification(stage: 'candidate' | 'premerge', check: Inspection, identity?: VerificationIdentity) {
    state.checkUrl = safeUrl(check.checkUrl) ?? state.checkUrl;
    state.verification = { stage, status: check.status, identity: check.verification ?? identity,
      ...(stage === 'premerge' && identity && {expectedAttempt: identity.attempt + 1}),
      checkUrl: state.checkUrl, summary: check.summary };
  }

  async function verifiedMerge(decision: Approval): Promise<{ mergeSha: string }> {
    const { pr, sha } = decision;
    const baseline = state.verification?.identity;
    if (!baseline || baseline.repository !== decision.repository || baseline.pr !== pr || baseline.headSha !== sha) {
      throw new Error('原候选验证回执与批准不符');
    }
    const reviewBeforeRerun = await refreshPublishedReview('rechecking-for-merge');
    if (reviewBeforeRerun?.status === 'awaiting-review') {
      throw ApplicationFailure.nonRetryable('当前候选仍待独立审查', REVIEW_PENDING, reviewBeforeRerun);
    }
    recordVerification('premerge', {status: 'pending', head: sha, summary: '已批准，等待新的完整验证'}, baseline);
    try {
      await writeActivities.requestVerificationRerun(input, decision, pr, sha, baseline);
    } catch (error) {
      if (!uncertainWrite(error, 'VerificationRerunUncertain')) {
        recordVerification('premerge', {status: 'failed', head: sha, summary: '重测请求未获准，请核对批准、版本及 Actions 写权限'}, baseline);
        throw error;
      }
      // The request may already have reached GitHub. Observe only this run's next attempt.
      state.verification!.summary = '重测请求回执待核对，正在回读同一运行';
    }
    for (;;) {
      const check = await recoverableRead(() => readActivities.inspectVerificationRerun(input, pr, sha, baseline), CI_POLL);
      recordVerification('premerge', check, baseline);
      if (check.head === sha && check.status === 'pending') {
        await idleWatch(() => watchActivities.watchVerificationRerun(input, pr, sha, baseline, check));
        continue;
      }
      if (!passedNextAttempt(check, baseline)) {
        if (check.status !== 'failed') recordVerification('premerge', {...check, status: 'stale'}, baseline);
        throw new Error(check.summary ?? '合并前重测未取得匹配的通过回执');
      }
      const review = await refreshPublishedReview('rechecking-for-merge');
      if (review?.status === 'awaiting-review') {
        throw ApplicationFailure.nonRetryable('当前候选仍待独立审查', REVIEW_PENDING, review);
      }
      state.phase = 'merging';
      try {
        return await writeActivities.mergeCandidate({...input, approval: decision, verification: baseline}, pr, sha);
      } catch (error) {
        if (error instanceof ActivityFailure && error.cause instanceof ApplicationFailure &&
            error.cause.type === 'MergeVerificationChangedBeforeWrite') {
          const check = error.cause.details[0] as Inspection;
          recordVerification('premerge', {...check, summary: error.cause.message}, baseline);
          throw error;
        }
        if (!(error instanceof ActivityFailure && error.cause instanceof ApplicationFailure &&
              error.cause.type === 'MergeCheckPendingBeforeWrite')) throw error;
        state.phase = 'rechecking-for-merge';
        await sleep(CI_POLL);
      }
    }
  }

  async function mergeApproved(decision: Approval): Promise<{ mergeSha: string }> {
    if (input.verifyForMerge) return verifiedMerge(decision);
    const { pr, sha } = decision;
    for (;;) {
      const check = await recoverableRead(() => readActivities.inspectCandidate(input, pr, sha), CI_POLL);
      state.checkUrl = safeUrl(check.checkUrl);
      const review = await refreshPublishedReview('rechecking-for-merge');
      if (review?.status === 'awaiting-review') {
        throw ApplicationFailure.nonRetryable('当前候选仍待独立审查', REVIEW_PENDING, review);
      }
      if (check.status !== 'passed' || check.head !== sha) {
        await waitForApprovedCi(decision, check);
        continue;
      }
      delete state.approvedCheck;
      state.phase = 'merging';
      try {
        return await writeActivities.mergeCandidate({ ...input, approval: decision }, pr, sha);
      } catch (error) {
        // Only the adapter can attest that its last CI read stopped it before the PUT.
        if (!(error instanceof ActivityFailure && error.cause instanceof ApplicationFailure &&
              error.cause.type === 'MergeCheckPendingBeforeWrite')) throw error;
        await waitForApprovedCi(decision, { status: 'pending', head: sha });
      }
    }
  }

  function requirePendingMerge(sha: string): PendingMerge {
    if (state.phase !== 'awaiting-merge-reconciliation' || !state.merge ||
        typeof sha !== 'string' || !SHA.test(sha) || state.merge.sha.toLowerCase() !== sha.toLowerCase()) {
      throw ApplicationFailure.nonRetryable('No pending merge for this approved SHA', 'InvalidMergeReconciliation');
    }
    return state.merge;
  }

  async function checkMerge(merge: PendingMerge): Promise<MergeRead> {
    const { repository, baseBranch, pr, sha, decisionId } = merge;
    const binding = { repository, baseBranch, pr };
    let result: MergeRead;
    try {
      result = await readActivities.reconcileMerge(input, { repository, pr, sha, decisionId });
      if ((result?.repository != null && result.repository !== repository) ||
          (result?.baseBranch != null && result.baseBranch !== baseBranch) ||
          (result?.pr != null && result.pr !== pr) || (result?.head != null && result.head !== sha)) {
        result = { ...binding, status: 'conflict', head: result.head, mergeSha: null, reason: 'receipt-binding' };
      } else if (!result || !result.repository || !result.baseBranch || !result.pr ||
          !['confirmed', 'pending', 'conflict'].includes(result.status) ||
          (result.status === 'confirmed' && (result.head !== sha || !SHA.test(result.mergeSha ?? '')))) {
        result = { ...binding, status: 'pending', head: result?.head ?? null, mergeSha: null, reason: 'receipt-incomplete' };
      }
    } catch {
      result = { ...binding, status: 'pending', head: null, mergeSha: null, reason: 'read-unavailable' };
    }
    merge.lastRead = result;
    if (result.status === 'confirmed') {
      state.mergeSha = result.mergeSha;
      state.phase = 'merged';
    } else if (result.status === 'conflict') {
      state.phase = 'reconciliation-required';
    }
    return result;
  }

  function requirePendingPublication(sha: string): InitialPush | PendingInitialPublication | PendingPublication {
    const publication = state.phase === 'awaiting-initial-push-reconciliation' ? state.initialPush :
      state.phase === 'awaiting-initial-publication-reconciliation' ? state.initialPublication :
      state.phase === 'awaiting-publication-reconciliation' ? state.publication : undefined;
    if (!publication || typeof sha !== 'string' || !SHA.test(sha) || publication.sha.toLowerCase() !== sha.toLowerCase()) {
      throw ApplicationFailure.nonRetryable('No pending publication for this candidate', 'InvalidPublicationReconciliation');
    }
    return publication;
  }

  async function checkInitialPush(push: InitialPush): Promise<InitialPushRead> {
    const { repository, branch, baseBranch, sha } = push;
    const binding = { repository, branch, baseBranch };
    let result: InitialPushRead;
    try {
      result = await readActivities.reconcileInitialPush(input, sha);
      if ((result?.repository != null && result.repository !== repository) ||
          (result?.branch != null && result.branch !== branch) ||
          (result?.baseBranch != null && result.baseBranch !== baseBranch) ||
          (result?.remoteHead != null && SHA.test(result.remoteHead) && result.remoteHead !== sha)) {
        result = { ...binding, status: 'conflict', remoteHead: result.remoteHead, reason: result.reason ?? 'receipt-binding' };
      } else if (!result || !result.repository || !result.branch || !result.baseBranch ||
          !['confirmed', 'pending', 'conflict'].includes(result.status) ||
          (result.status === 'confirmed' && result.remoteHead !== sha)) {
        result = { ...binding, status: 'pending', remoteHead: result?.remoteHead ?? null, reason: 'receipt-incomplete' };
      }
    } catch {
      result = { ...binding, status: 'pending', remoteHead: null, reason: 'read-unavailable' };
    }
    push.lastRead = result;
    if (result.status === 'confirmed') state.phase = 'creating-initial-pr';
    if (result.status === 'conflict') state.phase = 'reconciliation-required';
    return result;
  }

  async function prepareInitialPublication(sha: string): Promise<PreparedPush | undefined> {
    const { repository, branch, baseBranch } = input;
    const push: InitialPush = { repository, branch, baseBranch, sha, prCreation: 'not-started' };
    state.initialPush = push;
    state.phase = 'pushing-initial-candidate';
    for (let failures = 0; ; failures += 1) {
      try {
        const prepared = await writeActivities.pushInitialCandidate(input, sha);
        if (prepared.head !== sha || (prepared.observedPr != null &&
            (!Number.isSafeInteger(prepared.observedPr) || prepared.observedPr < 1))) {
          throw new Error('Push receipt does not match the initial candidate');
        }
        return prepared;
      } catch (error) {
        if (blockedPaths(error, input, sha)) throw error;
        if (baseBranchDiverged(error, input, sha) && patched('initial-base-drift-recovery-v1')) throw error;
        if (readUnavailable(error) && failures < READ_RETRY_SECONDS.length) {
          // 远端尚无写入：留在原工单里退避后重试，读取恢复后继续，候选仍只发布一次。
          state.phase = 'awaiting-remote-read';
          await sleep(READ_RETRY_SECONDS[failures] * 1000);
          state.phase = 'pushing-initial-candidate';
          continue;
        }
        if (!uncertainWrite(error, 'InitialPushUncertain')) {
          // 退避用尽仍读不到时远端尚无写入，按原路径返回待核对；候选报告保留，原工单按只读核对待办续办。
          state.phase = 'reconciliation-required';
          return;
        }
        state.phase = 'awaiting-initial-push-reconciliation';
        await condition(() => state.phase !== 'awaiting-initial-push-reconciliation');
        if (push.lastRead?.status === 'confirmed') return { head: sha };
        return;
      }
    }
  }

  async function checkInitialPublication(publication: PendingInitialPublication): Promise<InitialPublicationRead> {
    const { repository, branch, baseBranch, sha } = publication;
    const binding = { repository, branch, baseBranch };
    let result: InitialPublicationRead;
    try {
      result = publication.createdPr === undefined
        ? await readActivities.reconcileInitialPublication(input, sha)
        : await readActivities.confirmCreatedPublication(input, sha, publication.createdPr);
      if ((publication.observedPr !== undefined && result?.pr != null && result.pr !== publication.observedPr) ||
          (result?.repository != null && result.repository !== repository) ||
          (result?.baseBranch != null && result.baseBranch !== baseBranch) ||
          (result?.branch != null && result.branch !== branch) ||
          (result?.head != null && SHA.test(result.head) && result.head !== sha) ||
          (result?.remoteHead != null && SHA.test(result.remoteHead) && result.remoteHead !== sha)) {
        const reason = result.status === 'conflict' && result.reason ? result.reason : 'receipt-binding';
        result = { ...binding, status: 'conflict', pr: result.pr, head: result.head, remoteHead: result.remoteHead, reason };
      } else if (!result || !result.repository || !result.branch || !result.baseBranch ||
          !['confirmed', 'pending', 'conflict'].includes(result.status) ||
          (result.status === 'confirmed' && (!Number.isSafeInteger(result.pr) || (result.pr ?? 0) < 1 || result.head !== sha ||
            ((publication.createdPr !== undefined || patched('initial-publication-remote-head-v1')) && result.remoteHead !== sha)))) {
        result = { ...binding, status: 'pending', pr: publication.createdPr ?? null, head: null, reason: 'receipt-incomplete' };
      }
    } catch {
      result = { ...binding, status: 'pending', pr: publication.createdPr ?? null, head: null, reason: 'read-unavailable' };
    }
    if (result.status !== 'conflict' && result.pr !== null && Number.isSafeInteger(result.pr) && result.pr > 0) {
      publication.observedPr = result.pr;
    }
    publication.lastRead = result;
    if (result.status === 'confirmed') {
      state.pr = result.pr;
      state.phase = 'checking-ci';
    } else if (result.status === 'conflict') {
      state.phase = 'reconciliation-required';
    }
    return result;
  }

  async function resolveInitialPublication(sha: string, receipt: { observedPr?: number; createdPr?: number }): Promise<boolean> {
    const { repository, baseBranch, branch } = input;
    const publication: PendingInitialPublication = { repository, baseBranch, branch, sha, ...receipt };
    state.initialPublication = publication;
    if (receipt.createdPr !== undefined) {
      // The creation Activity has completed in history. Every read now targets its number.
      state.phase = 'confirming-created-pr';
      const first = await checkInitialPublication(publication);
      if (first.status !== 'pending') return first.status === 'confirmed';
    }
    state.phase = 'awaiting-initial-publication-reconciliation';
    await condition(() => state.phase !== 'awaiting-initial-publication-reconciliation');
    return publication.lastRead?.status === 'confirmed';
  }

  async function checkPublication(publication: PendingPublication): Promise<PublicationRead> {
    const { pr, previousSha, sha } = publication;
    let result: PublicationRead;
    try {
      result = await readActivities.reconcilePublication(input, sha, { pr, previousSha });
      if (result?.pr !== pr || !['pending', 'confirmed', 'conflict'].includes(result.status) ||
          (result.status === 'confirmed' && (result.head !== sha || result.remoteHead !== sha))) {
        result = { status: 'conflict', pr, head: null, remoteHead: null, reason: 'Invalid publication readback' };
      }
    } catch {
      result = { status: 'pending', pr, head: null, remoteHead: null, reason: 'Publication readback unavailable' };
    }
    publication.lastRead = result;
    if (result.status === 'confirmed') state.phase = 'checking-ci';
    if (result.status === 'conflict') state.phase = 'reconciliation-required';
    return result;
  }

  function requirePendingFeedback(sha: string): Feedback {
    if (state.phase !== 'awaiting-feedback-reconciliation' || state.feedback !== null ||
        !pendingFeedback || typeof sha !== 'string' ||
        !SHA.test(sha) || sha.toLowerCase() !== pendingFeedback.sha.toLowerCase()) {
      throw ApplicationFailure.nonRetryable('No pending feedback for this candidate', 'InvalidFeedbackReconciliation');
    }
    return pendingFeedback;
  }

  async function checkReceipt(feedback: Feedback): Promise<FeedbackReceipt> {
    try {
      const result = await readActivities.reconcileFeedback(input, feedback);
      if (result?.status === 'confirmed' && typeof result.messageId === 'string' && result.messageId.trim()) {
        state.feedback = result.messageId;
        return { status: 'confirmed', messageId: result.messageId };
      }
    } catch {
      // Unavailable evidence leaves the original send pending for another explicit check.
    }
    return { status: 'pending' };
  }

  async function deliverFeedback(feedback: Feedback, { failOnUnavailableTarget = false } = {}): Promise<boolean> {
    state.phase = 'sending-feedback';
    try {
      const sent = await writeActivities.sendFeedback(input, feedback);
      state.feedback = sent.messageId;
    } catch (error) {
      if (failOnUnavailableTarget && feedbackTargetUnavailable(error) && patched('feedback-target-unavailable-v1')) {
        state.phase = 'reconciliation-required';
        return false;
      }
      if (!patched('feedback-reconciliation-v1')) {
        state.phase = 'reconciliation-required';
        return false;
      }
      pendingFeedback = feedback;
      state.phase = 'awaiting-feedback-reconciliation';
      await condition(() => state.feedback !== null);
      pendingFeedback = undefined;
    }
    return true;
  }

  setHandler(query, () => ({ ...state }));
  setHandler(stopBaseSync, (request?: StopBaseSync) => {
    baseSyncStopped = true;
    wake();
    if (state.baseDrift) {
      state.baseDrift = {
        ...state.baseDrift,
        reason: request?.reason?.trim() || 'operator-stopped',
        ...(request?.operator?.trim() && { stoppedBy: request.operator.trim() }),
      };
    }
    state.phase = 'reconciliation-required';
    return { stopped: true as const, phase: state.phase, sha: state.sha, reportId: currentReport };
  }, {
    validator: () => {
      if (state.phase !== 'awaiting-base-sync' || baseSyncStopped) {
        throw ApplicationFailure.nonRetryable('当前不在等待主线同步阶段，无法停止等待', 'InvalidStopBaseSync');
      }
    },
  });
  setHandler(reconcileMerge, sha => {
    const pending = requirePendingMerge(sha);
    mergeRead ??= checkMerge(pending).finally(() => { mergeRead = undefined; });
    return mergeRead;
  }, { validator: requirePendingMerge });
  setHandler(reconcileFeedback, sha => {
    const feedback = requirePendingFeedback(sha);
    // Concurrent checks of the same intent share one Activity and one result.
    readback ??= checkReceipt(feedback).finally(() => { readback = undefined; });
    return readback;
  }, { validator: requirePendingFeedback });
  setHandler(reconcilePublication, sha => {
    const publication = requirePendingPublication(sha);
    publicationRead ??= ('prCreation' in publication ? checkInitialPush(publication) :
      'previousSha' in publication ? checkPublication(publication) : checkInitialPublication(publication))
      .finally(() => { publicationRead = undefined; });
    return publicationRead;
  }, { validator: requirePendingPublication });
  setHandler(approve, async decision => {
    approvalUsed = true;
    wake();
    state.phase = 'rechecking-for-merge';
    try {
      const result = await mergeApproved(decision);
      state.mergeSha = result.mergeSha;
      state.phase = 'merged';
      return { mergeSha: result.mergeSha };
    } catch (error) {
      const cause = error instanceof ActivityFailure ? error.cause : error;
      if (cause instanceof ApplicationFailure && cause.type === REVIEW_PENDING) {
        const review = cause.details?.[0] as Review;
        approvalUsed = false;
        delete state.approvedCheck;
        state.review = review;
        waitForPublishedReview();
        throw ApplicationFailure.nonRetryable('当前候选仍待独立审查，请完成后重新办理批准', REVIEW_PENDING, review);
      }
      if (patched('merge-receipt-reconciliation-v1')) {
        if (state.phase === 'merging' && uncertainWrite(error, 'MergeReceiptUncertain')) {
          const { repository, pr, sha, decisionId } = decision;
          state.merge = { repository, pr, sha, decisionId, baseBranch: input.baseBranch };
          state.phase = 'awaiting-merge-reconciliation';
          // Keep the accepted Update open; only a readback of this intent can finish it.
          await condition(() => state.phase !== 'awaiting-merge-reconciliation');
          if (state.mergeSha) return { mergeSha: state.mergeSha };
        }
        state.phase = 'reconciliation-required';
        throw ApplicationFailure.nonRetryable('Merge or final check requires operator review', 'MergeRequiresReview');
      }
      state.phase = 'reconciliation-required';
      throw new Error('Merge outcome or final readback requires reconciliation; no automatic merge retry');
    }
  }, { validator: decision => {
    if (state.phase !== 'awaiting-approval' || approvalUsed || !state.sha || !state.pr || !decision ||
      decision.repository !== input.repository || decision.pr !== state.pr || decision.sha !== state.sha ||
      typeof decision.decisionId !== 'string' || !decision.decisionId.trim()) {
      throw ApplicationFailure.nonRetryable('Approval does not exactly match the current candidate', 'InvalidApproval');
    }
  }});

  while (state.phase !== 'merged' && state.phase !== 'reconciliation-required' && state.phase !== 'repair-budget-exhausted') {
    if (state.phase === 'awaiting-review' && publishedReviewWaiting) {
      const review = await refreshPublishedReview('awaiting-review');
      if (review?.status === 'awaiting-review') {
        // Histories written before the observation Activity existed keep their original poll.
        if (!patched('candidate-watch-v1')) await sleep(CANDIDATE_POLL);
        else await idleWatch(() => watchActivities.watchIssueReview(input, state.sha!, review));
        continue;
      }
      publishedReviewWaiting = false;
      state.phase = 'checking-ci';
    }
    if (state.phase === 'discovering-candidate' || state.phase === 'awaiting-repair-candidate' ||
        state.phase === 'awaiting-base-sync' || state.phase === 'awaiting-review') {
      let observed: CandidateRead;
      if (state.phase === 'awaiting-review' && pendingReviewCandidate && patched('pre-publish-review-read-v1')) {
        const locked = pendingReviewCandidate;
        const snapshot = await recoverableRead(() => readActivities.readPrePublishReview(input, locked.sha), CANDIDATE_POLL);
        if (snapshot.head !== locked.sha) {
          rediscoverCandidate();
          continue;
        }
        const {review} = snapshot;
        if (review?.status === 'completed' && review.sha === locked.sha && review.selectedSha === locked.sha) {
          observed = {...locked, review};
        } else {
          if (review?.status === 'awaiting-review') {
            state.review = review;
            if (review.automatic && review.enabled && (!review.assigned || snapshot.mailReady)) {
              let preReviewRemoteBase: string | undefined;
              if (!review.assigned && state.pr === null && input.issue !== undefined && !input.sliceDelivery &&
                  patched('pre-review-base-drift-check-v1')) {
                const driftCheck = await checkPreReviewDrift(locked.sha);
                if (driftCheck?.drifted && driftCheck.sha === locked.sha && SHA.test(driftCheck.baseSha) &&
                    SHA.test(driftCheck.remoteBaseSha) && driftCheck.baseBranch === input.baseBranch) {
                  if (!await enterBaseDriftSync(locked, {
                    sha: driftCheck.sha, baseSha: driftCheck.baseSha,
                    remoteBaseSha: driftCheck.remoteBaseSha, baseBranch: driftCheck.baseBranch,
                  }, { revertAttempt: false })) break;
                  continue;
                }
                if (driftCheck && !driftCheck.drifted && driftCheck.remoteBaseSha && SHA.test(driftCheck.remoteBaseSha)) {
                  preReviewRemoteBase = driftCheck.remoteBaseSha;
                }
              }
              const outcome = await advanceReview(locked, preReviewRemoteBase);
              if (outcome === 'retry') continue;
              // Histories that already observed this result retain their next watch command.
              if (outcome === 'candidate-changed' && patched('pre-publish-review-candidate-changed-v1')) {
                rediscoverCandidate();
                continue;
              }
            }
          }
          await idleWatch(() => watchActivities.watchPrePublishReview(input, locked.sha, snapshot));
          continue;
        }
      } else {
        observed = await recoverableRead(() => readActivities.readCandidate(input, previousSha), CANDIDATE_POLL);
      }
      if (baseSyncStopped || state.phase === 'reconciliation-required') break;
      const candidate = newCandidate(observed);
      // Older Activity results carry only a candidate (or null), so their histories follow the original path.
      const reviewRead = observed && 'review' in observed ? observed : null;
      if (reviewRead && (candidate || state.phase !== 'awaiting-base-sync')) {
        state.review = reviewRead.review;
        if (reviewRead.review.status === 'awaiting-review') {
          pendingReviewCandidate = candidate;
          state.phase = 'awaiting-review';
          // Old histories keep their original candidate discovery and watching commands.
          if (candidate && patched('pre-publish-review-read-v1')) continue;
          if (candidate && reviewRead.review.automatic && reviewRead.review.enabled && patched('auto-dispatch-issue-review-v1') &&
              await advanceReview(candidate) === 'retry') continue;
          if (!patched('candidate-watch-v1')) await sleep(CANDIDATE_POLL);
          else await idleWatch(() => watchActivities.watchCandidate(input, previousSha, observed));
          continue;
        }
      }
      pendingReviewCandidate = null;
      if (state.phase === 'awaiting-review') {
        state.phase = state.sha === null ? 'discovering-candidate'
          : state.pr === null && state.baseDrift ? 'awaiting-base-sync' : 'awaiting-repair-candidate';
      }
      if (!candidate) {
        if (!patched('candidate-watch-v1')) await sleep(CANDIDATE_POLL);
        else await idleWatch(() => watchActivities.watchCandidate(input, previousSha, observed));
        continue;
      }
      currentReport = candidate.reportId;
      continuationCheck = null;
      state.sha = candidate.sha;
      state.attempt += 1;
      delete state.verification;
      state.feedback = null;
      state.checkUrl = null;
      state.phase = 'publishing';
      delete state.pathGate;
      const originalPr = state.pr !== null && patched('publish-repair-bound-pr-v1') ? state.pr : null;
      let prepared: PreparedPush | undefined;
      try {
        if (state.pr === null && patched('initial-push-before-create-v1')) {
          prepared = await prepareInitialPublication(candidate.sha);
          if (!prepared) break;
          // Only this workflow continuation schedules the create Activity. A timed-out
          // create can only take the PR readback path, even if no PR is visible yet.
          state.phase = 'creating-initial-pr';
          state.initialPush!.prCreation = 'scheduled';
        }
        const recordCreatedPr = prepared !== undefined && patched('persist-created-pr-before-read-v1');
        const published = prepared
          ? await writeActivities.publishCandidate(input, candidate.sha, undefined, recordCreatedPr ? { ...prepared, recordCreatedPr: true } : prepared)
          : originalPr !== null
            ? await writeActivities.publishCandidate(input, candidate.sha, { pr: originalPr, previousSha })
            : await writeActivities.publishCandidate(input, candidate.sha);
        const boundPr = originalPr ?? prepared?.observedPr;
        if (boundPr != null && published.pr !== boundPr) throw new Error('Publication returned a different PR');
        if (!Number.isSafeInteger(published.pr) || published.pr < 1) throw new Error('Invalid publication PR number');
        if ('status' in published) {
          if (!recordCreatedPr || published.status !== 'created' || boundPr != null) throw new Error('Unexpected PR creation receipt');
          if (!await resolveInitialPublication(candidate.sha, { createdPr: published.pr, observedPr: published.pr })) break;
        } else {
          if (published.head !== candidate.sha) throw new Error('Published head did not match candidate');
          state.pr = published.pr;
          state.phase = 'checking-ci';
        }
      } catch (error) {
        const blocked = blockedPaths(error, input, candidate.sha);
        if (blocked) {
          state.pathGate = blocked;
          blockedCandidates.add(blocked.sha);
          const feedback: Feedback = {
            key: `${input.workflowId}:${blocked.sha}:path-policy`,
            sha: blocked.sha, ...(state.pr !== null && {pr: state.pr}), checkUrl: null, pathGate: blocked,
            summary: prepared
              ? '候选已推送，但建 PR 前路径门禁拒绝创建。请联系操作员核对远端分支，再处理敏感路径。'
              : '发布前路径门禁已阻断该候选。请从本次待发布的提交历史移除列出的敏感路径变更，重新提交并回报新的完整 SHA。',
          };
          if (!await deliverFeedback(feedback)) break;
          if (prepared) { state.phase = 'reconciliation-required'; break; }
          delete state.initialPush;
          state.attempt -= 1;
          state.phase = 'awaiting-repair-candidate';
          continue;
        }
        const drifted = !prepared && state.pr === null ? baseBranchDiverged(error, input, candidate.sha) : undefined;
        if (drifted && patched('initial-base-drift-recovery-v1')) {
          if (!await enterBaseDriftSync(candidate, drifted, { revertAttempt: true })) break;
          continue;
        }
        if (state.pr === null && uncertainWrite(error, 'InitialPublicationUncertain') && patched('initial-publication-reconciliation-v1')) {
          const receipt = prepared?.observedPr ? { observedPr: prepared.observedPr } : {};
          if (!await resolveInitialPublication(candidate.sha, receipt)) break;
        } else if (originalPr !== null && uncertainWrite(error, 'RepairPublicationUncertain') && patched('repair-publication-reconciliation-v1')) {
          state.publication = { pr: originalPr, previousSha, sha: candidate.sha };
          state.phase = 'awaiting-publication-reconciliation';
          await condition(() => state.phase !== 'awaiting-publication-reconciliation');
          if (state.publication.lastRead?.status !== 'confirmed') break;
          delete state.publication;
        } else {
          state.phase = 'reconciliation-required';
          break;
        }
      }
    }
    if (state.phase === 'checking-ci') {
      const check = await recoverableRead(() => readActivities.inspectCandidate(input, state.pr!, state.sha!), CI_POLL);
      state.checkUrl = safeUrl(check.checkUrl);
      if (input.verifyForMerge) {
        recordVerification('candidate', check);
        if (check.status === 'passed' && (!check.verification || check.verification.headSha !== state.sha ||
            check.verification.repository !== input.repository || check.verification.pr !== state.pr)) {
          recordVerification('candidate', {...check, status: 'stale', summary: '缺少与当前候选匹配的验证回执'});
          state.phase = 'reconciliation-required';
          break;
        }
      }
      if (check.head !== state.sha || check.status === 'stale') { state.phase = 'reconciliation-required'; break; }
      if (!['pending', 'failed', 'passed'].includes(check.status)) { state.phase = 'reconciliation-required'; break; }
      continuationCheck = check.status;
      if ((await refreshPublishedReview('checking-ci'))?.status === 'awaiting-review') {
        waitForPublishedReview();
        continue;
      }
      if (check.status === 'pending') {
        if (!patched('ci-watch-v1')) await sleep(CI_POLL);
        else await idleWatch(() => watchActivities.watchCandidateCheck(input, state.pr!, state.sha!, check));
        continue;
      }
      if (check.status === 'passed') { state.phase = 'awaiting-approval'; continue; }
      if (state.attempt > maxRepairs) { state.phase = 'repair-budget-exhausted'; break; }
      const feedback: Feedback = {
        key: `${input.workflowId}:${state.sha}:${state.checkUrl ?? 'no-check-url'}`,
        sha: state.sha!, pr: state.pr!, checkUrl: state.checkUrl,
        summary: check.summary || `CI failed for ${state.sha}`,
      };
      if (!await deliverFeedback(feedback)) break;
      previousSha = feedback.sha;
      state.phase = 'awaiting-repair-candidate';
    }
    if (state.phase === 'awaiting-approval' && tracksPublishedReview()) {
      if (patched('approval-watch-v1')) {
        // The approval and recheck handlers cancel this observation when they take over.
        if (await idleWatch(() => watchActivities.watchIssueReview(input, state.sha!, state.review ?? null)) &&
            state.phase === 'awaiting-approval' &&
            (await refreshPublishedReview('awaiting-approval'))?.status === 'awaiting-review') {
          waitForPublishedReview();
        }
        continue;
      }
      if (!await condition(() => state.phase !== 'awaiting-approval', CANDIDATE_POLL) &&
          (await refreshPublishedReview('awaiting-approval'))?.status === 'awaiting-review') {
        waitForPublishedReview();
      }
      continue;
    }
    if (state.phase === 'awaiting-approval' || state.phase === 'rechecking-for-merge' ||
        state.phase === 'merging' || state.phase === 'awaiting-merge-reconciliation') {
      await condition(() => state.phase === 'merged' || state.phase === 'reconciliation-required' ||
        publishedReviewWaiting || state.phase === 'checking-ci');
    }
  }
  // An approval Update owns the merge work. Do not return while it is still in
  // flight, even if it already changed the visible phase to a terminal state.
  await condition(allHandlersFinished);
  if (state.phase === 'reconciliation-required' && state.pr === null && currentReport &&
      (state.initialPush?.prCreation === 'not-started' || Boolean(state.baseDrift)) &&
      patched('retain-terminal-candidate-report-v1')) {
    return { ...state, reportId: currentReport };
  }
  return { ...state };
}
