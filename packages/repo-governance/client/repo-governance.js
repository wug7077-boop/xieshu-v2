const STATUS_META = {
  healthy: { label: '健康', cls: 'rg-pill-ok' },
  pass: { label: '通过', cls: 'rg-pill-ok' },
  'pending-verification': { label: '待首轮实证', cls: 'rg-pill-info' },
  observing: { label: '观察档', cls: 'rg-pill-info' },
  'needs-attention': { label: '需关注', cls: 'rg-pill-wait' },
  missing: { label: '缺失', cls: 'rg-pill-wait' },
  drifted: { label: '已漂移', cls: 'rg-pill-wait' },
  conflict: { label: '冲突（不强覆盖）', cls: 'rg-pill-bad' },
  fail: { label: '未通过', cls: 'rg-pill-bad' },
  error: { label: '异常', cls: 'rg-pill-bad' },
  disabled: { label: '按开关未启用', cls: 'rg-pill-neutral' },
  unknown: { label: '不可达', cls: 'rg-pill-neutral' },
  pending: { label: '待审批', cls: 'rg-pill-wait' },
  approved: { label: '已批准', cls: 'rg-pill-ok' },
  rejected: { label: '已驳回', cls: 'rg-pill-bad' },
  revoked: { label: '已撤回', cls: 'rg-pill-neutral' },
};

const SOURCE_LABELS = {
  'xieshu-injected': '协枢注入',
  'template-required': '模板要求',
  'project-extra': '项目追加',
};

const DIM_LABELS = {
  delivery: '① 交付通道',
  injection: '② 规则与护栏注入',
  docs: '③ 文档治理',
  code: '④ 代码治理',
};

const state = {
  overview: null,
  qualityProjects: null,
  selectedRepo: null,
  detail: null,
  activeTab: 'mechanical',
  sourceFilter: 'all',
  layoutMode: 'pillars',
  selectedItemIds: new Set(),
  selectedDocItemIds: new Set(),
  daemonAvailable: false,
  daemonStatusText: '检测中',
  pendingControl: new Map(),
  readVersion: 0,
  loading: false,
  submitting: false,
  navigationPending: false,
};

const byId = id => document.getElementById(id);
const fullSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'className') node.className = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden') node[key] = Boolean(value);
    else node.setAttribute(key, String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function pill(status, customLabel) {
  const meta = STATUS_META[status] ?? { label: status ?? 'unknown', cls: 'rg-pill-neutral' };
  return el('span', { className: `rg-pill ${meta.cls}` }, customLabel ?? meta.label);
}

function setStatus(text, kind = 'info') {
  const node = byId('status-banner');
  node.textContent = text;
  node.dataset.kind = kind;
}

function setNotice(text, kind = 'info') {
  const node = byId('notice-banner');
  if (!text) {
    node.hidden = true;
    node.textContent = '';
    return;
  }
  node.hidden = false;
  node.textContent = text;
  node.dataset.kind = kind;
}

async function apiJson(path, options = {}) {
  try {
    const response = await fetch(path, options);
    const body = await response.json();
    return { ok: response.ok, status: response.status, body };
  } catch {
    return { ok: false, status: 503, body: { code: 'control-end-timeout', error: '服务不可达或回执无法解析，请核对当前状态' } };
  }
}

function newOpKey() {
  return (globalThis.crypto?.randomUUID?.() ?? `op-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

function showDaemonStatus(res) {
  const badge = byId('daemon-badge');
  if (res.ok) {
    state.daemonAvailable = true;
    state.daemonStatusText = '4330 控制端已连接';
    badge.className = 'rg-pill rg-pill-ok';
    badge.textContent = '4330 已连接';
  } else {
    state.daemonAvailable = false;
    state.daemonStatusText = res.body?.error || '4330 控制端未启动或不可达';
    badge.className = 'rg-pill rg-pill-wait';
    badge.textContent = '4330 未连接（只读巡检可用）';
  }
}

function verifiedReceipt(receipt, sha) {
  return receipt?.status === 'hit' && receipt.verified === true && fullSha(sha) && receipt.commitSha === sha;
}

function ciReceiptLabel(receipt, sha) {
  if (receipt?.status === 'hit') return verifiedReceipt(receipt, sha) ? '缓存命中 · 已实证' : '缓存命中 · 未验真';
  if (receipt?.status === 'fetching') return '后台补拉中…';
  return receipt?.status === 'miss' ? '未命中 · 待实证' : '暂无法确认';
}

function qualityMount() {
  const mount = document.querySelector?.('main[data-quality-url]')?.dataset.qualityUrl;
  return mount === '/xieshu/quality/' ? mount : null;
}

function qualityHref(repository, run, extra = {}) {
  const params = new URLSearchParams({ tab: 'business', repo: repository, ...extra });
  if (run) params.set('run', run);
  return `${qualityMount()}#${params}`;
}

const LOCAL_SYNC_LABELS = {
  synced: '同步',
  ahead: '领先',
  behind: '落后',
  diverged: '分叉',
  unknown: '未知',
};

// The standalone governance page follows the quality center's repository keys.
const qualityRepoKey = name => typeof name === 'string' && !name.startsWith('local/') ? name.toLowerCase() : name;

function trackingSummaryText(tracking) {
  if (!tracking) return '';
  const parts = [];
  if (tracking.mainlineVerdict) parts.push(`远程主线 ${tracking.mainlineVerdict}`);
  if (tracking.developingCount) {
    parts.push(`开发中 ${tracking.developingCount}` + (tracking.failedDevCount ? `（失败 ${tracking.failedDevCount}）` : ''));
  }
  if (tracking.pendingReviewCount) parts.push(`待主线复核 ${tracking.pendingReviewCount}`);
  if (tracking.localRole === 'task-worktree') {
    parts.push('本地主线 未知（独立任务工作树）');
  } else if (tracking.localRole === 'other-branch') {
    parts.push('本地主线 未知（当前非默认分支）');
  } else if (tracking.localBranch || tracking.localStatus !== 'unknown') {
    const syncText = LOCAL_SYNC_LABELS[tracking.localStatus] ?? '未知';
    const dirtyText = tracking.localDirty === true ? ' · 有未提交修改' : '';
    parts.push(`本地主线${tracking.localBranch ? ' ' + tracking.localBranch : ''} ${syncText}${dirtyText}`);
  }
  if (tracking.localObservedAt) parts.push('检出采集 ' + tracking.localObservedAt);
  if (tracking.degraded) parts.push('来源异常或截断，请核对');
  return parts.join(' · ');
}

function mainlineProblem(row, issues = row.issues) {
  if (issues || row.status === 'incomplete') return '测试记录不完整';
  if (row.status === 'local') return '本地项目，无远程主线';
  if (row.status === 'unavailable') return '远程主线核对失败';
  if (row.status === 'stale') return '主线观测已变化，请重新核对';
  if (row.status === 'unverified') return '远程主线未核对';
  if (row.status === 'empty' || (row.status === 'missing' && !row.hasReports)) return '主线未采集';
  if (row.status === 'missing') return '主线当前提交缺报告';
  if (row.status !== 'ready' || !row.runId || row.mainline?.status !== 'verified'
      || qualityRepoKey(row.mainline.repository) !== qualityRepoKey(row.repository) || !fullSha(row.mainline.headSha)) return '主线证据不可用';
  if (row.dirty || row.checkoutChanged) return '采集时有本地修改或版本变化';
  if (row.headSha !== row.mainline.headSha) return '受测版本与主线提交不符';
  return '';
}

function otherRounds(counts, matched = false) {
  return [['mainline', matched ? '主线' : '历史主线'], ['development', '开发'], ['pr', 'PR'], ['experiment', '试验'], ['legacy', '未分类']]
    .filter(([key]) => counts?.[key] > 0)
    .map(([key, name]) => name + ' ' + counts[key]).join('、');
}

function reportLabel(repository) {
  const index = state.qualityProjects;
  if (!index) return null;
  if (index.loading) return el('span', { className: 'rg-muted' }, '测试报告读取中…');
  if (!index.byRepo) return el('span', { className: 'rg-muted' }, '测试报告不可用');
  const row = index.byRepo.get(qualityRepoKey(repository));
  if (!row) return el('span', { className: 'rg-muted' }, index.issues ? '测试记录不完整' : '暂无报告');
  const problem = mainlineProblem(row, index.issues);
  const label = problem || (row.hasBaseline ? '主线已采集' : '主线已采集，缺业务基线');
  const others = otherRounds(row.counts, !problem);
  const tracking = trackingSummaryText(row.tracking);
  const link = el('a', { href: qualityHref(repository, problem ? null : row.runId) },
    label + (others ? ' · ' + others : '') + ' ↗');
  if (!tracking) return link;
  const devLink = row.tracking.developingCount
    ? el('a', { href: qualityHref(repository, null, { view: 'developing' }) }, '查看开发中 ↗')
    : null;
  return el('span', {}, link, el('div', { className: 'rg-muted' },
    `${tracking}（正式结论以远程主线为准）`, devLink ? ' ' : null, devLink));
}

async function loadQualityProjects(version) {
  const mount = qualityMount();
  const container = byId('quality-projects');
  if (!container || !mount) return;
  state.qualityProjects = { loading: true };
  const res = await apiJson(`${mount}api/projects`);
  if (version !== state.readVersion) return;
  container.hidden = false;
  const { projects, issues } = res.body ?? {};
  if (!res.ok || !Array.isArray(projects) || projects.some(row => !row?.repository)) {
    state.qualityProjects = {};
    container.replaceChildren('测试报告目录不可用，无法核对项目范围。治理统计独立计算。');
  } else {
    const managed = new Set(state.overview.repositories.map(row => qualityRepoKey(row.repository)));
    const unmanaged = projects.filter(row => !managed.has(qualityRepoKey(row.repository)));
    const extraList = (name, rows) => el('details', {},
      el('summary', {}, name + '（' + rows.length + '）'),
      el('ul', {}, rows.map(row =>
        el('li', {}, el('span', { className: 'mono' }, row.repository), ' · ', reportLabel(row.repository)))),
    );
    const directoryIssues = res.body.directoryIssues ?? issues;
    state.qualityProjects = { byRepo: new Map(projects.map(row => [qualityRepoKey(row.repository), row])), issues:directoryIssues };
    const note = directoryIssues ? `报告目录有 ${directoryIssues} 条无法归属项目的读取提示，暂不汇总测试结果。` :
      issues ? `已按项目隔离 ${issues} 份异常记录，其他项目仍可核对。` : '';
    const untested = unmanaged.filter(row => row.hasReports === false);
    container.replaceChildren(el('p', { className: 'rg-muted' },
      `测试证据按最近核对的远程主线显示。仅有报告的项目不计入接管统计。${note}`),
      extraList('仅有测试报告的项目', unmanaged.filter(row => row.hasReports === true)),
      ...(untested.length ? [extraList('仅有主线核对记录的项目', untested)] : []));
  }
  for (const cell of document.querySelectorAll('[data-report-repo]')) {
    cell.replaceChildren(reportLabel(cell.dataset.reportRepo));
  }
}

function renderOverview() {
  const data = state.overview;
  if (!data) return;
  byId('overview-meta').textContent = `核验时间：${data.generatedAt ?? '-'}`;
  const counts = data.counts ?? {};
  const strip = byId('overview-summary');
  strip.replaceChildren(
    ...[
      ['受管仓总数', counts.total ?? 0],
      ['健康', counts.healthy ?? 0],
      ['待首轮实证', counts['pending-verification'] ?? 0],
      ['观察档', counts.observing ?? 0],
      ['需关注', counts['needs-attention'] ?? 0],
      ['已漂移', counts.drifted ?? 0],
      ['不可达', counts.unknown ?? 0],
    ].map(([label, value]) => el('div', { className: 'rg-stat-card' },
      el('span', { className: 'rg-muted' }, label),
      el('strong', {}, String(value)),
    )),
  );

  const wrap = byId('overview-table-wrap');
  const search = byId('repo-search')?.value.trim().toLowerCase() ?? '';
  const status = byId('repo-status')?.value || 'all';
  const all = data.repositories ?? [];
  const repos = all.filter(row => row.repository.toLowerCase().includes(search)
    && (status === 'all' || (row.takeover?.status ?? 'unknown') === status));
  const count = byId('repo-result-count');
  if (count) count.textContent = `显示 ${repos.length} / ${all.length} 个受管仓`;
  if (repos.length === 0) {
    wrap.replaceChildren(
      el('p', { className: 'rg-muted' }, all.length
        ? '没有匹配的仓库，请调整关键词或重置筛选。' : '登记库（registry.sqlite）中暂无已接入受管仓。未接入仓不会进入多仓治理清单。'),
    );
    return;
  }

  const tbody = el('tbody', {}, repos.map(row => {
    const dims = row.takeover?.dimensions ?? {};
    const shaShort = row.commitSha ? row.commitSha.slice(0, 8) : '不可达';
    const l1Tag = row.l1Enabled ? 'L1 开' : 'L1 关';
    return el('tr', { dataset: { repository: row.repository } },
      el('td', {},
        el('div', { className: 'mono' }, el('strong', {}, row.repository)),
        el('div', { className: 'rg-muted' }, `${row.baseBranch} · ${row.binding ? `${row.binding.template} (${row.binding.tier})` : '未绑定策略'}`),
        state.qualityProjects ? el('div', { dataset: { reportRepo: row.repository } }, reportLabel(row.repository)) : null,
      ),
      el('td', { dataset: { label: '总态' } }, pill(row.takeover?.status ?? 'unknown')),
      ...Object.entries(DIM_LABELS).map(([key, label]) =>
        el('td', { dataset: { label } }, pill(dims[key]?.status ?? 'unknown'),
          el('div', { className: 'rg-muted' }, (key === 'injection' ? `${l1Tag} · ` : '') + (dims[key]?.reason ?? '')))),
      el('td', { className: 'mono', dataset: { label: '提交 / 核验' } },
        el('div', {}, shaShort),
        el('div', { className: 'rg-muted' }, row.checkedAt ?? '-'),
        el('div', { className: 'rg-muted' }, `CI 回执${ciReceiptLabel(row.ciReceipt, row.commitSha)}`),
      ),
      el('td', {},
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-primary',
          'aria-label': `进入单仓 ${row.repository}`,
          onClick: () => openRepoDetail(row.repository, { fromOverview: true }),
        }, '进入单仓'),
        el('button', {
          type: 'button', className: 'btn btn-sm rg-open-flow',
          'aria-label': `查看 ${row.repository} 门禁执行图`,
          onClick: () => openRepoDetail(row.repository, { fromOverview: true, flow: true }),
        }, '门禁执行图'),
      ),
    );
  }));

  wrap.replaceChildren(el('table', { className: 'rg-table' },
    el('thead', {}, el('tr', {},
      el('th', {}, '已接入受管仓'),
      el('th', {}, '总态'),
      el('th', {}, '① 交付通道'),
      el('th', {}, '② 规则与护栏注入'),
      el('th', {}, '③ 文档治理'),
      el('th', {}, '④ 代码治理'),
      el('th', {}, '提交 SHA / 核验时间'),
      el('th', {}, '操作'),
    )),
    tbody,
  ));
}

