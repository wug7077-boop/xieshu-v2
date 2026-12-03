import { command, orca } from './native-orca.mjs';
import { findOrcaStatusMessage } from './orca-mail.mjs';

const address = sessionId => 'orca_session_id:' + sessionId;
const lost = { state: 'unavailable', reason: '原 Orca 结构化会话不可达或身份无法确认' };

export function issueContinuationOrca(run = command, { fromTerminal = false } = {}) {
  function invoke(program, args, cwd, options) {
    const environment = { ...process.env };
    // A Worker must not inherit its launcher's identity. The communication
    // service starts in a dedicated Orca terminal and sends from that terminal.
    for (const key of ['ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_STRUCTURED_SESSION']) {
      delete environment[key];
    }
    if (!fromTerminal) delete environment.ORCA_TERMINAL_HANDLE;
    return run(program, args, cwd, { ...options, environment });
  }
  const read = args => orca((program, argv, cwd) => invoke(program, argv, cwd, { timeout: 5000 }), args);

  async function locate(repository, sessionId, expectedIdentity, { history = false } = {}) {
    try {
      const recipient = address(sessionId);
      const [{ result: show }, { result: transcript }] = await Promise.all([
        read(['agent', 'show', recipient]),
        read(['agent', 'read', recipient, '--limit', history ? '100' : '1']),
      ]);
      const place = show.places?.[0];
      if (show.kind !== 'chat' || show.orcaSessionId !== sessionId || show.places?.length !== 1 ||
          place.kind !== 'chat' || place.orcaSessionId !== sessionId || place.hostId !== 'local' ||
          typeof place.worktreeId !== 'string' || !place.worktreeId || !place.paneKey ||
          transcript.orcaSessionId !== sessionId || transcript.kind !== 'chat') return lost;
      const { result: { worktree } } = await read(['worktree', 'show', '--worktree', 'id:' + place.worktreeId]);
      const workspaceIdentity = worktree?.identity?.key;
      if (!workspaceIdentity || worktree.id !== place.worktreeId || worktree.isArchived !== false ||
          worktree.projectId?.toLowerCase() !== 'github:' + repository.toLowerCase() ||
          worktree.identity.executionHostId !== place.hostId || (expectedIdentity && workspaceIdentity !== expectedIdentity)) return lost;
      const context = { workspaceIdentity, ...(history && { transcript }) };
      if (place.state === 'done' && transcript.state === 'done') return { ...context, state: 'idle' };
      if (place.state === 'working' || transcript.state === 'working') return { ...context, state: 'busy', reason: '原主会话正在办理' };
      return { ...context, ...lost };
    } catch {
      return lost;
    }
  }

  async function senderAvailable() {
    const handle = process.env.ORCA_TERMINAL_HANDLE;
    if (!fromTerminal || !handle) return false;
    try {
      const {result} = await read(['terminal', 'show', '--terminal', handle]);
      const terminal = result.terminal ?? result;
      return Boolean(terminal.handle === handle && terminal.worktreeId && terminal.tabId != null && terminal.leafId != null &&
        terminal.connected === true && terminal.writable === true && terminal.orphaned === false);
    } catch { return false; }
  }

  async function send(sessionId, mail) {
    const { result } = await orca(invoke, ['orchestration', 'send', '--to', address(sessionId), '--type', 'status',
      '--subject', mail.subject, '--body', mail.body, '--full']);
    return { messageId: result.message?.id ?? result.messageId ?? result.outcome?.message?.id,
      requestId: result.mutation?.requestId ?? result.requestId };
  }

  async function receipt(sessionId, mail, attempt, transcript) {
    const observed = transcript && findOrcaStatusMessage(transcript, mail);
    if (attempt.requestId) {
      try {
        const { result } = await read(['orchestration', 'request-show', '--request', attempt.requestId, '--full']);
        const message = result.receipt?.message;
        if (result.state === 'completed' && result.requestId === attempt.requestId && result.method === 'orchestration.send' &&
            message?.to_handle === address(sessionId) && message.subject === mail.subject && message.body === mail.body &&
            typeof message.id === 'string' && message.id.startsWith('msg_')) {
          return { messageId: message.id, ...(observed === message.id && {observed: true}) };
        }
      } catch { /* Keep the original attempt pending. */ }
    }
    if (observed && (!attempt.messageId || observed === attempt.messageId)) return {messageId: observed, observed: true};
    if (attempt.messageId) return {messageId: attempt.messageId};
    return {};
  }

  return { locate, receipt, ...(fromTerminal && {senderAvailable, send}) };
}
