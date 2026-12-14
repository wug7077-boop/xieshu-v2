import { createHash } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { Context } from '@temporalio/activity';
import { bindDeliveryWriter, checkFeedbackWriter } from '../agents/delivery-writer-binding.mjs';
import { command } from '../agents/native-orca.mjs';
import { readCandidate, reconcileFeedback, sendFeedback } from '../agents/orca.mjs';
import { compactReviewFindings, formatReviewSummary, normalizePathGateDetail } from '../domain/author-feedback.mjs';
import { evaluateReviewFeedback, parseGateManifest, validateReviewRiskAcceptance } from '../domain/delivery-core.mjs';
import { partitionReviewFindings } from '../domain/issue-review.mjs';
import { taskApprovalFile } from '../domain/issue-task.mjs';
import { api } from '../github/api.mjs';
import { githubActivitiesFor } from '../github/activities.mjs';
import { CANDIDATE_INTERVAL_MS, CHECK_INTERVAL_MS, watchForChange } from './activity-watch.mjs';
import { issueCoordinatorSettings, resolveLiveCoordinatorHandle } from './controller-wake-client.mjs';
import { deliveryCoreActivities } from './delivery-core-activities.mjs';
import { isIssueReviewEnabled } from './config-read.mjs';
import { advanceDeliveryCandidateReview, reconcileDeliveryCandidateReview } from './issue-delegation.mjs';
import { issueReviewStatus, independentReviewer } from './issue-review.mjs';
import { collectIssueWorkerMail, sameReportAssignment } from './issue-worker-mail.mjs';
import { createWorkflowBlobResolver } from './managed-workflow-blob.mjs';
import { openProjectStore } from './project-store.mjs';

const SHA = /^[a-f0-9]{40}$/;
const digest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
const pin = (timing, id, kind) => ({timing, id, kind, implementationVersion: 'v1', paramsDigest: digest([id, 'v1'])});
// Keep implementation pins registered as long as any Run can still resume on them.
const firstManifest = parseGateManifest([
  pin('pre-publish', 'candidate-base', 'readonly'),
  pin('pre-publish', 'review-dispatch', 'side-effect'),
  pin('pre-publish', 'candidate-review', 'readonly'),
  pin('pre-publish', 'push-initial-candidate', 'side-effect'),
  pin('pre-publish', 'publish-candidate', 'side-effect'),
  pin('candidate', 'publication-readback', 'readonly'),
  pin('candidate', 'candidate-verification', 'readonly'),
  pin('pre-merge', 'merge-review', 'readonly'),
  pin('pre-merge', 'verification-rerun', 'side-effect'),
  pin('pre-merge', 'verified-rerun', 'readonly'),
  pin('pre-merge', 'merge-candidate', 'side-effect'),
  pin('feedback', 'author-feedback', 'side-effect'),
]);

const upgrade = (id, implementationVersion) => {
  const base = firstManifest.entries.find(gate => gate.id === id);
  return {...base, implementationVersion, paramsDigest: digest([id, implementationVersion])};
};

// The v2 rerun observer preserves a transport failure as a separate fact.
const upgradedRerunV2 = upgrade('verified-rerun', 'v2');
// Upgraded gates attach bounded rejection receipts for author feedback while keeping historical pins loadable.
const upgradedEvidencePins = [
  upgrade('candidate-review', 'v2'),
  upgrade('push-initial-candidate', 'v2'),
  upgrade('publish-candidate', 'v2'),
  upgrade('candidate-verification', 'v2'),
  upgrade('merge-review', 'v2'),
  upgrade('verified-rerun', 'v3'),
  upgrade('author-feedback', 'v2'),
];
// Severity-aware review gates reject only on blocking findings while keeping v1/v2 pins loadable.
const upgradedReviewSeverityPins = [
  upgrade('candidate-review', 'v3'),
  upgrade('merge-review', 'v3'),
];
// Circuit-breaker & repair-memory pins:
// - candidate-review@v4 / merge-review@v4 honor verified reviewRiskAcceptance bound to sha + delegationId.
// - author-feedback@v3 forwards bounded repairHistory and repeat analysis while keeping v1/v2 byte-identical.
const upgradedReviewCircuitBreakerPins = [
  upgrade('candidate-review', 'v4'),
  upgrade('merge-review', 'v4'),
  upgrade('author-feedback', 'v3'),
];
const latestById = new Map([
  ...upgradedEvidencePins,
  ...upgradedReviewSeverityPins,
  ...upgradedReviewCircuitBreakerPins,
].map(gate => [gate.id, gate]));
export const issueDeliveryManifest = parseGateManifest(firstManifest.entries.map(gate =>
  latestById.get(gate.id) ?? gate));
