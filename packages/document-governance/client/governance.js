const q = (selector) => document.querySelector(selector);
const defaultGovernanceRules = q('#governance-prompt').textContent;
let governanceRepository;
let governanceRequest = 0;
let governanceReport;
let governanceProjectState;
let governanceProgress;
let progressRequest = 0;
let progressTimer;
let submittingGovernance = false;
let auditPromptText = '';

const governancePhases = {
  registered: '已登记',
  'creating-worktree': '正在创建独立工作树',
  'recovering-worktree': '正在核对原工作树回执',
  'applying-script': '正在执行确定性迁移',
  'starting-claude': '正在启动 Claude',
  'recovering-claude': '正在核对原 Claude 会话',
  'agent-working': 'Claude 处理中，等待候选',
  'needs-review': '需要人工核对',
  unconfirmed: '登记尚未取得 Workflow 回执',
  ready: '本地候选已核对，等待审阅',
};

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

async function request(path, options) {
  const response = await fetch(path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || response.statusText);
  return data;
}

function showGovernancePrompt(repository, report) {
  const conflicts = report?.checks.map(({from,path,detail}) =>
    '- '+(from ? from+' → ' : '')+path+' · '+detail);
  const changes = report?.changes.map(({from,path,action,detail}) =>
    '- '+(action === 'move' ? from+' → '+path : path+' · '+detail));
  q('#governance-prompt').textContent = [
    '在 '+repository+' 的独立工作树核对基准提交 '+(report?.baseSha ?? '[目标完整 SHA]')+'。',
    '先读 AGENTS.md 和 docs/document-governance.md，再打开清单中的原文、目标文件及引用。',
    '将以下协枢共用规则完整同步到目标仓 docs/document-governance.md，保留项目细则，登记实际资料入口和更新时机。',
    report?.sharedRules ?? defaultGovernanceRules,
    '按已确认的迁移清单迁移文档。处理冲突时只改清单涉及的资料，保留有追溯价值的来源，更新现行引用。',
    '无对应落点的旧文档放入 docs/other/。按已有工单约定保留 /to-spec 与 $mattpocock-skills:implement-spec 要求。',
    '需要整理 AGENTS.md 时使用 /agents-md。迁移提交后，从协枢 V2 仓库运行 npm run project -- governance-local <工作树根目录> 复核。',
    '汇报实际改动路径、引用核对结果和仍需维护者决定的问题。', '',
    '冲突清单', ...(conflicts?.length ? conflicts : [report ? '无' : '[文档检查后填入]']), '',
    '迁移清单', ...(changes?.length ? changes : [report ? '无' : '[文档检查后填入]']),
  ].join('\n');
  q('#governance-prompt-status').textContent = report ?
    '已填入所选项目的目标提交和清单。' : '检查文档后填入目标提交和清单。';
}

function formatSize(bytes) {
  return bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KB' : bytes + ' B';
}

function buildReadOnlyAuditPrompt(report) {
  const audit = report?.audit;
  if (!audit) return '';
  const summary = audit.summary;
  const warnings = audit.sizeWarnings.map((item) => '- ' + item.path + '：' + item.detail);
  const broken = audit.brokenLinks.map((item) => '- ' + item.source + ' → ' + item.target + '（' + item.detail + '）');
  const topDocs = audit.inventory.slice(0, 10).map((item) =>
    '- ' + item.path + ' · ' + formatSize(item.bytes) + ' (' + item.bytes + ' B' +
    (item.lines !== null ? ' / ' + item.lines + ' 行' : ' / 未读取正文') + ')' +
    (item.unreadOverLimit ? ' [超 100 KB 读取上限]' : item.overBudget ? ' [超预算]' : ''));
  return [
    '对 ' + report.repository + ' 基准提交 ' + report.baseSha + ' 执行只读上下文与活文档体检。',
    '严格遵守两阶段规则：本次仅做只读盘点与四分类方案输出，等待维护者确认编号后再动手，确认前不得修改任何文件或配置。',
    '保留 `.scratch/` 与 `docs/history/` 等历史过程快照，不回头重写。',
    '',
    '本次自动扫描摘要：活文档 ' + summary.liveDocCount + ' 份，总计 ' + formatSize(summary.totalLiveBytes) +
      '（' + summary.totalLiveBytes + ' B）；体积告警 ' + summary.sizeWarningCount + ' 项；失效相对链接 ' + summary.brokenLinkCount + ' 项。',
    '',
    '体积与读取上限告警',
    ...(warnings.length ? warnings : ['无']),
    '',
    '失效相对链接',
    ...(broken.length ? broken : ['无']),
    '',
    '体积居前的活文档（Top 10）',
    ...(topDocs.length ? topDocs : ['无']),
    '',
    '请结合本机历史会话使用统计（如 `context-audit` Skill 的 `usage-stats.py`）和源码核对，将建议按四类输出并标出每项证据：',
    '1. 删减：零收益/重复/已停用内容与失效链接；',
    '2. 精简与拆分：跨文档重复改为指向主落点的短链接，超预算参考/指南按主题无损拆分；',
    '3A. 硬红线（必须常驻，不可删）：写操作保护、安全边界与仓库不可推断约束；',
    '3B. 待验证软约束：可机械判定的规则优先建议下沉为测试、架构检查或 Hook，不继续往入口规则堆叠文字。',
  ].join('\n');
}

