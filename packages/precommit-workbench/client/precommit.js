import {deliverySummary, hookLabel, originalWorktree, originalWorktreeNote, policyRecord, projectEntries, ruleState, rules,
  stages, worktreeEntries} from './gate-rules.js';
import {locationOf, readLocation} from './gate-location.js';

const q = selector => document.querySelector(selector);
const repository = q('#precommit-repository');
const worktree = q('#precommit-identity');
const task = q('#gate-task');
const tabs = [...document.querySelectorAll('[role=tab][data-view]')];
const buttons = [...document.querySelectorAll('[data-precommit-action]')];
const allowlist = {paths: q('#gate-allowlist-paths'), enabled: q('#gate-allowlist-enabled'),
  save: q('[data-gate-allowlist="save"]')};
// 页面元素的 id 用连字符：eventBox 对应 #recap-event-box。
const nodes = (prefix, keys) => Object.fromEntries(keys.map(key => [key, q('#' + prefix + key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase()))]));
const recap = nodes('recap-', ['phase', 'title', 'reason', 'others', 'facts', 'run', 'tree', 'sha', 'pr', 'policy',
  'event', 'jump', 'eventBox', 'eventTitle', 'eventDetail', 'eventNext', 'eventLink']);
const hookCard = nodes('precommit-', ['tree', 'issue', 'sourceConfig', 'stagedDiffIntended', 'stagedDiffEffective',
  'blockDirectPushIntended', 'blockDirectPushEffective']);
const configButton = q('[data-worktree-config="on"]');
const ruleTitles = {'staged-diff': '暂存差异检查', 'block-direct-push': '直接推送阻断'};
const names = {enable: '启用', disable: '禁用', uninstall: '卸载整树的 Hook'};
const done = {enable: '已启用', disable: '已禁用', uninstall: '已卸载整树的 Hook'};
const headings = {projects: '选择项目', trees: '选择工作树', tasks: '选择工单或 Run'};
// 「真实交付」页装配在本宿主时，证据事件才能点过去；没有装配就只显示事件号，不留空链接。
const deliveriesPage = Boolean(document.querySelector('.wb-menu a[href="/xieshu/experiments/deliveries"]'));
const state = {};
let rows = [];
let tasks = new Map();
let current = readLocation(location.search);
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

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function options(select, placeholder, values, value) {
  select.replaceChildren(new Option(placeholder, ''),
    ...values.map(([key, label]) => new Option(label, key)));
  select.value = values.some(([key]) => key === value) ? value : '';
}

function fillAllowlist(setting) {
  allowlist.paths.value = setting.paths.join('\n');
  allowlist.enabled.checked = setting.enabled;
}

function taskLabel(row) {
  const id = row.issue ? '#' + row.issue : row.workflowId;
  return row.runId ? id + ' · ' + row.workflowId + ' · ' + row.runId.slice(0, 8) : id + ' · 项目登记';
}

const taskKey = () => current.workflowId ? (current.runId ? current.workflowId + '/' + current.runId : current.workflowId) : null;

function showView(view, focus = false) {
  for (const tab of tabs) {
    const selected = tab.dataset.view === view;
    tab.setAttribute('aria-selected', String(selected));
    tab.tabIndex = selected ? 0 : -1;
    q('#view-' + tab.dataset.view).hidden = !selected;
    if (selected && focus) tab.focus();
  }
}

/** 证据链接指向所选 Run 的确切事件，沿用「真实交付」页的地址约定。 */
function eventLink(run, eventId, label) {
  const link = element('a', label);
  if (deliveriesPage) link.href = '/xieshu/experiments/deliveries?' + new URLSearchParams(
    {delivery: run.workflowId, event: eventId, runId: run.runId, repo: current.repository});
  else link.className = 'plain';
  return link;
}

