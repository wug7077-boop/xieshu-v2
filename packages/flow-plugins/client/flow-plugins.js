const listEl = document.getElementById('plugin-list');
const emptyEl = document.getElementById('plugin-empty');
const summaryEl = document.getElementById('plugin-summary');
const feedbackEl = document.getElementById('feedback');
const refreshBtn = document.getElementById('refresh-plugins');
const repositorySelect = document.getElementById('repository-select');
const investigationsLink = document.getElementById('investigations-link');

let plugins = [];
let currentRepository = '';
let listRequestId = 0;
let repositoryViewId = 0;
const pending = new Set();
const updateAttempts = new Map();

function pluginKey(plugin) {
  return `${plugin.scope}:${plugin.id}`;
}

function showFeedback(message, kind = 'ok') {
  if (!message) {
    feedbackEl.hidden = true;
    feedbackEl.textContent = '';
    feedbackEl.className = 'feedback';
    return;
  }
  feedbackEl.hidden = false;
  feedbackEl.textContent = message;
  feedbackEl.className = `feedback is-${kind}`;
}

function formatScope(scope) {
  if (scope === 'global') return '全局（整机所有受管仓库）';
  if (scope.startsWith('repository:')) return `仓库（${scope.slice('repository:'.length)}）`;
  if (scope === 'repository') return '仓库级（请选择仓库查看状态）';
  return scope || '全局';
}

function formatTime(value) {
  if (!value) return '尚未手动变更（沿用默认）';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function addMetaRow(dl, label, value) {
  const dt = document.createElement('dt');
  dt.textContent = label;
  const dd = document.createElement('dd');
  dd.textContent = value;
  dl.append(dt, dd);
}

const reviewAgentLabels = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };

function reviewModelForm(plugin, busy) {
  const form = document.createElement('form');
  form.className = 'plugin-model-form';

  // Model IDs cannot start with a hyphen, so this form value cannot collide with an Orca model.
  const customChoice = '-custom';
  let configured = plugin.settings.model ?? '';
  const agentLabel = document.createElement('label');
  agentLabel.textContent = '审查 Agent';
  const agentSelect = document.createElement('select');
  for (const [value, name] of Object.entries(reviewAgentLabels)) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = name;
    agentSelect.append(option);
  }
  agentSelect.value = plugin.settings.agent ?? 'claude';
  agentSelect.disabled = busy;
  agentLabel.append(agentSelect);
  let catalogRequestId = 0;
  const presets = [{ id: 'sonnet', label: 'Sonnet' }, { id: 'opus', label: 'Opus' }, { id: 'haiku', label: 'Haiku' }];
  const label = document.createElement('label');
  label.textContent = '审查模型';
  const select = document.createElement('select');
  const addOption = (value, text) => {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = text;
    select.append(option);
  };
  addOption('', '正在读取 Orca 模型…');
  select.disabled = true;
  label.append(select);

  const customLabel = document.createElement('label');
  customLabel.textContent = '模型 ID';
  const input = document.createElement('input');
  input.type = 'text';
  input.value = configured;
  input.required = true;
  input.pattern = '\\s*\\S+\\s*';
  input.maxLength = 128;
  input.autocomplete = 'off';
  input.spellcheck = false;
  customLabel.append(input);

  function updateCustomModel() {
    const custom = select.value === customChoice;
    customLabel.hidden = !custom;
    input.disabled = busy || !custom;
  }
  select.addEventListener('change', updateCustomModel);
  updateCustomModel();

  const save = document.createElement('button');
  save.type = 'submit';
  save.className = 'btn primary';
  save.disabled = true;
  save.textContent = '保存模型';
  const catalogStatus = document.createElement('small');
  catalogStatus.className = 'plugin-model-status';
  catalogStatus.hidden = true;
  catalogStatus.textContent = 'Orca 目录暂不可用，可使用默认或自定义模型。';
  form.append(agentLabel, label, customLabel, save, catalogStatus);
  async function refreshCatalog() {
    const requestId = ++catalogRequestId;
    const agent = agentSelect.value;
    select.disabled = true;
    save.disabled = true;
    const models = await loadReviewModelCatalog(currentRepository, agent);
    if (requestId !== catalogRequestId) return;
    const choices = models ?? (agent === 'claude' ? presets : []);
    select.replaceChildren();
    addOption('', 'Orca 默认模型');
    for (const { id, label: name } of choices) {
      addOption(id, models && name !== id ? `${name} (${id})` : name);
    }
    addOption(customChoice, '自定义模型 ID');
    select.value = configured === '' || choices.some(({ id }) => id === configured) ? configured : customChoice;
    select.disabled = busy;
    save.disabled = busy;
    catalogStatus.hidden = models !== null;
    updateCustomModel();
  }
  agentSelect.addEventListener('change', () => {
    configured = '';
    input.value = '';
    select.value = '';
    updateCustomModel();
    refreshCatalog();
  });
  refreshCatalog();
  form.addEventListener('submit', event => {
    event.preventDefault();
    const model = select.value === customChoice ? input.value.trim() : select.value;
    return updatePlugin(plugin, { agent: agentSelect.value, model });
  });
  return form;
}