function showGovernanceAudit(report) {
  const card = q('#governance-audit');
  const body = q('#governance-audit-body');
  const status = q('#governance-audit-status');
  const copyStatus = q('#governance-audit-copy-status');
  body.replaceChildren();
  copyStatus.textContent = '';
  auditPromptText = '';
  const audit = report?.audit;
  card.hidden = !audit;
  if (!audit) return;
  const summary = audit.summary;
  status.textContent = '活文档 ' + summary.liveDocCount + ' 份 · 共 ' + formatSize(summary.totalLiveBytes) +
    ' · 体积告警 ' + summary.sizeWarningCount + ' 项 · 失效链接 ' + summary.brokenLinkCount + ' 项';
  auditPromptText = buildReadOnlyAuditPrompt(report);

  if (audit.sizeWarnings.length) {
    add(body, 'h4', '体积与读取上限告警（' + audit.sizeWarnings.length + '）', 'audit-section-title');
    const list = add(body, 'ul', '', 'audit-list');
    for (const item of audit.sizeWarnings) {
      const li = add(list, 'li', '', 'audit-item');
      add(li, 'code', item.path);
      add(li, 'span', item.detail, 'audit-meta');
    }
  }
  if (audit.brokenLinks.length) {
    add(body, 'h4', '失效相对链接（' + audit.brokenLinks.length + '）', 'audit-section-title');
    const list = add(body, 'ul', '', 'audit-list');
    for (const item of audit.brokenLinks) {
      const li = add(list, 'li', '', 'audit-item');
      add(li, 'code', item.source + ' → ' + item.target);
      add(li, 'span', item.detail, 'audit-meta');
    }
  }
  if (!audit.sizeWarnings.length && !audit.brokenLinks.length) {
    add(body, 'p', '活文档体积与相对链接均正常，未发现超预算或失效引用。', 'subtle');
  }

  const inventoryDetails = add(body, 'details');
  add(inventoryDetails, 'summary', '活文档体积清单（按字节降序，共 ' + audit.inventory.length + ' 份）');
  const inventoryList = add(inventoryDetails, 'ul', '', 'audit-list');
  for (const item of audit.inventory) {
    const li = add(inventoryList, 'li', '', 'audit-item');
    add(li, 'code', item.path);
    const meta = formatSize(item.bytes) + ' (' + item.bytes + ' B' +
      (item.lines !== null ? ' · ' + item.lines + ' 行' : ' · 未读取正文') + ')' +
      (item.unreadOverLimit ? ' · 超 100 KB 上限' : item.overBudget ? ' · 超预算' : '');
    add(li, 'span', meta, 'audit-meta');
  }

  const promptDetails = add(body, 'details');
  add(promptDetails, 'summary', '只读体检提示词预览');
  add(promptDetails, 'pre', auditPromptText);
}

