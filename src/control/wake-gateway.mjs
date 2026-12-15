import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {nativeWriteUnsent} from '../agents/native-orca.mjs';
import {issueContinuationOrca} from '../agents/issue-continuation-orca.mjs';
import {communicationError, communicationTargetArgs, validateOperationKey} from '../domain/communication.mjs';
import {threadDeliveryTerminal} from './communication-drive.mjs';
import {investigationWakeHold, investigationWakeMail, reconcileInvestigation} from './investigation-wake.mjs';
import {enqueueWake, wakeSources} from './wake-outbox.mjs';

const projectCli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const conflict = message => communicationError(409, 'wake-conflict', message);
const unique = values => [...new Set(values)];
const keyForDecision = id => 'investigation-' + id;
const wakeBatchKey = row => row.batchKey ?? row.operationKey;
const receiptExpired = '唤醒通知回执未明，已停止自动核对，可手动补发';
const retryWaiting = (retry, time) => retry && time >= retry.startedAt && time < retry.nextAt;

function nextRetry(retry, time) {
  const step = Math.min((retry?.step ?? -1) + 1, 5);
  return {step, startedAt: time, nextAt: time + Math.min(15_000 * 2 ** step, 300_000)};
}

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

function consumed(store, row) {
  if (row.status === 'settled') return true;
  const thread = store.communicationThread(row.threadId);
  const project = store.get(row.repository);
  if (!project || project.state === 'removed' || thread?.sessionId !== row.sessionId ||
      thread.repository !== row.repository || (row.runId && thread.continuation?.intakeRunId !== row.runId)) return true;
  if (row.sources) return row.sources.every(key => {
    const source = store.wakeOutbox(row.threadId, key);
    return !source || consumed(store, source);
  });
  if (row.decisionId) {
    const decision = store.investigationDecision(row.decisionId);
    return !decision || decision.intent || decision.delivery || investigationHold(store, decision);
  }
  // Terminal batches already settle ordinary sources while retaining their delivery notices.
  if (row.kind !== 'delivery.changed' &&
      (thread.mergedDelivery || (thread.releasedAt && !threadDeliveryTerminal(store, thread)))) return true;
  // Reading past a report does not acknowledge its receipt. worker.received
  // settles the report's item in the event transaction.
  if (row.kind === 'worker.reported') return false;
  // The session can ack the answer before the sender records its receipt.
  // Keep reconciling the original attempt so later reply work sees that delivery.
  if (row.kind === 'input.resolved' && row.status === 'uncertain') return false;
  if (row.sequence) return thread.readSequence >= row.sequence;
  if (row.pendingItemIds) return false;
  return thread.readSequence > row.readSequence && thread.readSequence >= row.createdSequence;
}

function investigationHold(store, decision) {
  // Direct operator approvals can predate the service's wake projection.
  const thread = store.communicationThread(decision.threadId);
  if (!thread) return '原任务会话绑定已变化';
  return investigationWakeHold(store, decision.wake ? decision : {...decision, wake: {sessionId: thread.sessionId}});
}

function retryMembers(store, anchor) {
  if (!anchor) return [];
  return store.pendingWakeOutbox(anchor.threadId).filter(row => wakeBatchKey(row) === wakeBatchKey(anchor) &&
    row.overdueKey === anchor.overdueKey && ['uncertain', 'claim-overdue'].includes(row.status) && !consumed(store, row));
}

// Rebuild manual retries from their original sources, including retries queued before this upgrade.
function outstandingSources(store, rows) {
  return wakeSources(store, rows).filter(row => !consumed(store, row));
}

function pendingSources(store, rows) {
  return outstandingSources(store, rows)
    .map(row => row.pendingItemIds ? {...row, itemIds: row.pendingItemIds} : row);
}

