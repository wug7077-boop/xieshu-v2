import { randomUUID } from 'node:crypto';
import {
  SHA_PATTERN,
  TERMINAL_RUN_STATUSES,
  worktreeLockKey,
} from '../../../platform/contracts/orchestration.mjs';

const CANDIDATE_RE = /^XIESHU_CANDIDATE\s+(\S+)\s+([a-f0-9]{40})$/i;
const BLOCKED_RE = /^XIESHU_BLOCKED\s+(\S+)\s+(.+)$/i;

/**
 * Parse the final line of an agent response for XIESHU_CANDIDATE or XIESHU_BLOCKED.
 * Pure helper shared across coding & review sessions.
 */
export function parseAgentTailMarker(text, expectedId = null) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const lastLine = text.trimEnd().split(/\r?\n/).at(-1)?.trim() ?? '';
  const candidate = CANDIDATE_RE.exec(lastLine);
  if (candidate) {
    const [, id, sha] = candidate;
    if (expectedId && id !== expectedId) return { kind: 'mismatch', expectedId, actualId: id };
    return { kind: 'candidate', id, sha: sha.toLowerCase() };
  }
  const blocked = BLOCKED_RE.exec(lastLine);
  if (blocked) {
    const [, id, reason] = blocked;
    if (expectedId && id !== expectedId) return { kind: 'mismatch', expectedId, actualId: id };
    return { kind: 'blocked', id, reason: reason.trim() };
  }
  return null;
}

/**
 * First-class Agent Session adapter (Primitive #3).
 * Wraps an injectable Orca/transport backend with:
 * - Exclusive `worktree:*` resource_locks for writable roles (bound to `ownerSessionId`; read-only roles run lock-free).
 * - Natural idempotency via `pendingOpKey` on spawn/send.
 * - Cancellation-safe transactional lock/session persistence (zero leaks on mid-spawn abort).
 * - Dead-session & malformed-conclusion detection (#478 safeguard built in).
 */