const implementationPins = [
  ...firstManifest.entries,
  upgradedRerunV2,
  ...upgradedEvidencePins,
  ...upgradedReviewSeverityPins,
  ...upgradedReviewCircuitBreakerPins,
];

const applied = receipt => ({status: 'applied', receipt});
const pending = () => ({status: 'pending'});
const rejected = (verdict, reason, extra) => ({status: 'rejected', error: {verdict, reason, ...extra}});

function readback(receipt, accepts, project = value => value) {
  if (receipt?.status === 'confirmed' && accepts(receipt)) return applied(project(receipt));
  if (receipt?.reason?.includes('unavailable')) throw new Error(receipt.reason);
  return pending();
}

function effectError(error, gate) {
  if (['InitialReadUnavailable', 'MergeCheckPendingBeforeWrite', 'FeedbackTargetUnavailable',
    'ScopeExtensionLedgerUnreadable'].includes(error?.constructor?.name)) {
    return rejected('read-unavailable', error.message);
  }
  if (error?.type === 'SensitivePathsBlocked' &&
      ['push-initial-candidate', 'publish-candidate'].includes(gate?.id) &&
      gate?.implementationVersion !== 'v1') {
    const raw = Array.isArray(error.details) ? error.details[0] : error.details;
    const pathGate = normalizePathGateDetail(raw);
    return rejected('reject-to-author', error.message, pathGate ? {receipt: {kind: 'path-gate', pathGate}} : undefined);
  }
  if (['SensitivePathsBlocked', 'BaseBranchDiverged', 'MergeVerificationChangedBeforeWrite'].includes(error?.type) ||
      error?.conflictReason === 'base-diverged') return rejected('reject-to-author', error.message);
  if (error?.conflictReason) {
    const retryableConfigDrift = gate?.id === 'merge-candidate' &&
      ['project-ci-config-drift', 'candidate-workflow-drift'].includes(error.conflictReason);
    return rejected('block-for-human', error.conflictReason, retryableConfigDrift ? {retryableOnRecheck: true} : undefined);
  }
  // No certainty about the external write boundary. The executor will read back the same intent.
  throw error;
}