function eventRow(run, events) {
  const row = element('div', '', 'wide rule-events');
  const links = element('dd');
  for (const eventId of events) links.append(eventLink(run, eventId, '事件 #' + eventId), ' ');
  row.append(element('dt', '原 Run 事件'), links);
  return row;
}

/** 每个视图按目录各建一份条目；展开状态留在节点上，重读数据时只更新内容。 */
function mountRules(container, catalog, paint) {
  return catalog.map(rule => {
    const node = element('details', '', 'rule');
    node.dataset.rule = rule.id + '@' + rule.stage;
    const summary = element('summary', '', 'rule-columns');
    const title = element('span', '', 'rule-title');
    title.append(element('strong', rule.name), element('span', rule.purpose, 'rule-purpose'));
    const chip = element('span', '', 'rule-tag rule-status');
    const effect = element('span', rule.effect[0], 'rule-tag');
    effect.dataset.tone = rule.effect[1];
    const tags = element('span', '', 'rule-tags');
    const body = element('dl', '', 'rule-body');
    tags.append(chip, effect);
    summary.append(element('span', stages[rule.stage] ?? rule.stage, 'rule-stage'), title, tags);
    node.append(summary, body);
    q(container).append(node);
    return {rule, node, chip, body, paint: view => paint({node, chip, body}, view)};
  });
}

function paintEntry({node, chip, body}, view) {
  node.classList.toggle('rule-current', Boolean(view.highlighted));
  chip.textContent = view.status?.label ?? '';
  chip.dataset.tone = view.status?.tone ?? '';
  chip.hidden = !view.status;
  body.replaceChildren(...view.facts.map(([key, value, wide]) => {
    const pair = element('div', '', typeof wide === 'string' ? wide : wide ? 'wide' : '');
    pair.append(element('dt', key), element('dd', value));
    return pair;
  }));
}

const deliveryList = mountRules('#delivery-rules', rules, (parts, entry) => {
  const {current, events, ...view} = entry;
  paintEntry(parts, view);
  if (entry.events.length) parts.body.append(eventRow(state.run, entry.events));
});
const projectCatalog = rules.filter(rule => rule.scope === 'project');
const projectList = mountRules('#project-rules', projectCatalog, (parts, entry) =>
  paintEntry(parts, {status: {label: entry.summary[0], tone: entry.summary[1]}, facts: entry.facts}));
const hookList = mountRules('#hook-rules', rules.filter(rule => rule.scope === 'worktree'), (parts, entry) => paintEntry(parts, entry));
// 白名单编辑沿用已验证的表单：整块挪进声明了编辑能力的条目里。
const editor = q('#gate-allowlist-editor');
projectList.find(item => item.rule.edit === 'allowlist').body.after(editor);
editor.hidden = false;

function renderRecap({kind, phase, title, reason, rule, event, others}) {
  const {run} = state;
  const available = run?.status === 'available';
  recap.phase.textContent = phase ?? '';
  recap.phase.dataset.tone = {block: 'bad', wait: 'warn', pass: 'ok'}[kind] ?? '';
  recap.phase.hidden = !phase;
  recap.title.textContent = title;
  recap.reason.textContent = reason;
  recap.others.textContent = others.length
    ? '另有阻断：' + others.map(entry => entry.rule.title + '（' + entry.stage + '）').join('、') + '，在下方逐条展开核对。' : '';
  recap.facts.hidden = !available;
  recap.jump.disabled = !available;
  if (available) {
    recap.run.textContent = (run.issue ? '#' + run.issue + ' · ' : '') + run.workflowId + '\n' + run.runId;
    recap.tree.textContent = originalWorktreeNote(state);
    recap.sha.textContent = run.candidateSha || '暂无候选 SHA';
    const link = run.pr && element('a', 'PR #' + Number(run.pr.split('/').at(-1)), 'mono');
    if (link) link.href = run.pr;
    recap.pr.replaceChildren(...(link ? [link] : ['尚未创建']));
    recap.policy.textContent = policyRecord(state);
  }
  // 换了一条证据就收起上一条；同一条证据重读时保留展开状态。
  if (!event || recap.event.dataset.event !== String(event.eventId)) {
    recap.eventBox.hidden = true;
    recap.event.setAttribute('aria-expanded', 'false');
  }
  recap.event.hidden = !event;
  if (event) {
    recap.event.dataset.event = event.eventId;
    recap.event.textContent = (kind === 'pass' ? '查看回执事件 #' : '查看证据事件 #') + event.eventId;
    recap.eventTitle.textContent = event.title;
    recap.eventDetail.textContent = event.detail;
    recap.eventNext.textContent = event.next;
    recap.eventLink.replaceChildren(...(deliveriesPage ? [eventLink(run, event.eventId, '在「真实交付」中打开事件 #' + event.eventId)] : []));
  }
  return rule;
}

