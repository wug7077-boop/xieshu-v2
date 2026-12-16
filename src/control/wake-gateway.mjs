import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { nativeWriteUnsent } from '../agents/native-orca.mjs';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { communicationError, communicationTargetArgs, normalizeSessionId, validateOperationKey } from '../domain/communication.mjs';
import { threadDeliveryTerminal } from './communication-drive.mjs';
import { investigationWakeHold, investigationWakeMail, reconcileInvestigation } from './investigation-wake.mjs';
import {
  enqueueWake, enqueueWakeRetries, overdueOperationKey, overdueWakeGroups, wakeAlertKey, wakeBatchKey, wakeSources,
} from './wake-outbox.mjs';

const terminalGraceMs = 3_600_000;
const projectCli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const conflict = message => communicationError(409, 'wake-conflict', message);
const unique = values => [...new Set(values)];

function publicStatus(row, defaultTimeoutMs) {
  if (!row) return null;
  const { operationKey, status, reason, itemIds, deliveredAt, attempt, claimTimeoutMs } = row;
  return {
    operationKey, status, reason, itemIds: row.retryItemIds ?? itemIds,
    claimTimeoutMs: claimTimeoutMs ?? defaultTimeoutMs,
    ...(deliveredAt && { deliveredAt }),
    ...(attempt?.messageId && { messageId: attempt.messageId }),
    ...(attempt?.requestId && { requestId: attempt.requestId }),
  };
}

function nextBackoff(prior, time) {
  const step = Math.min((prior?.step ?? -1) + 1, 5);
  return { step, nextAt: time + Math.min(15_000 * 2 ** step, 300_000) };
}

function consumed(store, row) {
  if (row.status === 'settled') return true;
  const thread = store.communicationThread(row.threadId);
  const project = store.get(row.repository);
  if (!project || project.state === 'removed' || thread?.sessionId !== row.sessionId ||
      thread.repository !== row.repository || (row.runId && thread.continuation?.intakeRunId !== row.runId)) {
    return true;
  }
  if (row.sources) {
    return row.sources.every(key => {
      const source = store.wakeOutbox(row.threadId, key);
      return !source || consumed(store, source);
    });
  }
  if (row.decisionId) {
    const decision = store.investigationDecision(row.decisionId);
    if (!decision || decision.intent || decision.delivery) return true;
    const hold = investigationWakeHold(store, decision.wake ? decision : { ...decision, wake: { sessionId: thread.sessionId } });
    return Boolean(hold);
  }
  if (row.kind !== 'delivery.changed' &&
      (thread.mergedDelivery || (thread.releasedAt && !threadDeliveryTerminal(store, thread)))) return true;
  if (row.kind === 'worker.reported' || row.pendingItemIds) return false;
  if (row.kind === 'input.resolved' && row.status === 'uncertain') return false;
  if (row.sequence) return thread.readSequence >= row.sequence;
  return thread.readSequence > row.readSequence && thread.readSequence >= row.createdSequence;
}

function pendingWakeItems(store, group) {
  return unique(wakeSources(store, group).filter(row => !consumed(store, row))
    .flatMap(row => row.pendingItemIds ?? row.itemIds));
}

/** Keep a lightweight read-only projection for historical overdue alert events. */
export function wakeAlertProjections(store, threadId, events) {
  const projections = new Map();
  const alerts = events.filter(event => event.type === 'claim-overdue');
  if (!alerts.length) return projections;
  const pending = store.pendingWakeOutbox(threadId).filter(row => row.status === 'claim-overdue' && !consumed(store, row));
  const active = Map.groupBy(pending, wakeAlertKey);
  const retried = new Set(store.renudgedWakeRefs(threadId).map(wakeAlertKey));
  for (const event of alerts) {
    const wakeKey = event.alert?.wakeKey;
    const group = active.get(wakeKey);
    projections.set(wakeKey, group
      ? { wakeStatus: 'claim-overdue', pendingItemIds: pendingWakeItems(store, group) }
      : { wakeStatus: retried.has(wakeKey) ? 'superseded' : 'settled' });
  }
  return projections;
}