function showGovernance(report) {
  governanceReport = report;
  updateGovernanceDispatchButton();
  showGovernancePrompt(report.repository, report);
  showGovernanceAudit(report);
  const plan = q('#governance-plan');
  const moves = report.changes.filter(change=>change.action==='move').length;
  const updates = report.changes.length-moves;
  q('#governance-status').textContent = report.blocked ? report.checks.length+' 项需核对' :
    report.changes.length ? moves+' 项待迁移 · '+updates+' 项待补齐或更新' : '文档目录符合治理规则';
  plan.hidden = false;
  add(plan,'p',report.baseBranch+' · '+report.baseSha+' · Tracker '+(report.tracker==='local'?'本地 Markdown':'GitHub'),'code');
  const grid = add(plan,'div','','governance-layout');
  const navigation = add(grid,'nav','','governance-tree');
  navigation.setAttribute('aria-label','固定文档目录');
  const detail = add(grid,'section','','governance-detail');
  detail.setAttribute('aria-label','文档与迁移详情');
  const labels = {
    ready:['已符合','pass'], move:['待迁移','warn'], missing:['待补齐','warn'],
    conflict:['需核对','warn'], optional:['按需','off'], inapplicable:['不适用','off'],
  };
  const paths = new Set(report.resources.map(node=>node.path));
  function parent(path) {
    const candidate = path.slice(0,path.lastIndexOf('/'));
    return paths.has(candidate) ? candidate : '';
  }
  function sourceLink(container,path,directory=false) {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    return githubLink(container,path,'https://github.com/'+report.repository+'/'+(directory?'tree':'blob')+'/'+report.baseSha+'/'+encoded);
  }
  function matches(node,path) { return path === node.path || path?.startsWith(node.path+'/'); }
  const buttons = new Map();
  function show(node) {
    for (const button of buttons.values()) button.removeAttribute('aria-current');
    buttons.get(node.path)?.setAttribute('aria-current','true');
    detail.replaceChildren();
    add(detail,'h4',node.name);
    add(detail,'p',node.path,'code');
    badge(add(detail,'span'),labels[node.status]);
    if (node.exists) sourceLink(add(detail,'p'),node.path,node.directory);
    if (node.preview !== null) add(detail,'pre',node.preview);
    if (node.entries.length) {
      const entries = add(detail,'ul');
      for (const path of node.entries) sourceLink(add(entries,'li'),path);
    }
    for (const check of report.checks.filter(check=>matches(node,check.path))) {
      add(detail,'p',check.detail, 'notice');
      if (check.from) sourceLink(add(detail,'p'),check.from);
    }
    for (const change of report.changes.filter(change=>matches(node,change.path))) {
      const details = add(detail,'details');
      add(details,'summary',change.action==='move'?change.from+' → '+change.path:
        (change.action==='create'?'新增 ':'更新 ')+change.path);
      add(details,'p',change.detail);
      if (change.previous !== null) {
        sourceLink(add(details,'p'),change.from);
        const old = add(details,'details');
        add(old,'summary','查看原文');
        add(old,'pre',change.previous);
      }
      add(details,'pre',change.preview);
    }
  }
  function renderTree(container,folder='') {
    const list = add(container,'ul');
    for (const node of report.resources.filter(node=>parent(node.path)===folder)) {
      const item = add(list,'li');
      const row = add(item,'div','','governance-node');
      const button = add(row,'button',folder?node.path.slice(folder.length+1):node.path);
      button.type = 'button';
      button.onclick = ()=>show(node);
      buttons.set(node.path,button);
      badge(add(row,'span'),labels[node.status]);
      if (report.resources.some(entry=>parent(entry.path)===node.path)) renderTree(item,node.path);
    }
  }
  renderTree(navigation);
  show(report.resources.find(node=>node.path==='docs/document-governance.md')??report.resources[0]);
  if (!report.changes.length && !report.blocked) return;
  add(plan,'h4','应用迁移计划');
  if (!report.blocked) {
    add(plan,'p','在目标提交的干净独立工作树应用，再核对 Git 差异。','subtle');
    add(plan,'pre','npm run project -- governance-apply '+report.repository+' /path/to/worktree '+report.id);
  }
}