/** 卡片与下方规则清单共用同一份工作树投影：两条本地规则各显示配置意图与实际状态。 */
function renderHookCard(local) {
  const {hook, hookConfig} = state;
  const selected = (state.trees ?? []).find(row => row.identity === current.identity);
  hookCard.tree.textContent = selected ? selected.name || selected.branch : '未选择工作树';
  hookCard.issue.textContent = hook ? hook.pathPolicy?.taskId ?? '未绑定工单' : '—';
  hookCard.sourceConfig.textContent = !current.repository ? '请选择接入项目' : hookConfig
    ? (hookConfig.worktreeConfig ? '已开启 · ' : '未开启 · ') + hookConfig.sourceRepo +
      (hookConfig.worktreeConfig ? '' : '\n未开启时工作树装不上 Hook，派工也会跳过自动挂载。')
    : state.hookConfigError ?? '正在读取…';
  const cells = {'staged-diff': ['stagedDiffIntended', 'stagedDiffEffective'],
    'block-direct-push': ['blockDirectPushIntended', 'blockDirectPushEffective']};
  for (const [id, [intended, effective]] of Object.entries(cells)) {
    const currentRule = hook && ruleState(state, id);
    hookCard[intended].textContent = currentRule ? hookLabel(currentRule.intended) : '—';
    const view = local.find(entry => entry.rule.id === id).status;
    hookCard[effective].textContent = view.label;
    hookCard[effective].dataset.tone = selected ? view.tone : '';
  }
}

function render() {
  const {hook, hookError, trees} = state;
  const busy = changing || savingAllowlist;
  const writable = rows.some(row => row.repository === current.repository && row.state === 'active');
  const configurable = Boolean(state.project);
  const evidence = state.deliveries;
  const local = worktreeEntries(hookList.map(item => item.rule), state);
  options(repository, headings.projects, rows.map(row => [row.repository, row.repository]), current.repository);
  options(worktree, headings.trees, (trees ?? []).map(row => [row.identity, row.name || row.branch]), current.identity);
  options(task, headings.tasks, [...tasks].map(([key, row]) => [key, taskLabel(row)]), taskKey());
  repository.disabled = busy || !rows.length;
  worktree.disabled = busy || !trees?.length;
  task.disabled = busy || !tasks.size;
  allowlist.paths.disabled = savingAllowlist || !configurable;
  allowlist.enabled.disabled = savingAllowlist || !configurable;
  allowlist.save.disabled = busy || !configurable;
  // 两条规则各自启停：已启用的不能再启用，未设置或已停用的不能再停用；两条都未设置时整树无可卸载。
  for (const button of buttons) {
    const action = button.dataset.precommitAction;
    const rule = hook && ruleState(state, button.dataset.rule);
    button.disabled = busy || !current.identity || (action !== 'status' && (!hook ||
      (action === 'enable' ? !writable || !hook.canEnable || rule.effective === 'enabled'
        : action === 'disable' ? !['enabled', 'invalid'].includes(rule.intended)
        : ['staged-diff', 'block-direct-push'].every(id => ruleState(state, id).intended === 'uninstalled'))));
  }
  configButton.disabled = busy || !writable || state.hookConfig?.worktreeConfig !== false;
  renderHookCard(local);
  const summary = deliverySummary(rules, state);
  const focus = renderRecap(summary);
  summary.entries.forEach((entry, index) => deliveryList[index].paint({...entry, highlighted: entry === focus}));
  projectEntries(projectCatalog, state).forEach((entry, index) => projectList[index].paint(entry));
  local.forEach((entry, index) => hookList[index].paint(entry));
  notice('precommit-notice', hookError || (current.identity ? state.hookMessage || hook?.reason : state.treeNote), Boolean(hookError));
  notice('task-notice', [state.projectError, state.runNote, evidence?.reason || (evidence?.status === 'missing'
    ? '没有可读取的交付 Run。' : evidence?.status === 'loading' ? '正在查找交付 Run…' : '')].filter(Boolean).join(' '),
    Boolean(state.projectError || evidence?.status === 'unavailable' || state.runNote));
}

