import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as flowPlugins from '@xieshu-v2/flow-plugins';
import { isFlowPluginEnabled } from '../src/control/flow-plugins.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const mount = '/xieshu/flow-plugins/';

async function host(t) {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'xieshu-flow-plugins-host-'));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await rm(temp, { recursive: true, force: true });
  });
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 });
  return { temp, ctx, origin: ctx.webServer.getOrigin() };
}

test('flow-plugins bundle mounts standalone, toggles state via controller, and preserves state across unload', async t => {
  const { temp, ctx, origin } = await host(t);
  const statePath = path.join(temp, 'registry.sqlite');
  const config = { repository: root, statePath };

  assert.equal((await fetch(origin + mount)).status, 404);
  let instance = await ctx.plugin(flowPlugins, config);

  const redirect = await fetch(origin + '/xieshu/flow-plugins', { redirect: 'manual' });
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.get('location'), mount);

  const page = await fetch(origin + mount);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>流程插件<\/h1>/);
  assert.match(html, /id="repository-select"/);
  assert.match(html, /href="\/xieshu\/flow-plugins\/" aria-current="page"/);
  assert.doesNotMatch(html, /href="\/xieshu\/experiments\/"/);
  for (const asset of ['shell.css', 'flow-plugins.css', 'flow-plugins.js']) {
    const res = await fetch(origin + mount + asset);
    assert.equal(res.status, 200, asset);
    if (asset === 'flow-plugins.js') {
      const js = await res.text();
      assert.match(js, /生效方式/);
      assert.match(js, /plugin\.mechanism/);
    }
  }

  // Listing does not create the SQLite registry before any write.
  const api = origin + mount + 'api/plugins';
  const initial = await (await fetch(api)).json();
  assert.equal(initial.scope, 'global');
  assert.equal(initial.plugins.length, 8);
  assert.equal(initial.plugins[0].id, 'orca-issue-display-name');
  assert.equal(initial.plugins[0].enabled, true);
  assert.equal(initial.plugins[0].updatedAt, null);
  await assert.rejects(access(statePath), { code: 'ENOENT' });
  assert.deepEqual(await (await fetch(origin + mount + 'api/repositories')).json(), { repositories: [] });

  const registry = openProjectStore(statePath);
  registry.put({ profile: { repository: 'acme/demo' }, state: 'active' });
  registry.close();
  assert.deepEqual(await (await fetch(origin + mount + 'api/repositories')).json(), {
    repositories: ['acme/demo'],
  });
  const repoPlugins = await (await fetch(api + '?repository=acme%2Fdemo')).json();
  const admission = repoPlugins.plugins.find(item => item.id === 'issue-revision-admission');
  assert.equal(admission.scope, 'repository:acme/demo');
  assert.equal(admission.enabled, false);
  const clarification = repoPlugins.plugins.find(item => item.id === 'requirement-clarification');
  assert.equal(clarification.scope, 'repository:acme/demo');
  assert.equal(clarification.defaultEnabled, false);
  assert.equal(clarification.enabled, false);
  const hooks = repoPlugins.plugins.find(item => item.id === 'worktree-git-hooks');
  assert.equal(hooks.scope, 'repository:acme/demo');
  assert.equal(hooks.defaultEnabled, true);
  assert.equal(hooks.enabled, true);
  const stopGuard = repoPlugins.plugins.find(item => item.id === 'agent-stop-guard');
  assert.equal(stopGuard.scope, 'repository:acme/demo');
  assert.equal(stopGuard.enabled, true);
  const dual = repoPlugins.plugins.find(item => item.id === 'dual-candidate');
  assert.equal(dual.scope, 'repository:acme/demo');
  assert.equal(dual.enabled, false);

  const post = (headers, body, suffix = '') =>
    fetch(api + suffix, {
      method: 'POST',
      headers,
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  // Security & validation checks: loopback host + same-origin + JSON + strict schema.
  assert.equal((await post({ 'Content-Type': 'application/json' }, { id: 'orca-issue-display-name', enabled: false })).status, 403);
  assert.equal(
    (await post({ Origin: 'https://example.invalid', 'Content-Type': 'application/json' }, { id: 'orca-issue-display-name', enabled: false })).status,
    403,
  );
  assert.equal((await fetch(api, { headers: { Origin: 'https://example.invalid' } })).status, 403);
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'text/plain' }, { id: 'orca-issue-display-name', enabled: false })).status,
    415,
  );
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' }, { id: 'orca-issue-display-name', enabled: false, extra: 1 })).status,
    400,
  );
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' }, { id: 'INVALID_ID', enabled: false })).status,
    400,
  );
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' }, { id: 'orca-issue-display-name', enabled: 'no' })).status,
    400,
  );
  assert.equal(
    (await post({ Origin: origin, 'Content-Type': 'application/json' }, { id: 'unknown-plugin', enabled: false })).status,
    422,
  );
  assert.equal((await fetch(api + '?scope=global')).status, 400);
  assert.equal((await fetch(api + '?repository=acme%2Fdemo&repository=other/repo')).status, 400);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'issue-revision-admission', enabled: true, repository: 'invalid' },
  )).status, 422);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'issue-revision-admission', enabled: false },
  )).status, 422);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'orca-issue-display-name', enabled: false, repository: 'acme/demo' },
  )).status, 422);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'issue-revision-admission', enabled: true, repository: 'acme/demo' },
  )).status, 200);
  assert.equal(await isFlowPluginEnabled('issue-revision-admission', {
    filename: statePath,
    repository: 'acme/demo',
  }), true);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'requirement-clarification', enabled: true, repository: 'acme/demo' },
  )).status, 200);
  assert.equal(await isFlowPluginEnabled('requirement-clarification', {
    filename: statePath,
    repository: 'acme/demo',
  }), true);
  assert.equal(await isFlowPluginEnabled('requirement-clarification', {
    filename: statePath,
    repository: 'acme/other',
  }), false);
  const reviewPage = await fetch(origin + mount + 'investigations?repository=acme%2Fdemo');
  assert.equal(reviewPage.status, 200);
  // 「调查详情」只读：菜单与标题改名，页面和脚本都没有批准控件。
  const reviewHtml = await reviewPage.text();
  assert.match(reviewHtml, /<h1>调查详情<\/h1>/);
  assert.match(reviewHtml, /aria-current="page"><svg[^>]*>.*<\/svg>调查详情<\/a>/);
  assert.doesNotMatch(reviewHtml, /<button[^>]*>批准调查<\/button>/);
  const script = await fetch(origin + mount + 'investigations.js');
  assert.equal(script.status, 200);
  assert.doesNotMatch(await script.text(), /'approve'/);
  const decisions = openProjectStore(statePath);
  const decisionId = 'demo-preview';
  const revision = 'a'.repeat(64);
  try {
    const binding = {repository: 'acme/demo', topic: 'draft', epoch: 1, scope: {objective: '核对草稿'}};
    decisions.putClarificationTopic({repository: binding.repository, topic: binding.topic, epoch: binding.epoch});
    decisions.putInvestigationDecision({decisionId, revision, binding});
  } finally { decisions.close(); }
  const review = (action, body, headers = {}) => fetch(origin + mount + 'api/investigations/' + action, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Origin: origin, ...headers},
    body: JSON.stringify({repository: 'acme/demo', ...body}),
  });
  // 原批准路由拒绝一切写入，同源请求也不例外；详情接口只提供清单与单份回读。
  assert.equal((await review('approve', {decisionId, revision}, {Origin: 'https://example.invalid'})).status, 403);
  const refused = await review('approve', {decisionId, revision});
  assert.equal(refused.status, 403);
  assert.match((await refused.json()).error, /调查详情只提供查询与回读/);
  assert.equal((await review('dispatch', {decisionId})).status, 405);
  assert.deepEqual(await (await review('list', {})).json(), [
    {decisionId, topic: 'draft', objective: '核对草稿', status: 'stale', threadId: null, dispatch: null},
  ]);
  const toggleHeaders = { Origin: origin, 'Content-Type': 'application/json' };
  assert.equal((await post(toggleHeaders, {id: 'workbench-control', enabled: false})).status, 200);
  // 管控关闭后详情照常回读，原批准路由照旧拒绝。
  assert.equal((await review('list', {})).status, 200);
  assert.equal((await review('approve', {decisionId, revision})).status, 403);
  assert.equal((await post(toggleHeaders, {id: 'workbench-control', enabled: true})).status, 200);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'issue-revision-admission', enabled: false, repository: 'acme/demo' },
    '?repository=acme%2Fdemo',
  )).status, 400);
  // 受管工作树 Git 钩子：未登记的仓库不能停用，登记后停用只作用于所选仓库。
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'worktree-git-hooks', enabled: false, repository: 'acme/other' },
  )).status, 422);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'worktree-git-hooks', enabled: false, repository: 'acme/demo' },
  )).status, 200);
  assert.equal(await isFlowPluginEnabled('worktree-git-hooks', {
    filename: statePath,
    repository: 'acme/demo',
  }), false);
  assert.equal(await isFlowPluginEnabled('worktree-git-hooks', {
    filename: statePath,
    repository: 'acme/other',
  }), true);
  const putRes = await fetch(api, { method: 'PUT', headers: { Origin: origin } });
  assert.equal(putRes.status, 405);
  assert.equal(putRes.headers.get('allow'), 'GET, HEAD, POST');
  const pagePost = await fetch(origin + mount, { method: 'POST', headers: { Origin: origin } });
  assert.equal(pagePost.status, 405);
  assert.equal(pagePost.headers.get('allow'), 'GET, HEAD');

  // Toggle off via API.
  const disableRes = await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'orca-issue-display-name', enabled: false },
  );
  assert.equal(disableRes.status, 200);
  const disabled = await disableRes.json();
  assert.equal(disabled.id, 'orca-issue-display-name');
  assert.equal(disabled.enabled, false);
  assert.ok(disabled.updatedAt);

  // Unloading releases routes and navigation while keeping persisted state intact.
  await instance.dispose();
  assert.equal((await fetch(origin + mount)).status, 404);
  assert.equal((await fetch(api)).status, 404);
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), false);

  // Remounting restores routes and reads the persisted disabled state.
  instance = await ctx.plugin(flowPlugins, config);
  const reloaded = await (await fetch(api)).json();
  assert.equal(reloaded.plugins[0].enabled, false);
  assert.equal(reloaded.plugins[0].updatedAt, disabled.updatedAt);

  // Toggle back on.
  const enableRes = await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'orca-issue-display-name', enabled: true },
  );
  assert.equal(enableRes.status, 200);
  assert.equal((await enableRes.json()).enabled, true);
  assert.equal(await isFlowPluginEnabled('orca-issue-display-name', { filename: statePath }), true);
  await instance.dispose();
});

