const byId = id => document.getElementById(id);
const repositoryPicker = byId('review-repository');
const refresh = byId('refresh-investigations');
const list = byId('review-list');
const empty = byId('review-empty');
const details = byId('review-detail');
const title = byId('review-title');
const conversation = byId('review-conversation');
const feedback = byId('review-feedback');
const channelNotice = byId('review-channel');
const labels = {pending: '待审批', approved: '已批准', stale: '已失效'};
const dispatchLabels = {delivered: '已派发', 'awaiting-session': '等待绑定会话', 'pending-reconciliation': '待核对'};
const approvalLabels = {'operator-workbench': '工作台', 'operator-main-agent': '任务主 Agent 会话'};
const hasConversation = globalThis.workbench?.has('communication') ?? Boolean(document.querySelector('a[href="/xieshu/communication/"]'));
let repository = '';
let filter = 'pending';
let previews = [];
let current;
let loading = 0;
let opening = 0;
let polling = false;

function showFeedback(message = '', status) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.className = 'feedback' + (status ? ' is-' + status : '');
}

async function checkedJson(response) {
  if (!response.ok) {
    const fallback = await response.json().catch(() => ({}));
    throw new Error(fallback?.error || `调查详情暂不可用（HTTP ${response.status}）`);
  }
  return await response.json();
}

// 详情页只回读。操作员可在任务对话审批卡或原主会话批准。
async function request(action, repo, data = {}) {
  return checkedJson(await fetch('api/investigations/' + action, {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({repository: repo, ...data}),
  }));
}

const timeOf = value => {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString();
};

// 回到所属任务对话；带审批卡序号时直接定位原审批事件。
const conversationUrl = (repo, threadId, sequence) => '/xieshu/communication/?repository=' + encodeURIComponent(repo) +
  '&thread=' + encodeURIComponent(threadId) + (sequence ? '#event-' + sequence : '');

function rowStatus(status) {
  const badge = document.createElement('span');
  badge.className = 'pill review-' + status;
  badge.textContent = labels[status];
  return badge;
}

function link(label, href) {
  const anchor = document.createElement('a');
  anchor.className = 'btn sm';
  anchor.textContent = label;
  anchor.href = href;
  return anchor;
}

function renderList() {
  document.querySelectorAll('[data-filter]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
  });
  list.replaceChildren();
  const visible = previews.filter(row => filter === 'all' || row.status === filter);
  empty.hidden = Boolean(visible.length);
  empty.textContent = !repository ? '请选择项目以查看调查。' : '没有符合筛选条件的调查。';
  for (const preview of visible) {
    const row = list.insertRow();
    row.insertCell().textContent = preview.objective;
    row.insertCell().textContent = preview.topic;
    row.insertCell().append(rowStatus(preview.status));
    row.insertCell().textContent = preview.findingsCount > 0 ? '已记录' : dispatchLabels[preview.dispatch] ?? preview.dispatch ?? '未派发';
    const date = preview.decidedAt ?? preview.createdAt;
    row.insertCell().textContent = date ? timeOf(date) : '—';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn sm';
    button.textContent = '回读';
    button.setAttribute('aria-label', '回读 ' + preview.objective);
    button.addEventListener('click', () => openPreview(preview.decisionId));
    const actions = row.insertCell();
    actions.append(button);
    if (hasConversation && preview.threadId) actions.append(link('任务对话', conversationUrl(repository, preview.threadId)));
  }
}

function bindingRows(element, values) {
  element.replaceChildren();
  for (const [label, value] of values) {
    if (!value) continue;
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = value;
    element.append(term, description);
  }
}

const lines = values => values.filter(Boolean).join('\n');