function renderGovernance(repository,state) {
  governanceProjectState = state;
  if (governanceRepository === repository) {
    updateGovernanceDispatchButton();
    return;
  }
  governanceRepository = repository;
  governanceRequest++;
  showGovernanceProgress(null);
  const status = q('#governance-status');
  const button = q('#inspect-governance');
  const plan = q('#governance-plan');
  const clear = () => {
    plan.replaceChildren();
    plan.hidden = true;
    governanceReport = undefined;
    updateGovernanceDispatchButton();
    showGovernancePrompt(repository);
    showGovernanceAudit(null);
  };
  clear();
  status.textContent = '检查目标分支上的规则、模板与任务卡。';
  button.disabled = false;
  button.onclick = async () => {
    const current = ++governanceRequest;
    clear();
    button.disabled = true;
    status.textContent = '正在读取目标分支…';
    try {
      const result = await request('api/governance?' + new URLSearchParams({repository}));
      if (governanceRequest === current) showGovernance(result);
    } catch (error) {
      if (governanceRequest === current) status.textContent = error.message;
    } finally {
      if (governanceRequest === current) button.disabled = false;
    }
  };
  void refreshGovernanceProgress();
}

function updateGovernanceDispatchButton() {
  const button = q('#dispatch-governance');
  const same = governanceReport && governanceProgress?.planId === governanceReport.id;
  button.textContent = same && governanceProgress.phase !== 'unconfirmed' ? '查看原派发' : '派 Agent 改造';
  button.disabled = submittingGovernance || !governanceReport?.dispatchPaths.length ||
    (!same && !['active','installing'].includes(governanceProjectState));
}

function showGovernanceProgress(result) {
  governanceProgress = result;
  updateGovernanceDispatchButton();
  const card = q('#governance-dispatch-progress');
  card.hidden = !result;
  if (!result) return;
  const label = governancePhases[result.phase] ?? result.phase;
  const status = q('#governance-dispatch-state');
  if (status.textContent !== label) status.textContent = label;
  facts(q('#governance-dispatch-receipt'), [
    ['目标提交',result.baseSha,true], ['迁移计划',result.planId,true],
    ['Workflow / Run',result.runId,true],
    ['独立工作树',result.workspace?.path,true], ['Claude 会话',result.sessionId,true],
    ['脚本处理文件数',result.scriptCount], ['本地候选提交',result.candidate?.sha,true],
    ...(result.candidate ? [['实际改动路径',result.candidate.paths.join('\n'),true]] : []),
  ]);
  const outside = result.candidate?.unplanned;
  const unplanned = q('#governance-unplanned');
  unplanned.hidden = !result.candidate;
  unplanned.replaceChildren();
  if (result.candidate) {
    add(unplanned,'h4',outside === undefined ? '此候选核对早于计划外改动记录，请按实际改动路径对照迁移计划审阅。'
      : outside.length ? '计划外改动 · '+outside.length+' 个路径不在迁移计划内，请审阅' : '没有计划外改动');
    for (const {path,diff} of outside ?? []) {
      const detail = add(unplanned,'details');
      add(detail,'summary',path);
      add(detail,'pre',diff);
    }
  }
  const events = q('#governance-dispatch-events');
  events.replaceChildren();
  for (const event of result.events) {
    const li = add(events,'li');
    add(li,'strong',governancePhases[event.phase] ?? event.phase);
    add(li,'span',' · '+stamp(event.at),'subtle');
    if (event.detail) add(li,'p',event.detail,'subtle');
  }
}

async function refreshGovernanceProgress(planId) {
  clearTimeout(progressTimer);
  const current = ++progressRequest;
  if (!governanceRepository || q('#panel-governance').hidden) return;
  const query = new URLSearchParams({repository:governanceRepository});
  if (planId) query.set('planId',planId);
  try {
    const data = await request('api/governance-dispatch?' + query);
    if (current !== progressRequest) return;
    showGovernanceProgress(data);
    if (data?.running) progressTimer = setTimeout(()=>void refreshGovernanceProgress(data.planId),2500);
  } catch (error) {
    if (current !== progressRequest || !governanceProgress) return;
    q('#governance-dispatch-state').textContent = '暂时无法回读进度。'+error.message;
    if (governanceProgress.running) progressTimer = setTimeout(()=>void refreshGovernanceProgress(planId),4000);
  }
}

