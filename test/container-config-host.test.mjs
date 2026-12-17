import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import WebServer from '@deepseek-ai/dsh-host-webserver';
import * as containerConfig from '@xieshu-v2/container-config';
import { grantAccess } from '../src/control/communication-access.mjs';
import { listenCommunication } from '../src/control/communication-http.mjs';
import { communicationService } from '../src/control/communication.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { workbenchCommands } from '../src/control/workbench-commands.mjs';

const repository = 'owner/config-fixture';
const containerId = 'single-pr-default';
const mount = '/xieshu/config/';

test('container config DSH bundle reads, writes and streams via its same-origin routes', {timeout: 15_000}, async t => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'xieshu-config-host-'));
  const store = openProjectStore(path.join(home, 'registry.sqlite'));
  store.save({state: 'active', profile: {repository, baseBranch: 'main', workflow: 'ci.yml',
    job: 'checks', allowedPaths: ['src']}});
  const startControl = port => listenCommunication(communicationService(store), {
    port, pollIntervalMs: 10, workbenchCommands: workbenchCommands(store),
  });
  let control = await startControl(0);
  const env = { XIESHU_COMMUNICATION_HOME: home };
  const { file: credentialFile } = grantAccess(store, {role: 'workbench', repository, api: control.url, env});
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    await control.close();
    store.close();
    await rm(home, {recursive: true, force: true});
  });
  await ctx.plugin(WebServer, {host: '127.0.0.1', port: 0});
  const origin = ctx.webServer.getOrigin();
  const page = origin + mount;
  const options = {api: control.url, credentialFile};
  assert.equal((await fetch(page)).status, 404);
  const fiber = await ctx.plugin(containerConfig, options);
  const response = await fetch(page);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
  const html = await response.text();
  for (const heading of ['业务编排策略', '项目与容器保护', '项目澄清', '平台偏好', '强制规则（不可覆盖）']) {
    assert.ok(html.includes('<h2>' + heading + '</h2>'));
  }
  assert.doesNotMatch(html, /reviewModelForm|href="\/xieshu\/agents\/"/);
  for (const asset of ['container-config.js', 'container-config.css', 'shell.css']) {
    assert.equal((await fetch(page + asset)).status, 200);
  }
  assert.equal((await fetch(page + 'api/review-models')).status, 404);
  assert.equal((await fetch(page + 'api/agents/profiles')).status, 404);
  assert.equal((await fetch(page + 'api/config/global')).status, 403);
  assert.equal((await fetch(page + 'api/service', {headers: {Origin: 'http://example.invalid'}})).status, 403);
  assert.equal((await fetch(page + 'api/events', {headers: {Origin: 'http://example.invalid'}})).status, 403);

  const project = await (await fetch(page + 'api/config/project?repository=' + repository)).json();
  assert.equal(project.authorityPhase, 'retired');
  assert.equal(project.writable, true);
  assert.deepEqual(project.containers.map(row => row.containerId), [containerId]);
  const query = new URLSearchParams({repository, containerId});
  const containerRoute = page + 'api/config/container';
  async function patch(headers) {
    const response = await fetch(containerRoute, {
      method: 'POST',
      headers: {'content-type': 'application/json', ...headers},
      body: JSON.stringify({repository, containerId, expectedRevision: 0, operationKey: 'host-write',
        set: {'review.dispatchEnabled': false}}),
    });
    return {status: response.status, body: await response.json()};
  }
  assert.equal((await patch()).status, 403);
  assert.equal((await patch({Origin: 'http://example.invalid'})).status, 403);
  const request = globalThis.fetch;
  const invalid = t.mock.method(globalThis, 'fetch', (url, options) =>
    url === control.url + '/v1/config/container' && options.method === 'POST'
      ? new Response('{"private":' + options.headers.authorization)
      : request(url, options));
  const malformed = await patch({Origin: origin});
  invalid.mock.restore();
  assert.equal(malformed.status, 502);
  assert.equal(malformed.body.code, 'bad-response');
  assert.doesNotMatch(JSON.stringify(malformed.body), /private|Bearer/);
  const cursor = store.readChanges().watermark;
  const stream = await fetch(page + 'api/events', {
    headers: {'last-event-id': String(cursor)}, signal: AbortSignal.timeout(5000),
  });
  assert.equal(stream.status, 200);
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  const write = await patch({Origin: origin});
  assert.equal(write.status, 200);
  assert.equal(write.body.revision, 1);
  assert.equal(write.body.effective.review.dispatchEnabled, false);
  const readBack = await (await fetch(containerRoute + '?' + query)).json();
  assert.equal(readBack.overrides.review.dispatchEnabled, false);
  let frames = '';
  while (!frames.includes('\n\n')) frames += (await reader.read()).value;
  assert.match(frames, /event: change/);
  assert.match(frames, /"entityKind":"container-config"/);
  assert.match(frames, /"repository":"owner\/config-fixture"/);

  await fiber.dispose();
  // Disposing the plugin releases a waiting stream reader without waiting for the control end.
  await reader.read().catch(() => {});
  assert.equal((await fetch(page)).status, 404);
  await ctx.plugin(containerConfig, options);
  assert.equal((await fetch(page)).status, 200);
  assert.equal((await (await fetch(containerRoute + '?' + query)).json()).revision, 1);

  const lastEventId = /id: (\d+)/.exec(frames)[1];
  const resume = {headers: {'last-event-id': lastEventId}, signal: AbortSignal.timeout(5000)};
  const port = Number(new URL(control.url).port);
  await control.close();
  const offline = await fetch(page + 'api/events', resume);
  assert.equal(offline.status, 200);
  assert.match(offline.headers.get('content-type'), /^text\/event-stream/);
  assert.match(await offline.text(), /^retry: \d+\n\n$/);
  const {projectId} = store.projectIdentity(repository);
  store.putContainerConfigOverride(projectId, containerId, {set: {'review.dispatchEnabled': true}}, {expectedRevision: 1});
  store.pruneChanges(0);
  control = await startControl(port);

  const reopened = await fetch(page + 'api/events', resume);
  const reconnected = reopened.body.pipeThrough(new TextDecoderStream()).getReader();
  async function readFrame() {
    let frame = '';
    while (!frame.includes('\n\n')) {
      const {done, value} = await reconnected.read();
      assert.equal(done, false);
      frame += value;
    }
    return frame;
  }
  const snapshot = await readFrame();
  assert.match(snapshot, /event: snapshot/);
  assert.match(snapshot, /"revision":2/);
  store.putContainerConfigOverride(projectId, containerId, {set: {'review.dispatchEnabled': false}}, {expectedRevision: 2});
  const change = await readFrame();
  assert.match(change, /event: change/);
  assert.match(change, /"revision":3/);
  await reconnected.cancel();
});

