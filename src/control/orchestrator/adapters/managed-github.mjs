import { githubActivitiesFor } from '../../../github/activities.mjs';
import { refTip } from '../../../github/project-remote.mjs';
import { projectDigest } from '../../../domain/project.mjs';
import { SHA_PATTERN } from '../../../platform/contracts/orchestration.mjs';

function conflict(message) {
  throw Object.assign(new Error(message), { retryable: false, code: 'delivery-binding-conflict' });
}

function confirmed(receipt) {
  if (receipt.status === 'conflict') conflict(receipt.reason ?? '外部回执冲突');
  if (receipt.status !== 'confirmed') throw new Error('原操作回执尚未确认');
  return receipt;
}

// The daemon and the CLI share the same publication, path, CI and merge checks.
// Only the daemon can supply the local capability backed by a resolved SQLite Wait.
export function managedGitHub(registry, { activitiesFor = githubActivitiesFor, readRef = refTip } = {}) {
  const store = registry.orchestrator;

  function forRun(run, step) {
    const ctx = run.context;
    const { sha, pr, verification, delivery } = ctx;
    // SQLite uses the case-folded key. Preserve the registered spelling for
    // GitHub's workflow evidence after checking the original repository.
    const registered = delivery?.profile?.repository;
    const matchesRun = name => typeof name === 'string' && name.toLowerCase() === run.repository.toLowerCase();
    const approval = matchesRun(ctx.approval?.repository) && matchesRun(registered)
      ? { ...ctx.approval, repository: registered } : ctx.approval;
    const { runId } = run;

    function approvalEvidence(decision) {
      const wait = store.latestResolvedWait(runId, 'awaiting_approval');
      const res = wait?.resolution;
      return wait?.kind === 'approval' && res?.action === 'approve' &&
        res.decisionId === decision.decisionId && res.pr === pr && typeof res.sha === 'string' &&
        res.sha.toLowerCase() === sha && typeof res.repository === 'string' &&
        res.repository.toLowerCase() === run.repository.toLowerCase() && decision.sha === sha && decision.pr === pr &&
        matchesRun(decision.repository) ? 'confirmed' : 'conflict';
    }

    function markWrite(action, mergeIntent) {
      const live = store.getRun(runId);
      if (live?.status !== 'running' || live.currentStep !== step.stepId || live.context.sha !== sha) {
        conflict('写入前 Run 或候选已变化');
      }
      const current = store.getStep(runId, step.stepId);
      const pendingOpKey = action === 'merge' ? mergeIntent?.operationKey :
        action === 'rerun' ? current.pendingOpKey : [action, runId, sha].join(':');
      if (action === 'merge') {
        mergeIntent?.signal?.throwIfAborted();
        if (current.pendingOpKey || pendingOpKey !== `merge:${runId}:${pr}:${sha}`) conflict('合并操作已发送或绑定不符');
      }
      if (!pendingOpKey) conflict('缺少外部操作键');
      store.upsertStep({ ...current, pendingOpKey, pendingOpMeta: { ...current.pendingOpMeta, sent: action } });
    }

    function bound(mergeIntent) {
      const session = store.listAgentSessions(runId).find(s => s.handleId === ctx.coderHandleId);
      if (!delivery || !session?.workspaceKey || session.worktreePath !== ctx.worktreePath ||
          session.branch !== ctx.branch || !matchesRun(registered)) conflict('交付工作树或项目绑定不符');
      const { profile, workflowId, managed } = delivery;
      const project = registry.get(run.repository);
      if (project?.state !== 'active' || project.repositoryId !== managed.repositoryId ||
          project.workflowBlob !== managed.workflowBlob || projectDigest(project.profile) !== projectDigest(profile)) {
        conflict('项目登记或 CI 绑定已变化');
      }
      const input = {
        workflowId, repository: registered, issue: ctx.issue, branch: ctx.branch, baseBranch: ctx.baseBranch,
        profileDigest: projectDigest(profile), workspaceIdentity: session.workspaceKey, sessionId: session.sessionId,
        pathPolicyDigest: ctx.pathPolicy.digest, pathMode: ctx.pathPolicy.mode, verifyForMerge: true,
        approval, verification,
      };
      const activities = activitiesFor(() => ({
        ...input, project: profile, managed, pathPolicy: ctx.pathPolicy, candidateSha: sha,
        worktreePath: ctx.worktreePath, approvalEvidence, markWrite: action => markWrite(action, mergeIntent),
      }));
      return { input, activities };
    }

    async function readBaseSha(repository, branch) {
      const head = await readRef(repository, branch);
      if (!SHA_PATTERN.test(head)) throw new Error('无法确认最新目标分支 SHA');
      return head;
    }

    const sent = step.pendingOpMeta?.sent;
    let prepared;
    async function pushCandidate() {
      const { input, activities } = bound();
      try {
        if (pr) {
          if (ctx.publishedSha === sha) conflict('返修须提交新候选');
          const repair = { pr, previousSha: ctx.publishedSha };
          prepared = sent === 'push'
            ? confirmed(await activities.reconcilePublication(input, sha, repair))
            : await activities.publishCandidate(input, sha, repair);
        } else if (sent === 'push' || sent === 'create-pr') {
          confirmed(await activities.reconcileInitialPush(input, sha));
          prepared = { head: sha };
        } else {
          prepared = await activities.pushInitialCandidate(input, sha);
        }
        return { ok: true, head: sha };
      } catch (error) {
        if (error.type === 'SensitivePathsBlocked' || error.type === 'BaseBranchDiverged') {
          return { rejected: true, reason: error.type, violations: error.details?.[0]?.violations };
        }
        throw error;
      }
    }

    async function ensurePullRequest() {
      const { input, activities } = bound();
      const receipt = pr ? prepared : sent === 'create-pr'
        ? confirmed(await activities.reconcileInitialPublication(input, sha))
        : await activities.publishCandidate(input, sha, undefined, prepared);
      if (!Number.isSafeInteger(receipt.pr) || receipt.pr < 1 || receipt.head !== sha) conflict('PR 与候选不符');
      return { ...receipt, url: 'https://github.com/' + run.repository + '/pull/' + receipt.pr };
    }

    async function readChecks({ runId: expectedRun, attempt, baseSha }) {
      const { input, activities } = bound();
      const checks = step.stepId === 'rechecking'
        ? await activities.inspectVerificationRerun(input, pr, sha, verification)
        : await activities.inspectCandidate(input, pr, sha);
      if (checks == null) return { status: 'unknown' };
      const proof = checks.verification;
      if (checks.status === 'passed' && (!proof || proof.headSha !== sha || proof.pr !== pr ||
          proof.repository !== registered || !Number.isSafeInteger(proof.runId) || proof.runId < 1 ||
          !Number.isSafeInteger(proof.attempt) || proof.attempt < 1 ||
          (expectedRun != null && (proof.runId !== expectedRun || proof.attempt !== attempt || proof.baseSha !== baseSha)))) {
        conflict('CI 缺少与候选一致的验证回执');
      }
      return { ...checks, runId: proof?.runId, attempt: proof?.attempt, failureSummary: checks.summary, checks: [checks] };
    }

    async function triggerRerun({ ciRunId, expectedAttempt, baseSha, pendingOpKey }) {
      const { input, activities } = bound();
      if (verification?.runId !== ciRunId || verification.attempt + 1 !== expectedAttempt ||
          !SHA_PATTERN.test(baseSha) || !SHA_PATTERN.test(verification.baseSha)) conflict('重测与原验证运行、尝试次数或目标基点不符');
      const result = pendingOpKey
        ? await activities.reconcileVerificationRequest(input, pr, sha, verification)
        : await activities.requestVerificationRerun(input, approval, pr, sha, verification);
      if (result?.status === 'pending') return { pending: true };
      if (pendingOpKey) confirmed(result);
      else if (result?.status !== 'requested') conflict('重测请求回执无效');
      if (result.runId !== ciRunId || result.expectedAttempt !== expectedAttempt) conflict('重测回执与原操作不符');
      return { runId: result.runId, attempt: result.expectedAttempt, baseSha };
    }

    async function prepareMerge({ pendingOpKey, baseSha, operationKey, signal }) {
      const { input, activities } = bound({ operationKey, signal });
      if (approval?.action !== 'approve' || approvalEvidence(approval) !== 'confirmed') conflict('批准决定已失效');
      // A completed merge may have advanced the base. On recovery consult only
      // the original PR receipt, never the write path or a replacement base.
      if (pendingOpKey) {
        const receipt = await activities.reconcileMerge(input, approval);
        if (receipt?.status === 'pending') return { pending: true };
        confirmed(receipt);
        if (!SHA_PATTERN.test(receipt.mergeSha) ||
            (receipt.repository !== undefined && !matchesRun(receipt.repository)) ||
            (receipt.pr !== undefined && receipt.pr !== pr) ||
            (receipt.head !== undefined && receipt.head !== sha) ||
            (receipt.baseBranch !== undefined && receipt.baseBranch !== ctx.baseBranch)) {
          conflict('合并回执与原操作不符');
        }
        return { reconciled: true, mergeSha: receipt.mergeSha };
      }
      if (await readBaseSha(run.repository, ctx.baseBranch) !== baseSha) {
        return { blocked: true, reason: '目标分支已变化，须重新核对并重测' };
      }
      // mergeCandidate still has read-only checks. markWrite persists the key
      // after the last read, immediately before the actual PUT.
      return { persistsOnSend: true, commit: operation(async () => {
        const receipt = await activities.mergeCandidate(input, pr, sha);
        if (!SHA_PATTERN.test(receipt?.mergeSha)) return { pending: true };
        return { mergeSha: receipt.mergeSha };
      }) };
    }

    // Keep GitHub-specific failure types out of the scheduler. A lost POST is read back.
    function operation(call) {
      return async (...args) => {
        try { return await call(...args); }
        catch (error) {
          if (error.conflictReason || (error.nonRetryable && error.type !== 'VerificationRerunUncertain')) {
            error.retryable = false;
          }
          throw error;
        }
      };
    }
    return {
      readBaseSha, pushCandidate: operation(pushCandidate), ensurePullRequest: operation(ensurePullRequest),
      readChecks: operation(readChecks), triggerRerun: operation(triggerRerun), prepareMerge: operation(prepareMerge),
    };
  }

  return { forRun };
}
