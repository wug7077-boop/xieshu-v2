import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { createDaemonProxy } from '@xieshu-v2/daemon-client';
import { CONTAINER_CONFIG_REGISTRY } from '../src/platform/contracts/container-config.mjs';
import {
  GLOBAL_CONFIG_PATHS, PROJECT_CONFIG_PATHS, globalConfigFields,
} from '../src/platform/contracts/platform-settings.mjs';

function createDomFixture() {
  class Option {
    constructor(text, value) {
      this.text = text;
      this.value = value;
    }
  }
  class Element extends EventTarget {
    constructor(tag = '') {
      super();
      this.tag = tag;
      this.children = [];
      this.value = '';
      this.disabled = false;
      this.hidden = false;
    }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) {
      this.children = nodes;
      if (nodes.length && nodes[0] instanceof Option && !nodes.some(node => node.value === this.value)) {
        this.value = nodes[0].value;
      }
    }
    add(node) { this.append(node); }
    setAttribute(key, value) { this[key] = value; }
  }
  const nodes = new Map();
  const document = {
    createElement: tag => new Element(tag),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
  };
  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  };
  return {document, nodes, Option, flush};
}

for (const multiple of [false, true]) {
  test(`配置回执无法核实时保留原操作键和${multiple ? '多个' : '单个'}表单修改`, async t => {
    const {document, nodes, Option, flush} = createDomFixture();
    const home = await mkdtemp(join(tmpdir(), 'config-proxy-'));
    t.after(() => rm(home, {recursive: true, force: true}));
    const credentialFile = join(home, 'credential.json');
    const origin = 'http://127.0.0.1:4328';
    await writeFile(credentialFile, JSON.stringify({api: 'http://127.0.0.1:4330', token: 'fixture'}));
    const proxy = createDaemonProxy({origin, credentialFile, routes: [['POST', 'config/project']]});
    const writes = [];
    let upstream;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      writes.push(JSON.parse(options.body));
      return upstream;
    });
    const view = {writable: true, revision: 1, overrides: {}, fields: [
      {path: 'a', label: '编排', kind: 'boolean', group: 'orchestration'},
      {path: 'b', label: '护栏', kind: 'boolean', group: 'guards'},
    ]};
    let request;
    let sequence = 0;
    const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
    runInNewContext(script, {
      document, URLSearchParams, Option, EventSource: class extends EventTarget {},
      crypto: {randomUUID: () => 'key-' + ++sequence},
      fetch(url, options) {
        if (!options) return Response.json(url.endsWith('/service') ? {repositories: ['local/mock']} : view);
        request = proxy({route: url.slice('./api/'.length), method: options.method, origin,
          readJson: () => JSON.parse(options.body)});
        return request.then(({status, body}) => Response.json(body, {status}));
      },
    });
    await flush();
    const edit = name => {
      const form = nodes.get('project-' + name).children[1];
      const select = form.children[0].children[1];
      const button = form.children[1].children[0];
      button.form = form;
      select.value = 'false';
      form.dispatchEvent(new Event('change'));
      return {form, select, button};
    };
    const {form, button, select} = edit('orchestration');
    const other = multiple && edit('guards');
    async function submit(response) {
      upstream = response;
      form.dispatchEvent(new Event('submit'));
      await request;
      await flush();
    }
    const notice = nodes.get('notice');
    for (const response of [
      new Response('{"invalid":'), new Response(''), Response.json(null), Response.json({}),
      Response.json({code: 'bad-response', error: '回执不可用'}), Response.json({revision: 2, overrides: []}),
      Response.json({error: '超时', code: 'control-end-timeout'}, {status: 503}),
    ]) {
      await submit(response);
      assert.doesNotMatch(notice.textContent, /已保存/);
      assert.equal(nodes.get('project-orchestration').children[1], form);
      assert.equal(button.disabled, false);
      assert.equal(select.value, 'false');
      if (other) {
        assert.equal(nodes.get('project-guards').children[1], other.form);
        assert.equal(other.select.value, 'false');
      }
      assert.deepEqual(writes.at(-1), writes[0]);
    }
    await submit(Response.json({error: '拒绝'}, {status: 409}));
    assert.equal(notice.textContent, '拒绝');
    assert.deepEqual(writes.at(-1), writes[0]);
    await submit(Response.json({revision: 2, overrides: {a: false}}));
    assert.notEqual(writes.at(-1).operationKey, writes[0].operationKey);
    assert.match(notice.textContent, multiple ? /仍有未提交/ : /^配置已保存/);
    assert.equal(button.disabled, true);
  });
}

