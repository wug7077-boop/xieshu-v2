import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('平台偏好只读展示多端并行，保存其他设置不覆盖旧入口记录', async () => {
  class Element extends EventTarget {
    children = [];
    value = '';
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    add(node) { this.append(node); }
    setAttribute(key, value) { this[key] = value; }
  }
  const nodes = new Map();
  const document = {
    createElement: () => new Element(),
    getElementById(id) {
      if (!nodes.has(id)) nodes.set(id, new Element());
      return nodes.get(id);
    },
  };
  const writes = [];
  const global = {writable: true, revision: 1, overrides: {interaction: {operatorChannel: 'main-agent'}},
    effective: {orca: {worktreeDisplayName: true}, interaction: {operatorChannel: 'parallel'}}};
  const script = await readFile(new URL('../packages/container-config/client/container-config.js', import.meta.url), 'utf8');
  runInNewContext(script, {document, URLSearchParams, Option: class {}, EventSource: class extends EventTarget {},
    crypto: {randomUUID: () => 'save'}, fetch: async (url, options) => {
      if (options) writes.push(JSON.parse(options.body));
      return {ok: true, json: async () => url.endsWith('/service') ? {repositories: []} : global};
    }});
  await new Promise(resolve => setImmediate(resolve));
  const [, policy, form] = nodes.get('global-preferences').children;
  assert.match(policy.textContent, /多端并行（工作台 \+ 主会话）/);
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
