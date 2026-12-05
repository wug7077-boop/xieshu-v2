import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { channelBindings, channelKey } from './config.mjs';
import { createInboundHandler } from './inbound.mjs';
import { createChangeConsumer, createOutboxDispatcher } from './outbox.mjs';
import { channelError } from './protocol.mjs';

async function readBody(req, maxBodyBytes) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length <= maxBodyBytes) chunks.push(chunk);
    // Drain modest overflows so providers can receive the 413. Close a persistently oversized stream.
    if (length > maxBodyBytes * 4) req.destroy();
  }
  if (length > maxBodyBytes) throw channelError(413, 'body-too-large', 'Webhook body exceeds its size limit');
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw channelError(415, 'json-required', 'Webhook requires application/json');
  }
  return Buffer.concat(chunks, length);
}

function send(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  const encoded = JSON.stringify(body);
  res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'});
  res.end(encoded);
}

async function repeat(signal, interval, action, onError) {
  while (!signal.aborted) {
    try {
      await action();
    } catch (error) {
      if (!signal.aborted) onError(error);
    }
    await delay(interval, undefined, {signal}).catch(error => {
      if (!signal.aborted) throw error;
    });
  }
}

export function createImConnectorServer({
  config, store, client, provider, maxBodyBytes = 65_536, reconnectDelayMs = 1000, flushIntervalMs = 1000,
  providerTimeoutMs, maxReconcileAttempts, onError = () => {},
}) {
  if (![maxBodyBytes, reconnectDelayMs, flushIntervalMs].every(value =>
    Number.isSafeInteger(value) && value > 0 && value <= 2 ** 31 - 1)) throw new TypeError('Invalid connector limits');
  const channels = channelBindings(config);
  const inbound = createInboundHandler({channels, store, client});
  const dispatcher = provider && createOutboxDispatcher({
    store, provider, providerTimeoutMs, maxReconcileAttempts, retryDelayMs: flushIntervalMs,
    isBound(row) {
      const target = channels.get(channelKey(row.channel, row.tenant))?.targets.get(row.target);
      return target?.repository === row.repository && target?.threadId === row.thread_id;
    },
  });
  let lifecycle;
  const requests = new Set();

  async function handle(req, res, signal) {
    if (req.method === 'GET' && req.url === '/health') return send(res, 200, {status: 'ok'});
    const source = /^\/webhook\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(req.url)?.[1];
    if (!source) throw channelError(404, 'not-found', 'Unknown connector route');
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST');
      throw channelError(405, 'method-not-allowed', 'Webhook requires POST');
    }
    const rawBody = await readBody(req, maxBodyBytes);
    signal.throwIfAborted();
    const {status, body} = await inbound({source, headers: req.headers, rawBody, signal});
    send(res, status, body);
  }

  const server = createServer({headersTimeout: 10_000, requestTimeout: 15_000}, (req, res) => {
    const signal = lifecycle.controller.signal;
    const request = handle(req, res, signal).catch(error => {
      const status = error.status ?? 500;
      send(res, status, error.response ?? (status === 500 ? {code: 'internal'} : {code: error.code, error: error.message}));
      if (status === 500 && !signal.aborted) onError(error, {component: 'webhook'});
    }).finally(() => requests.delete(request));
    requests.add(request);
  });

  return {
    async start({host = '127.0.0.1', port = 4331} = {}) {
      if (lifecycle) throw new Error('Connector is already running or stopping');
      if (!['127.0.0.1', '::1'].includes(host)) throw new TypeError('Connector must listen on loopback');
      server.listen({host, port});
      const run = {controller: new AbortController(), listening: once(server, 'listening'), background: []};
      lifecycle = run;
      try {
        await run.listening;
      } catch (error) {
        lifecycle = undefined;
        throw error;
      }
      const signal = run.controller.signal;
      for (const binding of channels.values()) {
        const {source, tenant} = binding;
        const consumer = createChangeConsumer(store, binding);
        run.background.push(repeat(signal, reconnectDelayMs, () =>
          client.streamChanges({lastEventId: store.cursor(source, tenant).lastChangeSeq, signal, ...consumer}),
        error => onError(error, {component: 'changes', source, tenant})));
      }
      if (dispatcher) {
        run.background.push(repeat(signal, flushIntervalMs, () => dispatcher.flush({signal}),
          error => onError(error, {component: 'outbox'})));
      }
      return {url: 'http://' + (host === '::1' ? '[::1]' : host) + ':' + server.address().port};
    },

    async stop() {
      if (!lifecycle) return;
      const run = lifecycle;
      run.stopping ??= (async () => {
        run.controller.abort();
        await run.listening.catch(() => {});
        if (server.listening) {
          const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
          server.closeAllConnections();
          await closed;
        }
        await Promise.allSettled([...run.background, ...requests]);
        if (lifecycle === run) lifecycle = undefined;
      })();
      return run.stopping;
    },
  };
}
