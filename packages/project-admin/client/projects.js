import {card, line, link, active, inspection, needsInspection, resourceSummary, tasks, taskRow, deliveryRow} from './overview.js';
import {injectionPanel, itemLabel, reasons} from './injection.js';
import {add, facts, githubLink, stamp, badge, request} from './ui.js';
import { issueFinalizationPanel } from './issue-finalization.js';

const q = (selector) => document.querySelector(selector);
const phases = {
  installing: ['待验证', 'warn'],
  active: ['已接入', 'pass'],
  paused: ['暂停接单', 'warn'],
  removing: ['待清理', 'warn'],
  removed: ['已卸载', 'neutral'],
};
const statuses = {
  blocked: ['阻塞', 'fail'],
  unknown: ['待核实', 'warn'],
  pass: ['通过', 'pass'],
  failed: ['失败', 'fail'],
  stale: ['已过期', 'warn'],
  pending: ['等待结果', 'warn'],
  unconfigured: ['未配置', 'neutral'],
};
const receipts = { open: '开放', closed: '已关闭', merged: '已合入' };
const filters = [...document.querySelectorAll('[data-filter]')];
const planner = q('#planner');
const form = q('#plan-form');
const operatorForm = q('#operator-form');
let rows = [];
const locationParams = new URLSearchParams(location.search);
let selected = locationParams.get('repo');
let filterMode = !selected && ['ready','attention'].includes(locationParams.get('filter')) ? locationParams.get('filter') : 'all';
for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.filter === filterMode));
const pageSize = 6;
let listPage = 1;
let reading = false;
let scanning = false;
let planning = false;
let operating = false;
let approvedPlan;
let operatorAction;
const pauseAttempts = new Map();

function announce(value, state = 'ok') {
  const notice = q('#notice');
  notice.textContent = value;
  notice.dataset.state = state;
  notice.hidden = !value;
}

const repositoryOf = (row) => row.project.profile.repository;
const scanEligible = (row) => row.project.state !== 'removed';
const injectionEligible = (row) => ['active', 'paused'].includes(row.project.state);
const blocking = (row) =>
  row.project.health?.checks.some(
    (check) => check.blocking !== false && check.status !== 'pass',
  );