// Older alerts cover a whole batch. New alerts identify exactly the members
// whose individual deadlines elapsed during the same reconciliation.
export function wakeAlertProjections(store, threadId, events) {
  const alerts = events.filter(event => event.type === 'claim-overdue');
  const projections = new Map();
  if (!alerts.length) return projections;
  const pending = store.pendingWakeOutbox(threadId).filter(row => row.status === 'claim-overdue' && !consumed(store, row));
  const byAlert = Map.groupBy(pending, row => row.overdueKey ?? wakeBatchKey(row));
  for (const {alert: {wakeKey}} of alerts) {
    const anchor = store.wakeOutbox(threadId, wakeKey);
    const members = anchor && byAlert.get(anchor.overdueKey ?? wakeBatchKey(anchor));
    if (members) {
      projections.set(wakeKey, {wakeStatus: 'claim-overdue',
        pendingItemIds: unique(pendingSources(store, members).flatMap(row => row.itemIds))});
    } else {
      const retried = anchor?.renudgedBy || anchor?.status === 'superseded';
      projections.set(wakeKey, {wakeStatus: retried ? 'superseded' : 'settled'});
    }
  }
  return projections;
}

export function wakeGateway(store, filename, {
  transport = issueContinuationOrca(undefined, {fromTerminal: true}), api, refreshMergedDelivery,
  collectWakeReports, recordWakeOverdue, run, now = Date.now, claimTimeoutMs = 300_000,
  monotonicNow = now === Date.now ? () => performance.now() : now,
  senderProbeIntervalMs = 0, senderHealthTtlMs, blockedLookupTtlMs = 8_000,
  terminalSessionGraceMs = 3_600_000, uncertainMaxAgeMs = 86_400_000,
  onError = error => console.error('任务唤醒核对失败', error.message),
} = {}) {
  if (!Number.isFinite(senderProbeIntervalMs) || senderProbeIntervalMs < 0) {
    throw new RangeError('senderProbeIntervalMs 须为非负有限数值');
  }
  if (senderHealthTtlMs !== undefined && (!Number.isSafeInteger(senderHealthTtlMs) || senderHealthTtlMs <= 0)) {
    throw new RangeError('senderHealthTtlMs 须为正整数');
  }
  if (senderProbeIntervalMs > 0 && senderHealthTtlMs !== undefined && senderHealthTtlMs <= senderProbeIntervalMs) {
    throw new RangeError('senderHealthTtlMs 须大于 senderProbeIntervalMs');
  }
  if (!Number.isSafeInteger(blockedLookupTtlMs) || blockedLookupTtlMs <= 0) {
    throw new RangeError('blockedLookupTtlMs 须为正整数');
  }
  for (const [key, value] of Object.entries({terminalSessionGraceMs, uncertainMaxAgeMs})) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(key + ' 须为正整数');
  }
  const healthTtlMs = senderHealthTtlMs ?? Math.max(8_000, senderProbeIntervalMs + 5_000);
  let snapshot = {state: 'sender-unavailable'};
  let lastVerifiedAt = null;
  let lastProbeAt = null;
  let inFlight = null;
  const deferredRetries = new Map();
  const receiptRetries = new Map();
  const investigationRetries = new Map();
  let initialProbe;
  let wakeCursor;
  const stamp = () => new Date(now()).toISOString();
  const response = row => publicStatus(row, claimTimeoutMs);

  function expireHealth(time) {
    const expired = lastVerifiedAt !== null && (time < lastVerifiedAt || time - lastVerifiedAt >= healthTtlMs);
    if (inFlight && (expired || time < inFlight.since || time - inFlight.since >= blockedLookupTtlMs)) {
      inFlight.expired = true;
    }
    if (expired || inFlight?.expired) lastVerifiedAt = null;
  }

  function health() {
    expireHealth(monotonicNow());
    return snapshot.state === 'sender-unavailable' || lastVerifiedAt !== null ? {...snapshot} : {state: 'sender-unavailable'};
  }

  function setHealth(state, coordinatorHandle) {
    const checkedAt = now();
    lastVerifiedAt = state === 'sender-unavailable' ? null : monotonicNow();
    snapshot = {state, checkedAt: new Date(checkedAt).toISOString(),
      ...(state !== 'sender-unavailable' && coordinatorHandle && {coordinatorHandle})};
  }

  async function probeSender(targetState = 'ready') {
    try {
      const coordinatorHandle = transport.senderTerminalHandle ? await transport.senderTerminalHandle() : undefined;
      const available = transport.senderTerminalHandle ? Boolean(coordinatorHandle) : await transport.senderAvailable();
      setHealth(available ? targetState : 'sender-unavailable', coordinatorHandle);
      return available;
    } catch (error) {
      setHealth('sender-unavailable');
      throw error;
    } finally {
      lastProbeAt = monotonicNow();
    }
  }

  function initializeSender() {
    return initialProbe ??= probeSender().catch(onError);
  }

  function senderProbeDue(time) {
    return time < lastProbeAt || (senderProbeIntervalMs > 0 && time - lastProbeAt >= senderProbeIntervalMs);
  }

  async function lookup(read) {
    if (inFlight) return read(inFlight.touch);
    const operation = {since: monotonicNow(), expired: false, touch() {
      if (inFlight !== operation) return;
      const time = monotonicNow();
      expireHealth(time);
      if (!operation.expired) operation.since = time;
    }};
    inFlight = operation;
    try { return await read(operation.touch); }
    finally {
      expireHealth(monotonicNow());
      inFlight = null;
    }
  }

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

  function resetNewWakes(threadId) {
    // Upserts keep rowid, so this also sees inserts by other registry connections
    // without treating status changes or an idempotent submit as a new wake.
    wakeCursor ??= store.latestWakeOutboxRowId();
    const insertions = store.newWakeOutboxThreads(wakeCursor);
    for (const {threadId: insertedThread, rowId} of insertions) {
      deferredRetries.delete(insertedThread);
      for (const retry of receiptRetries.get(insertedThread)?.values() ?? []) retry.wait = undefined;
      wakeCursor = Math.max(wakeCursor, rowId);
    }
    if (insertions.length) {
      const threads = new Set(insertions.map(row => row.threadId));
      for (const [decisionId, retry] of investigationRetries) {
        if (threads.has(retry.threadId)) investigationRetries.delete(decisionId);
      }
    }
    return insertions.some(row => row.threadId === threadId);
  }

  function submit(threadId, {operationKey, intakeRunId: runId, itemIds, claimTimeoutMs: timeout, workspaceIdentity}) {
    validateOperationKey(operationKey);
    if (!Array.isArray(itemIds) || !itemIds.length ||
        !itemIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\r\n]/.test(id)) ||
        (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) throw conflict('唤醒待办或认领时限无效');
    return store.transaction(() => {
      const thread = store.communicationThread(threadId);
      if (!thread || !runId || thread.continuation?.intakeRunId !== runId) throw conflict('原任务续办绑定已变化');
      if (store.operation(thread.repository, threadId + '-intake')?.engineVersion === 'v2') {
        throw conflict('原 v2 Run 的唤醒须由本地跃迁投影生成');
      }
      const prior = store.wakeOutbox(threadId, operationKey);
      if (prior && (prior.runId !== runId || !isDeepStrictEqual(prior.itemIds, itemIds) || prior.claimTimeoutMs !== timeout)) throw conflict('同键唤醒请求与原待办不符');
      if (prior) return get(threadId, operationKey);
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
      const thread = store.communicationThread(threadId);
      if (thread?.releasedAt) throw communicationError(409, 'thread-released', '本事项已释放主会话，手动补发已关闭');
      const row = store.wakeOutbox(threadId, wakeKey);
      const pending = retryMembers(store, row);
      if (!pending.length) throw conflict('仅可补发回执未明或认领超时且未消费的唤醒');
      const sources = outstandingSources(store, pending);
      const items = members => unique(members.flatMap(source => source.pendingItemIds ?? source.itemIds));
      const groups = Map.groupBy(sources, source => source.claimTimeoutMs ?? claimTimeoutMs);
      const retryKeys = new Map();
      let next;
      for (const [timeout, members] of groups) {
        // The operator key identifies the entire retry. Each deadline owns its
        // sources independently; visit reserves all these rows in one send.
        const key = next ? randomUUID() : operationKey;
        const retry = enqueueWake(store, thread, {operationKey: key, kind: 're-nudge',
          ...(!next && {originalKey: wakeKey}), itemIds: items(next ? members : sources),
          claimTimeoutMs: timeout, sources: members.map(source => source.operationKey),
          workspaceIdentity: members[0].workspaceIdentity});
        next ??= retry;
        for (const source of members) {
          retryKeys.set(source.operationKey, key);
          save({...source, status: 'superseded', reason: key});
        }
      }
      // A retry queued by an older gateway can span multiple original deadlines.
      for (const member of pending.filter(row => row.sources)) {
        const coveredBy = unique(member.sources.filter(key => retryKeys.has(key)).map(key => retryKeys.get(key)));
        save({...member, status: 'superseded', reason: operationKey, coveredBy});
      }
      if (!pending.some(member => member.operationKey === wakeKey)) save({...row, status: 'settled', renudgedBy: operationKey});
      return response(next);
    });
  }

  function mailFor(candidates) {
    const rows = pendingSources(store, candidates);
    const {repository, threadId} = rows[0];
    const thread = store.communicationThread(threadId);
    const url = typeof api === 'function' ? api() : api;
    const cli = 'XIESHU_PROJECT_STATE=' + quote(filename) + ' ' + [process.execPath, projectCli].map(quote).join(' ') + ' communication';
    const target = [quote(repository), communicationTargetArgs(thread), ...(url ? ['--api', quote(url)] : [])].join(' ');
    const latestUser = Math.max(0, ...rows.filter(row => ['input.resolved','message.recorded'].includes(row.kind)).map(row => row.sequence));
    const snapshot = store.threadDriveSnapshot(threadId);
    const verifyMergeIds = new Set(snapshot?.intakeRunId && snapshot.intakeRunId === thread?.continuation?.intakeRunId
      ? (snapshot.ready ?? []).filter(item => item.verifyMerge).map(item => item.id) : []);
    const needsRead = rows.some(row => row.kind !== 'continuation' || row.itemIds.some(id => id.startsWith('reply:')));
    const details = [];
    let continuationListed = false;
    const verifyListed = new Set();
    for (const row of rows) {
      if (row.mail && !row.pendingItemIds) { details.push(row.mail.body); continue; }
      if (row.decisionId) {
        const decision = store.investigationDecision(row.decisionId);
        details.push(investigationWakeMail({...decision, wake: decision.wake ?? row}, filename).body);
      }
      if (row.kind === 'continuation') {
        if (!continuationListed) {
          continuationListed = true;
          details.push(cli + ' continuation ' + target + '，回读并认领当前可办项。');
        }
        for (const id of row.itemIds) {
          if (!verifyMergeIds.has(id) || verifyListed.has(id)) continue;
          verifyListed.add(id);
          details.push('本项只需核对 PR 合入，回读确认后直接运行以下命令即可认领、核对并回传，无需再读 read 或另发消息：\n' +
            cli + ' continuation-verify ' + target + ' --item ' + quote(id));
        }
      }
    }
    const first = candidates[0];
    const subject = '协枢待办 ' + (first.decisionId ?
      store.investigationDecision(first.decisionId).wake?.operationKey ?? first.operationKey : first.operationKey);
    return {subject, body: [
      '协枢任务对话 ' + threadId + ' 有待办。请在原会话回读最新状态。',
      ...(needsRead ? [cli + ' read ' + target] : []),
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
    resetNewWakes();
    const intents = new Set();
    for (const decision of store.pendingInvestigationWakes()) {
      try {
        if (decision.intent) {
          const {decisionId, intent, wake, threadId} = decision;
          // The investigation reconciler gives the original dispatch 30s to finish.
          if (now() - Date.parse(wake.claimedAt) < 30_000) continue;
          intents.add(decisionId);
          const prior = investigationRetries.get(decisionId);
          const retry = prior?.operationKey === intent.operationKey ? prior : undefined;
          if (retryWaiting(retry, monotonicNow())) continue;
          try { await lookup(() => reconcileInvestigation(store, decision, run, now())); }
          finally {
            const current = store.investigationDecision(decisionId);
            const inserted = resetNewWakes(threadId);
            if (!current?.intent || current.delivery || inserted) investigationRetries.delete(decisionId);
            else investigationRetries.set(decisionId, {...nextRetry(retry, monotonicNow()), operationKey: intent.operationKey, threadId});
          }
          continue;
        }
        const inserted = store.transaction(() => {
          const current = store.investigationDecision(decision.decisionId);
          if (!current?.wake || current.delivery || current.intent) return;
          const reason = investigationHold(store, current);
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
          return true;
        });
        if (inserted) resetNewWakes();
      } catch (error) { onError(error); }
    }
    for (const id of investigationRetries.keys()) if (!intents.has(id)) investigationRetries.delete(id);
  }

  function retainTerminalDelivery(row) {
    // Manual retries can contain both a delivery notice and ordinary task items.
    const sources = row.sources ? outstandingSources(store, [row]) : [row];
    const ordinary = sources.filter(source => source.kind !== 'delivery.changed');
    for (const source of ordinary) save({...source, status: 'settled', reason: 'delivery-ended'});
    const hasDelivery = sources.length > ordinary.length;
    if (row.sources && !hasDelivery) save({...row, status: 'settled', reason: 'delivery-ended'});
    return hasDelivery;
  }

  // Re-read after every await. Multiple service processes can inspect a row, only the
  // transaction which fixed the attempt may issue a native send.
  function activeRows(threadId, terminal) {
    const active = [];
    for (const row of store.pendingWakeOutbox(threadId)) {
      if (!consumed(store, row)) {
        if (terminal && row.status === 'deferred' && !retainTerminalDelivery(row)) continue;
        active.push(row);
        continue;
      }
      save({...row, status: 'settled', reason: 'consumed'});
      // A read answer relinquishes coverage. Let its continuation inherit the
      // receipt and original deadline through the same path as a late submit.
      if (!row.coveredContinuations || !row.deliveredAt ||
          store.communicationThread(threadId)?.readSequence < row.sequence) continue;
      for (const key of row.coveredContinuations) {
        const covered = store.wakeOutbox(threadId, key);
        if (covered?.status !== 'superseded' || !covered.coveredBy?.includes(row.operationKey)) continue;
        const {coveredBy, ...continuation} = covered;
        const pendingItemIds = (covered.pendingItemIds ?? covered.itemIds)
          .filter(id => id.startsWith('reply:') && row.itemIds.includes(id));
        const pending = {...continuation, status: 'deferred', pendingItemIds};
        if (terminal || consumed(store, pending)) continue;
        if (coveredBy.length > 1) {
          // Other notices still own their items. Replace just this notice in
          // the aggregate, so a later ack/claim can advance independently.
          pending.operationKey = randomUUID();
          pending.itemIds = pendingItemIds;
          save({...covered, coveredBy: coveredBy.map(owner => owner === row.operationKey ? pending.operationKey : owner)});
        }
        save(pending);
        active.push(pending);
      }
    }
    return active;
  }

  function finish(threadId, batchKey, receipt) {
    store.transaction(() => {
      for (const row of activeRows(threadId).filter(row => wakeBatchKey(row) === batchKey && row.status === 'uncertain')) {
        const attempt = {...row.attempt, ...receipt};
        save({...row, attempt, ...(attempt.messageId ? {status: 'delivered', deliveredAt: stamp(), reason: null}
          : {reason: '唤醒通知回执待核对，保留原投递记录'})});
      }
    });
  }

  function wakeWorkspace(thread, rows) {
    return rows[0]?.workspaceIdentity ?? thread?.continuation?.workspaceIdentity ??
      rows.find(row => row.workspaceIdentity)?.workspaceIdentity;
  }

  function matchesWakeIdentity(row, identity) {
    return !row.workspaceIdentity || !identity || row.workspaceIdentity === identity;
  }

  function resolveWakeCoverage(threadId, rows, identity) {
    const coverage = new Map();
    for (const row of rows) {
      if (matchesWakeIdentity(row, identity) && ['delivered', 'uncertain', 'claim-overdue'].includes(row.status)) {
        for (const source of pendingSources(store, [row])) {
          for (const id of source.itemIds) coverage.set(id, row.operationKey);
        }
      }
    }
    const deferred = rows.filter(row => row.status === 'deferred' && matchesWakeIdentity(row, identity));
    const replyIds = unique(deferred.filter(row => row.kind === 'continuation')
      .flatMap(row => row.pendingItemIds ?? row.itemIds).filter(id => id.startsWith('reply:') && !coverage.has(id)));
    const acknowledged = new Map();
    for (const notice of store.acknowledgedReplyWakes(threadId, replyIds)) {
      if (notice.workspaceIdentity && identity && notice.workspaceIdentity !== identity) continue;
      for (const id of notice.itemIds) if (id.startsWith('reply:')) acknowledged.set(id, notice);
    }
    return rows.map(row => {
      if (row.status !== 'deferred' || !matchesWakeIdentity(row, identity)) return row;
      const pendingIds = row.pendingItemIds ?? row.itemIds;
      const uncovered = pendingIds.filter(id => !coverage.has(id));
      if (row.kind !== 're-nudge' && pendingIds.length && !uncovered.length) {
        const coveredBy = unique(pendingIds.map(id => coverage.get(id)));
        const covered = {...row, status: 'superseded', reason: '待办已由既有通知覆盖', coveredBy};
        save(covered);
        if (row.kind === 'continuation') {
          for (const key of coveredBy) {
            const notice = store.wakeOutbox(threadId, key);
            if (notice.kind === 'input.resolved' && pendingIds.some(id => id.startsWith('reply:') && notice.itemIds.includes(id))) {
              save({...notice, coveredContinuations: unique([...(notice.coveredContinuations ?? []), row.operationKey])});
            }
          }
        }
        return covered;
      }
      if (row.kind === 'continuation' && uncovered.length && uncovered.every(id => acknowledged.has(id))) {
        // Ack consumed the answer notice, but the late continuation still owns
        // its claim deadline. Reuse the delivery time without sending again.
        const notices = unique(uncovered.map(id => acknowledged.get(id)));
        const deliveredAt = notices.map(notice => notice.deliveredAt).sort().at(-1);
        const delivered = {...row, status: 'delivered', reason: '答复通知已读，等待认领', deliveredAt,
          batchKey: row.operationKey, pendingItemIds: uncovered,
          ...(notices.length === 1 && uncovered.length === pendingIds.length && {attempt: notices[0].attempt})};
        save(delivered);
        for (const id of uncovered) coverage.set(id, row.operationKey);
        return delivered;
      }
      return row;
    });
  }

  function scan(threadId) {
    const state = store.transaction(() => {
      const thread = store.communicationThread(threadId);
      const terminal = thread && threadDeliveryTerminal(store, thread);
      const active = activeRows(threadId, terminal);
      const deferred = active.filter(row => row.status === 'deferred');
      const pendingReply = deferred.some(row => row.kind === 'continuation' &&
        (row.pendingItemIds ?? row.itemIds).some(id => id.startsWith('reply:')));
      // Inherit acknowledged delivery before applying any external retry policy.
      const rows = pendingReply ? resolveWakeCoverage(threadId, active, wakeWorkspace(thread, deferred)) : active;
      const overdue = rows.filter(row => row.status === 'delivered' &&
        now() - Date.parse(row.deliveredAt) >= (row.claimTimeoutMs ?? claimTimeoutMs));
      for (const group of Map.groupBy(overdue, wakeBatchKey).values()) {
        const alert = group[0];
        recordWakeOverdue(threadId, {operationKey: alert.operationKey, deliveredAt: alert.deliveredAt,
          itemIds: unique(pendingSources(store, group).flatMap(row => row.itemIds))});
        for (const {operationKey} of group) {
          // Coverage may have attached a reply to this notice in the same scan.
          const row = store.wakeOutbox(threadId, operationKey);
          save({...row, overdueKey: alert.operationKey, status: 'claim-overdue', reason: '等待主会话认领超时'});
        }
      }
      return {rows, terminal};
    });
    resetNewWakes(); // activeRows can create a replacement row in this transaction.
    return state;
  }

  function stopReceiptChecks(threadId, batchKey) {
    store.transaction(() => {
      for (const row of store.pendingWakeOutbox(threadId)) {
        if (wakeBatchKey(row) === batchKey && row.status === 'uncertain' && row.reason !== receiptExpired) {
          save({...row, reason: receiptExpired});
        }
      }
    });
  }

  async function reconcileReceipt(row, retries, ensureSender) {
    const {threadId, repository, sessionId, workspaceIdentity, attempt} = row;
    const batchKey = wakeBatchKey(row);
    const prior = retries.get(batchKey);
    if (prior?.stopped) return false;
    const firstSeenAt = prior?.firstSeenAt ?? now();
    const attemptedAt = Date.parse(attempt?.at);
    const baseAt = Number.isFinite(attemptedAt) ? Math.min(attemptedAt, firstSeenAt) : firstSeenAt;
    const expired = () => row.reason === receiptExpired || now() - baseAt >= uncertainMaxAgeMs;
    if (expired() && prior) {
      stopReceiptChecks(threadId, batchKey);
      retries.set(batchKey, {stopped: true});
      return false;
    }
    if (retryWaiting(prior?.wait, monotonicNow())) return false;
    let delivered = false;
    try {
      // Restore or renew sender health before the history and receipt reads.
      if (health().state !== 'ready' || senderProbeDue(monotonicNow())) await ensureSender().catch(onError);
      const target = await lookup(() => transport.locate(repository, sessionId, workspaceIdentity, {history: true}));
      const receipt = await lookup(() => transport.receipt(sessionId, attempt?.mail, attempt, target?.transcript));
      if (receipt?.messageId) {
        finish(threadId, batchKey, receipt);
        delivered = true;
      }
    } finally {
      // New rows written during this read must reach the remaining batches.
      resetNewWakes();
      if (delivered) retries.delete(batchKey);
      else if (expired()) {
        stopReceiptChecks(threadId, batchKey);
        retries.set(batchKey, {stopped: true});
      } else retries.set(batchKey, {firstSeenAt, wait: nextRetry(prior?.wait, monotonicNow())});
    }
    return true;
  }

  function unavailableSince(row) {
    const since = Date.parse(row.terminalUnavailableSince);
    return Number.isFinite(since) ? since : now();
  }

  async function deliver(threadId, rows, terminal, ensureSender) {
    const first = rows[0];
    const identity = wakeWorkspace(store.communicationThread(threadId), rows);
    await ensureSender();
    const senderVerified = health().state !== 'sender-unavailable';
    // On terminal threads activeRows only keeps delivery notices for sending.
    const target = senderVerified || terminal
      ? await lookup(() => transport.locate(first.repository, first.sessionId, identity, {history: false})) : null;
    const state = target?.state === 'idle' ? 'ready' : target?.state === 'busy' ? 'session-busy' : 'session-unavailable';
    if (state === 'ready') await refreshMergedDelivery?.(threadId);
    // The sender might have died during session lookup or merge reconciliation.
    const available = senderVerified && await probeSender(state);
    const ready = available && state === 'ready';
    const reserved = store.transaction(() => {
      const thread = store.communicationThread(threadId);
      const terminal = thread && threadDeliveryTerminal(store, thread);
      const rows = activeRows(threadId, terminal).filter(row => matchesWakeIdentity(row, identity));
      const candidates = resolveWakeCoverage(threadId, rows, identity).filter(row => row.status === 'deferred');
      if (!ready) {
        const reason = health().state + (target?.reason ? '：' + target.reason : '');
        let blocked = false;
        for (const row of candidates) {
          if (terminal && target && state === 'session-unavailable') {
            const since = unavailableSince(row);
            const terminalUnavailableSince = new Date(since).toISOString();
            if (now() - since >= terminalSessionGraceMs) {
              save({...row, terminalUnavailableSince, status: 'settled', reason: 'terminal-session-unavailable'});
              continue;
            }
            const unavailable = state + (target.reason ? '：' + target.reason : '');
            if (row.reason !== unavailable || row.terminalUnavailableSince !== terminalUnavailableSince) {
              save({...row, reason: unavailable, terminalUnavailableSince});
            }
          } else if (row.reason !== reason || (row.terminalUnavailableSince && (!terminal || target))) {
            const {terminalUnavailableSince, ...other} = row;
            save({...other, reason, ...(!target && terminal && terminalUnavailableSince && {terminalUnavailableSince})});
          }
          blocked = true;
        }
        return {blocked};
      }
      if (!candidates.length) return null;
      const mail = mailFor(candidates);
      const batchKey = candidates[0].operationKey;
      const attempt = {at: stamp(), mail};
      for (const {terminalUnavailableSince, ...row} of candidates) {
        save({...row, batchKey, attempt, workspaceIdentity: target.workspaceIdentity,
          status: 'uncertain', reason: '正在向绑定会话投递办理通知'});
      }
      return {mail, batchKey};
    });
    resetNewWakes();
    if (!reserved?.mail) return reserved?.blocked;
    let receipt;
    try { receipt = await transport.send(first.sessionId, reserved.mail); }
    catch (error) {
      if (nativeWriteUnsent(error, {send: true})) {
        const lostSender = error.nativeCode === 'no_active_sender_terminal';
        if (lostSender) setHealth('sender-unavailable');
        store.transaction(() => {
          for (const row of activeRows(threadId).filter(r => wakeBatchKey(r) === reserved.batchKey && r.status === 'uncertain')) {
            const {attempt, batchKey, ...pending} = row;
            save({...pending, status: 'deferred', reason: lostSender ? snapshot.state : '通知未发出，等待重试'});
          }
        });
        return true;
      }
      receipt = {requestId: error?.receipt?.requestId, messageId: error?.receipt?.messageId, nativeCode: error?.nativeCode};
    }
    finish(threadId, reserved.batchKey, receipt);
    return false;
  }

  async function visit(threadId, ensureSender) {
    let state = scan(threadId);
    const batches = Map.groupBy(state.rows.filter(row => row.status === 'uncertain'), wakeBatchKey);
    const retries = receiptRetries.get(threadId) ?? new Map();
    for (const key of retries.keys()) if (!batches.has(key)) retries.delete(key);
    if (batches.size) receiptRetries.set(threadId, retries);
    else receiptRetries.delete(threadId);
    let checked = false;
    for (const [row] of batches.values()) {
      try { checked = await reconcileReceipt(row, retries, ensureSender) || checked; }
      catch (error) { checked = true; onError(error); }
    }
    if (checked) state = scan(threadId);
    const rows = state.rows.filter(row => row.status === 'deferred');
    if (!rows.length) {
      deferredRetries.delete(threadId);
      return;
    }
    const graceDue = state.terminal && rows.some(row => now() - unavailableSince(row) >= terminalSessionGraceMs);
    if (!graceDue && retryWaiting(deferredRetries.get(threadId), monotonicNow())) return;
    let blocked = true;
    try { blocked = await deliver(threadId, rows, state.terminal, ensureSender); }
    finally {
      // Receipt handling can split an acknowledged wake while the send is in flight.
      const inserted = resetNewWakes(threadId);
      if (blocked && !inserted) deferredRetries.set(threadId, nextRetry(deferredRetries.get(threadId), monotonicNow()));
      else deferredRetries.delete(threadId);
    }
  }

  let active;
  async function cycle() {
    let probed = false;
    async function ensureSender() {
      // Reconciliation can uncover a deferred wake or outlast a verified handle.
      if (!probed || senderProbeDue(monotonicNow()) ||
          (snapshot.state !== 'sender-unavailable' && health().state === 'sender-unavailable')) {
        probed = true;
        await probeSender();
      }
    }
    // Publish the first verified sender before any potentially slow inbox or investigation read.
    if (lastProbeAt === null) {
      await initializeSender();
      probed = true;
    }
    try { if (collectWakeReports) await lookup(collectWakeReports); } catch (error) { onError(error); }
    await migrate();
    resetNewWakes();
    let pending = store.pendingWakeOutbox();
    const time = monotonicNow();
    expireHealth(time);
    const idle = !pending.some(row => row.status === 'deferred');
    if (lastVerifiedAt === null || (idle && snapshot.state !== 'ready') ||
        !senderProbeIntervalMs || senderProbeDue(time)) {
      await ensureSender().catch(onError);
      // A writer can add work while the terminal probe is pending.
      resetNewWakes();
      pending = store.pendingWakeOutbox();
    }
    const threads = new Set(pending.map(row => row.threadId));
    for (const retries of [deferredRetries, receiptRetries]) {
      for (const threadId of retries.keys()) if (!threads.has(threadId)) retries.delete(threadId);
    }
    for (const threadId of threads) {
      try { await visit(threadId, ensureSender); } catch (error) { onError(error); }
    }
  }
  function get(threadId, operationKey) {
    const original = store.wakeOutbox(threadId, operationKey);
    let row = original;
    while (row?.status === 'superseded') {
      // Several independent notices collectively own this request. Each keeps
      // its own receipt and deadline, so there is no single receipt to expose.
      if (row.coveredBy?.length > 1) break;
      row = store.wakeOutbox(threadId, row.coveredBy?.[0] ?? row.reason);
    }
    return row && {...response(row), operationKey, itemIds: original.itemIds};
  }

  return {submit, renudge, health, get, initializeSender,
    poll() {
      if (!active) active = cycle().finally(() => { active = undefined; });
      return active;
    }};
}
