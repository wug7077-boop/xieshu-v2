// Read-only projections for issue delivery tracking and trusted local mainline checkouts.
// Never expose credentials, absolute paths, raw prompts, or private session handles.
import {join} from 'node:path';
import {atomicFile,readSmallJson} from './files.mjs';

const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value) && !/^0+$/.test(value);
const id = value => typeof value === 'string' && /^[\w][\w.-]{0,511}$/.test(value);
const repoId = value => typeof value === 'string' && value.split('/').length === 2 &&
  value.split('/').every(s => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(s)) && !value.startsWith('local/');
const branchName = value => typeof value === 'string' && value.length > 0 && value.length <= 255 &&
  !value.startsWith('-') && !value.endsWith('.') && !value.includes('..') &&
  !value.includes('@{') && !/[\u0000-\u0020\u007f~^:?*\[\\]/u.test(value) &&
  value.split('/').every(s => s && !s.startsWith('.') && !s.endsWith('.lock'));
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = (value, max = 240) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
const check = ok => { if (!ok) throw new Error('开发任务或本地检出投影格式无效'); };

export const workLimit = 300;
export const checkoutLimit = 200;
const workMaxBytes = 512 * 1024;
const checkoutMaxBytes = 256 * 1024;

const states = ['queued', 'running', 'waiting', 'cancelling', 'completed', 'failed', 'cancelled'];
const flowTypes = ['single-pr-delivery', 'parent-multi-agent', 'deploy-verify', 'clarification'];
const steps = [
  'approve_investigation', 'join_investigation', 'run_investigation', 'close_topic',
  'opening', 'coding', 'reviewing', 'publishing', 'checking_ci', 'awaiting_approval', 'rechecking', 'merging',
  'plan', 'fork_children', 'join_children', 'aggregate',
  'planning', 'forking', 'joining', 'summarizing',
  'deploy_staging', 'verify_staging', 'approve_prod', 'deploy_prod', 'verify_prod', 'rollback_staging', 'rollback_prod',
];
const waitKinds = ['approval', 'review_risk', 'user_input'];
const mergeStates = ['none', 'merged', 'unverified'];
const linkStatuses = ['verified', 'unverified'];
const checkoutRoles = ['mainline-checkout', 'task-worktree', 'other-branch', 'unavailable', 'unknown'];
const syncStatuses = ['synced', 'ahead', 'behind', 'diverged', 'unknown'];

function sanitizeLabel(value, max = 240) {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > max ? cleaned.slice(0, max - 1) + '…' : cleaned;
}

function idList(rows, max = 64) {
  if (rows == null) return [];
  check(Array.isArray(rows) && rows.length <= max);
  const seen = new Set();
  const out = [];
  for (const item of rows) {
    check(id(item));
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function normalizeScope(value) {
  if (value == null) return null;
  check(value && typeof value === 'object' && !Array.isArray(value));
  const findingIds = idList(value.findingIds, 64);
  const caseIds = idList(value.caseIds, 128);
  const behaviorIds = idList(value.behaviorIds, 128);
  const componentIds = idList(value.componentIds, 64);
  const sourceRunId = value.sourceRunId ?? null;
  const baseSha = value.baseSha ?? null;
  check(sourceRunId === null || id(sourceRunId));
  check(baseSha === null || sha(baseSha));
  check(value.truncated == null || typeof value.truncated === 'boolean');
  if (!value.truncated && !findingIds.length && !caseIds.length && !behaviorIds.length && !componentIds.length && !sourceRunId && !baseSha) {
    return null;
  }
  return {
    ...(value.truncated === true && {truncated: true}),
    ...(findingIds.length && {findingIds}),
    ...(caseIds.length && {caseIds}),
    ...(behaviorIds.length && {behaviorIds}),
    ...(componentIds.length && {componentIds}),
    ...(sourceRunId && {sourceRunId}),
    ...(baseSha && {baseSha}),
  };
}

// Adapter error messages can contain secrets. Only persist stable public reason codes.
function publicRollbackReason(reason) {
  return ['prod-approval-rejected', 'verify_staging', 'verify_prod'].includes(reason) ? reason : null;
}

function normalizeDeploy(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {
    runId, environment, targetSha, deployStatus, verifyStatus,
    restoredSha = null, priorVerifyStatus = null, rollbackReason = null, updatedAt,
  } = row;
  check(id(runId) && text(environment, 64) && sha(targetSha) &&
    ['pending', 'deployed', 'failed', 'rolled-back', 'rollback-unverified', 'unknown'].includes(deployStatus) &&
    ['pending', 'passed', 'failed', 'rolled-back', 'unknown'].includes(verifyStatus) &&
    (restoredSha === null || sha(restoredSha)) &&
    (priorVerifyStatus === null || ['pending', 'passed', 'failed'].includes(priorVerifyStatus)) &&
    (rollbackReason === null || text(rollbackReason, 160)) &&
    time(updatedAt));
  return {
    runId, environment, targetSha, deployStatus, verifyStatus,
    ...(restoredSha && {restoredSha}),
    ...(priorVerifyStatus && {priorVerifyStatus}),
    ...(publicRollbackReason(rollbackReason) && {rollbackReason}),
    updatedAt,
  };
}

function normalizeProject(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {repository, baseBranch, state = 'active'} = row;
  check(repoId(repository) && (baseBranch == null || branchName(baseBranch)) &&
    ['active', 'paused', 'retired'].includes(state));
  return {repository, baseBranch: baseBranch ?? null, state};
}

// Keep the most recent environment receipts and make any older adverse outcomes
// visible even after the bounded projection is persisted and read again.
function deploymentHistory(row) {
  const {deploy = [], deployTruncated = false, omittedFailures = 0, omittedRollbacks = 0} = row;
  check(Array.isArray(deploy) && typeof deployTruncated === 'boolean' &&
    [omittedFailures, omittedRollbacks].every(n => Number.isSafeInteger(n) && n >= 0));
  const receipts = deploy.map(item => {
    check(item.targetSha === row.mergeSha && (item.pr == null || item.pr === row.pr));
    return normalizeDeploy(item);
  });
  const adverse = d => Number(['failed', 'rolled-back', 'rollback-unverified'].includes(d.deployStatus) ||
    d.verifyStatus === 'failed' || d.priorVerifyStatus === 'failed');
  if (receipts.length > 16) receipts.sort((a,b) =>
    b.updatedAt.localeCompare(a.updatedAt) || adverse(b) - adverse(a) || b.runId.localeCompare(a.runId));
  const omitted = receipts.slice(16);
  const failures = omittedFailures + omitted.filter(d =>
    d.deployStatus === 'failed' || d.verifyStatus === 'failed' || d.priorVerifyStatus === 'failed').length;
  const rollbacks = omittedRollbacks + omitted.filter(d =>
    ['rolled-back', 'rollback-unverified'].includes(d.deployStatus)).length;
  return {
    deploy: receipts.slice(0,16),
    ...((deployTruncated || omitted.length || failures || rollbacks) && {deployTruncated: true}),
    ...(failures && {omittedFailures: failures}),
    ...(rollbacks && {omittedRollbacks: rollbacks}),
  };
}

export function normalizeDeliveryWork(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {
    runId, rootRunId, parentRunId = null, repository, flowType, kind = 'delivery',
    status, step = null, issue = null, title = null, pr = null, prTitle = null,
    branch = null, baseBranch = null, sha: candidate = null, baseSha = null,
    ciRunId = null, ciAttempt = null, ciFailure = null, testedSha = null, testedBaseSha = null, ciPending = false,
    mergeSha = null, mergeState = 'none', linkStatus = 'verified', ancestorOf = null,
    deliveryWorkflowId = null, waitKind = null, remediationTaskId = null,
    scope = null, createdAt, updatedAt, finishedAt = null,
  } = row;
  check(id(runId) && id(rootRunId) && (parentRunId === null || id(parentRunId)) &&
    repoId(repository) && flowTypes.includes(flowType) && ['delivery', 'remediation'].includes(kind) &&
    states.includes(status) && (step === null || steps.includes(step)) &&
    (issue === null || positive(issue)) && (title === null || text(title, 240)) &&
    (pr === null || positive(pr)) && (prTitle === null || text(prTitle, 240)) &&
    (branch === null || branchName(branch)) && (baseBranch === null || branchName(baseBranch)) &&
    (candidate === null || sha(candidate)) && (baseSha === null || sha(baseSha)) &&
    (ciRunId === null || positive(ciRunId)) && (ciAttempt === null || positive(ciAttempt)) &&
    (testedSha === null || sha(testedSha)) && (testedBaseSha === null || sha(testedBaseSha)) && typeof ciPending === 'boolean' &&
    (ciFailure === null || ['ci-failed', 'rerun-failed'].includes(ciFailure)) &&
    mergeStates.includes(mergeState) && linkStatuses.includes(linkStatus) &&
    (mergeSha === null || (pr && candidate && sha(mergeSha) && mergeState === 'merged' && status === 'completed')) &&
    (mergeState !== 'merged' || (pr && candidate && sha(mergeSha) && status === 'completed')) &&
    (ancestorOf === null || (sha(mergeSha) && sha(ancestorOf))) &&
    (deliveryWorkflowId === null || id(deliveryWorkflowId)) &&
    (waitKind === null || waitKinds.includes(waitKind)) &&
    (remediationTaskId === null || /^qc-[a-f0-9]{64}$/.test(remediationTaskId)) &&
    time(createdAt) && time(updatedAt) && (finishedAt === null || time(finishedAt)));
  const cleanScope = normalizeScope(scope);
  return {
    runId, rootRunId, parentRunId, repository, flowType, kind, status, step,
    issue, title, pr, prTitle, branch, baseBranch, sha: candidate, baseSha,
    ciRunId, ciAttempt, ...(testedSha && {testedSha}), ...(testedBaseSha && {testedBaseSha}), ...(ciPending && {ciPending}), ...(ciFailure && {ciFailure}),
    mergeSha, mergeState, linkStatus, ancestorOf, deliveryWorkflowId, waitKind,
    remediationTaskId, ...(cleanScope && {scope: cleanScope}),
    ...deploymentHistory(row),
    createdAt, updatedAt, finishedAt,
  };
}

function parseIssueRef(externalRef) {
  if (typeof externalRef !== 'string' || !externalRef.trim()) return {kind: 'none', issue: null};
  const match = /^issue:([1-9]\d*)$/.exec(externalRef.trim());
  if (match && Number.isSafeInteger(Number(match[1]))) return {kind: 'issue', issue: Number(match[1])};
  if (/^quality:/.test(externalRef)) return {kind: 'quality', issue: null};
  return {kind: 'other', issue: null};
}

function extractScopeFromRun(run, artifacts = []) {
  const qt = run.configSnapshot?.qualityTask;
  const findingIds = new Set();
  const caseIds = new Set();
  const behaviorIds = new Set();
  const componentIds = new Set();
  let sourceRunId = null;
  let baseSha = sha(run.context?.baseSha) ? run.context.baseSha : null;
  let truncated = false;
  function collect(scope) {
    if (scope == null) return;
    if (typeof scope !== 'object' || Array.isArray(scope) || scope.truncated) truncated = true;
    for (const [key, target] of Object.entries({findingIds, caseIds, behaviorIds, componentIds})) {
      const values = scope[key];
      if (values == null) continue;
      if (!Array.isArray(values)) { truncated = true; continue; }
      for (const value of values) {
        if (id(value)) target.add(value);
        else truncated = true;
      }
    }
    if (scope.sourceRunId != null) {
      if (!id(scope.sourceRunId) || (sourceRunId && sourceRunId !== scope.sourceRunId)) truncated = true;
      else sourceRunId = scope.sourceRunId;
    }
    if (scope.baseSha != null) {
      if (!sha(scope.baseSha) || (baseSha && baseSha !== scope.baseSha)) truncated = true;
      else baseSha = scope.baseSha;
    }
  }
  collect(qt);
  collect(run.configSnapshot?.qualityScope);
  collect(run.context?.qualityScope);
  for (const artifact of artifacts) {
    if (artifact?.kind !== 'checklist') continue;
    collect(artifact.payload);
    if (Array.isArray(artifact.payload?.items)) {
      for (const item of artifact.payload.items) collect(item);
    } else if (artifact.payload?.items != null) truncated = true;
  }
  return normalizeScope({
    truncated: truncated || findingIds.size > 64 || caseIds.size > 128 || behaviorIds.size > 128 || componentIds.size > 64,
    findingIds: [...findingIds].slice(0, 64),
    caseIds: [...caseIds].slice(0, 128),
    behaviorIds: [...behaviorIds].slice(0, 128),
    componentIds: [...componentIds].slice(0, 64),
    sourceRunId,
    baseSha,
  });
}

function deployReceiptFromRun(run, stepsList) {
  const ctx = run.context ?? {};
  if (!sha(ctx.targetSha)) return [];
  const stepMap = new Map((stepsList ?? []).map(s => [s.stepId, s]));
  const envs = [];
  const checkEnv = (envName, deployId, verifyId, rollbackId) => {
    if (!envName || !text(envName, 64)) return;
    const dep = stepMap.get(deployId);
    const ver = stepMap.get(verifyId);
    const rb = stepMap.get(rollbackId);
    let deployStatus = 'pending';
    let verifyStatus = 'pending';
    let restoredSha = null;
    let priorVerifyStatus = null;
    const rollbackReason = publicRollbackReason(ctx.rollbackReason);
    const conflicts = output => (output?.environment != null && output.environment !== envName) ||
      (output?.deployedSha != null && output.deployedSha !== ctx.targetSha) ||
      (output?.targetSha != null && output.targetSha !== ctx.targetSha);
    const deployed = dep?.output?.deployedSha === ctx.targetSha && !conflicts(dep.output);
    const rawVerify = conflicts(dep?.output) || conflicts(ver?.output) ? 'unknown'
      : ver?.status === 'completed' ? 'passed' : ver?.status === 'failed' ? 'failed' : 'pending';
    // Compensate steps succeed with status 'compensated' (scheduler.mjs:624). Never leave
    // an environment showing deployed/passed once compensation has been scheduled or executed.
    if (rb) {
      if (dep?.status === 'completed' && rawVerify !== 'unknown') priorVerifyStatus = rawVerify;
      if (rb.status === 'compensated' || rb.status === 'completed') {
        const expectedPrev = sha(ctx.previousSha) ? ctx.previousSha : null;
        const observedRestored = sha(rb.output?.restoredSha) ? rb.output.restoredSha : null;
        const confirmed = Boolean(expectedPrev && observedRestored === expectedPrev && rb.output.environment === envName);
        if (confirmed) {
          deployStatus = 'rolled-back';
          verifyStatus = 'rolled-back';
          restoredSha = observedRestored;
        } else {
          deployStatus = 'rollback-unverified';
          verifyStatus = 'unknown';
        }
      } else {
        deployStatus = 'rollback-unverified';
        verifyStatus = 'unknown';
      }
    } else if (dep?.status === 'failed') {
      deployStatus = 'failed';
      verifyStatus = 'unknown';
    } else if (dep?.status === 'completed') {
      deployStatus = deployed ? 'deployed' : 'unknown';
      verifyStatus = rawVerify;
    }
    envs.push(normalizeDeploy({
      runId: run.runId,
      environment: envName,
      targetSha: ctx.targetSha,
      deployStatus,
      verifyStatus,
      restoredSha,
      priorVerifyStatus,
      ...(rb && rollbackReason && {rollbackReason}),
      updatedAt: run.updatedAt,
    }));
  };
  checkEnv(ctx.stagingEnv ?? 'staging', 'deploy_staging', 'verify_staging', 'rollback_staging');
  if (ctx.prodEnv) checkEnv(ctx.prodEnv, 'deploy_prod', 'verify_prod', 'rollback_prod');
  return envs;
}

function latestCiFailureFromEvents(events, candidateSha) {
  if (!Array.isArray(events) || !events.length) return null;
  let sinceIndex = -1;
  let trackedSha = null;
  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (ev?.eventType !== 'step.completed') continue;
    const out = ev.data?.output;
    if (ev.stepId === 'coding' && sha(out?.sha)) {
      if (out.sha !== trackedSha) {
        sinceIndex = i;
        trackedSha = out.sha;
      }
    } else if ((ev.stepId === 'checking_ci' || ev.stepId === 'rechecking') && out?.verdict === 'drifted' && sha(out?.nextSha)) {
      if (out.nextSha !== trackedSha) {
        sinceIndex = i;
        trackedSha = out.nextSha;
      }
    }
  }
  if (!trackedSha || trackedSha !== candidateSha) return null;
  for (let i = events.length - 1; i > sinceIndex; i--) {
    const ev = events[i];
    if (ev?.eventType !== 'step.completed') continue;
    if (ev.stepId !== 'checking_ci' && ev.stepId !== 'rechecking') continue;
    const out = ev.data?.output;
    if (out?.verdict !== 'reject-to-author' || !['ci-failed', 'rerun-failed'].includes(out?.reason)) continue;
    return {
      reason: out.reason,
      runId: positive(out.checks?.runId) ? out.checks.runId : null,
      attempt: positive(out.checks?.attempt) ? out.checks.attempt : null,
    };
  }
  return null;
}

export function deliveryFromRun(run, {
  repository,
  openingStep = null,
  checkingCiStep = null,
  recheckingStep = null,
  mergeStep = null,
  decision = null,
  sessions = [],
  waits = [],
  artifacts = [],
  events = [],
  deployRuns = [],
} = {}) {
  const repo = repository ?? run.configSnapshot?.qualityTask?.repository ?? run.repository;
  check(repoId(repo) && run.repository.toLowerCase() === repo.toLowerCase());
  const ctx = run.context ?? {};
  const qt = run.configSnapshot?.qualityTask;
  const isRemediation = Boolean(qt && /^qc-[a-f0-9]{64}$/.test(run.runId));
  const ref = parseIssueRef(run.externalRef);
  const ctxIssue = positive(ctx.issue) ? ctx.issue : null;
  const qtIssue = positive(qt?.issue) ? qt.issue : null;

  // Never guess issue ownership from branch names, timestamps, or shared SHAs.
  let issue = null;
  let linkStatus = 'verified';
  const explicitIssues = new Set([ref.issue, ctxIssue, qtIssue].filter(v => v !== null));
  if (explicitIssues.size > 1) {
    linkStatus = 'unverified';
  } else if (explicitIssues.size === 1) {
    issue = [...explicitIssues][0];
    if (ref.kind === 'other') linkStatus = 'unverified';
  } else if (ref.kind === 'other') {
    linkStatus = 'unverified';
  }

  const plan = openingStep?.pendingOpMeta?.plan;
  const prefix = issue ? `#${issue} ` : '';
  const planTitle = issue && plan?.repository?.toLowerCase() === run.repository.toLowerCase() &&
    plan.issue === issue && plan.workflowId === ctx.delivery?.workflowId &&
    typeof plan.displayName === 'string' && plan.displayName.startsWith(prefix)
    ? plan.displayName.slice(prefix.length) : ctx.title;
  const approvedTitle = issue && decision?.repository?.toLowerCase() === repo.toLowerCase() &&
    decision.issue === issue ? decision.card?.title : null;
  const card = ctx.delivery?.reviewCard;
  const fixedTitle = issue && linkStatus === 'verified' &&
    card?.url?.toLowerCase() === `https://github.com/${repo.toLowerCase()}/issues/${issue}` ? card.title : null;
  const resolvedTitle = [planTitle, fixedTitle, approvedTitle].map(value => sanitizeLabel(value))
    .find(value => value && value !== `Issue #${issue}` && value !== `#${issue}`);

  const prArtifact = artifacts.find(a => a?.kind === 'pr')?.payload;
  const pr = positive(ctx.pr) ? ctx.pr : positive(prArtifact?.pr) ? prArtifact.pr : null;
  const prTitle = sanitizeLabel(ctx.prTitle ?? prArtifact?.title ?? null);
  const coderSession = [...sessions].reverse().find(s => s?.role === 'coder' && branchName(s.branch));
  const branchCandidate = ctx.branch ?? prArtifact?.branch ?? coderSession?.branch ?? null;
  const branch = branchName(branchCandidate) ? branchCandidate : null;
  const baseBranch = branchName(ctx.baseBranch) ? ctx.baseBranch : null;
  const candidateSha = sha(ctx.sha) ? ctx.sha : (sha(prArtifact?.sha) ? prArtifact.sha : null);
  const baseSha = sha(ctx.baseSha) ? ctx.baseSha : null;

  // Sync authoritative CI runId, exact attempt, and post-reset CI failure markers.
  // When checking_ci or rechecking fails, single-pr-delivery resets those steps to pending
  // without bumping ctx.ciAttempt; repairHistory and run_events preserve the failure so old
  // attempt-1 green receipts can never reappear as current passed.
  const rerun = recheckingStep?.pendingOpMeta;
  const rerunResult = recheckingStep?.output?.checks;
  const confirmedRerun = rerun?.triggered === true && positive(rerun.runId) && positive(rerun.attempt) &&
    rerun.runId === ctx.ciRunId && rerun.attempt === ctx.ciAttempt + 1;
  const recheckChecks = rerunResult ?? (confirmedRerun ? rerun : null);
  const ciPending = !rerunResult && !confirmedRerun && Boolean(rerun || recheckingStep?.pendingOpKey ||
    run.currentStep === 'rechecking' || ['running', 'completed'].includes(recheckingStep?.status));
  const firstChecks = checkingCiStep?.status === 'completed' ? checkingCiStep.output?.checks ?? null : null;
  const currentShaCiRepairs = candidateSha
    ? (ctx.repairHistory ?? []).filter(entry => entry?.sha === candidateSha && ['ci-failed', 'rerun-failed'].includes(entry?.reason))
    : [];
  const latestCiRepair = currentShaCiRepairs.at(-1) ?? null;
  const stepsResetAfterCiFailure = Boolean(latestCiRepair) &&
    !recheckChecks &&
    checkingCiStep?.status !== 'completed' &&
    recheckingStep?.status !== 'completed';
  const eventFailure = stepsResetAfterCiFailure ? latestCiFailureFromEvents(events, candidateSha) : null;

  let ciRunId = null;
  let ciAttempt = null;
  let ciFailure = null;
  if (ciPending) {
    // An intent is not a rerun receipt. Neither attempt is authoritative.
  } else if (recheckChecks) {
    ciRunId = positive(recheckChecks.runId) ? recheckChecks.runId : null;
    ciAttempt = positive(recheckChecks.attempt) ? recheckChecks.attempt : null;
  } else if (firstChecks) {
    ciRunId = positive(firstChecks.runId) ? firstChecks.runId : (positive(ctx.ciRunId) ? ctx.ciRunId : null);
    ciAttempt = positive(firstChecks.attempt) ? firstChecks.attempt : (positive(ctx.ciAttempt) ? ctx.ciAttempt : null);
  } else if (stepsResetAfterCiFailure) {
    ciFailure = latestCiRepair.reason;
    if (eventFailure?.reason === ciFailure) {
      ciRunId = eventFailure.runId;
      ciAttempt = eventFailure.attempt;
    }
  } else if (checkingCiStep && checkingCiStep.status !== 'completed') {
    // checking_ci has not completed in the current coding cycle; do not inherit prior cycle's CI identity.
    ciRunId = null;
    ciAttempt = null;
  } else {
    ciRunId = positive(ctx.ciRunId) ? ctx.ciRunId : null;
    ciAttempt = positive(ctx.ciAttempt) ? ctx.ciAttempt : null;
  }

  // Context verification belongs to the first attempt, even after a rerun.
  const proof = !ciRunId || !ciAttempt || ciPending || ciFailure ? null : recheckChecks
    ? rerunResult?.verification : firstChecks?.verification ?? ctx.verification;
  if (proof) {
    check((!confirmedRerun || !rerun.baseSha || !proof.baseSha || proof.baseSha === rerun.baseSha) &&
      (proof.headSha == null || proof.headSha === candidateSha) &&
      (proof.pr == null || proof.pr === pr) &&
      (proof.repository == null || proof.repository.toLowerCase() === repo.toLowerCase()) &&
      (proof.runId == null || proof.runId === ciRunId) && (proof.attempt == null || proof.attempt === ciAttempt));
  }
  let mergeSha = null;
  let mergeState = 'none';
  if (run.flowType === 'single-pr-delivery') {
    const verifiedMerge = run.status === 'completed' &&
      mergeStep?.status === 'completed' &&
      pr !== null && candidateSha !== null &&
      sha(ctx.mergeSha) &&
      mergeStep.output?.mergeSha === ctx.mergeSha;
    if (verifiedMerge) {
      mergeSha = ctx.mergeSha;
      mergeState = 'merged';
    } else if (run.status === 'completed' || ctx.mergeSha || mergeStep?.status === 'completed') {
      mergeState = 'unverified';
    }
  }

  const openWait = waits.find(w => w?.status === 'open' && waitKinds.includes(w.kind));
  const deliveryWorkflowId = id(ctx.delivery?.workflowId) ? ctx.delivery.workflowId : null;
  const deploy = [];
  if (mergeSha) {
    for (const item of deployRuns) {
      if (item.run.context?.targetSha === mergeSha &&
          (item.run.repository == null || item.run.repository.toLowerCase() === repo.toLowerCase()) &&
          (item.run.context.pr == null || item.run.context.pr === pr)) {
        deploy.push(...deployReceiptFromRun(item.run, item.steps));
      }
    }
  }

  return normalizeDeliveryWork({
    runId: run.runId,
    rootRunId: run.rootRunId ?? run.runId,
    parentRunId: run.parentRunId ?? null,
    repository: repo,
    flowType: run.flowType,
    kind: isRemediation ? 'remediation' : 'delivery',
    status: run.status,
    step: steps.includes(run.currentStep) ? run.currentStep : null,
    issue,
    title: sanitizeLabel(resolvedTitle),
    pr,
    prTitle,
    branch,
    baseBranch,
    sha: candidateSha,
    baseSha,
    ciRunId,
    ciAttempt,
    ciFailure,
    ciPending,
    testedSha: proof?.testedSha ?? null,
    testedBaseSha: proof?.baseSha ?? (confirmedRerun ? rerun.baseSha ?? null : null),
    mergeSha,
    mergeState,
    linkStatus,
    ancestorOf: null,
    deliveryWorkflowId,
    waitKind: openWait?.kind ?? null,
    remediationTaskId: isRemediation ? run.runId : null,
    scope: extractScopeFromRun(run, artifacts),
    deploy,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    finishedAt: run.finishedAt ?? null,
  });
}

export function normalizeCheckoutState(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {
    repository, defaultBranch = null, branch = null, headSha = null,
    dirty = null, dirtyCount = null, isLinkedWorktree = false,
    checkoutRole = 'unknown', syncStatus = 'unknown',
    ahead = null, behind = null, remoteHeadSha = null,
    reason = null, observedAt,
  } = row;
  check(repoId(repository) &&
    (defaultBranch === null || branchName(defaultBranch)) &&
    (branch === null || branchName(branch)) &&
    (headSha === null || sha(headSha)) &&
    (dirty === null || typeof dirty === 'boolean') &&
    (dirtyCount === null || (Number.isSafeInteger(dirtyCount) && dirtyCount >= 0)) &&
    typeof isLinkedWorktree === 'boolean' &&
    checkoutRoles.includes(checkoutRole) &&
    syncStatuses.includes(syncStatus) &&
    (ahead === null || (Number.isSafeInteger(ahead) && ahead >= 0)) &&
    (behind === null || (Number.isSafeInteger(behind) && behind >= 0)) &&
    (remoteHeadSha === null || sha(remoteHeadSha)) &&
    (reason === null || text(reason, 240)) &&
    time(observedAt));
  // Linked worktrees or non-default branches must never claim synced/ahead/behind/diverged mainline status.
  const complete = checkoutRole === 'mainline-checkout' && !isLinkedWorktree && defaultBranch && branch === defaultBranch &&
    headSha && remoteHeadSha && ahead !== null && behind !== null;
  const expected = !complete ? 'unknown' : headSha === remoteHeadSha
    ? (ahead === 0 && behind === 0 ? 'synced' : 'unknown')
    : ahead > 0 ? (behind > 0 ? 'diverged' : 'ahead') : behind > 0 ? 'behind' : 'unknown';
  const effectiveSync = expected === syncStatus ? syncStatus : 'unknown';
  return {
    repository, defaultBranch, branch, headSha, dirty, dirtyCount, isLinkedWorktree,
    checkoutRole, syncStatus: effectiveSync,
    ahead: effectiveSync === 'unknown' ? null : ahead,
    behind: effectiveSync === 'unknown' ? null : behind,
    remoteHeadSha, reason, observedAt,
  };
}

const workFile = directory => join(directory, '.quality-work');
const checkoutsFile = directory => join(directory, '.quality-checkouts');

function normalizeWorkFile({schemaVersion, checkedAt, invalidRepositories = [], projects = [], deliveries = [], truncated = false, invalid = false}) {
  check(schemaVersion === 1 && time(checkedAt) && typeof truncated === 'boolean' && typeof invalid === 'boolean' &&
    Array.isArray(projects) && projects.length <= checkoutLimit &&
    Array.isArray(deliveries) && deliveries.length <= workLimit);
  check(Array.isArray(invalidRepositories) && invalidRepositories.every(repoId));
  const affected = new Set(invalidRepositories.map(repo => repo.toLowerCase()));
  const reject = row => {
    if (repoId(row?.repository)) affected.add(row.repository.toLowerCase());
    else invalid = true;
  };
  const cleanProjects = [];
  const seenRepos = new Set();
  for (const row of projects) {
    try {
      const item = normalizeProject(row);
      const key = item.repository.toLowerCase();
      if (seenRepos.has(key)) { reject(row); continue; }
      seenRepos.add(key);
      cleanProjects.push(item);
    } catch { reject(row); }
  }
  const cleanDeliveries = [];
  for (const group of Map.groupBy(deliveries, d => d?.runId).values()) {
    if (group.length !== 1) { group.forEach(reject); continue; }
    try { cleanDeliveries.push(normalizeDeliveryWork(group[0])); }
    catch { reject(group[0]); }
  }
  return {
    schemaVersion: 1,
    checkedAt,
    truncated,
    ...(invalid && {invalid: true}),
    ...(affected.size && {invalidRepositories: [...affected]}),
    projects: cleanProjects,
    deliveries: cleanDeliveries,
  };
}

function normalizeCheckoutsFile({schemaVersion, checkedAt, checkouts = [], truncated = false, invalid = false, invalidRepositories = []}) {
  check(schemaVersion === 1 && time(checkedAt) && typeof truncated === 'boolean' && typeof invalid === 'boolean' &&
    Array.isArray(checkouts) && checkouts.length <= checkoutLimit);
  check(Array.isArray(invalidRepositories) && invalidRepositories.every(repoId));
  const affected = new Set(invalidRepositories.map(repo => repo.toLowerCase()));
  const valid = [];
  for (const [key, group] of Map.groupBy(checkouts, c => repoId(c?.repository) ? c.repository.toLowerCase() : null)) {
    if (!key) { invalid = true; continue; }
    if (group.length !== 1) { affected.add(key); continue; }
    try { valid.push(normalizeCheckoutState(group[0])); }
    catch { affected.add(key); }
  }
  return {
    schemaVersion: 1,
    checkedAt,
    truncated,
    ...(invalid && {invalid: true}),
    ...(affected.size && {invalidRepositories: [...affected]}),
    checkouts: valid,
  };
}

export async function readWork(directory) {
  try {
    const data = await readSmallJson(workFile(directory), {maxBytes: workMaxBytes});
    return data === undefined ? undefined : normalizeWorkFile(data);
  } catch { return {invalid: true, projects: [], deliveries: [], truncated: false}; }
}

export async function writeWork(directory, {invalidRepositories = [], projects = [], deliveries = [], invalid = false, truncated = false} = {}) {
  const projectRows = projects.slice(0, checkoutLimit);
  const deliveryRows = deliveries.slice(0, workLimit);
  let body;
  do {
    body = JSON.stringify(normalizeWorkFile({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      invalidRepositories,
      projects: projectRows,
      deliveries: deliveryRows,
      invalid,
      truncated: Boolean(truncated) || deliveryRows.length < deliveries.length || projectRows.length < projects.length,
    }));
    if (Buffer.byteLength(body) <= workMaxBytes) break;
    deliveryRows.pop();
  } while (deliveryRows.length);
  check(Buffer.byteLength(body) <= workMaxBytes);
  await atomicFile(workFile(directory), body);
}

export async function readCheckouts(directory) {
  try {
    const data = await readSmallJson(checkoutsFile(directory), {maxBytes: checkoutMaxBytes});
    return data === undefined ? undefined : normalizeCheckoutsFile(data);
  } catch { return {invalid: true, checkouts: [], truncated: false}; }
}

export async function writeCheckouts(directory, checkouts = [], {invalid = false, invalidRepositories = [], truncated = false} = {}) {
  const rows = checkouts.slice(0, checkoutLimit);
  let body;
  do {
    body = JSON.stringify(normalizeCheckoutsFile({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      checkouts: rows,
      invalid,
      invalidRepositories,
      truncated: truncated || rows.length < checkouts.length,
    }));
    if (Buffer.byteLength(body) <= checkoutMaxBytes) break;
    rows.pop();
  } while (rows.length);
  check(Buffer.byteLength(body) <= checkoutMaxBytes);
  await atomicFile(checkoutsFile(directory), body);
}
