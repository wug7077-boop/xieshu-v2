import { randomUUID } from 'node:crypto';
import { SHA_PATTERN, worktreeLockKey } from '../../../platform/contracts/orchestration.mjs';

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
 * - Exclusive `worktree:*` resource_locks for writable roles (read-only roles run lock-free).
 * - Natural idempotency via `pendingOpKey` on spawn/send.
 * - Dead-session & malformed-conclusion detection (#478 safeguard built in).
 */
export function createOrcaSessionAdapter({ transport }) {
  if (!transport) throw new TypeError('createOrcaSessionAdapter 需要 transport');

  async function spawn({ store, run, role, writable = true, worktreePath = null, brief, model = null, pendingOpKey }) {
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
      }
    }

    // 3. Acquire exclusive worktree lock before spawning writable session (K1).
    if (writable && worktreePath) {
      const lockKey = worktreeLockKey(worktreePath);
      const lock = store.acquireLock(lockKey, run.runId, { meta: { role } });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: lockKey, holder: lock.holder };
    }

    const launched = await transport.spawnSession({
      opKey, repository: run.repository, runId: run.runId, role, writable, worktreePath, brief, model,
    });
    if (writable && launched.worktreePath && launched.worktreePath !== worktreePath) {
      const lockKey = worktreeLockKey(launched.worktreePath);
      const lock = store.acquireLock(lockKey, run.runId, {
        ownerSessionId: launched.sessionId, meta: { role, branch: launched.branch },
      });
      if (!lock.acquired) return { status: 'lock-wait', resourceKey: lockKey, holder: lock.holder };
    }

    const session = store.upsertAgentSession({
      handleId: randomUUID(),
      runId: run.runId,
      role,
      sessionId: launched.sessionId,
      worktreePath: launched.worktreePath ?? worktreePath,
      workspaceKey: launched.workspaceKey ?? null,
      branch: launched.branch ?? null,
      status: 'active',
    });
    return { status: 'ready', session, opKey };
  }

  async function send({ session, subject, body, opKey }) {
    if (!session?.sessionId) throw new TypeError('缺少目标会话');
    return transport.sendMessage({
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
        findings: Array.isArray(obs.findings) ? obs.findings : [],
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
    if (typeof transport.releaseSession === 'function') {
      await transport.releaseSession({ sessionId: session.sessionId, worktreePath: session.worktreePath }).catch(() => {});
    }
    store.upsertAgentSession({ ...session, status: 'released' });
    if (session.worktreePath) {
      store.releaseLock(worktreeLockKey(session.worktreePath), session.runId);
    }
  }

  return { spawn, send, observe, release };
}