export function issueDeliveryCoreActivities({request, project, managed, filename, runId, attachIssueConversation,
  sendAuthorFeedback = sendFeedback, reconcileAuthorFeedback = reconcileFeedback,
  resolveCoordinator = resolveLiveCoordinatorHandle,
  githubFactory = githubActivitiesFor, githubApi = api,
  collectReviewMail = collectIssueWorkerMail,
  advanceReview = advanceDeliveryCandidateReview} = {}) {
  const threadId = request.workflowId;
  const workflowId = threadId + '-intake';
  const policyDigest = request.pathPolicyDigest ?? request.profileDigest;
  const approvalFile = taskApprovalFile(request.stateRoot, threadId);
  const receiptDir = path.join(path.dirname(approvalFile), 'feedback');

  function checkRun() {
    const owner = Context.current().info.workflowExecution;
    if (owner.workflowId !== workflowId || owner.runId !== runId) throw new Error('交付适配器与原登记 Run 不符');
  }
  function withStore(action, options) {
    const store = openProjectStore(filename, options);
    try { return action(store); }
    finally { store.close(); }
  }
  async function withAsyncStore(action) {
    const store = openProjectStore(filename);
    try { return await action(store); }
    finally { store.close(); }
  }
  function taskPath(task) {
    const {input, receipt} = task;
    if (input.workflowId !== threadId || input.repository !== project.repository || input.issue !== request.issue ||
        input.profileDigest !== request.profileDigest || input.pathPolicyDigest !== request.pathPolicyDigest ||
        input.branch !== receipt.result.worktree.branch.slice('refs/heads/'.length) ||
        input.workspaceIdentity !== receipt.result.worktree.identity.key || input.sessionId !== receipt.result.launch.outcome.sessionId) {
      throw new Error('交付工作树与原工单绑定不符');
    }
    return receipt.result.worktree.path;
  }
  function registration(task) {
    return {intake: request, binding: task.input, runId, enableHooks: task.plan.enableGitHooks === true,
      ...issueCoordinatorSettings(task.input.workflowId)};
  }
  async function currentBase() {
    const {commit} = await githubApi(project.repository, 'branches/' + encodeURIComponent(project.baseBranch));
    if (!SHA.test(commit?.sha ?? '')) throw new Error('无法确认目标分支 SHA');
    return commit.sha;
  }
  async function assertMayWrite(context) {
    const authorization = () => withStore(store => {
      const row = store.operation(project.repository, workflowId);
      const registered = store.get(project.repository);
      if (!registered || row?.onboardPlan !== registered.onboardPlan ||
          row?.engineVersion !== 'v2' || row.runId !== runId || row.state !== 'reserved') {
        return rejected('block-for-human', 'delivery-authorization-unavailable');
      }
      if (registered.state === 'paused') return rejected('read-unavailable', 'delivery-project-paused');
      return registered.state === 'active' ? null : rejected('block-for-human', 'delivery-authorization-unavailable');
    }, {readOnly: true});
    const held = authorization();
    if (held) return held;
    if (await currentBase() !== context.target.baseSha) return rejected('block-for-human', 'delivery-base-changed');
    const tree = taskPath(context.task);
    await bindDeliveryWriter(tree, context.task.input, context.task.receipt);
    if ((await command('git', ['rev-parse', 'HEAD'], tree)).trim() !== context.target.sha) {
      return rejected('block-for-human', 'delivery-head-changed');
    }
    return authorization();
  }
  const resolveWorkflowBlob = createWorkflowBlobResolver({
    filename,
    repository: project.repository,
    operationId: workflowId,
    project,
    managed,
  });

  function githubFor(context) {
    const {task, target} = context;
    const {input} = task;
    return githubFactory(() => ({project, managed, ...(resolveWorkflowBlob && {resolveWorkflowBlob}), approvalFile,
      pathPolicy: managed.pathPolicy, workflowId: threadId, workspaceIdentity: input.workspaceIdentity, branch: input.branch,
      sessionId: input.sessionId, candidateSha: target.sha, worktreePath: taskPath(task), allowMovedLocalHead: true}));
  }

  const reviewRespectsSeverity = version => !['v1', 'v2'].includes(version);
  const reviewHonorsRiskAcceptance = version => typeof version === 'string' && !['v1', 'v2', 'v3'].includes(version);
  const candidateReviewVersion =
    request.gateManifest?.entries?.find(entry => entry.id === 'candidate-review')?.implementationVersion;
  const mergeReviewVersion =
    request.gateManifest?.entries?.find(entry => entry.id === 'merge-review')?.implementationVersion;
  const candidateReviewRespectsSeverity = reviewRespectsSeverity(candidateReviewVersion);
  const mergeReviewRespectsSeverity = reviewRespectsSeverity(mergeReviewVersion);
  const mergeReviewHonorsRiskAcceptance = reviewHonorsRiskAcceptance(mergeReviewVersion);

  async function reviewFeedback(context, operationId, {structured = false, respectSeverity = false, honorRiskAcceptance = false} = {}) {
    const {target} = context;
    const store = openProjectStore(filename, {readOnly: true});
    try {
      const thread = store.communicationThread(threadId);
      const records = store.issueDelegations(threadId);
      const containerId = thread?.containerId ?? request.containerId;
      if (!isIssueReviewEnabled(store, target.repository, containerId)) {
        return {verdict: 'block-for-human', reason: 'review-disabled'};
      }
      const record = records.find(record => record.operationId === operationId &&
        record.owner.runId === runId && record.owner.mainSessionId === thread?.sessionId);
      if (!record?.assignee || record.scope.baseSha !== target.sha || record.scope.review?.diffBaseSha !== target.baseSha ||
          !independentReviewer(records, record, record.assignee.sessionId)) return {verdict: 'wait', reason: 'review-target-changed'};
      let review = issueReviewStatus(store, records, record, target.sha, containerId);
      let persistedInStore = review.status === 'completed';
      let conclusion = persistedInStore ? record.reviewReceipt.conclusion : undefined;
      if (review.status !== 'completed') {
        // A 4330 outage must not hide a valid report in the original Orca Run inbox.
        const receipt = await collectReviewMail(store, thread, {}, (_assignment, observed) => {
          conclusion ??= observed;
          return {duplicate: false};
        }, {operationId});
        if (!conclusion && (receipt.unavailable || receipt.incomplete)) return {verdict: 'read-unavailable', reason: 'review-mail-unavailable'};
        if (conclusion) {
          const latestThread = store.communicationThread(threadId);
          const latestRecords = store.issueDelegations(threadId);
          const latestRecord = latestRecords.find(latest => latest.status !== 'withdrawn' && sameReportAssignment(latest, record));
          if (latestThread?.sessionId !== thread.sessionId ||
              !latestRecord ||
              !independentReviewer(latestRecords, record, record.assignee.sessionId)) {
            return {verdict: 'wait', reason: 'review-target-changed'};
          }
          const latestReview = issueReviewStatus(store, latestRecords, latestRecord, target.sha,
            latestThread.containerId ?? request.containerId);
          persistedInStore = latestReview.status === 'completed';
          if (persistedInStore) conclusion = latestRecord.reviewReceipt.conclusion;
          review = persistedInStore ? latestReview : {...review, status: 'completed'};
        }
      }
      const evaluation = evaluateReviewFeedback(target, {...review, findings: conclusion?.findings}, {respectSeverity});
      if (honorRiskAcceptance && evaluation.verdict === 'reject-to-author' && review.status === 'completed') {
        const acceptance = context.reviewRiskAcceptance;
        if (acceptance && typeof acceptance === 'object' && acceptance.delegationId === record.operationId) {
          const validated = validateReviewRiskAcceptance(
            {repository: target.repository, sha: acceptance.sha, decisionId: acceptance.decisionId, reason: acceptance.reason},
            {repository: target.repository, sha: target.sha},
          );
          if (validated.valid) {
            const {blocking, advisory} = respectSeverity
              ? partitionReviewFindings(conclusion?.findings)
              : {blocking: conclusion?.findings ?? [], advisory: []};
            return {
              verdict: 'pass',
              receipt: {
                kind: 'review-risk-accepted',
                delegationId: record.operationId,
                sha: target.sha,
                decisionId: validated.decision.decisionId,
                reason: validated.decision.reason,
                blockingFindings: blocking.length,
                advisoryFindings: advisory.length,
              },
            };
          }
        }
      }
      if (!structured) {
        return {...evaluation,
          ...(evaluation.verdict === 'reject-to-author' && conclusion?.findings?.length &&
            {summary: conclusion.findings.map(f => f.path + ':' + f.line + ' ' + f.impact).join('\n')})};
      }
      const {blocking, advisory} = respectSeverity
        ? partitionReviewFindings(conclusion?.findings)
        : {blocking: conclusion?.findings ?? [], advisory: []};
      if (evaluation.verdict === 'pass') {
        if (respectSeverity && advisory.length > 0) {
          return {
            ...evaluation,
            receipt: {
              kind: 'review',
              delegationId: record.operationId,
              sha: target.sha,
              advisoryFindings: advisory.length,
              persistedInStore,
            },
          };
        }
        return evaluation;
      }
      if (evaluation.verdict !== 'reject-to-author') return evaluation;
      const compacted = compactReviewFindings(blocking);
      return {
        ...evaluation,
        summary: formatReviewSummary(compacted),
        receipt: {
          kind: 'review',
          delegationId: record.operationId,
          sha: target.sha,
          ...compacted,
          ...(respectSeverity && advisory.length > 0 ? {advisoryFindings: advisory.length} : {}),
        },
      };
    } finally { store.close(); }
  }

  function checkVerdict(context, result, {includeFailureReceipt = false} = {}) {
    if (result.status === 'read-unavailable') {
      return {
        verdict: 'read-unavailable',
        reason: 'verification-read-unavailable',
        ...(result.summary && {summary: result.summary}),
      };
    }
    if (result.head !== context.target.sha) return {verdict: 'wait', reason: 'verification-target-changed'};
    if (result.status === 'config-drift') {
      return {
        verdict: 'block-for-human',
        reason: result.reason ?? 'project-ci-config-drift',
        ...(result.summary && {summary: result.summary}),
      };
    }
    if (result.status === 'failed') {
      return {
        verdict: 'reject-to-author',
        reason: result.summary ?? 'verification-failed',
        ...(includeFailureReceipt && {receipt: {kind: 'verification', checkUrl: result.checkUrl ?? null}}),
      };
    }
    if (result.status === 'stale') return {verdict: 'block-for-human', reason: result.summary ?? 'verification-stale'};
    if (result.status !== 'passed' || result.verification?.baseSha !== context.target.baseSha) {
      return {verdict: 'wait', reason: result.summary ?? 'verification-pending'};
    }
    return {verdict: 'pass', receipt: result.verification};
  }

  function repairFor(context) {
    const previous = context.previousPublication;
    return previous?.pr && previous.sha !== context.target.sha ? {pr: previous.pr, previousSha: previous.sha} : undefined;
  }

  const reads = {
    async 'candidate-base'(context) {
      const {task, target} = context;
      if (await currentBase() !== target.baseSha) return {verdict: 'wait', reason: 'base-observation-changed'};
      try {
        await command('git', ['--no-replace-objects', 'merge-base', '--is-ancestor', target.baseSha, target.sha], taskPath(task));
      } catch (error) {
        if ([1, 128].includes(error.code)) return {verdict: 'reject-to-author', reason: 'candidate-must-sync-base'};
        throw error;
      }
      return withStore(store => {
        const containerId = store.communicationThread(threadId)?.containerId ?? request.containerId;
        return isIssueReviewEnabled(store, target.repository, containerId) ? {verdict: 'pass'} :
          {verdict: 'wait', reason: 'review-disabled'};
      }, {readOnly: true});
    },
    'candidate-review': context => reviewFeedback(context, context.stageOutcomes['review-dispatch']?.receipt?.operationId, {
      structured: context.gate.implementationVersion !== 'v1',
      respectSeverity: reviewRespectsSeverity(context.gate.implementationVersion),
      honorRiskAcceptance: reviewHonorsRiskAcceptance(context.gate.implementationVersion),
    }),
    'merge-review': context => reviewFeedback(context, context.review?.operationId, {
      structured: context.gate.implementationVersion !== 'v1',
      respectSeverity: reviewRespectsSeverity(context.gate.implementationVersion),
      honorRiskAcceptance: reviewHonorsRiskAcceptance(context.gate.implementationVersion),
    }),
    async 'publication-readback'(context) {
      const {target, task} = context;
      const receipt = await githubFor(context).confirmCreatedPublication(task.input, target.sha, target.pr);
      if (receipt.status === 'confirmed' && receipt.pr === target.pr && receipt.head === target.sha &&
          receipt.remoteHead === target.sha) return {verdict: 'pass'};
      if (receipt.status === 'conflict') return {verdict: 'block-for-human', reason: receipt.reason};
      return {verdict: 'read-unavailable', reason: receipt.reason};
    },
    async 'candidate-verification'(context) {
      const {target, task} = context;
      return checkVerdict(context, await githubFor(context).inspectCandidate(task.input, target.pr, target.sha),
        {includeFailureReceipt: context.gate.implementationVersion !== 'v1'});
    },
    async 'verified-rerun'(context) {
      const {target, task, verification} = context;
      const version = context.gate.implementationVersion;
      return checkVerdict(context, await githubFor(context).inspectVerificationRerun(task.input, target.pr, target.sha, verification,
        {preserveReadFailure: version !== 'v1'}),
      {includeFailureReceipt: !['v1', 'v2'].includes(version)});
    },
  };
  const effects = {
    'review-dispatch': {
      async dispatch(key, context) {
        const result = await withAsyncStore(store => advanceReview(store, registration(context.task),
          {sha: context.target.sha, reportId: context.target.reportId, diffBaseSha: context.target.baseSha},
          {operationKey: key, respectSeverity: candidateReviewRespectsSeverity, async beforeReviewLaunch() {
            let hold;
            try { hold = await assertMayWrite(context); }
            catch (error) { hold = rejected('read-unavailable', error.message); }
            if (hold) throw Object.assign(new Error(hold.error.reason), {
              reviewGateRefusal: {status: hold.error.verdict, reason: hold.error.reason},
            });
          }}));
        if (result.status === 'assigned') return applied({operationId: result.operationId});
        if (result.status === 'read-unavailable') return rejected('read-unavailable', result.reason ?? 'review-read-unavailable');
        if (result.status === 'block-for-human') return rejected(result.status, result.reason);
        if (result.status === 'review-disabled') return rejected('read-unavailable', result.status);
        if (result.status === 'candidate-changed') return rejected('block-for-human', result.status);
        return pending();
      },
      async reconcile(key, context) {
        const receipt = await withAsyncStore(store => reconcileDeliveryCandidateReview(store, registration(context.task), key));
        if (receipt?.status === 'unsent') return {status: 'unsent', reason: 'review-substage-unsent'};
        return receipt ? applied(receipt) : pending();
      },
    },
    'push-initial-candidate': {
      async dispatch(_key, context) {
        const {task, target} = context;
        if (target.pr) return applied({head: target.sha, observedPr: target.pr});
        const receipt = await githubFor(context).pushInitialCandidate(task.input, target.sha);
        return receipt.head === target.sha ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {task, target} = context;
        if (target.pr) return applied({head: target.sha, observedPr: target.pr});
        const receipt = await githubFor(context).reconcileInitialPush(task.input, target.sha);
        return readback(receipt, observed => observed.remoteHead === target.sha, () => ({head: target.sha}));
      },
    },
    'publish-candidate': {
      async dispatch(key, context) {
        const {task, target, previousPublication} = context;
        if (previousPublication?.sha === target.sha && target.pr) return this.reconcile(key, context);
        const github = githubFor(context);
        const initial = !context.previousPublication && !target.pr;
        const prepared = context.stageOutcomes['push-initial-candidate']?.receipt;
        const receipt = await github.publishCandidate(task.input, target.sha, repairFor(context),
          initial ? {...prepared, recordCreatedPr: true} : undefined);
        if (receipt.status === 'created') {
          // Persist the exact PR from the create reply even if the follow-up read is temporarily unavailable.
          return applied({pr: receipt.pr, head: target.sha, needsReadback: true});
        }
        return receipt.head === target.sha && Number.isSafeInteger(receipt.pr) && receipt.pr > 0 &&
          (target.pr === null || target.pr === receipt.pr) ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {task, target} = context;
        const github = githubFor(context);
        const repair = repairFor(context);
        const receipt = await (repair ? github.reconcilePublication(task.input, target.sha, repair) :
          target.pr ? github.confirmCreatedPublication(task.input, target.sha, target.pr) :
            github.reconcileInitialPublication(task.input, target.sha));
        return readback(receipt, observed => observed.head === target.sha && observed.remoteHead === target.sha &&
          observed.pr > 0 && (target.pr === null || observed.pr === target.pr), ({pr, head}) => ({pr, head}));
      },
    },
    'verification-rerun': {
      async dispatch(_key, context) {
        const {task, target, verification, approval} = context;
        if (!verification || verification.baseSha !== target.baseSha) return rejected('block-for-human', 'verification-baseline-mismatch');
        return applied(await githubFor(context).requestVerificationRerun(task.input, approval, target.pr, target.sha, verification));
      },
      async reconcile(_key, context) {
        const {task, target, verification} = context;
        const receipt = await githubFor(context).reconcileVerificationRequest(task.input, target.pr, target.sha, verification);
        return receipt ? applied(receipt) : pending();
      },
    },
    'merge-candidate': {
      async dispatch(_key, context) {
        const {task, target, approval, verification} = context;
        const receipt = await githubFor(context).mergeCandidate({...task.input, approval, verification}, target.pr, target.sha,
          {beforeWrite: async () => {
            if ((await reviewFeedback(context, context.review?.operationId, {
              respectSeverity: mergeReviewRespectsSeverity,
              honorRiskAcceptance: mergeReviewHonorsRiskAcceptance,
            })).verdict !== 'pass') {
              throw Object.assign(new Error('合并前审查证据已变化'), {conflictReason: 'review-changed-before-merge'});
            }
          }});
        return SHA.test(receipt.mergeSha ?? '') ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {task, target, approval} = context;
        const receipt = await githubFor(context).reconcileMerge(task.input, approval);
        return readback(receipt, observed => observed.pr === target.pr && observed.head === target.sha &&
          SHA.test(observed.mergeSha ?? ''), ({mergeSha}) => ({mergeSha}));
      },
    },
    'author-feedback': {
      async dispatch(key, context) {
        const {task} = context;
        const worktreePath = taskPath(task);
        const expected = await bindDeliveryWriter(worktreePath, task.input, task.receipt);
        const wellFormedFeedback = !['v1', 'v2'].includes(context.gate?.implementationVersion);
        const result = await sendAuthorFeedback(task.input, feedbackFor(key, context), {worktreePath, receiptDir,
          wellFormedFeedback,
          checkWriter: () => checkFeedbackWriter(worktreePath, task.input, expected),
          resolveCoordinator: () => resolveCoordinator(task.input.workflowId, worktreePath)});
        const id = result?.messageId;
        return typeof id === 'string' && id ? applied({status: 'confirmed', messageId: id}) : pending();
      },
      async reconcile(key, context) {
        const {task} = context;
        const wellFormedFeedback = !['v1', 'v2'].includes(context.gate?.implementationVersion);
        const result = await reconcileAuthorFeedback(task.input, feedbackFor(key, context), {
          worktreePath: taskPath(task), receiptDir, wellFormedFeedback,
        });
        return result.status === 'confirmed' ? applied(result) : pending();
      },
    },
  };

  function feedbackFor(key, {target, feedback, task, round, gate, repairHistory, repeat}) {
    const reason = feedback?.reason;
    const base = {key, sha: target.sha, pr: target.pr, checkUrl: null, summary: feedback?.summary ?? reason ?? '候选门禁拒绝',
      ...(reason === 'candidate-must-sync-base' && {baseDrift: {sha: target.sha, baseSha: task.input.baseSha,
        remoteBaseSha: target.baseSha, baseBranch: project.baseBranch, round}})};
    if (gate?.implementationVersion === 'v1') return base;
    const receipt = feedback?.receipt;
    const checkUrl = receipt?.kind === 'verification' ? (receipt.checkUrl ?? null) : null;
    const pathGate = receipt?.kind === 'path-gate' ? receipt.pathGate : undefined;
    const reviewFeedback = receipt?.kind === 'review' ? receipt : undefined;
    const includeRepairMemory = !['v1', 'v2'].includes(gate?.implementationVersion);
    return {
      ...base,
      checkUrl,
      ...(pathGate ? {pathGate} : {}),
      ...(reviewFeedback ? {reviewFeedback} : {}),
      ...(includeRepairMemory && Array.isArray(repairHistory) && repairHistory.length > 0 ? {repairHistory} : {}),
      ...(includeRepairMemory && repeat && typeof repeat === 'object' ? {repeat} : {}),
    };
  }

  const providers = implementationPins.map(gate => {
    const {id, kind} = gate;
    if (kind === 'side-effect') return {...gate, provider: id,
      async dispatch(key, context) {
        let hold;
        try { hold = await assertMayWrite(context); }
        catch (error) { return rejected('read-unavailable', error.message); }
        if (hold) return hold;
        try { return await effects[id].dispatch(key, context); }
        catch (error) { return effectError(error, context.gate); }
      },
      reconcile: (key, context) => effects[id].reconcile(key, context),
    };
    async function evaluate(context) {
      const result = await reads[id](context);
      const {repository, pr, branch, sha, baseSha, policyDigest} = context.target;
      return {...result, repository, pr, branch, sha, baseSha, policyDigest,
        evidenceId: digest([repository, pr, branch, sha, baseSha, policyDigest, id, result]), expiresAt: Date.now() + 60_000};
    }
    async function watch(context) {
      const read = async () => {
        const {expiresAt, ...observed} = await evaluate(context);
        return observed;
      };
      const {expiresAt, ...prior} = context.prior;
      await watchForChange(read, prior, {intervalMs: CHECK_INTERVAL_MS});
      return evaluate(context);
    }
    return {...gate, evaluate, watch};
  });

  return {
    ...deliveryCoreActivities({filename, workflowId, threadId, repository: request.repository, runId,
      manifest: request.gateManifest, providers}),
    async bindDeliveryCore(task) {
      checkRun();
      const tree = taskPath(task);
      await bindDeliveryWriter(tree, task.input, task.receipt);
      await mkdir(path.dirname(approvalFile), {recursive: true, mode: 0o700});
      const relative = path.relative(await realpath(tree), await realpath(path.dirname(approvalFile)));
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        throw new Error('状态和人工决定目录必须位于候选工作区之外');
      }
      await attachIssueConversation({workflowId: threadId, sessionId: task.input.sessionId});
      return withStore(store => store.transaction(() => {
        const thread = store.communicationThread(threadId);
        const reservation = store.operation(request.repository, workflowId);
        if (!thread || thread.repository !== request.repository.toLowerCase() || thread.issue !== request.issue ||
            reservation?.engineVersion !== 'v2' || reservation.runId !== runId ||
            (thread.continuation && (thread.continuation.intakeRunId !== runId || thread.continuation.sessionId !== thread.sessionId))) {
          throw new Error('续办会话不属于原 v2 工单 Run');
        }
        if (!thread.continuation) {
          store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: thread.sessionId,
            ...(thread.sessionId === task.input.sessionId && {workspaceIdentity: task.input.workspaceIdentity})}});
        }
        return {sessionId: thread.sessionId};
      }));
    },
    async watchDeliveryTarget(task, prior) {
      checkRun();
      const tree = taskPath(task);
      let latest, failed;
      await watchForChange(async () => {
        try {
          const candidate = await readCandidate(task.input, task.input.baseSha, tree);
          if (!candidate && !prior) return null;
          const sha = candidate?.sha ?? (await command('git', ['rev-parse', 'HEAD'], tree)).trim();
          const reportId = candidate?.reportId ?? (sha === prior?.sha ? prior.reportId : undefined);
          latest = {repository: request.repository, pr: prior?.pr ?? null, branch: task.input.branch,
            sha, reportId, baseSha: await currentBase(), policyDigest};
          return latest;
        } catch (error) {
          failed = error;
          throw error;
        }
      }, prior, {intervalMs: CANDIDATE_INTERVAL_MS});
      if (failed) throw failed;
      return latest ?? null;
    },
  };
}