export function createOrcaSessionAdapter({ transport }) {
  if (!transport) throw new TypeError('createOrcaSessionAdapter 需要 transport');

  async function confirmStopped(session, opKey) {
    if (session.status === 'stopped') return;
    const request = { ...session, opKey };
    const receipt = transport.confirmSessionStopped
      ? await transport.confirmSessionStopped(request) : await transport.observeSession?.(request);
    if (receipt?.sessionId != null && receipt.sessionId !== session.sessionId) throw new Error('会话停止回执与原会话不符');
    if (!['done', 'stopped', 'failed', 'exited', 'candidate', 'review-done'].includes(receipt?.state)) {
      throw new Error('原会话仍在运行或无法确认停止');
    }
    return receipt;
  }

  async function spawn({
    store, run, role, writable = true, worktreePath = null,
    brief, pendingOpKey, signal = null,
  }) {
    const opKey = pendingOpKey ?? `spawn:${run.runId}:${role}`;

    // Reuse an existing session before consulting the host.
    const existing = store.listAgentSessions(run.runId)
      .find(s => s.role === role && !['released', 'stopped'].includes(s.status));
    if (existing) {
      return { status: 'ready', session: existing };
    }

    signal?.throwIfAborted();
    const pending = store.pendingSessionLaunch(run);
    const recovered = pendingOpKey && await transport.findSessionByOpKey?.(opKey);
    if (pending && !transport.recoverLaunch && !recovered?.sessionId) throw new Error('原会话启动回执尚未确认');
    signal?.throwIfAborted();
    const path = recovered?.worktreePath ?? worktreePath;

    // Acquire exclusive worktree lock before spawning writable session (K1).
    let preLockKey = null;
    let preLockWasNew = false;
    if (writable && path) {
      preLockKey = worktreeLockKey(path);
      const existedBefore = store.getLock(preLockKey);
      const lock = store.acquireLock(preLockKey, run.runId, { meta: { role } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: preLockKey, holder: lock.holder };
      preLockWasNew = !existedBefore;
    }

    // Managed launches persist their native plan at the host boundary.
    if (!transport.recoverLaunch && !recovered?.sessionId && run.currentStep) {
      store.upsertStep({ ...store.getStep(run.runId, run.currentStep), pendingOpKey: opKey,
        pendingOpMeta: { sessionLaunch: { role, writable, worktreePath } } });
    }
    let launched;
    try {
      launched = recovered?.sessionId ? recovered : await transport.spawnSession({
        opKey, repository: run.repository, runId: run.runId, role, writable, worktreePath, brief, signal,
      });
    } catch (error) {
      if (error.createUnsent || error.preCreateReadUnavailable) {
        const step = store.pendingSessionLaunch(run);
        if (step) store.upsertStep({ ...step, pendingOpKey: null, pendingOpMeta: null });
      }
      if (preLockKey && preLockWasNew && !store.pendingSessionLaunch(run)) {
        store.releaseLock(preLockKey, run.runId);
      }
      throw error;
    }

    if (role === 'reviewer' && launched.blocked) {
      return {status:'review-blocked',reason:launched.blocked};
    }
    // Persist even a late launch. Cancellation needs the exact handle and lock to reconcile it.
    const finalWorktreePath = launched.worktreePath ?? worktreePath;
    const outcome = store.transaction(() => {
      const fresh = store.getRun(run.runId);
      const step = store.pendingSessionLaunch(fresh);
      if (step) store.upsertStep({ ...step, pendingOpKey: null, pendingOpMeta: null });
      const cancelled = signal?.aborted || fresh.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(fresh.status);
      if (writable && finalWorktreePath) {
        const finalLockKey = worktreeLockKey(finalWorktreePath);
        const lock = store.acquireLock(finalLockKey, run.runId, {
          ownerSessionId: launched.sessionId, meta: { role, branch: launched.branch ?? null },
        });
        if (!lock.acquired) {
          if (preLockKey && preLockWasNew && preLockKey !== finalLockKey) {
            store.releaseLock(preLockKey, run.runId);
          }
          const session = store.upsertAgentSession({ ...launched, runId: run.runId, role, worktreePath: finalWorktreePath });
          return { status: 'lock-wait', resourceKey: finalLockKey, holder: lock.holder, session };
        }
        if (preLockKey && preLockWasNew && preLockKey !== finalLockKey) {
          store.releaseLock(preLockKey, run.runId);
        }
      }

      const session = store.upsertAgentSession({
        handleId: randomUUID(),
        runId: run.runId,
        role,
        sessionId: launched.sessionId,
        worktreePath: finalWorktreePath,
        workspaceKey: launched.workspaceKey ?? null,
        branch: launched.branch ?? null,
        status: 'active',
      });
      return { status: cancelled ? 'cancelled' : 'ready', session, opKey, recovered: Boolean(recovered?.sessionId) };
    });

    if (outcome.status === 'lock-wait') {
      try { await release({ store, session: outcome.session }); }
      catch (error) { throw Object.assign(error, { retryable: false }); }
    }
    return outcome;
  }

  async function reconcileLaunch({ store, step }) {
    const { role, writable, worktreePath } = step.pendingOpMeta.sessionLaunch;
    const found = transport.recoverLaunch
      ? await transport.recoverLaunch(step.pendingOpMeta)
      : await transport.findSessionByOpKey?.(step.pendingOpKey);
    const launch = step.pendingOpMeta.sessionLaunch;
    if (found?.unsent === true && role === 'reviewer' && launch.phase === 'creating' &&
        launch.runId === step.runId && step.pendingOpKey === 'tree:' + launch.opKey) {
      store.upsertStep({...step,pendingOpKey:null,pendingOpMeta:null});
      return;
    }
    if (found?.unsent === true && step.pendingOpMeta.sessionLaunch.owner?.operationId === step.pendingOpKey &&
        step.pendingOpKey.startsWith('handoff:')) {
      store.upsertStep({...step, pendingOpKey:null, pendingOpMeta:null});
      return;
    }
    if (!found?.sessionId) throw new Error('原会话启动回执尚未确认');
    const path = found.worktreePath ?? worktreePath;
    store.transaction(() => {
      if (writable && path) {
        const lock = store.acquireLock(worktreeLockKey(path), step.runId, { ownerSessionId: found.sessionId, meta: { role } });
        if (!lock.acquired) throw new Error('原写会话工作树已被其他任务持有');
      }
      store.upsertAgentSession({ ...found, runId: step.runId, role, worktreePath: path, status: 'active' });
      store.upsertStep({ ...step, pendingOpKey: null, pendingOpMeta: null });
    });
  }

  async function send({ store, session, subject, body, opKey }) {
    if (!session?.sessionId) throw new TypeError('缺少目标会话');
    if (session.status !== 'active') store.upsertAgentSession({ ...session, status: 'active' });
    return transport.sendMessage({
      runId: session.runId,
      opKey: opKey ?? `send:${session.runId}:${session.sessionId}:${Date.now()}`,
      sessionId: session.sessionId,
      worktreePath: session.worktreePath,
      subject,
      body,
    });
  }

  /**
   * Observe a live Agent session for candidate submission, review report, stuck signal, or crash.
   * Built-in #478 safeguard: malformed review reports & permanently exited terminals surface
   * explicitly instead of leaving the flow stuck in silent wait forever.
   */
  async function observe({ store, session, expectedId = null }) {
    const obs = await transport.observeSession({
      runId: session.runId, workspaceKey: session.workspaceKey,
      sessionId: session.sessionId,
      worktreePath: session.worktreePath,
      role: session.role,
      lastReportId: session.lastReportId,
    });
    if (!obs || obs.state === 'working') {
      if (session.status !== 'active') store.upsertAgentSession({ ...session, status: 'active' });
      return { state: 'working' };
    }

    if (obs.state === 'stopped' || obs.state === 'exited' || obs.state === 'failed') {
      store.transaction(() => {
        store.upsertAgentSession({ ...session, status: 'stopped' });
        transport.released?.(session);
      });
      return { state: 'stopped', reason: obs.reason ?? 'agent-session-stopped' };
    }

    if (obs.state === 'stuck') {
      const lastReportId = session.role === 'coder'
        ? (obs.reportId == null ? null : 'blocked:' + obs.reportId) : session.lastReportId;
      store.upsertAgentSession({ ...session, status: 'stuck', lastReportId });
      return { state: 'stuck', reason: obs.reason ?? 'agent-reported-stuck', details: obs.details ?? null };
    }

    if (obs.state === 'malformed-report') {
      return { state: 'malformed-report', reason: obs.reason ?? 'malformed-report', details: obs.details ?? null };
    }

    if (obs.state === 'review-done') {
      store.upsertAgentSession({ ...session, status: 'idle', lastReportId: obs.reportId ?? session.lastReportId });
      return {
        state: 'review-done',
        reportId: obs.reportId,
        ...(obs.sha !== undefined && { sha: obs.sha }),
        findings: obs.findings,
        ...(obs.checks !== undefined && { checks: obs.checks }),
        summary: obs.summary ?? '',
      };
    }

    if (obs.state === 'candidate' || obs.finalText) {
      const marker = obs.sha && SHA_PATTERN.test(obs.sha.toLowerCase())
        ? { kind: 'candidate', sha: obs.sha.toLowerCase(), id: expectedId }
        : parseAgentTailMarker(obs.finalText, expectedId);
      if (marker?.kind === 'blocked') {
        store.upsertAgentSession({ ...session, status: 'stuck' });
        return { state: 'stuck', reason: marker.reason };
      }
      if (marker?.kind === 'candidate') {
        if (obs.gitHead && obs.gitHead.toLowerCase() !== marker.sha) {
          return { state: 'working', note: 'head-marker-mismatch' };
        }
        store.upsertAgentSession({ ...session, status: 'idle', lastReportId: obs.reportId ?? marker.sha });
        return {
          state: 'candidate',
          sha: marker.sha,
          ...(obs.candidateEvidence && { candidateEvidence: obs.candidateEvidence }),
          baseSha: obs.baseSha?.toLowerCase() ?? null,
          branch: obs.branch ?? session.branch,
          reportId: obs.reportId ?? `${session.sessionId}#${marker.sha}`,
        };
      }
    }

    if (obs.state === 'done') {
      store.upsertAgentSession({ ...session, status: 'idle', lastReportId: obs.reportId ?? session.lastReportId });
      return { state: 'done', output: obs.output ?? null, artifacts: obs.artifacts ?? [] };
    }

    return { state: 'working' };
  }

  async function release({ store, session, releaseLock = true }) {
    if (!session) return;
    const current = store.listAgentSessions(session.runId).find(s => s.handleId === session.handleId) ?? session;
    if (current.status === 'released') return;
    const { runId, sessionId, worktreePath } = current;
    const stepId = 'release:' + current.handleId;
    const opKey = 'stop:' + current.handleId;
    let pending, reviewConflict;
    if (transport.releaseSession && current.status !== 'stopped') {
      pending = store.getStep(runId, stepId);
      if (pending?.pendingOpKey) {
        await confirmStopped(current, opKey);
      } else {
        pending = store.upsertStep({ runId, stepId, label: '回收会话', status: 'waiting', pendingOpKey: opKey });
        const receipt = await transport.releaseSession({ sessionId, worktreePath, opKey });
        if (receipt?.ok !== true || (receipt.sessionId != null && receipt.sessionId !== sessionId)) {
          throw new Error('宿主未确认原会话已停止');
        }
      }
    } else if (current.status !== 'idle' || transport.confirmSessionStopped) {
      reviewConflict = (await confirmStopped(current, opKey))?.reviewConflict;
    }
    store.transaction(() => {
      if (pending) store.upsertStep({ ...pending, status: 'completed', pendingOpKey: null });
      store.upsertAgentSession({ ...current, status: 'released' });
      if (reviewConflict) {
        const step = store.getStep(runId,'reviewing');
        const receipt = step.pendingOpMeta.reviewReceipt;
        store.upsertStep({...step, pendingOpMeta:{reviewReceipt:{...receipt,observation:reviewConflict}}});
      }
      transport.released?.(current);
      if (releaseLock && worktreePath && sessionId) {
        store.releaseLock(worktreeLockKey(worktreePath), runId, { ownerSessionId: sessionId });
      }
    });
    if (reviewConflict) return {reviewConflict};
  }

  return { spawn, send, observe, release, reconcileLaunch };
}
