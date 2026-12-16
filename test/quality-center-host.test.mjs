import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as quality from '@xieshu-v2/quality-center';

const mount = '/xieshu/quality/';

async function host(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'xieshu-quality-'));
  const directory = path.join(root, 'center');
  const ctx = new Context();
  t.after(async () => {
    try { await ctx.fiber.dispose(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  const page = ctx.webServer.getOrigin() + mount;
  const install = () => ctx.plugin(quality, { directory });
  return { root, directory, page, endpoint: page + 'api/records', install };
}

test('测试中心限制回环宿主和明确指定的报告目录', () => {
  assert.throws(() => quality.apply({ webServer: { host: '0.0.0.0' } }, { directory: tmpdir() }), /本机回环/);
  assert.throws(() => quality.apply({ webServer: { host: '127.0.0.1' } }, { directory: 'reports' }), /绝对报告目录/);
});

test('测试中心只读同源访问，空目录、读取失败与单份损坏分别呈现', async t => {
  const { root, directory, page, endpoint, install } = await host(t);
  await install();
  const response = await fetch(endpoint);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  const empty = await response.json();
  assert.deepEqual(empty.snapshots, []);
  assert.deepEqual(empty.issues, []);
  assert.deepEqual(empty.experiments, []);
  const head = await fetch(endpoint, { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal((await fetch(endpoint + '?directory=/tmp')).status, 400);
  for (const method of ['POST', 'PUT', 'DELETE']) {
    for (const address of [endpoint, page, page + 'quality.js']) {
      const write = await fetch(address, { method });
      assert.equal(write.status, 405);
      assert.equal(write.headers.get('Allow'), 'GET, HEAD');
    }
  }
  for (const route of ['api/refresh', 'api/records/other', 'records.mjs', 'src/index.mjs', 'index.html']) {
    assert.equal((await fetch(page + route)).status, 404, route);
  }
  assert.deepEqual(await readdir(root), []);
  await writeFile(directory, 'private-content');
  const unavailable = await fetch(endpoint);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { error: '测试记录读取失败' });
  await rm(directory);
  await mkdir(directory);
  await writeFile(path.join(directory, 'broken.json'), '{private-content');
  const partial = await fetch(endpoint);
  assert.equal(partial.status, 200);
  const records = await partial.json();
  assert.equal(records.issues.length, 1);
  assert.ok(!JSON.stringify(records).includes(root));
  assert.ok(!JSON.stringify(records).includes('private-content'));
});

test('测试中心路由和导航可独立卸载重装，工作台静态资源限定为公开清单', async t => {
  const { page, endpoint, install } = await host(t);
  const first = await install();
  const redirect = await fetch(page.slice(0, -1) + '?repo=acme%2Fdemo', { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), mount + '?repo=acme%2Fdemo');
  const checkPage = async () => {
    const response = await fetch(page);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    const html = await response.text();
    assert.equal(html.match(/href="\/xieshu\/quality\/" aria-current="page"/g)?.length, 1);
    assert.match(html, /测试中心/);
  };
  await checkPage();
  for (const asset of ['shell.css', 'quality.css', 'quality.js', 'interfaces.js', 'projection.js', 'impact.js', 'tree.js', 'governance.js', 'portfolio.js']) {
    const response = await fetch(page + asset);
    assert.equal(response.status, 200, asset);
    assert.match(response.headers.get('content-type'), asset.endsWith('.js') ? /^text\/javascript/ : /^text\/css/);
    assert.ok((await response.text()).length, asset);
  }
  await first.dispose();
  for (const address of [page, endpoint, page + 'quality.js']) assert.equal((await fetch(address)).status, 404);
  await install();
  await checkPage();
  assert.equal((await fetch(endpoint)).status, 200);
});
