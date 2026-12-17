const byId = id => document.getElementById(id);
const repository = byId('repository');
const container = byId('container');
const reload = byId('reload');
const status = byId('status');
const notice = byId('notice');

const panels = [
  ['container-orchestration', 'container', '容器覆盖', 'orchestration'],
  ['project-orchestration', 'project', '项目默认', 'orchestration'],
  ['container-guards', 'container', '容器覆盖', 'guards'],
  ['project-guards', 'project', '项目护栏', 'guards'],
  ['project-clarification', 'project', '项目澄清', 'clarification'],
  ['global-preferences', 'global', '平台偏好', 'preferences'],
];
const authority = {
  legacy: '沿用旧版配置', shadow: '配置迁移中', 'cutover-frozen': '切换期间暂停修改', retired: '统一配置已生效',
};
const sourceNames = { explicit: '本层配置', container: '容器覆盖', project: '项目配置', default: '平台默认' };
const dirty = new Map();
const pending = new Map();
let readId = 0;
let saving = false;
let refreshTimer;
const workspace = globalThis.workbench;
const platform = globalThis.location?.pathname?.endsWith('/platform');
if (workspace || platform) {
  for (const [id,scope] of panels) byId(id).closest('section').hidden = (scope === 'global') !== platform;
  byId('floor').closest('section').hidden = platform;
  repository.parentElement.hidden = container.parentElement.hidden = platform;
  const note = element('p',platform ? '全局设置 · 修改后影响继承这些偏好的所有项目。' : '项目默认值可由业务容器覆盖，强制规则始终生效。','wb-note');
  status.before(note);
  const agents = document.querySelector('.agents-note a');
  if (agents && workspace) agents.href = workspace.href('agents');
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

const valueAt = (document, path) => path.split('.').reduce((parent, part) => parent?.[part], document);

function display(value) {
  if (value === true) return '开启';
  if (value === false) return '关闭';
  return value === undefined ? '—' : JSON.stringify(value);
}

async function api(route, options) {
  const response = await fetch('./api/' + route, options);
  const body = await response.json();
  if (!response.ok) throw Object.assign(new Error(body?.error ?? '读取或写入配置失败'), body, { status: response.status });
  return body;
}

function configRoute(scope, target) {
  const query = new URLSearchParams(target);
  return 'config/' + scope + (query.size ? '?' + query : '');
}

function choices(select, items, emptyLabel) {
  const previous = select.value;
  select.replaceChildren(...items.map(([value, label]) => new Option(label, value)));
  if (!items.length) select.add(new Option(emptyLabel, ''));
  if (items.some(([value]) => value === previous)) select.value = previous;
  select.disabled = items.length === 0;
}

function setNotice(text) {
  notice.hidden = !text;
  notice.textContent = text;
}

function displayValue(descriptor, value) {
  const labels = descriptor?.valueLabels;
  if (labels && typeof labels === 'object' && Object.hasOwn(labels, String(value))) {
    return labels[String(value)];
  }
  return display(value);
}

function fieldAppliesToScope(descriptor, scope) {
  return !Array.isArray(descriptor.scopes) || descriptor.scopes.includes(scope);
}

function field(descriptor, view, form) {
  const { path, label: title, kind } = descriptor;
  const value = valueAt(view.overrides, path);
  const effective = valueAt(view.effective, path);
  const source = view.source?.[path];
  const row = element('label', undefined, 'field');
  const label = element('span', title);
  if (kind !== 'floor-json') {
    label.append(element('small', '有效值 ' + displayValue(descriptor, effective) + (source ? ' · ' + (sourceNames[source] ?? source) : '')));
  }
  row.append(label);
  let read;
  if (view.writable) {
    if (kind === 'floor-json') {
      const select = element('select');
      select.setAttribute('aria-label', title);
      select.add(new Option('继承', ''));
      select.add(new Option('自定义', 'override'));
      select.value = value === undefined ? '' : 'override';
      row.append(select);
      const input = element('textarea');
      input.setAttribute('aria-label', title + ' JSON');
      input.placeholder = '{"deny":["path/"]}';
      const initial = value === undefined ? '' : JSON.stringify(value, null, 2);
      input.value = initial;
      input.hidden = !select.value;
      select.addEventListener('change', () => { input.hidden = !select.value; });
      row.append(input);
      read = () => !select.value ? undefined : JSON.parse(input.value);
    } else if (kind === 'integer') {
      const select = element('select');
      select.setAttribute('aria-label', title);
      select.add(new Option('继承', ''));
      const min = Number.isSafeInteger(descriptor.min) ? descriptor.min : 1;
      const max = Number.isSafeInteger(descriptor.max) && descriptor.max >= min ? descriptor.max : min;
      const options = Array.from({ length: max - min + 1 }, (_, index) => min + index);
      for (const option of options) select.add(new Option(display(option), String(option)));
      select.value = value === undefined ? '' : String(value);
      row.append(select);
      read = () => options.find(option => String(option) === select.value);
    } else if (kind === 'boolean') {
      const select = element('select');
      select.setAttribute('aria-label', title);
      select.add(new Option('继承', ''));
      const options = [true, false];
      for (const option of options) select.add(new Option(display(option), String(option)));
      select.value = value === undefined ? '' : String(value);
      row.append(select);
      read = () => options.find(option => String(option) === select.value);
    } else if (kind === 'enum' && Array.isArray(descriptor.options)) {
      const select = element('select');
      select.setAttribute('aria-label', title);
      select.add(new Option('继承', ''));
      const options = descriptor.options;
      for (const option of options) select.add(new Option(displayValue(descriptor, option), String(option)));
      select.value = value === undefined ? '' : String(value);
      row.append(select);
      read = () => options.find(option => String(option) === select.value);
    } else {
      row.append(element('span', value === undefined ? '继承' : displayValue(descriptor, value)));
      read = () => value;
    }
  } else {
    row.append(element('span', value === undefined ? '继承' : kind === 'floor-json' ? JSON.stringify(value) : displayValue(descriptor, value)));
  }
  form.append(row);
  return { path, value, read };
}

function renderPanel(id, scope, heading, group, view, unavailable, target) {
  const root = byId(id);
  const title = element('div', undefined, 'scope-heading');
  title.append(element('h3', heading));
  root.replaceChildren(title);
  if (!view) {
    root.append(element('p', unavailable));
    return;
  }
  title.append(element('small', '修订 ' + view.revision + (view.writable ? '' : ' · 只读')));
  if (!Array.isArray(view.fields)) {
    root.append(element('p', '控制端未返回字段说明，当前区块已降级，请升级控制端后再编辑。'));
    return;
  }
  const matched = view.fields.filter(item =>
    item && typeof item === 'object' && typeof item.path === 'string' &&
    item.group === group && fieldAppliesToScope(item, scope));
  const readonlyFields = matched.filter(item => item.editable === false);
  const editableFields = matched.filter(item => item.editable !== false);
  for (const descriptor of readonlyFields) {
    const effective = valueAt(view.effective, descriptor.path);
    root.append(element('p', descriptor.label + '：' + displayValue(descriptor, effective)));
  }
  if (!editableFields.length) {
    if (!readonlyFields.length) root.append(element('p', '此容器类型无该区块的可配置字段。'));
    return;
  }
  const form = element('form');
  const fields = editableFields.map(descriptor => field(descriptor, view, form));
  root.append(form);
  if (!view.writable) return;
  const footer = element('footer');
  const button = element('button', '保存' + heading, 'btn primary');
  button.type = 'submit';
  button.disabled = true;
  footer.append(button);
  form.append(footer);
  function edited() {
    dirty.set(form, (dirty.get(form) ?? 0) + 1);
    button.disabled = false;
  }
  form.addEventListener('input', edited);
  form.addEventListener('change', edited);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void save(scope, view, fields, target, button);
  });
}