function renderPreview(preview) {
  const {binding, decisionId, revision, markdown, status, decidedAt, source, approvalChannel} = preview;
  const {dispatch, operationKey, receipt, delivery, startError, threadId, previewSequence} = preview;
  const findings = Array.isArray(preview.findings) ? preview.findings : [];
  const permissions = Array.isArray(binding.scope?.permissions) ? binding.scope.permissions : [];
  const questions = Array.isArray(binding.scope?.questions) ? binding.scope.questions : [];
  byId('review-state').replaceChildren(rowStatus(status));
  title.textContent = binding.scope.objective;
  bindingRows(byId('review-binding'), [
    ['主题', binding.topic],
    ['允许范围', permissions.join('\n')],
    ['待查问题', questions.join('\n')],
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
  const approver = approvalLabels[source?.type] ?? source?.principal ?? source?.type;
  bindingRows(byId('review-receipts'), [
    ['批准回执', status === 'approved' ? lines(['已批准于 ' + timeOf(decidedAt), approver]) + (previewSequence ? ' · 原审批事件 #' + previewSequence : '')
      : status === 'stale' ? '预览已失效，请回 A 生成新预览。' : '尚未批准。' + (approvalChannel === 'parallel' && hasConversation && threadId
        ? '请在所属任务对话的审批卡上点「批准调查」，或在原主会话确认。' : '请在任务主 Agent 会话确认。')],
    ['派发回执', !dispatch ? '' : lines([
      dispatch === 'awaiting-session' ? '正在等待绑定的任务会话在原 Run 派发' : dispatchLabels[dispatch] ?? dispatch,
      dispatch === 'awaiting-session' && (preview.waitingReason ?? preview.reason),
      operationKey && '操作键 ' + operationKey,
      delivery && 'Run ' + delivery.runId + ' · Task ' + delivery.taskId + ' · Dispatch ' + delivery.dispatchId,
      receipt?.requestId && '原请求 ' + receipt.requestId,
      startError,
    ])],
    ['调查结果', findings.length ? findings.map(finding => finding.path + (finding.returnToA ? '（边界有变，回到 A）' : '')).join('\n') : '尚无记录'],
  ]);
  byId('review-draft').textContent = markdown;
  // 历史决定仍可回读；只有关联了任务对话的决定能回到原审批事件。
  conversation.hidden = !threadId || !hasConversation;
  conversation.href = threadId ? conversationUrl(repository, threadId, previewSequence) : '#';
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
    history.replaceState(null,'','?' + new URLSearchParams({repository, decision:decisionId}));
    const row = previews.find(item => item.decisionId === decisionId);
    if (row) Object.assign(row, {status: preview.status, dispatch: preview.dispatch, findingsCount: (preview.findings ?? []).length});
    renderList();
    renderPreview(preview);
    title.focus();
    showFeedback();
  } catch (error) {
    if (attempt === opening) showFeedback(error.message, 'error');
  }
}

// 从任务对话的审批卡进来时带上 decision：清单读回后直接打开这份决定。


function updateQueue(rows) {
  rows.sort((a, b) => (b.decidedAt ?? b.createdAt ?? '').localeCompare(a.decidedAt ?? a.createdAt ?? ''));
  if (JSON.stringify(rows) === JSON.stringify(previews)) return;
  previews = rows;
  renderList();
}

function needsRefresh(item) {
  return item.status === 'pending' || item.dispatch === 'awaiting-session' || item.dispatch === 'pending-reconciliation' ||
    (item.dispatch === 'delivered' && (item.findings?.length ?? item.findingsCount) === 0);
}

async function refreshProgress() {
  const selected = current;
  if (document.visibilityState !== 'visible' || refresh.disabled || polling) return;
  if (!previews.some(needsRefresh) && !(selected && needsRefresh(selected))) return;
  const attempt = loading;
  polling = true;
  try {
    const rows = await request('list', repository);
    if (attempt !== loading) return;
    updateQueue(rows);
    const row = selected && rows.find(item => item.decisionId === selected.decisionId);
    if (!row || selected !== current) return;
    if (row.status === selected.status && row.dispatch === selected.dispatch && row.dispatch !== 'awaiting-session' &&
        (row.findingsCount ?? 0) === (selected.findings ?? []).length) return;
    const preview = await request('review', repository, {decisionId: row.decisionId});
    if (selected !== current) return;
    current = preview;
    renderPreview(preview);
  } catch {
    // 后台回读失败时保留上次的回执，下次可见时继续回读。
  } finally {
    polling = false;
  }
}

async function loadQueue() {
  const attempt = ++loading;
  const decisionToOpen = current?.decisionId ?? new URLSearchParams(location.search).get('decision');
  clearPreview();
  previews = [];
  renderList();
  if (!repository) return;
  refresh.disabled = true;
  showFeedback('正在读取调查清单…');
  try {
    const [result, {channel}] = await Promise.all([
      request('list', repository),
      fetch('api/channel').then(checkedJson),
    ]);
    if (attempt !== loading) return;
    channelNotice.hidden = !hasConversation || channel !== 'parallel';
    updateQueue(result);
    showFeedback();
    const target = decisionToOpen && previews.find(item => item.decisionId === decisionToOpen);
    if (target) {
      if (filter !== 'all' && filter !== target.status) {
        filter = target.status;
        renderList();
      }
      await openPreview(target.decisionId);
    }
  } catch (error) {
    if (attempt === loading) showFeedback(error.message, 'error');
  } finally {
    if (attempt === loading) refresh.disabled = false;
  }
}

repositoryPicker.addEventListener('change', () => {
  if (globalThis.workbench) return location.assign(workbench.href('investigations',repositoryPicker.value));
  repository = repositoryPicker.value;
  const url = new URL(location.href);
  url.searchParams.set('repository', repository);
  url.searchParams.delete('decision');
  history.replaceState(null, '', url);
  filter = 'pending';
  loadQueue();
});
refresh.addEventListener('click', loadQueue);
document.addEventListener('visibilitychange', refreshProgress);
setInterval(refreshProgress, 3000);
document.querySelectorAll('[data-filter]').forEach(button => button.addEventListener('click', () => {
  filter = button.dataset.filter;
  history.replaceState(null,'',repository ? '?' + new URLSearchParams({repository}) : location.pathname);
  clearPreview();
  showFeedback();
  renderList();
}));

try {
  const {repositories} = await checkedJson(await fetch('api/repositories'));
  const params = new URLSearchParams(location.search);
  const requested = params.get('repository');
  repository = repositories.find(repo => repo === requested) ??
    repositories.find(repo => repo.toLowerCase() === requested?.toLowerCase()) ?? (requested || globalThis.workbench ? '' : repositories[0]) ?? '';
  if (!repository) repositoryPicker.add(new Option(requested ? '该项目暂无调查权限' : '请选择项目', ''));
  for (const repo of repositories) repositoryPicker.add(new Option(repo, repo));
  repositoryPicker.value = repository;
  repositoryPicker.disabled = !repositories.length;
  refresh.disabled = !repository;
  await loadQueue();
} catch (error) {
  showFeedback(error.message, 'error');
}
