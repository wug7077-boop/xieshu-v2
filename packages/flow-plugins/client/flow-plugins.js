const listEl = document.getElementById('plugin-list');
const emptyEl = document.getElementById('plugin-empty');
const summaryEl = document.getElementById('plugin-summary');
const feedbackEl = document.getElementById('feedback');
const refreshBtn = document.getElementById('refresh-plugins');

let plugins = [];
const pending = new Set();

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
  statusPill.className = `pill ${plugin.enabled ? 'is-enabled' : 'is-disabled'}`;
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');
  statusPill.append(dot, document.createTextNode(plugin.enabled ? '已启用' : '已停用'));

  head.append(titleWrap, statusPill);

  const body = document.createElement('div');
  body.className = 'card-b';

  const desc = document.createElement('p');
  desc.className = 'plugin-desc';
  desc.textContent = plugin.description;

  const meta = document.createElement('dl');
  meta.className = 'plugin-meta';
  addMetaRow(meta, '适用阶段', plugin.stage);
  addMetaRow(meta, '生效范围', formatScope(plugin.scope));
  addMetaRow(meta, '默认状态', plugin.defaultEnabled ? '默认启用' : '默认停用');
  addMetaRow(meta, '最近变更时间', formatTime(plugin.updatedAt));

  body.append(desc, meta);

  const footer = document.createElement('div');
  footer.className = 'plugin-footer';

  const hint = document.createElement('span');
  hint.className = 'plugin-hint';
  hint.textContent = plugin.enabled ? '新开工任务将执行此插件' : '新开工任务将跳过此插件';

  const button = document.createElement('button');
  const busy = pending.has(plugin.id);
  button.type = 'button';
  button.className = plugin.enabled ? 'btn stop' : 'btn primary';
  button.disabled = busy;
  button.textContent = busy ? '切换中…' : plugin.enabled ? '停止' : '启动';
  button.addEventListener('click', () => togglePlugin(plugin));

  footer.append(hint, button);
  card.append(head, body, footer);
  return card;
}

function render() {
  listEl.replaceChildren();
  const enabledCount = plugins.filter(item => item.enabled).length;
  summaryEl.textContent = `已启用 ${enabledCount} / 共 ${plugins.length} 项`;
  emptyEl.hidden = plugins.length > 0;
  for (const plugin of plugins) {
    listEl.append(renderCard(plugin));
  }
}

async function loadPlugins({ silent = false } = {}) {
  refreshBtn.disabled = true;
  if (!silent) showFeedback('');
  try {
    const response = await fetch('api/plugins', { cache: 'no-store' });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '读取流程插件失败');
    plugins = Array.isArray(data.plugins) ? data.plugins : [];
    render();
  } catch (error) {
    summaryEl.textContent = '读取失败';
    showFeedback(error.message || '读取流程插件失败', 'error');
  } finally {
    refreshBtn.disabled = false;
  }
}

async function togglePlugin(plugin) {
  const nextEnabled = !plugin.enabled;
  pending.add(plugin.id);
  render();
  showFeedback('');
  try {
    const response = await fetch('api/plugins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: plugin.id, enabled: nextEnabled }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '更新流程插件状态失败');
    plugins = plugins.map(item => (item.id === data.id ? data : item));
    showFeedback(`已${data.enabled ? '启动' : '停止'}「${data.name}」，将对新开工任务立即生效。`, 'ok');
  } catch (error) {
    showFeedback(error.message || '更新流程插件状态失败', 'error');
  } finally {
    pending.delete(plugin.id);
    render();
  }
}

refreshBtn.addEventListener('click', () => loadPlugins());
loadPlugins();
