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
    const { sha, pr, approval, verification, delivery } = ctx;
    const { runId } = run;

    function approvalEvidence(decision) {
      const wait = store.latestResolvedWait(runId, 'awaiting_approval');
      const res = wait?.resolution;
      return wait?.kind === 'approval' && res?.action === 'approve' &&
        res.decisionId === decision.decisionId && res.pr === pr && res.sha.toLowerCase() === sha &&
        res.repository.toLowerCase() === run.repository.toLowerCase() && decision.sha === sha && decision.pr === pr &&
        decision.repository === run.repository ? 'confirmed' : 'conflict';
    }

    function markWrite(action) {
      const live = store.getRun(runId);
      if (live?.status !== 'running' || live.currentStep !== step.stepId || live.context.sha !== sha) {
        conflict('写入前 Run 或候选已变化');
      }
      const current = store.getStep(runId, step.stepId);
      const pendingOpKey = ['merge', 'rerun'].includes(action) ? current.pendingOpKey : [action, runId, sha].join(':');
      if (!pendingOpKey) conflict('缺少外部操作键');
      store.upsertStep({ ...current, pendingOpKey, pendingOpMeta: { sent: action } });
    }

    function bound() {
      const session = store.listAgentSessions(runId).find(s => s.handleId === ctx.coderHandleId);
      if (!delivery || !session?.workspaceKey || session.worktreePath !== ctx.worktreePath ||
          session.branch !== ctx.branch || delivery.profile.repository !== run.repository) conflict('交付工作树或项目绑定不符');
      const { profile, workflowId, managed } = delivery;
      const project = registry.get(run.repository);
      if (project?.state !== 'active' || project.repositoryId !== managed.repositoryId ||
          project.workflowBlob !== managed.workflowBlob || projectDigest(project.profile) !== projectDigest(profile)) {
        conflict('项目登记或 CI 绑定已变化');
      }
      const input = {
        workflowId, repository: run.repository, issue: ctx.issue, branch: ctx.branch, baseBranch: ctx.baseBranch,
        profileDigest: projectDigest(profile), workspaceIdentity: session.workspaceKey, sessionId: session.sessionId,
        pathPolicyDigest: ctx.pathPolicy.digest, pathMode: ctx.pathPolicy.mode, verifyForMerge: true,
        approval, verification,
      };
      const activities = activitiesFor(() => ({
        ...input, project: profile, managed, pathPolicy: ctx.pathPolicy, candidateSha: sha,
        worktreePath: ctx.worktreePath, approvalEvidence, markWrite,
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

    async function readChecks() {
      const { input, activities } = bound();
      const checks = step.stepId === 'rechecking'
        ? await activities.inspectVerificationRerun(input, pr, sha, verification)
        : await activities.inspectCandidate(input, pr, sha);
      if (checks == null) return { status: 'unknown' };
      const proof = checks.verification;
      if (checks.status === 'passed' && (!proof || proof.headSha !== sha || proof.pr !== pr ||
          proof.repository !== run.repository || !Number.isSafeInteger(proof.runId) || !Number.isSafeInteger(proof.attempt))) {
        conflict('CI 缺少与候选一致的验证回执');
      }
      return { ...checks, runId: proof?.runId, attempt: proof?.attempt, failureSummary: checks.summary, checks: [checks] };
    }

    async function triggerRerun() {
      const { input, activities } = bound();
      const baseSha = await readBaseSha(run.repository, ctx.baseBranch);
      const result = sent === 'rerun'
        ? confirmed(await activities.reconcileVerificationRequest(input, pr, sha, verification))
        : await activities.requestVerificationRerun(input, approval, pr, sha, verification);
      return { runId: result.runId, attempt: result.expectedAttempt, baseSha };
    }

    async function mergePullRequest() {
      const { input, activities } = bound();
      return sent === 'merge' ? confirmed(await activities.reconcileMerge(input, approval))
        : activities.mergeCandidate(input, pr, sha);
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
      readChecks: operation(readChecks), triggerRerun: operation(triggerRerun), mergePullRequest: operation(mergePullRequest),
    };
  }

  return { forRun };
}
