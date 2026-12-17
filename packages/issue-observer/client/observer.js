const el = id => document.getElementById(id);
const repository = el('repository');
const issue = el('issue');
const agent = el('agent');
const history = el('history');
const dates = new Intl.DateTimeFormat('zh-CN', {dateStyle: 'short', timeStyle: 'medium'});
const trigger = {resume: '工单中断后恢复', 'delivery-ready': '准备报告整单可交付'};
const states = {checking: '核对中', completed: '核对完成', unavailable: '无法承办', failed: '回执未确认', interrupted: '核对中断'};
let threads = [];
let view;
let request = 0;
let updating = false;

async function api(route, body) {
  const response = await fetch('api/' + route, body === undefined ? undefined : {
    method: 'PUT',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const fallback = await response.json().catch(() => ({}));
    throw new Error(fallback?.error ?? `观察者情报暂不可用（HTTP ${response.status}）`);
  }
  return await response.json();
}

function feedback(text, error = false) {
  const node = el('feedback');
  node.hidden = !text;
  node.textContent = text;
  node.dataset.error = String(Boolean(error));
}

function option(value, label, disabled = false) {
  const node = document.createElement('option');
  node.value = value;
  node.textContent = label;
  node.disabled = disabled;
  return node;
}

const selected = () => threads.find(thread => thread.threadId === issue.value);
const routeFor = thread => 'threads/' + encodeURIComponent(thread.threadId) + '/observer';
const when = value => value ? dates.format(new Date(value)) : '时间未记录';
const agentLabel = value => value ? `${value.name} · ${value.id}` : '未选择';

function syncButtons() {
  const runnable = new Set(view?.agents.filter(item => item.runnable).map(item => item.id));
  agent.disabled = updating || !runnable.size;
  el('save').disabled = updating || !runnable.has(agent.value || view?.inheritedAgent);
  el('disable').disabled = updating || !view?.config.enabled;
}

function evidenceLink(value) {
  if (value?.startsWith('/xieshu/experiments/deliveries?')) return value;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* 没有可打开的原件链接 */ }
}

function renderCheck() {
  const check = view.checks.find(item => item.id === history.value);
  el('check').hidden = !check;
  el('history-empty').hidden = Boolean(check);
  el('history-empty').textContent = view.config.enabled ? '待核对' : '尚无核对记录';
  if (!check) return;
  el('trigger').textContent = trigger[check.trigger];
  el('check-state').textContent = states[check.state];
  el('check-state').dataset.state = check.state;
  el('started').textContent = when(check.startedAt);
  el('handler-label').textContent = check.actualAgent ? '实际承办' : '预定承办';
  el('handler').textContent = agentLabel(check.actualAgent ?? check.agent);
  el('agent-receipt').hidden = !check.actualAgent;
  el('agent-session').textContent = check.actualAgent?.sessionId ?? '';
  const conclusion = check.conclusion ?? check.detail;
  el('conclusion').hidden = !conclusion;
  el('conclusion').textContent = conclusion ?? '';

  const numbers = new Map((check.evidence ?? []).map((row, index) => [row.id, index + 1]));
  const findings = (check.findings ?? []).map(item => {
    const li = document.createElement('li');
    const state = document.createElement('span');
    state.className = 'finding-state';
    state.dataset.state = item.state;
    state.textContent = item.state === 'fact' ? '已核事实' : '待核';
    const sources = item.evidence.map(id => '#' + numbers.get(id));
    li.append(state, item.text, sources.length ? '（' + sources.join('、') + '）' : '');
    return li;
  });
  el('findings').replaceChildren(...findings);
  el('findings').hidden = !findings.length;
  const evidence = (check.evidence ?? []).map(row => {
    const li = document.createElement('li');
    const href = evidenceLink(row.url);
    const label = document.createElement(href ? 'a' : 'span');
    label.textContent = row.source + ' · ' + row.label;
    if (href) {
      label.href = href;
      label.target = '_blank';
      label.rel = 'noreferrer';
    }
    li.append(label);
    if (row.detail) {
      const detail = document.createElement('small');
      detail.textContent = row.detail;
      li.append(detail);
    }
    return li;
  });
  el('evidence').replaceChildren(...evidence);
  el('evidence-block').hidden = !evidence.length;
}

function render(data) {
  view = data;
  const {config, inheritedAgent, agents, selectionStatus, detail, checks} = data;
  const inherited = agents.find(item => item.id === inheritedAgent);
  el('enabled').textContent = config.enabled ? '已启用' : '已停用';
  el('enabled').dataset.state = config.enabled ? 'completed' : '';
  const saved = [agentLabel(config.agent ?? inherited), config.model, config.effort].filter(Boolean).join(' · ');
  el('configured-agent').textContent = (inheritedAgent ? '继承配置 · ' : '已保存 · ') + saved;
  agent.replaceChildren(option('', inheritedAgent ? '继承配置 · ' + (inherited?.name ?? inheritedAgent) : '请选择 Agent',
    !inherited?.runnable),
    ...agents.map(item => option(item.id, agentLabel(item), !item.runnable)));
  if (config.agent && !agents.some(item => item.id === config.agent.id)) {
    agent.append(option(config.agent.id, agentLabel(config.agent) + '（已保存）', true));
  }
  agent.value = inheritedAgent ? '' : config.agent?.id ?? '';
  el('availability').textContent = detail ?? (agents.some(item => !item.runnable)
    ? '灰色类型在该主机暂无只读执行方式。'
    : selectionStatus === 'available' ? '类型来自本单绑定的 Orca 工作树。' : '');
  syncButtons();
  el('history-picker').hidden = checks.length < 2;
  history.replaceChildren(...checks.map(check => option(check.id, when(check.startedAt) + ' · ' + trigger[check.trigger])));
  renderCheck();
  el('details').hidden = false;
}