const injection = injectionPanel({ request, add, badge, onChange() {
  // A background protection read must not replace an open diff or reset the records page.
  if (systemPage) return;
  if (wb && selected) {
    const row = rows.find(item => repositoryOf(item) === selected);
    injection.render(row && injectionEligible(row) ? selected : undefined);
  } else renderList();
} });
const issueFinalization = q("#issue-finalization-card") && issueFinalizationPanel({ request, add, badge, facts, githubLink, stamp });
const injectionAlert = (row) => injectionEligible(row) && injection.attention(repositoryOf(row));
const wb = window.workbench;
const systemPage = document.querySelector('.wb')?.dataset.current === 'system';
const listing = () => Boolean(wb && !selected);
let currentTab = locationParams.get('section') || 'summary';
let snapshot;
let deliveries;
function showSection(tab) {
  const buttons = [...document.querySelectorAll('[data-section]')];
  currentTab = buttons.some(btn => btn.dataset.section === tab) ? tab : 'summary';
  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button.dataset.section === currentTab));
    button.onclick = () => {
      const url = new URL(location.href);
      url.searchParams.set('section', button.dataset.section);
      history.replaceState(null, '', url);
      showSection(button.dataset.section);
    };
  }
  q('#business').hidden = currentTab !== 'summary';
  q('#protection').hidden = currentTab !== 'protection';
  q('.detail-grid').hidden = !['checks','records'].includes(currentTab);
  q('.project-config').hidden = q('#activity-title').closest('section').hidden = currentTab !== 'records';
  q('#health-title').closest('section').hidden = q('.evidence').hidden = currentTab !== 'checks';
}
function business(row) {
  const repo = repositoryOf(row);
  const project = row.project;
  const links = q('#project-links');
  links.replaceChildren();
  if (wb) {
    link(links,'项目配置',wb.href('container-config',repo));
    link(links,'项目 Agent',wb.href('agents',repo));
    link(links,'工作树',wb.href('worktrees',repo));
  }
  const area = q('#business');
  area.replaceChildren();
  const capabilities = card(area,'业务能力与规则');
  line(capabilities,'工单管理', (row.admission?.issuePolicy?.value === 'required' ? '要求工单格式' : '未要求工单格式') +
    (row.admission?.requireApprovedRevision?.value ? ' · 开工需定稿' : ' · 未强制定稿'),wb?.href('issues',repo));
  line(capabilities,'单 PR 交付',project.profile.workflow ? project.profile.workflow + ' · ' + project.profile.job : '未配置交付检查',
    wb?.href('precommit',repo,{view:'project'}),project.profile.workflow ? ['已配置','info'] : ['未配置','neutral']);
  if (wb?.has('repo-governance')) line(capabilities,'代码与文档治理','检查策略、整改和豁免',wb.href('repo-governance',repo));
  if (wb?.has('quality')) line(capabilities,'测试中心','查看本项目测试快照与覆盖缺口',wb.href('quality',repo));
  const progress = card(area,'在途任务',wb?.href('orchestration',repo));
  const running = snapshot?.runs.filter(run => run.repository === repo && !run.parentRunId && active(run));
  running?.slice(0,4).forEach(run => taskRow(progress,run));
  if (!running?.length) add(progress,'p',running ? '已读取范围内暂无在途主任务。' : '运行记录暂不可用。','hub-empty');
  const recent = card(area,'交付记录', wb?.href('deliveries',repo));
  const items = deliveries?.filter(item => item.repository === repo);
  items?.slice(0,4).forEach(item => deliveryRow(recent,item));
  if (!items?.length) add(recent,'p',items ? '暂无交付记录。' : '交付记录暂不可用。','hub-empty');
  const resources = card(area,'资源核对');
  add(resources,'p',resourceSummary(row.outstanding,row.resourceCheck));
  add(resources,'p','退出管理前需核实写入占用与未确认回执。记录数不代表任务数。','subtle');
  const button = add(resources,'button','查看资源记录','btn sm');
  button.onclick = () => q('[data-section=records]').click();
  showSection(currentTab);
}
async function systemOverview() {
  q('.hero p').textContent = '全局服务、公共技能与共享保护。变更会影响本机多个项目。';
  q('#refresh-list').onclick = () => location.reload();
  const area = q('#system-overview');
  area.hidden = false;
  const services = card(area,'服务状态');
  line(services,location.port + ' 工作台','当前页面服务','', ['已连接','pass']);
  if (wb.has('communication')) {
    try {
      const state = await request(null,'/xieshu/communication/api/service');
      line(services,'通信服务',state.repositories.length + ' 个授权项目',wb.href('communication'),['可访问','pass']);
    } catch (e) { line(services,'通信服务',e.message,null,['不可用','fail']); }
  }
  if (wb.has('orchestration')) {
    try {
      const {stats} = await tasks();
      line(services,'编排守护进程',stats.activeAgents + ' / ' + stats.maxConcurrentAgents + ' 个 Agent 在执行',
        wb.href('orchestration'),stats.running ? ['运行中','pass'] : ['未运行','warn']);
    } catch (e) { line(services,'编排守护进程',e.message,null,['待核实','warn']); }
  }
  if (wb.has('gate-diagnostics')) line(services,'门禁诊断','规则目录、项目核验和隔离冒烟',wb.href('gate-diagnostics'));
  const shared = card(area,'本机共享环境');
  try {
    const state = await request({action:'injection-status',scope:'user'});
    const warnings = state.items.filter(item => item.status !== 'pass');
    for (const item of warnings) line(shared,itemLabel(item),reasons[item.reason] || '请在共享环境中核对',null,[({drifted:'版本不同',conflict:'冲突',unknown:'待核实',missing:'缺失'})[item.status] || item.status,'warn']);
    if (!warnings.length) add(shared,'p','共享环境检查通过。');
  } catch (e) { add(shared,'p',e.message); }
  const occupancy = card(area,'各项目资源记录');
  for (const row of await request()) line(occupancy,repositoryOf(row),resourceSummary(row.outstanding,row.resourceCheck),wb.href('projects',repositoryOf(row),{section:'records'}));
  announce('');
}

function phase(row) {
  if (row.project.state === 'active') {
    if (!row.project.health) return ['待巡检', 'warn'];
    if (blocking(row)) return [row.stale ? '上次巡检阻塞' : '准入阻塞', 'fail'];
    if (row.stale) return ['巡检已过期', 'warn'];
  }
  return phases[row.project.state] ?? ['待核实', 'warn'];
}

function visibleRows() {
  const query = q('#filter').value.trim().toLowerCase();
  return rows.filter(
    (row) =>
      repositoryOf(row).toLowerCase().includes(query) &&
      (filterMode === 'all' ||
        (filterMode === 'ready'
          ? scanEligible(row) && inspection(row)[1] === 'pass'
          : needsInspection(row))),
  );
}

function selectRepository(repository) {
  selected = repository;
  const url = new URL(location.href);
  url.searchParams.set('repo', repository);
  url.searchParams.delete('filter');
  history.replaceState(history.state, '', url);
}

