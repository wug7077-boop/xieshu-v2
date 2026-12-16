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
  selectedRepo: null,
  detail: null,
  activeTab: 'mechanical',
  sourceFilter: 'all',
  layoutMode: 'pillars',
  selectedItemIds: new Set(),
  selectedDocItemIds: new Set(),
  daemonAvailable: false,
  daemonStatusText: '检测中',
  pendingPolicyKey: null,
  pendingWaiverKeys: new Map(),
};

const byId = id => document.getElementById(id);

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
  const response = await fetch(path, options);
  const body = await response.json().catch(() => ({ error: '服务端返回了无法解析的响应' }));
  return { ok: response.ok, status: response.status, body };
}

function newOpKey() {
  return (globalThis.crypto?.randomUUID?.() ?? `op-${Date.now()}-${Math.random().toString(16).slice(2)}`);
}

async function checkDaemonService() {
  const badge = byId('daemon-badge');
  const res = await apiJson('./api/service');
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
  const repos = data.repositories ?? [];
  if (repos.length === 0) {
    wrap.replaceChildren(
      el('p', { className: 'rg-muted' }, '登记库（registry.sqlite）中暂无已接入受管仓。未接入仓不会进入多仓治理清单。'),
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
      ),
      el('td', {}, pill(row.takeover?.status ?? 'unknown')),
      el('td', {}, pill(dims.delivery?.status ?? 'unknown'), el('div', { className: 'rg-muted' }, dims.delivery?.reason ?? '')),
      el('td', {}, pill(dims.injection?.status ?? 'unknown'), el('div', { className: 'rg-muted' }, `${l1Tag} · ${dims.injection?.reason ?? ''}`)),
      el('td', {}, pill(dims.docs?.status ?? 'unknown'), el('div', { className: 'rg-muted' }, dims.docs?.reason ?? '')),
      el('td', {}, pill(dims.code?.status ?? 'unknown'), el('div', { className: 'rg-muted' }, dims.code?.reason ?? '')),
      el('td', { className: 'mono' },
        el('div', {}, shaShort),
        el('div', { className: 'rg-muted' }, row.checkedAt ?? '-'),
        el('div', { className: 'rg-muted' }, `CI回执：${row.ciReceipt?.status ?? 'miss'}`),
      ),
      el('td', {},
        el('button', {
          type: 'button',
          className: 'btn btn-sm btn-primary',
          onClick: () => openRepoDetail(row.repository),
        }, '进入单仓'),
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
  return items.filter(item => item.source === state.sourceFilter);
}

function updateSelectionBar() {
  const count = state.selectedItemIds.size;
  byId('selected-count').textContent = `已勾选 ${count} 项欠账`;
  byId('btn-entry-issue').disabled = count === 0;
  byId('btn-entry-orca').disabled = count === 0;
}

function renderChecklistItem(item) {
  const selectable = item.isGap && !item.forceOverwriteBlocked && item.actionCategory !== 'external-prerequisite';
  const checkbox = el('input', {
    type: 'checkbox',
    checked: state.selectedItemIds.has(item.id),
    disabled: !selectable,
    'aria-label': `勾选欠账 ${item.title}`,
    onChange: event => {
      if (event.target.checked) state.selectedItemIds.add(item.id);
      else state.selectedItemIds.delete(item.id);
      updateSelectionBar();
    },
  });

  const actionNodes = [];
  if (item.actionCategory === 'local-fix' && item.localFixAction === 'git-hooks-install') {
    actionNodes.push(el('button', {
      type: 'button',
      className: 'btn btn-sm',
      onClick: () => runLocalGitHooksInstall(),
    }, '① 安装 L1 Git Hook'));
  } else if (item.actionCategory === 'local-fix' && item.localFixAction === 'injection-sync-user') {
    actionNodes.push(el('button', {
      type: 'button',
      className: 'btn btn-sm',
      onClick: () => runLocalInjectionSync('user'),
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
      el('div', { className: 'rg-item-tags' },
        ...(item.timings ?? []).map(t => el('span', { className: 'rg-tag mono' }, t)),
        item.anchor ? el('span', { className: 'rg-tag mono' }, item.anchor) : null,
      ),
    ),
    el('div', { className: 'rg-item-actions' }, ...actionNodes),
  );
}

function renderChecklist() {
  const detail = state.detail;
  if (!detail) return;
  const container = byId('checklist-container');
  const visible = filteredChecklistItems(detail.items ?? []);

  if (state.layoutMode === 'pillars') {
    const groups = (detail.pillars ?? []).map(pillar => {
      const rows = visible.filter(item => item.pillar === pillar.id);
      return el('article', { className: 'rg-group', id: `pillar-group-${pillar.id}`, dataset: { pillarGroup: pillar.id } },
        el('header', { className: 'rg-group-head' },
          el('div', {}, el('strong', {}, pillar.label), ' ', el('span', { className: 'rg-muted' }, pillar.description)),
          el('span', { className: 'rg-muted' }, `${rows.length} 项`),
        ),
        el('div', { className: 'rg-group-list' },
          rows.length > 0
            ? rows.map(renderChecklistItem)
            : el('div', { className: 'rg-item rg-muted' }, '当前筛选条件下该落点无条目'),
        ),
      );
    });
    container.replaceChildren(...groups);
  } else {
    const lanes = (detail.timings ?? []).map(lane => {
      const rows = visible.filter(item => Array.isArray(item.timings) && item.timings.includes(lane.id));
      return el('article', { className: 'rg-group', dataset: { timingLane: lane.id } },
        el('header', { className: 'rg-group-head' },
          el('div', {}, el('strong', {}, lane.label), ' ', el('span', { className: 'rg-muted' }, lane.description)),
          el('span', { className: 'rg-muted' }, `${rows.length} 项`),
        ),
        el('div', { className: 'rg-group-list' },
          rows.length > 0
            ? rows.map(renderChecklistItem)
            : el('div', { className: 'rg-item rg-muted' }, '当前筛选条件下该时机泳道无条目'),
        ),
      );
    });
    container.replaceChildren(...lanes);
  }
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
  byId('policy-feedback').textContent = '';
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
    if (w.status === 'pending') {
      actions.push(
        el('button', { type: 'button', className: 'btn btn-sm btn-primary', onClick: () => decideWaiver(w.id, 'approve') }, '批准'),
        el('button', { type: 'button', className: 'btn btn-sm', onClick: () => decideWaiver(w.id, 'reject') }, '驳回'),
      );
    } else if (w.status === 'approved') {
      actions.push(
        el('button', { type: 'button', className: 'btn btn-sm', onClick: () => decideWaiver(w.id, 'revoke') }, '撤回'),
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
      guidance: '策略绑定与豁免审批必须经 4330 办理。请在可信控制树运行：npm run project -- communication serve',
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
  const ciStatus = detail.ciReceipt?.status ?? 'miss';
  ciBadge.className = `rg-pill ${detail.ciReceipt?.verified ? 'rg-pill-ok' : ciStatus === 'fetching' ? 'rg-pill-info' : 'rg-pill-neutral'}`;
  ciBadge.textContent = detail.ciReceipt?.verified
    ? 'CI 回执缓存命中 · 已实证'
    : ciStatus === 'fetching'
      ? 'CI 回执后台补拉中…'
      : 'CI 回执未命中（pending-verification）';

  const dims = detail.takeover?.dimensions ?? {};
  byId('detail-four-dims').replaceChildren(...Object.entries(DIM_LABELS).map(([k, label]) => {
    const dim = dims[k] ?? { status: 'unknown', reason: '未知' };
    return el('div', { className: 'rg-dim-card', dataset: { dimension: k } },
      el('div', { className: 'rg-dim-card-head' }, el('strong', {}, label), pill(dim.status)),
      el('div', { className: 'rg-muted' }, dim.reason ?? ''),
    );
  }));

  byId('pillar-cards').replaceChildren(...(detail.pillarCards ?? []).map(card =>
    el('button', {
      type: 'button',
      className: 'rg-pillar-card',
      dataset: { pillar: card.id },
      onClick: () => {
        state.layoutMode = 'pillars';
        syncToggleButtons();
        renderChecklist();
        byId(`pillar-group-${card.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      },
    },
      el('div', { className: 'rg-pillar-card-head' }, el('strong', {}, card.shortLabel), pill(card.status)),
      el('div', { className: 'rg-muted' }, `通过 ${card.passed}/${card.total} · 缺口 ${card.gaps}`),
    ),
  ));

  renderChecklist();
  renderPolicyForm();
  renderWaivers();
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
  if (countEl) countEl.textContent = `已勾选 ${count} 项文档待治项`;
  const issueBtn = byId('btn-docs-entry-issue');
  const orcaBtn = byId('btn-docs-entry-orca');
  if (issueBtn) issueBtn.disabled = count === 0;
  if (orcaBtn) orcaBtn.disabled = count === 0;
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
  const checkbox = el('input', {
    type: 'checkbox',
    checked: state.selectedDocItemIds.has(item.id),
    disabled: !item.selectable,
    'aria-label': `勾选文档待治项 ${item.title}`,
    onChange: event => {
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
              onClick: () => runLocalInjectionSync('user'),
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
  }
  for (const btn of document.querySelectorAll('[data-layout-mode]')) {
    btn.classList.toggle('is-active', btn.dataset.layoutMode === state.layoutMode);
  }
}

async function loadOverview() {
  setStatus('正在加载多仓 4 维接管健康总览…');
  await checkDaemonService();
  const res = await apiJson('./api/overview');
  if (!res.ok) {
    setStatus(`读取多仓总览失败：${res.body?.error ?? res.status}`, 'error');
    return;
  }
  state.overview = res.body;
  renderOverview();
  setStatus(`已核验 ${res.body.repositories?.length ?? 0} 个已接入受管仓`);
}

async function openRepoDetail(repository) {
  state.selectedRepo = repository;
  state.selectedItemIds.clear();
  state.selectedDocItemIds.clear();
  state.pendingPolicyKey = null;
  state.pendingWaiverKeys.clear();
  setStatus(`正在核验 ${repository} 的治理台账与清单…`);
  await checkDaemonService();
  const res = await apiJson(`./api/detail?repository=${encodeURIComponent(repository)}`);
  if (!res.ok) {
    setStatus(`读取 ${repository} 失败：${res.body?.error ?? res.status}`, 'error');
    return;
  }
  state.detail = res.body;
  renderDetail();
  setStatus(`已载入 ${repository} 治理清单`);
  const url = new URL(location.href);
  url.searchParams.set('repository', repository);
  history.replaceState(null, '', url);
}

async function runLocalGitHooksInstall() {
  if (!state.selectedRepo) return;
  setNotice('正在执行入口 ①：安装项目级 L1 Git Hook…');
  const res = await apiJson('./api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'git-hooks-install', repository: state.selectedRepo, confirmed: true }),
  });
  if (!res.ok) {
    setNotice(res.body?.error || '安装 L1 Git Hook 失败', 'error');
    return;
  }
  setNotice('已完成本机 L1 Git Hook 安装，正在刷新状态…');
  await openRepoDetail(state.selectedRepo);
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
  const payload = scope === 'user'
    ? { action: 'injection-plan', scope: 'user' }
    : { action: 'injection-plan', scope: 'project', repository: state.selectedRepo };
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
  const plan = planRes.body.plan;
  if (plan?.blockers?.length || plan?.positionBlocker) {
    const summary = formatInjectionBlockers(
      plan?.blockers?.length ? plan.blockers : [plan.positionBlocker],
    );
    setNotice(`本机注入存在阻断项，已中止自动应用${summary ? `：${summary}` : ''}`, 'error');
    return;
  }
  const applyPayload = scope === 'user'
    ? { action: 'injection-apply', scope: 'user', planId: plan.planId, confirmed: true }
    : { action: 'injection-apply', scope: 'project', repository: state.selectedRepo, planId: plan.planId, confirmed: true };
  const applyRes = await apiJson('./api/local-fix', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(applyPayload),
  });
  const applyResult = applyRes.body?.result;
  const applyFailure = describeInjectionApplyFailure(applyResult);
  if (!applyRes.ok || applyFailure) {
    setNotice(applyFailure || applyRes.body?.error || '执行本机注入同步失败', 'error');
    if (Array.isArray(applyResult?.results) && applyResult.results.some(item => item?.status !== 'failed')) {
      if (state.selectedRepo) await openRepoDetail(state.selectedRepo);
      else await loadOverview();
    }
    return;
  }
  const appliedCount = Array.isArray(applyResult?.results) ? applyResult.results.length : 0;
  setNotice(
    appliedCount > 0
      ? `入口 ① 本机注入同步完成（已执行 ${appliedCount} 项），正在重新核验…`
      : '入口 ① 本机注入核验完成（无需变更），正在重新核验…',
  );
  if (state.selectedRepo) await openRepoDetail(state.selectedRepo);
  else await loadOverview();
}

async function openIssuePreviewModal(customItems) {
  if (!state.detail) return;
  const selectedItems = customItems ?? (state.detail.items ?? []).filter(item => state.selectedItemIds.has(item.id));
  if (selectedItems.length === 0) return;
  const res = await apiJson('./api/issue-draft', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: state.detail.repository,
      items: selectedItems,
      binding: state.detail.binding,
      commitSha: state.detail.documentGovernance?.baseSha ?? state.detail.commitSha,
    }),
  });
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

async function launchOrcaForSelected(customItems) {
  if (!state.detail) return;
  const selectedItems = customItems ?? (state.detail.items ?? []).filter(item => state.selectedItemIds.has(item.id));
  if (selectedItems.length === 0) return;
  setNotice('正在执行入口 ③：按 (repository, selectionDigest) 防重唤起本仓原生 Orca 会话…');
  const res = await apiJson('./api/orca-launch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: state.detail.repository,
      itemIds: selectedItems.map(item => item.id),
      items: selectedItems,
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

async function submitPolicyBinding(event) {
  event.preventDefault();
  if (!state.detail) return;
  const feedback = byId('policy-feedback');
  const template = byId('policy-template').value;
  const tier = byId('policy-tier').value;
  const traits = [...document.querySelectorAll('#policy-traits input[type="checkbox"]:checked')].map(el => el.value);
  const protectedPaths = byId('policy-protected-paths').value
    .split(/[\n,]/)
    .map(v => v.trim())
    .filter(Boolean);
  const expectedRevision = state.detail.binding?.revision ?? 0;
  const operationKey = state.pendingPolicyKey ?? newOpKey();
  state.pendingPolicyKey = operationKey;
  feedback.textContent = '正在经 4330 提交策略绑定…';

  const res = await apiJson('./api/code-governance/bindings', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: state.detail.repository,
      template,
      traits,
      tier,
      protectedPaths,
      expectedRevision,
      operationKey,
    }),
  });

  if (res.ok) {
    state.pendingPolicyKey = null;
    feedback.textContent = `策略已保存（rev=${res.body.binding?.revision}）`;
    await openRepoDetail(state.detail.repository);
  } else if (res.status === 503 && res.body?.code === 'control-end-timeout') {
    feedback.textContent = `回执超时，已保留原操作键 ${operationKey}，请重试核对`;
  } else {
    state.pendingPolicyKey = null;
    feedback.textContent = `保存失败 (${res.status})：${res.body?.error || '请检查 4330 与修订号'}`;
  }
}

async function decideWaiver(waiverId, action) {
  if (!state.detail) return;
  const keySlot = `${waiverId}:${action}`;
  const operationKey = state.pendingWaiverKeys.get(keySlot) ?? newOpKey();
  state.pendingWaiverKeys.set(keySlot, operationKey);
  setNotice(`正在经 4330 提交豁免 ${waiverId} 的 ${action} 决定…`);
  const res = await apiJson(`./api/code-governance/waivers/${encodeURIComponent(waiverId)}/${action}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      repository: state.detail.repository,
      operationKey,
    }),
  });
  if (res.ok) {
    state.pendingWaiverKeys.delete(keySlot);
    setNotice(`豁免 ${waiverId} 已更新为 ${res.body.waiver?.status}`);
    await openRepoDetail(state.detail.repository);
  } else if (res.status === 503 && res.body?.code === 'control-end-timeout') {
    setNotice(`豁免审批回执超时，已保留操作键 ${operationKey}，请重试核对`, 'error');
  } else {
    state.pendingWaiverKeys.delete(keySlot);
    setNotice(`豁免审批失败 (${res.status})：${res.body?.error || '请求被拒绝'}`, 'error');
  }
}

function setActiveTab(target) {
  const next = target === 'docs' ? 'docs' : 'mechanical';
  state.activeTab = next;
  for (const b of document.querySelectorAll('[data-tab]')) {
    const active = b.dataset.tab === next;
    b.classList.toggle('is-active', active);
    b.setAttribute('aria-selected', String(active));
  }
  byId('tab-panel-mechanical').hidden = next !== 'mechanical';
  byId('tab-panel-docs').hidden = next !== 'docs';
}

function bindEvents() {
  byId('btn-reload').addEventListener('click', () => {
    if (state.selectedRepo) void openRepoDetail(state.selectedRepo);
    else void loadOverview();
  });
  byId('btn-sync-user-injection').addEventListener('click', () => void runLocalInjectionSync('user'));
  byId('btn-back-overview').addEventListener('click', () => {
    state.selectedRepo = null;
    state.detail = null;
    byId('detail-section').hidden = true;
    byId('overview-section').hidden = false;
    const url = new URL(location.href);
    url.searchParams.delete('repository');
    url.searchParams.delete('repo');
    history.replaceState(null, '', url);
    void loadOverview();
  });

  for (const tabBtn of document.querySelectorAll('[data-tab]')) {
    tabBtn.addEventListener('click', () => {
      setActiveTab(tabBtn.dataset.tab);
      const url = new URL(location.href);
      if (state.activeTab === 'docs') url.searchParams.set('tab', 'docs');
      else url.searchParams.delete('tab');
      history.replaceState(null, '', url);
    });
  }

  for (const chip of document.querySelectorAll('[data-source-filter]')) {
    chip.addEventListener('click', () => {
      state.sourceFilter = chip.dataset.sourceFilter;
      syncToggleButtons();
      renderChecklist();
    });
  }
  for (const chip of document.querySelectorAll('[data-layout-mode]')) {
    chip.addEventListener('click', () => {
      state.layoutMode = chip.dataset.layoutMode;
      syncToggleButtons();
      renderChecklist();
    });
  }

  byId('btn-select-all-gaps').addEventListener('click', () => {
    const items = filteredChecklistItems(state.detail?.items ?? []);
    for (const item of items) {
      if (item.isGap && !item.forceOverwriteBlocked && item.actionCategory !== 'external-prerequisite') {
        state.selectedItemIds.add(item.id);
      }
    }
    renderChecklist();
  });
  byId('btn-clear-selection').addEventListener('click', () => {
    state.selectedItemIds.clear();
    renderChecklist();
  });

  byId('btn-entry-local-sync').addEventListener('click', () => void runLocalInjectionSync('project'));
  byId('btn-entry-issue').addEventListener('click', () => void openIssuePreviewModal());
  byId('btn-entry-orca').addEventListener('click', () => void launchOrcaForSelected());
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
  byId('btn-docs-entry-issue')?.addEventListener('click', () => {
    const items = (state.detail?.documentGovernance?.actionableItems ?? [])
      .filter(item => state.selectedDocItemIds.has(item.id));
    void openIssuePreviewModal(items);
  });
  byId('btn-docs-entry-orca')?.addEventListener('click', () => {
    const items = (state.detail?.documentGovernance?.actionableItems ?? [])
      .filter(item => state.selectedDocItemIds.has(item.id));
    void launchOrcaForSelected(items);
  });
  byId('policy-form').addEventListener('submit', event => void submitPolicyBinding(event));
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

const initialParams = new URLSearchParams(location.search);
if (initialParams.get('tab') === 'docs') {
  setActiveTab('docs');
}
const initialRepo = initialParams.get('repository') || initialParams.get('repo');
if (initialRepo) {
  void openRepoDetail(initialRepo);
} else {
  void loadOverview();
}