test('a delayed save preserves a newer edit and submits it against the confirmed revision', async () => {
  class Element extends EventTarget {
    children = [];
    disabled = false;
    value = '';
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    add(child) { this.append(child); }
    setAttribute() {}
  }
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, new Element());
      return elements.get(id);
    },
    createElement: () => new Element(),
  };
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  const requests = [];
  const result = runInNewContext(script + `
    const view = {
      writable: true, revision: 0, overrides: {}, effective: { review: { dispatchEnabled: true } },
      fields: [{ path: 'review.dispatchEnabled', label: '派审', kind: 'boolean', group: 'orchestration', scopes: ['container'], editable: true }],
    };
    renderPanel('container-orchestration', 'container', '容器覆盖', 'orchestration', view, '', {});
    byId('container-orchestration');
  `, {
    document,
    URLSearchParams,
    Option: class {},
    EventSource: class extends EventTarget {},
    crypto: { randomUUID },
    fetch: (_url, request) => new Promise(resolve => {
      if (request) requests.push({body: JSON.parse(request.body), resolve});
    }),
  });
  const form = result.children[1];
  const select = form.children[0].children[1];
  const button = form.children[1].children[0];
  button.form = form;
  const edit = value => {
    select.value = value;
    form.dispatchEvent(new Event('change'));
  };
  const submit = () => form.dispatchEvent(new Event('submit', {cancelable: true}));
  const confirm = (request, value, revision) => request.resolve({
    ok: true,
    json: async () => ({revision, overrides: {review: {dispatchEnabled: value}}}),
  });

  edit('false');
  submit();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].body.set['review.dispatchEnabled'], false);
  edit('true');
  confirm(requests[0], false, 1);
  await new Promise(setImmediate);
  assert.equal(result.children[1], form);
  assert.equal(select.value, 'true');
  assert.equal(button.disabled, false);
  assert.match(elements.get('notice').textContent, /仍有未提交/);

  submit();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].body.expectedRevision, 1);
  assert.equal(requests[1].body.set['review.dispatchEnabled'], true);
  confirm(requests[1], true, 2);
  await new Promise(setImmediate);
  assert.match(elements.get('notice').textContent, /^配置已保存/);
});

test('repository configuration changes refresh a mixed-case repository selection', async () => {
  const picker = {value: 'Acme/Repo'};
  const node = {replaceChildren() {}, addEventListener() {}};
  const requests = [];
  const callbacks = [];
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  const events = runInNewContext(script + '\nevents;', {
    document: {getElementById: id => id === 'repository' ? {...node, ...picker} : node},
    URLSearchParams,
    EventSource: class extends EventTarget {},
    fetch: url => {
      requests.push(url);
      return new Promise(() => {});
    },
    clearTimeout() {},
    setTimeout: callback => callbacks.push(callback),
  });
  assert.deepEqual([...requests].sort(), ['./api/config/global', './api/service']);
  events.dispatchEvent(new MessageEvent('change', {data: JSON.stringify({
    entityKind: 'project-config', repository: 'acme/other',
  })}));
  assert.equal(callbacks.length, 0);
  for (const entityKind of ['project-config', 'container-config']) {
    events.dispatchEvent(new MessageEvent('change', {data: JSON.stringify({
      entityKind, repository: 'acme/repo',
    })}));
    assert.equal(callbacks.length, 1);
    callbacks.shift()();
  }
  assert.equal(requests.filter(url => url === './api/service').length, 3);
});

test('review round limit control saves a number and supports inheritance', async () => {
  class Element extends EventTarget {
    children = [];
    value = '';
    append(...children) { this.children.push(...children); }
    add(child) { this.append(child); }
    setAttribute() {}
  }
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  const result = runInNewContext(script.slice(0, script.lastIndexOf('void load();')) + `
    const form = document.createElement('form');
    const view = {writable: true, overrides: {review: {maxReviewRounds: 7}},
      effective: {review: {maxReviewRounds: 7}}, source: {'review.maxReviewRounds': 'container'}};
    const control = field({path: 'review.maxReviewRounds', label: '审查停损轮次上限', kind: 'integer', min: 1, max: 20}, view, form);
    ({form, control});
  `, {
    document: {getElementById: () => new Element(), createElement: () => new Element()},
    URLSearchParams,
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    EventSource: class extends EventTarget {},
  });
  const select = result.form.children[0].children[1];
  assert.equal(select.children.length, 21);
  assert.equal(select.value, '7');
  select.value = '20';
  assert.equal(result.control.read(), 20);
  select.value = '';
  assert.equal(result.control.read(), undefined);
});