function renderFloor(view, unavailable) {
  const root = byId('floor');
  root.replaceChildren();
  if (!view) {
    root.append(element('p', unavailable));
    return;
  }
  const floorField = Array.isArray(view.fields) ? view.fields.find(item => item?.kind === 'floor-json') : undefined;
  const floor = view.effectivePathFloor ?? (floorField ? valueAt(view.effective, floorField.path) : undefined);
  const list = element('dl');
  for (const [label, text] of [
    ['业务类型', view.businessType],
    ['强制节点', view.mandatoryNodes?.join('、') || '无'],
    ['拒绝路径', floor?.deny?.join('、') || '无'],
    ['允许路径', floor?.allow === undefined ? '未设白名单' : floor.allow.join('、') || '无'],
  ]) list.append(element('dt', label), element('dd', text));
  root.append(list);
}

function enableTargetPickers(enabled) {
  for (const select of [repository, container]) select.disabled = !enabled || !select.value;
  reload.disabled = !enabled;
}

async function load({ refresh = false } = {}) {
  if (saving) return;
  if (refresh && dirty.size) {
    setNotice('配置已更新。请保存或重新读取。');
    return;
  }
  const id = ++readId;
  dirty.clear();
  enableTargetPickers(false);
  status.textContent = '正在读取配置…';
  const unavailable = { container: '请先选择容器。', project: '请先选择仓库。', global: '平台偏好暂不可用。' };
  const views = {};
  for (const [panelId] of panels) byId(panelId).replaceChildren();
  byId('floor').replaceChildren();
  async function loadView(scope, target) {
    try {
      views[scope] = await api(configRoute(scope, target));
    } catch (error) {
      unavailable[scope] = scope === 'global' && error.status === 403 ? '当前身份没有全局配置权限。' : error.message;
    }
  }

  if (platform) {
    await loadView('global', {});
    if (id !== readId) return;
    if (views.global) listenToChanges();
    else {
      events?.close();
      events = undefined;
      clearTimeout(refreshTimer);
    }
    renderPanel('global-preferences','global','平台偏好','preferences',views.global,unavailable.global,{});
    status.textContent = views.global ? (views.global.writable ? '全局可编辑' : '全局只读') : unavailable.global;
    reload.disabled = false;
    return;
  }
  const [service] = await Promise.allSettled([api('service'), workspace ? null : loadView('global', {})]);
  if (id !== readId) return;
  if (service.status === 'fulfilled') {
    const { repositories } = service.value;
    choices(repository, repositories.map(name => [name, name]), '无授权仓库');
    if (workspace) {
      const repo = workspace.selected();
      if (!repositories.includes(repo)) {
        repository.add(new Option(repo ? '项目未授权' : '请选择项目', ''));
        repository.value = '';
        unavailable.project = repo ? '该项目没有配置权限，请切换项目。' : '请先选择项目。';
      } else repository.value = repo;
    }
  } else {
    choices(repository, [], '仓库不可用');
    unavailable.project = service.reason.message;
  }
  if (repository.value) await loadView('project', { repository: repository.value });
  if (id !== readId) return;
  choices(container, (views.project?.containers ?? []).map(({ containerId, businessType, name }) =>
    [containerId, (name || containerId) + ' · ' + businessType]), '无可选容器');
  if (workspace && !container.value) container.replaceChildren();
  if (workspace && !dirty.size) {
    const saved = new URLSearchParams(location.search).get('container');
    if (saved && views.project?.containers?.some(v => v.containerId === saved)) container.value = saved;
    else if (saved && views.project) {
      container.add(new Option('链接中的容器不可用，请重新选择', ''));
      container.value = '';
      unavailable.container = '当前项目没有链接指定的容器，请核对名称或选择其他容器。';
    }
  }
  const projectTarget = { repository: repository.value };
  const containerTarget = { ...projectTarget, containerId: container.value };
  if (container.value) await loadView('container', containerTarget);
  if (id !== readId) return;
  const targets = { global: {}, project: projectTarget, container: containerTarget };
  for (const [panelId, scope, heading, group] of panels) {
    renderPanel(panelId, scope, heading, group, views[scope], unavailable[scope], targets[scope]);
  }
  renderFloor(views.container, unavailable.container);
  if (Object.values(views).some(item => item && !Array.isArray(item.fields))) {
    setNotice('控制端未返回配置字段说明，页面已降级为只读提示，请升级控制端。');
  }
  const view = views.container ?? views.project ?? (workspace ? null : views.global);
  status.textContent = view ? (authority[view.authorityPhase] ?? view.authorityPhase) +
    (view.writable ? ' · 可编辑' : ' · 只读') : unavailable.project;
  enableTargetPickers(true);
  if (workspace && !repository.value) repository.disabled = false;
  if (workspace && views.project?.containers?.length) container.disabled = false;
}

