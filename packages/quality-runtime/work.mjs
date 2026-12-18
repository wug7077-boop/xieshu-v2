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
  if (!findingIds.length && !caseIds.length && !behaviorIds.length && !componentIds.length && !sourceRunId && !baseSha) {
    return null;
  }
  return {
    ...(findingIds.length && {findingIds}),
    ...(caseIds.length && {caseIds}),
    ...(behaviorIds.length && {behaviorIds}),
    ...(componentIds.length && {componentIds}),
    ...(sourceRunId && {sourceRunId}),
    ...(baseSha && {baseSha}),
  };
}

function normalizeDeploy(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {runId, environment, targetSha, deployStatus, verifyStatus, updatedAt} = row;
  check(id(runId) && text(environment, 64) && sha(targetSha) &&
    ['pending', 'deployed', 'failed', 'rolled-back', 'unknown'].includes(deployStatus) &&
    ['pending', 'passed', 'failed', 'rolled-back', 'unknown'].includes(verifyStatus) &&
    time(updatedAt));
  return {runId, environment, targetSha, deployStatus, verifyStatus, updatedAt};
}

function normalizeProject(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {repository, baseBranch, state = 'active'} = row;
  check(repoId(repository) && (baseBranch == null || branchName(baseBranch)) &&
    ['active', 'paused', 'retired'].includes(state));
  return {repository, baseBranch: baseBranch ?? null, state};
}

