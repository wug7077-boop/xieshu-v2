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
  approval:'待批准', review_risk:'审查风险', review_protocol_error:'审查协议故障', user_input:'待答复',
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

const reviewLabels = { pass: '审查通过', fail: '审查未通过', pending: '审查待核实', waived: '审查已豁免', skipped: '未审（已跳过）' };
const resultLabels = { pass: '通过', fail: '未通过', pending: '待核实', waived: '已豁免', skipped: '未审' };
const textValue = value => typeof value === 'string' ? value.trim() : '';
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

// A receipt without itemized evidence cannot attest to a successful review.
// Keep earlier versions readable, but never infer checks from free-form summaries.
function reviewResult(payload) {
  const checks = Array.isArray(payload.checks) ? payload.checks : [];
  const expected = new Set(Array.isArray(payload.expectedCriteria) ? payload.expectedCriteria : []);
  const seen = new Set();
  const rows = checks.map(check => {
    const criterion = textValue(check?.criterion);
    const evidence = textValue(check?.evidence);
    const valid = criterion && evidence && !seen.has(criterion) && (!expected.size || expected.has(criterion));
    seen.add(criterion);
    const result = check?.result === 'fail' ? 'fail' : valid && check?.result === 'pass' ? 'pass' : 'pending';
    return { criterion: criterion || '未注明验收项', evidence: evidence || '缺少核对证据', result };
  });
  for (const criterion of expected) {
    if (!seen.has(criterion)) rows.push({ criterion, evidence: '缺少逐项结论', result: 'pending' });
  }
  let status = 'pending';
  if (payload.skipped) status = 'skipped';
  else if (payload.status === 'waived') status = 'waived';
  else if (payload.status === 'fail' || payload.blocking?.length || rows.some(row => row.result === 'fail')) status = 'fail';
  else if (payload.status === 'pass' && isSha(payload.sha) && rows.length && rows.every(row => row.result === 'pass')) status = 'pass';
  return { status, rows };
}

function reviewCard(artifact, current) {
  const { payload, runId, assessment: { status, rows } } = artifact;
  const title = !isSha(payload.sha) ? '历史审查记录（未绑定候选）' : current ? '当前候选审查' : '历史审查记录';
  const findingRows = (items, blocking) => (items ?? []).map(f => {
    const location = textValue(f?.path) && [f.path, f.line].filter(Boolean).join(':');
    const description = [location, f?.trigger, f?.impact, f?.evidence, f?.counterevidence, f?.msg, f?.summary]
      .map(textValue).filter(Boolean).join(' · ');
    return el('div', { className: 'ac-item' }, [
      el('span', { text: description || '发现详情待核实' }),
      el('span', { className: blocking ? 'pill pill-err' : 'pill pill-info', text: blocking ? '阻塞' : '建议' }),
    ]);
  });
  const fault = payload.status === 'pending' && payload.code;
  const attempt = fault ? protocolDetails(payload) : payload.round && `第 ${payload.round}/${payload.maxRounds} 轮`;
  const details = [attempt, runId && '任务 ' + runId].filter(Boolean);
  const decision = [textValue(payload.reason), textValue(payload.decidedBy) && '裁决人 ' + payload.decidedBy,
    textValue(payload.decisionId) && '决定 ' + payload.decisionId].filter(Boolean);
  return el('div', { className: 'artifact-card review-card' }, [
    el('div', { className: 'run-card-top' }, [
      el('strong', { text: title }),
      el('span', { className: current ? statusPillClass(status) : 'pill pill-info', text: reviewLabels[status] }),
    ]),
    el('div', { className: 'board-subtitle', text: details.join(' · ') }),
    isSha(payload.sha) ? el('code', { className: 'review-sha', text: payload.sha }) : null,
    decision.length ? el('p', { className: 'review-note', text: decision.join(' · ') }) : null,
    ...rows.map(row => el('div', { className: 'ac-item' }, [
      el('div', {}, [el('strong', { text: row.criterion }), el('div', { className: 'review-evidence', text: row.evidence })]),
      el('span', { className: current ? statusPillClass(row.result) : 'pill pill-info', text: resultLabels[row.result] }),
    ])),
    !rows.length ? el('p', { className: 'review-note', text: '缺少逐项审查证据' }) : null,
    ...findingRows(payload.blocking, true), ...findingRows(payload.advisory, false),
  ]);
}