async function save(scope, view, fields, target, button) {
  if (saving) return;
  const set = {};
  const unset = [];
  try {
    for (const { path, value, read } of fields) {
      const next = read();
      if (JSON.stringify(value) === JSON.stringify(next)) continue;
      if (next === undefined) unset.push(path);
      else set[path] = next;
    }
  } catch {
    setNotice('请输入有效的 Floor JSON。');
    return;
  }
  if (!Object.keys(set).length && !unset.length) {
    dirty.delete(button.form);
    button.disabled = true;
    setNotice('配置无变化。');
    return;
  }

  if (workspace && !confirm(['确认修改 ' + (target.repository || '全局平台') + (target.containerId ? ' / ' + target.containerId : ''),
    ...Object.entries(set).map(([key,value]) => key + ' → ' + display(value)),
    ...unset.map(key => key + ' → 恢复继承')].join('\n'))) return;
  const form = button.form;
  const submittedEdit = dirty.get(form);
  const payload = { ...target, expectedRevision: view.revision, set, unset };
  const body = JSON.stringify(payload);
  const key = scope + ':' + body;
  const operationKey = pending.get(key) ?? crypto.randomUUID();
  pending.set(key, operationKey);
  saving = true;
  enableTargetPickers(false);
  button.disabled = true;
  try {
    const receipt = await api(configRoute(scope, {}), {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, operationKey }),
    });
    if (!Number.isSafeInteger(receipt?.revision) || receipt.revision < 0 || receipt.error || receipt.code === 'bad-response' ||
        !receipt.overrides || typeof receipt.overrides !== 'object' || Array.isArray(receipt.overrides)) {
      throw new Error('控制端未返回有效的配置回执。');
    }
    Object.assign(view, receipt);
    for (const field of fields) field.value = valueAt(receipt.overrides, field.path);
  } catch (error) {
    const rejected = error.status >= 400 && error.status < 500 && error.status !== 408;
    if (rejected) pending.delete(key);
    const conflicts = error.conflicts?.map(conflict => conflict.containerId).join('、');
    setNotice(error.message + (rejected ? '' : ' · 回执待核对，请保留修改并重试。') + (conflicts ? ' · 容器 ' + conflicts : '') +
      (error.revision !== undefined ? ' · 当前修订 ' + error.revision + '，请重新读取。' : ''));
    enableTargetPickers(true);
    button.disabled = false;
    return;
  } finally {
    saving = false;
  }
  pending.delete(key);
  if (dirty.get(form) === submittedEdit) dirty.delete(form);
  button.disabled = !dirty.has(form);
  if (dirty.size) {
    setNotice('本次提交已保存。仍有未提交的修改。');
    enableTargetPickers(true);
  } else {
    setNotice('配置已保存。');
    await load();
  }
}

