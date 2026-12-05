import { createHmac, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { channelKey } from './config.mjs';
import { channelError, isRecord, isText, sha256 } from './protocol.mjs';

const unauthorized = () => channelError(401, 'invalid-signature', 'Webhook signature is missing or invalid');
const scopeDenied = () => channelError(403, 'tenant-scope-denied', 'Webhook principal or target is outside its channel binding');
const resultOf = row => ({status: row.httpStatus, body: row.response});

function authenticate(channels, source, headers, rawBody, at) {
  const timestamp = headers['x-xieshu-timestamp'];
  const nonce = headers['x-xieshu-nonce'];
  const signature = headers['x-xieshu-signature'];
  if (typeof timestamp !== 'string' || !/^\d{1,15}$/.test(timestamp) ||
      typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(nonce) ||
      typeof signature !== 'string' || !/^sha256=[0-9a-fA-F]{64}$/.test(signature)) {
    throw unauthorized();
  }
  // Read the tenant to select its signing key. Action and identity fields are used only after verification.
  let payload;
  try {
    payload = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(rawBody));
  } catch {
    throw channelError(400, 'invalid-json', 'Webhook body must be UTF-8 JSON');
  }
  if (!isRecord(payload)) throw channelError(400, 'invalid-body', 'Webhook body must be a JSON object');
  const binding = channels.get(channelKey(source, payload.tenant));
  if (!binding) throw scopeDenied();
  const expected = createHmac('sha256', binding.hmacSecret).update(timestamp + '.' + nonce + '.').update(rawBody).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex'))) throw unauthorized();
  if (Math.abs(Math.floor(at / 1000) - Number(timestamp)) > binding.maxSkewSeconds) {
    throw channelError(401, 'timestamp-out-of-window', 'Webhook timestamp is outside its freshness window');
  }
  return {binding, payload, nonce, expiresAt: Math.min(Number(timestamp) + binding.maxSkewSeconds, Number.MAX_SAFE_INTEGER)};
}

function authorizedTarget(binding, payload) {
  const {action, externalUserId, externalTargetId} = payload;
  if (action !== 'read' && action !== 'comment') {
    throw channelError(403, 'action-forbidden', 'Only read and comment actions are available to external channels');
  }
  const principal = binding.principals.get(externalUserId);
  const target = binding.targets.get(externalTargetId);
  if (!principal || !target || (principal.allowedTargets && !principal.allowedTargets.has(externalTargetId)) ||
      Object.hasOwn(payload, 'repository') || Object.hasOwn(payload, 'threadId')) throw scopeDenied();
  if ((action === 'comment' && principal.role !== 'comment') || !target.allowedActions.has(action)) {
    throw channelError(403, 'action-forbidden', 'Webhook principal or target does not permit this action');
  }
  return target;
}

