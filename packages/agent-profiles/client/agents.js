const scope = document.querySelector('#scope');
const reload = document.querySelector('#reload');
const status = document.querySelector('#status');
const grid = document.querySelector('#profiles');
const template = document.querySelector('#profile-card');
const pending = new Map();
let view;

const sources = {
  thread: '本单配置',
  repository: '仓库角色配置',
  global: '全局角色配置',
  'repository-default': '仓库默认',
  'global-default': '全局默认',
  env: '宿主环境',
  'builtin-default': '内置默认',
};

function option(value, label, title = '') {
  const item = new Option(label, value);
  item.title = title;
  return item;
}

function feedback(element, message, error = false) {
  element.textContent = message;
  element.hidden = !message;
  element.dataset.error = String(error);
}

async function api(route, { query, signal, payload } = {}) {
  const url = './api/' + route + (query ? '?' + new URLSearchParams(query) : '');
  const response = await fetch(url, {
    signal,
    ...(payload && {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }),
  });
  const body = await response.json();
  if (!response.ok || body.code === 'bad-response') {
    throw Object.assign(new Error(body.error ?? '控制端请求失败'), { status: response.ok ? 502 : response.status });
  }
  return body;
}

function modelCatalog(current, agent, descriptor, refresh) {
  const role = descriptor.supportsChatEfforts ? null : descriptor.id;
  const key = role ? agent + ':' + role : agent;
  if (refresh || !current.models.has(key)) {
    const request = api('agents/models', {
      query: { ...current.query, agent, ...(role && { role }), ...(refresh && { refresh: '1' }) }, signal: current.signal,
    }).catch(error => {
      if (current.models.get(key) === request) current.models.delete(key);
      throw error;
    });
    current.models.set(key, request);
  }
  return current.models.get(key);
}

function createCard(current, entry, agents) {
  const form = template.content.firstElementChild.cloneNode(true);
  const { role, descriptor } = entry;
  const field = selector => form.querySelector(selector);
  const agent = field('[name="agent"]');
  const model = field('[name="model"]');
  const effort = field('[name="effort"]');
  const customField = field('.custom');
  const customModel = field('[name="customModel"]');
  const refresh = field('.refresh-models');
  const reset = field('.reset');
  const save = field('[type="submit"]');
  const source = field('.source');
  const modelStatus = field('.model-status');
  const result = field('.result');

  form.dataset.role = role;
  field('h2').textContent = descriptor.name;
  field('.description').textContent = descriptor.description;
  if (descriptor.constraint) {
    field('.constraint').textContent = descriptor.constraint;
    field('.constraint').hidden = false;
  }
  agent.replaceChildren(...agents.filter(row => descriptor.allowedAgents.includes(row.id)).map(row => {
    const state = row.installed === true ? '已安装' : row.installed === false ? '未安装' : '安装状态未知';
    return option(row.id, row.label + ' · ' + state);
  }));

  let value;
  let initial;
  let manuallyEntered = false;
  let models = [];
  let loading = false;
  let busy = false;
  let requestId = 0;

  function syncFields() {
    agent.disabled = model.disabled = save.disabled = busy;
    refresh.disabled = busy || loading;
    reset.disabled = busy || !entry.override;
    const match = models.find(row => row.id === value.model);
    const custom = manuallyEntered || Boolean(value.model && !match);
    customField.hidden = !custom;
    customModel.disabled = busy || !custom;
    customModel.required = custom;
    if (customModel.value !== value.model) customModel.value = value.model;
    model.value = custom ? 'custom' : value.model ? 'model:' + value.model : '';

    const choices = match ? [...match.efforts, ...(descriptor.supportsChatEfforts ? match.chatEfforts : [])] : [];
    const savedEffort = value.model && entry.effective.model === value.model && entry.effective.agent === value.agent
      ? entry.effective.effort : null;
    const retainedEffort = value.effort || savedEffort;
    effort.replaceChildren(option('', '跟随模型默认'), ...choices.map(item => option(item.value, item.label, item.description)));
    if (retainedEffort && !choices.some(item => item.value === retainedEffort)) {
      effort.append(option(retainedEffort, retainedEffort + '（已保存）'));
    }
    effort.value = value.effort;
    effort.disabled = busy || (!choices.length && !savedEffort);
  }

  async function loadModels(force = false) {
    const ticket = ++requestId;
    loading = true;
    syncFields();
    modelStatus.hidden = false;
    modelStatus.textContent = '正在读取模型目录…';
    try {
      const catalog = await modelCatalog(current, value.agent, descriptor, force);
      if (ticket !== requestId || view !== current) return;
      models = catalog.models;
      model.replaceChildren(option('', '跟随默认'), ...models.map(row =>
        option('model:' + row.id, row.label + (row.isDefault ? '（默认）' : ''), row.description)), option('custom', '自定义模型 ID…'));
      modelStatus.hidden = models.length > 0;
      modelStatus.textContent = models.length ? '' : '暂无实时目录，可输入自定义模型 ID。';
    } catch (error) {
      if (ticket !== requestId || view !== current) return;
      modelStatus.textContent = error.message;
    } finally {
      if (ticket === requestId && view === current) {
        loading = false;
        syncFields();
      }
    }
  }

  function update(next, discard = false) {
    const dirty = value && Object.keys(initial).some(key => value[key] !== initial[key]);
    entry = next;
    const { agent: type, model: id, effort: level, source: origin } = entry.effective;
    source.textContent = (sources[origin] ?? origin) + (entry.sameAsInherited ? '（与继承值相同）' : '');
    source.dataset.override = String(Boolean(entry.override));
    initial = { agent: type, model: id ?? '', effort: level ?? '' };
    if (!dirty || discard) {
      const changedAgent = value?.agent !== type;
      value = { ...initial };
      agent.value = type;
      manuallyEntered = false;
      if (changedAgent) {
        models = [];
        model.replaceChildren(option('', '跟随默认'), option('custom', '自定义模型 ID…'));
        void loadModels();
      }
    }
    syncFields();
  }

  agent.addEventListener('change', () => {
    value = { agent: agent.value, model: '', effort: '' };
    models = [];
    manuallyEntered = false;
    model.replaceChildren(option('', '跟随默认'), option('custom', '自定义模型 ID…'));
    void loadModels();
  });
  model.addEventListener('change', () => {
    manuallyEntered = model.value === 'custom';
    value.model = model.value.startsWith('model:') ? model.value.slice('model:'.length) : '';
    value.effort = '';
    syncFields();
    if (manuallyEntered) customModel.focus();
  });
  customModel.addEventListener('input', () => {
    value.model = customModel.value;
    value.effort = '';
    syncFields();
  });
  effort.addEventListener('change', () => { value.effort = effort.value; });
  refresh.addEventListener('click', () => loadModels(true));

  async function submit(restore) {
    if (busy) return;
    if (globalThis.workbench && !confirm((restore ? '恢复继承' : '保存配置') + ' · ' + (current.query.repository || '平台全局') + ' · ' + role + '？')) return;
    busy = true;
    syncFields();
    const payload = { scope: current.scope, ...current.query, role,
      ...(restore ? { reset: true } : { ...value, model: value.model.trim() }) };
    const key = JSON.stringify(payload);
    const operationKey = pending.get(key) ?? crypto.randomUUID();
    pending.set(key, operationKey);
    feedback(result, '正在提交…');
    try {
      const receipt = await api('agents/profiles', { payload: { ...payload, operationKey } });
      pending.delete(key);
      const active = view;
      if (active.scope !== payload.scope) return;
      if (active === current) {
        update({ ...entry, ...receipt }, true);
        feedback(result, restore ? '已恢复继承。' : '已保存配置。');
      }
      if (active.cards.size) await readProfiles(active);
      else await loadScope(active.query.repository);
    } catch (error) {
      const unknown = error.status === undefined || error.status >= 500;
      if (!unknown) pending.delete(key);
      feedback(result, unknown ? error.message + '。待核对操作键 ' + operationKey : error.message, true);
    } finally {
      busy = false;
      syncFields();
    }
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    void submit(false);
  });
  reset.addEventListener('click', () => submit(true));
  update(entry);
  return { form, update };
}

