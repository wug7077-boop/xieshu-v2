import { hookLabel, mountRules } from './gate-rules.js';

const q = selector => document.querySelector(selector);
const repository = q('#precommit-repository');
const worktree = q('#precommit-identity');
const task = q('#gate-task');
const buttons = [...document.querySelectorAll('[data-precommit-action]')];
const allowlist = {paths: q('#gate-allowlist-paths'), enabled: q('#gate-allowlist-enabled'),
  save: q('[data-gate-allowlist="save"]')};
const names = {enable: '启用检查', disable: '禁用检查', uninstall: '卸载检查'};
const headings = {projects: '选择项目', trees: '选择工作树', tasks: '选择工单或 Run'};
const renderRules = mountRules();
const state = {};
let rows = [];
let tasks = new Map();
let changing = false;
let savingAllowlist = false;
let projectRequest;
let hookRequest;
let taskRequest;
const page = new AbortController();

function query(path, values) {
  return path + '?' + new URLSearchParams(values);
}

async function request(endpoint, signal, body) {
  const response = await fetch(endpoint, {
    signal,
    ...(body && {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function notice(id, text, failed = false) {
  const node = q('#' + id);
  node.textContent = text ?? '';
  node.dataset.state = failed ? 'error' : 'ok';
}

function options(select, placeholder, values) {
  const current = select.value;
  select.replaceChildren(new Option(placeholder, ''),
    ...values.map(([value, label]) => new Option(label, value)));
  select.value = [...select.options].some(option => option.value === current) ? current : '';
}

function fillAllowlist(setting) {
  allowlist.paths.value = setting.paths.join('\n');
  allowlist.enabled.checked = setting.enabled;
}

function render() {
  const {hook, hookError} = state;
  const busy = changing || savingAllowlist;
  const writable = rows.some(row => row.repository === repository.value && row.state === 'active');
  const configurable = Boolean(state.project);
  repository.disabled = busy || !rows.length;
  worktree.disabled = busy || worktree.options.length === 1;
  task.disabled = busy || !tasks.size;
  allowlist.paths.disabled = savingAllowlist || !configurable;
  allowlist.enabled.disabled = savingAllowlist || !configurable;
  allowlist.save.disabled = busy || !configurable;
  q('#precommit-report').hidden = !hook;
  q('#precommit-check').textContent = hook?.check ?? '';
  q('#precommit-intended').textContent = hook ? hookLabel(hook.intended) : '';
  q('#precommit-effective').textContent = hook ? hookLabel(hook.effective) : '';
  for (const button of buttons) {
    const action = button.dataset.precommitAction;
    button.disabled = busy || !worktree.value || (action !== 'status' && (!hook ||
      (action === 'enable' ? !writable || !hook.canEnable || hook.effective === 'enabled' : hook.intended === 'uninstalled')));
  }
  notice('precommit-notice', hookError || state.hookMessage || hook?.reason, Boolean(hookError));
  renderRules(state);
}

function taskLabel(row) {
  const id = row.issue ? '#' + row.issue : row.workflowId;
  return row.runId ? id + ' · ' + row.workflowId + ' · ' + row.runId.slice(0, 8) : id + ' · 项目登记';
}

function updateTasks() {
  const registered = new Map((state.project?.tasks ?? []).map(row => [row.workflowId, row]));
  tasks = new Map([
    ...[...registered].map(([id, row]) => [id, row]),
    ...(state.deliveries?.runs ?? []).map(row => [
      row.workflowId + '/' + row.runId,
      {...registered.get(row.workflowId), ...row, issue: row.issue ?? registered.get(row.workflowId)?.issue},
    ]),
  ]);
  options(task, headings.tasks, [...tasks].map(([key, row]) => [key, taskLabel(row)]));
  if (task.value) state.task = tasks.get(task.value);
  const evidence = state.deliveries;
  notice('task-notice', [state.projectError, evidence?.reason || (evidence?.status === 'missing'
    ? '没有可读取的交付 Run。' : evidence?.status === 'loading' ? '正在查找交付 Run…' : '')].filter(Boolean).join(' '),
    Boolean(state.projectError || evidence?.status === 'unavailable'));
  render();
}

async function loadProject() {
  projectRequest?.abort();
  hookRequest?.abort();
  taskRequest?.abort();
  const scope = projectRequest = new AbortController();
  const selected = repository.value;
  Object.assign(state, {project: null, projectError: null, hook: null, hookError: null, task: null, run: null,
    hookMessage: selected ? '正在读取工作树…' : '', deliveries: selected ? {status:'loading'} : null});
  fillAllowlist({enabled: false, paths: []});
  notice('gate-allowlist-notice', selected ? '' : '请选择接入项目，读取当前的路径白名单。');
  options(worktree, headings.trees, []);
  updateTasks();
  if (!selected) return;
  const values = {repository: selected};
  const read = async (endpoint, accept, reject) => {
    try {
      const result = await request(query(endpoint, values), scope.signal);
      if (!scope.signal.aborted) accept(result);
    } catch (error) {
      if (!scope.signal.aborted) reject(error.message);
    }
  };
  await Promise.all([
    read('api/gate-context', result => {
      state.project = result;
      fillAllowlist(result.pathAllowlist);
      updateTasks();
    }, reason => {
      state.projectError = reason;
      updateTasks();
    }),
    read('api/precommit-worktree', result => {
      options(worktree, headings.trees, result.map(row => [row.identity, row.name || row.branch]));
      state.hookMessage = result.length ? '' : '此项目没有可选的工作树。';
      render();
    }, reason => {
      state.hookError = reason;
      state.hookMessage = '';
      render();
    }),
    read('api/gate-deliveries', result => {
      state.deliveries = result;
      updateTasks();
    }, reason => {
      state.deliveries = {status:'unavailable', reason};
      updateTasks();
    }),
  ]);
}

async function updateHook(action) {
  const values = {repository: repository.value, identity: worktree.value};
  const read = action === 'status';
  if (changing) return;
  if (!read && (!values.identity ||
      !window.confirm(names[action] + ' · ' + values.repository + ' · ' + worktree.selectedOptions[0].textContent + '？'))) return;

  hookRequest?.abort();
  const scope = hookRequest = new AbortController();
  state.hook = null;
  state.hookError = null;
  state.hookMessage = values.identity ? '正在读取工作树的检查状态…' : '';
  changing = !read;
  render();
  if (!values.identity) return;
  const endpoint = 'api/precommit-worktree';
  try {
    const result = await (read ? request(query(endpoint, values), scope.signal)
      : request(endpoint, scope.signal, {...values, action, confirmed:true}));
    if (scope.signal.aborted) return;
    state.hook = result;
    state.hookMessage = result.reason || (read ? '' : '操作已完成。');
  } catch (error) {
    if (scope.signal.aborted) return;
    state.hookError = error.message;
    state.hookMessage = '';
  } finally {
    if (!scope.signal.aborted) {
      changing = false;
      render();
    }
  }
}

async function loadRun() {
  taskRequest?.abort();
  const scope = taskRequest = new AbortController();
  const selected = state.task = tasks.get(task.value);
  state.run = selected?.runId ? {status:'loading'} : null;
  render();
  if (!selected?.runId) return;
  try {
    const {workflowId, runId, issue} = selected;
    const result = await request(query('api/gate-run', {repository:repository.value, workflowId, runId}), scope.signal);
    if (scope.signal.aborted) return;
    state.run = result.status === 'available' && issue !== undefined &&
      result.issue !== issue && !(result.issue === undefined && state.task?.policy)
      ? {status:'unavailable', reason:'所选 Run 与工单绑定不符'} : result;
  } catch (error) {
    if (scope.signal.aborted) return;
    state.run = {status:'unavailable', reason:error.message};
  }
  render();
}

/** 保存只改所选项目的白名单开关与清单，不触碰工作树 Hook 和其他项目设置。 */
async function saveAllowlist() {
  const selected = repository.value;
  const enabled = allowlist.enabled.checked;
  if (savingAllowlist || !state.project) return;
  if (!window.confirm('保存路径白名单 · ' + selected + ' · ' + (enabled ? '开启' : '关闭') +
      '？只影响之后登记的新普通工单。')) return;
  savingAllowlist = true;
  render();
  try {
    const result = await request('api/gate-allowlist', page.signal,
      {repository: selected, enabled, paths: allowlist.paths.value, confirmed: true});
    state.project = {...state.project, pathAllowlist: result.pathAllowlist};
    fillAllowlist(result.pathAllowlist);
    notice('gate-allowlist-notice', '已保存：严格白名单' + (result.pathAllowlist.enabled ? '开启' : '关闭') +
      '，只影响之后登记的新普通工单。');
  } catch (error) {
    // 保留页面上的编辑内容以便修正；登记中的原配置没有被覆盖。
    notice('gate-allowlist-notice', error.message + ' 原配置未被覆盖，刷新页面可回读。', true);
  } finally {
    savingAllowlist = false;
    render();
  }
}

async function init() {
  render();
  notice('project-notice', '正在读取接入项目…');
  try {
    rows = (await request('api/projects', page.signal)).filter(row => ['active', 'paused'].includes(row.state));
    options(repository, headings.projects, rows.map(row => [row.repository, row.repository]));
    notice('project-notice', rows.length ? '' : '当前没有已验收的接入项目。');
    notice('gate-allowlist-notice', rows.length ? '请选择接入项目，读取当前的路径白名单。' : '');
    if (repository.value) void loadProject();
  } catch (error) {
    if (!page.signal.aborted) notice('project-notice', error.message, true);
  }
  render();
}

repository.onchange = () => void loadProject();
worktree.onchange = () => {
  task.value = '';
  void loadRun();
  void updateHook('status');
};
task.onchange = () => void loadRun();
for (const button of buttons) button.onclick = () => void updateHook(button.dataset.precommitAction);
allowlist.save.onclick = () => void saveAllowlist();

window.addEventListener('pagehide', () => {
  page.abort();
  projectRequest?.abort();
  hookRequest?.abort();
  taskRequest?.abort();
});
window.addEventListener('pageshow', event => {
  if (event.persisted) location.reload();
});

void init();