/** 应用一次选择：写入地址；项目变了就整体重读，否则只重读变化的 Run 或工作树。 */
function apply(next, write) {
  const previous = current;
  current = next;
  if (write) history[write + 'State'](null, '', locationOf(next, location.pathname));
  showView(next.view);
  if (next.repository !== previous.repository) return loadProject();
  return Promise.all([
    next.workflowId !== previous.workflowId || next.runId !== previous.runId ? loadRun() : null,
    next.identity !== previous.identity ? updateHook('status') : null,
  ]);
}

/** 读完项目数据后核对地址里的选择：不属于这个项目的对象不选，也不留在地址里。 */
function write(next) {
  current = next;
  history.replaceState(null, '', locationOf(next, location.pathname));
}

async function loadProject() {
  projectRequest?.abort();
  hookRequest?.abort();
  hookRequest = null;
  changing = false;
  taskRequest?.abort();
  const scope = projectRequest = new AbortController();
  const selected = current.repository;
  Object.assign(state, {project: null, projectError: null, trees: null, treesError: null, hook: null, hookError: null,
    stopGuard: null, stopGuardError: null, hookMessage: '', hookConfig: null, hookConfigError: null, treeNote: '', task: null, run: null, runNote: '',
    deliveries: selected ? {status:'loading'} : null});
  tasks = new Map();
  fillAllowlist({enabled: false, paths: []});
  notice('gate-allowlist-notice', selected ? '' : '请选择接入项目，读取当前的路径白名单。');
  render();
  if (!selected) return;
  const values = {repository: selected};
  const read = async (endpoint, accept) => {
    try {
      const result = await request(query(endpoint, values), scope.signal);
      if (!scope.signal.aborted) accept(null, result);
    } catch (error) {
      if (!scope.signal.aborted) accept(error.message);
    }
  };
  await Promise.all([
    read('api/gate-context', (reason, result) => {
      if (reason) state.projectError = reason;
      else {
        state.project = result;
        fillAllowlist(result.pathAllowlist);
      }
      render();
    }),
    read('api/precommit-worktree', (reason, result) => {
      if (reason) state.treesError = reason;
      else state.trees = result;
      render();
    }),
    read('api/gate-deliveries', (reason, result) => {
      state.deliveries = result ?? {status:'unavailable', reason};
      render();
    }),
    read('api/worktree-config', (reason, result) => {
      if (reason) state.hookConfigError = '读取失败：' + reason;
      else state.hookConfig = result;
      render();
    }),
  ]);
  if (scope.signal.aborted) return;
  // 列表或 Run 读不到时无法核对，地址里的工作树与 Run 原样保留，不替换成别的对象。
  if (!state.treesError && !state.trees.some(row => row.identity === current.identity)) {
    state.treeNote = current.identity ? '链接中的工作树不在本项目的可选工作树中，没有自动选择。' : '';
    if (current.identity) write({...current, identity: null});
  }
  const registered = new Map((state.project?.tasks ?? []).map(row => [row.workflowId, row]));
  tasks = new Map([
    ...[...registered].map(([id, row]) => [id, row]),
    ...(state.deliveries?.runs ?? []).map(row => [
      row.workflowId + '/' + row.runId,
      {...registered.get(row.workflowId), ...row, issue: row.issue ?? registered.get(row.workflowId)?.issue},
    ]),
  ]);
  if (state.deliveries?.status !== 'unavailable') {
    const latest = state.deliveries?.runs?.[0];
    const row = tasks.get(taskKey() ?? (latest ? latest.workflowId + '/' + latest.runId : ''));
    state.runNote = !row && taskKey() ? '链接中的工单或 Run 不属于当前项目，或已不可读取，没有自动选择。' : '';
    if ((row?.workflowId ?? null) !== current.workflowId || (row?.runId ?? null) !== current.runId) {
      // 没指定 Run 时默认选最近一条，按导航约定用替换而不是新增历史。
      write({...current, workflowId: row?.workflowId ?? null, runId: row?.runId ?? null});
    }
  }
  render();
  await Promise.all([loadRun(), updateHook('status')]);
}

