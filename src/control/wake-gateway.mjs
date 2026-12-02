import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {issueContinuationOrca} from '../agents/issue-continuation-orca.mjs';
import {communicationError, validateOperationKey} from '../domain/communication.mjs';
import {investigationWakeHold, investigationWakeMail, reconcileInvestigation} from './investigation-wake.mjs';
import {enqueueWake} from './wake-outbox.mjs';

const projectCli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const conflict = message => communicationError(409, 'wake-conflict', message);
const unique = values => [...new Set(values)];
const keyForDecision = id => 'investigation-' + id;

function publicStatus(row, defaultTimeoutMs) {
  if (!row) return null;
  const {operationKey, status, reason, deliveredAt, itemIds, attempt, claimTimeoutMs} = row;
  return {operationKey, status, reason, itemIds, claimTimeoutMs: claimTimeoutMs ?? defaultTimeoutMs, ...(deliveredAt && {deliveredAt}),
    ...(attempt?.messageId && {messageId: attempt.messageId}), ...(attempt?.requestId && {requestId: attempt.requestId})};
}

function originalAttempt(row, attempt) {
  if (!attempt) return row;
  return {...row, attempt, batchKey: row.operationKey, status: attempt.messageId ? 'delivered' : 'uncertain',
    reason: null, ...(attempt.messageId && {deliveredAt: attempt.at})};
}

