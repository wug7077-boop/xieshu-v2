import { request } from 'node:http';
import { channelError, isRecord, isSequence, isThreadId, loopbackOrigin, sha256 } from './protocol.mjs';

function threadPath(threadId) {
  if (!isThreadId(threadId)) throw new TypeError('Invalid communication thread ID');
  return '/v1/threads/' + threadId;
}

async function readJson(response) {
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function requireSuccess(response) {
  const status = response.statusCode;
  if (status >= 200 && status < 300) return;
  if (status >= 300 && status < 400) {
    response.destroy();
    throw channelError(502, 'communication-redirect', 'Communication API attempted to redirect');
  }
  const body = await readJson(response).catch(() => null);
  throw channelError(status, body?.code ?? 'communication-http-error', 'Communication API rejected the request', body);
}

async function* eventFrames(body, startReceive, finishReceive) {
  const decoder = new TextDecoder('utf-8', {fatal: true});
  let pending = '', trailingCR = false;
  let type, id, data = [];
  startReceive();
  for await (const chunk of body) {
    finishReceive();
    let text = decoder.decode(chunk, {stream: true});
    if (!text) {
      startReceive();
      continue;
    }
    if (trailingCR && text.startsWith('\n')) text = text.slice(1);
    trailingCR = text.endsWith('\r');
    const lines = text.split(/\r\n|[\r\n]/);
    const tail = lines.pop();
    for (const part of lines) {
      const line = pending + part;
      pending = '';
      if (line === '') {
        if (data.length) yield {type, id, data: data.join('\n')};
        type = id = undefined;
        data = [];
        continue;
      }
      const separator = line.indexOf(':');
      const field = separator < 0 ? line : line.slice(0, separator);
      const value = separator < 0 ? '' : line.slice(separator + 1).replace(/^ /, '');
      if (field === 'data') data.push(value);
      else if (field === 'id') id = value;
      else if (field === 'event') type = value;
    }
    pending += tail;
    startReceive();
  }
}

export function createCommunicationClient({
  api = 'http://127.0.0.1:4330', token, sourcePrincipal, timeoutMs = 5000, streamIdleMs = 30_000,
} = {}) {
  const origin = loopbackOrigin(api);
  if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new TypeError('Expected a 64-hex source token');
  if (sourcePrincipal !== undefined && (typeof sourcePrincipal !== 'string' || !/^[0-9a-f]{24}$/.test(sourcePrincipal))) {
    throw new TypeError('Expected a 24-hex source principal ID');
  }
  const credential = Object.freeze({fingerprint: sha256(token), principal: sourcePrincipal});
  if (![timeoutMs, streamIdleMs].every(ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 2 ** 31 - 1)) {
    throw new TypeError('Invalid communication timeout');
  }
  const headers = {authorization: 'Bearer ' + token};

  function open(path, {signal, body, extraHeaders = {}}) {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    // A dedicated direct socket bypasses Node's optional environment proxy. Redirects are errors.
    return new Promise((resolve, reject) => {
      const outgoing = request(origin + path, {
        agent: false, signal, method: body === undefined ? 'GET' : 'POST',
        headers: {...headers, ...extraHeaders, ...(body !== undefined && {'content-type': 'application/json'})},
      }, resolve);
      outgoing.once('error', reject);
      outgoing.end(payload);
    });
  }

  async function call(path, {signal, body} = {}) {
    const deadline = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    try {
      const response = await open(path, {signal: requestSignal, body});
      await requireSuccess(response);
      return await readJson(response);
    } catch (error) {
      requestSignal.throwIfAborted();
      throw error;
    }
  }

  return {
    credential,
    service: () => call('/v1/service'),
    listThreads: ({repository}, {signal} = {}) => call('/v1/threads?' + new URLSearchParams({repository}), {signal}),
    viewThread: (threadId, {signal} = {}) => call(threadPath(threadId), {signal}),
    threadEvents(threadId, after = 0, {signal} = {}) {
      if (!isSequence(after)) throw new TypeError('Invalid thread event sequence');
      return call(threadPath(threadId) + '/events?after=' + after, {signal});
    },
    postComment: (threadId, {operationKey, text, replyTo}, {signal} = {}) =>
      call(threadPath(threadId) + '/messages', {signal, body: {operationKey, text, replyTo}}),

    async streamChanges({lastEventId = 0, signal, onEvent, onSnapshot}) {
      if (!isSequence(lastEventId)) throw new TypeError('Invalid change sequence');
      const connection = new AbortController();
      const timeout = setTimeout(() => connection.abort(new Error('Communication stream timed out waiting for data')),
        Math.min(timeoutMs, streamIdleMs));
      const streamSignal = signal ? AbortSignal.any([signal, connection.signal]) : connection.signal;
      let idle;
      const startReceive = () => {
        idle = setTimeout(() => connection.abort(new Error('Communication event stream is idle')), streamIdleMs);
      };
      const finishReceive = () => clearTimeout(idle);
      try {
        const response = await open('/v1/events', {
          extraHeaders: {accept: 'text/event-stream', 'last-event-id': String(lastEventId)}, signal: streamSignal,
        });
        await requireSuccess(response);
        if (response.headers['content-type']?.split(';')[0].trim() !== 'text/event-stream') {
          throw new Error('Communication API did not return an event stream');
        }
        clearTimeout(timeout);
        for await (const frame of eventFrames(response, startReceive, finishReceive)) {
          streamSignal.throwIfAborted();
          if (frame.type !== 'change' && frame.type !== 'snapshot') continue;
          const sequence = Number(frame.id);
          const message = JSON.parse(frame.data);
          if (!/^\d+$/.test(frame.id ?? '') || !isSequence(sequence) || !isRecord(message)) {
            throw new Error('Invalid communication event frame');
          }
          if (frame.type === 'change') {
            if (message.changeSeq !== sequence) throw new Error('Communication event ID disagrees with change sequence');
            await onEvent(message, {signal: streamSignal});
          } else {
            if (message.watermark !== sequence || !isRecord(message.snapshot) ||
                !Array.isArray(message.snapshot.threads) || !Array.isArray(message.snapshot.events)) {
              throw new Error('Invalid communication snapshot watermark or state');
            }
            await onSnapshot(message, {signal: streamSignal});
          }
        }
      } finally {
        clearTimeout(timeout);
        finishReceive();
        connection.abort();
      }
    },
  };
}