async function loadRun() {
  taskRequest?.abort();
  const scope = taskRequest = new AbortController();
  const selected = state.task = tasks.get(taskKey()) ?? null;
  state.run = selected?.runId ? {status:'loading'} : null;
  render();
  if (!selected?.runId) return;
  try {
    const {workflowId, runId, issue} = selected;
    const result = await request(query('api/gate-run', {repository: current.repository, workflowId, runId}), scope.signal);
    if (scope.signal.aborted) return;
    state.run = result.status === 'available' && issue !== undefined &&
      result.issue !== issue && !(result.issue === undefined && selected.policy)
      ? {status:'unavailable', reason:'所选 Run 与工单绑定不符'} : result;
  } catch (error) {
    if (scope.signal.aborted) return;
    state.run = {status:'unavailable', reason:error.message};
  }
  render();
}

/** action 为 status 时只读；enable 与 disable 可带 rule 只切换一条本地规则，省略 rule 时沿用只切换暂存差异检查。 */
async function updateHook(action, rule) {
  const values = {repository: current.repository, identity: current.identity};
  const read = action === 'status';
  const label = name => name + (rule ? '「' + ruleTitles[rule] + '」' : '');
  if (changing) return;
  if (!read && (!values.identity ||
      !window.confirm(label(names[action]) + ' · ' + values.repository + ' · ' + worktree.selectedOptions[0].textContent + '？'))) return;

  hookRequest?.abort();
  const scope = hookRequest = new AbortController();
  state.stopGuard = null;
  state.stopGuardError = null;
  state.hook = null;
  state.hookError = null;
  state.hookMessage = values.identity ? '正在读取工作树的检查状态…' : '';
  changing = !read;
  render();
  if (!values.identity) return;
  const stopGuard = request(query('api/stop-guard', values), scope.signal)
    .then(report => { if (!scope.signal.aborted) state.stopGuard = report; })
    .catch(error => { if (!scope.signal.aborted) state.stopGuardError = error.message; });
  const endpoint = 'api/precommit-worktree';
  try {
    const result = await (read ? request(query(endpoint, values), scope.signal)
      : request(endpoint, scope.signal, {...values, action, confirmed:true, ...(rule && {rule})}));
    if (scope.signal.aborted) return;
    state.hook = result;
    state.hookMessage = result.reason || (read ? '' : label(done[action]) + '。');
  } catch (error) {
    if (scope.signal.aborted) return;
    state.hookError = error.message;
    state.hookMessage = '';
  } finally {
    await stopGuard;
    if (hookRequest === scope) {
      changing = false;
      render();
      // 操作期间后退或前进换了工作树：补读新选工作树的状态，不把旧结果留给它。
      if (current.identity !== values.identity) void updateHook('status');
    }
  }
}

