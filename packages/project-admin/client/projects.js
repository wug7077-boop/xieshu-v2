import { injectionPanel } from './injection.js';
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
let filterMode = 'all';
const pageSize = 6;
let listPage = 1;
let reading = false;
let scanning = false;
let planning = false;
let operating = false;
let approvedPlan;
let operatorAction;
const pauseAttempts = new Map();

function add(parent, tag, value = '', className) {
  const node = document.createElement(tag);
  node.textContent = value;
  if (className) node.className = className;
  parent.append(node);
  return node;
}

function facts(parent, values) {
  parent.replaceChildren();
  for (const [label, value, monospace] of values) {
    const row = add(parent, 'div');
    add(row, 'dt', label);
    add(row, 'dd', value ?? '—', monospace ? 'code' : undefined);
  }
}

function githubLink(parent, label, url, className) {
  if (typeof url !== 'string' || !url.startsWith('https://github.com/')) return;
  const link = add(parent, 'a', label, className);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener';
}

function stamp(value) {
  return value ? new Date(value).toLocaleString() : '—';
}

function badge(node, [label, tone]) {
  node.className = 'pill ' + tone;
  node.replaceChildren();
  add(node, 'span', '', 'dot').setAttribute('aria-hidden', 'true');
  add(node, 'span', label);
}

function announce(value, state = 'ok') {
  const notice = q('#notice');
  notice.textContent = value;
  notice.dataset.state = state;
  notice.hidden = !value;
}

async function request(body, endpoint = 'api/projects') {
  const response = await fetch(
    endpoint,
    body
      ? {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {},
  );
  const data = await response.json();
  if (!response.ok) {
    throw Object.assign(new Error(data.error || '请求失败'), {
      status: response.status,
      ...(data.code !== undefined && { code: data.code }),
      ...(data.operationKey !== undefined && { operationKey: data.operationKey }),
    });
  }
  return data;
}

const repositoryOf = (row) => row.project.profile.repository;
const scanEligible = (row) => row.project.state !== 'removed';
const injectionEligible = (row) => ['active', 'paused'].includes(row.project.state);
const blocking = (row) =>
  row.project.health?.checks.some(
    (check) => check.blocking !== false && check.status !== 'pass',
  );
const ready = (row) =>
  row.project.state === 'active' && !row.stale && !blocking(row);
const injection = injectionPanel({ request, add, badge, onChange: renderList });
const issueFinalization = issueFinalizationPanel({ request, add, badge, facts, githubLink, stamp });
const injectionAlert = (row) => injectionEligible(row) && injection.attention(repositoryOf(row));
const readyWithInjection = (row) => ready(row) && !injectionAlert(row);

function phase(row) {
  if (row.project.state === 'active') {
    if (blocking(row)) return ['暂停准入', 'fail'];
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
          ? readyWithInjection(row)
          : scanEligible(row) && !readyWithInjection(row))),
  );
}

function selectRepository(repository) {
  selected = repository;
  const url = new URL(location.href);
  url.searchParams.set('repo', repository);
  history.replaceState(history.state, '', url);
}