export function wakeGateway(store, filename, {
  transport = issueContinuationOrca(undefined, {fromTerminal: true}), api, refreshMergedDelivery,
  collectWakeReports, recordWakeOverdue, run, now = Date.now, claimTimeoutMs = 300_000,
  onError = error => console.error('任务唤醒核对失败', error.message),
} = {}) {
  let snapshot = {state: 'sender-unavailable'};
  const stamp = () => new Date(now()).toISOString();
  const response = row => publicStatus(row, claimTimeoutMs);

  function save(row) {
    store.putWakeOutbox(row);
    if (!row.decisionId) return;
    const decision = store.investigationDecision(row.decisionId);
    if (!decision?.wake || decision.intent || decision.delivery) return;
    const wake = {...decision.wake, reason: row.reason, ...(row.workspaceIdentity && {workspaceIdentity: row.workspaceIdentity}),
      ...(row.attempt && {attempt: row.attempt})};
    if (row.status === 'deferred' && !row.attempt) delete wake.attempt;
    if (!isDeepStrictEqual(decision.wake, wake)) store.putInvestigationDecision({...decision, wake});
  }

  function submit(threadId, {operationKey, intakeRunId: runId, itemIds, claimTimeoutMs: timeout, workspaceIdentity}) {
    validateOperationKey(operationKey);
    if (!Array.isArray(itemIds) || !itemIds.length ||
        !itemIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\r\n]/.test(id)) ||
        (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) throw conflict('唤醒待办或认领时限无效');
    return store.transaction(() => {
      const thread = store.communicationThread(threadId);
      if (!thread || !runId || thread.continuation?.intakeRunId !== runId) throw conflict('原任务续办绑定已变化');
      const prior = store.wakeOutbox(threadId, operationKey);
      if (prior && (prior.runId !== runId || !isDeepStrictEqual(prior.itemIds, itemIds) || prior.claimTimeoutMs !== timeout)) throw conflict('同键唤醒请求与原待办不符');
      if (prior) return response(prior);
      const row = enqueueWake(store, thread, {kind: 'continuation', operationKey, runId, workspaceIdentity,
        itemIds, ...(timeout && {claimTimeoutMs: timeout})});
      const attempt = store.issueContinuationAttempt(operationKey);
      if (attempt) save(originalAttempt(row, attempt));
      return response(store.wakeOutbox(threadId, operationKey));
    });
  }

  function renudge(threadId, {operationKey, wakeKey}) {
    validateOperationKey(operationKey);
    return store.transaction(() => {
      const prior = store.wakeOutbox(threadId, operationKey);
      if (prior && prior.originalKey !== wakeKey) throw conflict('操作键已用于其他唤醒');
      if (prior) return response(prior);
      const row = store.wakeOutbox(threadId, wakeKey);
      if (!row || !['uncertain','claim-overdue'].includes(row.status)) throw conflict('仅可补发回执未明或认领超时的唤醒');
      const original = store.pendingWakeOutbox(threadId).filter(member => member.batchKey === row.batchKey);
      const pending = original.filter(member => !consumed(member));
      if (!pending.length) throw conflict('主会话已消费此唤醒');
      const thread = store.communicationThread(threadId);
      const next = enqueueWake(store, thread, {operationKey, originalKey: wakeKey, kind: 're-nudge',
        itemIds: unique(pending.flatMap(member => member.itemIds)), claimTimeoutMs: row.claimTimeoutMs,
        sources: unique(pending.flatMap(member => member.sources ?? [member.operationKey])),
        // Retain the original trusted commands, including investigation dispatch.
        mail: row.attempt.mail, runId: row.runId, workspaceIdentity: row.workspaceIdentity});
      for (const member of original) save({...member, status: 'superseded', reason: operationKey});
      return response(next);
    });
  }

  function consumed(row) {
    const thread = store.communicationThread(row.threadId);
    const project = store.get(row.repository);
    if (!project || project.state === 'removed' || thread?.sessionId !== row.sessionId ||
        thread.repository !== row.repository || (row.runId && thread.continuation?.intakeRunId !== row.runId)) return true;
    if (row.sources) return row.sources.every(key => {
      const source = store.wakeOutbox(row.threadId, key);
      return !source || consumed(source);
    });
    if (row.decisionId) {
      const decision = store.investigationDecision(row.decisionId);
      return !decision || decision.intent || decision.delivery || investigationHold(decision);
    }
    if (thread.mergedDelivery && row.kind !== 'delivery.changed') return true;
    if (row.sequence) return thread.readSequence >= row.sequence;
    return thread.readSequence > row.readSequence && thread.readSequence >= row.createdSequence;
  }

  function investigationHold(decision) {
    // Direct operator approvals can predate the service's wake projection.
    const thread = store.communicationThread(decision.threadId);
    if (!thread) return '原任务会话绑定已变化';
    return investigationWakeHold(store, decision.wake ? decision : {...decision, wake: {sessionId: thread.sessionId}});
  }

  function mailFor(rows) {
    const {repository, issue, task, threadId} = rows[0];
    const url = typeof api === 'function' ? api() : api;
    const cli = 'XIESHU_PROJECT_STATE=' + quote(filename) + ' ' + [process.execPath, projectCli, 'communication'].map(quote).join(' ');
    const target = [repository, ...(issue ? ['--issue', issue] : ['--task', task]), ...(url ? ['--api', url] : [])].map(quote).join(' ');
    const latestUser = Math.max(0, ...rows.filter(row => ['input.resolved','message.recorded'].includes(row.kind)).map(row => row.sequence));
    const details = [];
    for (const row of rows) {
      if (row.mail) { details.push(row.mail.body); continue; }
      if (row.decisionId) {
        const decision = store.investigationDecision(row.decisionId);
        details.push(investigationWakeMail({...decision, wake: decision.wake ?? row}, filename).body);
      }
      if (row.kind === 'continuation') details.push(cli + ' continuation ' + target + '，回读并认领当前可办项。');
    }
    const subject = '协枢待办 ' + (rows[0].decisionId ?
      store.investigationDecision(rows[0].decisionId).wake?.operationKey ?? rows[0].operationKey : rows[0].operationKey);
    return {subject, body: [
      '协枢任务对话 ' + threadId + ' 有待办。请在原会话回读最新状态。',
      cli + ' read ' + target,
      ...rows.map(row => (row.sequence ? '事件 #' + row.sequence + ' ' : '') + row.itemIds.join('、')),
      ...(latestUser ? [cli + ' ack ' + target + ' --sequence ' + latestUser] : []), ...details,
    ].join('\n')};
  }

  async function migrate() {
    store.transaction(() => {
      for (const legacy of store.pendingCommunicationMessageWakes()) {
        const thread = store.communicationThread(legacy.threadId);
        const operationKey = 'event-' + legacy.eventId;
        if (!thread || store.wakeOutbox(thread.threadId, operationKey)) continue;
        const row = enqueueWake(store, thread, {operationKey, kind: 'message.recorded',
          sequence: legacy.sequence, itemIds: ['user-message:' + legacy.sequence]});
        save(originalAttempt({...row, sessionId: legacy.sessionId, workspaceIdentity: legacy.workspaceIdentity}, legacy.attempt));
      }
    });
    for (const decision of store.pendingInvestigationWakes()) {
      try {
        if (decision.intent) { await reconcileInvestigation(store, decision, run, now()); continue; }
        store.transaction(() => {
          const current = store.investigationDecision(decision.decisionId);
          if (!current?.wake || current.delivery || current.intent) return;
          const reason = investigationHold(current);
          if (reason) {
            if (reason !== current.wake.reason) store.putInvestigationDecision({...current, wake: {...current.wake, reason}});
            return;
          }
          const thread = store.communicationThread(current.threadId);
          const key = keyForDecision(current.decisionId);
          if (store.wakeOutbox(thread.threadId, key)) return;
          const row = enqueueWake(store, thread, {operationKey: key, kind: 'investigation.approved',
            itemIds: ['investigation:' + current.decisionId + ':approved'], decisionId: current.decisionId,
            workspaceIdentity: current.wake.workspaceIdentity});
          save(originalAttempt(row, current.wake.attempt));
        });
      } catch (error) { onError(error); }
    }
  }

  // Re-read after every await. Multiple service processes can inspect a row, only the
  // transaction which fixed the attempt may issue a native send.
  function activeRows(threadId) {
    return store.pendingWakeOutbox(threadId).filter(row => {
      if (!consumed(row)) return true;
      save({...row, status: 'settled', reason: 'consumed'});
      return false;
    });
  }

  function finish(threadId, batchKey, receipt) {
    store.transaction(() => {
      for (const row of activeRows(threadId).filter(row => row.batchKey === batchKey && row.status === 'uncertain')) {
        const attempt = {...row.attempt, ...receipt};
        save({...row, attempt, ...(attempt.messageId ? {status: 'delivered', deliveredAt: stamp(), reason: null}
          : {reason: '唤醒通知回执待核对，保留原投递记录'})});
      }
    });
  }

  async function reconcile(threadId, group) {
    const row = group[0];
    if (row.status === 'uncertain') {
      const target = await transport.locate(row.repository, row.sessionId, row.workspaceIdentity, {history: true});
      const receipt = await transport.receipt(row.sessionId, row.attempt.mail, row.attempt, target.transcript);
      if (receipt?.messageId) finish(threadId, row.batchKey, receipt);
    }
    store.transaction(() => {
      const pending = activeRows(threadId).filter(r => r.batchKey === row.batchKey && r.status === 'delivered');
      if (!pending.some(r => now() - Date.parse(r.deliveredAt) >= (r.claimTimeoutMs ?? claimTimeoutMs))) return;
      const alertRow = pending[0];
      recordWakeOverdue(threadId, {operationKey: alertRow.operationKey, deliveredAt: alertRow.deliveredAt,
        itemIds: unique(pending.flatMap(r => r.itemIds))});
      for (const r of pending) save({...r, status: 'claim-overdue', reason: '等待主会话认领超时'});
    });
  }

  async function visit(threadId, sender) {
    let rows = store.transaction(() => activeRows(threadId));
    const groups = Map.groupBy(rows.filter(r => ['uncertain','delivered'].includes(r.status)), r => r.batchKey);
    for (const group of groups.values()) await reconcile(threadId, group);
    rows = rows.filter(r => r.status === 'deferred');
    if (!rows.length) return;
    const first = rows[0];
    const identity = first.workspaceIdentity ?? store.communicationThread(threadId)?.continuation?.workspaceIdentity ??
      rows.find(row => row.workspaceIdentity)?.workspaceIdentity;
    const target = sender ? await transport.locate(first.repository, first.sessionId, identity, {history: false}) : null;
    const state = !sender ? 'sender-unavailable' : target.state === 'idle' ? 'ready'
      : target.state === 'busy' ? 'session-busy' : 'session-unavailable';
    snapshot = {state, checkedAt: stamp()};
    if (state === 'ready') await refreshMergedDelivery?.(threadId);
    // The sender might have died during session lookup or merge reconciliation.
    const ready = state === 'ready' && await transport.senderAvailable();
    if (!ready && state === 'ready') snapshot = {state: 'sender-unavailable', checkedAt: stamp()};
    const reserved = store.transaction(() => {
      const candidates = activeRows(threadId).filter(r => r.status === 'deferred' && (!r.workspaceIdentity || !identity || r.workspaceIdentity === identity));
      if (!ready) {
        const reason = snapshot.state + (target?.reason ? '：' + target.reason : '');
        for (const row of candidates) if (row.reason !== reason) save({...row, reason});
        return null;
      }
      if (!candidates.length) return null;
      const mail = mailFor(candidates);
      const batchKey = candidates[0].operationKey;
      const attempt = {at: stamp(), mail};
      for (const row of candidates) save({...row, batchKey, attempt, workspaceIdentity: target.workspaceIdentity,
        status: 'uncertain', reason: '正在向绑定会话投递办理通知'});
      return {mail, batchKey};
    });
    if (!reserved) return;
    let receipt;
    try { receipt = await transport.send(first.sessionId, reserved.mail); }
    catch (error) {
      if (error.nativeCode === 'no_active_sender_terminal' && !error.receipt?.requestId) {
        // Orca rejected the emitter before accepting a request. The terminal can
        // disappear between its successful preflight and the native mutation.
        snapshot = {state: 'sender-unavailable', checkedAt: stamp()};
        store.transaction(() => {
          for (const row of activeRows(threadId).filter(r => r.batchKey === reserved.batchKey && r.status === 'uncertain')) {
            const {attempt, batchKey, ...pending} = row;
            save({...pending, status: 'deferred', reason: snapshot.state});
          }
        });
        return;
      }
      receipt = {requestId: error.receipt?.requestId, nativeCode: error.nativeCode};
    }
    finish(threadId, reserved.batchKey, receipt);
  }

  let active;
  async function cycle() {
    const sender = await transport.senderAvailable();
    snapshot = {state: sender ? 'ready' : 'sender-unavailable', checkedAt: stamp()};
    try { await collectWakeReports?.(); } catch (error) { onError(error); }
    await migrate();
    for (const threadId of unique(store.pendingWakeOutbox().map(row => row.threadId))) {
      try { await visit(threadId, sender); } catch (error) { onError(error); }
    }
  }
  return {submit, renudge, health: () => ({...snapshot}),
    get(threadId, operationKey) {
      let row = store.wakeOutbox(threadId, operationKey);
      while (row?.status === 'superseded') row = store.wakeOutbox(threadId, row.reason);
      return row && {...response(row), operationKey};
    },
    poll() {
      if (!active) active = cycle().finally(() => { active = undefined; });
      return active;
    }};
}