export function createInboundHandler({channels, store, client, now = Date.now}) {
  const active = new Map();
  const {fingerprint, principal} = client.credential ?? {};
  const canComment = [...channels.values()].some(channel =>
    [...channel.targets.values()].some(target => target.allowedActions.has('comment')));
  if (canComment && (!isText(principal) || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint))) {
    throw new TypeError('Comment targets require a source credential and its 4330 principal ID');
  }

  async function withinBinding(target, signal) {
    const {threads} = await client.listThreads({repository: target.repository}, {signal});
    if (!threads.some(thread => thread.threadId === target.threadId && thread.repository === target.repository)) {
      throw scopeDenied();
    }
  }

  function isRejection(error) {
    return Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 &&
      ![408, 425, 429].includes(error.status);
  }

  function pendingReceipt(row) {
    return {status: 503, body: {code: 'communication-unavailable', operationKey: row.operationKey}};
  }

  function rejectComment(row, error) {
    const response = error.response ?? {code: error.code, error: error.message};
    const finished = store.transitionInbox(row, {status: 'rejected', httpStatus: error.status, response});
    return finished.httpStatus ? resultOf(finished) : pendingReceipt(finished);
  }

  function matchesComment(event, row, {threadId}, {text, replyTo}) {
    return event?.operationKey === row.operationKey && event.threadId === threadId &&
      event.type === 'message.recorded' && event.actor?.role === 'source' && event.actor.principal === principal &&
      isDeepStrictEqual(event.message, {text: text.trim(), replyTo: replyTo ?? null, references: []});
  }

  function cachedComment(row, target, payload) {
    // Older rows have no token binding. A confirmed receipt can still prove its owner and message.
    if (row.credentialFingerprint === fingerprint ||
        (row.credentialFingerprint === null && matchesComment(row.response, row, target, payload))) {
      return resultOf(row);
    }
    return pendingReceipt(row);
  }

  async function reconcileComment(row, target, payload, signal) {
    if (row.credentialFingerprint === null) return pendingReceipt(row);
    const {threadId} = target;
    let history;
    try {
      history = await client.threadEvents(threadId, 0, {signal});
    } catch {
      return pendingReceipt(row);
    }
    const match = history.events.find(event => matchesComment(event, row, target, payload));
    if (!match) return pendingReceipt(row);
    const {eventId, sequence, type, at, operationKey, actor, message} = match;
    const response = {threadId, eventId, sequence, type, at, operationKey, actor, duplicate: true, message};
    const finished = store.transitionInbox(row, {status: 'applied', httpStatus: 200, response});
    return cachedComment(finished, target, payload);
  }

  async function comment(reservation, target, payload, signal) {
    const at = now();
    // Cover the binding query and POST deadlines. An expired claim can only be read back.
    const row = store.claimInbox(reservation.operationKey, at, at + 30_000);
    if (row.status === 'applied' || row.status === 'rejected') return cachedComment(row, target, payload);
    if (row.status === 'uncertain') return reconcileComment(row, target, payload, signal);
    if (!row.claimed) return pendingReceipt(row);

    try {
      await withinBinding(target, signal);
    } catch (error) {
      if (isRejection(error)) return rejectComment(row, error);
      store.transitionInbox(row, {status: 'pending'});
      return pendingReceipt(row);
    }

    if (now() >= row.leaseUntil) {
      store.transitionInbox(row, {status: 'uncertain'});
      return pendingReceipt(row);
    }
    let response;
    try {
      response = await client.postComment(target.threadId, {operationKey: row.operationKey,
        text: payload.text, replyTo: payload.replyTo}, {signal});
    } catch (error) {
      if (isRejection(error)) return rejectComment(row, error);
      store.transitionInbox(row, {status: 'uncertain'});
      return pendingReceipt(row);
    }
    if (!matchesComment(response, row, target, payload)) {
      store.transitionInbox(row, {status: 'uncertain'});
      return pendingReceipt(row);
    }
    const finished = store.transitionInbox(row, {status: 'applied', httpStatus: 200, response});
    return finished.status === 'applied' ? resultOf(finished) : pendingReceipt(finished);
  }

  return async function handleWebhook({source, headers, rawBody, signal}) {
    const at = now();
    const {binding, payload, nonce, expiresAt} = authenticate(channels, source, headers, rawBody, at);
    const target = authorizedTarget(binding, payload);
    if (payload.action === 'read') {
      if (!store.consumeReadNonce(source, binding.tenant, nonce, expiresAt, Math.floor(at / 1000))) {
        throw channelError(409, 'nonce-replayed', 'Read webhook nonce has already been used');
      }
      try {
        await withinBinding(target, signal);
        return {status: 200, body: await client.threadEvents(target.threadId, 0, {signal})};
      } catch (error) {
        if (isRejection(error)) throw error;
        throw channelError(503, 'communication-unavailable', 'Communication API is unavailable');
      }
    }

    const {externalMessageId, text, replyTo} = payload;
    if (!isText(externalMessageId) || !isText(text) ||
        (replyTo != null && (!Number.isSafeInteger(replyTo) || replyTo < 1))) {
      throw channelError(400, 'invalid-comment', 'Comment requires an external message ID, text, and an optional reply sequence');
    }
    const row = store.reserveInbox({source, tenant: binding.tenant, externalMessageId, payloadDigest: sha256(rawBody),
      action: payload.action, repository: target.repository, threadId: target.threadId, credentialFingerprint: fingerprint});
    if (row.status === 'applied' || row.status === 'rejected') return cachedComment(row, target, payload);
    let attempt = active.get(row.operationKey);
    if (!attempt) {
      attempt = comment(row, target, payload, signal).finally(() => active.delete(row.operationKey));
      active.set(row.operationKey, attempt);
    }
    return attempt;
  };
}