function renderCard(plugin) {
  const card = document.createElement('article');
  card.className = 'card plugin-card';
  card.dataset.pluginId = plugin.id;

  const head = document.createElement('div');
  head.className = 'card-h';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'plugin-title';
  const title = document.createElement('h2');
  title.textContent = plugin.name;
  const idTag = document.createElement('code');
  idTag.className = 'plugin-id';
  idTag.textContent = plugin.id;
  titleWrap.append(title, idTag);

  const statusPill = document.createElement('span');
  const needsRepository = plugin.scope === 'repository';
  const isReview = plugin.id === 'issue-review';
  const busy = pending.has(pluginKey(plugin));
  statusPill.className = 'pill';
  if (plugin.mandatory) {
    statusPill.classList.add('is-enabled');
    statusPill.textContent = '常驻启用';
  } else if (needsRepository) {
    statusPill.textContent = '按仓库配置';
  } else {
    statusPill.classList.add(plugin.enabled ? 'is-enabled' : 'is-disabled');
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('aria-hidden', 'true');
    const scopeLabel = currentRepository && plugin.scope === 'global' ? '全局' : '';
    statusPill.append(dot, document.createTextNode(scopeLabel + (plugin.enabled ? '已启用' : isReview ? '已暂停' : '已停用')));
  }

  head.append(titleWrap, statusPill);

  const body = document.createElement('div');
  body.className = 'card-b';

  const desc = document.createElement('p');
  desc.className = 'plugin-desc';
  desc.textContent = plugin.description;

  const meta = document.createElement('dl');
  meta.className = 'plugin-meta';
  addMetaRow(meta, '适用阶段', plugin.stage);
  if (plugin.mechanism) addMetaRow(meta, '生效方式', plugin.mechanism);
  addMetaRow(meta, '生效范围', formatScope(plugin.scope));
  if (!plugin.mandatory) {
    addMetaRow(meta, '默认状态', plugin.defaultEnabled ? '默认启用' : '默认停用');
    if (plugin.settings?.agent) addMetaRow(meta, '审查 Agent', reviewAgentLabels[plugin.settings.agent] ?? plugin.settings.agent);
    if (!needsRepository) addMetaRow(meta, '最近变更时间', formatTime(plugin.updatedAt));
  }

  body.append(desc, meta);
  if (plugin.settings && plugin.scope.startsWith('repository:')) body.append(reviewModelForm(plugin, busy));

  const footer = document.createElement('div');
  footer.className = 'plugin-footer';

  const hint = document.createElement('span');
  hint.className = 'plugin-hint';
  const repositoryPlugin = plugin.scope.startsWith('repository:') || plugin.scope === 'repository';
  const canToggle = repositoryPlugin ? Boolean(currentRepository) : !currentRepository;
  hint.textContent = plugin.mandatory
    ? currentRepository ? '候选更新时验证，合并前重新测试目标分支与候选合成的版本' : '选择仓库查看候选验证和合并前重测记录'
    : !canToggle
    ? repositoryPlugin ? '请选择已登记仓库后查看或切换此插件' : '请在“全局设置”切换此插件'
    : isReview
      ? '模型设置用于新派审'
    : plugin.enabled
      ? plugin.id === 'requirement-clarification'
        ? '会话 Hook 自动感知并注入 Agent（排除 worker 树）'
        : '流程进入适用阶段时由协枢自动生效'
      : '当前范围已停用';

  footer.append(hint);
  if (plugin.mandatory && currentRepository) {
    const evidenceLink = document.createElement('a');
    evidenceLink.className = 'btn';
    evidenceLink.href = '/xieshu/experiments/deliveries?repo=' + encodeURIComponent(currentRepository);
    evidenceLink.textContent = '查看本仓验证记录';
    footer.append(evidenceLink);
  } else if (canToggle && !plugin.mandatory) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = plugin.enabled ? 'btn stop' : 'btn primary';
    button.disabled = busy;
    button.textContent = busy ? '处理中…' : isReview
      ? plugin.enabled ? '暂停派审' : '恢复派审'
      : plugin.enabled ? '停止' : '启动';
    button.addEventListener('click', () => updatePlugin(plugin, {enabled: !plugin.enabled}));
    footer.append(button);
  }
  card.append(head, body, footer);
  return card;
}