function checklistItem(item, currentReview, tracksReview) {
  let status = item.status;
  const details = [({ auto: '自动核验', agent: 'Agent', human: '人工' })[item.source], ...(item.evidenceRefs ?? [])];
  const review = item.id === 'review' && tracksReview;
  if (review) {
    if (!isSha(item.sha) || item.sha !== currentReview?.payload.sha) {
      details.push(!isSha(item.sha) ? '历史记录未绑定候选' : '缺少当前候选的审查记录');
      if (status === 'pass') status = 'pending';
    } else {
      if (status === 'pass' || (status === 'waived' && currentReview.payload.skipped)) status = currentReview.assessment.status;
      if (status === item.status && item.note) details.push(item.note);
    }
  }
  return el('div', { className: 'ac-item' }, [
    el('div', {}, [
      el('strong', { text: review ? item.title : `${item.id} · ${item.title}` }),
      el('div', { className: 'board-subtitle', text: details.join(' · ') }),
    ]),
    el('span', { className: statusPillClass(status), text: resultLabels[status] ?? status }),
  ]);
}

function renderArtifactCard(artifact, currentReview, tracksReview) {
  const { kind, name, version, payload } = artifact;
  if (kind === 'review') return reviewCard(artifact, artifact === currentReview);
  const header = el('div', { className: 'run-card-top' }, [
    el('strong', { text: `${name} (v${version})` }),
    el('span', { className: 'pill pill-info', text: kind }),
  ]);

  if (kind === 'checklist') {
    const items = (payload.items ?? []).map(item => checklistItem(item, currentReview, tracksReview));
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

function protocolDetails(binding) {
  return ['审查协议故障', binding.failureCount && '累计 ' + binding.failureCount + ' 次', binding.code,
    binding.reviewerSessionId && '审查会话 ' + binding.reviewerSessionId,
    binding.reportId != null && '消息 ' + binding.reportId].filter(Boolean).join(' · ');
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

function renderWaitCard(wait, review, run) {
  const card = wait.card ?? { title: `${wait.kind} (${wait.stepId})`, summary: '', actions: wait.kind === 'approval' ? [{ id: 'approve', label: '批准', style: 'primary' }] : [] };
  const protocol = wait.kind === 'review_protocol_error';
  if (protocol && (run?.flowType !== 'single-pr-delivery' || run.currentStep !== 'reviewing' ||
      wait.stepId !== 'reviewing' || !wait.binding?.repository ||
      wait.binding.repository !== run.repository || !isSha(wait.binding.sha) || wait.binding.sha !== run.context?.sha)) {
    return el('p', {text:'待办与当前仓库或候选不一致，无法办理。请重新核对绑定。'});
  }
  const actions = (card.actions ?? []).filter(action => !protocol || ['retry','cancel'].includes(action.id));
  const buttons = actions.map(action => el('button', {
    type: 'button',
    className: action.style === 'danger' ? 'btn btn-danger' : action.style === 'primary' ? 'btn btn-primary' : 'btn',
    text: action.label,
    onClick: () => resolveWaitAction(wait, action).catch(err => window.alert(err.message)),
  }));
  let reviewNote;
  if (protocol) {
    reviewNote = el('div', {className:'review-note', text:protocolDetails(wait.binding)});
  } else if (wait.kind === 'review_risk' || wait.binding?.pr != null && wait.binding?.sha) {
    const payload = review?.payload;
    if (payload && payload.sha === wait.binding?.sha) {
      const { status } = review.assessment;
      const reason = textValue(payload.reason);
      reviewNote = el('div', { className: 'review-note' }, [
        el('span', { className: statusPillClass(status), text: reviewLabels[status] }),
        reason && !card.summary?.includes(reason) ? el('span', { text: reason }) : null,
      ]);
    } else {
      reviewNote = el('div', { className: 'review-note', text: '缺少当前候选的审查证据，请核对原任务。' });
    }
  }
  return el('div', { className: 'wait-card' }, [
    el('div', { className: 'run-card-top' }, [
      el('strong', { text: card.title }),
      el('span', { className: 'pill pill-warn', text: statusLabel(wait.kind) }),
    ]),
    card.summary ? el('div', { className: 'board-subtitle', text: card.summary }) : null,
    ...decisionTarget(wait).map(text => el('div', {className:'board-subtitle', text})),
    reviewNote,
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

  const visibleArtifacts = (view.artifacts ?? []).filter(a => a.kind !== 'decision_card')
    .map(a => a.kind === 'review' ? { ...a, assessment: reviewResult(a.payload) } : a);
  // A tree can contain sibling runs with identical SHAs. Artifacts arrive oldest first.
  const contexts = new Map(view.runs.map(run => [run.runId, run.context]));
  const reviews = new Map();
  for (const artifact of visibleArtifacts) {
    if (artifact.kind === 'review' && isSha(artifact.payload.sha) && contexts.get(artifact.runId)?.sha === artifact.payload.sha) {
      reviews.set(artifact.runId, artifact);
    }
  }
  const treeBox = $('#detail-tree');
  treeBox.replaceChildren(...view.runs.map(run => {
    const steps = view.stepsByRun[run.runId] ?? [];
    return el('div', { className: `tree-node${run.parentRunId ? ' is-child' : ''}` }, [
      el('div', { className: 'run-card-top' }, [
        el('strong', { text: `${run.parentRunId ? '↳ ' : ''}${run.context?.title ?? run.flowType} (${run.runId.slice(0, 8)})` }),
        el('span', { className: statusPillClass(run.status), text: statusLabel(run.status) }),
      ]),
      run.flowType === 'single-pr-delivery' && run.context?.reviewProtocolFailures != null
        ? el('div', {className:'board-subtitle', text:
          `有效审查 ${run.context.reviewRounds ?? 0} 轮 · 协议故障 ${run.context.reviewProtocolFailures} 次 · 人工退回 ${run.context.reviewHumanRejections ?? 0} 次`}) : null,
      el('div', { className: 'step-pills' }, steps.map(s => {
        if (s.stageGroup === 'review' && run.context?.reviewPaused) {
          return el('span', { className: 'pill pill-warn', text: s.label + ' · 等待启用派审' });
        }
        if (s.stageGroup === 'review' && s.status === 'completed' && run.context?.requireReview != null) {
          const status = reviews.get(run.runId)?.assessment.status ?? 'pending';
          return el('span', { className: statusPillClass(status), text: s.label + ' · ' + resultLabels[status] });
        }
        return el('span', { className: statusPillClass(s.status), text: `${s.label} · ${statusLabel(s.status)}` });
      })),
    ]);
  }));

  const openWaits = Object.values(view.waitsByRun ?? {}).flat().filter(w => w.status === 'open' && ['approval', 'review_risk', 'review_protocol_error', 'user_input'].includes(w.kind));
  $('#detail-waits').replaceChildren(...(openWaits.length ? openWaits.map(w => renderWaitCard(w, reviews.get(w.runId), view.runs.find(r => r.runId === w.runId))) : [el('div', { className: 'board-subtitle', text: '当前无待人工裁决项' })]));
  const cards = [...reviews.values(), ...visibleArtifacts.filter(a => reviews.get(a.runId) !== a)];
  $('#detail-artifacts').replaceChildren(...(cards.length
    ? cards.map(a => renderArtifactCard(a, reviews.get(a.runId), contexts.get(a.runId)?.requireReview != null))
    : [el('div', { className: 'board-subtitle', text: '暂无产物记录' })]));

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

  const faults = new Set((data.openWaits ?? []).filter(w => w.kind === 'review_protocol_error' && w.status === 'open').map(w => w.runId));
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
      el('div', { className: 'board-subtitle', text: `${run.repository} · ${run.flowType} · ${faults.has(run.runId) ? '审查协议故障' : run.context?.reviewPaused ? '独立审查暂停，等待启用派审' : run.currentStep ?? '-'}` }),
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