/** 由 Run 跳到原工作树：只有证据里的绑定唯一对应本项目的一棵工作树才选中，否则保持空选。 */
function jumpToHook() {
  const tree = originalWorktree(state);
  state.treeNote = tree ? '' : originalWorktreeNote(state);
  const navigation = apply({...current, view: 'hook', identity: tree?.identity ?? null}, 'push');
  // 视图与焦点在切换时立即落定；读取 Hook 期间后退或换页后，不再把焦点拉回工作树页。
  showView('hook', true);
  // 没有可核实的工作树时选择不变，不会有后续状态读取触发重绘，这里直接更新提示。
  render();
  return navigation;
}

/** 开启源仓 extensions.worktreeConfig 须显式确认：只改源仓的本地 Git 配置，不挂载任何工作树 Hook。 */
async function enableWorktreeConfig() {
  const selected = current.repository;
  if (changing || !window.confirm('开启源仓工作树配置 · ' + selected + ' · ' + state.hookConfig?.sourceRepo +
      '？只改源仓的工作树配置，不挂载工作树 Hook。')) return;
  changing = true;
  render();
  try {
    state.hookConfig = await request('api/worktree-config', page.signal, {repository: selected, confirmed: true});
  } catch (error) {
    // 开启失败时源仓配置没有被改动：原因留在卡片上，刷新页面可重新核对。
    if (!page.signal.aborted) Object.assign(state, {hookConfig: null, hookConfigError: '开启失败：' + error.message});
  } finally {
    changing = false;
  }
  // 源仓配置决定 Hook 能否安装：开启后重读所选工作树的状态。
  await updateHook('status');
}

/** 保存只改所选项目的白名单开关与清单，不触碰工作树 Hook 和其他项目设置。 */
async function saveAllowlist() {
  const selected = current.repository;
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
    const known = rows.find(row => row.repository.toLowerCase() === current.repository?.toLowerCase());
    if (known) current = {...current, repository: known.repository};
    notice('project-notice', rows.length ? '' : '当前没有已验收的接入项目。');
    history.replaceState(null, '', locationOf(current, location.pathname));
    showView(current.view);
    await loadProject();
  } catch (error) {
    if (!page.signal.aborted) notice('project-notice', error.message, true);
    render();
  }
}

repository.onchange = () => void apply({...current, repository: repository.value, workflowId: null, runId: null, identity: null}, 'push');
worktree.onchange = () => void apply({...current, identity: worktree.value || null}, 'push');
task.onchange = () => {
  const row = tasks.get(task.value);
  return apply({...current, workflowId: row?.workflowId ?? null, runId: row?.runId ?? null}, 'push');
};
for (const tab of tabs) {
  tab.onclick = () => void apply({...current, view: tab.dataset.view}, 'push');
  tab.onkeydown = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const index = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
      : (tabs.indexOf(tab) + (event.key === 'ArrowLeft' ? -1 : 1) + tabs.length) % tabs.length;
    const view = tabs[index].dataset.view;
    // apply 同步切换视图；焦点也立即跟随，不等待读数据，避免慢响应把焦点拉回旧视图。
    void apply({...current, view}, 'push');
    showView(view, true);
  };
}
for (const button of buttons) button.onclick = () => void updateHook(button.dataset.precommitAction, button.dataset.rule);
configButton.onclick = () => void enableWorktreeConfig();
allowlist.save.onclick = () => void saveAllowlist();
recap.event.onclick = () => {
  recap.eventBox.hidden = !recap.eventBox.hidden;
  recap.event.setAttribute('aria-expanded', String(!recap.eventBox.hidden));
};
recap.jump.onclick = () => void jumpToHook();
window.addEventListener('popstate', () => void apply(readLocation(location.search), null));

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
