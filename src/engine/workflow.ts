import {
  ApplicationFailure,
  CancellationScope,
  allHandlersFinished,
  condition,
  defineQuery,
  defineSignal,
  defineUpdate,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import {passedNextAttempt, uncertainWrite, type Inspection, type VerificationIdentity} from './verification.js';

export type StartInput = {
  repository: string;
  branch: string;
  baseBranch: string;
  workspaceIdentity: string;
  verifyForMerge?: true;
  workflowId: string;
};

type CandidateEvent = { id: 'H1' | 'H2'; sha: string };
type CiEvent = { id: string; sha: string };
type Approval = { repository: string; pr: unknown; sha: string; decisionId: string };


export type PilotState = {
  phase: string;
  repository: string;
  workflowId: string;
  candidateId: string | null;
  sha: string | null;
  pr: unknown | null;
  ci: Inspection['status'] | null;
  checkUrl: string | null;
  acceptedCandidates: number;
  acceptedCiEvents: number;
  duplicateEvents: number;
  ignoredEvents: number;
  inspections: number;
  pollCount: number;
  mergeSha: string | null;
  verification?: {stage: 'candidate' | 'premerge'; status: Inspection['status']; identity?: VerificationIdentity; summary?: string};
  failedActivity: string | null;
  reconciliationRequired: boolean;
};

const candidateSignal = defineSignal<[CandidateEvent]>('candidate');
const ciSignal = defineSignal<[CiEvent]>('ci');
const approveUpdate = defineUpdate<{ mergeSha: string }, [Approval]>('approve');
const stateQuery = defineQuery<PilotState>('state');

const activities = proxyActivities<{
  publishCandidate(input: StartInput, sha: string): Promise<{ pr: unknown; head: string }>;
  inspectCandidate(input: StartInput, pr: unknown, sha: string): Promise<Inspection>;
  mergeCandidate(input: StartInput & { approval: Approval }, pr: unknown, sha: string): Promise<{ mergeSha: string }>;
}>({
  startToCloseTimeout: '2 minutes',
  retry: { initialInterval: '1 second', backoffCoefficient: 2, maximumInterval: '10 seconds', maximumAttempts: 3 },
});

const verifiedActivities = proxyActivities<{
  requestVerificationRerun(input: StartInput, approval: Approval, pr: unknown, sha: string, baseline: VerificationIdentity): Promise<unknown>;
  inspectVerificationRerun(input: StartInput, pr: unknown, sha: string, baseline: VerificationIdentity): Promise<Inspection>;
  mergeCandidate(input: StartInput & {approval: Approval; verification: VerificationIdentity}, pr: unknown, sha: string): Promise<{mergeSha: string}>;
}>({startToCloseTimeout: '2 minutes', retry: {maximumAttempts: 1}});

const POLL_INTERVAL = '30 seconds';
const MAX_TIMER_POLLS = 5;

function validSha(sha: unknown): sha is string {
  return typeof sha === 'string' && /^[0-9a-f]{7,64}$/i.test(sha);
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function safeCheckUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

export async function singlePrWorkflow(input: StartInput): Promise<PilotState> {
  if (!input || !input.repository || !input.branch || !input.baseBranch || !input.workspaceIdentity || !input.workflowId) {
    throw new Error('Invalid workflow start input');
  }

  const state: PilotState = {
    phase: 'awaiting-h1', repository: input.repository, workflowId: input.workflowId,
    candidateId: null, sha: null, pr: null, ci: null, checkUrl: null,
    acceptedCandidates: 0, acceptedCiEvents: 0, duplicateEvents: 0, ignoredEvents: 0,
    inspections: 0, pollCount: 0, mergeSha: null, failedActivity: null, reconciliationRequired: false,
  };
  const candidates: CandidateEvent[] = [];
  const ciEvents: CiEvent[] = [];
  const seenCandidates = new Set<string>();
  const seenCi = new Set<string>();
  let activeMergeScope: CancellationScope | undefined;
  let approvalClaimed = false;
  let approvalInvalidated = false;

  setHandler(stateQuery, () => ({ ...state }));
  setHandler(candidateSignal, (event) => {
    if (!event || (event.id !== 'H1' && event.id !== 'H2') || !validSha(event.sha)) {
      state.ignoredEvents += 1;
      return;
    }
    const key = `${event.id}:${event.sha.toLowerCase()}`;
    if (seenCandidates.has(key)) {
      state.duplicateEvents += 1;
      return;
    }
    seenCandidates.add(key);
    if (state.candidateId && state.sha && event.sha.toLowerCase() !== state.sha.toLowerCase()) {
      approvalInvalidated = true;
      approvalClaimed = false;
      activeMergeScope?.cancel();
      if (state.phase === 'awaiting-approval' || state.phase === 'merging') {
        state.phase = 'reconciling';
        state.reconciliationRequired = true;
      }
    }
    candidates.push({ id: event.id, sha: event.sha });
    state.acceptedCandidates += 1;
  });
  setHandler(ciSignal, (event) => {
    if (!event || typeof event.id !== 'string' || !event.id || !validSha(event.sha)) {
      state.ignoredEvents += 1;
      return;
    }
    const key = `${event.id}:${event.sha.toLowerCase()}`;
    if (seenCi.has(key)) {
      state.duplicateEvents += 1;
      return;
    }
    seenCi.add(key);
    if (state.sha && event.sha.toLowerCase() !== state.sha.toLowerCase()) {
      state.ignoredEvents += 1;
      return;
    }
    ciEvents.push(event);
    state.acceptedCiEvents += 1;
  });

  setHandler(approveUpdate, async (approval) => {
    approvalClaimed = true;
    state.phase = 'merging';
    state.failedActivity = null;
    try {
      const result = await CancellationScope.cancellable(async () => {
        activeMergeScope = CancellationScope.current();
        if (!input.verifyForMerge) return activities.mergeCandidate({ ...input, approval }, state.pr, state.sha!);
        const baseline = state.verification?.identity;
        if (!baseline || baseline.headSha !== approval.sha || baseline.pr !== approval.pr ||
            baseline.repository !== approval.repository) throw new Error('缺少当前候选的验证证据');
        state.verification = {stage: 'premerge', status: 'pending', identity: baseline};
        try {
          await verifiedActivities.requestVerificationRerun(input, approval, baseline.pr, approval.sha, baseline);
        } catch (error) {
          if (!uncertainWrite(error, 'VerificationRerunUncertain')) throw error;
          state.verification.summary = '等待同一重测请求的回执';
        }
        for (;;) {
          const check = await verifiedActivities.inspectVerificationRerun(input, baseline.pr, approval.sha, baseline);
          state.verification = {stage: 'premerge', status: check.status, identity: check.verification ?? baseline, summary: check.summary};
          if (check.checkUrl) state.checkUrl = safeCheckUrl(check.checkUrl);
          if (check.status === 'pending' && check.head === approval.sha) { await sleep(POLL_INTERVAL); continue; }
          if (!passedNextAttempt(check, baseline) || approvalInvalidated) throw new Error('合并前重测未通过');
          return verifiedActivities.mergeCandidate({...input, approval, verification: baseline}, baseline.pr, approval.sha);
        }
      });
      if (approvalInvalidated || state.sha !== approval.sha || state.phase !== 'merging') {
        state.reconciliationRequired = true;
        state.phase = 'reconciling';
        throw new Error('Candidate changed during merge');
      }
      state.mergeSha = result.mergeSha;
      state.phase = 'merged';
      return { mergeSha: result.mergeSha };
    } catch (error) {
      if (state.phase === 'merging') {
        state.phase = 'reconciliation-required';
        state.reconciliationRequired = true;
        state.failedActivity = 'mergeCandidate';
      }
      throw new Error(error instanceof Error && error.message === 'Candidate changed during merge'
        ? 'Candidate changed during merge; reconciliation required'
        : 'Merge failed; reconciliation required');
    } finally {
      activeMergeScope = undefined;
    }
  }, {
    validator: (approval) => {
      if (state.phase !== 'awaiting-approval' || approvalClaimed || approvalInvalidated || !state.pr || !state.sha ||
        !approval || approval.repository !== input.repository || canonical(approval.pr) !== canonical(state.pr) ||
        approval.sha !== state.sha || typeof approval.decisionId !== 'string' || !approval.decisionId.trim()) {
        throw ApplicationFailure.nonRetryable('Approval does not match an awaiting candidate', 'InvalidApproval');
      }
    },
  });

  let publicationBlocked = false;
  for (const expectedId of ['H1', 'H2'] as const) {
    state.phase = expectedId === 'H1' ? 'awaiting-h1' : 'awaiting-h2';
    await condition(() => candidates.some((candidate) => candidate.id === expectedId));
    const candidateIndex = candidates.findIndex((candidate) => candidate.id === expectedId);
    const candidate = candidates.splice(candidateIndex, 1)[0]!;
    state.candidateId = candidate.id;
    state.sha = candidate.sha;
    state.ci = null;
    delete state.verification;
    state.checkUrl = null;
    state.pollCount = 0;
    state.reconciliationRequired = false;
    approvalInvalidated = false;
    try {
      state.phase = `publishing-${expectedId.toLowerCase()}`;
      const published = await activities.publishCandidate(input, candidate.sha);
      state.pr = published.pr;
      state.sha = published.head || candidate.sha;
      state.phase = `checking-${expectedId.toLowerCase()}`;
    } catch (error) {
      state.phase = 'reconciliation-required';
      state.failedActivity = 'publishCandidate';
      state.reconciliationRequired = true;
      state.ignoredEvents += ciEvents.length;
      ciEvents.length = 0;
      publicationBlocked = true;
      break;
    }

    let terminal = false;
    let timerPolls = 0;
    let firstInspection = true;
    while (!terminal) {
      let signalIndex = ciEvents.findIndex((event) => event.sha.toLowerCase() === state.sha!.toLowerCase());
      if (!firstInspection && signalIndex >= 0) {
        ciEvents.splice(signalIndex, 1);
        timerPolls = 0;
        state.pollCount = 0;
        state.reconciliationRequired = false;
        state.failedActivity = null;
      } else if (!firstInspection && (state.reconciliationRequired || timerPolls >= MAX_TIMER_POLLS)) {
        state.phase = 'reconciliation-required';
        state.reconciliationRequired = true;
        await condition(() => ciEvents.some((event) => event.sha.toLowerCase() === state.sha!.toLowerCase()));
        signalIndex = ciEvents.findIndex((event) => event.sha.toLowerCase() === state.sha!.toLowerCase());
        if (signalIndex >= 0) ciEvents.splice(signalIndex, 1);
        timerPolls = 0;
        state.pollCount = 0;
        state.reconciliationRequired = false;
        state.failedActivity = null;
      } else if (!firstInspection) {
        await Promise.race([
          condition(() => ciEvents.some((event) => event.sha.toLowerCase() === state.sha!.toLowerCase())),
          sleep(POLL_INTERVAL),
        ]);
        signalIndex = ciEvents.findIndex((event) => event.sha.toLowerCase() === state.sha!.toLowerCase());
        if (signalIndex >= 0) {
          ciEvents.splice(signalIndex, 1);
          timerPolls = 0;
          state.pollCount = 0;
        } else {
          timerPolls += 1;
          state.pollCount = timerPolls;
        }
      }
      firstInspection = false;
      try {
        const verdict = await activities.inspectCandidate(input, state.pr, state.sha!);
        state.inspections += 1;
        if (input.verifyForMerge) {
          state.verification = {stage: 'candidate', status: verdict.status, identity: verdict.verification, summary: verdict.summary};
          if (verdict.status === 'passed' && (!verdict.verification || verdict.verification.headSha !== state.sha ||
              verdict.verification.repository !== input.repository || verdict.verification.pr !== state.pr)) {
            state.verification.status = 'stale';
            state.phase = 'reconciliation-required';
            state.reconciliationRequired = true;
            terminal = true;
            break;
          }
        }
        state.ci = verdict.status;
        state.checkUrl = safeCheckUrl(verdict.checkUrl);
        if (verdict.head && verdict.head.toLowerCase() !== state.sha!.toLowerCase()) {
          state.sha = verdict.head;
          state.phase = 'reconciling';
          state.reconciliationRequired = true;
          terminal = true;
          break;
        }
        if (verdict.status === 'passed') {
          terminal = true;
          if (expectedId === 'H2') state.phase = 'awaiting-approval';
          else state.phase = 'h1-passed-awaiting-h2';
        } else if (verdict.status === 'failed') {
          terminal = true;
          state.phase = expectedId === 'H1' ? 'waiting-for-worker-repair' : 'repair-budget-exhausted';
        } else if (verdict.status === 'stale') {
          terminal = true;
          state.phase = 'reconciliation-required';
          state.reconciliationRequired = true;
        }
      } catch (error) {
        state.phase = 'reconciliation-required';
        state.failedActivity = 'inspectCandidate';
        state.reconciliationRequired = true;
      }
    }
    if (expectedId === 'H1' && (state.ci !== 'failed' || state.reconciliationRequired)) break;
    if (expectedId === 'H2' && state.phase !== 'awaiting-approval') {
      // H2 is the final bounded candidate in this pilot. Keep its observed failure/reconciliation visible.
      continue;
    }
  }

  if (!publicationBlocked && state.phase === 'awaiting-approval') {
    await condition(() => state.phase === 'merged' || state.phase === 'reconciliation-required' || state.phase === 'reconciling');
  }
  await condition(allHandlersFinished);
  return { ...state };
}
