import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createDaemonCommand, createDaemonProxy, isControlEnd } from '@xieshu-v2/daemon-client';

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

test('createDaemonCommand honors per-route write timeout and validates invalid values', async t => {
  const { file } = await credential(t, api);
  assert.throws(() => createDaemonCommand({ origin, api, credentialFile: file }, 'projects/issue-approval', { timeout: 0 }), RangeError);
  assert.throws(() => createDaemonCommand({ origin, api, credentialFile: file }, 'projects/issue-approval', { timeout: -5 }), RangeError);

  const timeout = t.mock.method(AbortSignal, 'timeout');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }, { status: 200 }));

  const defaultCmd = createDaemonCommand({ origin, api, credentialFile: file }, 'projects/pause');
  await defaultCmd.run({ repository: 'owner/repo', operationKey: 'op-default' }, origin);
  assert.deepEqual(timeout.mock.calls[0].arguments, [10_000]);

  const slowCmd = createDaemonCommand({ origin, api, credentialFile: file }, 'projects/issue-approval', { timeout: 240_000 });
  await slowCmd.run({ repository: 'owner/repo', operationKey: 'op-slow' }, origin);
  assert.deepEqual(timeout.mock.calls[1].arguments, [240_000]);
});