function filteredChecklistItems(items) {
  if (state.sourceFilter === 'all') return items;
  if (state.sourceFilter === 'gap') return items.filter(item => item.isGap);
  if (state.sourceFilter === 'selected') return items.filter(item => state.selectedItemIds.has(item.id));
  return items.filter(item => item.source === state.sourceFilter);
}

function selectableGap(item) {
  return item.isGap && !item.forceOverwriteBlocked && item.actionCategory !== 'external-prerequisite';
}

function checklistGroups() {
  const detail = state.detail;
  const items = filteredChecklistItems(detail?.items ?? []);
  const byPillar = state.layoutMode === 'pillars';
  const groups = byPillar ? detail?.pillars : detail?.timings;
  return (groups ?? []).map(group => ({
    ...group,
    rows: items.filter(item => byPillar ? item.pillar === group.id : item.timings?.includes(group.id)),
  })).filter(group => group.rows.length);
}

function visibleGapIds() {
  return new Set(checklistGroups().flatMap(group => group.rows.filter(selectableGap).map(item => item.id)));
}

function projectWriteBlocker(detail, docs = false) {
  if (!detail || detail.repoReachable === false) return '源仓不可达';
  if (!fullSha(detail.commitSha)) return '缺少完整的 40 位提交 SHA';
  if (docs && (detail.documentGovernance?.reachable === false || !fullSha(detail.documentGovernance?.baseSha))) {
    return '文档源仓不可达或文档基准 SHA 不完整';
  }
  return '';
}

function updateSelectionBar() {
  const count = state.selectedItemIds.size;
  const visible = visibleGapIds();
  const hidden = [...state.selectedItemIds].filter(id => !visible.has(id)).length;
  const blocked = projectWriteBlocker(state.detail);
  byId('selected-count').textContent = `已勾选 ${count} 项欠账`
    + (hidden ? ` · 已隐藏 ${hidden} 项，请查看已选或移除隐藏项后再处理` : '')
    + (blocked ? ` · ${blocked}，已停用派工和项目级本机写入` : '');
  const remove = byId('btn-remove-hidden');
  if (remove) remove.hidden = !hidden;
  byId('btn-select-all-gaps').disabled = !visible.size;
  byId('btn-clear-selection').disabled = !count;
  const disabled = state.loading || state.submitting || !count || hidden > 0;
  byId('btn-entry-issue').disabled = disabled;
  byId('btn-entry-orca').disabled = disabled || !!blocked;
}

// A mapping belongs to this particular detail read. Never carry it across
// refreshes or use a matching filename, title or gate on its own.
const qualityByDetail = new WeakMap();
function checkedRuleLinks(detail, data) {
  const row = data.ruleLinks;
  if (!row || row.repository !== detail.repository || data.headSha !== detail.commitSha ||
      row.headSha !== detail.commitSha || row.runId !== data.runId || row.catalogDigest !== data.catalogDigest ||
      row.baselineDigest !== data.baseline?.digest || !row.binding || !detail.binding ||
      row.binding.template !== detail.binding.template || row.binding.revision !== detail.binding.revision ||
      ![row.digest, row.catalogDigest, row.baselineDigest].every(id => /^[a-f0-9]{64}$/.test(id)) ||
      !Array.isArray(row.rules) || !Array.isArray(row.tickets)) return null;
  return row;
}

function ticketEvidence(detail, item, ticket) {
  const decision = detail.waivers?.find(w => ticket.waiverId && w.id === ticket.waiverId &&
    w.repository === detail.repository && [`gate:${w.gateId}`, `extra:${w.gateId}`].includes(item.id));
  const waiver = !ticket.waiverId ? '未关联' : !decision ? '无同仓同门禁原件'
    : decision.status === 'approved' && !(Date.parse(decision.expiresAt) > Date.now()) ? '已过期或期限缺失'
    : ({ approved:'原件已批准', rejected:'已驳回', revoked:'已撤回', pending:'待决定' })[decision.status] ?? '待核实';
  const receipt = ticket.review;
  const review = !receipt ? '未取证' : receipt.partial ? '仅部分用例有复核记录' :
    receipt.status === 'reviewed' && !(Date.parse(receipt.expiresAt) > Date.now()) ? '已过期或期限缺失' :
      ({reviewed:'本地复核通过',review:'待复核','review-expired':'已过期','review-invalid':'复核无效',
        observed:'无需等价复核',gap:'保护缺失',unavailable:'证据不足'})[receipt.status] ?? '待核实';
  const retest = ({passed:'验证通过',failed:'验证失败',gap:'保护缺失',changed:'预期变更',unknown:'证据不足'})[ticket.retest] ?? '待复测';
  return el('details', { className:'rg-muted' },
    el('summary', {}, `原工单 #${ticket.number} · 整改复测 ${retest}`),
    el('p', {}, `等价复核 · ${review}${receipt?.evidenceDigest ? ' · ' + receipt.evidenceDigest : ''}`),
    el('p', {}, `治理豁免 · ${waiver}${ticket.waiverId ? ' · ' + ticket.waiverId : ''}${decision?.rule ? ' · 限 ' + decision.rule : ''}`),
    el('p', {}, ticket.originalRunId ? `整改复测 · ${ticket.originalRunId} → ${qualityByDetail.get(detail).runId} · ${retest}` : '缺少原轮次，待复测'),
    el('small', {}, '三项分别核对，不能代替合并批准。'));
}

function ruleReference(detail, item) {
  if (!qualityMount()) return null;
  const row = qualityByDetail.get(detail);
  const rule = row?.rules.find(r => r.id === item.id);
  if (!rule) return item.pillar === 'test'
    ? el('small', {className:'rg-muted'}, '未关联可核验的业务要求') : null;
  const params = new URLSearchParams({tab:'business',repo:row.repository,run:row.runId,rule:rule.id,mapping:row.digest});
  return el('div', { className:'rg-item-links' },
    el('a', { href:qualityMount() + '#' + params, dataset:{ qualityRule:rule.id } },
      `关联业务要求 ${rule.requirements} 项 · 用例 ${rule.caseCount} 条 ↗`),
    row.tickets.filter(t => t.ruleIds.includes(item.id)).map(t => ticketEvidence(detail,item,t)));
}

function showRuleLinks(detail, data, summary) {
  const row = checkedRuleLinks(detail,data);
  const params = new URL(location.href).searchParams;
  const pinned = ['rule','qualityRun','mapping'].some(key=>params.has(key));
  const target = params.get('rule');
  if (pinned && (!row || ['repository','rule','qualityRun','mapping'].some(key=>params.getAll(key).length !== 1) ||
      params.get('repository') !== row.repository || params.get('mapping') !== row.digest ||
      params.get('qualityRun') !== row.runId || !row.rules.some(r=>r.id === target) ||
      detail.items.filter(i=>i.id === target).length !== 1)) {
    summary.append(el('p', {}, '关联规则链接已失效或版本不符，未定位其他规则。'));
    setStatus('无法核实同一版治理规则与质量回执，请重新核对。', 'error');
    return;
  }
  if (!row) {
    summary.append(el('p', {}, data.ruleLinks ? '治理提交或策略修订不符，未关联规则。' : '尚无同版治理规则与业务要求关联。'));
    return;
  }
  qualityByDetail.set(detail,row);
  if (pinned) {
    state.sourceFilter = 'all';
    state.layoutMode = 'pillars';
    setActiveTab('mechanical');
    syncToggleButtons();
  }
  renderChecklist();
  syncActions();
  if (pinned) {
    const item = [...document.querySelectorAll('[data-item-id]')].find(el=>el.dataset.itemId === target);
    if (item) {
      item.setAttribute('tabindex','-1');
      item.focus?.({preventScroll:true});
      item.scrollIntoView({block:'center'});
      setStatus(`已定位 ${target} · ${row.binding.template} 修订 ${row.binding.revision} · 轮次 ${row.runId}`);
    } else setStatus('当前治理清单未展示此规则，未定位其他规则。', 'error');
  }
}

function renderChecklistItem(item) {
  const detail = state.detail;
  const selectable = selectableGap(item);
  const checkbox = el('input', {
    type: 'checkbox',
    dataset: { gapId: item.id },
    checked: state.selectedItemIds.has(item.id),
    disabled: !selectable,
    'aria-label': `勾选欠账 ${item.title}`,
    onChange: event => {
      if (!selectable || !currentTarget(detail) || state.submitting) return;
      if (event.target.checked) state.selectedItemIds.add(item.id);
      else state.selectedItemIds.delete(item.id);
      if (state.sourceFilter === 'selected') return renderChecklist();
      for (const box of document.querySelectorAll('[data-gap-id]')) {
        if (box.dataset.gapId === item.id) box.checked = event.target.checked;
      }
      updateSelectionBar();
    },
  });

  const actionNodes = [];
  if (item.actionCategory === 'local-fix' && item.localFixAction === 'git-hooks-install') {
    actionNodes.push(el('button', {
      type: 'button',
      className: 'btn btn-sm',
      dataset: { projectWrite: 'git-hooks-install' },
      disabled: !!projectWriteBlocker(detail),
      onClick: () => runAction(detail, runLocalGitHooksInstall),
    }, '① 安装 L1 Git Hook'));
  } else if (item.actionCategory === 'local-fix' && item.localFixAction === 'injection-sync-user') {
    actionNodes.push(el('button', {
      type: 'button',
      className: 'btn btn-sm',
      onClick: () => runAction(detail, () => runLocalInjectionSync('user')),
    }, '① 同步本机注入底座'));
  }
  if (item.forceOverwriteBlocked) {
    actionNodes.push(el('span', { className: 'rg-conflict-note' }, '④ 冲突不强覆盖'));
  }
  if (item.externalLink) {
    actionNodes.push(el('a', {
      className: 'btn btn-sm',
      href: item.externalLink,
      target: '_blank',
      rel: 'noopener noreferrer',
    }, '外链 ↗'));
  }

  return el('div', { className: 'rg-item', dataset: { itemId: item.id, source: item.source, pillar: item.pillar } },
    checkbox,
    el('div', { className: 'rg-item-main' },
      el('div', { className: 'rg-item-title-row' },
        el('strong', {}, item.title),
        pill(item.status),
        el('span', { className: 'rg-tag' }, SOURCE_LABELS[item.source] ?? item.source),
        item.isGap ? el('span', { className: 'rg-tag' }, '缺口') : null,
      ),
      el('div', { className: 'rg-muted' }, item.detail ?? ''),
      ruleReference(detail,item),
      el('div', { className: 'rg-item-tags' },
        ...(item.timings ?? []).map(t => el('span', { className: 'rg-tag mono' }, t)),
        item.anchor ? el('span', { className: 'rg-tag mono' }, item.anchor) : null,
      ),
    ),
    el('div', { className: 'rg-item-actions' }, ...actionNodes),
  );
}

