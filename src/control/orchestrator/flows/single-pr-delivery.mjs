import { SHA_PATTERN, validateWaitResolution } from '../../../platform/contracts/orchestration.mjs';
import { reviewAcceptanceIds } from '../../../domain/issue-card.mjs';
import { validReviewChecks } from '../../../domain/issue-review.mjs';
import {
  DEFAULT_MAX_REVIEW_ROUNDS,
  evaluateCandidateDrift,
  evaluateReviewOutcome,
  validReviewFindings,
} from '../../../domain/orchestrator-kernel.mjs';

const STAGES = Object.freeze([
  { stepId: 'opening', label: '建树并启动执行会话', stageGroup: 'coding', kind: 'agent', dependsOn: [] },
  { stepId: 'coding', label: '等待执行会话交卷', stageGroup: 'coding', kind: 'agent', dependsOn: ['opening'] },
  { stepId: 'reviewing', label: '独立审查', stageGroup: 'review', kind: 'agent', dependsOn: ['coding'] },
  { stepId: 'publishing', label: '路径门禁与发布 PR', stageGroup: 'ci', kind: 'action', dependsOn: ['reviewing'] },
  { stepId: 'checking_ci', label: '首轮 CI 检查', stageGroup: 'ci', kind: 'action', dependsOn: ['publishing'] },
  { stepId: 'awaiting_approval', label: '等待人工合并批准', stageGroup: 'approval', kind: 'wait', dependsOn: ['checking_ci'] },
  { stepId: 'rechecking', label: '合并前最新基线重测', stageGroup: 'ci', kind: 'action', dependsOn: ['awaiting_approval'] },
  { stepId: 'merging', label: '执行合并并回读 mergeSha', stageGroup: 'merge', kind: 'action', dependsOn: ['rechecking'] },
]);

function checkCiResponse(checks) {
  if (checks?.status === 'pending') return { status: 'wait', keepAttempt: true, retryAfterMs: 5_000 };
  if (checks?.status === 'passed' || checks?.status === 'failed') return null;
  return { status: 'failed', error: { code: 'invalid-ci-status', message: '未取得有效 CI 结论，已停止交付' } };
}

// The private author report travels with the transition, never with its public
// step output or event. A new SHA cannot inherit evidence or a risk decision.
function candidateContext(ctx, { output, result }) {
  const sha = output.nextSha ?? output.sha;
  const update = { sha, baseSha: output.baseSha, reportId: output.reportId,
    approval: null, riskAcceptance: null, reviewRedispaches: 0 };
  if (ctx.delivery) {
    const { candidateEvidence, ...delivery } = ctx.delivery;
    if (result?.candidateEvidence) delivery.candidateEvidence = { sha, text: result.candidateEvidence };
    update.delivery = delivery;
  }
  return update;
}

function reviewRecord(ctx, fields) {
  return {
    name: 'review', kind: 'review',
    payload: {
      sha: ctx.sha, expectedCriteria: reviewAcceptanceIds(ctx.delivery?.reviewCard),
      round: (ctx.reviewRounds ?? 0) + 1, maxRounds: ctx.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS,
      blocking: [], advisory: [], checks: [], ...fields,
    },
  };
}

function reviewDisposition(ctx) {
  if (ctx.riskAcceptance && ctx.riskAcceptance.sha === ctx.sha) {
    const { decisionId, reason, decidedBy } = ctx.riskAcceptance;
    return { status: 'waived', source: 'human', decisionId, reason, decidedBy,
      note: `人工已接受审查风险（${decisionId}）· ${reason}` };
  }
  if (!ctx.requireReview) return { status: 'waived', source: 'auto', note: '已跳过独立审查' };
  if (ctx.delivery && !reviewAcceptanceIds(ctx.delivery.reviewCard).length) {
    return { status: 'pending', source: 'agent', note: '旧任务缺少冻结验收项，请核对原审查证据' };
  }
  return { status: 'pass', source: 'agent', note: '独立审查通过' };
}

function resetForStage(fromStageId, extra = {}) {
  const index = STAGES.findIndex(stage => stage.stepId === fromStageId);
  return STAGES.slice(index).map((stage, offset) => ({
    ...stage,
    status: 'pending',
    attempt: 0,
    output: null,
    error: null,
    pendingOpKey: null,
    pendingOpMeta: null,
    nextRetryAt: null,
    startedAt: null,
    finishedAt: null,
    ...(offset === 0 ? extra : {}),
  }));
}

