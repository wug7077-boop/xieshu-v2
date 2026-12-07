import { checkUnavailableControl, liveWorkbenchControl } from './fixtures/workbench-control.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as flowPlugins from '@xieshu-v2/flow-plugins';
import * as investigations from '@xieshu-v2/investigations';
import * as worktreesBundle from '@xieshu-v2/worktrees';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { isFlowPluginEnabled, setIssueReviewModel } from '../src/control/flow-plugins.mjs';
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
      assert.match(js, /常驻启用/);
      assert.match(js, /查看本仓验证记录/);
    }
  }

  // Listing does not create the SQLite registry before any write.
  const api = origin + mount + 'api/plugins';
  const initial = await (await fetch(api)).json();
  assert.equal(initial.scope, 'global');
  assert.equal(initial.plugins.length, 10);
  assert.equal(initial.plugins[0].id, 'orca-issue-display-name');
  assert.equal(initial.plugins[0].enabled, true);
  assert.equal(initial.plugins[0].updatedAt, null);
  await assert.rejects(access(statePath), { code: 'ENOENT' });
  assert.deepEqual(await (await fetch(origin + mount + 'api/repositories')).json(), { repositories: [] });

  const registry = openProjectStore(statePath);
  registry.put({ profile: { repository: 'acme/demo' }, state: 'active' });
  registry.close();
  await instance.dispose();
  Object.assign(config, await liveWorkbenchControl(t, statePath, 'acme/demo'));
  instance = await ctx.plugin(flowPlugins, config);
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
  const hooks = repoPlugins.plugins.find(item => item.id === 'project-git-hooks');
  assert.equal(hooks.scope, 'repository:acme/demo');
  assert.equal(hooks.defaultEnabled, true);
  assert.equal(hooks.enabled, true);
  const stopGuard = repoPlugins.plugins.find(item => item.id === 'agent-stop-guard');
  assert.equal(stopGuard.scope, 'repository:acme/demo');
  assert.equal(stopGuard.enabled, true);
  const dual = repoPlugins.plugins.find(item => item.id === 'dual-candidate');
  assert.equal(dual.scope, 'repository:acme/demo');
  assert.equal(dual.enabled, false);
  const verification = repoPlugins.plugins.find(item => item.id === 'delivery-verification');
  assert.equal(verification.enabled, true);
  assert.equal(verification.mandatory, true);
  assert.equal((await fetch(origin + mount + 'api/review-models')).status, 400);
  for (const query of ['agent=other', 'agent=', 'agent=claude&agent=codex', 'extra=codex']) {
    assert.equal((await fetch(origin + mount + 'api/review-models?repository=acme%2Fdemo&' + query)).status, 400);
  }
  const attempts = [];
  const cardModel = worktreePage(async (url, options) => {
    if (url.startsWith('api/review-models?')) return Response.json({ source: 'unavailable', models: [] });
    const response = await fetch(origin + mount + url, { ...options, headers: { ...options?.headers, Origin: origin } });
    if (options?.method === 'POST') {
      assert.equal(response.status, 200);
      attempts.push(JSON.parse(options.body).operationKey);
      if (attempts.length === 1) return Response.json({ error: '控制端超时', operationKey: attempts[0] }, { status: 503 });
    }
    return response;
  });
  await runInNewContext(await (await fetch(origin + mount + 'flow-plugins.js')).text(), cardModel);
  const card = () => cardModel.byId.get('plugin-list').children.find(item => item.dataset.pluginId === verification.id);
  const footer = () => card().children.at(-1);
  assert.equal(footer().children.length, 1);
  const select = cardModel.byId.get('repository-select');
  select.value = 'acme/demo';
  await select.listeners.change[0]();
  await t.waitFor(() => assert.ok(footer().children.some(node => node.href)));
  const [, evidenceLink] = footer().children;
  assert.equal(evidenceLink.textContent, '查看本仓验证记录');
  const target = new URL(evidenceLink.href, origin);
  assert.equal(target.pathname, '/xieshu/experiments/deliveries');
  assert.deepEqual(Object.fromEntries(target.searchParams), {repo: 'acme/demo'});
  assert.equal(cardModel.text(card()).includes('停止'), false);
  // 办理成功但首份回执丢失时，页面显示待核操作键；再次点击会沿同键回读。
  const toggle = () => cardModel.byId.get('plugin-list').children
    .find(item => item.dataset.pluginId === dual.id).children.at(-1).children.at(-1).listeners.click[0]();
  await toggle();
  assert.equal(cardModel.byId.get('feedback').textContent, '控制端超时 · 待核操作键 ' + attempts[0]);
  await toggle();
  assert.equal(attempts.length, 2);
  assert.match(attempts[0], /^[0-9a-f-]{36}$/);
  assert.equal(attempts[1], attempts[0]);
  assert.equal(await isFlowPluginEnabled(dual.id, { filename: statePath, repository: 'acme/demo' }), true);
  const verificationToggle = await fetch(api, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'delivery-verification', enabled: false, repository: 'acme/demo' }),
  });
  assert.equal(verificationToggle.status, 400);
  assert.match((await verificationToggle.json()).error, /始终启用/);
  assert.equal(await isFlowPluginEnabled('delivery-verification', { filename: statePath, repository: 'acme/demo' }), true);
  assert.deepEqual(repoPlugins.plugins.find(item => item.id === 'issue-review').settings, {agent: 'claude', model: null});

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
  )).status, 400);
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
  const toggleHeaders = { Origin: origin, 'Content-Type': 'application/json' };
  const settings = {id: 'issue-review', repository: 'acme/demo'};
  assert.equal((await post(toggleHeaders, {...settings, model: 'two words'})).status, 422);
  const configured = {...settings, model: 'sonnet', agent: 'codex', operationKey: 'settings-configure'};
  assert.equal((await post(toggleHeaders, configured)).status, 200);
  const settingsConflict = await post(toggleHeaders, {...configured, model: 'opus'});
  assert.equal(settingsConflict.status, 409);
  assert.deepEqual(await settingsConflict.json(), {error: '操作键已用于不同的命令或载荷',
    code: 'idempotency-payload-mismatch', operationKey: configured.operationKey});
  for (const invalid of [{agent: 'CLAUDE'}, {agent: null}, {agent: 'codex', enabled: true}, {}, {id: 'dual-candidate', agent: 'codex'}]) {
    assert.equal((await post(toggleHeaders, {...settings, ...invalid})).status, 400);
  }
  await post(toggleHeaders, {...settings, enabled: false});
  const savedModel = await post(toggleHeaders, {...settings, model: ' sonnet '});
  assert.equal(savedModel.status, 200);
  assert.deepEqual((await savedModel.json()).settings, {agent: 'codex', model: 'sonnet'});
  const enabledReview = await (await post(toggleHeaders, {...settings, enabled: true})).json();
  assert.deepEqual([enabledReview.enabled, enabledReview.settings.model], [true, 'sonnet']);
  const savedReview = (await (await fetch(api + '?repository=acme%2Fdemo')).json()).plugins.find(item => item.id === settings.id);
  assert.deepEqual(savedReview.settings, {agent: 'codex', model: 'sonnet'});
  const defaultModel = await (await post(toggleHeaders, {...settings, model: ''})).json();
  assert.deepEqual(defaultModel.settings, {agent: 'codex', model: null});
  const switched = await (await post(toggleHeaders, {...settings, agent: 'antigravity'})).json();
  assert.deepEqual(switched.settings, {agent: 'antigravity', model: null});
  assert.equal((await post(toggleHeaders, {id: 'workbench-control', enabled: false})).status, 200);
  assert.equal((await post(toggleHeaders, {id: 'workbench-control', enabled: true})).status, 200);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'issue-revision-admission', enabled: false, repository: 'acme/demo' },
    '?repository=acme%2Fdemo',
  )).status, 400);
  // 项目级 Git 钩子：未登记的仓库不能停用，登记后停用只作用于所选仓库。
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'project-git-hooks', enabled: false, repository: 'acme/other' },
  )).status, 403);
  assert.equal((await post(
    { Origin: origin, 'Content-Type': 'application/json' },
    { id: 'project-git-hooks', enabled: false, repository: 'acme/demo' },
  )).status, 200);
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
    filename: statePath,
    repository: 'acme/demo',
  }), false);
  assert.equal(await isFlowPluginEnabled('project-git-hooks', {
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

test('standalone destinations own their legacy bookmarks and preserve the raw query', async t => {
  const { temp, ctx, origin } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'registry.sqlite') };
  const search = "?repository=acme%2fdemo&decisionId=O'Reilly&extra=1&extra=2";
  for (const [key, plugin] of [['worktrees', worktreesBundle], ['investigations', investigations]]) {
    const legacyPath = mount + key;
    const destination = '/xieshu/' + key + '/';
    const probe = (method, query = search) => new Promise((resolve, reject) => {
      request(origin, { method, path: legacyPath + query }, response => {
        response.resume();
        resolve([response.statusCode, response.headers.location]);
      }).on('error', reject).end();
    });
    assert.deepEqual(await probe('GET'), [404, undefined]);
    const instance = await ctx.plugin(plugin, config);
    assert.equal((await fetch(origin + destination)).status, 200);
    for (const method of ['GET', 'HEAD']) {
      assert.deepEqual(await probe(method), [307, destination + search]);
      assert.deepEqual(await probe(method, '?'), [307, destination + '?']);
    }
    assert.deepEqual(await probe('POST'), [405, undefined]);
    await instance.dispose();
    assert.deepEqual(await probe('HEAD'), [404, undefined]);
  }
});

test('legacy page GET and HEAD redirect only when their own destination is mounted', async t => {
  const { temp, ctx, origin } = await host(t);
  const config = { repository: root, statePath: path.join(temp, 'registry.sqlite') };
  await ctx.plugin(flowPlugins, config);
  const legacy = async (page, search, method, status, location = null) => {
    const response = await fetch(origin + mount + page + search, { method, redirect: 'manual' });
    assert.equal(response.status, status, method + ' ' + page);
    assert.equal(response.headers.get('location'), location);
  };
  const search = '?repository=acme%2fdemo&decisionId=ab%20cd&extra=1&extra=2';
  for (const [key, plugin, otherPage] of [
    ['worktrees', worktreesBundle, 'investigations'],
    ['investigations', investigations, 'worktrees'],
  ]) {
    const destination = '/xieshu/' + key + '/';
    await legacy(key, search, 'GET', 404);
    const instance = await ctx.plugin(plugin, config);
    await legacy(otherPage, search, 'GET', 404);
    for (const method of ['GET', 'HEAD']) {
      await legacy(key, search, method, 307, destination + search);
    }
    await legacy(key, search, 'POST', 405);
    await legacy(key, search, 'DELETE', 405);
    await legacy(key + '.js', '', 'GET', 404);
    await legacy('api/' + key, '', 'GET', 404);
    await legacy('api/worktrees', '', 'POST', 405);
    for (const action of ['list', 'review', 'approve']) {
      await legacy('api/investigations/' + action, '', 'POST', 405);
    }
    await instance.dispose();
    await legacy(key, search, 'HEAD', 404);
  }
});

test('unloading flow-plugins closes routes while waiting for an accepted configure HTTP receipt', {timeout: 10_000}, async t => {
  const { temp, ctx, origin } = await host(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const receipt = {id: 'issue-review', model: 'sonnet', updatedAt: '2026-11-26T00:00:00.000Z'};
  const upstream = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    started.resolve([req.url, JSON.parse(raw)]);
    await release.promise;
    res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify(receipt));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const api = 'http://127.0.0.1:' + upstream.address().port;
  const credentialFile = path.join(temp, 'workbench.json');
  await writeFile(credentialFile, JSON.stringify({api, token: 'fixture-token'}));
  const instance = await ctx.plugin(flowPlugins, {repository: temp, api, credentialFile});
  const endpoint = origin + mount + 'api/plugins';
  const body = { id: 'issue-review', repository: 'acme/demo', model: 'sonnet', operationKey: 'accepted-configure' };
  const inflight = fetch(endpoint, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  try {
    assert.deepEqual(await started.promise, ['/v1/flow-plugins/configure', body]);
    let disposed = false;
    const disposing = instance.dispose().then(() => { disposed = true; });
    await delay(30);
    assert.equal(disposed, false);
    assert.ok([404, 503].includes((await fetch(endpoint)).status));
    release.resolve();
    assert.deepEqual(await (await inflight).json(), receipt);
    await disposing;
    assert.equal((await fetch(endpoint)).status, 404);
  } finally {
    release.resolve();
  }
});

// 极简页面模型：只实现工作树页用到的元素操作，页面脚本经传入的 fetch 回读。
function worktreePage(fetch) {
  const byId = new Map();
  const element = () => {
    const node = { children: [], dataset: {}, attributes: {}, listeners: {}, value: '' };
    return Object.assign(node, {
      classList: { add(name) { node.className = [node.className, name].filter(Boolean).join(' '); } },
      append(...nodes) { this.children.push(...nodes); },
      replaceChildren() { this.children = []; },
      insertRow() { const row = element(); this.children.push(row); return row; },
      insertCell() { const cell = element(); this.children.push(cell); return cell; },
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener(type, listener) { (this.listeners[type] ??= []).push(listener); },
    });
  };
  const filters = ['all', 'xieshu', 'unconfirmed', 'naming-pending'].map(filter => {
    const button = element();
    button.dataset.filter = filter;
    return button;
  });
  const document = {
    getElementById(id) {
      if (!byId.has(id)) byId.set(id, element());
      return byId.get(id);
    },
    createElement: element,
    createTextNode: textContent => ({textContent, children: []}),
    querySelectorAll: selector => (selector === '[data-filter]' ? filters : []),
  };
  const text = node => [node.textContent ?? '', ...node.children.map(text)].join('');
  return { document, fetch, crypto: globalThis.crypto, byId, filters, text };
}

test('候选审查按 Agent 加载目录，忽略旧请求并回显保存的 Agent 和模型', async t => {
  const { temp, ctx, origin } = await host(t);
  const statePath = path.join(temp, 'registry.sqlite');
  const presetRepository = 'acme/demo';
  const customRepository = 'acme/other';
  const customModel = 'gateway/claude-review-v2';
  const registry = openProjectStore(statePath);
  try {
    for (const repository of [presetRepository, customRepository]) {
      registry.put({ profile: { repository }, state: 'active' });
    }
  } finally {
    registry.close();
  }
  await setIssueReviewModel(customModel, { filename: statePath, repository: customRepository });
  await ctx.plugin(flowPlugins, { repository: root, statePath,
    ...await liveWorkbenchControl(t, statePath, presetRepository, customRepository) });

  const catalogModel = { id: 'group/routing[1m]', label: 'Orca 路由模型' };
  let delayedCodex;
  let saveStatus;
  const saveKeys = [];
  const page = worktreePage((url, options) => {
    if (url.startsWith('api/review-models?')) {
      const query = new URL(url, origin).searchParams;
      if (query.get('agent') === 'codex') return new Promise(resolve => { delayedCodex = resolve; });
      return Promise.resolve(Response.json(query.get('repository') === customRepository || query.get('agent') === 'antigravity'
        ? { source: 'orca', models: [catalogModel] }
        : { source: 'unavailable', models: [] }));
    }
    if (options?.method === 'POST') {
      const {operationKey} = JSON.parse(options.body);
      saveKeys.push(operationKey);
      if (saveStatus) return Promise.resolve(Response.json({
        error: saveStatus === 503 ? '控制端超时' : '操作键已用于不同的命令或载荷', operationKey,
      }, {status: saveStatus}));
    }
    return fetch(origin + mount + url, {
      ...options,
      headers: { ...options?.headers, Origin: origin },
    });
  });
  const script = await (await fetch(origin + mount + 'flow-plugins.js')).text();
  await runInNewContext(script, page);
  const form = () => page.byId.get('plugin-list').children
    .find(card => card.dataset.pluginId === 'issue-review').children[1].children
    .find(node => node.className === 'plugin-model-form');
  const agent = () => form().children[0].children[0];
  const select = () => form().children[1].children[0];
  const customLabel = () => form().children[2];
  const repositorySelect = page.byId.get('repository-select');
  async function showRepository(repository) {
    repositorySelect.value = repository;
    await repositorySelect.listeners.change[0]();
    await t.waitFor(() => assert.equal(select().disabled, false));
  }
  async function submitSelection(value) {
    select().value = value;
    select().listeners.change[0]();
    await form().listeners.submit[0]({ preventDefault() {} });
  }
  async function saveSelection(value, message) {
    await submitSelection(value);
    await t.waitFor(() => {
      assert.equal(page.byId.get('feedback').textContent, message);
      assert.equal(select().disabled, false);
    });
  }

  await showRepository(presetRepository);
  assert.deepEqual(select().children.map(option => option.value), ['', 'sonnet', 'opus', 'haiku', '-custom']);
  assert.equal(select().value, '');
  assert.equal(customLabel().hidden, true);
  saveStatus = 503;
  await submitSelection('opus');
  const pendingKey = saveKeys.at(-1);
  assert.match(pendingKey, /^[0-9a-f-]{36}$/);
  assert.equal(page.byId.get('feedback').textContent, '控制端超时 · 待核操作键 ' + pendingKey);
  saveStatus = 409;
  await submitSelection('opus');
  assert.equal(saveKeys.at(-1), pendingKey);
  assert.equal(page.byId.get('feedback').textContent, '操作键已用于不同的命令或载荷 · 操作键 ' + pendingKey);
  saveStatus = undefined;
  await saveSelection('opus', '审查模型已保存（opus）。');
  assert.notEqual(saveKeys.at(-1), pendingKey);
  assert.equal(select().value, 'opus');

  await showRepository(customRepository);
  assert.deepEqual(select().children.map(option => option.value), ['', catalogModel.id, '-custom']);
  assert.equal(select().children[1].textContent, `${catalogModel.label} (${catalogModel.id})`);
  assert.equal(select().value, '-custom');
  assert.equal(customLabel().hidden, false);
  assert.equal(customLabel().children[0].value, customModel);
  const updatedModel = 'gateway/claude-review-v3';
  customLabel().children[0].value = updatedModel;
  await saveSelection('-custom', `审查模型已保存（${updatedModel}）。`);
  assert.equal(customLabel().children[0].value, updatedModel);
  await saveSelection('', '审查模型已保存（Orca 默认模型）。');
  assert.equal(select().value, '');
  assert.equal(customLabel().hidden, true);
  await saveSelection(catalogModel.id, `审查模型已保存（${catalogModel.id}）。`);
  assert.equal(select().value, catalogModel.id);

  await showRepository(presetRepository);
  assert.equal(select().value, 'opus');
  assert.equal(agent().value, 'claude');
  agent().value = 'codex';
  agent().listeners.change[0]();
  assert.equal(select().disabled, true);
  agent().value = 'antigravity';
  agent().listeners.change[0]();
  await t.waitFor(() => assert.equal(select().disabled, false));
  assert.equal(select().value, '');
  delayedCodex(Response.json({ source: 'orca', models: [{id: 'stale', label: 'stale'}] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(select().children.map(option => option.value), ['', catalogModel.id, '-custom']);
  await saveSelection(catalogModel.id, `审查模型已保存（${catalogModel.id}）。`);
  await showRepository(customRepository);
  await showRepository(presetRepository);
  assert.equal(agent().value, 'antigravity');
  assert.equal(select().value, catalogModel.id);
});

test('工作树页经控制端盘点 Orca 环境，回读归属、绑定与命名待补原因', async t => {
  const { temp, ctx, origin } = await host(t);
  // 隔离的 Orca 替身、临时源仓库与登记库：盘点只读这三处，不碰本机的 Orca 环境与登记。
  const repository = 'acme/demo';
  const threadId = issueTaskId(repository, 14);
  const operationId = '5f1d9a3c-2a1e-4a7a-9a2c-6f2f6c9f0a11';
  const workerOperationId = '8e0a4a9e-6a1e-4d0a-9c3f-4a4c0f1d2b33';
  const workerName = threadId + '-' + workerOperationId;
  const source = path.join(temp, 'source');
  await execFile('git', ['init', '--quiet', '-b', 'main', source]);
  const removedParent = path.join(temp, 'trees', threadId);
  const treePath = path.join(temp, 'trees', 'issue');
  const workerPath = path.join(temp, 'trees', 'worker');
  const identity = { intake: 'wt2:local:tree14', worker: 'wt3:local:worker', manual: 'wt4:local:manual' };
  // 回执行形状与 Orca 一致：每行以 worktreeId 标识，目录工作区没有原生身份；父树移除后 ps 不再带 parentWorktreeId。
  const common = { repoId: 'repo-1', projectId: 'github:acme/demo' };
  const native = (worktreeId, extra) => ({ ...common, worktreeId, ...extra });
  const worktrees = [
    native('repo-1::' + source, { identity: { key: 'wt2:local:main' }, path: source, branch: 'refs/heads/main',
      isMainWorktree: true, displayName: 'demo 主树' }),
    { ...common, worktreeId: 'repo-1::notes', workspaceKind: 'folder-workspace', path: path.join(temp, 'notes'), displayName: '笔记目录' },
    native('repo-1::' + treePath, { identity: { key: identity.intake }, path: treePath, branch: 'refs/heads/xieshu/' + threadId,
      displayName: threadId, comment: 'xieshu-issue-intake ' + operationId, linkedIssue: 14 }),
    native('repo-1::' + workerPath, { identity: { key: identity.worker }, path: workerPath,
      branch: 'refs/heads/xieshu/worker/' + workerName, displayName: workerName,
      comment: 'xieshu-issue-delegation ' + workerName, linkedIssue: 14 }),
    native('repo-1::manual', { identity: { key: identity.manual }, path: path.join(temp, 'manual'),
      branch: 'refs/heads/manual-fix', displayName: '#14 手工修复', linkedIssue: 14 }),
  ];
  const failFlag = path.join(temp, 'orca-unavailable');
  const binary = path.join(temp, 'orca-fixture.cjs');
  await writeFile(binary, `#!/usr/bin/env node
const { existsSync } = require('node:fs');
const [area, action, flag, value] = process.argv.slice(2);
const repo = ${JSON.stringify({ id: 'repo-1', kind: 'git', path: source,
    gitRemoteIdentity: { remoteName: 'origin', canonicalKey: 'github.com/acme/demo' } })};
const worktrees = ${JSON.stringify(worktrees)};
if (existsSync(${JSON.stringify(failFlag)})) { console.error('Orca 环境暂不可用'); process.exit(1); }
let result;
if (area === 'repo' && action === 'list') result = { repos: [repo] };
if (area === 'worktree' && action === 'ps') result = { worktrees, truncated: false };
// 父树移除后，历史父子关系只在单树详情里保留。
if (area === 'worktree' && action === 'show' && flag === '--worktree') {
  const tree = worktrees.find(item => 'identity:' + item.identity?.key === value);
  result = { worktree: tree && { ...tree, workspaceLineage: { parentWorkspaceKey: 'worktree:repo-1::' + ${JSON.stringify(removedParent)} } } };
}
if (!result) process.exit(1);
console.log(JSON.stringify({ ok: true, result }));
`, { mode: 0o700 });

  // 保存交付树原始命名绑定，Worker 的写者声明可和历史父子关系互证。
  const recordedAt = '2026-11-29T00:00:00.000Z';
  const bindingLabel = '切片 S1 · ' + threadId;
  const statePath = path.join(temp, 'registry.sqlite');
  const registry = openProjectStore(statePath);
  registry.put({ profile: { repository }, state: 'active' });
  registry.putOperation(repository, { id: threadId + '-intake', type: 'issueTaskIntake',
    intakeRequest: { workflowId: threadId, issue: 14, issueTitle: 'Sparse input' } });
  registry.putWorktreeName({ repository, identity: identity.intake, source: 'intake', operationKey: operationId, issue: 14,
    worktreeId: worktrees[2].worktreeId, branch: worktrees[2].branch, marker: worktrees[2].comment,
    state: 'pending', reason: 'orca-timeout', plannedName: '#14 Sparse input', observedName: threadId, attempts: 1, updatedAt: recordedAt });
  registry.putWorktreeBinding({ repository, identity: identity.intake, kind: 'slice', operationKey: 'slice-op-1',
    label: bindingLabel, recordedAt });
  registry.close();
  const workerGitDir = path.join(source, '.git', 'worktrees', 'worker');
  await mkdir(workerGitDir, { recursive: true });
  const writers = await openWriterClaims(source);
  try {
    writers.acquire({ repository, workspaceIdentity: identity.worker, gitDir: workerGitDir, workflowId: threadId,
      sliceId: 'issue-delegation', operationId: workerOperationId, scopeDigest: 'a'.repeat(64) });
  } finally {
    writers.close();
  }

  const inherited = process.env.ORCA_CLI_COMMAND;
  process.env.ORCA_CLI_COMMAND = binary;
  t.after(() => {
    if (inherited === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = inherited;
  });
  await ctx.plugin(flowPlugins, { repository: root, statePath,
    ...await liveWorkbenchControl(t, statePath, repository) });
  const worktreesMount = '/xieshu/worktrees/';
  const instance = await ctx.plugin(worktreesBundle, { repository: root, statePath });

  const page = await fetch(origin + worktreesMount);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<h1>工作树<\/h1>/);
  assert.match(html, /href="\/xieshu\/worktrees\/" aria-current="page"/);
  assert.match(html, /href="\/xieshu\/flow-plugins\/"/);
  const script = await fetch(origin + worktreesMount + 'worktrees.js');
  assert.equal(script.status, 200);
  const scriptSource = await script.text();
  assert.match(scriptSource, /api\/worktrees/);
  assert.doesNotMatch(scriptSource, /innerHTML|insertAdjacentHTML/);

  const endpoint = origin + worktreesMount + 'api/worktrees';
  const response = await fetch(endpoint);
  assert.equal(response.status, 200, await response.clone().text());
  const inventory = await response.json();
  assert.deepEqual(inventory.plugin, { id: 'orca-issue-display-name', enabled: true });
  assert.deepEqual(inventory.summary, { total: 5, truncated: false, xieshu: 2, unconfirmed: 1, namingPending: 2, lineageLimited: 0 });
  const row = key => inventory.rows.find(item => item.identity === key);
  const intake = row(identity.intake);
  assert.deepEqual([intake.source, intake.status, intake.attribution, intake.issueUrl, intake.operationKey,
    intake.displayName, intake.plannedName],
  ['intake', 'confirmed', '#14 Sparse input', 'https://github.com/acme/demo/issues/14', operationId, threadId, '#14 Sparse input']);
  assert.deepEqual(intake.bindings, [{ kind: 'slice', operationKey: 'slice-op-1', label: bindingLabel, recordedAt }]);
  assert.deepEqual([intake.naming.state, intake.naming.reason, intake.naming.reasonText, intake.naming.attempts],
    ['pending', 'orca-timeout', 'Orca 显示名操作超时，回执不明', 1]);
  // 父树已移除的 Worker 树由历史父子关系和写者声明互证；没有角色证据时只给已核实的类别。
  const worker = row(identity.worker);
  assert.deepEqual([worker.source, worker.status, worker.plannedName, worker.parent.state, worker.parent.path,
    worker.naming.state, worker.naming.reason],
  ['delegation', 'confirmed', '工单 #14 · Worker', 'removed', removedParent, 'missing', 'unrecorded']);
  const manual = row(identity.manual);
  assert.deepEqual([manual.source, manual.status, manual.naming.state, manual.note],
    ['external', 'unconfirmed', 'not-applicable', '没有协枢建树标记；名称形似工单号；仅关联 Issue 14']);
  assert.deepEqual(inventory.rows.filter(item => ['folder', 'main'].includes(item.kind))
    .map(item => [item.kind, item.identity, item.status, item.displayName, item.attribution]),
  [['folder', null, 'confirmed', '笔记目录', null], ['main', 'wt2:local:main', 'confirmed', 'demo 主树', null]]);

  // 只读接口：同源读取，不带查询参数，不提供写入。
  assert.equal((await fetch(endpoint, { method: 'HEAD' })).status, 200);
  const write = await fetch(endpoint, { method: 'POST', headers: { Origin: origin } });
  assert.equal(write.status, 405);
  assert.equal(write.headers.get('allow'), 'GET, HEAD');
  assert.equal((await fetch(endpoint + '?repository=acme%2Fdemo')).status, 400);
  assert.equal((await fetch(endpoint, { headers: { Origin: 'https://example.invalid' } })).status, 403);

  // 页面脚本在极简页面模型里真实执行，回读的就是上面的接口结果。
  const model = worktreePage(url => fetch(origin + worktreesMount + url));
  await runInNewContext(`(async () => {\n${scriptSource}\n})()`, model);
  // 每棵工作树占两行：清单行与默认收起的明细行。
  const rows = () => model.byId.get('worktree-list').children.filter(item => item.children.length === 7);
  const detail = index => model.text(model.byId.get('worktree-list').children[2 * index + 1]);
  const names = () => rows().map(item => item.children[0].children[0].textContent);
  assert.equal(model.text(model.byId.get('worktree-plugin')), '命名开关 orca-issue-display-name：已启用');
  assert.equal(model.text(model.byId.get('worktree-summary')), '共 5 棵 · 协枢树 2 · 来源待确认 1 · 命名待补 2');
  assert.deepEqual(names(), [threadId, workerName, '#14 手工修复', '笔记目录', 'demo 主树']);
  assert.deepEqual(rows()[0].children.map(cell => model.text(cell)).slice(1, 6),
    ['#14 Sparse inputIssue #14', '已核实工单交付树', '—', bindingLabel, '待补Orca 显示名操作超时，回执不明']);
  assert.equal(rows()[0].children[1].children[1].children[0].href, 'https://github.com/acme/demo/issues/14');
  const intakeDetail = detail(0);
  assert.match(intakeDetail, /原操作键5f1d9a3c-2a1e-4a7a-9a2c-6f2f6c9f0a11/);
  assert.match(intakeDetail, /命名记录Orca 显示名操作超时，回执不明 · 已尝试 1 次/);
  assert.deepEqual(rows().slice(1).map(item => item.children.slice(2, 5).map(cell => model.text(cell))), [
    ['已核实Worker 树', '已移除 · ' + threadId, 'issue-delegation · ' + workerOperationId + ' · reserved'],
    ['来源待确认其他工作树', '—', '—'],
    ['已核实目录工作区', '—', '—'],
    ['已核实主工作树', '—', '—'],
  ]);
  assert.match(detail(1), new RegExp('父树路径' + removedParent));
  assert.match(detail(2), /没有协枢建树标记；名称形似工单号；仅关联 Issue 14/);
  // 「查看」只展开这一棵树的明细，再点收起。
  const expand = rows()[0].children[6].children[0];
  expand.listeners.click[0]();
  assert.deepEqual([model.byId.get('worktree-list').children[1].hidden, expand.textContent, expand.attributes['aria-expanded']],
    [false, '收起', 'true']);
  expand.listeners.click[0]();
  assert.equal(model.byId.get('worktree-list').children[1].hidden, true);

  const click = filter => model.filters.find(button => button.dataset.filter === filter).listeners.click[0]();
  click('naming-pending');
  assert.deepEqual(names(), [threadId, workerName]);
  assert.equal(model.filters.map(button => button.attributes['aria-pressed']).join(), 'false,false,false,true');
  click('unconfirmed');
  assert.deepEqual(names(), ['#14 手工修复']);
  click('xieshu');
  assert.deepEqual(names(), [threadId, workerName]);
  click('all');
  model.byId.get('worktree-search').value = '手工';
  model.byId.get('worktree-search').listeners.input[0]();
  assert.deepEqual(names(), ['#14 手工修复']);

  // 盘点尚未返回时切换筛选，不会把空清单渲染成「没有可枚举的工作树」。
  const waiting = worktreePage(() => new Promise(() => {}));
  runInNewContext(`(async () => {\n${scriptSource}\n})()`, waiting);
  waiting.filters[3].listeners.click[0]();
  assert.deepEqual([waiting.byId.get('worktree-empty').hidden, waiting.text(waiting.byId.get('worktree-feedback'))],
    [true, '正在盘点 Orca 工作树…']);

  // 命名开关的状态随盘点回读；停用只影响新建与补名，待补记录保留。
  const toggle = enabled => fetch(origin + mount + 'api/plugins', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ id: 'orca-issue-display-name', enabled }) });
  assert.equal((await toggle(false)).status, 200);
  const disabled = await (await fetch(endpoint)).json();
  assert.deepEqual([disabled.plugin.enabled, disabled.rows.find(item => item.identity === identity.intake).naming.reason], [false, 'orca-timeout']);

  // 读不到 Orca 环境时只给出原因，不带回命令行细节；页面保留上一份结果并提示刷新。
  await writeFile(failFlag, '');
  const failed = await fetch(endpoint);
  assert.equal(failed.status, 422);
  assert.deepEqual(await failed.json(), { error: '读取 Orca 环境失败，请核对 Orca 是否可用' });
  await runInNewContext(`(async () => {\n${scriptSource}\n})()`, model);
  assert.equal(model.text(model.byId.get('worktree-feedback')), '读取 Orca 环境失败，请核对 Orca 是否可用');
  assert.deepEqual(names(), ['#14 手工修复']);
  assert.equal(model.byId.get('refresh-worktrees').disabled, false);

  await instance.dispose();
  assert.equal((await fetch(origin + worktreesMount)).status, 404);
  assert.equal((await fetch(origin + mount + 'worktrees')).status, 404);
  assert.equal((await fetch(endpoint)).status, 404);
  assert.equal((await fetch(origin + mount + 'api/plugins')).status, 200);
});

test('插件开关在控制端超时或停机时返回 503 和原操作键，零子进程', async t => {
  await checkUnavailableControl(t, await host(t), flowPlugins, mount + 'api/plugins',
    { id: 'dual-candidate', enabled: true, repository: 'test/repo' }, '/v1/flow-plugins/state');
});

test('候选审查配置在控制端超时、停机或配置错误时返回 503 和原操作键，零子进程', async t => {
  await checkUnavailableControl(t, await host(t), flowPlugins, mount + 'api/plugins',
    { id: 'issue-review', agent: 'codex', model: 'sonnet', repository: 'test/repo' }, '/v1/flow-plugins/configure');
});