function renderChecklist() {
  if (!state.detail) return;
  const container = byId('checklist-container');
  const byPillar = state.layoutMode === 'pillars';
  const groups = checklistGroups().map(({ id, label, description, rows }) =>
    el('article', {
      className: 'rg-group',
      id: byPillar ? `pillar-group-${id}` : undefined,
      dataset: byPillar ? { pillarGroup: id } : { timingLane: id },
    },
      el('header', { className: 'rg-group-head' },
        el('div', {}, el('strong', {}, label), ' ', el('span', { className: 'rg-muted' }, description)),
        byPillar && id === 'test' && qualityMount() ? el('button', {
          type: 'button', className: 'btn btn-sm', 'aria-controls': 'quality-reference',
          onClick: () => byId('quality-reference').scrollIntoView({ block: 'center' }),
        }, '查看本仓业务保护（只读）') : null,
        el('span', { className: 'rg-muted' }, `${rows.length} 项`),
      ),
      el('div', { className: 'rg-group-list' }, rows.map(renderChecklistItem)),
    ));
  if (!groups.length) groups.push(el('p', { className: 'rg-muted' }, '当前筛选下没有条目，可切换至全部查看。'));
  container.replaceChildren(...groups);
  updateSelectionBar();
}

function renderPolicyForm() {
  const detail = state.detail;
  if (!detail) return;
  const templates = detail.templates ?? [];
  const binding = detail.binding;
  const tplSelect = byId('policy-template');
  const selectedTemplate = binding?.template ?? (templates[0]?.id ?? 'node-js-ts@1');
  tplSelect.replaceChildren(...templates.map(tpl =>
    el('option', { value: tpl.id, selected: tpl.id === selectedTemplate }, `${tpl.id} — ${tpl.description}`),
  ));

  const renderTraits = tplId => {
    const tpl = templates.find(t => t.id === tplId);
    const activeTraits = new Set(binding?.traits ?? []);
    const wrap = byId('policy-traits');
    const supported = tpl?.supportedTraits ?? [];
    if (supported.length === 0) {
      wrap.replaceChildren(el('span', { className: 'rg-muted' }, '当前模板无可选特征'));
      return;
    }
    wrap.replaceChildren(...supported.map(trait =>
      el('label', { className: 'rg-trait-opt' },
        el('input', { type: 'checkbox', name: 'trait', value: trait, checked: activeTraits.has(trait) }),
        el('span', {}, trait),
      ),
    ));
  };

  tplSelect.onchange = () => renderTraits(tplSelect.value);
  renderTraits(selectedTemplate);

  byId('policy-tier').value = binding?.tier ?? 'standard';
  const protectedPaths = binding?.protectedPaths?.length ? binding.protectedPaths : ['docs/code-governance.json'];
  byId('policy-protected-paths').value = protectedPaths.join('\n');
  byId('binding-revision').textContent = binding ? `当前修订 rev=${binding.revision ?? 1}` : '尚未绑定（rev=0）';
  byId('policy-feedback').textContent = pendingRequest(detail)
    ? '本仓原策略回执待核对，请使用仓库详情顶部的原请求核对入口。' : '';
}

function renderWaivers() {
  const detail = state.detail;
  const wrap = byId('waiver-list');
  const waivers = detail?.waivers ?? [];
  if (waivers.length === 0) {
    wrap.replaceChildren(el('p', { className: 'rg-muted' }, '本仓暂无代码治理豁免申请记录。'));
    return;
  }
  wrap.replaceChildren(...waivers.map(w => {
    const actions = [];
    if (pendingRequest(detail, w.id)) {
      actions.push(el('span', { className: 'rg-muted' }, '原决定回执待核对，请使用仓库详情顶部的原请求核对入口。'));
    } else if (w.status === 'pending') {
      actions.push(
        el('button', { type: 'button', className: 'btn btn-sm btn-primary', disabled: !state.daemonAvailable, onClick: () => runAction(detail, () => decideWaiver(w.id, 'approve')) }, '批准'),
        el('button', { type: 'button', className: 'btn btn-sm', disabled: !state.daemonAvailable, onClick: () => runAction(detail, () => decideWaiver(w.id, 'reject')) }, '驳回'),
      );
    } else if (w.status === 'approved') {
      actions.push(
        el('button', { type: 'button', className: 'btn btn-sm', disabled: !state.daemonAvailable, onClick: () => runAction(detail, () => decideWaiver(w.id, 'revoke')) }, '撤回'),
      );
    }
    return el('div', { className: 'rg-waiver-card', dataset: { waiverId: w.id } },
      el('div', { className: 'rg-waiver-head' },
        el('strong', { className: 'mono' }, `${w.id} · ${w.gateId}${w.rule ? ` (${w.rule})` : ''}`),
        pill(w.status),
      ),
      el('div', { className: 'rg-muted' }, `理由：${w.reason} · 到期：${w.expiresAt}`),
      actions.length > 0 ? el('div', { className: 'rg-waiver-actions' }, ...actions) : null,
    );
  }));
}

function renderPrerequisites() {
  const detail = state.detail;
  const wrap = byId('prerequisites-list');
  const list = [...(detail?.externalPrerequisites ?? [])];
  if (!state.daemonAvailable) {
    list.unshift({
      id: 'prereq:4330-offline',
      title: '4330 控制端服务未启动或不可达',
      reason: state.daemonStatusText,
      guidance: '策略绑定与豁免审批必须经 4330 办理。请在可信控制树运行：xieshu daemon',
      forceOverwriteBlocked: true,
    });
  }
  if (list.length === 0) {
    wrap.replaceChildren(el('p', { className: 'rg-muted' }, '当前无待处理的外部或环境前置冲突。'));
    return;
  }
  wrap.replaceChildren(...list.map(pr =>
    el('div', { className: 'rg-prereq-card', dataset: { prereqId: pr.id } },
      el('div', { className: 'rg-prereq-head' },
        el('strong', {}, pr.title),
        pr.forceOverwriteBlocked ? el('span', { className: 'rg-pill rg-pill-bad' }, '绝不强覆盖') : null,
      ),
      el('div', { className: 'rg-muted' }, pr.reason ?? ''),
      pr.guidance ? el('div', {}, pr.guidance) : null,
      pr.externalLink
        ? el('div', {}, el('a', { href: pr.externalLink, target: '_blank', rel: 'noopener noreferrer' }, `${pr.externalLink} ↗`))
        : null,
    ),
  ));
}

const FLOW_LABELS = new Map([
  ['check-architecture', '架构边界'], ['check-table-ownership', '数据表归属'],
  ['check-convergence-baseline', 'A–G 收敛基线'], ['check-dead-modules', '孤儿模块'],
  ['check-shared-sync', '共享文件同步'], ['check-package-exports', '包导出与语法'],
  ['check-lockfile-integrity', '依赖锁文件'], ['check-static-js-ts', '语法与导出'],
  ['check-no-test-only', '独占测试标记'], ['check-code-governance', '代码治理'],
  ['generate-architecture-html', '架构图同步'], ['hook-closure', 'Hook 闭环'],
  ['run-ci-gates', '综合检查与测试'], ['run-unit-shard', '单元测试分片'],
  ['run-integration', '集成回归'], ['check:types', '静态类型检查'],
  ['source-layers', '识别源码层级'], ['architecture-source', '解析源码依赖'],
  ['package-verify', '严格锁文件与双包打包校验'], ['package-audit', '生产依赖审计'],
  ['packed-assembly', '实包装配子集 · 01-packed-assembly'],
  ['package-and-security', '打包与安全检查'], ['packed-assembly-e2e', '打包后端到端测试'],
  ['postgres-integration', 'PostgreSQL 集成测试'], ['unit-tests', '单元测试'],
  ['integration', '集成测试'], ['prepare', '准备检查'], ['delivery-checks', '交付检查'],
]);

function flowName(file) {
  return file?.split('/').pop().replace(/\.[cm]?js$/, '');
}

function flowLabel({ file, id, minio }) {
  if (id === 'postgres-integration' && minio) return 'PostgreSQL + MinIO 集成测试';
  const name = flowName(file);
  return FLOW_LABELS.get(name) ?? FLOW_LABELS.get(id) ?? name ?? id;
}

function flowItemTitle(item) {
  if (!/^(gate|extra):/.test(item.id)) return item.title;
  const id = item.id.slice(item.id.indexOf(':') + 1);
  return FLOW_LABELS.get(flowName(item.anchor)) ?? FLOW_LABELS.get(id) ??
    (item.title.includes(' · 仓内检查脚本 ') || item.title.includes(' · 适配模板槽位 ') ? id : item.title);
}

function flowStage(index, title, ...children) {
  return el('section', { className: 'rg-flow-stage' },
    el('h4', {}, el('span', { className: 'rg-flow-index' }, String(index)), title),
    ...children);
}

function openPillarFlow(id) {
  replaceParams({ tab: 'flow', pillar: id, flowView: null, timing: null });
  setActiveTab('flow', id);
  byId('tab-btn-flow').scrollIntoView?.({ block: 'start' });
}

function hookSummary(hooks) {
  if (!hooks) return '未能核对 Git 钩子目录';
  if (!hooks.length) return '未发现可执行的 pre-commit 或 pre-push';
  return '发现可执行钩子 · ' + hooks.map(name => name === 'pre-commit'
    ? '提交前（pre-commit）' : '推送前（pre-push）').join('、');
}

function renderPillarFlow(detail, pillar, mount, fileLink) {
  const items = detail.items.filter(item => item.pillar === pillar.id);
  const flow = detail.gateFlow;
  const manifest = detail.manifest;
  const body = el('div', { 'aria-live': 'polite' });
  const selector = el('select', {
    'aria-label': '选择' + pillar.shortLabel + '治理项',
    dataset: { flowItems: pillar.id },
    onChange: event => showItem(items[Number(event.target.value)]),
  }, items.map((item, index) => el('option', { value: String(index) },
    (item.isGap ? '缺口 · ' : '') + flowItemTitle(item))));
  mount.replaceChildren(el('div', { className: 'rg-flow-filter' },
    el('strong', {}, pillar.label), items.length > 0 && selector,
    items.length > 0 && el('button', { type: 'button', className: 'rg-flow-link',
      onClick: () => focusPillar(pillar.id) }, '查看本类清单 →')), body);
  if (!items.length) {
    body.append(el('p', { className: 'rg-muted' }, pillar.description,
      '。当前没有可核对的治理项，请先核对策略绑定和仓内清单。'));
    return;
  }

  function showItem(item) {
    const gate = [...(manifest?.gates ?? []), ...(manifest?.extraGates ?? [])]
      .find(g => item.id === 'gate:' + g.id || item.id === 'extra:' + g.id);
    const timings = (detail.timings ?? []).filter(t => item.timings?.includes(t.id));
    const routes = (flow?.routes ?? []).filter(route => gate && (route.command === gate.command ||
      route.checks.some(check => check.id === gate.id)));
    const refs = new Set(gate ? [gate.id] : []);
    for (const orch of manifest?.orchestrators ?? []) {
      if (gate && orch.gates?.includes(gate.id)) refs.add(orch.id);
    }
    const bindings = (manifest?.ciBindings ?? []).filter(binding => binding.gates.some(id => refs.has(id)));
    const commands = new Set(routes.map(route => route.command));
    if (item.command) commands.add(item.command);
    const workflows = (flow?.workflows ?? []).filter(workflow =>
      workflow.file === item.anchor
      || bindings.some(b => b.workflow === workflow.file)
      || workflow.jobs.some(job => job.commands.some(cmd => commands.has(cmd))));
    const direct = routes.find(route => route.command === gate?.command);
    const checks = direct?.checks.filter(check => check.id !== gate.id) ?? [];
    const modules = new Set(routes.flatMap(route => route.modules
      .filter(mod => route === direct || mod.users.includes(gate.id)).map(mod => mod.file)));
    const entries = routes.map(route => el('div', { className: 'rg-flow-module' },
      el('code', {}, route.command), route.runner && '→', route.runner && fileLink(route.runner),
      route.tasks.length > 0 && route.command === item.command && route.tasks.join(' · ')));
    if (item.command && !routes.some(route => route.command === item.command)) {
      entries.push(el('code', {}, item.command));
    }
    for (const binding of bindings) {
      entries.push(el('div', {}, '清单绑定 · ', fileLink(binding.workflow), ' → ', binding.job));
    }
    if (!entries.length) {
      entries.push(el('span', {}, item.source === 'xieshu-injected' ? '协枢注入 · ' + item.title :
        item.id === 'ci:gate-report-receipt' ? '按当前提交 SHA 核对云端回执' :
        item.id.startsWith('manifest:') || item.id.startsWith('policy:') ? '控制端策略与仓内清单核对' :
        '未找到已登记的检查入口，待核对'));
    }
    const results = Array.isArray(detail.gatePlans) && gate ? detail.gatePlans.flatMap(plan => {
      const step = plan.steps.find(s => s.id === gate.id);
      if (step) return [el('div', { className: 'rg-flow-module' }, PLAN_LABELS[plan.timing],
        planStatus(step), step.scope, step.needs.length ? '等待 ' + step.needs.join('、') : '无前置')];
      const manual = plan.manual.find(s => s.id === gate.id);
      return manual ? [el('div', {}, '手动专项 · ' + manual.scope)] : [];
    }) : [];
    body.replaceChildren(
      flowStage(1, '什么时候检查？',
        el('div', {}, '清单时机 · ', timings.map(t => t.label).join(' / ') || '待核对'),
        item.id === 'injected:l1-git-hooks' && el('div', {}, hookSummary(flow?.hooks)),
        workflows.map(w => el('div', {}, '工作流事件 · ', fileLink(w.file), ' → ',
          [w.pr && 'PR', w.queue && '合并队列'].filter(Boolean).join('、')))),
      flowStage(2, '从哪里进入？', entries),
      flowStage(3, '检查什么？',
        el('strong', {}, flowItemTitle(item)),
        gate?.description && !/^(适配模板槽位|仓内检查脚本)/.test(gate.description)
          && !flowItemTitle(item).includes(gate.description) && el('p', {}, gate.description),
        item.anchor && el('div', { className: 'mono rg-muted' }, item.anchor),
        checks.length > 0 && el('div', {}, '相关检查 · ' + checks.map(flowLabel).join('、')),
        modules.size > 0 && el('div', { className: 'rg-flow-module' }, '引用模块', [...modules].map(fileLink))),
      flowStage(4, '核验依据是什么？', results,
        el('div', { className: 'rg-flow-module' }, pill(item.status), item.detail ?? '暂无核验依据'),
        gate?.testFiles?.length > 0 && el('div', { className: 'rg-flow-module' }, '自测文件', gate.testFiles.map(fileLink))));
  }
  showItem(items[0]);
}