function renderList() {
  const visible = visibleRows();
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  listPage = Math.min(listPage, pageCount);
  const onPage = visible.slice((listPage - 1) * pageSize, listPage * pageSize);
  const current =
    onPage.find((row) => repositoryOf(row) === selected) ?? (!wb && !selected ? onPage[0] : undefined);
  const metrics = q('#project-metrics');
  metrics.replaceChildren();
  metrics.hidden = !listing();
  q('.layout').classList.toggle('directory', listing());
  q('.layout').classList.toggle('single-project', Boolean(wb && selected));
  q('.list').hidden = Boolean(wb && selected);
  if (listing()) {
    for (const [title,count] of [['登记项目',rows.length],['已接入',rows.filter(r=>r.project.state==='active').length],
      ['已暂停',rows.filter(r=>r.project.state==='paused').length],['需巡检项目',rows.filter(needsInspection).length]]) {
      const item = add(metrics,'div','','card hub-metric');
      add(item,'span',title);
      add(item,'strong',count);
    }
  }
  q('#repo-pager').hidden = pageCount < 2;
  q('#repo-page').textContent = listPage + ' / ' + pageCount;
  q('#prev-repos').disabled = listPage <= 1;
  q('#next-repos').disabled = listPage >= pageCount;
  const list = q('#repo-list');
  const focusedRepo = list.contains(document.activeElement)
    ? document.activeElement.dataset.repository
    : null;
  list.replaceChildren();
  q('#count').textContent =
    visible.length === rows.length
      ? String(rows.length)
      : visible.length + ' / ' + rows.length;
  q('#empty-search').hidden = visible.length > 0 || !rows.length;
  q('#inspect-list').disabled =
    scanning || reading || !visible.some(scanEligible);
  q('#new-project').disabled = scanning || reading || planning;
  q('#detail').hidden = !current;
  q('#empty-detail').hidden = Boolean(current) || listing();
  q('#empty-detail').textContent = rows.length
    ? selected ? '未找到指定项目，请从左侧切换项目。' : '调整筛选条件后选择项目。'
    : '还没有受管项目。可从新建接入计划开始。';

  for (const row of onPage) {
    const repository = repositoryOf(row);
    const item = q('#repo-row').content.cloneNode(true);
    const button = item.querySelector('button');
    button.dataset.repository = repository;
    button.setAttribute('aria-pressed', String(row === current));
    button.setAttribute('aria-label', repository);
    button.title = repository;
    const [label, tone] = phase(row);
    const alert = listing() ? null : injectionAlert(row);
    button.dataset.tone = tone;
    const [owner, name] = repository.split('/');
    item.querySelector('strong').textContent = name;
    item.querySelector('small span:last-child').textContent =
      label + ' · ' + owner;
    const localStatus = item.querySelector('.repo-injection');
    localStatus.hidden = !alert;
    localStatus.textContent = alert || '';
    if (listing()) {
      item.querySelector('small span:last-child').textContent = owner;
      add(button,'span', row.project.profile.baseBranch, 'code');
      badge(add(button,'span'),phases[row.project.state] ?? ['待核实','warn']);
      badge(add(button,'span'),inspection(row));
      const count = snapshot?.runs.filter(run => run.repository === repository && active(run) && !run.parentRunId).length;
      add(button,'span',count == null ? '任务待核对' : count + ' 个在途任务','subtle');
      add(button,'span','管理 →','hub-more');
    }
    button.onclick = (event) => {
      if (wb) return location.assign(wb.href('projects', repository));
      selectRepository(repository);
      renderList();
      if (event.detail && matchMedia('(max-width:760px)').matches) {
        q('#detail').scrollIntoView({ block: 'start' });
      }
    };
    list.append(item);
    if (focusedRepo === repository) button.focus({ preventScroll: true });
  }
  if (current) renderDetail(current);
  injection.render(current && injectionEligible(current) ? repositoryOf(current) : undefined);
}

function renderHealth(project, stale) {
  const checks = q('#checks');
  checks.replaceChildren();
  if (!project.health) {
    q('#checked').textContent = '尚无巡检记录';
    add(checks, 'li', '执行巡检后可查看接入配置、CI 和运行依赖。');
    return;
  }
  q('#checked').textContent =
    '上次巡检 ' + stamp(project.health.checkedAt) + (stale ? '（已过期）' : '');
  if (stale && project.state !== 'removed' && !project.health.checks.some(check => check.name === 'xieshu-daemon')) {
    add(checks, 'li', '旧记录未核对 xieshu-daemon，请重新巡检。', 'subtle');
  }
  for (const check of project.health.checks) {
    const row = add(checks, 'li');
    const summary = add(row, 'div');
    add(summary, 'strong', check.name + (check.blocking === false ? ' · 不阻塞接单' : ''));
    add(summary, 'p', check.detail);
    const meta = add(summary, 'div', '', 'check-meta');
    renderCheckEvidence(meta, check.evidence);
    badge(add(row, 'span'), statuses[check.status] ?? statuses.unknown);
  }
}

function renderCheckEvidence(meta, evidence = {}) {
  const labels = {
    baseSha: '目标 SHA',
    workflowBlob: 'Workflow blob',
    workflowPath: 'Workflow 路径',
    repositoryId: '仓库 ID',
    path: '本机路径',
    api: '服务地址',
    sha: '候选 SHA',
    conclusion: '运行结论',
    rules: '分支规则',
    requiredChecks: '必需检查',
  };
  const flags = {
    protected: '分支保护',
    mergeCommit: '允许合并提交',
    pushPermission: '仓库推送权限',
  };
  for (const [key, label] of Object.entries(labels)) {
    const value = evidence[key];
    if (value == null || (Array.isArray(value) && !value.length)) continue;
    const fact = add(meta, 'span', label + ' ');
    add(fact, 'code', Array.isArray(value) ? value.join('、') : value);
  }
  for (const [key, label] of Object.entries(flags)) {
    if (typeof evidence[key] === 'boolean')
      add(meta, 'span', label + ' · ' + (evidence[key] ? '是' : '否'));
  }
  if (evidence.updatedAt)
    add(meta, 'time', stamp(evidence.updatedAt)).dateTime = evidence.updatedAt;
  githubLink(meta, '查看检查', evidence.url);
}