const governanceDialog = q('#governance-dispatch-dialog');
q('#dispatch-governance').onclick = () => {
  const plan = governanceReport;
  if (!plan) return;
  if (governanceProgress?.planId === plan.id && governanceProgress.phase !== 'unconfirmed') {
    void refreshGovernanceProgress(plan.id);
    q('#governance-dispatch-progress').scrollIntoView({block:'nearest'});
    return;
  }
  facts(q('#governance-dispatch-confirm-facts'),[
    ['仓库',plan.repository], ['目标提交',plan.baseSha,true], ['迁移计划',plan.id,true],
  ]);
  const list = q('#governance-dispatch-scope');
  list.replaceChildren();
  for (const path of plan.dispatchPaths) add(add(list,'li'),'code',path);
  q('#governance-dispatch-error').textContent = '';
  governanceDialog.showModal();
};
q('#cancel-governance-dispatch').onclick = () => governanceDialog.close();
governanceDialog.oncancel = event => { if (submittingGovernance) event.preventDefault(); };
q('#governance-dispatch-form').onsubmit = async event => {
  event.preventDefault();
  if (submittingGovernance || !governanceReport) return;
  const plan = governanceReport;
  const buttons = [q('#confirm-governance-dispatch'),q('#cancel-governance-dispatch')];
  submittingGovernance = true;
  buttons.forEach(button=>{button.disabled=true;});
  updateGovernanceDispatchButton();
  q('#governance-dispatch-error').textContent = '';
  try {
    const result = await request('api/governance-dispatch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'governance-dispatch',
        repository: plan.repository,
        planId: plan.id,
        baseSha: plan.baseSha,
        confirmed: true,
      }),
    });
    showGovernanceProgress(result);
    governanceDialog.close();
    q('#governance-dispatch-progress').scrollIntoView({block:'nearest'});
    void refreshGovernanceProgress(plan.id);
  } catch (error) {
    q('#governance-dispatch-error').textContent = error.message;
    void refreshGovernanceProgress(plan.id);
  } finally {
    submittingGovernance = false;
    buttons.forEach(button=>{button.disabled=false;});
    updateGovernanceDispatchButton();
  }
};

q('#copy-governance-prompt').onclick = async () => {
  const prompt = q('#governance-prompt');
  const text = prompt.textContent;
  let message;
  try {
    await navigator.clipboard.writeText(text);
    message = '已复制提示词。';
  } catch {
    message = '请选中下方提示词文字进行复制。';
  }
  if (prompt.textContent === text) q('#governance-prompt-status').textContent = message;
};

q('#copy-audit-prompt').onclick = async () => {
  if (!auditPromptText) return;
  const text = auditPromptText;
  let message;
  try {
    await navigator.clipboard.writeText(text);
    message = '已复制只读体检提示词。';
  } catch {
    message = '请展开下方「只读体检提示词预览」手动复制。';
  }
  if (auditPromptText === text) q('#governance-audit-copy-status').textContent = message;
};

async function loadProjects() {
  const select = q('#repository');
  const notice = q('#notice');
  try {
    const rows = await request('api/projects');
    if (!rows.length) {
      notice.textContent = '还没有受管项目。';
      return;
    }
    const projects = new Map(rows.map(({ project }) => [project.profile.repository, project.state]));
    for (const repository of projects.keys()) select.add(new Option(repository, repository));
    const url = new URL(location.href);
    const requested = url.searchParams.get('repo');
    if (projects.has(requested)) select.value = requested;
    select.onchange = () => {
      url.searchParams.set('repo', select.value);
      history.replaceState(history.state, '', url);
      notice.hidden = true;
      q('#panel-governance').hidden = false;
      renderGovernance(select.value, projects.get(select.value));
    };
    select.disabled = false;
    if (requested && !projects.has(requested)) {
      select.selectedIndex = -1;
      notice.textContent = '找不到指定的仓库，请选择受管项目。';
      return;
    }
    select.onchange();
  } catch (error) {
    notice.textContent = '无法读取项目。' + error.message;
  }
}

void loadProjects();