repository.addEventListener('change', () => {
  if (workspace) return location.assign(workspace.href('container-config',repository.value));
  container.replaceChildren();
  setNotice('');
  void load();
});
container.addEventListener('change', () => {
  if (workspace) history.replaceState(null,'',workspace.href('container-config',repository.value,{container:container.value}));
  setNotice('');
  void load();
});
reload.addEventListener('click', () => {
  setNotice('');
  void load();
});

const relevantEvents = new Set(['global-config', 'project-config', 'container-config', 'project', 'container']);
function invalidate() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => { void load({ refresh: true }); }, 120);
}
let events;
function listenToChanges() {
  if (events) return;
  events = new EventSource('./api/events');
  let watermark;
  events.addEventListener('snapshot', event => {
    if (event.lastEventId && event.lastEventId === watermark) return;
    watermark = event.lastEventId;
    invalidate();
  });
  events.addEventListener('change', event => {
    const change = JSON.parse(event.data);
    if (platform) {
      if (change.entityKind === 'global-config') invalidate();
      return;
    }
    if (relevantEvents.has(change.entityKind) &&
        (change.repository === 'global' || change.repository === repository.value.toLowerCase() || change.entityKind === 'project')) invalidate();
  });
  events.addEventListener('open', () => { if (!platform) invalidate(); });
}
if (!platform) listenToChanges();
void load();