function pendingStep(project, pendingFiles) {
  switch (project.state) {
    case 'installing':
      if (pendingFiles.some((receipt) => !receipt))
        return '接下来：核对接入 PR，补办尚未提交的变更。';
      if (pendingFiles.some((receipt) => receipt.state === 'closed')) {
        return '接入 PR 已关闭。请先在 GitHub 确认原 PR 的处置。';
      }
      if (pendingFiles.some((receipt) => receipt.state !== 'merged')) {
        return '接下来：审核并合并管理 PR，再回到这里核对回执。';
      }
      return '接下来：用目标仓开放 PR 的编号和完整候选 SHA 验收 CI。';
    case 'active':
      if (!project.profile.workflow) return '基础项目已登记，未配置单 PR 交付。';
      return '接单前会实时复核项目配置，合并前会再次核对候选 CI。';
    case 'paused':
      return '项目已停止接单。请排空在途任务后办理卸载，也可重新验收恢复接单。';
    case 'removing':
      return '接下来：在 GitHub 审核清理 PR，随后核对卸载结果。';
    case 'removed':
      return '项目已退出管理。登记记录和验收证据仍可查看。';
  }
  return '请先核实项目状态。';
}

function renderConfiguration({ project, profileDigest, plans = [] }) {
  const {
    profile,
    repositoryId,
    workflowBlob,
    workflowChange,
    profileChange,
    dependencyWorkflow,
  } = project;
  const activePlan = plans.find((plan) => plan.id === project.onboardPlan);
  const managedFiles = [workflowChange, profileChange].filter(
    (change) => change?.before === null,
  );
  const fileReceipts = managedFiles.map((file) =>
    project.receipts?.find(
      (receipt) =>
        receipt.repository === file.repository && receipt.path === file.path,
    ),
  );
  const observed = project.health?.checks.find(
    (check) => check.name === '项目接入',
  )?.evidence;
  q('#next-step').textContent = pendingStep(project, fileReceipts);
  if (project.state === 'active' && workflowBlob && observed?.workflowBlob && workflowBlob !== observed.workflowBlob) {
    q('#next-step').textContent = '上次巡检发现目标分支的 workflow 与登记版本不同。请先复核文件变更，再重新验收。';
  }

  const fields = q('#project-config');
  facts(fields, [
    ['GitHub 仓库', profile.repository, true],
    ...(profile.workflow ? [
      ['Workflow 文件', '.github/workflows/' + profile.workflow, true],
      ['Workflow 来源', workflowChange ? '接入计划安装' : '复用目标仓已有 CI'],
      ['依赖检查 Workflow', dependencyWorkflow ?? '未配置', true],
    ] : []),
  ]);
  facts(q('#project-config-technical'), [
    ['GitHub 仓库 ID', repositoryId, true],
    ['计划基线 SHA', activePlan?.targetBase, true],
    ['上次巡检目标 SHA', observed?.baseSha, true],
    ...(profile.workflow ? [
      ['登记 Workflow blob', workflowBlob ?? '等待接入验收', true],
      ['上次巡检 Workflow blob', observed?.workflowBlob, true],
    ] : []),
    [
      '可信清单来源',
      profileChange
        ? profileChange.repository +
          ' / ' +
          profileChange.baseBranch +
          ' / ' +
          profileChange.path
        : '本机可信控制端',
    ],
    ['项目清单摘要', profileDigest, true],
    ['当前接入计划 ID', project.onboardPlan, true],
    ['当前卸载计划 ID', project.offboardPlan ?? '未生成', true],
  ]);
  githubLink(
    fields.querySelector('dd'),
    '查看仓库',
    'https://github.com/' + profile.repository,
    'receipt-link',
  );
  const history = q('#project-history');
  history.replaceChildren();
  const otherPlans = plans.filter(
    (plan) => ![project.onboardPlan, project.offboardPlan].includes(plan.id),
  );
  q('#plan-history').hidden = !otherPlans.length;
  for (const plan of otherPlans) {
    const entry = add(history, 'li');
    const detail = add(entry, 'div');
    add(detail, 'span', plan.kind === 'onboard' ? '接入计划' : '卸载计划');
    add(detail, 'p', plan.id, 'code');
    add(
      entry,
      'span',
      project.previousPlans?.includes(plan.id) ? '历史登记' : '草案',
      'subtle',
    );
  }
}