const PLAN_LABELS = { 'local-ci': '本机验收', 'pr-ci': 'PR 与批准后重测', 'merge-queue': '合并队列' };

function planStatus(step) {
  const labels = { unselected: '本轮未选中', pass: '通过', fail: '失败', warn: '告警', blocked: '上游阻塞', skipped: '跳过', error: '异常', missing: '待取证' };
  const kind = { unselected: 'disabled', blocked: 'needs-attention', warn: 'needs-attention', skipped: 'needs-attention', missing: 'disabled' };
  return pill(kind[step.status] ?? step.status, labels[step.status]);
}

function renderPlan(detail) {
  const plans = detail.gatePlans;
  if (plans.error) return el('p', { className: 'rg-warn-text' }, plans.error);
  const tabs = el('div', { className: 'rg-flow-filter' });
  const body = el('div', { 'aria-live': 'polite' });
  function show(plan) {
    tabs.replaceChildren(...plans.map(p => el('button', {
      type: 'button', className: 'rg-chip' + (p === plan ? ' is-active' : ''),
      'aria-pressed': String(p === plan), dataset: { timing: p.timing }, onClick: () => { replaceParams({ timing: p.timing }); show(p); },
    }, PLAN_LABELS[p.timing] + ' · ' + p.steps.length)));
    const local = plan.timing === 'local-ci';
    const orchestrators = detail.manifest?.orchestrators ?? [];
    const main = orchestrators.find(o => o.command === plan.command);
    const branches = new Map();
    const groups = new Map();
    for (const step of plan.steps) {
      const separate = !local && main && !main.gates.includes(step.id);
      const target = separate ? branches : groups;
      const key = separate ? step.entry : step.level;
      if (!target.has(key)) target.set(key, []);
      target.get(key).push(step);
    }
    const count = plan.steps.filter(s => s.status === 'pass').length;
    const unselected = plan.steps.filter(s => s.status === 'unselected').length;
    const warn = plan.steps.filter(s => s.status === 'warn').length;
    const scope = id => plan.steps.find(s => s.id === id)?.scope ?? id;
    const verified = plan.ok && (local || detail.ciReceipt?.verified);
    const grid = steps => el('div', { className: 'rg-plan-grid' }, steps.map(s => {
      const label = FLOW_LABELS.get(s.id);
      return el('details', { className: 'rg-plan-step' },
        el('summary', {}, planStatus(s), ' ', label ?? s.scope, s.advisory && ' · 仅告警', s.conditional && ' · 首轮按路径',
          s.needs.length > 0 && el('div', { className: 'rg-muted' }, s.needs.length <= 2
            ? '等待 ' + s.needs.map(scope).join('、') : '等待 ' + s.needs.length + ' 项前置检查')),
        label && el('div', {}, '范围 · ' + s.scope),
        s.diagnostic && s.diagnostic !== s.entry && el('div', {}, '排查命令 · ', el('code', {}, s.diagnostic)),
        s.counts && el('div', {}, s.counts.files + ' 个文件 · ' + s.counts.pass + ' 通过 · ' + s.counts.fail + ' 失败 · ' + s.counts.skipped + ' 跳过'),
        el('code', {}, s.id), el('div', {}, '执行入口 · ' + s.entry),
        el('div', {}, '等待 · ' + (s.needs.join('、') || '无')),
        s.durationMs !== undefined && el('div', {}, '耗时 ' + (s.durationMs / 1000).toFixed(2) + ' 秒'));
    }));
    body.replaceChildren(el('div', { className: 'rg-plan-head' },
      el('strong', {}, '主流程 · ' + (plan.workflow ?? plan.command)),
      pill(verified ? 'pass' : 'pending-verification', plan.hasReceipt
        ? count + '/' + (plan.steps.length - unselected) + ' 通过' + (unselected ? ' · ' + unselected + ' 项未选中' : '') + (warn ? ' · ' + warn + ' 告警' : '') + (verified ? ' · 已核验' : ' · 待核验') : '暂无匹配回执'),
      el('span', { className: 'rg-muted' }, '只等待列出的前置项，同层可按资源并行。')),
    ...[...groups].map(([level, steps]) => flowStage(level, level === 1 ? '可直接启动' : level === groups.size && !plan.finalizer ? '完成最后检查' : '按依赖接续', grid(steps))),
    ...(plan.finalizer ? [flowStage(groups.size + 1, '汇总与验真', el('code', {}, plan.finalizer))] : []),
    ...(branches.size ? [el('div', { className: 'rg-plan-branches' },
      el('strong', {}, '并行专项 · ' + branches.size + ' 个独立作业'),
      el('p', { className: 'rg-muted' }, '各作业独立准备环境和构建产物。批准后重测须使用本轮合并快照。'),
      el('div', { className: 'rg-plan-grid' }, [...branches].map(([entry, steps]) =>
        el('div', {}, el('h4', {}, flowLabel({ id: entry.split('#').pop() })), grid(steps)))))] : []),
    ...(plan.supplemental?.length ? [el('div', { className: 'rg-plan-manual' },
      el('strong', {}, '独立作业 · 不计入主流程通过数'),
      plan.supplemental.map(s => el('div', {}, s.scope, ' · ', el('code', {}, s.id))))] : []),
    ...(plan.manual.length ? [el('details', { className: 'rg-plan-manual' },
      el('summary', {}, '手动专项 · ' + plan.manual.length + ' 项，不随总入口启动'),
      plan.manual.map(s => el('div', {}, el('code', {}, s.command), ' · ' + s.scope)))] : []),
    ...(plan.hasReceipt && plan.problems.length ? [el('p', { className: 'rg-warn-text' }, plan.problems.join('；'))] : []));
  }
  const timing = new URL(location.href).searchParams.get('timing');
  show(plans.find(p => p.timing === timing) ?? plans[0]);
  return el('section', { className: 'rg-plan' }, tabs, body);
}

function openFlowView(flowView, timing) {
  replaceParams({ tab: 'flow', pillar: null, flowView, timing });
  setActiveTab('flow');
}

function lifecycle(detail) {
  const { hooks, workflows } = detail.gateFlow;
  const plans = Array.isArray(detail.gatePlans) ? detail.gatePlans : [];
  const plan = timing => plans.find(p => p.timing === timing);
  const guard = detail.items.find(i => i.id === 'injected:pretool-guard');
  const hook = name => hooks == null ? '钩子状态未知' : hooks.includes(name) ? '已发现 ' + name : '未发现 ' + name;
  const cloud = key => workflows.filter(w => w[key]).map(w => w.file.split('/').pop()).join('、');
  const local = plan('local-ci');
  const pr = plan('pr-ci');
  const queue = plan('merge-queue');
  const stages = [
    ['编码', '工具调用前检查受保护路径与操作权限', guard ? pill(guard.status) : '未核对 Agent 护栏'],
    ['本地提交', 'Git 提交前检查', hook('pre-commit')],
    ['本机验收', local?.command ?? '按仓库入口运行检查', local?.ok ? '本机已核验' : local ? '待本机核验' : '未取得执行计划', local],
    ['交卷与推送', '交卷自检与推送权限', hook('pre-push')],
    ['创建 PR', cloud('pr') || '未识别 pull_request 工作流',
      pr?.ok && detail.ciReceipt?.verified && pr.attempt === 1 ? '首轮已核验' : '暂无首轮实证', pr],
    ['批准后重测', '按最新基线生成合并快照，重新核对候选与本轮回执',
      pr?.ok && detail.ciReceipt?.verified && pr.attempt > 1 ? '第 ' + pr.attempt + ' 次已核验' : '暂无重测实证', pr],
    ['合并队列', cloud('queue') || '未识别 merge_group 工作流',
      queue?.ok && detail.ciReceipt?.verified ? '队列已核验' : '暂无队列实证', queue],
    ['部署验收', '核对目标环境版本、服务健康和核心功能', '需独立的环境验收记录'],
  ];
  return el('section', { className: 'rg-life' },
    el('p', { className: 'rg-muted' }, '按当前仓库展示触发条件。云端只显示当前候选最近一次匹配的回执。'),
    el('ol', {}, stages.map(([title, description, status, target], i) =>
      el('li', { className: 'rg-life-stage' },
        el('span', { className: 'rg-life-index' }, String(i + 1).padStart(2, '0')),
        el('strong', {}, title), el('span', { className: 'rg-life-desc' }, description),
        el('span', { className: 'rg-muted' }, status),
        target && el('button', { type: 'button', className: 'rg-flow-link', dataset: { stagePlan: target.timing },
          onClick: () => openFlowView(null, target.timing) }, '查看 ' + target.steps.length + ' 项 →')))));
}

function entryTree(detail, fileLink) {
  const tree = { dirs: new Map(), files: [] };
  const files = detail.gateFlow.entryFiles ?? [];
  const local = Array.isArray(detail.gatePlans) && detail.gatePlans.find(p => p.timing === 'local-ci');
  const entries = [...files];
  if (local) entries.push({ file: '.xieshu/gate-report.json', local: true,
    roles: ['本机回执', local.ok ? '已核验' : local.hasReceipt ? '待核验' : '尚未生成'] });
  for (const entry of entries) {
    let parent = tree;
    for (const dir of entry.file.split('/').slice(0, -1)) {
      if (!parent.dirs.has(dir)) parent.dirs.set(dir, { dirs: new Map(), files: [] });
      parent = parent.dirs.get(dir);
    }
    parent.files.push(entry);
  }
  function branch(node) {
    return el('ul', {}, [...node.dirs].map(([dir, folder]) =>
      el('li', {}, el('details', { open: true }, el('summary', {}, dir + '/'), branch(folder)))),
    node.files.map(f => el('li', { className: 'rg-tree-leaf' },
      f.exists ? fileLink(f.file) : el('code', {}, f.file.split('/').pop()),
      el('span', { className: 'rg-muted' }, f.roles.join(' · ')), !f.exists && !f.local && pill('missing', '本机缺失'))));
  }
  return el('section', { className: 'rg-tree' },
    el('p', { className: 'rg-muted' }, '仅列治理相关路径。文件链接指向当前提交，本机生成的回执不上传。'),
    el('strong', {}, detail.repository + '/'), branch(tree));
}