test('rejects mounting flow-plugins on a non-loopback webServer host', () => {
  const ctx = {
    webServer: { host: '0.0.0.0', getOrigin: () => 'http://0.0.0.0:4328' },
  };
  assert.throws(() => flowPlugins.apply(ctx, { repository: root }), /本机回环地址/);
});

async function untilFile(pathname) {
  for (let i = 0; i < 100; i++) {
    try {
      return await readFile(pathname, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    await delay(25);
  }
  throw new Error('控制端尚未开始处理已接受的命令');
}

test('unloading flow-plugins closes routes while waiting for an accepted toggle command to finish', async t => {
  const { temp, ctx, origin } = await host(t);
  const started = path.join(temp, 'started');
  const release = path.join(temp, 'release');
  const done = path.join(temp, 'done');
  await mkdir(path.join(temp, 'bin'));
  await writeFile(
    path.join(temp, 'bin/project.mjs'),
    `
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    if (process.argv[2] !== 'flow-plugins' || process.argv[3] !== 'disable') process.exit(2);
    writeFileSync('started', process.argv[4]);
    for (let i = 0; i < 200 && !existsSync('release'); i++) await delay(25);
    if (!existsSync('release')) process.exit(3);
    writeFileSync('done', 'disabled');
    console.log(JSON.stringify({ id: process.argv[4], enabled: false, updatedAt: '2026-11-26T00:00:00.000Z' }));
  `,
  );

  const instance = await ctx.plugin(flowPlugins, { repository: temp });
  const endpoint = origin + mount + 'api/plugins';
  const inflight = fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'orca-issue-display-name', enabled: false }),
  });
  try {
    assert.equal(await untilFile(started), 'orca-issue-display-name');
    let disposed = false;
    const disposing = instance.dispose().then(() => { disposed = true; });
    await delay(30);
    assert.equal(disposed, false);
    assert.ok([404, 503].includes((await fetch(endpoint)).status));
    await writeFile(release, '');
    assert.deepEqual(await (await inflight).json(), {
      id: 'orca-issue-display-name',
      enabled: false,
      updatedAt: '2026-11-26T00:00:00.000Z',
    });
    await disposing;
    assert.equal(await readFile(done, 'utf8'), 'disabled');
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    await writeFile(release, '');
  }
});