function renderEvidence(project) {
  const proof = project.evidence;
  const panel = q('#evidence');
  panel.replaceChildren();
  if (!project.profile.workflow) {
    add(panel, 'strong', '基础项目');
    add(panel, 'p', '按仓库身份和目标分支核对，无需验证 PR。', 'subtle');
    return;
  }
  if (!proof) {
    add(panel, 'strong', '尚无验证证据');
    add(
      panel,
      'p',
      '接入验证会记录对应 PR、候选 SHA 和指定 job 的结果。',
      'subtle',
    );
    return;
  }
  add(panel, 'strong', '必需 job 通过');
  facts(add(panel, 'dl'), [
    ['验证 PR', '#' + proof.pr, true],
    ['候选 SHA', proof.sha, true],
    ['验证时间', stamp(proof.verifiedAt)],
  ]);
  githubLink(panel, '查看验证 PR ↗', proof.prUrl, 'receipt-link');
  githubLink(panel, '查看 Actions 记录 ↗', proof.checkUrl, 'link-button');
}

let activityRepository;
let taskPage = 1;
function renderTasks(outstanding, repository) {
  if (repository !== activityRepository) {
    activityRepository = repository;
    taskPage = 1;
  }
  const limit = 8;
  const pages = Math.max(1, Math.ceil(outstanding.length / limit));
  taskPage = Math.min(taskPage, pages);
  q('#activity-pager').hidden = pages === 1;
  q('#task-page').textContent = taskPage + ' / ' + pages;
  q('#prev-tasks').disabled = taskPage === 1;
  q('#next-tasks').disabled = taskPage === pages;
  q('#prev-tasks').onclick = () => { taskPage--; renderTasks(outstanding, repository); };
  q('#next-tasks').onclick = () => { taskPage++; renderTasks(outstanding, repository); };
  const list = q('#activity');
  list.replaceChildren();
  q('#task-count').textContent = String(outstanding.length);
  if (!outstanding.length) add(list, 'li', '暂无资源占用或预留');
  for (const task of outstanding.slice((taskPage - 1) * limit, taskPage * limit)) {
    const label =
      task.type === 'writer'
        ? task.state === 'held' ? '写入占用' : '写入预留'
        : task.type === 'issueTaskIntake' ? '工单启动预留'
        : task.type === 'documentGovernance' ? '文档治理预留'
        : task.state === 'awaiting-publication'
          ? '待发布切片'
          : '在途或待核对';
    const item = add(list, 'li');
    add(item, 'span', task.workflowId ?? '工作树占用待核实');
    add(item, 'span', label, 'subtle');
  }
}

function renderReceipts(project) {
  const changes = [
    ...(project.receipts ?? []).map((receipt) => ({
      ...receipt,
      purpose: '接入',
    })),
    ...(project.removalReceipts ?? []).map((receipt) => ({
      ...receipt,
      purpose: '卸载',
    })),
  ];
  const links = q('#receipts');
  links.replaceChildren();
  const retained = project.retained ?? [];
  q('#receipt-card').hidden = !changes.length && !retained.length;
  for (const receipt of changes) {
    const item = add(links, 'li');
    const source = add(item, 'div');
    add(source, 'p', receipt.purpose + ' · ' + receipt.path);
    if (receipt.head)
      add(source, 'code', receipt.head).title = 'PR 当前 head SHA';
    githubLink(
      source,
      receipt.repository + ' #' + receipt.number,
      receipt.url,
      'link-button',
    );
    add(item, 'span', receipts[receipt.state] ?? receipt.state, 'subtle');
  }
  for (const file of retained) {
    const item = add(links, 'li');
    const source = add(item, 'div');
    add(source, 'p', file.repository + ' / ' + file.path);
    if (file.sha) add(source, 'code', file.sha).title = '保留文件的 blob SHA';
    add(
      item,
      'span',
      file.reason === 'changed-after-plan' ? '计划后已改动，保留' : '保留',
      'subtle',
    );
  }
}

