// 工作树盘点页：只读回读控制端盘点结果，显示名与归属全部以 Orca 和登记库为准。
const byId = id => document.getElementById(id);
const list = byId('worktree-list');
const empty = byId('worktree-empty');
const summary = byId('worktree-summary');
const feedback = byId('worktree-feedback');
const plugin = byId('worktree-plugin');
const search = byId('worktree-search');
const refresh = byId('refresh-worktrees');
const namedSources = new Set(['intake', 'delegation', 'clarification', 'governance']);
const kindLabels = {main: '主工作树', folder: '目录工作区', worktree: '工作树'};
const namingLabels = {confirmed: '已确认', pending: '待补', missing: '待补', skipped: '已跳过', preserved: '保留原名',
  'not-applicable': '不适用'};
const namingClasses = {confirmed: 'is-enabled', pending: 'review-pending', missing: 'review-pending', skipped: 'is-disabled',
  preserved: 'review-stale', 'not-applicable': 'is-disabled'};
const filters = {
  all: () => true,
  bound: row => row.bindings.length > 0,
  unbound: row => row.bindings.length === 0,
  xieshu: row => namedSources.has(row.source),
  unconfirmed: row => row.status === 'unconfirmed',
  'naming-pending': row => ['pending', 'missing'].includes(row.naming.state),
};
let inventory = null;   // 首次盘点成功前没有可展示的结果
let filter = 'all';
let loading = 0;

function showFeedback(message = '', status) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.className = 'feedback' + (status ? ' is-' + status : '');
}

async function checkedJson(response) {
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '工作树盘点暂不可用');
  return result;
}

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value !== undefined && value !== null && value !== '') element.textContent = value;
  if (className) element.className = className;
  return element;
}

function pill(label, className) {
  return node('span', label, 'pill ' + className);
}

function namingPill(naming) {
  const state = naming.state ?? 'not-applicable';
  return pill(namingLabels[state] ?? state, namingClasses[state] ?? 'is-disabled');
}

function issueLink(row) {
  if (typeof row.issueUrl !== 'string' || !row.issueUrl.startsWith('https://github.com/')) return null;
  const link = node('a', 'Issue #' + row.issue);
  link.href = row.issueUrl;
  link.target = '_blank';
  link.rel = 'noreferrer';
  return link;
}

function matches(row) {
  if (!filters[filter](row)) return false;
  const text = search.value.trim().toLowerCase();
  if (!text) return true;
  return [row.displayName, row.attribution, row.path, row.identity, row.title, row.topic, row.planId]
    .filter(value => typeof value === 'string').some(value => value.toLowerCase().includes(text));
}

function evidenceRows(row) {
  const pairs = [
    ['身份', row.identity ?? '（目录工作区没有原生身份）'],
    ['路径', row.path],
    ['分支', row.branch],
    ['父树路径', row.parent?.path],
    ['建树标记', row.marker],
    ['原操作键', row.operationKey],
    ['初始名称', row.initialName],
    ['计划名称', row.plannedName],
    ...row.evidence.map(entry => ['证据 · ' + entry.kind, entry.text]),
    ...row.bindings.map(binding => ['绑定 · ' + binding.kind, binding.label]),
    ['命名记录', [row.naming.reasonText, row.naming.attempts ? '已尝试 ' + row.naming.attempts + ' 次' : null,
      row.naming.detail, row.naming.updatedAt].filter(Boolean).join(' · ')],
    ['备注', row.note],
  ];
  return pairs.filter(([, value]) => value !== undefined && value !== null && value !== '');
}