/** Slim wake gateway: dedicated sender probe + simple outbox queue + exponential backoff. */
export function wakeGateway(store, filename, {
  transport = issueContinuationOrca(undefined, { fromTerminal: true }),
  api,
  refreshMergedDelivery,
  collectWakeReports,
  recordWakeOverdue,
  run,
  now = Date.now,
  monotonicNow = now === Date.now ? () => performance.now() : now,
  senderProbeIntervalMs = 15_000,
  senderHealthTtlMs = Math.max(25_000, senderProbeIntervalMs + 5_000),
  blockedLookupTtlMs = 8_000,
  claimTimeoutMs = 300_000,
  uncertainMaxAgeMs = 24 * 3_600_000,
  onError = error => console.error('任务唤醒核对失败', error.message),
} = {}) {
  if (!Number.isFinite(senderProbeIntervalMs) || senderProbeIntervalMs < 0) {
    throw new RangeError('senderProbeIntervalMs 须为非负有限数值');
  }
  if (!Number.isSafeInteger(senderHealthTtlMs) || senderHealthTtlMs <= senderProbeIntervalMs) {
    throw new RangeError('senderHealthTtlMs 须为大于 senderProbeIntervalMs 的正整数');
  }
  if (!Number.isSafeInteger(blockedLookupTtlMs) || blockedLookupTtlMs <= 0) {
    throw new RangeError('blockedLookupTtlMs 须为正整数');
  }
  let snapshot = { state: 'sender-unavailable' };
  // Clamp clock regressions so a health read cannot redisplay an expired
  // handle. Only the polling loop changes the cached sender and its backoff.
  let lastTick = -Infinity;
  const senderTime = () => (lastTick = Math.max(lastTick, monotonicNow()));
  let verifiedAt = null;
  let activeLookup = null;
  let initialProbe;
  const senderInstance = randomUUID();
  const backoff = new Map();
  let lastOutboxId = store.latestWakeOutboxRowId();

  const stamp = () => new Date(now()).toISOString();
  const response = row => publicStatus(row, claimTimeoutMs);

  function save(row) {
    store.putWakeOutbox(row);
    if (!row.decisionId) return;
    const decision = store.investigationDecision(row.decisionId);
    if (!decision?.wake || decision.intent || decision.delivery) return;
    const wake = {
      ...decision.wake,
      reason: row.reason,
      ...(row.workspaceIdentity && { workspaceIdentity: row.workspaceIdentity }),
      ...(row.attempt && { attempt: row.attempt }),
    };
    if (row.status === 'deferred' && !row.attempt) delete wake.attempt;
    if (!isDeepStrictEqual(decision.wake, wake)) store.putInvestigationDecision({ ...decision, wake });
  }

  async function probeSender(targetState = 'ready') {
    try {
      const coordinatorHandle = transport.senderTerminalHandle ? await transport.senderTerminalHandle() : undefined;
      const available = transport.senderTerminalHandle ? Boolean(coordinatorHandle) : await transport.senderAvailable();
      verifiedAt = available ? senderTime() : null;
      snapshot = {
        state: available ? targetState : 'sender-unavailable',
        checkedAt: stamp(),
        ...(available && coordinatorHandle && { coordinatorHandle }),
      };
      return available;
    } catch (error) {
      verifiedAt = null;
      snapshot = { state: 'sender-unavailable', checkedAt: stamp() };
      throw error;
    }
  }

  function initializeSender() {
    return initialProbe ??= probeSender().catch(onError);
  }

  // Progress renews only the current read deadline. It cannot extend the
  // verified terminal lifetime or revive a handle after a stalled read.
  function senderExpired(time) {
    return verifiedAt !== null && (time < verifiedAt || time - verifiedAt >= senderHealthTtlMs ||
      (activeLookup && (time < activeLookup.since || time - activeLookup.since >= blockedLookupTtlMs)));
  }

  function expireSender(time) {
    if (senderExpired(time)) {
      verifiedAt = null;
      snapshot = { state: 'sender-unavailable' };
    }
  }

  function health() {
    return senderExpired(senderTime()) ? { state: 'sender-unavailable' } : { ...snapshot };
  }

  async function lookupWithDeadline(read) {
    const lookup = { since: senderTime() };
    activeLookup = lookup;
    const touch = () => {
      if (activeLookup !== lookup) return;
      const time = senderTime();
      expireSender(time);
      lookup.since = time;
    };
    try { return await read(touch); }
    finally {
      expireSender(senderTime());
      activeLookup = null;
    }
  }

  function submit(threadId, { operationKey, intakeRunId: runId, itemIds, claimTimeoutMs: timeout, workspaceIdentity }) {
    validateOperationKey(operationKey);
    if (!Array.isArray(itemIds) || !itemIds.length ||
        !itemIds.every(id => typeof id === 'string' && id.length > 0 && id.length <= 512 && !/[\r\n]/.test(id)) ||
        (timeout !== undefined && (!Number.isSafeInteger(timeout) || timeout <= 0))) {
      throw conflict('唤醒待办或认领时限无效');
    }
    return store.transaction(() => {
      const thread = store.communicationThread(threadId);
      if (!thread || !runId || thread.continuation?.intakeRunId !== runId) throw conflict('原任务续办绑定已变化');
      if (store.operation(thread.repository, threadId + '-intake')?.engineVersion === 'v2') {
        throw conflict('原 v2 Run 的唤醒须由本地跃迁投影生成');
      }
      const prior = store.wakeOutbox(threadId, operationKey);
      if (prior) {
        if (prior.runId !== runId || !isDeepStrictEqual(prior.itemIds, itemIds) || prior.claimTimeoutMs !== timeout) {
          throw conflict('同键唤醒请求与原待办不符');
        }
        return get(threadId, operationKey);
      }
      enqueueWake(store, thread, {
        kind: 'continuation', operationKey, runId, workspaceIdentity, itemIds,
        ...(timeout && { claimTimeoutMs: timeout }),
      });
      backoff.delete(threadId);
      return response(store.wakeOutbox(threadId, operationKey));
    });
  }

  function renudge(threadId, { operationKey, wakeKey }) {
    validateOperationKey(operationKey);
    validateOperationKey(wakeKey);
    return store.transaction(() => {
      const prior = store.wakeOutbox(threadId, operationKey);
      if (prior && prior.originalKey !== wakeKey) throw conflict('操作键已用于其他唤醒');
      if (prior) return response(prior);
      const thread = store.communicationThread(threadId);
      if (thread?.releasedAt) throw communicationError(409, 'thread-released', '本事项已释放主会话，手动补发已关闭');
      const alert = store.communicationOperation(threadId, overdueOperationKey(wakeKey))?.alert;
      const row = store.wakeOutbox(threadId, wakeKey);
      if (!alert && (!row || row.status === 'delivered')) throw conflict('唤醒不存在或尚未超过认领时限');
      const members = store.pendingWakeOutbox(threadId);
      if (row?.status === 'failed') members.push(row);
      const selected = alert ? wakeKey : wakeAlertKey(row);
      const activeMembers = members.filter(member =>
        ['uncertain', 'claim-overdue', 'failed'].includes(member.status) &&
        wakeAlertKey(member) === selected && !consumed(store, member));
      if (!activeMembers.length) {
        throw conflict('仅可补发回执未明、超时或失败且未消费的唤醒');
      }
      const sources = wakeSources(store, activeMembers).filter(source => !consumed(store, source));
      const { retry, replacements } = enqueueWakeRetries(store, thread, {
        operationKey, originalKey: wakeKey, workspaceIdentity: activeMembers[0].workspaceIdentity,
      }, sources, claimTimeoutMs);
      for (const old of unique([...activeMembers, ...sources])) {
        const next = replacements.get(old.operationKey) ?? old.sources?.map(key => replacements.get(key)).find(Boolean);
        save({ ...old, status: 'superseded', reason: next, renudgedBy: operationKey });
      }
      backoff.delete(threadId);
      return response(retry);
    });
  }

  function mailFor(rows) {
    const sources = wakeSources(store, rows).filter(row => !consumed(store, row));
    const list = sources.length ? sources : rows;
    const { repository, threadId } = list[0];
    const thread = store.communicationThread(threadId);
    const url = typeof api === 'function' ? api() : api;
    const cli = 'XIESHU_PROJECT_STATE=' + quote(filename) + ' ' + [process.execPath, projectCli].map(quote).join(' ') + ' communication';
    const target = [quote(repository), communicationTargetArgs(thread), ...(url ? ['--api', quote(url)] : [])].join(' ');
    const details = list.flatMap(row => {
      if (row.mail && !row.pendingItemIds) return [row.mail.body];
      if (row.decisionId) {
        const decision = store.investigationDecision(row.decisionId);
        return [investigationWakeMail({ ...decision, wake: decision.wake ?? row }, filename).body];
      }
      return [];
    });
    const first = rows[0];
    const subject = '协枢待办 ' + (first.decisionId
      ? store.investigationDecision(first.decisionId)?.wake?.operationKey ?? first.operationKey
      : first.operationKey);
    return {
      subject,
      body: [
        '协枢任务对话 ' + threadId + ' 有待办。请在原会话回读最新状态。',
        cli + ' read ' + target,
        ...list.map(row => (row.sequence ? '事件 #' + row.sequence + ' ' : '') + (row.pendingItemIds ?? row.itemIds ?? []).join('、')),
        ...details,
      ].join('\n'),
    };
  }

  async function enqueuePendingWork() {
    for (const decision of store.pendingInvestigationWakes()) {
      try {
        if (decision.intent) {
          if (now() - Date.parse(decision.wake?.claimedAt) >= 30_000) {
            await reconcileInvestigation(store, decision, run, now());
          }
          continue;
        }
        store.transaction(() => {
          const current = store.investigationDecision(decision.decisionId);
          if (!current?.wake || current.delivery || current.intent) return;
          const thread = store.communicationThread(current.threadId);
          const hold = thread
            ? investigationWakeHold(store, current)
            : '原任务会话绑定已变化';
          if (hold) {
            if (hold !== current.wake.reason) store.putInvestigationDecision({ ...current, wake: { ...current.wake, reason: hold } });
            return;
          }
          const key = 'investigation-' + current.decisionId;
          if (store.wakeOutbox(thread.threadId, key)) return;
          const row = enqueueWake(store, thread, {
            operationKey: key, kind: 'investigation.approved',
            itemIds: ['investigation:' + current.decisionId + ':approved'],
            decisionId: current.decisionId, workspaceIdentity: current.wake.workspaceIdentity,
          });
          if (current.wake.attempt) {
            save({ ...row, attempt: current.wake.attempt, batchKey: row.operationKey,
              status: current.wake.attempt.messageId ? 'delivered' : 'uncertain',
              ...(current.wake.attempt.messageId && { deliveredAt: current.wake.attempt.at }) });
          }
        });
      } catch (error) { onError(error); }
    }
  }

  function activeRows(threadId, terminal) {
    const active = [];
    for (const row of store.pendingWakeOutbox(threadId)) {
      if (consumed(store, row)) {
        save({ ...row, status: 'settled', reason: 'consumed' });
        continue;
      }
      if (terminal && row.status === 'deferred' && row.kind !== 'delivery.changed') {
        save({ ...row, status: 'settled', reason: 'delivery-ended' });
        continue;
      }
      active.push(row);
    }
    return active;
  }

  // External reads can overlap replies, claims and manual retries. Apply their
  // results to the current rows of the same attempt, never to the old snapshot.
  function updateCurrent(rows, update) {
    store.transaction(() => {
      for (const prior of rows) {
        const row = store.wakeOutbox(prior.threadId, prior.operationKey);
        if (row?.status !== prior.status || row.batchKey !== prior.batchKey ||
            !isDeepStrictEqual(row.attempt, prior.attempt) || consumed(store, row)) continue;
        const next = update(row);
        if (next !== row) save(next);
      }
    });
  }

  // Called inside both the initial scan and the final send reservation. A
  // conflicting row stays recoverable, including one queued during lookup.
  function recipientBatch(thread, rows, notices) {
    const bound = thread?.continuation?.workspaceIdentity;
    const valid = value => value === undefined || (typeof value === 'string' && value.trim());
    const eligible = valid(bound) ? rows.filter(row => row.sessionId === thread.sessionId &&
      row.repository === thread.repository && row.threadId === thread.threadId &&
      valid(row.workspaceIdentity) && (!bound || !row.workspaceIdentity || row.workspaceIdentity === bound)) : [];
    const identities = new Set(eligible.map(row => row.workspaceIdentity ?? bound));
    identities.delete(undefined);
    // Without an authoritative binding, insertion order cannot pick the recipient.
    const ambiguous = identities.size > 1;
    const accepted = new Set(ambiguous ? [] : eligible);
    const reason = ambiguous ? '工作区身份有冲突，请核对原会话绑定' : '待办与原会话的工作区绑定不匹配';
    for (const row of rows) {
      if (accepted.has(row) || row.reason === reason) continue;
      save({ ...row, reason });
      notices.push(conflict(reason + '（线程 ' + row.threadId + '，操作键 ' + row.operationKey + '）'));
    }
    return { rows: [...accepted], identity: bound ?? identities.values().next().value };
  }

  function recoveryDue(row, time) {
    if (row.status === 'uncertain') return time - Date.parse(row.attempt?.at) >= uncertainMaxAgeMs;
    return row.status === 'deferred' && row.unavailableSince != null && time - row.unavailableSince >= terminalGraceMs;
  }

  async function visit(threadId, notices) {
    const state = store.transaction(() => {
      const thread = store.communicationThread(threadId);
      const terminal = Boolean(thread && threadDeliveryTerminal(store, thread));
      const rows = activeRows(threadId, terminal);
      for (const { group, alert } of overdueWakeGroups(store, threadId, rows, now(), claimTimeoutMs)) {
        recordWakeOverdue?.(threadId, { ...alert, itemIds: pendingWakeItems(store, group) });
        for (const row of group) {
          save({ ...row, alertKey: alert.operationKey, status: 'claim-overdue', reason: '等待主会话认领超时' });
        }
      }
      const active = activeRows(threadId, terminal);
      const pending = active.filter(row => row.status === 'deferred');
      const batch = pending.length ? recipientBatch(thread, pending, notices) : null;
      return { thread, terminal, rows: active, batch };
    });
    const wait = backoff.get(threadId);
    const time = now();
    if (wait && time < wait.nextAt && !state.rows.some(row => recoveryDue(row, time))) return;

    // 1. Reconcile any uncertain batch by its original key.
    let hasUnresolvedUncertain = false;
    for (const group of Map.groupBy(state.rows.filter(r => r.status === 'uncertain'), wakeBatchKey).values()) {
      const row = group[0];
      if (recoveryDue(row, now())) {
        updateCurrent(group, item => ({ ...item, status: 'failed', reason: '唤醒通知回执超时未明，可手动补发' }));
        continue;
      }
      // Persist the single recovery read before external I/O so another restart
      // cannot reopen the same attempt. Fresh keys can still progress.
      if (row.senderInstance !== senderInstance) {
        if (row.recoveryCheckedAt) continue;
        const recoveryCheckedAt = stamp();
        updateCurrent(group, item => ({ ...item, recoveryCheckedAt }));
      }
      try {
        const target = await lookupWithDeadline(() =>
          transport.locate(row.repository, row.sessionId, row.workspaceIdentity, { history: true }));
        const receipt = await lookupWithDeadline(() =>
          transport.receipt(row.sessionId, row.attempt?.mail, row.attempt, target?.transcript));
        if (receipt?.messageId) {
          const deliveredAt = stamp();
          updateCurrent(group, item => ({
            ...item, attempt: { ...item.attempt, ...receipt }, status: 'delivered', deliveredAt, reason: null,
          }));
          backoff.delete(threadId);
        } else {
          hasUnresolvedUncertain = true;
          backoff.set(threadId, nextBackoff(wait, now()));
        }
      } catch (error) {
        onError(error);
        hasUnresolvedUncertain = true;
        backoff.set(threadId, nextBackoff(wait, now()));
      }
    }
    if (hasUnresolvedUncertain) return;

    // 2. Deliver deferred rows when sender is ready and target session is idle.
    if (!state.batch?.rows.length) { backoff.delete(threadId); return; }
    if (snapshot.state === 'sender-unavailable') { backoff.set(threadId, nextBackoff(wait, now())); return; }
    const { rows: deferred, identity } = state.batch;
    if (normalizeSessionId(state.thread.sessionId) !== state.thread.sessionId) throw conflict('原发起会话无效');
    const first = deferred[0];
    const target = await lookupWithDeadline(() =>
      transport.locate(first.repository, first.sessionId, identity, { history: false }));
    const targetState = identity && identity !== target?.workspaceIdentity ? 'session-unavailable'
      : target?.state === 'idle' ? 'ready' : target?.state === 'busy' ? 'session-busy' : 'session-unavailable';
    if (targetState !== 'ready') {
      expireSender(senderTime());
      if (verifiedAt !== null) snapshot = { ...snapshot, state: targetState, checkedAt: stamp() };
      const reason = targetState + (target?.reason ? '：' + target.reason : '');
      const time = now();
      updateCurrent(deferred, row => {
        const unavailable = state.terminal && row.kind === 'delivery.changed' && targetState === 'session-unavailable';
        const unavailableSince = unavailable ? row.unavailableSince ?? time : undefined;
        if (unavailable && time - unavailableSince >= terminalGraceMs) {
          return { ...row, status: 'settled', reason: 'terminal-session-unavailable' };
        }
        return row.reason === reason && row.unavailableSince === unavailableSince ? row : { ...row, reason, unavailableSince };
      });
      backoff.set(threadId, nextBackoff(wait, now()));
      return;
    }
    if (deferred.some(row => row.unavailableSince != null)) {
      updateCurrent(deferred, row => ({ ...row, unavailableSince: undefined }));
    }
    await refreshMergedDelivery?.(threadId);
    // The service terminal can disappear during target lookup or refresh.
    // Recheck before reserving a send or writing an uncertain outbox row.
    if (!await probeSender().catch(error => { onError(error); return false; })) {
      backoff.set(threadId, nextBackoff(wait, now()));
      return;
    }
    const reserved = store.transaction(() => {
      const current = store.communicationThread(threadId);
      if (current?.sessionId !== first.sessionId || current.repository !== first.repository ||
          current.continuation?.workspaceIdentity !== state.thread.continuation?.workspaceIdentity) return null;
      const ready = activeRows(threadId, Boolean(threadDeliveryTerminal(store, current))).filter(r => r.status === 'deferred');
      if (!ready.length) return null;
      const { rows: candidates, identity: verified } = recipientBatch(current, ready, notices);
      if (!candidates.length || verified !== identity) return null;
      const mail = mailFor(candidates);
      const batchKey = candidates[0].operationKey;
      const attempt = { at: stamp(), mail };
      for (const row of candidates) {
        save({ ...row, batchKey, attempt, senderInstance, workspaceIdentity: target.workspaceIdentity, status: 'uncertain', reason: '正在投递通知' });
      }
      return { mail, batchKey };
    });
    if (!reserved) return;

    let receipt;
    try {
      receipt = await transport.send(first.sessionId, reserved.mail);
    } catch (error) {
      if (nativeWriteUnsent(error, { send: true })) {
        if (error.nativeCode === 'no_active_sender_terminal') {
          verifiedAt = null;
          snapshot = { state: 'sender-unavailable', checkedAt: stamp() };
        }
        store.transaction(() => {
          for (const row of store.pendingWakeOutbox(threadId).filter(r => wakeBatchKey(r) === reserved.batchKey && r.status === 'uncertain')) {
            const { attempt: _a, batchKey: _b, ...rest } = row;
            save({ ...rest, status: 'deferred', reason: '通知未发出，等待重试' });
          }
        });
        backoff.set(threadId, nextBackoff(wait, now()));
        return;
      }
      receipt = { requestId: error?.receipt?.requestId, nativeCode: error?.nativeCode };
    }
    const deliveredAt = stamp();
    store.transaction(() => {
      for (const row of store.pendingWakeOutbox(threadId).filter(r => wakeBatchKey(r) === reserved.batchKey && r.status === 'uncertain')) {
        const attempt = { ...row.attempt, ...receipt };
        save({
          ...row, attempt,
          ...(attempt.messageId
            ? { status: 'delivered', deliveredAt, reason: null }
            : { reason: '唤醒通知回执待核对，保留原投递记录' }),
        });
      }
    });
    if (receipt?.messageId) backoff.delete(threadId);
    else backoff.set(threadId, nextBackoff(wait, now()));
  }

  let active;
  async function cycle() {
    const beforeProbe = store.latestWakeOutboxRowId();
    const first = !initialProbe;
    await initializeSender();
    if (collectWakeReports) await lookupWithDeadline(collectWakeReports).catch(onError);
    const time = senderTime();
    expireSender(time);
    if ((!first && (verifiedAt === null || time - verifiedAt >= senderProbeIntervalMs)) ||
        (first && !snapshot.checkedAt)) await probeSender().catch(onError);
    await enqueuePendingWork();
    // A key added while awaiting I/O must also clear any stale delay written
    // later in this poll. Only advance past rows present when the poll began.
    for (const { threadId } of store.newWakeOutboxThreads(lastOutboxId)) backoff.delete(threadId);
    lastOutboxId = beforeProbe;
    const threads = new Set(store.pendingWakeOutbox().map(row => row.threadId));
    for (const threadId of backoff.keys()) if (!threads.has(threadId)) backoff.delete(threadId);
    for (const threadId of threads) {
      const notices = [];
      try { await visit(threadId, notices); } catch (error) { onError(error); }
      for (const notice of notices) onError(notice);
    }
  }

  function get(threadId, operationKey) {
    const original = store.wakeOutbox(threadId, operationKey);
    let row = original;
    while (row?.status === 'superseded') {
      const nextKey = row.coveredBy?.[0] ?? row.reason;
      if (!nextKey || nextKey === row.operationKey) break;
      row = store.wakeOutbox(threadId, nextKey);
    }
    return row && { ...response(row), operationKey, itemIds: original.retryItemIds ?? original.itemIds };
  }

  return {
    submit, renudge, health, get, initializeSender,
    poll() {
      if (!active) active = cycle().finally(() => { active = undefined; });
      return active;
    },
  };
}