function renderDetail(row) {
  const { project, stale, outstanding } = row;
  const { repository, baseBranch, workflow, job } = project.profile;
  const [owner, name] = repository.split('/');
  q('#repo-owner').textContent = owner;
  q('#repo-name').textContent = name;
  badge(q('#repo-state'), phases[project.state] ?? phase(row));
  facts(q('#properties'), [
    ['目标分支', baseBranch, true],
    ['接入方式', workflow ? '单 PR 交付' : '基础项目'],
    ['接入检查',inspection(row)[0]],
    ['最近巡检', stamp(project.health?.checkedAt)],
  ]);
  const inspect = q('#inspect');
  inspect.hidden = !scanEligible(row);
  inspect.disabled = scanning || reading;
  inspect.onclick = () => void inspectProjects([repository]);
  const { state, onboardPlan, offboardPlan } = project;
  const stop = q('#pause-project');
  stop.hidden = state !== 'active' && state !== 'installing';
  stop.onclick = () =>
    showOperator('停用接单', '停止接收新任务，已接任务可以续办。', {
      action: 'pause',
      repository,
    });

  const verify = q('#verify-project');
  const drift = project.health?.checks.find(c => c.injectionStatus === 'drifted' && c.evidence?.workflowBlob);
  const pin = drift && project.evidence && workflow ? drift.evidence.workflowBlob : undefined;
  verify.hidden = state !== 'installing' && state !== 'paused' && !(state === 'active' && pin);
  verify.textContent = state === 'paused' ? '恢复接单' : pin ? '重新验收' : '验收接入';
  verify.onclick = () =>
    showOperator(
      verify.textContent,
      pin ? '请先审阅工作流变更。提交后将核验开放 PR 与完整候选，成功后登记文件版本 ' + pin : workflow ? '输入目标仓开放 PR 的编号和完整候选 SHA。协枢会核对 CI 结果和运行依赖。'
        : '核对 GitHub 仓库身份与目标分支，确认后恢复接单。',
      { action: 'verify', repository, basic: !workflow, ...(pin && {workflowBlob:pin}) },
    );

  const resume = q('#resume-plan');
  const planId =
    state === 'removing'
      ? offboardPlan
      : state === 'installing'
        ? onboardPlan
        : null;
  resume.hidden = !planId;
  resume.textContent = state === 'removing' ? '继续办理卸载计划' : '继续办理接入计划';
  resume.onclick = () =>
    showOperator(
      resume.textContent,
      '沿原计划核对已有管理 PR，并补办尚未提交的变更。',
      { action: 'apply', repository, planId },
    );

  const offboard = q('#offboard');
  offboard.hidden = state !== 'paused';
  offboard.onclick = () =>
    void generatePlan({ action: 'offboard', repository });
  for (const button of [stop, verify, resume, offboard])
    button.disabled = planning || scanning || reading;
  renderConfiguration(row);
  const problem = project.health?.checks.find(c => c.blocking !== false && c.status !== 'pass');
  if (problem || stale) q('#next-step').textContent = (stale ? '请重新巡检。上次结果 · ' : '') + (problem?.detail ?? '暂无近期巡检结果。');
  if (pin) {
    const base = 'https://github.com/' + repository;
    const path = drift.evidence.workflowPath;
    const compare = add(q('#next-step'),'button','查看版本差异','btn sm');
    compare.onclick = async () => {
      compare.disabled = true;
      try {
        const result = await request({action:'workflow-diff', repository});
        if (result.from !== project.workflowBlob || result.to !== pin || !compare.isConnected) throw Error('巡检版本发生变化，请刷新页面');
        const details = add(q('#next-step'),'details');
        add(details,'summary','登记版本与目标版本 · ' + result.from + ' → ' + result.to);
        add(details,'pre',result.diff,'command');
        details.open = true;
      } catch (e) { announce('差异暂不可用 · ' + e.message,'error'); compare.disabled = false; }
    };
    githubLink(q('#next-step'),' 查看目标版本',base + '/blob/' + drift.evidence.baseSha + '/' + path);
  }
  business(row);
  q('#records-note').textContent = resourceSummary(outstanding,row.resourceCheck);
  issueFinalization?.render(row);
  renderHealth(project, stale);
  if (governanceLink) governanceLink.href = governanceUrl(repository);
  renderEvidence(project);
  renderTasks(outstanding, repository);
  renderReceipts(project);
}

async function load() {
  if (reading || scanning) return;
  reading = true;
  q('#refresh-list').disabled = true;
  announce('正在读取项目…');
  if (rows.length) renderList();
  try {
    rows = await request();
    const selectedIndex = visibleRows().findIndex(
      (row) => repositoryOf(row) === selected,
    );
    if (selectedIndex >= 0) listPage = Math.floor(selectedIndex / pageSize) + 1;
    q('#workspace').hidden = false;
    q('#new-project').hidden = false;
    announce('');
    if (!wb) void injection.scan(rows.filter(injectionEligible).map(repositoryOf), selected);
    return true;
  } catch (error) {
    announce(error.message, 'error');
    return false;
  } finally {
    reading = false;
    q('#refresh-list').disabled = false;
    if (!q('#workspace').hidden) renderList();
  }
}

async function inspectProjects(repositories) {
  if (reading || scanning || !repositories.length) return;
  scanning = true;
  q('#refresh-list').disabled = true;
  renderList();
  const failed = [];
  let needsAttention = 0;
  try {
    for (const [index, repository] of repositories.entries()) {
      announce(
        '正在巡检 ' +
          repository +
          '（' +
          (index + 1) +
          ' / ' +
          repositories.length +
          '）',
      );
      try {
        const next = {
          ...(await request({ action: 'doctor', repository })),
          stale: false,
        };
        rows = rows.map((row) =>
          repositoryOf(row) === repository ? { ...row, ...next } : row,
        );
        if (injectionEligible(next) && next.injection) injection.observe(next.injection);
        else renderList();
        if (needsInspection(next)) needsAttention++;
      } catch {
        failed.push(repository);
      }
    }
    const result =
      '完成 ' +
      (repositories.length - failed.length) +
      ' / ' +
      repositories.length +
      ' 项巡检，' +
      needsAttention +
      ' 个需关注。';
    announce(
      failed.length ? result + ' 读取失败：' + failed.join('、') : result,
      failed.length ? 'error' : 'ok',
    );
  } finally {
    scanning = false;
    q('#refresh-list').disabled = false;
    renderList();
  }
}