function renderList() {
  const visible = visibleRows();
  const pageCount = Math.max(1, Math.ceil(visible.length / pageSize));
  listPage = Math.min(listPage, pageCount);
  const onPage = visible.slice((listPage - 1) * pageSize, listPage * pageSize);
  const current =
    onPage.find((row) => repositoryOf(row) === selected) ?? onPage[0];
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
  q('#empty-detail').hidden = Boolean(current);
  q('#empty-detail').textContent = rows.length
    ? '调整筛选条件后选择项目。'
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
    const alert = injectionAlert(row);
    button.dataset.tone = tone;
    const [owner, name] = repository.split('/');
    item.querySelector('strong').textContent = name;
    item.querySelector('small span:last-child').textContent =
      label + ' · ' + owner;
    const localStatus = item.querySelector('.repo-injection');
    localStatus.hidden = !alert;
    localStatus.textContent = alert || '';
    button.onclick = (event) => {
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
  for (const check of project.health.checks) {
    const row = add(checks, 'li');
    const summary = add(row, 'div');
    add(summary, 'strong', check.name);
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
    address: '地址',
    namespace: '命名空间',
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

  const fields = q('#project-config');
  facts(fields, [
    ['GitHub 仓库', profile.repository, true],
    ['GitHub 仓库 ID', repositoryId, true],
    ['计划基线 SHA', activePlan?.targetBase, true],
    ['目标分支当前 SHA', observed?.baseSha, true],
    ['Workflow 文件', profile.workflow && '.github/workflows/' + profile.workflow, true],
    ['Workflow 来源', profile.workflow && (workflowChange ? '接入计划安装' : '复用目标仓已有 CI')],
    ['已验证 Workflow blob', workflowBlob ?? (profile.workflow && '等待接入验收'), true],
    ['依赖检查 Workflow', dependencyWorkflow ?? '未配置', true],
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
  const scope = q('#project-scope');
  scope.replaceChildren();
  for (const path of profile.allowedPaths ?? []) add(add(scope, 'li'), 'code', path);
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

function renderEvidence(proof) {
  const panel = q('#evidence');
  panel.replaceChildren();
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

function renderActivity(outstanding, project) {
  const list = q('#activity');
  list.replaceChildren();
  q('#task-count').textContent = String(outstanding.length);
  if (!outstanding.length) add(list, 'li', '暂无待处理任务');
  for (const task of outstanding) {
    const label =
      task.type === 'writer'
        ? '写入占用'
        : task.state === 'awaiting-publication'
          ? '待发布切片'
          : '在途或待核对';
    const item = add(list, 'li');
    add(item, 'span', task.workflowId ?? '工作树占用待核实');
    add(item, 'span', label, 'subtle');
  }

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
  badge(q('#repo-state'), phase(row));
  facts(q('#properties'), [
    ['目标分支', baseBranch, true],
    ['Workflow', workflow, true],
    ['必需 job', job, true],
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
  verify.hidden = state !== 'installing' && state !== 'paused';
  verify.textContent = state === 'paused' ? '恢复接单' : '验收接入';
  verify.onclick = () =>
    showOperator(
      verify.textContent,
      '输入目标仓开放 PR 的编号和完整候选 SHA。协枢会核对 CI 结果和运行依赖。',
      { action: 'verify', repository },
    );

  const resume = q('#resume-plan');
  const planId =
    state === 'removing'
      ? offboardPlan
      : state === 'installing'
        ? onboardPlan
        : null;
  resume.hidden = !planId;
  resume.textContent = state === 'removing' ? '核对卸载结果' : '核对接入 PR';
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
  issueFinalization.render(row);
  renderHealth(project, stale);
  if (governanceLink) governanceLink.href = governanceUrl(repository);
  renderEvidence(project.evidence);
  renderActivity(outstanding, project);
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
    void injection.scan(rows.filter(injectionEligible).map(repositoryOf), selected);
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
        if (!readyWithInjection(next)) needsAttention++;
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
    ['Workflow', workflow, true],
  ]);
  const contents = q('#plan-changes');
  contents.replaceChildren();
  if (plan.kind === 'onboard') {
    const scope = add(contents, 'details');
    add(scope, 'summary', '项目清单与允许修改的路径');
    add(scope, 'pre', JSON.stringify(plan.profile, null, 2), 'command');
    if (!plan.workflowChange)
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
  q('#plan-review').textContent =
    '确认后，由本机控制端提交或找回管理 PR。需要的合并由维护者在 GitHub 完成。';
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
  verify.hidden = verify.disabled = input.action !== 'verify';
  q('#dialog-title').textContent = title;
  q('#operator-repository').textContent = input.repository;
  q('#operator-description').textContent = description;
  q('#operator-submit').textContent = '确认' + title;
  q('#operator-notice').textContent = '';
  q('#plan-preview').hidden = true;
  form.hidden = true;
  operatorForm.hidden = false;
  if (!planner.open) planner.showModal();
  if (input.action === 'verify') operatorForm.elements.pr.focus();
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
  if (operatorAction.action === 'verify') {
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
form.onsubmit = (event) => {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  for (const [key, value] of Object.entries(data)) data[key] = value.trim();
  data.allowedPaths = data.allowedPaths
    .split(/\r?\n/)
    .map((path) => path.trim())
    .filter(Boolean);
  void generatePlan({ ...data, action: 'onboard' });
};

const governanceLink = q('#governance-link');
function governanceUrl(repository) {
  const url = new URL(governanceLink.href, location.href);
  if (repository) url.searchParams.set('repo', repository);
  return url;
}

void load();
