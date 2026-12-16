import { command, liveOrcaTerminalHandle, orca, orcaTerminalEnvironment } from './native-orca.mjs';
import { findOrcaMessage } from './orca-mail.mjs';

const address = sessionId => 'orca_session_id:' + sessionId;
const lost = { state: 'unavailable', reason: '原 Orca 结构化会话不可达或身份无法确认' };

function matchesMail(message, sessionId, mail) {
  return message?.to_handle === address(sessionId) && message.subject === mail.subject &&
    message.body === mail.body && typeof message.id === 'string' && /^msg_[A-Za-z0-9_-]+$/.test(message.id);
}

export function issueContinuationOrca(run = command, { fromTerminal = false } = {}) {
  function invoke(program, args, cwd, options) {
    // A Worker must not inherit its launcher's identity. The communication
    // service starts in a dedicated Orca terminal and sends from that terminal.
    const environment = orcaTerminalEnvironment();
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
      if (typeof workspaceIdentity !== 'string' || !workspaceIdentity.trim() ||
          worktree.id !== place.worktreeId || worktree.isArchived !== false ||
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

  async function senderTerminalHandle() {
    return fromTerminal ? liveOrcaTerminalHandle(process.env.ORCA_TERMINAL_HANDLE, invoke) : null;
  }

  async function senderAvailable() {
    return Boolean(await senderTerminalHandle());
  }

  async function send(sessionId, mail) {
    const { result } = await orca(invoke, ['orchestration', 'send', '--to', address(sessionId), '--type', 'handoff',
      '--subject', mail.subject, '--body', mail.body, '--full']);
    const messages = [result.message, result.outcome?.message, result.receipt?.message].filter(m => m != null);
    const id = messages[0]?.id;
    const confirmed = messages.length && messages.every(m => matchesMail(m, sessionId, mail) && m.id === id) &&
      (result.messageId === undefined || result.messageId === id);
    return { requestId: result.mutation?.requestId ?? result.requestId, ...(confirmed && { messageId: id }) };
  }

  async function receipt(sessionId, mail, attempt, transcript) {
    const observed = transcript && findOrcaMessage(transcript, mail);
    if (attempt.requestId) {
      try {
        const { result } = await read(['orchestration', 'request-show', '--request', attempt.requestId, '--full']);
        const message = result.receipt?.message;
        if (result.state === 'completed' && result.requestId === attempt.requestId && result.method === 'orchestration.send' &&
            matchesMail(message, sessionId, mail)) {
          return { messageId: message.id, ...(observed === message.id && {observed: true}) };
        }
      } catch { /* Keep the original attempt pending. */ }
    }
    if (observed && (!attempt.messageId || observed === attempt.messageId)) return {messageId: observed, observed: true};
    if (attempt.messageId) return {messageId: attempt.messageId};
    return {};
  }

  return { locate, receipt, senderTerminalHandle, ...(fromTerminal && {senderAvailable, send}) };
}