function render() {
  investigationsLink.hidden = !plugins.some(plugin => plugin.id === 'requirement-clarification' && plugin.enabled);
  investigationsLink.href = 'investigations?repository=' + encodeURIComponent(currentRepository);
  listEl.replaceChildren();
  const scoped = plugins.filter(item => currentRepository ? item.scope.startsWith('repository:') : item.scope === 'global');
  const enabledCount = scoped.filter(item => item.enabled).length;
  summaryEl.textContent = `${currentRepository ? '本仓' : '全局'}已启用 ${enabledCount} / 共 ${scoped.length} 项`;
  emptyEl.hidden = plugins.length > 0;
  for (const plugin of plugins) {
    listEl.append(renderCard(plugin));
  }
}

async function loadReviewModelCatalog(repository, agent) {
  try {
    const response = await fetch(`api/review-models?repository=${encodeURIComponent(repository)}&agent=${encodeURIComponent(agent)}`, { cache: 'no-store' });
    const data = await response.json();
    if (response.ok && data.source === 'orca' && Array.isArray(data.models) && data.models.length) return data.models;
  } catch {
    // 目录读不到时仍可用默认、自定义与常用模型。
  }
  return null;
}

async function loadPlugins({ silent = false } = {}) {
  const requestId = ++listRequestId;
  const requestedRepository = currentRepository;
  refreshBtn.disabled = true;
  if (!silent) showFeedback('');
  try {
    const query = requestedRepository ? `?repository=${encodeURIComponent(requestedRepository)}` : '';
    const response = await fetch(`api/plugins${query}`, { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取流程插件失败');
    if (requestId !== listRequestId || requestedRepository !== currentRepository) return;
    plugins = Array.isArray(data.plugins) ? data.plugins : [];
    render();
  } catch (error) {
    if (requestId !== listRequestId || requestedRepository !== currentRepository) return;
    summaryEl.textContent = '读取失败';
    showFeedback(error.message || '读取流程插件失败', 'error');
  } finally {
    if (requestId === listRequestId) refreshBtn.disabled = false;
  }
}

async function updatePlugin(plugin, change) {
  const viewRepository = currentRepository;
  const viewId = repositoryViewId;
  const repository = plugin.scope.startsWith('repository:')
    ? plugin.scope.slice('repository:'.length)
    : undefined;
  const key = pluginKey(plugin);
  if (pending.has(key)) return;
  pending.add(key);
  render();
  showFeedback('');
  const configuring = !Object.hasOwn(change, 'enabled');
  const attemptKey = key + (configuring ? ':settings' : ':state');
  const payload = JSON.stringify(change);
  const previous = updateAttempts.get(attemptKey);
  const operationKey = previous?.payload === payload ? previous.operationKey : crypto.randomUUID();
  updateAttempts.set(attemptKey, { payload, operationKey });
  let conflictKey;
  try {
    const response = await fetch('api/plugins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: plugin.id,
        ...change,
        operationKey,
        ...(repository && { repository }),
      }),
    });
    const data = await response.json();
    if (response.status < 500) updateAttempts.delete(attemptKey);
    if (response.status === 409) conflictKey = data.operationKey;
    if (!response.ok) throw new Error(data.error || '更新流程插件失败');
    if (viewId === repositoryViewId && viewRepository === currentRepository) {
      plugins = plugins.map(item => (item.id === data.id && item.scope === plugin.scope ? data : item));
      showFeedback(configuring
        ? `审查模型已保存（${data.settings.model ?? 'Orca 默认模型'}）。`
        : `已${data.enabled ? '启用' : '停用'}「${data.name}」。`);
    }
  } catch (error) {
    if (viewId === repositoryViewId && viewRepository === currentRepository) {
      const receipt = updateAttempts.has(attemptKey) ? ' · 待核操作键 ' + operationKey
        : conflictKey ? ' · 操作键 ' + conflictKey : '';
      showFeedback((error.message || '更新流程插件失败') + receipt, 'error');
    }
  } finally {
    pending.delete(key);
    render();
  }
}

async function loadRepositories() {
  try {
    const response = await fetch('api/repositories', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取已登记仓库失败');
    for (const repository of data.repositories || []) {
      const option = document.createElement('option');
      option.value = repository;
      option.textContent = repository;
      repositorySelect.append(option);
    }
  } catch (error) {
    showFeedback(error.message || '读取已登记仓库失败', 'error');
  }
}

repositorySelect.addEventListener('change', () => {
  repositoryViewId++;
  currentRepository = repositorySelect.value;
  plugins = [];
  render();
  showFeedback('');
  return loadPlugins();
});
refreshBtn.addEventListener('click', () => loadPlugins());
loadRepositories().then(() => loadPlugins());