test('AC2: 平台偏好只读展示多端并行，全局表单仅渲染 1 个可编辑字段且不覆盖旧入口记录', async () => {
  const {document, nodes, Option} = createDomFixture();
  const writes = [];
  const global = {
    writable: true,
    revision: 1,
    overrides: {interaction: {operatorChannel: 'main-agent'}},
    effective: {orca: {worktreeDisplayName: true}, interaction: {operatorChannel: 'parallel'}},
    fields: globalConfigFields(),
  };
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  runInNewContext(script, {
    document, URLSearchParams, Option, EventSource: class extends EventTarget {},
    crypto: {randomUUID: () => 'save'},
    fetch: async (url, options) => {
      if (options) writes.push(JSON.parse(options.body));
      return {ok: true, json: async () => url.endsWith('/service') ? {repositories: []} : global};
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  const [, policy, form] = nodes.get('global-preferences').children;
  assert.match(policy.textContent, /操作员交互入口：多端并行（工作台 \+ 主会话）/);
  assert.equal(form.children.length, 2);
  const select = form.children[0].children[1];
  assert.equal(select['aria-label'], '设置 Orca 工作树显示名');
  select.value = 'false';
  form.children[1].children[0].form = form;
  form.dispatchEvent(new Event('change'));
  form.dispatchEvent(new Event('submit'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, [{expectedRevision: 1, operationKey: 'save', set: {'orca.worktreeDisplayName': false}, unset: []}]);
});

test('AC5: container-config 客户端脚本不含任何配置路径字面量与 length: 20 硬编码', async () => {
  const clientDir = new URL('../packages/container-config/client/', import.meta.url);
  const files = (await readdir(clientDir)).filter(name => name.endsWith('.js'));
  assert.ok(files.length > 0);
  const allPaths = new Set([
    ...GLOBAL_CONFIG_PATHS,
    ...PROJECT_CONFIG_PATHS,
    ...Object.values(CONTAINER_CONFIG_REGISTRY).flatMap(contract => contract.fields),
  ]);
  assert.ok(allPaths.has('guardFloor'));
  assert.ok(allPaths.has('review.maxReviewRounds'));
  for (const name of files) {
    const content = await readFile(new URL(name, clientDir), 'utf8');
    for (const path of allPaths) {
      assert.equal(content.includes(path), false, `${name} must not hardcode config path "${path}"`);
    }
    assert.doesNotMatch(content, /length\s*:\s*20\b/, `${name} must not hardcode length: 20`);
  }
});

test('AC6: 客户端按虚构字段说明通用渲染 integer/boolean/floor-json 并以说明 path 为保存键', async () => {
  const {document, nodes, Option, flush} = createDomFixture();
  const writes = [];
  let uuidSeq = 0;
  const fictionalFields = [
    {path: 'alpha.limit', label: '虚构次数上限', kind: 'integer', min: 2, max: 5, group: 'orchestration', scopes: ['container'], editable: true},
    {path: 'beta.toggle', label: '虚构布尔开关', kind: 'boolean', group: 'orchestration', scopes: ['container'], editable: true},
    {path: 'gammaFloor', label: '虚构 Floor 覆盖', kind: 'floor-json', group: 'guards', scopes: ['container'], editable: true},
  ];
  const containerView = {
    authorityPhase: 'retired',
    writable: true,
    revision: 3,
    businessType: 'single-pr',
    mandatoryNodes: ['path-policy'],
    effectivePathFloor: null,
    overrides: {beta: {toggle: true}},
    effective: {alpha: {limit: 3}, beta: {toggle: true}, gammaFloor: {deny: ['a/']}},
    source: {'alpha.limit': 'default', 'beta.toggle': 'container', gammaFloor: 'platform/project'},
    fields: fictionalFields,
  };
  const projectView = {
    authorityPhase: 'retired',
    writable: true,
    revision: 0,
    containers: [{containerId: 'c1', businessType: 'single-pr', name: '主容器'}],
    overrides: {},
    effective: {},
    source: {},
    fields: [],
  };
  const globalView = {
    authorityPhase: 'retired',
    writable: true,
    revision: 0,
    overrides: {},
    effective: {},
    source: {},
    fields: [],
  };
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  runInNewContext(script, {
    document, URLSearchParams, Option, EventSource: class extends EventTarget {},
    crypto: {randomUUID: () => 'op-' + (++uuidSeq)},
    fetch: async (url, options) => {
      if (options) {
        const body = JSON.parse(options.body);
        writes.push({url, body});
        return {ok: true, json: async () => ({revision: containerView.revision + writes.length, overrides: containerView.overrides})};
      }
      if (url.endsWith('/service')) return {ok: true, json: async () => ({repositories: ['acme/demo']})};
      if (url.includes('config/global')) return {ok: true, json: async () => globalView};
      if (url.includes('config/project')) return {ok: true, json: async () => projectView};
      return {ok: true, json: async () => containerView};
    },
  });
  await flush();

  const orchForm = nodes.get('container-orchestration').children[1];
  const [intRow, boolRow, orchFooter] = orchForm.children;
  const intSelect = intRow.children[1];
  assert.equal(intSelect.tag, 'select');
  assert.deepEqual(intSelect.children.map(option => [option.value, option.text]), [
    ['', '继承'], ['2', '2'], ['3', '3'], ['4', '4'], ['5', '5'],
  ]);
  const boolSelect = boolRow.children[1];
  assert.equal(boolSelect.tag, 'select');
  assert.deepEqual(boolSelect.children.map(option => [option.value, option.text]), [
    ['', '继承'], ['true', '开启'], ['false', '关闭'],
  ]);
  assert.equal(boolSelect.value, 'true');

  const guardForm = nodes.get('container-guards').children[1];
  const [floorRow, guardFooter] = guardForm.children;
  const [floorLabel, floorSelect, floorTextarea] = floorRow.children;
  assert.equal(floorLabel.textContent, '虚构 Floor 覆盖');
  assert.equal(floorSelect.tag, 'select');
  assert.equal(floorTextarea.tag, 'textarea');
  assert.equal(floorTextarea.hidden, true);

  // 保存编排表单：设置 alpha.limit=4，unset beta.toggle
  intSelect.value = '4';
  boolSelect.value = '';
  orchFooter.children[0].form = orchForm;
  orchForm.dispatchEvent(new Event('change'));
  orchForm.dispatchEvent(new Event('submit'));
  await flush();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body.set, {'alpha.limit': 4});
  assert.deepEqual(writes[0].body.unset, ['beta.toggle']);

  // 保存护栏表单：设置 floor-json 字段 gammaFloor
  const guardFormAfterReload = nodes.get('container-guards').children[1];
  const [reloadedFloorRow, reloadedGuardFooter] = guardFormAfterReload.children;
  const [, reloadedSelect, reloadedTextarea] = reloadedFloorRow.children;
  reloadedSelect.value = 'override';
  reloadedSelect.dispatchEvent(new Event('change'));
  assert.equal(reloadedTextarea.hidden, false);
  reloadedTextarea.value = '{"deny":["secret/"]}';
  reloadedGuardFooter.children[0].form = guardFormAfterReload;
  guardFormAfterReload.dispatchEvent(new Event('input'));
  guardFormAfterReload.dispatchEvent(new Event('submit'));
  await flush();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].body.set, {gammaFloor: {deny: ['secret/']}});
  assert.deepEqual(writes[1].body.unset, []);
});

test('AC8: 4330 视图缺少 fields 时显示明确降级提示且不抛异常', async () => {
  const {document, nodes, Option, flush} = createDomFixture();
  const legacyGlobal = {authorityPhase: 'retired', writable: true, revision: 1, overrides: {}, effective: {orca: {worktreeDisplayName: true}}};
  const legacyProject = {
    authorityPhase: 'retired', writable: true, revision: 1,
    containers: [{containerId: 'single-pr-default', businessType: 'single-pr', name: 'default'}],
    overrides: {}, effective: {clarification: {enabled: false}},
  };
  const legacyContainer = {
    authorityPhase: 'retired', writable: true, revision: 1,
    businessType: 'single-pr', mandatoryNodes: ['path-policy'], effectivePathFloor: null,
    overrides: {}, effective: {review: {dispatchEnabled: true}},
  };
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => runInNewContext(script, {
    document, URLSearchParams, Option, EventSource: class extends EventTarget {},
    crypto: {randomUUID: () => 'unused'},
    fetch: async url => {
      if (url.endsWith('/service')) return {ok: true, json: async () => ({repositories: ['acme/demo']})};
      if (url.includes('config/global')) return {ok: true, json: async () => legacyGlobal};
      if (url.includes('config/project')) return {ok: true, json: async () => legacyProject};
      return {ok: true, json: async () => legacyContainer};
    },
  }));
  await flush();

  assert.equal(nodes.get('notice').hidden, false);
  assert.match(nodes.get('notice').textContent, /未返回.*字段说明.*降级/);
  for (const panelId of [
    'container-orchestration', 'project-orchestration', 'container-guards',
    'project-guards', 'project-clarification', 'global-preferences',
  ]) {
    const [, message] = nodes.get(panelId).children;
    assert.ok(message, `${panelId} should render a degradation message`);
    assert.match(message.textContent, /未返回字段说明.*降级/);
    assert.equal(nodes.get(panelId).children.some(child => child.tag === 'form'), false, `${panelId} should not render a form`);
  }
  const floorList = nodes.get('floor').children[0];
  assert.equal(floorList.tag, 'dl');
});