async function readProfiles(current, agents) {
  const ticket = ++current.readId;
  try {
    const data = await api('agents/profiles', { query: current.query, signal: current.signal });
    if (view !== current || ticket !== current.readId) return;
    current.scope = data.scope;
    if (agents) {
      for (const entry of data.profiles) current.cards.set(entry.role, createCard(current, entry, agents));
      grid.replaceChildren(...[...current.cards.values()].map(card => card.form));
    } else {
      for (const entry of data.profiles) current.cards.get(entry.role)?.update(entry);
    }
    feedback(status, '');
  } catch (error) {
    if (view === current && ticket === current.readId) feedback(status, error.message, true);
  }
}

async function loadScope(repository = scope.value) {
  view?.controller.abort();
  const controller = new AbortController();
  const current = view = {
    controller, signal: controller.signal, query: repository ? { repository } : {},
    scope: repository ? 'repository:' + repository.toLowerCase() : 'global',
    cards: new Map(), models: new Map(), readId: 0,
  };
  grid.replaceChildren();
  feedback(status, '正在读取 Agent 配置…');
  try {
    const catalog = await api('agents/catalog', { query: current.query, signal: current.signal });
    if (view === current) await readProfiles(current, catalog.agents);
  } catch (error) {
    if (view === current) feedback(status, error.message, true);
  }
}

async function loadService() {
  reload.disabled = true;
  try {
    const { repositories } = await api('service');
    const selected = globalThis.workbench?.selected() || scope.value;
    scope.replaceChildren(option('', '全局默认'), ...repositories.map(repo => option(repo, repo)));
    if (selected && !repositories.includes(selected)) {
      view?.controller.abort();
      scope.append(option(selected, selected + '（未授权）'));
      scope.value = selected;
      scope.disabled = false;
      grid.replaceChildren();
      return feedback(status,'该项目未授权，请切换配置范围。',true);
    }
    scope.value = selected;
    scope.disabled = false;
    await loadScope();
  } catch (error) {
    feedback(status, error.message, true);
  } finally {
    reload.disabled = false;
  }
}

scope.addEventListener('change', () => { globalThis.workbench?.select(scope.value); return loadScope(); });
reload.addEventListener('click', loadService);
void loadService();
