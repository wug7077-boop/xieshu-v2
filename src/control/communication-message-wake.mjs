import { fileURLToPath } from 'node:url';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';

const cli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function wakeMail(record, filename, api) {
  const {eventId, issue, repository, sequence, threadId} = record;
  const prefix = 'XIESHU_PROJECT_STATE=' + quote(filename) + ' ' +
    [process.execPath, cli, 'communication'].map(quote).join(' ');
  const target = [repository, '--issue', String(issue), ...(api ? ['--api', api] : [])].map(quote).join(' ');
  return {
    subject: '办理任务对话留言 ' + eventId,
    body: [
      `协枢任务对话 ${threadId} 有一条用户留言，事件 #${sequence}。`,
      '请在绑定的原会话中运行以下命令读取留言并确认已读。回复时关联原事件。',
      `${prefix} read ${target}`,
      `${prefix} ack ${target} --sequence ${sequence}`,
    ].join('\n'),
  };
}

// One durable attempt per event. A missing receipt is reconciled without resending.
export function communicationMessageWakes(store, filename, {
  transport = issueContinuationOrca(undefined, {fromTerminal: true}), refreshMergedDelivery, api,
} = {}) {
  function update(id, edit) {
    return store.transaction(() => {
      const record = store.communicationMessageWake(id);
      const next = record && !record.done && edit(record);
      if (next) store.putCommunicationMessageWake(next);
      return next;
    });
  }

  function obsolete(record) {
    const thread = store.communicationThread(record.threadId);
    const project = store.get(record.repository);
    return !project || !thread || thread.sessionId !== record.sessionId || thread.repository !== record.repository ||
      thread.mergedDelivery || thread.readSequence >= record.sequence || project.state === 'removed';
  }

  function reserve(record, workspaceIdentity) {
    return update(record.eventId, current => {
      if (obsolete(current)) return {...current, done: true};
      if (current.attempt) return;
      return {...current, workspaceIdentity, attempt: {mail: wakeMail(current, filename, api), at: new Date().toISOString()}};
    });
  }

  function recordReceipt(record, receipt) {
    update(record.eventId, current => ({...current, done: Boolean(receipt.messageId), attempt: {...current.attempt, ...receipt}}));
  }

  async function visit(record) {
    if (obsolete(record)) {
      update(record.eventId, current => ({...current, done: true}));
      return;
    }
    const target = await transport.locate(record.repository, record.sessionId, record.workspaceIdentity,
      {history: Boolean(record.attempt)});
    if (record.attempt) {
      const receipt = await transport.receipt(record.sessionId, record.attempt.mail, record.attempt, target.transcript);
      if (receipt.messageId) recordReceipt(record, receipt);
      return;
    }
    if (target.state !== 'idle') return;
    await refreshMergedDelivery?.(record.threadId);
    const reserved = reserve(record, target.workspaceIdentity);
    if (!reserved || reserved.done) return;
    let receipt;
    try {
      receipt = await transport.send(reserved.sessionId, reserved.attempt.mail);
    } catch (error) {
      receipt = {requestId: error.receipt?.requestId, error: error.message};
    }
    recordReceipt(reserved, receipt);
  }

  let active;
  function poll() {
    if (!active) active = (async () => {
      const visited = new Set();
      for (const record of store.pendingCommunicationMessageWakes()) {
        if (!record.attempt && visited.has(record.threadId)) continue;
        if (!record.attempt) visited.add(record.threadId);
        await visit(record);
      }
    })().finally(() => { active = undefined; });
    return active;
  }
  return {poll};
}
