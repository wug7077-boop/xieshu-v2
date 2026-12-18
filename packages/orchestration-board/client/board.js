const $ = sel => document.querySelector(sel);

// A link selects a run for inspection only. Keep the identifier out of API
// query parameters and leave all decisions to the existing action buttons.
const linkedRun = /^#run=([\w-]{1,128})$/.exec(globalThis.location?.hash ?? '')?.[1];
let selectedRunId = linkedRun ?? null;
const workspace = globalThis.workbench;
const project = workspace?.selected();
const inProject = run => !project || run.repository?.toLowerCase() === project.toLowerCase();
let boardMode = false;
let visibleRuns = [];
let revision = 0;
function message(text) {
  const node = $('#board-message');
  if (node) { node.hidden = !text; node.textContent = text; }
}
function fail(error) { message('读取失败 · ' + error.message); }
function choose(run) {
  if (workspace) history.replaceState(null,'',workspace.href('orchestration',project) + '#run=' + encodeURIComponent(run.runId));
  $('#detail-view').hidden = true;
  return loadDetail(run.runId).catch(fail);
}
function renderColumns(runs) {
  const board = $('#kanban');
  if (!boardMode || !board) return;
  board.replaceChildren();
  for (const [title,states] of [['待执行',['queued']],['执行中',['running','cancelling']],['等待处理',['waiting']],
    ['已完成',['completed']],['失败或取消',['failed','cancelled']]]) {
    const rows = runs.filter(run => states.includes(run.status));
    const column = el('section',{className:'card'},[el('h3',{text:title + ' · ' + rows.length})]);
    for (const run of rows) column.append(el('button',{className:'run-card',onClick:()=>choose(run)},[
      el('strong',{text:run.context?.title ?? run.externalRef ?? run.flowType}),
      el('p',{text:run.repository + ' · ' + (run.currentStep || run.flowType)}),
    ]));
    board.append(column);
  }
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, val] of Object.entries(attrs)) {
    if (key === 'className') node.className = val;
    else if (key === 'text') node.textContent = val;
    else if (key.startsWith('on') && typeof val === 'function') node.addEventListener(key.slice(2).toLowerCase(), val);
    else if (val != null) node.setAttribute(key, String(val));
  }
  for (const child of children) {
    if (child != null) node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

const statusLabels = {
  queued:'排队中', running:'运行中', waiting:'等待中', pending:'未开始', ready:'就绪',
  completed:'已完成', failed:'失败', cancelling:'取消中', cancelled:'已取消', skipped:'已跳过',
  approval:'待批准', review_risk:'审查风险', user_input:'待答复',
};
const statusLabel = name => Object.hasOwn(statusLabels,name) ? statusLabels[name] : name;

function statusPillClass(status) {
  if (['completed', 'pass', 'deployed'].includes(status)) return 'pill pill-ok';
  if (['waiting', 'pending', 'waived'].includes(status)) return 'pill pill-warn';
  if (['failed', 'cancelled', 'fail', 'rolled-back'].includes(status)) return 'pill pill-err';
  return 'pill pill-info';
}

async function apiFetch(route, options = {}) {
  const res = await fetch(`api/orchestrator/${route}`, {
    ...options,
    headers: options.body ? { 'content-type': 'application/json' } : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function renderArtifactCard(artifact) {
  const { kind, name, version, payload } = artifact;
  const header = el('div', { className: 'run-card-top' }, [
    el('strong', { text: `${name} (v${version})` }),
    el('span', { className: 'pill pill-info', text: kind }),
  ]);

  if (kind === 'checklist') {
    const items = (payload.items ?? []).map(item => el('div', { className: 'ac-item' }, [
      el('div', {}, [
        el('strong', { text: `${item.id} · ${item.title}` }),
        el('div', { className: 'board-subtitle', text: `来源：${item.source}${item.evidenceRefs?.length ? ' · ' + item.evidenceRefs.join(', ') : ''}` }),
      ]),
      el('span', { className: statusPillClass(item.status), text: item.status.toUpperCase() }),
    ]));
    return el('div', { className: 'artifact-card' }, [header, ...items]);
  }

  if (kind === 'pr') {
    const summary = `PR #${payload.pr} · ${payload.branch} · SHA ${String(payload.sha ?? '').slice(0, 10)}`;
    const checks = (payload.checks ?? []).map(c => el('span', { className: statusPillClass(c.status), text: `${c.name}: ${c.status}` }));
    return el('div', { className: 'artifact-card' }, [
      header,
      el('div', { className: 'board-subtitle', text: summary }),
      el('div', { className: 'step-pills' }, checks),
    ]);
  }

  if (kind === 'review') {
    const line = `第 ${payload.round}/${payload.maxRounds} 轮 · blocking ${payload.blocking?.length ?? 0} · advisory ${payload.advisory?.length ?? 0}`;
    return el('div', { className: 'artifact-card' }, [
      header,
      el('div', { className: 'board-subtitle', text: line }),
      ...(payload.blocking ?? []).map(f => el('div', { className: 'ac-item' }, [
        el('span', { text: f.msg ?? f.summary ?? JSON.stringify(f) }),
        el('span', { className: 'pill pill-err', text: 'BLOCKING' }),
      ])),
    ]);
  }

  if (kind === 'deploy') {
    const line = `环境 ${payload.environment} · 目标 ${String(payload.targetSha ?? '').slice(0, 10)} · 状态 ${payload.status}`;
    return el('div', { className: 'artifact-card' }, [
      header,
      el('div', { className: 'board-subtitle', text: line }),
    ]);
  }

  if (kind === 'media' || kind === 'log') {
    return el('div', { className: 'artifact-card' }, [
      header,
      el('div', { className: 'board-subtitle', text: `${payload.mimeType} · ${payload.artifactPath}` }),
    ]);
  }

  return el('div', { className: 'artifact-card' }, [
    header,
    el('pre', { className: 'board-subtitle', text: JSON.stringify(payload, null, 2).slice(0, 600) }),
  ]);
}

function decisionTarget(wait) {
  const binding = wait.binding ?? {};
  return [
    ['任务', wait.runId], ['步骤', wait.stepId], ['仓库', binding.repository],
    ['PR', binding.pr], ['候选 SHA', binding.sha], ['目标环境', binding.environment],
    ['调查主题', binding.topic], ['草稿版本', binding.draftVersion], ['范围摘要', binding.scopeDigest],
  ].filter(([, value]) => value != null).map(([label, value]) => label + ' ' + value);
}

async function resolveWaitAction(wait, action) {
  const actionId = action.id;
  let reason;
  if (wait.kind === 'review_risk' && actionId === 'accept') {
    reason = window.prompt('请输入风险接受理由：', '')?.trim();
    if (!reason) return;
  }
  if (!confirm([wait.card?.title || statusLabel(wait.kind), ...decisionTarget(wait),
    '确认' + action.label + '？'].join('\n'))) return;
  const decisionId = `${actionId}-${Date.now()}`;
  const payload = {
    action: actionId,
    decisionId,
    ...(wait.binding?.repository && { repository: wait.binding.repository }),
    ...(wait.binding?.pr != null && { pr: wait.binding.pr }),
    ...(wait.binding?.sha && { sha: wait.binding.sha }),
    ...(wait.binding?.topic != null && {
      topic: wait.binding.topic, draftVersion: wait.binding.draftVersion, scopeDigest: wait.binding.scopeDigest,
    }),
    ...(wait.binding?.environment != null && { environment: wait.binding.environment }),
    ...(reason && { reason }),
  };
  await apiFetch(`waits/${encodeURIComponent(wait.waitId)}/resolve`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  await refreshAll();
}

function renderWaitCard(wait) {
  const card = wait.card ?? { title: `${wait.kind} (${wait.stepId})`, summary: '', actions: wait.kind === 'approval' ? [{ id: 'approve', label: '批准', style: 'primary' }] : [] };
  const buttons = (card.actions ?? []).map(action => el('button', {
    type: 'button',
    className: action.style === 'danger' ? 'btn btn-danger' : action.style === 'primary' ? 'btn btn-primary' : 'btn',
    text: action.label,
    onClick: () => resolveWaitAction(wait, action).catch(err => window.alert(err.message)),
  }));
  return el('div', { className: 'wait-card' }, [
    el('div', { className: 'run-card-top' }, [
      el('strong', { text: card.title }),
      el('span', { className: 'pill pill-warn', text: statusLabel(wait.kind) }),
    ]),
    card.summary ? el('div', { className: 'board-subtitle', text: card.summary }) : null,
    ...decisionTarget(wait).map(text => el('div', {className:'board-subtitle', text})),
    buttons.length ? el('div', { className: 'action-row' }, buttons) : el('p', {text:'缺少可办理的裁决动作，请核对原任务。'}),
  ]);
}

async function loadDetail(runId) {
  selectedRunId = runId;
  const view = await apiFetch(`runs/${encodeURIComponent(runId)}`);
  if (selectedRunId !== runId) return;
  if (!view.runs.every(inProject)) throw Error('指定任务不属于当前项目。');
  $('#detail-empty').hidden = true;
  $('#detail-view').hidden = false;

  const root = view.runs.find(r => r.runId === view.rootRunId) ?? view.target;
  $('#detail-title').textContent = `${root.context?.title ?? root.flowType} (${root.repository})`;
  $('#detail-meta').textContent = `运行号 ${root.runId} · ${root.flowType} · ${statusLabel(root.status)}`;

  if (workspace) {
    const related = $('#related');
    related.replaceChildren();
    for (const [page,title,params] of [['projects','项目概览'],['issues','工单',{issue:root.context?.issue}],
        ['communication','任务对话',{thread:root.threadId}],['worktrees','工作树'],['deliveries','交付记录',{delivery:root.runId}]]) {
      const href = workspace.href(page,root.repository,params);
      if (href) related.append(el('a',{href,text:title,className:'btn sm'}));
    }
    if (workspace.has?.('quality')) {
      const q = new URLSearchParams({
        repo: root.repository,
        view: 'developing',
        workTask: root.runId,
        ...(root.context?.issue ? {ticket: String(root.context.issue)} : {}),
      });
      related.append(el('a', {href: '/xieshu/quality/#' + q, text: '测试中心', className: 'btn sm'}));
    }
  }
  const cancelBtn = $('#cancel-run-btn');
  const active = ['queued', 'running', 'waiting'].includes(root.status);
  cancelBtn.hidden = !active;
  cancelBtn.onclick = () => {
    if (!confirm('取消 ' + root.repository + ' 的任务 ' + root.runId + ' 及全部子任务？')) return;
    apiFetch(`runs/${encodeURIComponent(root.runId)}/cancel`, { method: 'POST', body: JSON.stringify({ reason: 'board-cancel' }) })
      .then(() => refreshAll())
      .catch(err => window.alert(err.message));
  };

  const treeBox = $('#detail-tree');
  treeBox.replaceChildren(...view.runs.map(run => {
    const steps = view.stepsByRun[run.runId] ?? [];
    return el('div', { className: `tree-node${run.parentRunId ? ' is-child' : ''}` }, [
      el('div', { className: 'run-card-top' }, [
        el('strong', { text: `${run.parentRunId ? '↳ ' : ''}${run.context?.title ?? run.flowType} (${run.runId.slice(0, 8)})` }),
        el('span', { className: statusPillClass(run.status), text: statusLabel(run.status) }),
      ]),
      el('div', { className: 'step-pills' }, steps.map(s => el('span', { className: statusPillClass(s.status), text: `${s.label} · ${statusLabel(s.status)}` }))),
    ]);
  }));

  const openWaits = Object.values(view.waitsByRun ?? {}).flat().filter(w => w.status === 'open' && ['approval', 'review_risk', 'user_input'].includes(w.kind));
  $('#detail-waits').replaceChildren(...(openWaits.length ? openWaits.map(renderWaitCard) : [el('div', { className: 'board-subtitle', text: '当前无待人工裁决项' })]));

  const visibleArtifacts = (view.artifacts ?? []).filter(a => a.kind !== 'decision_card');
  $('#detail-artifacts').replaceChildren(...(visibleArtifacts.length ? visibleArtifacts.map(renderArtifactCard) : [el('div', { className: 'board-subtitle', text: '暂无产物记录' })]));

  $('#detail-events').replaceChildren(...(view.events ?? []).slice(-30).reverse().map(ev =>
    el('li', { text: `#${ev.eventSeq} [${ev.eventType}] ${ev.summary}` }),
  ));
}

async function refreshAll() {
  const filter = $('#status-filter').value;
  const query = filter ? `?rootOnly=1&status=${encodeURIComponent(filter)}` : '?rootOnly=1';
  const version = ++revision;
  const data = await apiFetch(`runs${query}` + (project ? '&repository=' + encodeURIComponent(project.toLowerCase()) : ''));
  if (version !== revision) return;
  message(data.runs?.length >= 100 ? '仅显示最近 100 个主任务。' : '');

  const runs = (data.runs ?? []).filter(inProject);
  visibleRuns = runs;
  renderColumns(runs);
  $('#count-active').textContent = String(runs.filter(r => ['queued', 'running'].includes(r.status)).length);
  $('#count-waiting').textContent = String(runs.filter(r => r.status === 'waiting').length);
  $('#count-completed').textContent = String(runs.filter(r => r.status === 'completed').length);
  $('#count-failed').textContent = String(runs.filter(r => ['failed', 'cancelled'].includes(r.status)).length);
  $('#agent-meter').textContent = `Agents ${data.stats?.activeAgents ?? 0}/${data.stats?.maxConcurrentAgents ?? 4}`;

  const lockStrip = $('#lock-strip');
  lockStrip.replaceChildren(...(data.locks ?? []).filter(lock => !project || runs.some(run=>run.runId===lock.ownerRunId)).map(lock =>
    el('span', { className: 'pill pill-lock', text: `🔒 ${lock.resourceKey}` }),
  ));

  const list = $('#run-list');
  if (!runs.length) {
    list.replaceChildren(el('div', { className: 'empty-state', text: '暂无编排任务' }));
  } else {
    list.replaceChildren(...runs.map(run => el('button', {
      type: 'button',
      className: `run-card${run.runId === selectedRunId ? ' selected' : ''}`,
      onClick: () => choose(run),
    }, [
      el('div', { className: 'run-card-top' }, [
        el('strong', { text: run.context?.title ?? run.externalRef ?? run.flowType }),
        el('span', { className: statusPillClass(run.status), text: statusLabel(run.status) }),
      ]),
      el('div', { className: 'board-subtitle', text: `${run.repository} · ${run.flowType} · ${run.currentStep ?? '-'}` }),
    ])));
  }

  if (selectedRunId && filter && !runs.some(run=>run.runId===selectedRunId)) {
    selectedRunId = null;
    $('#detail-view').hidden = true;
    $('#detail-empty').hidden = false;
    if (workspace) history.replaceState(null,'',workspace.href('orchestration',project));
  }
  if (selectedRunId && (selectedRunId === linkedRun || runs.some(r => r.runId === selectedRunId))) {
    const target = selectedRunId;
    try { await loadDetail(target); }
    catch (error) {
      if (target !== linkedRun || selectedRunId !== target) throw error;
      selectedRunId = null;
      $('#detail-view').hidden = true;
      $('#detail-empty').hidden = false;
      $('#detail-empty').textContent = '无法读取指定任务，请核对运行号、工作台授权和守护进程。';
    }
  }
}

if ($('#toggle-mode')) $('#toggle-mode').addEventListener('click', () => {
  boardMode = !boardMode;
  $('#toggle-mode').textContent = boardMode ? '列表视图' : '看板视图';
  $('#kanban').hidden = !boardMode;
  if (boardMode) renderColumns(visibleRuns);
  $('.board-list-panel').hidden = boardMode;
  $('.board-layout').classList.toggle('expanded',boardMode);
  refreshAll().catch(fail);
});
$('#refresh-btn').addEventListener('click', () => refreshAll().catch(fail));
$('#status-filter').addEventListener('change', () => refreshAll().catch(fail));
refreshAll().catch(fail);
setInterval(() => refreshAll().catch(fail), 5_000);
