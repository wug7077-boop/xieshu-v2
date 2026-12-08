import { createHash } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { communicationSession, findHookWorktree } from '../agents/communication-session.mjs';
import { hookWorkspaceCandidates } from '../domain/clarification-hook.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';
import { legacyWriterRole } from '../domain/issue-task.mjs';
import { linkedSessionHookLocation } from './session-hook-config.mjs';

const workerDeliveryPhases = new Set([
  'discovering-candidate', 'awaiting-repair-candidate', 'awaiting-base-sync', 'awaiting-review',
]);

// Communication only defers to a confirmed writer belonging to the current session.
export function isConfirmedDeliveryWorker(cwd, sessionId) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  try {
    const location = linkedSessionHookLocation(cwd);
    if (!location) return false;
    const file = path.join(location.commonDir, 'xieshu-v2', 'writer-claims.sqlite');
    const db = new DatabaseSync(file, {readOnly: true, timeout: 100});
    try {
      db.exec('BEGIN');
      const gitDirKey = createHash('sha256').update(location.gitDir).digest('hex');
      const claim = db.prepare(`SELECT operation_id, slice_id, session_id FROM writer_operations
        WHERE git_dir_key=? AND phase='confirmed'`).get(gitDirKey);
      if (!claim || claim.session_id?.toLowerCase() !== sessionId) return false;
      const hasBindings = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_bindings'").get();
      const binding = hasBindings && db.prepare('SELECT role FROM writer_bindings WHERE operation_id=?').get(claim.operation_id);
      return (binding ? binding.role : legacyWriterRole(claim.operation_id, claim.slice_id)) === 'delivery';
    } finally { db.close(); }
  } catch {
    return false;
  }
}

async function waitingForWorker(stop, client) {
  const {state, phase, waiting} = stop.driveState ?? {};
  if (state !== 'WAITING_EXTERNAL') return false;
  if (waiting?.kind === 'delegation' || waiting?.kind === 'investigation') return Boolean(waiting.id);
  if (waiting?.kind !== 'delivery' || !waiting.runId || !workerDeliveryPhases.has(phase) ||
      stop.continuationManaged !== true) return false;
  if (Object.hasOwn(waiting, 'continuationActive')) return waiting.continuationActive === true;

  // Older controllers omit continuationActive. Their authenticated query is pinned to the intake Run.
  const {threadId, sessionId, continuation} = stop.thread;
  if (!threadId || !continuation?.intakeRunId || !continuation.workspaceIdentity || continuation.sessionId !== sessionId) return false;
  const {mode, registration, delivery} = await client.continuation(threadId);
  return mode === 'active' && registration?.intakeRunId === continuation.intakeRunId &&
    registration.sessionId === sessionId && registration.workspaceIdentity === continuation.workspaceIdentity &&
    delivery?.state === 'active' && delivery.runId === waiting.runId && delivery.phase === phase;
}

export async function runCommunicationScheduleGuard({payload, env = process.env, cwd}) {
  if (payload?.hookEventName !== 'PreToolUse' || payload.toolCall?.name !== 'schedule') return {output: {}};
  if (cwd === undefined) {
    const workspace = await findHookWorktree(hookWorkspaceCandidates(payload));
    if (workspace?.ambiguous) return {output: {}};
    cwd = workspace?.cwd ?? payload.cwd ?? payload.workspacePaths?.[0];
  }
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return {output: {}};
  try {
    const session = await communicationSession(env, undefined, {cwd, agent: 'antigravity'});
    const credential = session && machineCredential('agent', session, env);
    if (!credential) return {output: {}};
    const client = communicationClient(credential.api, {session, token: credential.token, timeout: 2000});
    const {stop} = await client.activeThread();
    if (!stop?.thread?.issue || stop.thread.sessionId !== session || isConfirmedDeliveryWorker(cwd, session) ||
        !await waitingForWorker(stop, client)) return {output: {}};
    const {repository, issue} = stop.thread;
    return {output: {decision: 'deny', reason:
      `工单 ${repository}#${issue} 正在等待 ${stop.driveState.waiting.id ?? stop.driveState.waiting.runId} 的回报。请结束本轮，收到回信后继续处理。`}};
  } catch {
    // Only a confirmed, session-bound wait justifies blocking a native tool.
    return {output: {}};
  }
}
