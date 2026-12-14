import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDaemonCommand, createDaemonEventProxy, createDaemonProxy, isControlEnd } from '@xieshu-v2/daemon-client';

const origin = 'http://127.0.0.1:4328';
const api = 'http://127.0.0.1:4330';
const routes = [['GET', /^service$/], ['PUT', /^answer$/, 195_000]];
const config = { origin, api, routes, label: '任务对话' };

async function credential(t, boundApi) {
  const dir = await mkdtemp(join(tmpdir(), 'daemon-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'workbench.json');
  const token = randomUUID();
  await writeFile(file, JSON.stringify({ api: boundApi, token }));
  return { file, token };
}

test('daemon client accepts only loopback HTTP origins', () => {
  for (const address of [api, 'http://[::1]/', 'http://localhost:80']) {
    assert.equal(isControlEnd(address), true, address);
  }
  for (const address of ['https://localhost', 'http://example.org', 'http://localhost.example.org',
    'http://u@127.0.0.1', api + '/v1', api + '?port=80', api + '#fragment']) {
    assert.equal(isControlEnd(address), false, address);
    assert.throws(() => createDaemonProxy({ ...config, api: address }), /本机回环地址/);
  }
});

test('daemon proxy rejects unknown paths, wrong methods and writes without a matching Origin before fetch', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected upstream request'));
  const proxy = createDaemonProxy({ ...config, credentialFile: '' });
  const missing = await proxy({ route: 'other', method: 'GET' });
  assert.deepEqual(missing, { status: 404, body: { error: '路径不存在' } });
  const wrongMethod = await proxy({ route: 'answer', method: 'POST', origin });
  assert.deepEqual(wrongMethod, { status: 405, allow: 'PUT', body: { error: '任务对话接口不支持该请求方法' } });
  for (const requestOrigin of [undefined, 'http://localhost:4328']) {
    const denied = await proxy({ route: 'answer', method: 'PUT', origin: requestOrigin });
    assert.deepEqual(denied, { status: 403, body: { error: '请从当前工作台操作' } });
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('machine credentials must be configured, readable and bound to the upstream origin', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected upstream request'));
  const { file } = await credential(t, 'http://localhost:4330');
  const request = { route: 'service', method: 'GET' };
  const forward = credentialFile => createDaemonProxy({ ...config, credentialFile })(request);
  assert.deepEqual(await forward(''), { status: 503, body: { error: '工作台机器凭据未配置' } });
  assert.deepEqual(await forward(file), { status: 503, body: { error: '工作台凭据对应其他控制端' } });
  const unreadable = await forward(file + '.missing');
  assert.equal(unreadable.status, 503);
  assert.equal(unreadable.body.code, 'control-end-unavailable');
  assert.equal(upstream.mock.callCount(), 0);
});

test('daemon requests use the bound origin, machine bearer and the route method and timeout', async t => {
  const { file, token } = await credential(t, api);
  const proxy = createDaemonProxy({ ...config, credentialFile: file });
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ received: true }, { status: 202 }));
  const body = { answer: 'yes' };
  const result = await proxy({ route: 'answer', search: '?sequence=2', method: 'PUT', origin,
    readJson: async () => body });
  assert.deepEqual(result, { status: 202, body: { received: true } });
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(String(url), api + '/v1/answer?sequence=2');
  assert.equal(options.method, 'PUT');
  assert.equal(options.redirect, 'error');
  assert.equal(options.signal, timeout.mock.calls[0].result);
  assert.deepEqual(timeout.mock.calls[0].arguments, [195_000]);
  assert.equal(new Headers(options.headers).get('authorization'), 'Bearer ' + token);
  assert.equal(new Headers(options.headers).get('content-type'), 'application/json');
  assert.deepEqual(JSON.parse(options.body), body);

  await proxy({ route: 'service', method: 'HEAD' });
  const read = upstream.mock.calls[1].arguments[1];
  assert.equal(read.method, 'GET');
  assert.equal(read.body, undefined);
  assert.deepEqual(timeout.mock.calls[1].arguments, [10_000]);

  const invalid = Object.assign(new Error('消息格式错误'), { status: 400 });
  await assert.rejects(proxy({ route: 'answer', method: 'PUT', origin, readJson: async () => { throw invalid; } }),
    error => error === invalid);
  assert.equal(upstream.mock.callCount(), 2);
});

test('redirects and timeouts are unavailable, malformed JSON preserves upstream status', async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/v1/redirect') {
      res.writeHead(302, { location: '/redirect-target' }).end();
    } else if (req.url === '/v1/slow') {
      const timer = setTimeout(() => res.end('{}'), 2000);
      res.on('close', () => clearTimeout(timer));
    } else {
      res.writeHead(502).end('not JSON');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const upstream = 'http://127.0.0.1:' + server.address().port;
  const { file } = await credential(t, upstream);
  const proxy = createDaemonProxy({ ...config, api: upstream, credentialFile: file,
    routes: [['GET', /^redirect$/], ['POST', 'slow', 50], ['GET', /^invalid$/]] });
  for (const route of ['redirect', 'slow']) {
    const response = await proxy({ route, method: route === 'slow' ? 'POST' : 'GET', origin, readJson: () => ({}) });
    assert.equal(response.status, 503, route);
    assert.equal(response.body.code, route === 'slow' ? 'control-end-timeout' : 'control-end-unavailable');
  }
  assert.ok(!requests.includes('/redirect-target'));
  const invalid = await proxy({ route: 'invalid', method: 'GET' });
  assert.deepEqual(invalid, { status: 502, body: { error: '控制端沟通接口返回了无法识别的内容', code: 'bad-response' } });
});

