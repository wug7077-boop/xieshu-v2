const q = (selector) => document.querySelector(selector);
let rows = [];
const repositoryOf = (row) => row.repository;

async function request(body, endpoint) {
  const response = await fetch(endpoint, body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

const smokePanel = q('#precommit-smoke');
const smokeButtons = [...smokePanel.querySelectorAll('[data-smoke-action]')];
const smokeLabels = {
  uninstalled: '未安装',
  enabled: '已启用',
  disabled: '已禁用',
  unavailable: '不可用',
  invalid: '配置无效',
};
let smokeTrial = null;
let smokeLoading = false;

async function refreshSmoke(action) {
  if (smokeLoading) return;
  smokeLoading = true;
  const notice = q('#smoke-notice');
  for (const button of smokeButtons) button.disabled = true;
  notice.hidden = false;
  notice.dataset.state = 'ok';
  notice.textContent = '正在读取试验状态…';
  try {
    const result = await request(action === 'status' ? undefined : { action }, 'api/precommit-smoke');
    smokeTrial = result;
    q('#smoke-report').hidden = !result;
    if (result) {
      const { check, intended, effective } = result.status;
      q('#smoke-check').textContent = check;
      q('#smoke-intended').textContent = smokeLabels[intended];
      q('#smoke-effective').textContent = smokeLabels[effective];
      q('#smoke-target').textContent = result.target;
      q('#smoke-sibling').textContent = result.sibling;
    }
    notice.textContent = {
      init: '临时试验已创建。',
      enable: '启用操作已完成。',
      disable: '禁用操作已完成。',
      uninstall: '卸载操作已完成。',
      status: result ? '状态已刷新。' : '请先创建临时试验。',
    }[action];
  } catch (error) {
    notice.textContent = error.message || '无法读取提交前检查试验。';
    notice.dataset.state = 'error';
  } finally {
    smokeLoading = false;
    for (const button of smokeButtons) {
      const command = button.dataset.smokeAction;
      const status = smokeTrial?.status;
      if (command === 'init') button.disabled = Boolean(smokeTrial);
      else if (command !== 'status') {
        button.disabled = !status || ((command === 'disable' || command === 'uninstall') &&
          status.intended === 'uninstalled' && status.effective === 'uninstalled');
      } else button.disabled = false;
    }
  }
}

for (const button of smokeButtons) {
  button.onclick = () => void refreshSmoke(button.dataset.smokeAction);
}
smokePanel.addEventListener('toggle', () => {
  if (smokePanel.open) void refreshSmoke('status');
});

const precommitPanel = q('#precommit-worktree');
const precommitRepository = q('#precommit-repository');
const precommitIdentity = q('#precommit-identity');
const precommitButtons = [...precommitPanel.querySelectorAll('[data-precommit-action]')];
const precommitNames = { enable: '启用检查', disable: '禁用检查', uninstall: '卸载检查' };
let precommitReport;
let precommitLoading = false;

function precommitNotice(text, failed = false) {
  const notice = q('#precommit-notice');
  notice.textContent = text;
  notice.hidden = !text;
  notice.dataset.state = failed ? 'error' : 'ok';
}

function renderPrecommit() {
  const report = precommitReport;
  const writable = rows.find(row => repositoryOf(row) === precommitRepository.value)?.state === 'active';
  q('#precommit-report').hidden = !report;
  if (report) {
    q('#precommit-check').textContent = report.check;
    q('#precommit-intended').textContent = smokeLabels[report.intended];
    q('#precommit-effective').textContent = smokeLabels[report.effective];
  }
  precommitRepository.disabled = precommitLoading;
  precommitIdentity.disabled = precommitLoading || precommitIdentity.options.length === 1;
  for (const button of precommitButtons) {
    const action = button.dataset.precommitAction;
    if (action === 'status') button.disabled = precommitLoading || !precommitIdentity.value;
    else if (action === 'enable') button.disabled = precommitLoading || !writable || !report?.canEnable || report.effective === 'enabled';
    else button.disabled = precommitLoading || !report || report.intended === 'uninstalled';
  }
}

async function loadPrecommitWorktrees() {
  precommitIdentity.replaceChildren(new Option('选择工作树', ''));
  precommitReport = null;
  const repository = precommitRepository.value;
  precommitLoading = Boolean(repository);
  precommitNotice(repository ? '正在读取工作树…' : '');
  renderPrecommit();
  if (!repository) return;
  try {
    const query = new URLSearchParams({repository});
    const trees = await request(undefined, 'api/precommit-worktree?' + query);
    for (const tree of trees) precommitIdentity.add(new Option(tree.name || tree.branch, tree.identity));
    precommitNotice(trees.length ? '' : '此项目没有可选的工作树。');
  } catch (error) {
    precommitNotice(error.message, true);
  } finally {
    precommitLoading = false;
    renderPrecommit();
  }
}

async function updatePrecommit(action) {
  const repository = precommitRepository.value;
  const identity = precommitIdentity.value;
  if (precommitLoading || !repository || !identity) return;
  const read = action === 'status';
  const name = precommitIdentity.selectedOptions[0].textContent;
  if (!read && !window.confirm(precommitNames[action] + ' · ' + repository + ' · ' + name + '？')) return;
  precommitLoading = true;
  precommitReport = null;
  renderPrecommit();
  precommitNotice('正在读取工作树的检查状态…');
  try {
    const endpoint = 'api/precommit-worktree';
    precommitReport = read
      ? await request(undefined, endpoint + '?' + new URLSearchParams({repository, identity}))
      : await request({action, repository, identity, confirmed:true}, endpoint);
    precommitNotice(precommitReport.reason || (read ? '' : '操作已完成。'));
  } catch (error) {
    precommitNotice(error.message, true);
  } finally {
    precommitLoading = false;
    renderPrecommit();
  }
}

function renderPrecommitProjects() {
  const previous = precommitRepository.value;
  precommitRepository.replaceChildren(new Option('选择项目', ''));
  for (const row of rows.filter(row => ['active', 'paused'].includes(row.state))) {
    const repository = repositoryOf(row);
    precommitRepository.add(new Option(repository, repository));
  }
  precommitRepository.value = [...precommitRepository.options].some(option => option.value === previous) ? previous : '';
  if (precommitRepository.value !== previous) void loadPrecommitWorktrees();
  else renderPrecommit();
}
async function loadProjects() {
  precommitLoading = true;
  renderPrecommit();
  try {
    rows = await request(undefined, 'api/projects');
    renderPrecommitProjects();
    if (!rows.length) precommitNotice('当前没有已验收的接入项目。');
  } catch (error) {
    precommitNotice(error.message, true);
  } finally {
    precommitLoading = false;
    renderPrecommit();
  }
}
precommitRepository.onchange = () => void loadPrecommitWorktrees();
precommitIdentity.onchange = () => {
  precommitReport = null;
  if (precommitIdentity.value) void updatePrecommit('status');
  else { precommitNotice(''); renderPrecommit(); }
};
for (const button of precommitButtons) button.onclick = () => void updatePrecommit(button.dataset.precommitAction);

void loadProjects();