function previewPlan(plan) {
  const { repository, baseBranch, workflow } = plan.profile;
  q('#dialog-title').textContent =
    plan.kind === 'offboard' ? '卸载计划预览' : '接入计划预览';
  q('#plan-message').textContent =
    plan.kind === 'offboard'
      ? '检查将清理和保留的文件。'
      : '核对项目范围与将提交的文件。';
  facts(q('#plan-info'), [
    ['仓库', repository],
    ['目标分支', baseBranch, true],
    workflow ? ['Workflow', workflow, true] : ['接入方式', '基础项目'],
  ]);
  const contents = q('#plan-changes');
  contents.replaceChildren();
  if (plan.kind === 'onboard') {
    const scope = add(contents, 'details');
    add(scope, 'summary', workflow ? '项目清单与允许修改的路径' : '项目清单');
    add(scope, 'pre', JSON.stringify(plan.profile, null, 2), 'command');
    if (workflow && !plan.workflowChange)
      add(contents, 'p', '复用目标仓已有 CI。', 'subtle');
  } else if (!plan.changes.length) {
    add(contents, 'p', '没有需要提交清理 PR 的文件。', 'subtle');
  }
  for (const change of plan.changes ??
    [plan.workflowChange, plan.profileChange].filter(Boolean)) {
    const file = add(contents, 'details');
    const action =
      change.after === null
        ? '删除 '
        : change.before === null
          ? '新增 '
          : '登记 ';
    add(file, 'summary', action + change.repository + ' / ' + change.path);
    if (change.after !== null) add(file, 'pre', change.after, 'command');
  }
  for (const retained of plan.retained ?? [])
    add(
      contents,
      'p',
      '保留 ' + retained.repository + ' / ' + retained.path,
      'subtle',
    );
  approvedPlan = { action: 'apply', repository, planId: plan.id };
  q('#plan-command').textContent =
    'npm run project -- apply ' + plan.id + ' --repository ' + repository;
  q('#plan-review').textContent = !workflow
    ? (plan.kind === 'onboard' ? '确认后核对仓库和目标分支，登记后即可接单。' : '确认后退出管理，保留历史记录。')
    : '确认后，由本机控制端提交或找回管理 PR。需要的合并由维护者在 GitHub 完成。';
  q('#apply-plan').textContent =
    plan.kind === 'offboard' ? '确认卸载方案' : '确认接入方案';
  q('#copy-status').textContent = '';
  q('#operator-notice').textContent = '';
  operatorForm.hidden = true;
  q('#back').hidden = plan.kind === 'offboard';
  form.hidden = true;
  q('#plan-preview').hidden = false;
  if (!planner.open) planner.showModal();
  q('#dialog-title').focus();
}

async function generatePlan(input) {
  if (planning) return;
  planning = true;
  const fromForm = input.action === 'onboard';
  if (!fromForm) {
    announce('正在为 ' + input.repository + ' 生成卸载计划…');
    q('#offboard').disabled = true;
  }
  const submit = form.querySelector('[type=submit]');
  submit.disabled = true;
  q('#plan-error').textContent = '正在生成计划…';
  try {
    const plan = await request(input);
    if (!fromForm || planner.open) previewPlan(plan);
    if (!fromForm) announce('');
    q('#plan-error').textContent = '';
  } catch (error) {
    if (planner.open) q('#plan-error').textContent = error.message;
    else announce(error.message, 'error');
  } finally {
    planning = false;
    submit.disabled = false;
    q('#offboard').disabled = false;
  }
}

function showForm() {
  q('#dialog-title').textContent = '新建接入计划';
  q('#plan-error').textContent = '';
  q('#operator-notice').textContent = '';
  operatorForm.hidden = true;
  q('#plan-preview').hidden = true;
  form.hidden = false;
  if (!planner.open) planner.showModal();
  form.elements.repository.focus();
}

function showOperator(title, description, input) {
  operatorAction = input;
  operatorForm.reset();
  const verify = q('#verify-fields');
  verify.hidden = verify.disabled = input.action !== 'verify' || input.basic;
  q('#dialog-title').textContent = title;
  q('#operator-repository').textContent = input.repository;
  q('#operator-description').textContent = description;
  q('#operator-submit').textContent = '确认' + title;
  q('#operator-notice').textContent = '';
  q('#plan-preview').hidden = true;
  form.hidden = true;
  operatorForm.hidden = false;
  if (!planner.open) planner.showModal();
  if (!verify.disabled) operatorForm.elements.pr.focus();
  else q('#operator-cancel').focus();
}