function renderGateFlow(detail, pillarId) {
  let mount = byId('gate-flow');
  const fileLink = file => {
    const name = file.split('/').pop();
    const href = githubBlobHref(detail.repository, detail.commitSha, file);
    return href ? el('a', { className: 'mono', title: '查看 HEAD 中的 ' + file, href, target: '_blank', rel: 'noopener noreferrer' }, name)
      : el('code', {}, name);
  };
  const pillar = detail.pillars?.find(p => p.id === pillarId);
  const filters = byId('flow-scopes');
  const view = new URL(location.href).searchParams.get('flowView');
  const activeView = !pillar && ['lifecycle', 'tree'].includes(view) ? view : 'plan';
  byId('flow-views').replaceChildren(...[['plan', '执行计划'], ['lifecycle', '项目生命周期'], ['tree', '接入结构目录']]
    .map(([id, title]) => el('button', { type: 'button', dataset: { flowView: id },
      'aria-pressed': String(activeView === id), onClick: () => openFlowView(id === 'plan' ? null : id) }, title)));
  filters.hidden = activeView !== 'plan';
  filters.replaceChildren(...[{ id: null, shortLabel: '全仓' }, ...(detail.pillars ?? [])].map(p => {
    const active = p.id === (pillar?.id ?? null);
    return el('button', {
      type: 'button', className: 'rg-chip' + (active ? ' is-active' : ''),
      'aria-pressed': String(active), dataset: { flowScope: p.id ?? 'all' },
      onClick: () => openPillarFlow(p.id),
    }, p.shortLabel ?? p.label);
  }));
  if (pillar) return renderPillarFlow(detail, pillar, mount, fileLink);
  const flow = detail?.gateFlow;
  if (!flow) {
    mount.replaceChildren(el('p', { className: 'rg-muted' }, detail?.repoReachable === false
      ? '本机源仓不可达，无法核对钩子、命令和工作流。' : '暂无门禁执行图数据，请刷新核验。'));
    return;
  }
  if (activeView === 'lifecycle') return mount.replaceChildren(lifecycle(detail));
  if (activeView === 'tree') return mount.replaceChildren(entryTree(detail, fileLink));
  const { hooks, workflows, routes, warnings } = flow;
  const muted = text => el('span', { className: 'rg-muted' }, text);
  const trigger = (title, ...children) => el('div', { className: 'rg-flow-trigger' },
    el('strong', {}, title), el('div', {}, ...children));
  const local = routes.filter(route => !route.workflow);
  const cloud = workflows.map(({ file, pr, queue, jobs }) => {
    const commands = new Set(jobs.flatMap(job => job.commands));
    const common = local.filter(route => commands.has(route.command));
    return el('details', {},
      el('summary', {}, file.split('/').pop(), ' ',
        pill('pending-verification', [pr && 'PR', queue && '合并队列'].filter(Boolean).join(' · ')),
        common.length ? el('strong', {}, ' → ' + common.map(route => route.command).join('、')) :
          ' · ' + jobs.map(flowLabel).join('、')),
      fileLink(file),
      jobs.map(job => el('div', { className: 'rg-muted' }, job.id, job.commands.length ? ' → ' + job.commands.join('、') : '')),
    );
  });
  const triggers = flowStage(1, '什么时候跑？',
    trigger('Git 钩子', hookSummary(hooks),
      detail.items.some(item => item.id === 'injected:l1-git-hooks') &&
        el('button', { type: 'button', className: 'rg-flow-link', onClick: () => focusPillar('hook') }, '查看 L1 护栏 →')),
    trigger('本地 CI', local.length ? '手动运行 ' + local.slice(0, 2).map(route => route.command).join(' 或 ')
      + (local.length > 2 ? ' 等命令' : '') : '未识别到本地检查入口'),
    trigger('云端 CI', cloud.length ? cloud : '未识别到 PR 或合并队列工作流'));
  if (detail.gatePlans) {
    const wiring = el('div', {});
    mount.replaceChildren(renderPlan(detail), el('details', { className: 'rg-plan-wiring' },
      el('summary', {}, '查看实际接入 · Git 钩子、工作流、脚本与公共模块'), wiring));
    mount = wiring;
  }
  mount.replaceChildren(triggers);
  for (const warning of warnings) mount.append(el('p', { className: 'rg-warn-text' }, warning));
  if (!routes.length) {
    mount.append(muted('未找到已登记的编排器或可识别的 npm test / check 脚本。'));
    return;
  }

  const steps = el('div', { 'aria-live': 'polite' });
  const select = el('select', {
    'aria-label': '选择要追踪的入口',
    onChange: event => showRoute(routes[Number(event.target.value)]),
  }, routes.map((route, i) => el('option', { value: String(i) }, route.command)));
  const runner = el('div', { className: 'rg-flow-runner' });
  mount.append(flowStage(2, '谁来调度？', el('div', { className: 'rg-flow-entry' }, select, runner)), steps);

  function showRoute(route) {
    const { checks, modules } = route;
    const shared = workflows.filter(w => w.jobs.some(job => job.commands.includes(route.command)));
    runner.replaceChildren(...[
      route.runner && fileLink(route.runner),
      route.workflow && fileLink(route.workflow),
      route.declared && pill('disabled', '清单登记'),
      shared.length ? pill('pending-verification', '本地与云端共用入口') : null,
      route.tasks.length ? el('span', {}, '脚本线索 · ' + route.tasks.join(' · ')) : null,
      route.description ? muted(route.description) : null,
    ].filter(Boolean));
    if (!checks.length) {
      steps.replaceChildren(muted('没有识别到下级门禁。可切换入口，查看其他检查的调用关系。'));
      return;
    }
    const cards = checks.map(check => {
      const item = detail.items.find(row => row.id === 'gate:' + check.id || row.id === 'extra:' + check.id);
      const used = modules.filter(mod => mod.users.includes(check.id));
      return el('details', { className: 'rg-flow-check' },
        el('summary', {}, el('strong', {}, flowLabel(check)), item?.isGap && pill('missing', '缺口'),
          el('div', { className: 'rg-muted mono' }, check.file?.split('/').pop() ?? check.id)),
        check.command && el('code', {}, check.command),
        check.file && fileLink(check.file),
        used.length > 0 && muted('引用 ' + used.map(mod => mod.file.split('/').pop()).join('、')),
        item && el('button', { type: 'button', className: 'rg-flow-link', onClick: () => focusPillar(item.pillar) },
          '查看机械治理清单 →'));
    });
    steps.replaceChildren(flowStage(3, `检查什么？ · ${checks.length} 项`,
      el('div', { className: 'rg-flow-checks' }, cards)));
    if (modules.length) steps.append(flowStage(4, `用到哪些底层模块？ · ${modules.length} 个`,
      modules.map(mod => el('div', { className: 'rg-flow-module' },
        fileLink(mod.file), muted(FLOW_LABELS.get(flowName(mod.file)) ?? ''),
        '← ' + checks.filter(check => mod.users.includes(check.id)).map(flowLabel).join('、')))));
  }
  showRoute(routes[0]);
  mount.append(el('p', { className: 'rg-muted' },
    '按工作流事件、治理清单、npm 脚本与直接导入整理。条件分支和动态调用可能未显示。文件链接指向 HEAD。'));
}

function renderDetail() {
  const detail = state.detail;
  if (!detail) return;
  byId('overview-section').hidden = true;
  byId('detail-section').hidden = false;

  byId('detail-repo-name').textContent = detail.repository;
  const badge = byId('detail-takeover-badge');
  const meta = STATUS_META[detail.takeover?.status] ?? { label: detail.takeover?.status ?? 'unknown', cls: 'rg-pill-neutral' };
  badge.className = `rg-pill ${meta.cls}`;
  badge.textContent = meta.label;

  byId('detail-sha').textContent = `SHA: ${detail.commitSha ?? '不可达'}`;
  byId('detail-checked-at').textContent = `核验：${detail.checkedAt ?? '-'}`;
  const ciBadge = byId('detail-ci-cache');
  const receipt = detail.ciReceipt;
  ciBadge.className = `rg-pill ${verifiedReceipt(receipt, detail.commitSha) ? 'rg-pill-ok'
    : receipt?.status === 'hit' ? 'rg-pill-wait' : 'rg-pill-neutral'}`;
  ciBadge.textContent = `CI 回执${ciReceiptLabel(receipt, detail.commitSha)}`;

  const dims = detail.takeover?.dimensions ?? {};
  byId('detail-four-dims').replaceChildren(...Object.entries(DIM_LABELS).map(([k, label]) => {
    const dim = dims[k] ?? { status: 'unknown', reason: '未知' };
    return el('div', { className: 'rg-dim-card', dataset: { dimension: k } },
      el('div', { className: 'rg-dim-card-head' }, el('strong', {}, label), pill(dim.status)),
      el('div', { className: 'rg-muted' }, dim.reason ?? ''),
    );
  }));

  byId('pillar-cards').replaceChildren(...(detail.pillarCards ?? []).map(card =>
    el('div', { className: 'rg-pillar-card' },
      el('button', {
        type: 'button',
        className: 'rg-pillar-main',
        dataset: { pillar: card.id },
        onClick: () => focusPillar(card.id),
      },
        el('div', { className: 'rg-pillar-card-head' }, el('strong', {}, card.shortLabel), pill(card.status)),
        el('div', { className: 'rg-muted' }, `通过 ${card.passed}/${card.total} · 缺口 ${card.gaps}`),
      ),
      el('button', {
        type: 'button', className: 'rg-flow-link', dataset: { openFlow: card.id },
        'aria-label': card.shortLabel + '执行图', onClick: () => openPillarFlow(card.id),
      }, '看执行图 →'),
    ),
  ));

  renderChecklist();
  renderPolicyForm();
  renderWaivers();
  renderPendingControl(detail);
  renderPrerequisites();
  renderDocumentGovernanceTab();
}

const DOC_KIND_LABELS = {
  conflict: '冲突',
  change: '待同步',
  'size-warning': '超预算',
  'broken-link': '断链定位',
  'other-backlog': 'other 积压',
};

const LINK_REASON_LABELS = {
  'missing-target': '目标不存在',
  'missing-anchor': '锚点缺失',
  'forbidden-target': '引用已停用文档',
  'invalid-encoding': '编码无效',
};

function formatBytes(bytes) {
  const num = Number(bytes ?? 0);
  if (!Number.isFinite(num) || num < 1024) return `${Math.max(0, Math.round(num || 0))} B`;
  return `${(num / 1024).toFixed(1)} KB`;
}