async function loadIssue(ticket = ++request) {
  const thread = selected();
  view = undefined;
  el('details').hidden = true;
  el('issue-link').hidden = !thread;
  const params = new URLSearchParams({repo: repository.value});
  if (!thread) return;
  params.set('issue', thread.issue);
  params.set('thread', thread.threadId);
  window.history.replaceState(null, '', '?' + params);
  el('issue-link').href = `https://github.com/${thread.repository}/issues/${thread.issue}`;
  feedback('正在读取本单配置和核对记录…');
  try {
    const data = await api(routeFor(thread));
    if (request !== ticket) return;
    render(data);
    feedback('');
  } catch (error) {
    if (request === ticket) feedback(error.message, true);
  }
}

async function loadIssues(wantedThread, wantedIssue) {
  const ticket = ++request;
  const repo = repository.value;
  issue.disabled = true;
  issue.replaceChildren();
  el('details').hidden = true;
  el('issue-link').hidden = true;
  view = undefined;
  if (!repo) return;
  feedback('正在读取已绑定工单…');
  try {
    const data = await api('threads?' + new URLSearchParams({repository: repo}));
    if (request !== ticket) return;
    threads = data.threads.filter(thread => thread.issue).sort((a, b) => b.issue - a.issue);
    issue.replaceChildren(...threads.map(thread => {
      const label = thread.instanceId ? [thread.containerId, thread.instanceId].join(' / ') : thread.businessType;
      return option(thread.threadId, '#' + thread.issue + (label ? ' · ' + label : ''));
    }));
    issue.disabled = !threads.length;
    if (wantedThread) issue.value = wantedThread;
    else if (wantedIssue) {
      const matches = threads.filter(thread => String(thread.issue) === wantedIssue);
      issue.value = matches.length === 1 ? matches[0].threadId : '';
    }
    if (!threads.length) {
      window.history.replaceState(null, '', '?' + new URLSearchParams({repo}));
      return feedback('该仓库暂无已绑定主会话的工单。');
    }
    if ((wantedIssue || wantedThread) && !issue.value) return feedback('没有唯一对应的会话，请选择工单。');
    await loadIssue(ticket);
  } catch (error) {
    if (request === ticket) feedback(error.message, true);
  }
}

async function loadRepositories() {
  const ticket = ++request;
  feedback('正在读取仓库…');
  try {
    const {repositories} = await api('service');
    if (request !== ticket) return;
    const params = new URLSearchParams(location.search);
    repository.replaceChildren(...repositories.map(repo => option(repo, repo)));
    if (repositories.includes(params.get('repo'))) repository.value = params.get('repo');
    else if (params.has('repo') || globalThis.workbench) {
      repository.add(new Option('请选择项目',''));
      repository.value = '';
      repository.disabled = !repositories.length;
      return feedback(params.has('repo') ? '该项目暂无观察权限。' : '请选择项目和工单。');
    }
    repository.disabled = !repositories.length;
    if (!repositories.length) return feedback('当前凭据没有可配置的仓库。');
    await loadIssues(params.get('thread'), params.get('issue'));
  } catch (error) {
    if (request === ticket) feedback(error.message, true);
  }
}

async function save(enabled) {
  const thread = selected();
  if (!thread || updating || !view) return;
  const ticket = ++request;
  updating = true;
  syncButtons();
  repository.disabled = issue.disabled = el('refresh').disabled = true;
  try {
    const route = routeFor(thread);
    await api(route + '/config', {enabled, ...(enabled && agent.value && {agentId: agent.value})});
    await loadIssue(ticket);
  } catch (error) {
    feedback(error.message, true);
  } finally {
    updating = false;
    repository.disabled = issue.disabled = el('refresh').disabled = false;
    syncButtons();
  }
}

repository.addEventListener('change', () => {
  threads = [];
  const repo = repository.value;
  window.history.replaceState(null, '', repo ? '?' + new URLSearchParams({repo}) : location.pathname);
  globalThis.workbench?.sync();
  if (!repo) feedback('请选择项目和工单。');
  void loadIssues();
});
issue.addEventListener('change', () => { void loadIssue(); });
el('refresh').addEventListener('click', () => {
  void (selected() ? loadIssue() : repository.value ? loadIssues() : loadRepositories());
});
agent.addEventListener('change', syncButtons);
history.addEventListener('change', renderCheck);
el('config').addEventListener('submit', event => {
  event.preventDefault();
  void save(true);
});
el('disable').addEventListener('click', () => { void save(false); });
void loadRepositories();