/**
 * Core Flow #1: Single-PR Automated Delivery (replaces 1,133-line deliveryCoreV2).
 * 8 delivery stages + review round circuit-breaker + SHA drift auto-reset + structured feedback.
 */
export const singlePrDeliveryFlow = {
  type: 'single-pr-delivery',
  version: 1,

  initialPlan(input, configSnapshot = {}) {
    const maxReviewRounds = input.maxReviewRounds ?? configSnapshot.maxReviewRounds ?? DEFAULT_MAX_REVIEW_ROUNDS;
    return {
      context: {
        issue: input.issue ?? null,
        title: input.title ?? (input.issue ? `Issue #${input.issue}` : '单 PR 自动交付'),
        baseBranch: input.baseBranch ?? configSnapshot.baseBranch ?? 'main',
        branch: input.branch ?? null,
        cwd: input.cwd ?? null,
        worktreePath: input.worktreePath ?? null,
        brief: input.brief ?? '',
        pathPolicy: input.pathPolicy ?? configSnapshot.pathPolicy ?? null,
        maxReviewRounds,
        reviewRounds: 0,
        reviewRedispaches: 0,
        riskAcceptance: null,
        sha: null,
        baseSha: null,
        pr: null,
        ciRunId: null,
        ciAttempt: 1,
        approval: null,
        mergeSha: null,
        repairHistory: [],
        pendingFeedback: null,
        requireReview: input.requireReview ?? configSnapshot.requireReview ?? true,
      },
      steps: STAGES.map(stage => ({ ...stage, status: 'pending' })),
    };
  },

  async executeStep(step, run, { store, orca, github, withPool }, signal) {
    const ctx = run.context;
    if (github?.forRun) github = github.forRun(run, step);
    const requireAdapter = (adapter, name) => {
      if (!adapter) {
        throw Object.assign(new Error(`缺少必填编排适配器：${name}`), {
          retryable: false,
          code: 'adapter-not-configured',
        });
      }
      return adapter;
    };

    // 1. opening: spawn writable coder Agent session with exclusive worktree lock.
    if (step.stepId === 'opening') {
      requireAdapter(orca, 'orca');
      const res = await withPool('orca', () => orca.spawn({
        store, run, role: 'coder', writable: true,
        worktreePath: ctx.worktreePath,
        brief: ctx.brief,
        pendingOpKey: step.pendingOpKey ?? `open:${run.runId}`,
        signal,
      }));
      if (res.status === 'lock-wait') return res;
      if (res.status === 'cancelled') return { status: 'wait', keepAttempt: true, retryAfterMs: 1_000 };
      return {
        status: 'completed',
        output: {
          coderHandleId: res.session.handleId,
          sessionId: res.session.sessionId,
          worktreePath: res.session.worktreePath,
          branch: res.session.branch ?? ctx.branch,
        },
      };
    }

    const coderSession = store.listAgentSessions(run.runId).find(s => s.role === 'coder' && s.status !== 'released');

    // 2. coding: deliver any pending human-rejection feedback, then observe coder session.
    if (step.stepId === 'coding') {
      requireAdapter(orca, 'orca');
      if (!coderSession) return { status: 'failed', error: { message: '缺少执行会话句柄' } };
      if (ctx.pendingFeedback) {
        await withPool('orca', () => orca.send({
          store, session: coderSession,
          subject: ctx.pendingFeedback.subject,
          body: ctx.pendingFeedback.body,
          opKey: ctx.pendingFeedback.opKey,
        }));
        store.updateRun(run.runId, { context: { ...store.getRun(run.runId).context, pendingFeedback: null } });
      }
      const obs = await withPool('orca', () => orca.observe({
        store, session: coderSession, expectedId: run.externalRef ?? run.runId,
      }));
      if (obs.state === 'working') return { status: 'wait', keepAttempt: true, retryAfterMs: 3_000 };
      if (obs.state === 'stopped' || obs.state === 'stuck') {
        return {
          status: 'wait',
          escalateToParent: { role: 'coder', reason: obs.reason ?? obs.state },
          wait: {
            kind: 'user_input',
            binding: { reason: obs.reason, sessionId: coderSession.sessionId },
            card: {
              title: `执行会话异常/阻塞：${ctx.title}`,
              summary: obs.reason,
              binding: { runId: run.runId, sessionId: coderSession.sessionId },
              actions: [
                { id: 'resume', label: '原会话继续观察', style: 'primary' },
                { id: 'cancel', label: '取消交付', style: 'danger' },
              ],
            },
          },
        };
      }
      if (obs.state === 'candidate') {
        // Ignore stale duplicate candidate already rejected in repairHistory.
        const rejectedAlready = (ctx.repairHistory ?? []).some(entry => entry.sha === obs.sha && entry.reportId === obs.reportId);
        if (rejectedAlready) return { status: 'wait', keepAttempt: true, retryAfterMs: 3_000 };
        const baseSha = obs.baseSha ?? await withPool('github', () => requireAdapter(github, 'github').readBaseSha(run.repository, ctx.baseBranch));
        return {
          status: 'completed',
          candidateEvidence: obs.candidateEvidence,
          output: { sha: obs.sha, baseSha, branch: obs.branch ?? ctx.branch, reportId: obs.reportId },
        };
      }
      return { status: 'wait', keepAttempt: true, retryAfterMs: 3_000 };
    }

    // 3. reviewing: independent read-only review + severity grading + 3-round circuit breaker (#478 dead-reviewer recovery).
    if (step.stepId === 'reviewing') {
      // Old managed Runs could persist a disabled dispatch switch as a review exemption.
      if (!ctx.requireReview && orca?.reviewDispatchEnabled) {
        return {status: 'wait', keepAttempt: true, retryAfterMs: 0, setContext: {requireReview: true}};
      }
      if (!ctx.requireReview) {
        return { status: 'completed', output: { verdict: 'waived', skipped: true,
          reviewArtifact: reviewRecord(ctx, { status: 'waived', skipped: true, reason: '已跳过独立审查' }) } };
      }
      const riskAccepted = Boolean(ctx.riskAcceptance && ctx.riskAcceptance.sha === ctx.sha);
      if (riskAccepted) {
        return { status: 'completed', output: { verdict: 'waived', reason: 'review-risk-accepted' } };
      }
      requireAdapter(orca, 'orca');
      // Spawn read-only reviewer (lock-free!) if none active for current SHA.
      let reviewer = store.listAgentSessions(run.runId)
        .find(s => s.role === 'reviewer' && s.lastReportId !== `done:${ctx.sha}` && !['released', 'stopped'].includes(s.status));
      if (!reviewer && !step.pendingOpKey && orca.reviewDispatchEnabled?.(run.repository) === false) {
        // Pause new dispatches only. Existing sessions and uncertain launches still need reconciliation.
        return {status: 'wait', keepAttempt: true, retryAfterMs: 15_000, setContext: {reviewPaused: true}};
      }
      if (ctx.reviewPaused) {
        return {status: 'wait', keepAttempt: true, retryAfterMs: 0, setContext: {reviewPaused: false}};
      }
      if (!reviewer) {
        const spawned = await withPool('orca', () => orca.spawn({
          store, run, role: 'reviewer', writable: false,
          worktreePath: ctx.worktreePath,
          brief: `独立审查候选 ${ctx.sha}（基线 ${ctx.baseSha}）`,
          pendingOpKey: step.pendingOpKey ?? `review:${run.runId}:${ctx.sha}:${ctx.reviewRedispaches}`,
          signal,
        }));
        if (spawned.status === 'cancelled') return { status: 'wait', keepAttempt: true, retryAfterMs: 1_000 };
        reviewer = spawned.session;
      }
      const obs = await withPool('orca', () => orca.observe({ store, session: reviewer }));
      if (obs?.state === 'working') {
        return { status: 'wait', keepAttempt: true, retryAfterMs: 3_000, pendingOpKey: step.pendingOpKey ?? `review:${run.runId}:${ctx.sha}:${ctx.reviewRedispaches}` };
      }
      // #478 safeguard: malformed conclusion or dead reviewer -> bounded 1 auto-redispatch, then escalate to human!
      const required = reviewAcceptanceIds(ctx.delivery?.reviewCard);
      const stale = obs?.sha !== undefined && obs.sha !== ctx.sha;
      if (obs?.state !== 'review-done' || stale || !validReviewFindings(obs.findings) ||
          ((required.length || obs.checks !== undefined) && !validReviewChecks(obs.checks, required, obs.findings))) {
        const reason = stale ? '审查报告与当前候选 SHA 不符' : obs?.reason ?? '独立审查结论格式无效';
        await orca.release({ store, session: reviewer });
        if ((ctx.reviewRedispaches ?? 0) < 1) {
          return {
            status: 'wait',
            retryAfterMs: 1_000,
            pendingOpKey: null,
            setContext: { reviewRedispaches: (ctx.reviewRedispaches ?? 0) + 1 },
          };
        }
        return {
          status: 'wait',
          recordArtifacts: [reviewRecord(ctx, { status: 'pending', reason, reviewerSessionId: reviewer.sessionId })],
          escalateToParent: { role: 'reviewer', reason },
          wait: {
            kind: 'review_risk',
            binding: { repository: run.repository, sha: ctx.sha, reason },
            card: {
              title: `独立审查异常中断（${obs?.state === 'stopped' ? 'stopped' : 'malformed-report'}）`,
              summary: `审查员连续异常：${reason}`,
              binding: { repository: run.repository, sha: ctx.sha },
              actions: [
                { id: 'accept', label: '风险接受并放行', style: 'primary' },
                { id: 'reject', label: '打回作者返修', style: 'secondary' },
                { id: 'cancel', label: '取消交付', style: 'danger' },
              ],
            },
          },
        };
      }
      await orca.release({ store, session: reviewer });
      const nextRound = (ctx.reviewRounds ?? 0) + 1;
      const evalResult = evaluateReviewOutcome({
        round: nextRound,
        maxRounds: ctx.maxReviewRounds,
        findings: obs.findings,
        riskAccepted: false,
      });
      const reviewArtifact = reviewRecord(ctx, {
        status: evalResult.verdict === 'pass' ? reviewDisposition(ctx).status : 'fail',
        blocking: evalResult.blocking,
        advisory: evalResult.advisory,
        reviewerSessionId: reviewer.sessionId,
        ...(obs.checks ? { checks: obs.checks } : { summary: obs.summary }),
      });
      if (evalResult.verdict === 'pass') {
        return {
          status: 'completed',
          output: { verdict: 'pass', round: nextRound, reviewArtifact, advisory: evalResult.advisory.length },
        };
      }
      if (evalResult.verdict === 'circuit-break') {
        return {
          status: 'wait',
          setContext: { reviewRounds: nextRound },
          recordArtifacts: [reviewArtifact],
          wait: {
            kind: 'review_risk',
            binding: { repository: run.repository, sha: ctx.sha, round: nextRound },
            card: {
              title: `审查停损熔断 (${nextRound}/${ctx.maxReviewRounds} 轮)`,
              summary: `候选 ${ctx.sha.slice(0, 10)} 存在 ${evalResult.blocking.length} 条阻塞项，已达审查轮次上限`,
              binding: { repository: run.repository, sha: ctx.sha },
              actions: [
                { id: 'accept', label: '风险接受并放行', style: 'primary' },
                { id: 'reject', label: '继续打回返修', style: 'secondary' },
                { id: 'cancel', label: '取消交付', style: 'danger' },
              ],
            },
          },
        };
      }
      // Store the feedback with the transition. A retry must not relaunch the reviewer.
      return {
        status: 'completed',
        output: {
          verdict: 'reject-to-author',
          round: nextRound,
          reason: 'blocking-review-findings',
          reviewArtifact,
        },
      };
    }

    // 4. publishing: check live base, run path policy + git push + naturally-idempotent ensurePullRequest.
    if (step.stepId === 'publishing') {
      requireAdapter(github, 'github');
      const liveBase = await withPool('github', () => github.readBaseSha(run.repository, ctx.baseBranch));
      const pushed = await withPool('github', () => github.pushCandidate({
        repository: run.repository,
        worktreePath: ctx.worktreePath,
        branch: ctx.branch,
        sha: ctx.sha,
        baseSha: liveBase,
        pathPolicy: ctx.pathPolicy,
      }));
      if (pushed.rejected) {
        return {
          status: 'completed',
          output: {
            verdict: 'reject-to-author',
            reason: pushed.reason,
            sha: ctx.sha,
            violations: pushed.violations ?? [],
          },
        };
      }
      const pr = await withPool('github', () => github.ensurePullRequest({
        repository: run.repository,
        branch: ctx.branch,
        baseBranch: ctx.baseBranch,
        sha: ctx.sha,
        title: ctx.title,
        body: ctx.issue ? `Closes #${ctx.issue}` : '',
        existingPr: ctx.pr,
      }));
      if (pr.blocked) return { status: 'failed', error: { message: pr.reason } };
      return {
        status: 'completed',
        output: { verdict: 'published', pr: pr.pr, url: pr.url, sha: ctx.sha, baseSha: liveBase },
      };
    }

    // 5. checking_ci: check first-round CI; check author SHA drift while polling!
    if (step.stepId === 'checking_ci') {
      requireAdapter(github, 'github');
      if (coderSession && orca) {
        const driftObs = await withPool('orca', () => orca.observe({ store, session: coderSession }));
        if (driftObs.state === 'candidate') {
          const drift = evaluateCandidateDrift({
            currentSha: ctx.sha, observedSha: driftObs.sha, openWaits: store.listOpenWaits({ runId: run.runId }),
          });
          if (drift.drifted) {
            return { status: 'completed', candidateEvidence: driftObs.candidateEvidence, output: { verdict: 'drifted', nextSha: drift.nextSha, baseSha: driftObs.baseSha ?? ctx.baseSha, reportId: driftObs.reportId } };
          }
        }
      }
      const checks = await withPool('github', () => github.readChecks({
        repository: run.repository, pr: ctx.pr, sha: ctx.sha, baseBranch: ctx.baseBranch, baseSha: ctx.baseSha, attempt: 1,
      }));
      const stop = checkCiResponse(checks);
      if (stop) return stop;
      if (checks.status === 'failed') {
        return { status: 'completed', output: { verdict: 'reject-to-author', reason: 'ci-failed', checks } };
      }
      return { status: 'completed', output: { verdict: 'passed', checks } };
    }

    // 6. awaiting_approval: open strong-bound approval Wait (repo + pr + 40-char SHA).
    if (step.stepId === 'awaiting_approval') {
      const review = reviewDisposition(ctx);
      return {
        status: 'wait',
        wait: {
          kind: 'approval',
          binding: { repository: run.repository, pr: ctx.pr, sha: ctx.sha },
          card: {
            title: `合并批准：PR #${ctx.pr} (${ctx.title})`,
            summary: `候选 ${ctx.sha.slice(0, 10)} · ${review.note} · 首轮 CI 通过，等待人工合并批准`,
            reviewStatus: review.status,
            binding: { repository: run.repository, pr: ctx.pr, sha: ctx.sha },
            actions: [
              { id: 'approve', label: '批准合并', style: 'primary' },
              { id: 'reject', label: '打回返修', style: 'danger' },
            ],
          },
        },
      };
    }

    // 7. rechecking: trigger pre-merge rerun against live baseSha and wait until green.
    if (step.stepId === 'rechecking') {
      requireAdapter(github, 'github');
      if (coderSession && orca) {
        const driftObs = await withPool('orca', () => orca.observe({ store, session: coderSession }));
        if (driftObs.state === 'candidate') {
          const drift = evaluateCandidateDrift({
            currentSha: ctx.sha, observedSha: driftObs.sha, openWaits: store.listOpenWaits({ runId: run.runId }),
          });
          if (drift.drifted) {
            return { status: 'completed', candidateEvidence: driftObs.candidateEvidence, output: { verdict: 'drifted', nextSha: drift.nextSha, baseSha: driftObs.baseSha ?? ctx.baseSha, reportId: driftObs.reportId } };
          }
        }
      }
      // Revalidate the persisted decision with exactly the same binding as
      // awaiting_approval. Recovery must not authorize a changed candidate.
      const binding = { repository: run.repository, pr: ctx.pr, sha: ctx.sha };
      if (!Number.isSafeInteger(ctx.pr) || ctx.pr < 1 || !SHA_PATTERN.test(ctx.sha) ||
          ctx.approval?.action !== 'approve' ||
          !validateWaitResolution({ kind: 'approval', status: 'open', binding }, ctx.approval).valid) {
        return { status: 'failed', error: { code: 'invalid-rerun-approval',
          message: '重测缺少与仓库、PR、完整候选 SHA 匹配的批准决定' } };
      }
      const expectedAttempt = ctx.ciAttempt + 1;
      const opKey = `rerun:${run.runId}:${ctx.pr}:${ctx.sha}:${expectedAttempt}`;
      const saved = step.pendingOpMeta;
      // Never reinterpret an incomplete persisted operation as a new write.
      if (!Number.isSafeInteger(expectedAttempt) || expectedAttempt < 2 ||
          !Number.isSafeInteger(ctx.ciRunId) || ctx.ciRunId < 1 ||
          ((step.pendingOpKey != null) !== (saved != null)) ||
          (saved != null && (step.pendingOpKey !== opKey || typeof saved.triggered !== 'boolean' ||
            saved.runId !== ctx.ciRunId || saved.attempt !== expectedAttempt || !SHA_PATTERN.test(saved.baseSha)))) {
        return { status: 'failed', error: { code: 'invalid-rerun-binding',
          message: '重测缺少有效的原 CI 运行号、尝试或操作绑定，拒绝派发，请核对原回执' } };
      }
      if (!saved?.triggered) {
        const rerun = await withPool('github', async () => {
          // A failed read before the first write can safely retry. Persist the
          // exact base and intent only once the first POST is ready to dispatch.
          const baseSha = saved?.baseSha ?? await github.readBaseSha(run.repository, ctx.baseBranch);
          signal?.throwIfAborted();
          if (!step.pendingOpKey) {
            store.upsertStep({ ...step, pendingOpKey: opKey,
              pendingOpMeta: { triggered: false, runId: ctx.ciRunId, attempt: expectedAttempt, baseSha } });
          }
          try {
            return await github.triggerRerun({
              repository: run.repository, pr: ctx.pr, sha: ctx.sha, baseBranch: ctx.baseBranch, baseSha,
              ciRunId: ctx.ciRunId, expectedAttempt, operationKey: opKey, pendingOpKey: step.pendingOpKey,
            });
          } catch (error) {
            if (error.code === 'receipt-pending') return { pending: true };
            throw error;
          }
        });
        if (rerun.pending) return { status: 'wait', keepAttempt: true, retryAfterMs: 5_000 };
        return {
          status: 'wait',
          keepAttempt: true,
          retryAfterMs: 3_000,
          pendingOpKey: opKey,
          pendingOpMeta: { triggered: true, runId: rerun.runId, attempt: rerun.attempt, baseSha: rerun.baseSha },
          setContext: { ciRunId: rerun.runId, baseSha: rerun.baseSha },
        };
      }
      const checks = await withPool('github', () => github.readChecks({
        repository: run.repository, pr: ctx.pr, sha: ctx.sha, baseBranch: ctx.baseBranch, baseSha: saved.baseSha,
        attempt: saved.attempt, runId: saved.runId, operationKey: opKey,
      }));
      const stop = checkCiResponse(checks);
      if (stop) return stop;
      if (checks.status === 'failed') {
        return { status: 'completed', output: { verdict: 'reject-to-author', reason: 'rerun-failed', checks } };
      }
      return { status: 'completed', output: { verdict: 'passed', checks, baseSha: saved.baseSha } };
    }

    // 8. merging: persist pendingOpKey BEFORE calling GitHub Merge API so timeout/crash always reconciles!
    if (step.stepId === 'merging') {
      requireAdapter(github, 'github');
      const opKey = `merge:${run.runId}:${ctx.pr}:${ctx.sha}`;
      if (step.pendingOpKey != null && step.pendingOpKey !== opKey) {
        return { status: 'failed', error: { message: '原合并操作键与当前候选不符，拒绝重新提交' } };
      }
      if (typeof github.prepareMerge !== 'function') {
        return { status:'failed', error:{message:'交付适配器不支持只读合并预检，拒绝发出请求'} };
      }
      const res = await withPool('github', async () => {
        const prepared = await github.prepareMerge({
          repository: run.repository, pr: ctx.pr, sha: ctx.sha, baseBranch: ctx.baseBranch,
          baseSha: ctx.baseSha, approval: ctx.approval, pendingOpKey: step.pendingOpKey, operationKey: opKey, signal,
        });
        if (prepared.pending || prepared.blocked || prepared.reconciled) return prepared;
        if (step.pendingOpKey || typeof prepared.commit !== 'function') return {pending:true};
        signal?.throwIfAborted();
        if (!prepared.persistsOnSend) store.upsertStep({ ...step, pendingOpKey: opKey });
        return prepared.commit();
      });
      if (res.pending) return { status: 'wait', keepAttempt: true, retryAfterMs: 5_000 };
      if (res.blocked) return { status: 'failed', error: { message: res.reason } };
      return { status: 'completed', output: { mergeSha: res.mergeSha, opKey } };
    }

    return { status: 'failed', error: { message: `未知步骤：${step.stepId}` } };
  },

  onTransition(run, _steps, artifacts, trigger) {
    const ctx = run.context;

    // A terminal safety refusal has no runnable successor. Release the run's
    // slot and locks while retaining the original step key for investigation.
    if (trigger.type === 'step.failed' && ['rechecking', 'merging'].includes(trigger.stepId)) {
      return { failRun: trigger.error ?? { message: '交付核验失败' } };
    }

    if (trigger.type === 'wait.resolved') {
      const { stepId, wait } = trigger;
      const res = wait.resolution ?? {};
      if (wait.kind === 'user_input' && stepId === 'coding') {
        if (res.action === 'cancel') return { failRun: { reason: 'cancelled-after-worker-block' } };
        return { addSteps: resetForStage('coding') };
      }
      if (wait.kind === 'review_risk') {
        if (res.action === 'cancel') return { failRun: { reason: 'review-circuit-breaker-cancelled' } };
        if (res.action === 'accept') {
          if (wait.binding?.sha !== ctx.sha || wait.binding?.repository !== run.repository) {
            return { failRun: { reason: 'review-risk-binding-changed' } };
          }
          const riskAcceptance = { sha: ctx.sha, decisionId: res.decisionId, reason: res.reason, decidedBy: wait.resolvedBy };
          const previous = artifacts.findLast(art => art.kind === 'review' && art.runId === run.runId &&
            art.payload.sha === ctx.sha)?.payload;
          return {
            setContext: { riskAcceptance },
            recordArtifacts: [reviewRecord(ctx, { ...previous, ...riskAcceptance, status: 'waived' })],
            addSteps: resetForStage('reviewing'),
          };
        }
        return {
          setContext: {
            repairHistory: [...(ctx.repairHistory ?? []).slice(-9), { sha: ctx.sha, reportId: ctx.reportId, reason: 'human-rejected-at-review' }],
            pendingFeedback: {
              subject: '人工在审查停损阶段打回返修',
              body: JSON.stringify({ sha: ctx.sha, reason: res.reason ?? 'human-rejected-at-review', waitId: wait.waitId }),
              opKey: `feedback:${run.runId}:${ctx.sha}:review-reject:${wait.waitId}`,
            },
          },
          addSteps: resetForStage('coding'),
        };
      }
      if (wait.kind === 'approval') {
        if (res.action === 'reject') {
          return {
            setContext: {
              approval: null,
              repairHistory: [...(ctx.repairHistory ?? []).slice(-9), { sha: ctx.sha, reportId: ctx.reportId, reason: 'approval-rejected' }],
              pendingFeedback: {
                subject: `合并审批被拒绝 (PR #${ctx.pr})`,
                body: JSON.stringify({ pr: ctx.pr, sha: ctx.sha, reason: res.reason ?? 'approval-rejected', waitId: wait.waitId }),
                opKey: `feedback:${run.runId}:${ctx.sha}:approval-reject:${wait.waitId}`,
              },
            },
            addSteps: resetForStage('coding'),
          };
        }
        const { repository, pr, sha } = wait.binding;
        if (repository !== run.repository || pr !== ctx.pr || sha !== ctx.sha) {
          return { failRun: { reason: 'approval-binding-changed' } };
        }
        return { setContext: { approval: { ...res, repository, pr, sha } } };
      }
      return {};
    }

    if (trigger.type === 'step.completed') {
      const { stepId, output } = trigger;
      if (stepId === 'opening') {
        return { setContext: { worktreePath: output.worktreePath, branch: output.branch, coderHandleId: output.coderHandleId } };
      }
      if (stepId === 'coding') {
        return {
          setContext: { ...candidateContext(ctx, trigger), branch: output.branch },
        };
      }
      if (stepId === 'reviewing') {
        const recordArtifacts = output.reviewArtifact ? [output.reviewArtifact] : [];
        if (output.verdict === 'reject-to-author') {
          return {
            recordArtifacts,
            setContext: {
              reviewRounds: output.round,
              pendingFeedback: {
                subject: `审查打回 (${output.round}/${ctx.maxReviewRounds})`,
                body: JSON.stringify({ sha: ctx.sha, blocking: output.reviewArtifact.payload.blocking, repairHistory: ctx.repairHistory }),
                opKey: `feedback:${run.runId}:${ctx.sha}:review:${output.round}`,
              },
              repairHistory: [...(ctx.repairHistory ?? []).slice(-9), { sha: ctx.sha, reportId: ctx.reportId, reason: output.reason }],
            },
            addSteps: resetForStage('coding'),
          };
        }
        return { recordArtifacts, setContext: { reviewRounds: output.round ?? ctx.reviewRounds } };
      }
      // Resume the author through the same queued agent step used for review
      // feedback. Waiting for a slot must never re-run a push or a CI operation.
      if (output.verdict === 'reject-to-author' && ['publishing', 'checking_ci', 'rechecking'].includes(stepId)) {
        const path = stepId === 'publishing';
        const recheck = stepId === 'rechecking';
        const subject = path ? '路径门禁拦截' : `${recheck ? '合并前重测失败' : 'CI 失败'} (PR #${ctx.pr})`;
        const body = path ? { sha: ctx.sha, reason: output.reason, violations: output.violations }
          : { pr: ctx.pr, sha: ctx.sha, failureSummary: output.checks.failureSummary, checks: output.checks.checks };
        const opKey = `feedback:${run.runId}:${ctx.sha}:${path ? 'path' : recheck ? 'rerun' : 'ci'}`;
        return {
          ...(recheck && { cancelWaits: ['approval'] }),
          setContext: {
            approval: null, pendingFeedback: { subject, body: JSON.stringify(body), opKey },
            repairHistory: [...(ctx.repairHistory ?? []).slice(-9), { sha: ctx.sha, reportId: ctx.reportId, reason: output.reason }],
          },
          addSteps: resetForStage('coding'),
        };
      }
      if (stepId === 'publishing') {
        return {
          setContext: { pr: output.pr, publishedSha: output.sha, baseSha: output.baseSha },
          recordArtifacts: [{
            name: 'pr', kind: 'pr',
            payload: { repository: run.repository, pr: output.pr, branch: ctx.branch, sha: ctx.sha, baseSha: output.baseSha, url: output.url, checks: [] },
          }],
        };
      }
      if (stepId === 'checking_ci') {
        if (output.verdict === 'drifted') {
          return {
            cancelWaits: ['approval', 'review_risk'],
            setContext: candidateContext(ctx, trigger),
            addSteps: resetForStage('reviewing'),
          };
        }
        return {
          setContext: { ciRunId: output.checks.runId, ciAttempt: output.checks.attempt, verification: output.checks.verification },
          recordArtifacts: [{
            name: 'pr', kind: 'pr',
            payload: { repository: run.repository, pr: ctx.pr, branch: ctx.branch, sha: ctx.sha, baseSha: ctx.baseSha, checks: output.checks.checks },
          }],
        };
      }
      if (stepId === 'rechecking') {
        if (output.verdict === 'drifted') {
          return {
            cancelWaits: ['approval', 'review_risk'],
            setContext: candidateContext(ctx, trigger),
            addSteps: resetForStage('reviewing'),
          };
        }
        return { setContext: { baseSha: output.baseSha } };
      }
      if (stepId === 'merging') {
        return {
          setContext: { mergeSha: output.mergeSha },
          recordArtifacts: [
            {
              name: 'merge_receipt', kind: 'data',
              payload: { repository: run.repository, pr: ctx.pr, sha: ctx.sha, mergeSha: output.mergeSha },
            },
            {
              name: 'delivery_checklist', kind: 'checklist',
              payload: {
                items: [
                  { id: 'review', title: '独立审查', sha: ctx.sha, ...reviewDisposition(ctx) },
                  { id: 'ci', title: 'CI 与合并前重测', status: 'pass', source: 'auto' },
                  { id: 'approval', title: '人工合并批准', status: 'pass', source: 'human' },
                  { id: 'merge', title: `PR #${ctx.pr} 合入 (${output.mergeSha.slice(0, 10)})`, status: 'pass', source: 'auto' },
                ],
              },
            },
          ],
          completeRun: { summary: `PR #${ctx.pr} 已合并 (${output.mergeSha.slice(0, 10)})` },
        };
      }
    }

    return {};
  },
};
