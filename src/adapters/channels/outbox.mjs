import { isSequence, isText, SNAPSHOT_BATCH_SIZE } from './protocol.mjs';

const renderVersion = 'v1';

export function createChangeConsumer(store, {source, tenant, targets}) {
  const subscriptions = new Map();
  for (const [target, binding] of targets) {
    if (!subscriptions.has(binding.threadId)) subscriptions.set(binding.threadId, []);
    subscriptions.get(binding.threadId).push({target, repository: binding.repository});
  }

  function* render(repository, event, changeSeq) {
    if (!isText(event?.eventId) || !isText(event.type) || !isSequence(event.sequence) || event.sequence === 0) return;
    const {threadId, eventId, type, sequence} = event;
    for (const binding of subscriptions.get(threadId) ?? []) {
      if (binding.repository !== repository) continue;
      const {target} = binding;
      // Share a notification of the timeline event without its text, session IDs, or control actions.
      yield {
        target, eventKey: eventId, renderVersion, changeSeq, threadId, repository,
        payload: {channel: source, tenant, target, repository, threadId, eventId, type, sequence},
      };
    }
  }

  function* snapshotBatches({threads, events}, watermark) {
    const repositories = new Map();
    let visited = 0;
    for (const thread of threads) {
      repositories.set(thread.threadId, thread.repository);
      if (++visited === SNAPSHOT_BATCH_SIZE) {
        yield [];
        visited = 0;
      }
    }
    let batch = [];
    visited = 0;
    for (const event of events) {
      for (const item of render(repositories.get(event.threadId), event, watermark)) {
        batch.push(item);
        if (batch.length === SNAPSHOT_BATCH_SIZE) {
          yield batch;
          batch = [];
          visited = 0;
        }
      }
      // Yield even if this part of the authorized history has no subscriptions.
      if (++visited === SNAPSHOT_BATCH_SIZE) {
        yield batch;
        batch = [];
        visited = 0;
      }
    }
    if (batch.length) yield batch;
  }

  return {
    onEvent({changeSeq, repository, threadId, entityKind, eventType, data}) {
      const createdEvent = entityKind === 'communication-event' && eventType === data?.type && threadId === data?.threadId;
      const outboxItems = createdEvent ? [...render(repository, data, changeSeq)] : [];
      store.recordConsumedEvents(source, tenant, {lastChangeSeq: changeSeq, outboxItems});
    },
    onSnapshot({watermark, snapshot}, {signal} = {}) {
      return store.recordSnapshot(source, tenant, {watermark, batches: snapshotBatches(snapshot, watermark), signal});
    },
  };
}

async function providerCall(signal, timeoutMs, execute) {
  const deadline = new AbortController();
  const combined = signal ? AbortSignal.any([deadline.signal, signal]) : deadline.signal;
  combined.throwIfAborted();
  const timer = setTimeout(() => deadline.abort(new Error('Provider call timed out')), timeoutMs);
  let interrupt;
  try {
    const aborted = new Promise((resolve, reject) => {
      interrupt = () => reject(combined.reason);
      combined.addEventListener('abort', interrupt, {once: true});
    });
    return await Promise.race([aborted, execute(combined)]);
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', interrupt);
  }
}

function delivered(result) {
  if (result?.status === 'delivered' && isText(result.providerMessageKey)) {
    return {status: 'delivered', providerMessageKey: result.providerMessageKey};
  }
}

export function createOutboxDispatcher({
  store, provider, isBound, providerTimeoutMs = 5000, maxReconcileAttempts = 3, retryDelayMs = 1000,
}) {
  if (![providerTimeoutMs, maxReconcileAttempts, retryDelayMs].every(value =>
    Number.isSafeInteger(value) && value > 0 && value <= 2 ** 31 - 1)) throw new TypeError('Invalid outbox retry settings');
  if (typeof provider.send !== 'function' || typeof provider.reconcile !== 'function' || typeof isBound !== 'function') {
    throw new TypeError('Outbox dispatch requires send, reconcile and subscription checks');
  }

  async function dispatch(row, signal) {
    if (!isBound(row)) return {status: 'rejected', error: {code: 'target-binding-changed'}};
    try {
      const result = await providerCall(signal, providerTimeoutMs,
        signal => provider.send(row.operation_key, JSON.parse(row.payload_json), {signal}));
      if (result?.status === 'rejected') {
        return {status: 'rejected', error: result.error ?? {code: 'provider-rejected'}};
      }
      return delivered(result) ?? {status: 'uncertain', error: {code: 'provider-receipt-missing'}};
    } catch (error) {
      return {status: 'uncertain', error: {code: 'provider-send-unconfirmed', message: error?.message}};
    }
  }

  async function reconcile(row, signal) {
    if (!isBound(row)) return {status: 'manual-required', error: {code: 'target-binding-changed'}};
    let error;
    try {
      const result = await providerCall(signal, providerTimeoutMs,
        signal => provider.reconcile(row.operation_key, row, {signal}));
      const confirmation = delivered(result);
      if (confirmation) return confirmation;
      if (result?.status === 'unreconcilable') {
        return {status: 'manual-required', error: {code: result.status, details: result.error}};
      }
      error = {code: result?.status === 'not-found' ? 'not-found' : 'provider-receipt-unconfirmed', details: result?.error};
    } catch (failure) {
      error = {code: 'provider-reconcile-unconfirmed', message: failure?.message};
    }
    if (row.reconcile_attempts >= maxReconcileAttempts) return {status: 'manual-required', error};
    return {status: 'uncertain', error, retryAt: Date.now() + retryDelayMs};
  }

  // The lease outlives the provider deadline so a second process can recover an interrupted
  // claim without resending it or racing the normal timeout handler.
  const leaseUntil = at => at + providerTimeoutMs + 1000;
  async function tick(signal) {
    store.recoverDispatches(Date.now());
    for (let count = 0; count < 32 && !signal?.aborted; count++) {
      const at = Date.now();
      const row = store.claimReconciliation(at, leaseUntil(at), maxReconcileAttempts);
      if (!row) break;
      store.finishOutbox(row, await reconcile(row, signal));
    }
    for (let count = 0; count < 32 && !signal?.aborted; count++) {
      const at = Date.now();
      const row = store.claimPending(at, leaseUntil(at));
      if (!row) break;
      store.finishOutbox(row, await dispatch(row, signal));
    }
  }

  let running;
  return {
    flush({signal} = {}) {
      running ??= tick(signal).finally(() => { running = undefined; });
      return running;
    },
  };
}
