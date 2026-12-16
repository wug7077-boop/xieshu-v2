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

  async function stopSession(session) {
    if (!session?.sessionId || typeof transport.releaseSession !== 'function') return;
    await transport.releaseSession({
      sessionId: session.sessionId,
      worktreePath: session.worktreePath ?? null,
    }).catch(() => {});
  }

  async function spawn({
    store, run, role, writable = true, worktreePath = null,
    brief, model = null, pendingOpKey, signal = null,
  }) {
    const opKey = pendingOpKey ?? `spawn:${run.runId}:${role}`;

    // 1. Check if this run already has a live session for the role (idempotent recovery).
    const existing = store.listAgentSessions(run.runId)
      .find(s => s.role === role && !['released', 'stopped'].includes(s.status));
    if (existing) {
      return { status: 'ready', session: existing };
    }

    // 2. If transport supports lookup by opKey, reconcile before spawning a duplicate.
    if (pendingOpKey && typeof transport.findSessionByOpKey === 'function') {
      const recovered = await transport.findSessionByOpKey(opKey);
      if (recovered?.sessionId) {
        if (signal?.aborted || TERMINAL_RUN_STATUSES.has(store.getRun(run.runId)?.status)) {
          await stopSession(recovered);
          return { status: 'cancelled' };
        }
        const outcome = store.transaction(() => {
          const fresh = store.getRun(run.runId);
          if (!fresh || TERMINAL_RUN_STATUSES.has(fresh.status)) return { status: 'cancelled' };
          if (writable && recovered.worktreePath) {
            const lock = store.acquireLock(worktreeLockKey(recovered.worktreePath), run.runId, {
              ownerSessionId: recovered.sessionId, meta: { role, branch: recovered.branch },
            });
            if (!lock.acquired) return { status: 'lock-wait', resourceKey: worktreeLockKey(recovered.worktreePath), holder: lock.holder };
          }
          const session = store.upsertAgentSession({
            handleId: randomUUID(), runId: run.runId, role,
            sessionId: recovered.sessionId, worktreePath: recovered.worktreePath ?? worktreePath,
            workspaceKey: recovered.workspaceKey ?? null, branch: recovered.branch ?? null, status: 'active',
          });
          return { status: 'ready', session, recovered: true };
        });
        if (outcome.status === 'cancelled') await stopSession(recovered);
        return outcome;
      }
    }

    // 3. Acquire exclusive worktree lock before spawning writable session (K1).
    let preLockKey = null;
    let preLockWasNew = false;
    if (writable && worktreePath) {
      preLockKey = worktreeLockKey(worktreePath);
      const existedBefore = store.getLock(preLockKey);
      const lock = store.acquireLock(preLockKey, run.runId, { meta: { role } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: preLockKey, holder: lock.holder };
      preLockWasNew = !existedBefore;
    }

    let launched;
    try {
      launched = await transport.spawnSession({
        opKey, repository: run.repository, runId: run.runId, role, writable, worktreePath, brief, model, signal,
      });
    } catch (error) {
      if (preLockKey && preLockWasNew) {
        store.releaseLock(preLockKey, run.runId);
      }
      throw error;
    }

    // 4. Atomically verify the run wasn't cancelled mid-spawn before persisting lock + session.
    const finalWorktreePath = launched.worktreePath ?? worktreePath;
    const outcome = store.transaction(() => {
      const fresh = store.getRun(run.runId);
      if (signal?.aborted || !fresh || TERMINAL_RUN_STATUSES.has(fresh.status)) {
        if (preLockKey && preLockWasNew) store.releaseLock(preLockKey, run.runId);
        return { status: 'cancelled' };
      }

      if (writable && finalWorktreePath) {
        const finalLockKey = worktreeLockKey(finalWorktreePath);
        const lock = store.acquireLock(finalLockKey, run.runId, {
          ownerSessionId: launched.sessionId, meta: { role, branch: launched.branch ?? null },
        });
        if (!lock.acquired) {
          if (preLockKey && preLockWasNew && preLockKey !== finalLockKey) {
            store.releaseLock(preLockKey, run.runId);
          }
          return { status: 'lock-wait', resourceKey: finalLockKey, holder: lock.holder };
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
      return { status: 'ready', session, opKey };
    });

    if (outcome.status === 'cancelled' || outcome.status === 'lock-wait') {
      await stopSession(launched);
    }
    return outcome;
  }

  async function send({ session, subject, body, opKey }) {
    if (!session?.sessionId) throw new TypeError('缺少目标会话');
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
    if (!obs) return { state: 'working' };

    if (obs.state === 'stopped' || obs.state === 'exited' || obs.state === 'failed') {
      store.upsertAgentSession({ ...session, status: 'stopped' });
      return { state: 'stopped', reason: obs.reason ?? 'agent-session-stopped' };
    }

    if (obs.state === 'stuck') {
      store.upsertAgentSession({ ...session, status: 'stuck' });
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
        findings: obs.findings,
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

  async function release({ store, session }) {
    if (!session) return;
    await stopSession(session);
    store.upsertAgentSession({ ...session, status: 'released' });
    // Only release worktree lock if this exact session owns it (never release coder lock for read-only reviewer).
    if (session.worktreePath && session.sessionId) {
      store.releaseLock(worktreeLockKey(session.worktreePath), session.runId, {
        ownerSessionId: session.sessionId,
      });
    }
  }

  return { spawn, send, observe, release, stopSession };
}
