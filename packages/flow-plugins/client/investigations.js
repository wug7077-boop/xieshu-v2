const byId = id => document.getElementById(id);
const repositoryPicker = byId('review-repository');
const refresh = byId('refresh-investigations');
const list = byId('review-list');
const empty = byId('review-empty');
const details = byId('review-detail');
const title = byId('review-title');
const approve = byId('approve-investigation');
const receipt = byId('review-receipt');
const feedback = byId('review-feedback');
const channelNotice = byId('review-channel');
const labels = {pending: '待审批', approved: '已批准', stale: '已失效'};
let repository = '';
let filter = 'pending';
let previews = [];
let current;
let loading = 0;
let opening = 0;
let approving = false;

function showFeedback(message = '', status) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.className = 'feedback' + (status ? ' is-' + status : '');
}

async function checkedJson(response) {
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '调查审批暂不可用');
  return result;
}

async function request(action, repo, data = {}) {
  return checkedJson(await fetch('api/investigations/' + action, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({repository: repo, ...data}),
  }));
}

function rowStatus(status) {
  const badge = document.createElement('span');
  badge.className = 'pill review-' + status;
  badge.textContent = labels[status];
  return badge;
}

function renderList() {
  document.querySelectorAll('[data-filter]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  });
  list.replaceChildren();
  const visible = previews.filter(row => filter === 'all' || row.status === filter);
  empty.hidden = Boolean(visible.length);
  empty.textContent = !repository ? '暂无已登记的仓库。' : '没有符合筛选条件的调查。';
  for (const preview of visible) {
    const row = list.insertRow();
    row.insertCell().textContent = preview.objective;
    row.insertCell().textContent = preview.topic;
    row.insertCell().append(rowStatus(preview.status));
    const date = preview.decidedAt ?? preview.createdAt;
    row.insertCell().textContent = date ? new Date(date).toLocaleString() : '—';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn sm';
    button.textContent = '回读';
    button.setAttribute('aria-label', '回读 ' + preview.objective);
    button.addEventListener('click', () => openPreview(preview.decisionId));
    row.insertCell().append(button);
  }
}

function bindingRows(element, values) {
  element.replaceChildren();
  for (const [label, value] of values) {
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    element.append(term, description);
  }
}

function renderPreview(preview) {
  const {binding, decisionId, revision, markdown, status, decidedAt, source, approvalChannel} = preview;
  byId('review-state').replaceChildren(rowStatus(status));
  title.textContent = binding.scope.objective;
  bindingRows(byId('review-binding'), [
    ['主题', binding.topic],
    ['允许范围', binding.scope.permissions.join('\n')],
    ['待查问题', binding.scope.questions.join('\n')],
    ['目标工作树', binding.target.path + '\n' + binding.target.identity],
    ['代码基准', binding.codeBase],
  ]);
  bindingRows(byId('review-version'), [
    ['决定 ID', decisionId],
    ['预览版本', revision],
    ['固定草稿', [binding.draft.path, binding.draft.commit, binding.draft.blob].join('\n')],
    ['目标树 HEAD', binding.target.head],
    ['调查会话', binding.agent + (binding.runId ? ' · ' + binding.runId : '')],
  ]);
  byId('review-draft').textContent = markdown;
  channelNotice.hidden = approvalChannel === 'workbench';
  approve.hidden = status !== 'pending' || approvalChannel !== 'workbench';
  approve.disabled = approving;
  receipt.textContent = status === 'stale' ? '预览已失效，请回 A 生成新预览。' : '';
  if (status === 'approved') {
    const who = source?.operator ? ' · ' + source.operator : '';
    receipt.textContent = '已批准于 ' + new Date(decidedAt).toLocaleString() + who;
  }
  details.hidden = false;
}

function clearPreview() {
  opening++;
  current = null;
  details.hidden = true;
}

async function openPreview(decisionId) {
  clearPreview();
  const attempt = opening;
  showFeedback('正在核对调查预览…');
  try {
    const preview = await request('review', repository, {decisionId});
    if (attempt !== opening) return;
    current = preview;
    const row = previews.find(item => item.decisionId === decisionId);
    if (row) row.status = preview.status;
    renderList();
    renderPreview(preview);
    title.focus();
    showFeedback();
  } catch (error) {
    if (attempt === opening) showFeedback(error.message, 'error');
  }
}

async function loadQueue() {
  const attempt = ++loading;
  clearPreview();
  previews = [];
  renderList();
  if (!repository) return;
  refresh.disabled = true;
  showFeedback('正在读取审批清单…');
  try {
    const [result, settings] = await Promise.all([
      request('list', repository),
      fetch('api/plugins').then(checkedJson),
    ]);
    if (attempt !== loading) return;
    channelNotice.hidden = settings.plugins.some(plugin => plugin.id === 'workbench-control' && plugin.enabled);
    previews = result.sort((a, b) =>
      (b.decidedAt ?? b.createdAt ?? '').localeCompare(a.decidedAt ?? a.createdAt ?? ''));
    renderList();
    showFeedback();
  } catch (error) {
    if (attempt === loading) showFeedback(error.message, 'error');
  } finally {
    if (attempt === loading) refresh.disabled = false;
  }
}

repositoryPicker.addEventListener('change', () => {
  repository = repositoryPicker.value;
  const url = new URL(location.href);
  url.searchParams.set('repository', repository);
  history.replaceState(null, '', url);
  filter = 'pending';
  loadQueue();
});
refresh.addEventListener('click', loadQueue);
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  clearPreview();
  showFeedback();
  renderList();
}));

approve.addEventListener('click', async () => {
  if (current?.status !== 'pending' || current.approvalChannel !== 'workbench' || approving) return;
  const preview = current, repo = repository;
  const {decisionId, revision} = preview;
  approving = true;
  approve.disabled = true;
  try {
    const result = await request('approve', repo, {decisionId, revision});
    if (repo !== repository) return;
    const row = previews.find(item => item.decisionId === decisionId);
    if (row) Object.assign(row, {status: 'approved', decidedAt: result.decidedAt});
    if (current === preview) {
      Object.assign(preview, result, {status: 'approved'});
      if (filter === 'pending') filter = 'approved';
      renderPreview(preview);
      showFeedback('已批准此版本，可由主会话按原决定派发。', 'ok');
    }
    renderList();
  } catch (error) {
    if (current === preview) {
      clearPreview();
      showFeedback(error.message + '。可刷新清单并重新回读。', 'error');
    }
  } finally {
    approving = false;
    approve.disabled = false;
  }
});

try {
  const {repositories} = await checkedJson(await fetch('api/repositories'));
  const requested = new URLSearchParams(location.search).get('repository');
  repository = repositories.find(repo => repo === requested) ??
    repositories.find(repo => repo.toLowerCase() === requested?.toLowerCase()) ?? repositories[0] ?? '';
  for (const repo of repositories) repositoryPicker.add(new Option(repo, repo));
  repositoryPicker.value = repository;
  repositoryPicker.disabled = !repository;
  refresh.disabled = !repository;
  await loadQueue();
} catch (error) {
  showFeedback(error.message, 'error');
}