function renderRow(row, index) {
  const line = list.insertRow();
  const name = line.insertCell();
  name.append(node('div', row.displayName ?? '（无显示名）', 'worktree-name'));
  // 常规工作树不重复标注类型；主工作树与目录工作区没有分支时只显示类型。
  name.append(node('div', [row.kind !== 'worktree' ? kindLabels[row.kind] : null, row.branch?.replace(/^refs\/heads\//, '')]
    .filter(Boolean).join(' · '), 'worktree-meta'));
  const owner = line.insertCell();
  const link = issueLink(row);
  // 归属与显示名相同（如已按工单原题命名的交付树）时只留工单链接，不重复整行标题。
  const attribution = row.attribution && row.attribution !== row.displayName ? row.attribution : null;
  if (attribution || !link) owner.append(node('div', attribution ?? '—'));
  if (link) {
    const links = node('div', null, 'worktree-links');
    links.append(link);
    if (globalThis.workbench?.has('issues') && row.repository && row.issue) {
      const local = node('a','工单详情');
      local.href = workbench.href('issues',row.repository,{issue:row.issue});
      links.append(local);
    }
    owner.append(links);
  }
  const source = line.insertCell();
  source.append(pill(row.status === 'confirmed' ? '已核实' : '来源待确认', row.status === 'confirmed' ? 'is-enabled' : 'review-pending'));
  source.append(node('div', row.sourceLabel, 'worktree-meta'));
  const parent = line.insertCell();
  if (row.parent) {
    // 父树按名称或路径末段显示，完整路径在明细里。
    const name = row.parent.name ?? row.parent.path?.split('/').pop();
    parent.append(node('div', [row.parent.state === 'live' ? null : '已移除', name].filter(Boolean).join(' · ')));
  } else {
    parent.append(node('div', '—'));
  }
  const bindings = line.insertCell();
  bindings.append(node('div', row.bindings.length ? row.bindings.map(binding => binding.label).join('；') : '—', 'worktree-binding'));
  const naming = line.insertCell();
  naming.append(namingPill(row.naming));
  naming.append(node('div', row.naming.reasonText ?? '', 'worktree-meta'));
  // 明细占满下一行：展开后在这棵工作树下方列出身份、路径、证据、绑定与命名记录。
  const detail = line.insertCell();
  const evidence = list.insertRow();
  evidence.id = 'worktree-evidence-' + index;
  evidence.hidden = true;
  const panel = evidence.insertCell();
  panel.colSpan = line.children.length;
  panel.className = 'worktree-detail-cell';
  const pairs = node('dl', null, 'worktree-evidence');
  for (const [label, value] of evidenceRows(row)) {
    const pair = node('div');
    pair.append(node('dt', label), node('dd', value));
    pairs.append(pair);
  }
  panel.append(pairs);
  const toggle = node('button', '查看', 'btn sm');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', evidence.id);
  toggle.addEventListener('click', () => {
    evidence.hidden = !evidence.hidden;
    toggle.textContent = evidence.hidden ? '查看' : '收起';
    toggle.setAttribute('aria-expanded', String(!evidence.hidden));
  });
  detail.append(toggle);
}

function render() {
  document.querySelectorAll('[data-filter]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  });
  // 盘点尚未返回或已失败时保留空白，不把空清单说成「没有可枚举的工作树」。
  if (!inventory) {
    empty.hidden = true;
    return;
  }
  list.replaceChildren();
  const visible = inventory.rows.filter(matches);
  empty.hidden = Boolean(visible.length);
  empty.textContent = inventory.rows.length ? '没有符合筛选条件的工作树。'
    : globalThis.workbench?.selected() ? '本次盘点未找到属于当前项目的工作树。' : 'Orca 环境里没有可枚举的工作树。';
  visible.forEach((row, index) => renderRow(row, index));
}

function renderSummary() {
  const counts = inventory.summary;
  plugin.hidden = false;
  plugin.textContent = '命名开关 orca-issue-display-name：' + (inventory.plugin.enabled
    ? '已启用' : '已停用（新建与补名跳过自动命名）');
  plugin.className = 'feedback' + (inventory.plugin.enabled ? '' : ' is-error');
  summary.hidden = false;
  summary.textContent = ['共 ' + counts.total + ' 棵', '协枢树 ' + counts.xieshu, '来源待确认 ' + counts.unconfirmed,
    '命名待补 ' + counts.namingPending,
    ...(counts.truncated ? ['Orca 清单被截断，请提高限制后重试'] : []),
    ...(counts.lineageLimited ? [(globalThis.workbench?.selected() ? '全局盘点中有 ' : '') + counts.lineageLimited + ' 棵 Worker 树未回读历史父子关系'] : [])].join(' · ');
}

async function load() {
  const attempt = ++loading;
  refresh.disabled = true;
  showFeedback('正在盘点 Orca 工作树…');
  try {
    const result = await checkedJson(await fetch('api/worktrees'));
    if (attempt !== loading) return;
    inventory = result;
    const repo = globalThis.workbench?.selected();
    if (repo) {
      inventory.rows = inventory.rows.filter(row => row.repository === repo);
      const {rows,summary} = inventory;
      Object.assign(summary,{total:rows.length,xieshu:rows.filter(filters.xieshu).length,
        unconfirmed:rows.filter(filters.unconfirmed).length,namingPending:rows.filter(filters['naming-pending']).length});
    }
    renderSummary();
    render();
    showFeedback();
  } catch (error) {
    if (attempt === loading) showFeedback(error.message, 'error');
  } finally {
    if (attempt === loading) refresh.disabled = false;
  }
}

search.addEventListener('input', render);
refresh.addEventListener('click', load);
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  render();
}));

await load();
