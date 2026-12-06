import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { agentRoleDescriptor, resolveAgentProfile } from '../src/platform/contracts/agent-profiles.mjs';

const script = await readFile(new URL('../packages/agent-profiles/client/agents.js', import.meta.url), 'utf8');
const repository = 'Acme/Example';
const modelId = 'custom-model';
const json = value => ({ok: true, json: async () => structuredClone(value)});

function element() {
  const listeners = new Map();
  return {
    children: [], value: '', dataset: {},
    replaceChildren(...children) { this.children = children; },
    append(child) { this.children.push(child); },
    addEventListener(name, listener) { listeners.set(name, listener); },
    dispatch(name) { return listeners.get(name)({preventDefault: () => {}}); },
  };
}

function card() {
  const fields = new Map(['h2', '.description', '.constraint', '[name="agent"]', '[name="model"]',
    '[name="effort"]', '[name="customModel"]', '.custom', '.refresh-models', '.reset',
    '[type="submit"]', '.source', '.model-status', '.result'].map(selector => [selector, element()]));
  return {...element(), querySelector: selector => fields.get(selector)};
}

function mount({models, holdSave, role = 'review', profileScope, effort = 'high'} = {}) {
  const scope = element();
  const grid = element();
  const template = {content: {firstElementChild: {cloneNode: card}}};
  const nodes = new Map([['#scope', scope], ['#reload', element()], ['#status', element()],
    ['#profiles', grid], ['#profile-card', template]]);
  const descriptor = agentRoleDescriptor(role);
  const key = 'repository:' + repository.toLowerCase();
  const stored = {agent: 'codex', model: modelId, effort, role, scope: profileScope ?? key};
  const records = new Map([[stored.scope, stored]]);
  const requestedRoles = [];
  const writes = [];
  const profileReads = [];
  const row = scope => {
    const override = records.get(scope) ?? null;
    const effective = resolveAgentProfile({role, repository: scope === 'global' ? null : repository, records: records.values()});
    return {role, override, effective};
  };
  async function fetch(route, options) {
    const url = new URL(route, 'http://127.0.0.1/');
    const repo = url.searchParams.get('repository');
    const scope = repo ? 'repository:' + repo.toLowerCase() : 'global';
    switch (url.pathname) {
      case '/api/service': return json({repositories: [repository]});
      case '/api/agents/catalog': return json({agents: [{id: 'claude', label: 'Claude'}, {id: 'codex', label: 'Codex'}]});
      case '/api/agents/models':
        requestedRoles.push(url.searchParams.get('role'));
        return json({source: models?.length ? 'orca' : 'unavailable', models: models ?? []});
      case '/api/agents/profiles': {
        if (options?.method !== 'POST') {
          profileReads.push(scope);
          return json({scope, profiles: [{descriptor, ...row(scope)}]});
        }
        const body = JSON.parse(options.body);
        writes.push(body);
        await holdSave;
        const {scope: target, agent, model, effort} = body;
        records.set(target, {scope: target, role, agent, model, effort: effort || null});
        return json({scope: target, ...row(target)});
      }
      default: assert.fail('Unexpected request ' + url.pathname);
    }
  }
  runInNewContext(script, {
    document: {querySelector: selector => nodes.get(selector)},
    Option: class { constructor(label, value) { Object.assign(this, {label, value}); } },
    AbortController, URLSearchParams, fetch, crypto: {randomUUID: () => 'fixture-key'},
  });
  return {
    card: () => grid.children[0], writes, profileReads, key, requestedRoles,
    async show(repository) {
      scope.value = repository;
      await scope.dispatch('change');
      await setImmediate();
    },
  };
}

test('a saved effort can be cleared with its model intact when the directory offers no choices', async t => {
  for (const models of [[], [{id: modelId, label: 'No effort options', efforts: [], chatEfforts: []}]]) {
    await t.test(models.length ? 'model has no efforts' : 'catalog is unavailable', async () => {
      const page = mount({models, role: 'observer'});
      await setImmediate();
      await page.show(repository);
      const form = page.card();
      const effort = form.querySelector('[name="effort"]');
      assert.deepEqual(page.requestedRoles, ['observer', 'observer']);
      assert.equal(effort.disabled, false);
      assert.deepEqual(effort.children.map(item => item.value), ['', 'high']);
      assert.equal(effort.value, 'high');

      effort.value = '';
      effort.dispatch('change');
      form.dispatch('submit');
      await setImmediate();
      assert.deepEqual(page.writes.map(({model, effort}) => [model, effort]), [[modelId, '']]);
      assert.equal(effort.disabled, true);
    });
  }
});

test('an inherited effort can be cleared with its model intact while the catalog is unavailable', async () => {
  const page = mount({profileScope: 'global'});
  await setImmediate();
  await page.show(repository);
  const form = page.card();
  const effort = form.querySelector('[name="effort"]');
  assert.equal(form.querySelector('.source').dataset.override, 'false');
  assert.equal(effort.disabled, false);
  assert.deepEqual(effort.children.map(item => item.value), ['', 'high']);
  assert.equal(effort.value, 'high');

  effort.value = '';
  effort.dispatch('change');
  form.dispatch('submit');
  await setImmediate();
  assert.deepEqual(page.writes.map(({scope, model, effort}) => [scope, model, effort]), [[page.key, modelId, '']]);
  assert.equal(form.querySelector('[name="customModel"]').value, modelId);
  assert.equal(effort.disabled, true);
});

test('a historical observer effort removed by profile resolution stays out of the catalog choices', async () => {
  const page = mount({role: 'observer', effort: 'turbo'});
  await setImmediate();
  await page.show(repository);
  const form = page.card();
  const effort = form.querySelector('[name="effort"]');
  assert.equal(form.querySelector('.source').dataset.override, 'true');
  assert.equal(form.querySelector('[name="customModel"]').value, modelId);
  assert.deepEqual(effort.children.map(item => item.value), ['']);
  assert.equal(effort.value, '');
  assert.equal(effort.disabled, true);
});

test('a completed save refreshes a re-opened view of the same repository', async () => {
  const save = Promise.withResolvers();
  const page = mount({models: [{id: modelId, label: 'Model', efforts: [{value: 'high', label: 'High'}], chatEfforts: []}],
    holdSave: save.promise});
  await setImmediate();
  await page.show(repository);
  const original = page.card();
  const effort = original.querySelector('[name="effort"]');
  effort.value = '';
  effort.dispatch('change');
  original.dispatch('submit');
  assert.equal(page.writes.length, 1);

  await page.show('');
  await page.show(repository);
  const reOpened = page.card();
  assert.notEqual(reOpened, original);
  assert.equal(reOpened.querySelector('[name="effort"]').value, 'high');
  const readsBeforeSave = page.profileReads.length;
  save.resolve();
  await setImmediate();
  assert.deepEqual(page.profileReads.slice(readsBeforeSave), [page.key]);
  assert.equal(page.card().querySelector('[name="effort"]').value, '');
});