async function listen(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

test('createDaemonEventProxy enforces loopback api, GET/HEAD methods, 4xx passthrough, 5xx/non-SSE fallback, and lifecycle abort', async t => {
  for (const bad of ['http://example.org', 'https://127.0.0.1:4330', 'http://127.0.0.1:4330/v1']) {
    assert.throws(() => createDaemonEventProxy({ api: bad, credentialFile: '' }), /本机回环地址/);
  }
  let mode = '403';
  const seen = [];
  const upstream = await listen(t, (req, res) => {
    seen.push({ method: req.method, url: req.url, lastEventId: req.headers['last-event-id'], auth: req.headers.authorization });
    if (mode === '403') return res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"denied"}');
    if (mode === 'wrong-type') return res.writeHead(200, { 'content-type': 'text/plain' }).end('not sse');
    if (mode === '500') return res.writeHead(500, { 'content-type': 'text/plain' }).end('boom');
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write('id: 9\nevent: change\ndata: {}\n\n');
    setTimeout(() => res.destroy(), 20);
  });
  const { file, token } = await credential(t, upstream);
  const lifecycle = new AbortController();
  const proxy = createDaemonEventProxy({ api: upstream, credentialFile: file, signal: lifecycle.signal });
  const proxyOrigin = await listen(t, (req, res) => proxy(req, res, new URL(req.url, 'http://127.0.0.1').search));

  for (const method of ['POST', 'PUT', 'DELETE']) {
    const res = await fetch(proxyOrigin + '/events', { method });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
  }
  assert.equal(seen.length, 0);

  const forbidden = await fetch(proxyOrigin + '/events?repository=acme%2Fdemo', { headers: { 'Last-Event-ID': '42' } });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(seen[0], { method: 'GET', url: '/v1/events?repository=acme%2Fdemo', lastEventId: '42', auth: 'Bearer ' + token });

  for (const m of ['wrong-type', '500']) {
    mode = m;
    const getRes = await fetch(proxyOrigin + '/events');
    assert.equal(getRes.status, 200, m);
    assert.equal(await getRes.text(), 'retry: 1500\n\n');
    assert.equal((await fetch(proxyOrigin + '/events', { method: 'HEAD' })).status, 503, m + ' HEAD');
  }

  mode = 'stream-drop';
  const streamRes = await fetch(proxyOrigin + '/events');
  assert.equal(streamRes.status, 200);
  const chunks = [];
  try {
    for await (const chunk of streamRes.body) chunks.push(Buffer.from(chunk).toString('utf8'));
  } catch { /* expected drop */ }
  assert.match(chunks.join(''), /id: 9/);

  lifecycle.abort();
  assert.equal((await fetch(proxyOrigin + '/events')).status, 503);
});

test('createDaemonCommand preserves operationKey on origin rejection, handles 502 bad-response, 409 codes, and drains on dispose', async t => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let mode = 'bad-json';
  let upstreamHits = 0;
  const upstream = await listen(t, async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    upstreamHits++;
    if (mode === 'bad-json') return res.writeHead(200, { 'content-type': 'application/json' }).end('not-json');
    if (mode === '409') return res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ error: '版本冲突', code: 'idempotency-payload-mismatch' }));
    started.resolve();
    await release.promise;
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ state: 'paused' }));
  });
  const { file } = await credential(t, upstream);
  const cmd = createDaemonCommand({ api: upstream, credentialFile: file, origin }, 'projects/pause');

  for (const badOrigin of [undefined, 'http://evil.example']) {
    await assert.rejects(
      cmd.run({ repository: 'acme/demo', operationKey: 'op-1' }, badOrigin),
      err => err.status === 403 && err.operationKey === 'op-1',
    );
  }
  assert.equal(upstreamHits, 0);

  await assert.rejects(
    cmd.run({ repository: 'acme/demo', operationKey: 'op-2' }, origin),
    err => err.status === 502 && err.code === 'bad-response' && err.operationKey === 'op-2',
  );

  mode = '409';
  await assert.rejects(
    cmd.run({ repository: 'acme/demo', operationKey: 'op-3' }, origin),
    err => err.status === 409 && err.code === 'idempotency-payload-mismatch' && err.operationKey === 'op-3',
  );

  mode = 'slow';
  const inflight = cmd.run({ repository: 'acme/demo', operationKey: 'op-4' }, origin);
  await started.promise;
  let drained = false;
  const disposing = cmd.dispose().then(() => { drained = true; });
  await assert.rejects(
    cmd.run({ repository: 'acme/demo', operationKey: 'op-5' }, origin),
    err => err.status === 503 && err.code === 'control-end-unavailable' && err.operationKey === 'op-5',
  );
  assert.equal(drained, false);
  release.resolve();
  assert.deepEqual(await inflight, { state: 'paused' });
  await disposing;
  assert.equal(drained, true);
});
