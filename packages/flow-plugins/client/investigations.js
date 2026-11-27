const repository = new URLSearchParams(location.search).get('repository');
const byId = id => document.getElementById(id);
const login = byId('operator-login');
const password = byId('operator-token');
const list = byId('review-list');
const details = byId('review-detail');
const fields = byId('review-binding');
const title = byId('review-title');
const approve = byId('approve-investigation');
const receipt = byId('review-receipt');
const feedback = byId('review-feedback');
let token;
let current;
let opening = 0;
let previews = [];

byId('review-repository').textContent = repository || '请先在流程插件页选择仓库';
login.hidden = !repository;

function showFeedback(message, status) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.className = 'feedback' + (status ? ' is-' + status : '');
}

async function request(action, data = {}, credential = token) {
  const response = await fetch('api/investigations/' + action, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + credential},
    body: JSON.stringify({repository, ...data}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '调查审批暂不可用');
  return result;
}

function bindingRow(label, value) {
  const term = document.createElement('dt');
  term.textContent = label;
  const description = document.createElement('dd');
  description.textContent = value;
  fields.append(term, description);
}

function showReceipt(source, decidedAt) {
  approve.hidden = Boolean(source);
  receipt.textContent = source ? `已批准调查 · ${source.operator ?? '原放行记录'} · ${new Date(decidedAt).toLocaleString()}` : '';
}

async function openPreview(decisionId) {
  const attempt = ++opening;
  current = null;
  details.hidden = true;
  showFeedback('正在核对调查预览…');
  try {
    const preview = await request('review', {decisionId});
    if (attempt !== opening) return;
    current = preview;
    const {binding, revision, markdown, source, decidedAt} = preview;
    title.textContent = binding.topic + ' · ' + decisionId;
    fields.replaceChildren();
    bindingRow('调查目标', binding.scope.objective);
    bindingRow('允许的范围', binding.scope.permissions.join('\n'));
    bindingRow('待查问题', binding.scope.questions.join('\n'));
    bindingRow('目标工作树', binding.target.path + '\n' + binding.target.identity + '\n' + binding.target.head);
    bindingRow('代码基准', binding.codeBase);
    bindingRow('固定草稿', [binding.draft.path, binding.draft.commit, binding.draft.blob].join('\n'));
    bindingRow('调查会话', binding.agent + (binding.runId ? ' · ' + binding.runId : ''));
    bindingRow('预览版本', revision);
    byId('review-draft').textContent = markdown;
    showReceipt(source, decidedAt);
    details.hidden = false;
    title.focus();
    showFeedback('');
  } catch (error) {
    if (attempt === opening) showFeedback(error.message, 'error');
  }
}

function renderList(previews) {
  list.replaceChildren();
  if (previews.length === 0) {
    list.textContent = '本仓暂无可回读的调查预览。';
    return;
  }
  for (const preview of previews) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn review-link';
    button.textContent = `${preview.approved ? '已批准' : '待批准'} · ${preview.topic} · ${preview.objective}（${preview.decisionId}）`;
    button.addEventListener('click', () => openPreview(preview.decisionId));
    list.append(button);
  }
}

login.addEventListener('submit', async event => {
  event.preventDefault();
  const submit = login.querySelector('button');
  submit.disabled = true;
  const credential = password.value.trim();
  password.value = '';
  try {
    previews = await request('list', {}, credential);
    token = credential;
    renderList(previews);
    list.hidden = false;
    login.hidden = true;
    showFeedback('');
    if (previews.length === 1) await openPreview(previews[0].decisionId);
    else list.querySelector('button')?.focus();
  } catch (error) {
    showFeedback(error.message, 'error');
    password.focus();
  } finally {
    submit.disabled = false;
  }
});

approve.addEventListener('click', async () => {
  if (!current || current.source) return;
  const preview = current;
  const {decisionId, revision} = preview;
  approve.disabled = true;
  try {
    const result = await request('approve', {decisionId, revision});
    preview.source = result.source;
    if (current === preview) {
      showReceipt(result.source, result.decidedAt);
      showFeedback('已批准此版本，可以从主会话派发调查。', 'ok');
    }
    previews.find(item => item.decisionId === decisionId).approved = true;
    renderList(previews);
  } catch (error) {
    if (current === preview) showFeedback(error.message, 'error');
  } finally {
    approve.disabled = false;
  }
});
