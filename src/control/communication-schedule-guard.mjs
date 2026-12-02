import path from 'node:path';
import { communicationSession } from '../agents/communication-session.mjs';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';
import { isConfirmedDeliveryWorker } from './stop-guard-hook.mjs';

const workerDeliveryPhases = new Set([
  'discovering-candidate', 'awaiting-repair-candidate', 'awaiting-base-sync', 'awaiting-review',
]);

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

export async function runCommunicationScheduleGuard({payload, env = process.env}) {
  if (payload?.hookEventName !== 'PreToolUse' || payload.toolCall?.name !== 'schedule') return {output: {}};
  const cwd = payload.workspacePaths?.[0] ?? payload.cwd;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return {output: {}};
  try {
    const session = await communicationSession(env);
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