function githubBlobHref(repository, sha, filePath) {
  if (!repository || !sha || !filePath) return null;
  const encodedPath = filePath.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${repository}/blob/${sha}/${encodedPath}`;
}

function renderBudgetBar(entry) {
  if (!entry.exists) return el('span', { className: 'rg-muted' }, '未创建');
  const hasCap = entry.maxBytes !== null || entry.maxLines !== null || entry.unreadOverLimit;
  const sizeParts = [
    entry.maxBytes !== null
      ? `${formatBytes(entry.bytes)} / ${formatBytes(entry.maxBytes)}`
      : formatBytes(entry.bytes),
  ];
  if (entry.maxLines !== null) {
    sizeParts.push(`${entry.lines ?? '-'} / ${entry.maxLines} 行`);
  } else if (entry.lines !== null) {
    sizeParts.push(`${entry.lines} 行`);
  }
  if (entry.unreadOverLimit) sizeParts.push('超 100 KB 读取上限');

  if (!hasCap) {
    return el('div', { className: 'rg-budget' },
      el('span', { className: 'rg-budget-text mono' }, sizeParts.join(' · ')),
    );
  }
  const pct = Math.min(100, Math.max(0, Math.round((entry.budgetRatio ?? 0) * 100)));
  const tone = entry.overBudget || entry.unreadOverLimit ? 'is-bad' : pct >= 80 ? 'is-warn' : 'is-ok';
  const fill = el('div', { className: `rg-budget-fill ${tone}` });
  fill.style.width = `${pct}%`;
  return el('div', { className: 'rg-budget' },
    el('div', {
      className: 'rg-budget-track',
      role: 'progressbar',
      'aria-valuenow': String(pct),
      'aria-valuemin': '0',
      'aria-valuemax': '100',
    }, fill),
    el('span', { className: 'rg-budget-text mono' }, `${sizeParts.join(' · ')} (${pct}%)`),
  );
}

function updateDocsSelectionBar() {
  const count = state.selectedDocItemIds.size;
  const countEl = byId('docs-selected-count');
  const blocked = projectWriteBlocker(state.detail, true);
  if (countEl) countEl.textContent = `已勾选 ${count} 项文档待治项`
    + (blocked ? ` · ${blocked}，已停用文档派工` : '');
  const issueBtn = byId('btn-docs-entry-issue');
  const orcaBtn = byId('btn-docs-entry-orca');
  const disabled = state.loading || state.submitting || count === 0;
  if (issueBtn) issueBtn.disabled = disabled;
  if (orcaBtn) orcaBtn.disabled = disabled || !!blocked;
}

function renderDocFileEntry(entry) {
  return el('div', { className: 'rg-doc-row', dataset: { docPath: entry.path } },
    el('div', { className: 'rg-doc-main' },
      el('div', { className: 'rg-item-title-row' },
        el('strong', { className: 'mono' }, entry.path),
        pill(entry.status),
        entry.label ? el('span', { className: 'rg-tag' }, entry.label) : null,
        entry.brokenLinkCount > 0 ? el('span', { className: 'rg-pill rg-pill-bad' }, `断链 ${entry.brokenLinkCount}`) : null,
      ),
      el('div', { className: 'rg-muted' }, entry.detail ?? ''),
    ),
    el('div', { className: 'rg-doc-metrics' }, renderBudgetBar(entry)),
  );
}

function renderDocFrozenEntry(entry) {
  const sampleText = entry.samplePaths?.length
    ? `示例：${entry.samplePaths.slice(0, 6).join('、')}${entry.fileCount > 6 ? ` 等 ${entry.fileCount} 份` : ''}`
    : '';
  return el('div', { className: 'rg-doc-row', dataset: { docPath: entry.path } },
    el('div', { className: 'rg-doc-main' },
      el('div', { className: 'rg-item-title-row' },
        el('strong', { className: 'mono' }, entry.path + '/'),
        pill(entry.status),
        el('span', { className: 'rg-tag' }, entry.mode === 'frozen' ? '只读冻结' : '草稿/本地'),
        entry.excludedFromLimit ? el('span', { className: 'rg-tag' }, '排除出 160 份上限') : null,
      ),
      el('div', { className: 'rg-muted' }, entry.detail ?? ''),
      sampleText ? el('div', { className: 'rg-muted mono' }, sampleText) : null,
    ),
    el('div', { className: 'rg-doc-metrics mono rg-muted' }, `${entry.fileCount ?? 0} 份 · ${formatBytes(entry.totalBytes ?? 0)}`),
  );
}

function renderDocActionableItem(item, repo, baseSha) {
  const detail = state.detail;
  const checkbox = el('input', {
    type: 'checkbox',
    checked: state.selectedDocItemIds.has(item.id),
    disabled: !item.selectable,
    'aria-label': `勾选文档待治项 ${item.title}`,
    onChange: event => {
      if (!item.selectable || !currentTarget(detail) || state.submitting) return;
      if (event.target.checked) state.selectedDocItemIds.add(item.id);
      else state.selectedDocItemIds.delete(item.id);
      updateDocsSelectionBar();
    },
  });

  const locatorNodes = [];
  if (item.kind === 'broken-link') {
    const href = githubBlobHref(repo, baseSha, item.source);
    locatorNodes.push(
      el('div', { className: 'rg-link-locator' },
        el('span', { className: 'rg-tag' }, LINK_REASON_LABELS[item.reason] ?? item.reason ?? '断链'),
        el('span', { className: 'mono' }, `${item.source} → ${item.target}`),
        item.resolved && item.resolved !== item.target
          ? el('span', { className: 'rg-muted mono' }, `（解析：${item.resolved}）`)
          : null,
        href
          ? el('a', { className: 'btn btn-sm', href, target: '_blank', rel: 'noopener noreferrer' }, '直定位源码 ↗')
          : null,
      ),
    );
  }

  return el('div', { className: 'rg-item', dataset: { docItemId: item.id, docKind: item.kind } },
    checkbox,
    el('div', { className: 'rg-item-main' },
      el('div', { className: 'rg-item-title-row' },
        el('strong', {}, item.title),
        pill(item.status),
        el('span', { className: 'rg-tag' }, DOC_KIND_LABELS[item.kind] ?? item.kind),
      ),
      el('div', { className: 'rg-muted' }, item.detail ?? ''),
      ...locatorNodes,
      item.anchor ? el('div', { className: 'rg-item-tags' }, el('span', { className: 'rg-tag mono' }, item.anchor)) : null,
    ),
    el('div', { className: 'rg-item-actions' }),
  );
}

function renderDocumentGovernanceTab() {
  const detail = state.detail;
  const docGov = detail?.documentGovernance;
  const injWrap = byId('docs-injection-strip');
  const sumWrap = byId('docs-summary-strip');
  const commitsWrap = byId('docs-recent-commits');
  const zonesWrap = byId('docs-zones-container');
  const metaNode = byId('docs-meta');
  if (!injWrap || !sumWrap || !commitsWrap || !zonesWrap) return;

  if (!docGov) {
    if (metaNode) metaNode.textContent = '';
    injWrap.replaceChildren(el('p', { className: 'rg-muted' }, '暂无文档治理台账数据。'));
    sumWrap.replaceChildren();
    commitsWrap.replaceChildren();
    zonesWrap.replaceChildren();
    updateDocsSelectionBar();
    return;
  }

  if (metaNode) {
    const shaShort = docGov.baseSha ? docGov.baseSha.slice(0, 8) : '不可达';
    metaNode.textContent = `tracker: ${docGov.tracker ?? 'github'} · 提交 ${shaShort} · ${docGov.reason ?? ''}`;
  }

  const injItems = docGov.injectionStatus?.items ?? [];
  injWrap.replaceChildren(...injItems.map(item =>
    el('div', { className: 'rg-dim-card', dataset: { docInjection: item.id } },
      el('div', { className: 'rg-dim-card-head' },
        el('strong', {}, item.label),
        pill(item.status),
      ),
      el('div', { className: 'rg-muted' }, item.detail ?? ''),
      item.localFixable
        ? el('div', { className: 'rg-item-actions' },
            el('button', {
              type: 'button',
              className: 'btn btn-sm',
              onClick: () => runAction(detail, () => runLocalInjectionSync('user')),
            }, '① 同步本机共享底座'),
          )
        : null,
    ),
  ));

  const summary = docGov.summary ?? {};
  sumWrap.replaceChildren(
    ...[
      ['活文档总数', summary.liveDocCount ?? 0],
      ['设计与解释 (explanation)', `${summary.explanationDocCount ?? 0} 份`],
      ['超预算告警', summary.sizeWarningCount ?? 0],
      ['断链 / 停用引用', summary.brokenLinkCount ?? 0],
      ['docs/other/ 积压', summary.otherBacklogCount ?? 0],
      ['冻结历史 (history)', `${summary.frozenHistoryCount ?? 0} 份`],
      ['待治项合计', summary.actionableCount ?? 0],
    ].map(([label, value]) => el('div', { className: 'rg-stat-card' },
      el('span', { className: 'rg-muted' }, label),
      el('strong', {}, String(value)),
    )),
  );

  const commits = docGov.recentCommits ?? [];
  if (commits.length === 0) {
    commitsWrap.replaceChildren(
      el('p', { className: 'rg-muted' }, docGov.reachable ? '近期暂无触及文档治理目录的提交记录。' : '本机源仓不可达，无法读取最近合入治理提交摘要。'),
    );
  } else {
    commitsWrap.replaceChildren(...commits.map(c =>
      el('div', { className: 'rg-commit-row' },
        el('span', { className: 'rg-tag mono' }, c.shortSha),
        el('strong', { className: 'rg-commit-subject' }, c.subject),
        el('span', { className: 'rg-muted mono' }, `${c.author} · ${c.committedAt}`),
      ),
    ));
  }

  const zones = docGov.zones ?? [];
  zonesWrap.replaceChildren(...zones.map(zone => {
    const entries = zone.entries ?? [];
    let bodyNodes;
    if (entries.length === 0) {
      bodyNodes = [el('div', { className: 'rg-item rg-muted' }, zone.id === 'actionable-issues' ? '当前无待治理或异常条目' : '该分区暂无文档条目')];
    } else if (zone.id === 'frozen-drafts') {
      bodyNodes = entries.map(renderDocFrozenEntry);
    } else if (zone.id === 'actionable-issues') {
      bodyNodes = entries.map(item => renderDocActionableItem(item, detail.repository, docGov.baseSha));
    } else {
      bodyNodes = entries.map(renderDocFileEntry);
    }
    return el('article', { className: 'rg-group', id: `doc-zone-${zone.id}`, dataset: { docZone: zone.id } },
      el('header', { className: 'rg-group-head' },
        el('div', {}, el('strong', {}, zone.label), ' ', pill(zone.status), ' ', el('span', { className: 'rg-muted' }, zone.description)),
        el('span', { className: 'rg-muted' }, `${zone.count ?? entries.length} 项`),
      ),
      el('div', { className: 'rg-group-list' }, ...bodyNodes),
    );
  }));

  updateDocsSelectionBar();
}

function syncToggleButtons() {
  for (const btn of document.querySelectorAll('[data-source-filter]')) {
    btn.classList.toggle('is-active', btn.dataset.sourceFilter === state.sourceFilter);
    btn.setAttribute('aria-pressed', String(btn.dataset.sourceFilter === state.sourceFilter));
  }
  for (const btn of document.querySelectorAll('[data-layout-mode]')) {
    btn.classList.toggle('is-active', btn.dataset.layoutMode === state.layoutMode);
    btn.setAttribute('aria-pressed', String(btn.dataset.layoutMode === state.layoutMode));
  }
}

function currentTarget(detail) {
  return !state.loading && !state.navigationPending && detail === state.detail
    && (detail ? detail.repository === state.selectedRepo : !state.selectedRepo && !!state.overview);
}

function syncActions() {
  const busy = state.loading || state.submitting;
  const locked = busy || !state.detail || !currentTarget(state.detail);
  byId('detail-section').inert = locked;
  byId('overview-section').inert = state.submitting;
  byId('btn-reload').disabled = busy;
  byId('btn-sync-user-injection').disabled = busy || !currentTarget(state.detail);
  const projectLocked = locked || !!projectWriteBlocker(state.detail);
  byId('btn-entry-local-sync').disabled = projectLocked;
  const save = byId('btn-save-policy');
  if (save) save.disabled = locked || !state.daemonAvailable || !!pendingRequest(state.detail);
  for (const button of document.querySelectorAll('#waiver-list button, .rg-item-actions button')) {
    button.disabled = locked || (!!button.dataset.projectWrite && projectLocked)
      || (!state.daemonAvailable && !!button.closest('.rg-waiver-card'));
  }
  updateSelectionBar();
  updateDocsSelectionBar();
}

// Read requests may overlap. Only the latest read may alter either the visible target or its actions.
function beginRead(repository) {
  state.loading = true;
  state.selectedRepo = repository;
  const recovery = byId('detail-recovery');
  if (recovery) recovery.hidden = true;
  const dialog = byId('issue-modal');
  if (dialog.open) dialog.close();
  syncActions();
  return ++state.readVersion;
}

async function runAction(detail, operation, shared = false) {
  if (state.submitting || (!detail && !shared) || !currentTarget(detail)) return;
  state.submitting = true;
  syncActions();
  let refresh;
  try {
    refresh = await operation(detail);
  } finally {
    state.submitting = false;
    syncActions();
    if (state.navigationPending) {
      state.navigationPending = false;
      void followLocation();
    } else if (refresh && currentTarget(detail)) {
      if (detail) void openRepoDetail(detail.repository);
      else void loadOverview();
    }
  }
}

function replaceParams(changes) {
  const url = new URL(location.href);
  for (const [key, value] of Object.entries(changes)) {
    if (value) url.searchParams.set(key, value);
    else url.searchParams.delete(key);
  }
  history.replaceState(history.state, '', url);
}

function resetSelection() {
  state.selectedItemIds.clear();
  state.selectedDocItemIds.clear();
}

function reconcileSelection(previous, detail) {
  const before = state.selectedItemIds.size + state.selectedDocItemIds.size;
  function reconcile(ids, prev, next, sha, nextSha, eligible) {
    const previousItems = new Map((prev ?? []).map(item => [item.id, item]));
    const valid = new Set((next ?? []).filter(item => eligible(item)
      && JSON.stringify(item) === JSON.stringify(previousItems.get(item.id))).map(item => item.id));
    for (const id of ids) {
      if (!sha || sha !== nextSha || !valid.has(id)) ids.delete(id);
    }
  }
  reconcile(state.selectedItemIds, previous.items, detail.items, previous.commitSha, detail.commitSha, selectableGap);
  const oldDocs = previous.documentGovernance;
  const docs = detail.documentGovernance;
  reconcile(state.selectedDocItemIds, oldDocs?.actionableItems, docs?.actionableItems,
    oldDocs?.baseSha, docs?.baseSha, item => item.selectable);
  const removed = before - state.selectedItemIds.size - state.selectedDocItemIds.size;
  return removed ? ` · 版本或条目变化，已移除 ${removed} 项勾选` : '';
}

async function loadOverview(focusRepo) {
  if (state.submitting) return;
  state.detail = null;
  state.qualityProjects = null;
  const quality = byId('quality-projects');
  if (quality) quality.hidden = true;
  resetSelection();
  byId('detail-section').hidden = true;
  byId('overview-section').hidden = false;
  const version = beginRead(null);
  setStatus('正在加载多仓 4 维接管健康总览…');
  const [service, res] = await Promise.all([apiJson('./api/service'), apiJson('./api/overview')]);
  if (version !== state.readVersion) return;
  state.loading = false;
  showDaemonStatus(service);
  if (!res.ok || !Array.isArray(res.body?.repositories)) {
    state.overview = null;
    byId('overview-table-wrap').replaceChildren();
    byId('overview-summary').replaceChildren();
    byId('overview-meta').textContent = '';
    setStatus(`读取多仓总览失败：${res.body?.error ?? res.status}，请刷新核验`, 'error');
  } else {
    state.overview = res.body;
    void loadQualityProjects(version);
    renderOverview();
    setStatus(`已核验 ${res.body.repositories.length} 个已接入受管仓`);
    if (focusRepo) {
      const row = [...document.querySelectorAll('tr[data-repository]')].find(row => row.dataset.repository === focusRepo);
      row?.querySelector('button')?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    }
  }
  syncActions();
}

function focusPillar(id) {
  if (!state.detail?.pillars?.some(pillar => pillar.id === id)) return;
  setActiveTab('mechanical');
  state.layoutMode = 'pillars';
  state.sourceFilter = 'all';
  syncToggleButtons();
  renderChecklist();
  replaceParams({ pillar: id, tab: null, source: null, layout: null });
  const group = byId(`pillar-group-${id}`);
  if (group) group.scrollIntoView({ block: 'start' });
  else setStatus(`${state.detail.repository} 当前在该落点没有清单条目`);
}

async function loadQualityReference(detail) {
  const mount = qualityMount();
  const card = byId('quality-reference');
  if (!card || !mount) return;
  const summary = byId('quality-summary');
  const link = byId('quality-link');
  const { repository } = detail;
  card.hidden = false;
  link.href = qualityHref(repository);
  summary.replaceChildren('正在读取本仓主线证据…');
  const res = await apiJson(`${mount}api/summary?repository=${encodeURIComponent(repository)}`);
  if (!currentTarget(detail)) return;
  const data = res.body;
  if (!res.ok || qualityRepoKey(data?.repository) !== qualityRepoKey(repository)) {
    summary.replaceChildren('本仓测试摘要不可用，可前往测试中心核对。');
    return;
  }
  const problem = mainlineProblem(data);
  const ref = data.mainline;
  const source = qualityRepoKey(ref?.repository) === qualityRepoKey(repository) && ref.status === 'verified' && fullSha(ref.headSha)
    ? el('div', { className:'rg-muted' }, `远程主线 ${ref.branch} · ${ref.headSha.slice(0, 8)} · 核对时间 ${ref.observedAt}`)
    : null;
  const trackingText = trackingSummaryText(data.tracking);
  const trackingNode = trackingText
    ? el('div', { className: 'rg-muted', dataset: { qualityTracking: 'true' } },
      `跟踪口径：${trackingText}${data.tracking.checkedAt ? ' · 任务同步 ' + data.tracking.checkedAt : ''}（正式质量结论仍仅采信当前远程主线）`)
    : null;
  if (problem) {
    const others = otherRounds(data.counts);
    const note = data.issues ? `报告目录有 ${data.issues} 条读取提示` : '';
    summary.replaceChildren(...(source ? [source] : []), [problem, others, note].filter(Boolean).join(' · '), ...(trackingNode ? [trackingNode] : []));
    return;
  }
  link.href = qualityHref(repository, data.runId);
  const s = data.summary;
  if (!data.available || !s) {
    summary.replaceChildren(source, `轮次 ${data.runId} 已采集，暂无可用保护基线。`, ...(trackingNode ? [trackingNode] : []));
    return;
  }
  const alignment = !fullSha(detail.commitSha) ? '缺少治理提交版本，无法比对'
    : data.headSha === detail.commitSha ? '与治理核验同一提交' : '与治理核验版本不同，仅供参考';
  const passed = s.critical ? `关键功能已验证 ${s.criticalPassed} / ${s.critical}` : '未指定关键功能';
  summary.replaceChildren(
    source,
    el('div', {}, `${passed} · 失败 ${s.failed} · 缺口 ${s.gap} · 变更待核实 ${s.changed ?? 0} · 未知 ${s.unknown}`),
    el('div', { className: 'rg-muted' }, `业务基线 ${data.baseline?.version ?? '未知'} · 轮次 ${data.runId} · SHA ${data.headSha ?? '未知'} · ${alignment}`),
    ...(trackingNode ? [trackingNode] : []),
    el('details', {},
      el('summary', {}, '查看评估依据'),
      el('p', {}, `来源 ${data.mode ?? '未知'} · 采集时间 ${data.startedAt ?? '未知'} · 对照轮次 ${data.previousRunId ?? '无'}`),
      el('p', {}, `清单摘要 ${data.catalogDigest ?? '未知'}`),
      el('p', {}, `基线摘要 ${data.baseline?.digest ?? '未知'} · 基线来源提交 ${data.baseline?.sourceSha ?? '未知'}`),
    ),
  );
  showRuleLinks(detail,data,summary);
}

async function openRepoDetail(repository, { fromOverview = false, flow = false } = {}) {
  if (state.submitting || !repository) return;
  const previous = state.detail?.repository === repository ? state.detail : null;
  if (!previous) {
    state.detail = null;
    resetSelection();
    setNotice('');
    byId('detail-section').hidden = true;
  }
  const version = beginRead(repository);
  setStatus(`正在核验 ${repository} 的治理台账与清单…`);
  const [service, res] = await Promise.all([
    apiJson('./api/service'), apiJson(`./api/detail?repository=${encodeURIComponent(repository)}`),
  ]);
  if (version !== state.readVersion) return;
  state.loading = false;
  showDaemonStatus(service);
  const url = new URL(location.href);
  if (fromOverview) {
    url.searchParams.set('repository', repository);
    if (flow) url.searchParams.set('tab', 'flow');
    history.pushState({ fromOverview: true }, '', url);
  }
  if (!res.ok || res.body?.repository !== repository || !Array.isArray(res.body.items)) {
    state.detail = null;
    resetSelection();
    byId('detail-section').hidden = true;
    byId('overview-section').hidden = true;
    const recovery = byId('detail-recovery');
    if (recovery) recovery.hidden = false;
    setStatus(`读取 ${repository} 失败：${res.body?.error || '治理清单为空或仓库不符'}，已停止本仓操作`, 'error');
    syncActions();
    return;
  }
  const params = url.searchParams;
  const selectionNote = previous ? reconcileSelection(previous, res.body) : '';
  state.detail = res.body;
  state.layoutMode = params.get('layout') === 'timings' ? 'timings' : 'pillars';
  const source = params.get('source');
  state.sourceFilter = ['gap', ...Object.keys(SOURCE_LABELS)].includes(source) ? source : 'all';
  if (previous && source === 'selected' && state.selectedItemIds.size) state.sourceFilter = 'selected';
  if (source === 'selected' && state.sourceFilter !== source) replaceParams({ source: null });
  setActiveTab(params.get('tab'), params.get('pillar'));
  syncToggleButtons();
  renderDetail();
  syncActions();
  setStatus(`已载入 ${repository} 治理清单${selectionNote}`);
  if (state.activeTab !== 'flow' && params.get('pillar')) focusPillar(params.get('pillar'));
  else if (!previous) byId('detail-section').scrollIntoView?.({ block: 'start' });
  void loadQualityReference(state.detail);
}

async function confirmAction(title, context, lines, submitLabel) {
  const dialog = byId('confirm-action');
  if (!dialog?.showModal) return globalThis.confirm?.([title, context, ...lines].join('\n')) === true;
  byId('confirm-title').textContent = title;
  byId('confirm-context').textContent = context;
  byId('confirm-items').replaceChildren(...lines.map(line => el('li', {}, line)));
  byId('confirm-submit').textContent = submitLabel;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}

async function runLocalGitHooksInstall(detail) {
  if (projectWriteBlocker(detail)) return;
  const confirmed = await confirmAction('安装项目级 L1 Git Hook', `${detail.repository} · SHA ${detail.commitSha}`,
    ['修改本仓 Git 钩子设置，遇到外部冲突将停止。'], '确认安装');
  if (!confirmed || !currentTarget(detail) || projectWriteBlocker(detail)) return;
  setNotice('正在执行入口 ①：安装项目级 L1 Git Hook…');
  const res = await apiJson('./api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'git-hooks-install', repository: detail.repository, confirmed: true }),
  });
  if (!res.ok) {
    setNotice(res.body?.error || '安装 L1 Git Hook 失败', 'error');
    return;
  }
  setNotice('已完成本机 L1 Git Hook 安装，正在刷新状态…');
  return true;
}

function formatInjectionBlockers(blockers) {
  return (blockers ?? []).map(blocker => {
    if (typeof blocker === 'string') return blocker;
    const target = blocker?.repository ?? blocker?.id ?? blocker?.scope ?? '';
    const reasons = Array.isArray(blocker?.reasons)
      ? blocker.reasons.join('、')
      : (blocker?.reason ?? blocker?.message ?? '');
    return [target, reasons].filter(Boolean).join('：');
  }).filter(Boolean).join('；');
}

function describeInjectionApplyFailure(result) {
  if (!result || typeof result !== 'object') return null;
  if (result.expired) {
    return '注入预览计划已过期，未执行，请重新预览后再同步';
  }
  const blockers = Array.isArray(result.blockers) ? result.blockers : [];
  if (blockers.length > 0) {
    const summary = formatInjectionBlockers(blockers);
    return summary ? `控制端已拒绝本机注入同步：${summary}` : '控制端存在阻断项，未执行本机注入同步';
  }
  if (result.positionBlocker) {
    const summary = formatInjectionBlockers([result.positionBlocker]);
    return summary ? `本机注入同步受位置阻断未执行：${summary}` : '本机注入同步受位置阻断未执行';
  }
  const results = Array.isArray(result.results) ? result.results : [];
  const failed = results.filter(item => item?.status === 'failed');
  if (failed.length > 0) {
    const details = failed
      .map(item => `${item.id ?? '未知项'}${item.reason ? `（${item.reason}）` : ''}`)
      .join('、');
    const succeeded = results.length - failed.length;
    return `本机注入同步失败（成功 ${succeeded} 项，失败 ${failed.length} 项）：${details}`;
  }
  return null;
}

async function runLocalInjectionSync(scope) {
  const detail = state.detail;
  if (!currentTarget(detail) || (scope === 'project' && projectWriteBlocker(detail))) return;
  const payload = scope === 'user'
    ? { action: 'injection-plan', scope: 'user' }
    : { action: 'injection-plan', scope: 'project', repository: detail.repository };
  setNotice('正在预览入口 ① 本机确定性注入计划…');
  const planRes = await apiJson('./api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!planRes.ok) {
    setNotice(planRes.body?.error || '预览本机注入计划失败', 'error');
    return;
  }
  if (!currentTarget(detail)) return;
  const plan = planRes.body?.plan;
  if (plan?.blockers?.length || plan?.positionBlocker) {
    const summary = formatInjectionBlockers(
      plan?.blockers?.length ? plan.blockers : [plan.positionBlocker],
    );
    setNotice(`本机注入存在阻断项，已中止自动应用${summary ? `：${summary}` : ''}`, 'error');
    return;
  }
  if (!/^[a-f0-9]{64}$/.test(plan?.planId) || plan.scope !== scope || plan.repository !== payload.repository
    || !Array.isArray(plan.items)) {
    setNotice('注入计划不完整或目标不符，请重新核验。', 'error');
    return;
  }
  const changes = plan.items.filter(item => item.change && item.change !== 'skip');
  const target = scope === 'user' ? '本机共享底座（影响共用它的项目）' : detail.repository;
  const confirmed = await confirmAction('核对本机注入计划', `${target} · 计划 ${plan.planId}`,
    changes.length ? changes.map(item => `${item.id} · ${item.change} ${item.path ?? ''}`) : ['无计划变更，仅重新核验。'],
    '确认同步');
  if (!confirmed || !currentTarget(detail) || (scope === 'project' && projectWriteBlocker(detail))) {
    setNotice('已取消本机注入同步');
    return;
  }
  const applyPayload = { ...payload, action: 'injection-apply', planId: plan.planId, confirmed: true };
  const applyRes = await apiJson('./api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(applyPayload),
  });
  const applyResult = applyRes.body?.result;
  const applyFailure = describeInjectionApplyFailure(applyResult);
  if (!applyRes.ok || applyFailure) {
    setNotice(applyFailure || applyRes.body?.error || '执行本机注入同步失败', 'error');
    return Array.isArray(applyResult?.results) && applyResult.results.some(item => item?.status !== 'failed');
  }
  const appliedCount = Array.isArray(applyResult?.results) ? applyResult.results.length : 0;
  setNotice(
    appliedCount > 0
      ? `入口 ① 本机注入同步完成（已执行 ${appliedCount} 项），正在重新核验…`
      : '入口 ① 本机注入核验完成（无需变更），正在重新核验…',
  );
  return true;
}

function selectedScope(detail, docs) {
  if (!currentTarget(detail) || state.activeTab !== (docs ? 'docs' : 'mechanical')) return null;
  const ids = docs ? state.selectedDocItemIds : state.selectedItemIds;
  if (!ids.size) return null;
  const rows = docs ? detail.documentGovernance?.actionableItems : detail.items;
  const eligible = docs ? item => item.selectable : selectableGap;
  const visible = docs ? null : visibleGapIds();
  const items = (rows ?? []).filter(item => ids.has(item.id) && eligible(item) && (!visible || visible.has(item.id)));
  if (items.length !== ids.size || new Set(items.map(item => item.id)).size !== ids.size) return null;
  return { repository: detail.repository, commitSha: docs ? detail.documentGovernance.baseSha : detail.commitSha, items };
}

async function openIssuePreviewModal(detail, docs) {
  const scope = selectedScope(detail, docs);
  if (!scope) return;
  const res = await apiJson('./api/issue-draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...scope, binding: detail.binding }),
  });
  if (!currentTarget(detail)) return;
  if (!res.ok) {
    setNotice(res.body?.error || '生成工单预览失败', 'error');
    return;
  }
  byId('issue-preview-title').value = res.body.title;
  byId('issue-preview-body').value = res.body.body;
  byId('issue-github-link').href = res.body.url;
  byId('issue-truncated-note').hidden = !res.body.truncated;
  const dialog = byId('issue-modal');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', 'open');
}

async function launchOrcaForSelected(detail, docs) {
  if (projectWriteBlocker(detail, docs)) return;
  const scope = selectedScope(detail, docs);
  if (!scope) return;
  const confirmedScope = JSON.stringify(scope);
  const { repository, items, commitSha } = scope;
  const confirmed = await confirmAction('确认唤起本仓 Orca 会话',
    `${repository} · SHA ${commitSha ?? '不可达'} · ${docs ? '文档待治项' : '机械治理缺口'} ${items.length} 项`,
    items.map(item => `${item.title}（${item.id}）`), '确认唤起 Orca');
  if (!confirmed) return;
  if (projectWriteBlocker(detail, docs) || confirmedScope !== JSON.stringify(selectedScope(detail, docs))) {
    setNotice('仓库或勾选范围已变化，请重新核验后再确认。', 'error');
    return;
  }
  setNotice('正在执行入口 ③：按 (repository, selectionDigest) 防重唤起本仓原生 Orca 会话…');
  const res = await apiJson('./api/orca-launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository,
      commitSha,
      itemIds: items.map(item => item.id),
      items,
      confirmed: true,
    }),
  });
  if (!res.ok) {
    setNotice(`入口 ③ 唤起失败：${res.body?.error || res.status}`, 'error');
    return;
  }
  const r = res.body;
  setNotice(`${r.message}（selectionDigest=${(r.selectionDigest || '').slice(0, 12)}，session=${r.sessionId || '已登记'}）`);
}

function pendingRequest(detail, waiverId = null) {
  return state.pendingControl.get(JSON.stringify([detail?.repository, waiverId]));
}

function renderPendingControl(detail) {
  const container = byId('pending-control');
  if (!container) return;
  const pending = [...state.pendingControl.values()].filter(entry => entry.repository === detail.repository);
  container.hidden = !pending.length;
  container.replaceChildren(...pending.map(request =>
    el('article', { className: 'rg-prereq-card' },
      el('strong', {}, `${request.label}回执未确认，仅可按原操作键核对原请求`),
      el('div', { className: 'rg-muted' }, `${request.repository} · 操作键 ${request.operationKey}`),
      el('details', {}, el('summary', {}, '查看原请求'), el('code', {}, request.body)),
      el('div', {}, el('button', {
        type: 'button', className: 'btn btn-sm', disabled: !state.daemonAvailable,
        dataset: { retryControl: request.action },
        onClick: () => runAction(detail, () => sendControlRequest(detail, request, true)),
      }, '核对原请求')),
    )));
}

// A timeout leaves one immutable request per repository and decision target. Only
// its explicit recovery control may replay the exact route, body and operation key.
async function sendControlRequest(detail, request, retry = false) {
  if (!state.daemonAvailable || !currentTarget(detail) || request.repository !== detail.repository) return;
  const { repository, waiverId = null, label } = request;
  const slot = JSON.stringify([repository, waiverId]);
  const pending = state.pendingControl.get(slot);
  if (retry ? pending !== request : !!pending) {
    setNotice('该操作的原回执尚未确认或已失效，请核对仓库详情。', 'error');
    return;
  }
  state.pendingControl.set(slot, request);
  setNotice(`正在经 4330 ${retry ? '核对' : '提交'}${label}…`);
  const res = await apiJson(request.path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: request.body,
  });
  // A gateway can lose a reply after the control service commits the write.
  const unresolved = res.status >= 500 || res.status === 408;
  if (!unresolved) state.pendingControl.delete(slot);
  renderPendingControl(detail);
  if (waiverId) renderWaivers();
  const feedback = byId('policy-feedback');
  if (res.ok) {
    if (!waiverId) feedback.textContent = '';
    setNotice(waiverId ? `豁免 ${waiverId} 已更新为 ${res.body.waiver?.status}`
      : `${repository} 策略已保存（rev=${res.body.binding?.revision}）`);
    return true;
  }
  const message = unresolved
    ? `${label}回执未确认，已保留操作键 ${request.operationKey}，请在仓库详情顶部核对原请求。`
    : `${label}失败 (${res.status})：${res.body?.error || '请求被拒绝'}`;
  if (!waiverId) feedback.textContent = message;
  setNotice(message, 'error');
}

function submitPolicyBinding(detail) {
  if (!state.daemonAvailable || pendingRequest(detail)) return;
  const traits = [...document.querySelectorAll('#policy-traits input[type="checkbox"]:checked')].map(el => el.value);
  const protectedPaths = byId('policy-protected-paths').value
    .split(/[\n,]/)
    .map(v => v.trim())
    .filter(Boolean);
  const { repository } = detail;
  const operationKey = newOpKey();
  return sendControlRequest(detail, {
    repository, operationKey, action: 'binding', label: '策略绑定', path: './api/code-governance/bindings',
    body: JSON.stringify({
      repository,
      template: byId('policy-template').value,
      traits,
      tier: byId('policy-tier').value,
      protectedPaths,
      expectedRevision: detail.binding?.revision ?? 0,
      operationKey,
    }),
  });
}

function decideWaiver(waiverId, action) {
  const detail = state.detail;
  if (!state.daemonAvailable || pendingRequest(detail, waiverId) || !detail?.waivers?.some(row => row.id === waiverId)) return;
  const { repository } = detail;
  const operationKey = newOpKey();
  const decision = { approve: '批准', reject: '驳回', revoke: '撤回' }[action];
  return sendControlRequest(detail, {
    repository, operationKey, action, waiverId, label: `${decision}豁免 ${waiverId}`,
    path: `./api/code-governance/waivers/${encodeURIComponent(waiverId)}/${action}`,
    body: JSON.stringify({ repository, operationKey }),
  });
}

function setActiveTab(target, pillar) {
  const next = ['docs', 'flow'].includes(target) ? target : 'mechanical';
  state.activeTab = next;
  for (const b of document.querySelectorAll('[data-tab]')) {
    const active = b.dataset.tab === next;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', String(active));
    byId('tab-panel-' + b.dataset.tab).hidden = !active;
  }
  if (next === 'flow') renderGateFlow(state.detail, pillar);
}

function applyOverviewFilters() {
  const q = byId('repo-search')?.value;
  const status = byId('repo-status')?.value;
  replaceParams({ q, status: status === 'all' ? null : status });
  renderOverview();
}

function followLocation() {
  if (state.submitting) {
    state.navigationPending = true;
    const dialog = byId('confirm-action');
    if (dialog?.open) dialog.close('cancel');
    return;
  }
  const params = new URL(location.href).searchParams;
  const repo = params.get('repository') || params.get('repo');
  if (byId('repo-search')) byId('repo-search').value = params.get('q') || '';
  if (byId('repo-status')) byId('repo-status').value = params.get('status') || 'all';
  if (repo) return openRepoDetail(repo);
  setNotice('');
  return loadOverview(state.selectedRepo);
}

function backToOverview() {
  if (state.submitting) return;
  if (history.state?.fromOverview) return history.back();
  replaceParams({ repository: null, repo: null, tab: null, source: null, layout: null, pillar: null, qualityRun:null, mapping:null, rule:null });
  void followLocation();
}

function bindEvents() {
  globalThis.addEventListener?.('popstate', followLocation);
  byId('repo-search')?.addEventListener('input', applyOverviewFilters);
  byId('repo-status')?.addEventListener('change', applyOverviewFilters);
  byId('btn-reset-filters')?.addEventListener('click', () => {
    byId('repo-search').value = '';
    byId('repo-status').value = 'all';
    applyOverviewFilters();
  });
  byId('btn-reload').addEventListener('click', () => {
    if (state.selectedRepo) void openRepoDetail(state.selectedRepo);
    else void loadOverview();
  });
  if (globalThis.workbench?.has('system')) {
    const entry = document.createElement('a');
    entry.className = 'btn';
    entry.textContent = '共享环境';
    entry.href = workbench.href('system');
    byId('btn-sync-user-injection').hidden = true;
    byId('btn-sync-user-injection').after(entry);
  }
  byId('btn-sync-user-injection').addEventListener('click', () =>
    void runAction(state.detail, () => runLocalInjectionSync('user'), true));
  byId('btn-back-overview').addEventListener('click', backToOverview);
  byId('btn-return-overview')?.addEventListener('click', backToOverview);
  byId('btn-retry-detail')?.addEventListener('click', () => void openRepoDetail(state.selectedRepo));

  for (const tabBtn of document.querySelectorAll('[data-tab]')) {
    tabBtn.addEventListener('click', () => {
      setActiveTab(tabBtn.dataset.tab);
      replaceParams({ tab: state.activeTab === 'mechanical' ? null : state.activeTab, pillar: null });
    });
  }

  for (const chip of document.querySelectorAll('[data-source-filter]')) {
    chip.addEventListener('click', () => {
      state.sourceFilter = chip.dataset.sourceFilter;
      if (state.sourceFilter === 'selected') state.layoutMode = 'pillars';
      replaceParams({ source: state.sourceFilter === 'all' ? null : state.sourceFilter,
        layout: state.layoutMode === 'timings' ? 'timings' : null, pillar: null });
      syncToggleButtons();
      renderChecklist();
    });
  }
  for (const chip of document.querySelectorAll('[data-layout-mode]')) {
    chip.addEventListener('click', () => {
      state.layoutMode = chip.dataset.layoutMode;
      replaceParams({ layout: state.layoutMode === 'timings' ? 'timings' : null, pillar: null });
      syncToggleButtons();
      renderChecklist();
    });
  }

  byId('btn-select-all-gaps').addEventListener('click', () => {
    for (const id of visibleGapIds()) state.selectedItemIds.add(id);
    renderChecklist();
  });
  byId('btn-remove-hidden')?.addEventListener('click', () => {
    const visible = visibleGapIds();
    for (const id of state.selectedItemIds) if (!visible.has(id)) state.selectedItemIds.delete(id);
    renderChecklist();
  });
  byId('btn-clear-selection').addEventListener('click', () => {
    state.selectedItemIds.clear();
    renderChecklist();
  });

  byId('btn-entry-local-sync').addEventListener('click', () =>
    void runAction(state.detail, () => runLocalInjectionSync('project')));
  for (const docs of [false, true]) {
    const prefix = docs ? 'btn-docs-entry-' : 'btn-entry-';
    byId(prefix + 'issue')?.addEventListener('click', () =>
      void runAction(state.detail, detail => openIssuePreviewModal(detail, docs)));
    byId(prefix + 'orca')?.addEventListener('click', () =>
      void runAction(state.detail, detail => launchOrcaForSelected(detail, docs)));
  }
  byId('btn-docs-select-all')?.addEventListener('click', () => {
    const items = state.detail?.documentGovernance?.actionableItems ?? [];
    for (const item of items) {
      if (item.selectable) state.selectedDocItemIds.add(item.id);
    }
    renderDocumentGovernanceTab();
  });
  byId('btn-docs-clear-selection')?.addEventListener('click', () => {
    state.selectedDocItemIds.clear();
    renderDocumentGovernanceTab();
  });
  byId('policy-form').addEventListener('submit', event => {
    event.preventDefault();
    void runAction(state.detail, submitPolicyBinding);
  });
  byId('btn-refresh-waivers').addEventListener('click', () => {
    if (state.selectedRepo) void openRepoDetail(state.selectedRepo);
  });

  byId('btn-close-modal').addEventListener('click', () => {
    const dialog = byId('issue-modal');
    if (typeof dialog.close === 'function') dialog.close();
    else dialog.removeAttribute('open');
  });
  byId('btn-copy-issue-body').addEventListener('click', async () => {
    const text = byId('issue-preview-body').value;
    try {
      await navigator.clipboard?.writeText(text);
      setNotice('已复制完整工单正文到剪贴板');
    } catch {
      setNotice('剪贴板不可用，请直接从文本框复制', 'error');
    }
  });
}

bindEvents();

void followLocation();