async function executeOperator(input) {
  if (!input || operating || reading || scanning) return;
  operating = true;
  const buttons = [
    '#close',
    '#back',
    '#operator-cancel',
    '#operator-submit',
    '#apply-plan',
  ].map(q);
  for (const button of buttons) button.disabled = true;
  const status = q('#operator-notice');
  status.dataset.state = 'ok';
  status.textContent = '正在办理 ' + input.repository + '…';
  let operationKey;
  if (input.action === 'pause') {
    operationKey = pauseAttempts.get(input.repository) ?? crypto.randomUUID();
    pauseAttempts.set(input.repository, operationKey);
  }
  try {
    const changed = await request({ ...input, confirmed: true, operationKey });
    if (operationKey) pauseAttempts.delete(input.repository);
    planner.close();
    selectRepository(input.repository);
    q('#filter').value = '';
    filterMode = 'all';
    listPage = 1;
    for (const button of filters)
      button.setAttribute(
        'aria-pressed',
        String(button.dataset.filter === 'all'),
      );
    const refreshed = await load();
    const label = phases[changed.state]?.[0] ?? '已核对';
    announce(
      input.repository +
        ' · ' +
        label +
        (refreshed ? '' : '。列表暂不可读，可手动刷新。'),
      refreshed ? 'ok' : 'error',
    );
  } catch (error) {
    status.dataset.state = 'error';
    if (operationKey && error.status < 500) pauseAttempts.delete(input.repository);
    const receipt = pauseAttempts.has(input.repository) && operationKey ? ' · 待核操作键 ' + operationKey : '';
    status.textContent = error.message + receipt;
  } finally {
    operating = false;
    for (const button of buttons) button.disabled = false;
  }
}

q('#filter').oninput = () => {
  listPage = 1;
  renderList();
};
for (const button of filters)
  button.onclick = () => {
    filterMode = button.dataset.filter;
    const url = new URL(location.href);
    if (filterMode === 'all') url.searchParams.delete('filter');
    else url.searchParams.set('filter', filterMode);
    history.replaceState(history.state, '', url);
    listPage = 1;
    for (const sibling of filters)
      sibling.setAttribute('aria-pressed', String(sibling === button));
    renderList();
  };
q('#prev-repos').onclick = () => {
  listPage--;
  renderList();
};
q('#next-repos').onclick = () => {
  listPage++;
  renderList();
};
q('#refresh-list').onclick = () => void load();
q('#inspect-list').onclick = () =>
  void inspectProjects(visibleRows().filter(scanEligible).map(repositoryOf));
q('#new-project').onclick = q('#back').onclick = showForm;
q('#cancel').onclick =
  q('#close').onclick =
  q('#operator-cancel').onclick =
    () => planner.close();
planner.oncancel = (event) => {
  if (operating) event.preventDefault();
};
q('#apply-plan').onclick = () => void executeOperator(approvedPlan);
operatorForm.onsubmit = (event) => {
  event.preventDefault();
  let proof = {};
  if (operatorAction.action === 'verify' && !operatorAction.basic) {
    const pr = Number(operatorForm.elements.pr.value);
    const sha = operatorForm.elements.sha.value.trim();
    const status = q('#operator-notice');
    if (!Number.isSafeInteger(pr) || pr < 1) {
      status.dataset.state = 'error';
      status.textContent = '请输入有效的正整数 PR 编号。';
      operatorForm.elements.pr.focus();
      return;
    }
    if (!/^[a-f0-9]{40}$/i.test(sha)) {
      status.dataset.state = 'error';
      status.textContent = '请输入 40 位完整的十六进制候选 SHA。';
      operatorForm.elements.sha.focus();
      return;
    }
    proof = { pr, sha: sha.toLowerCase() };
  }
  void executeOperator({ ...operatorAction, ...proof });
};
q('#copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(q('#plan-command').textContent);
    q('#copy-status').textContent = '已复制执行命令。';
  } catch {
    q('#copy-status').textContent = '请选中上方命令进行复制。';
  }
};
q('#project-mode').onchange = () => {
  const fields = q('#delivery-fields');
  fields.disabled = fields.hidden = q('#project-mode').value === 'basic';
};
form.onsubmit = (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  for (const [key, value] of Object.entries(data)) data[key] = value.trim();
  if (data.allowedPaths !== undefined) {
    data.allowedPaths = data.allowedPaths.split(/\r?\n/).map((path) => path.trim()).filter(Boolean);
  }
  void generatePlan({ ...data, action: 'onboard' });
};

const governanceLink = q('#governance-link');
function governanceUrl(repository) {
  const url = new URL(governanceLink.href, location.href);
  if (repository) url.searchParams.set('repository', repository);
  return url;
}

q('#all-projects').onclick = () => location.assign('/xieshu/projects/');
q('#shared-injection').hidden = Boolean(wb && !systemPage);
if (systemPage) void systemOverview().catch(e => announce(e.message,'error'));
else {
  if (wb?.has('orchestration')) void tasks(selected).then(data => {snapshot = data; renderList();})
    .catch(() => { q('#project-metrics').title = '运行情况暂不可用，请查看运行与诊断'; });
  if (selected && wb?.has('deliveries')) void request(null,'/xieshu/experiments/api/deliveries')
    .then(data => {deliveries = data; renderList();}).catch(() => { deliveries = null; });
  void load();
}