export function normalizeDeliveryWork(row) {
  check(row && typeof row === 'object' && !Array.isArray(row));
  const {
    runId, rootRunId, parentRunId = null, repository, flowType, kind = 'delivery',
    status, step = null, issue = null, title = null, pr = null, prTitle = null,
    branch = null, baseBranch = null, sha: candidate = null, baseSha = null,
    ciRunId = null, ciAttempt = null,
    mergeSha = null, mergeState = 'none', linkStatus = 'verified', ancestorOf = null,
    deliveryWorkflowId = null, waitKind = null, remediationTaskId = null,
    scope = null, deploy = [], createdAt, updatedAt, finishedAt = null,
  } = row;
  check(id(runId) && id(rootRunId) && (parentRunId === null || id(parentRunId)) &&
    repoId(repository) && flowTypes.includes(flowType) && ['delivery', 'remediation'].includes(kind) &&
    states.includes(status) && (step === null || steps.includes(step)) &&
    (issue === null || positive(issue)) && (title === null || text(title, 240)) &&
    (pr === null || positive(pr)) && (prTitle === null || text(prTitle, 240)) &&
    (branch === null || branchName(branch)) && (baseBranch === null || branchName(baseBranch)) &&
    (candidate === null || sha(candidate)) && (baseSha === null || sha(baseSha)) &&
    (ciRunId === null || positive(ciRunId)) && (ciAttempt === null || positive(ciAttempt)) &&
    mergeStates.includes(mergeState) && linkStatuses.includes(linkStatus) &&
    (mergeSha === null || (pr && candidate && sha(mergeSha) && mergeState === 'merged' && status === 'completed')) &&
    (mergeState !== 'merged' || (pr && candidate && sha(mergeSha) && status === 'completed')) &&
    (ancestorOf === null || (sha(mergeSha) && sha(ancestorOf))) &&
    (deliveryWorkflowId === null || id(deliveryWorkflowId)) &&
    (waitKind === null || waitKinds.includes(waitKind)) &&
    (remediationTaskId === null || /^qc-[a-f0-9]{64}$/.test(remediationTaskId)) &&
    Array.isArray(deploy) && deploy.length <= 16 &&
    time(createdAt) && time(updatedAt) && (finishedAt === null || time(finishedAt)));
  const cleanScope = normalizeScope(scope);
  return {
    runId, rootRunId, parentRunId, repository, flowType, kind, status, step,
    issue, title, pr, prTitle, branch, baseBranch, sha: candidate, baseSha,
    ciRunId, ciAttempt,
    mergeSha, mergeState, linkStatus, ancestorOf, deliveryWorkflowId, waitKind,
    remediationTaskId, ...(cleanScope && {scope: cleanScope}),
    deploy: deploy.map(normalizeDeploy),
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
  const qs = run.configSnapshot?.qualityScope ?? run.context?.qualityScope;
  const findingIds = new Set();
  const caseIds = new Set();
  const behaviorIds = new Set();
  const componentIds = new Set();
  let sourceRunId = null;
  let baseSha = sha(run.context?.baseSha) ? run.context.baseSha : null;
  if (qt && typeof qt === 'object') {
    for (const item of qt.findingIds ?? []) if (id(item)) findingIds.add(item);
    if (id(qt.sourceRunId)) sourceRunId = qt.sourceRunId;
  }
  if (qs && typeof qs === 'object') {
    for (const item of qs.findingIds ?? []) if (id(item)) findingIds.add(item);
    for (const item of qs.caseIds ?? []) if (id(item)) caseIds.add(item);
    for (const item of qs.behaviorIds ?? []) if (id(item)) behaviorIds.add(item);
    for (const item of qs.componentIds ?? []) if (id(item)) componentIds.add(item);
    if (!sourceRunId && id(qs.sourceRunId)) sourceRunId = qs.sourceRunId;
    if (!baseSha && sha(qs.baseSha)) baseSha = qs.baseSha;
  }
  for (const artifact of artifacts) {
    if (artifact?.kind === 'checklist' && Array.isArray(artifact.payload?.items)) {
      for (const item of artifact.payload.items) {
        for (const ref of item?.caseIds ?? []) if (id(ref)) caseIds.add(ref);
        for (const ref of item?.behaviorIds ?? []) if (id(ref)) behaviorIds.add(ref);
        for (const ref of item?.componentIds ?? []) if (id(ref)) componentIds.add(ref);
      }
    }
  }
  return normalizeScope({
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
    if (rb?.status === 'completed') {
      deployStatus = 'rolled-back';
      verifyStatus = 'rolled-back';
    } else if (dep?.status === 'failed') {
      deployStatus = 'failed';
      verifyStatus = 'unknown';
    } else if (dep?.status === 'completed') {
      deployStatus = dep.output?.deployedSha === ctx.targetSha ? 'deployed' : 'unknown';
      if (ver?.status === 'completed') verifyStatus = 'passed';
      else if (ver?.status === 'failed') verifyStatus = 'failed';
      else verifyStatus = 'pending';
    }
    envs.push(normalizeDeploy({
      runId: run.runId,
      environment: envName,
      targetSha: ctx.targetSha,
      deployStatus,
      verifyStatus,
      updatedAt: run.updatedAt,
    }));
  };
  checkEnv(ctx.stagingEnv ?? 'staging', 'deploy_staging', 'verify_staging', 'rollback_staging');
  if (ctx.prodEnv) checkEnv(ctx.prodEnv, 'deploy_prod', 'verify_prod', 'rollback_prod');
  return envs;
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
  const resolvedTitle = (!planTitle || planTitle === `Issue #${issue}`) && approvedTitle ? approvedTitle : planTitle;

  const prArtifact = artifacts.find(a => a?.kind === 'pr')?.payload;
  const pr = positive(ctx.pr) ? ctx.pr : positive(prArtifact?.pr) ? prArtifact.pr : null;
  const prTitle = sanitizeLabel(ctx.prTitle ?? prArtifact?.title ?? null);
  const coderSession = [...sessions].reverse().find(s => s?.role === 'coder' && branchName(s.branch));
  const branchCandidate = ctx.branch ?? prArtifact?.branch ?? coderSession?.branch ?? null;
  const branch = branchName(branchCandidate) ? branchCandidate : null;
  const baseBranch = branchName(ctx.baseBranch) ? ctx.baseBranch : null;
  const candidateSha = sha(ctx.sha) ? ctx.sha : (sha(prArtifact?.sha) ? prArtifact.sha : null);
  const baseSha = sha(ctx.baseSha) ? ctx.baseSha : null;

  // Sync authoritative CI runId and exact attempt, including pre-merge rechecking rerun receipts.
  const recheckChecks = recheckingStep?.output?.checks ?? recheckingStep?.pendingOpMeta ?? null;
  const firstChecks = checkingCiStep?.status === 'completed' ? checkingCiStep.output?.checks ?? null : null;
  const ciRunId = positive(recheckChecks?.runId) ? recheckChecks.runId
    : positive(ctx.ciRunId) ? ctx.ciRunId
      : positive(firstChecks?.runId) ? firstChecks.runId : null;
  const ciAttempt = ciRunId && positive(recheckChecks?.attempt) && (!recheckChecks?.runId || recheckChecks.runId === ciRunId)
    ? recheckChecks.attempt
    : ciRunId && positive(firstChecks?.attempt) && (!firstChecks?.runId || firstChecks.runId === ciRunId)
      ? firstChecks.attempt
      : positive(ctx.ciAttempt) ? ctx.ciAttempt : null;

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
      if (item.run.context?.targetSha === mergeSha) {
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
    mergeSha,
    mergeState,
    linkStatus,
    ancestorOf: null,
    deliveryWorkflowId,
    waitKind: openWait?.kind ?? null,
    remediationTaskId: isRemediation ? run.runId : null,
    scope: extractScopeFromRun(run, artifacts),
    deploy: deploy.slice(0, 16),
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
  const effectiveSync = checkoutRole === 'mainline-checkout' && !isLinkedWorktree ? syncStatus : 'unknown';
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

function normalizeWorkFile({schemaVersion, checkedAt, projects = [], deliveries = [], truncated = false, invalid = false}) {
  check(schemaVersion === 1 && time(checkedAt) && typeof truncated === 'boolean' && typeof invalid === 'boolean' &&
    Array.isArray(projects) && projects.length <= checkoutLimit &&
    Array.isArray(deliveries) && deliveries.length <= workLimit);
  const cleanProjects = [];
  const seenRepos = new Set();
  for (const row of projects) {
    try {
      const item = normalizeProject(row);
      const key = item.repository.toLowerCase();
      if (seenRepos.has(key)) { invalid = true; continue; }
      seenRepos.add(key);
      cleanProjects.push(item);
    } catch { invalid = true; }
  }
  const cleanDeliveries = [];
  for (const group of Map.groupBy(deliveries, d => d?.runId).values()) {
    if (group.length !== 1) { invalid = true; continue; }
    try { cleanDeliveries.push(normalizeDeliveryWork(group[0])); }
    catch { invalid = true; }
  }
  return {
    schemaVersion: 1,
    checkedAt,
    truncated,
    ...(invalid && {invalid: true}),
    projects: cleanProjects,
    deliveries: cleanDeliveries,
  };
}

function normalizeCheckoutsFile({schemaVersion, checkedAt, checkouts = [], truncated = false, invalid = false}) {
  check(schemaVersion === 1 && time(checkedAt) && typeof truncated === 'boolean' && typeof invalid === 'boolean' &&
    Array.isArray(checkouts) && checkouts.length <= checkoutLimit);
  const valid = [];
  for (const group of Map.groupBy(checkouts, c => c?.repository?.toLowerCase()).values()) {
    if (group.length !== 1) { invalid = true; continue; }
    try { valid.push(normalizeCheckoutState(group[0])); }
    catch { invalid = true; }
  }
  return {
    schemaVersion: 1,
    checkedAt,
    truncated,
    ...(invalid && {invalid: true}),
    checkouts: valid,
  };
}

export async function readWork(directory) {
  try {
    const data = await readSmallJson(workFile(directory), {maxBytes: workMaxBytes});
    return data === undefined ? undefined : normalizeWorkFile(data);
  } catch { return {invalid: true, projects: [], deliveries: [], truncated: false}; }
}

export async function writeWork(directory, {projects = [], deliveries = [], invalid = false, truncated = false} = {}) {
  const projectRows = projects.slice(0, checkoutLimit);
  const deliveryRows = deliveries.slice(0, workLimit);
  let body;
  do {
    body = JSON.stringify(normalizeWorkFile({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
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

export async function writeCheckouts(directory, checkouts = [], {invalid = false} = {}) {
  const rows = checkouts.slice(0, checkoutLimit);
  let body;
  do {
    body = JSON.stringify(normalizeCheckoutsFile({
      schemaVersion: 1,
      checkedAt: new Date().toISOString(),
      checkouts: rows,
      invalid,
      truncated: rows.length < checkouts.length,
    }));
    if (Buffer.byteLength(body) <= checkoutMaxBytes) break;
    rows.pop();
  } while (rows.length);
  check(Buffer.byteLength(body) <= checkoutMaxBytes);
  await atomicFile(checkoutsFile(directory), body);
}
