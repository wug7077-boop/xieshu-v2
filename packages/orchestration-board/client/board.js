const $ = sel => document.querySelector(sel);

// Deep links are selectors. Only explicit, confirmed decisions can write.
const linked = /^#run=([\w-]{1,128})(?:&wait=([\w-]{1,128}))?$/.exec(globalThis.location?.hash ?? '');
const linkedRun = linked?.[1];
let selectedRunId = linkedRun ?? null;
let selectedWaitId = linked?.[2];
let locateDetail = !!linked;
let selection = 0;
const workspace = globalThis.workbench;
const project = workspace?.selected();
let boardMode = false;
let visibleRuns = [];
let waiting = new Map();
let revision = 0;
const sectionTabs = {
  summary: ['decisions', 'result', 'agreement'],
  criteria: ['agreement', 'evidence'],
  delivery: ['receipts'],
  activity: ['activity'],
};
function setTab(tab) {
  for (const id of new Set(Object.values(sectionTabs).flat())) $('#' + id).hidden = !sectionTabs[tab].includes(id);
  for (const key of Object.keys(sectionTabs)) $('#tab-' + key).setAttribute('aria-pressed', String(key === tab));
}
for (const tab of Object.keys(sectionTabs)) $('#tab-' + tab).addEventListener('click', () => setTab(tab));
function message(text) {
  const node = $('#board-message');
  if (node) { node.hidden = !text; node.textContent = text; }
}
function fail(error) { message('读取失败 · ' + error.message); }
function selectUrl(id) {
  const path = workspace?.href('orchestration',project) || globalThis.location?.pathname;
  if (path) globalThis.history?.replaceState(null,'', path + (id ? '#run=' + encodeURIComponent(id) : ''));
}
function choose(run) {
  selectedWaitId = null;
  locateDetail = true;
  selectUrl(run.runId);
  if (selectedRunId !== run.runId) {
    $('#decision-receipts').textContent = '';
    $('#diagnostics').open = false;
    $('#detail-view').hidden = true;
    $('#detail-empty').textContent = '正在读取任务…';
    $('#detail-empty').hidden = false;
  }
  setTab('summary');
  selectedRunId = run.runId;
  renderList();
  return loadDetail(run.runId).catch(fail);
}
function titleOf(run) {
  return run.context?.title || run.context?.topic || run.externalRef ||
    ({'deploy-verify':'发布与环境验收', 'parent-multi-agent':'协作任务'})[run.flowType] || run.flowType;
}
function waitLabel(wait) {
  const binding = wait.binding ?? {};
  if (wait.kind === 'user_input') {
    return ({counterexample:'重审前提', handoff:'执行交接', revision:'工单重审', blocked:'执行阻塞'})[wait.card?.blockerType] ||
      (wait.stepId === 'coding' ? '执行阻塞' : '需要确认');
  }
  if (wait.kind === 'review_protocol_error') return '审查协议故障';
  if (wait.kind === 'review_risk') return '审查风险';
  if (binding.pr != null) return '批准合并';
  if (binding.environment) return '批准发布';
  if (binding.topic) return '调查审批';
  return '待批准';
}
function activityOf(run) {
  const wait = waiting.get(run.runId);
  if (wait) return waitLabel(wait);
  if (run.context?.codingDecision?.action === 'handoff') {
    return run.context.codingDecision.awaitingReceipt ? '核对交接回执，原锁保留' : '核对执行交接';
  }
  if (run.context?.supersededBy) return '已由新版接续';
  if (run.context?.reviewPaused) return '独立审查暂停，等待启用派审';
  const step = ({opening:'准备执行',coding:'AI 正在实施',reviewing:'独立审查中',publishing:'核对并发布 PR',
    checking_ci:'等待首轮 CI',rechecking:'批准后重测',merging:'核对合并回执'})[run.currentStep];
  if (run.status === 'running') return step ?? '执行中';
  return statusLabel(run.status);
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
      el('strong',{text:titleOf(run)}),
      el('p',{text:run.repository + ' · ' + activityOf(run)}),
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
  if (!res.ok) throw Object.assign(new Error(data.error ?? `HTTP ${res.status}`), {status:res.status});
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
    ['会话', binding.sessionId], ['原工单版本', binding.revision], ['新工单版本', binding.nextRevision],
    ['新版定稿决定', binding.approvalId], ['调查主题', binding.topic], ['草稿版本', binding.draftVersion], ['范围摘要', binding.scopeDigest],
  ].filter(([, value]) => value != null).map(([label, value]) => label + ' ' + value);
}


function renderWaitCard(wait, review, run) {
  const card = wait.card ?? { title: `${wait.kind} (${wait.stepId})`, summary: '', actions: wait.kind === 'approval' ? [{ id: 'approve', label: '批准', style: 'primary' }] : [] };
  const protocol = wait.kind === 'review_protocol_error';
  const candidate = protocol || wait.kind === 'review_risk' || wait.kind === 'approval' && wait.binding?.pr != null;
  if ((protocol && (run.flowType !== 'single-pr-delivery' || wait.runId !== run.runId ||
      wait.stepId !== 'reviewing' || run.currentStep !== 'reviewing' || !wait.binding?.repository)) ||
      (wait.binding?.repository && !sameRepo(run.repository,wait.binding.repository)) ||
      (run.flowType === 'single-pr-delivery' && candidate &&
      (!isSha(wait.binding?.sha) || wait.binding.sha !== run.context?.sha ||
      (wait.binding.pr != null && wait.binding.pr !== run.context?.pr)))) {
    return note('待办与当前仓库、PR 或候选不一致，无法办理。请重新核对绑定。');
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
    reviewNote = el('div', { className: 'review-note', text: protocolDetails(wait.binding) });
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
      el('span', { className: 'pill pill-warn', text: waitLabel(wait) }),
    ]),
    card.summary && !(wait.binding?.pr && review?.assessment.status !== 'pass' && /审查通过|通过审查/.test(card.summary))
      ? el('div', { className: 'board-subtitle', text: card.summary }) : null,
    ...decisionDetails(wait, run),
    el('details', {}, [el('summary', {text:'核对决定对象'}),
      ...decisionTarget(wait).map(text => el('div', {className:'wait-binding', text}))]),
    reviewNote,
    pendingDecision(wait.waitId) ? pendingCard(wait) : buttons.length ? el('div', { className: 'action-row' }, buttons) : el('p', {text:'缺少可办理的裁决动作，请核对原任务。'}),
  ]);
}

function decisionDetails(wait, run) {
  const card = wait.card ?? {};
  const items = [];
  if (card.counterexample) {
    items.push(el('div', {className:'facts'}, [['原假设','assumption'],['反例证据','evidence'],['影响','impact'],['建议','proposal']]
      .map(([title,key]) => fact(title, card.counterexample[key]))));
  }
  if (card.blockerType === 'revision' && run?.context?.issue) {
    const link = workspace?.href('issues', run.repository, {issue:run.context.issue});
    if (link) items.push(el('a', {href:link, text:'前往工单定稿', className:'btn sm'}));
  }
  if (card.blockerType === 'handoff') items.push(el('p', {className:'board-subtitle',
    text:'交接前必须核实原会话已退出，工作树没有其他写入者。'}));
  if (wait.kind === 'review_protocol_error' || (wait.binding?.pr && wait.binding?.sha)) {
    items.push(el('p', {className:'board-subtitle',text:'候选 SHA ' + wait.binding.sha}));
  }
  return items;
}

const actionHints = {
  revise:'交回工单重审。请在原工单修改并定稿。当前执行保留原约定，新版开工需另行授权。',
  supplement:'按原版约定补查，不更改任务范围。',
  handoff:'请先在 Orca 核实原会话退出。系统核对写入权后才能切换执行者。',
  verify_revision:'核对新定稿的工单版本，暂不启动新版执行。',
  continue_revision:'授权以新定稿接续任务。原执行结束，旧候选与审批不能放行新版。',
  accept:'接受风险将保留原审查问题，合并仍需单独批准。',
};

function confirmAction(wait, action) {
  const dialog = $('#action-dialog');
  const title = wait.card?.title || waitLabel(wait);
  const help = wait.kind === 'review_protocol_error' && action.id === 'retry'
    ? '请先排查审查回执故障。确认后将对同一候选重新派审，仍须取得有效审查结论。'
    : actionHints[action.id] || (action.id === 'approve' && wait.binding?.pr
    ? '仅批准当前仓库、PR 和完整候选 SHA。批准后将在最新主线上重测。' : '');
  const facts = [title, ...decisionTarget(wait)].join('\n');
  const handoff = action.id === 'handoff';
  const required = action.id === 'supplement' || (wait.kind === 'review_risk' && action.id === 'accept');
  const ask = required || (action.id === 'reject' && (wait.binding?.pr || wait.kind === 'review_risk'));
  const label = action.id === 'supplement' ? '补查说明' : required ? '接受风险的理由' : '返修意见（选填）';
  if (!dialog?.showModal) {
    const reason = ask ? globalThis.prompt?.(label)?.trim() : '';
    if (handoff || (required && !reason) || !confirm([facts,help,'确认' + action.label + '？'].join('\n'))) return;
    return reason ? {reason} : {};
  }
  $('#action-title').textContent = action.label;
  $('#action-target').textContent = facts;
  $('#action-help').textContent = help;
  $('#agent-field').hidden = !handoff;
  const agent = $('#target-agent');
  agent.disabled = !handoff;
  agent.value = handoff ? wait.card?.suggestedAgent ?? '' : '';
  $('#reason-field').hidden = !ask;
  $('#reason-label').textContent = label;
  const reason = $('#action-reason');
  reason.value = '';
  reason.disabled = !ask;
  reason.required = required;
  reason.oninput = () => reason.setCustomValidity(required && !reason.value.trim() ? '请填写说明' : '');
  reason.oninput();
  $('#action-confirm').textContent = '确认' + action.label;
  $('#action-dismiss').onclick = () => dialog.close('dismiss');
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => {
    if (dialog.returnValue !== 'confirmed') return resolve();
    resolve({...(handoff && {targetAgent:agent.value}), ...(ask && reason.value.trim() && {reason:reason.value.trim()})});
  }, {once:true}));
}

// Preserve the operation identity across navigation. Never replay an uncertain POST.
const pending = new Map();
const sending = new Set();
function pendingDecision(id) {
  try { return pending.get(id) ?? globalThis.sessionStorage?.getItem('wait:' + id); }
  catch { return pending.get(id); }
}
function remember(id, decisionId) {
  if (decisionId) pending.set(id, decisionId);
  else pending.delete(id);
  try {
    if (decisionId) globalThis.sessionStorage?.setItem('wait:' + id,decisionId);
    else globalThis.sessionStorage?.removeItem('wait:' + id);
  } catch { /* In-memory tracking is retained when storage is unavailable. */ }
}
function pendingCard(wait) {
  const key = pendingDecision(wait.waitId);
  return el('div',{className:'action-row'},[
    el('span',{text:'正在核对决定 ' + key}),
    !sending.has(wait.waitId) ? el('button',{type:'button',className:'btn',text:'核对回执',
      onClick:() => refreshAll(wait.waitId).catch(fail)}) : null,
  ]);
}

async function resolveWaitAction(wait, action) {
  const {waitId, binding = {}} = wait;
  if (pendingDecision(waitId)) return;
  const fields = await confirmAction(wait,action);
  if (!fields || pendingDecision(waitId)) return;
  const decisionId = globalThis.crypto?.randomUUID?.() ?? action.id + '-' + Date.now();
  const payload = {action:action.id, decisionId, ...fields};
  for (const key of ['repository','pr','sha','topic','draftVersion','scopeDigest','environment']) {
    if (binding[key] != null) payload[key] = binding[key];
  }
  if (wait.kind === 'user_input' && wait.stepId === 'coding') {
    for (const key of ['runId','sessionId','revision','nextRevision','approvalId']) {
      if (binding[key] != null) payload[key] = binding[key];
    }
  }
  remember(waitId,decisionId);
  sending.add(waitId);
  let refusal;
  try {
    await apiFetch('waits/' + encodeURIComponent(waitId) + '/resolve', {method:'POST',body:JSON.stringify(payload)});
  } catch (error) {
    if (error.status >= 400 && error.status < 500) {
      remember(waitId,null);
      refusal = error;
    }
  } finally { sending.delete(waitId); }
  await refreshAll();
  if (refusal) throw refusal;
}
function fact(label, content) {
  return el('div', {}, [el('small', {text:label}),
    typeof content === 'object' && content !== null ? content : el('div', {text:content || '待核实'})]);
}
const note = text => el('p', {className:'board-subtitle',text});
const sameRepo = (a,b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
function pageLink(page, run, label, params) {
  const href = workspace?.href(page,run.repository,params);
  return href ? el('a',{href,text:label,className:'btn sm'}) : null;
}

// Read only the approved version. Never substitute a changed or live issue
// for the contract fixed at intake. Cache per selected execution, not per issue.
let approved;
function agreementOf(run) {
  const {issue, delivery} = run.context ?? {};
  const revision = delivery?.agreement?.revision;
  if (!revision || !Number.isSafeInteger(issue) || !workspace?.has?.('issues')) return;
  const key = [run.repository,issue,run.runId,revision].join(':');
  if (approved?.key !== key) {
    const entry = {key, status:'正在核对定稿…'};
    approved = entry;
    fetch('/xieshu/projects/api/projects', {method:'POST', headers:{'content-type':'application/json'},
      body:JSON.stringify({action:'issue-readback',repository:run.repository,issue})})
      .then(response => { if (!response.ok) throw Error(); return response.json(); })
      .then(result => {
        if (!result) entry.status = '本机没有定稿回执。';
        else if (!sameRepo(result.repository,run.repository) || result.issue !== issue ||
            result.revision !== revision || result.card?.revision !== revision) {
          entry.status = '当前定稿与本次开工依据不一致。请在工单页核对版本差异。';
        } else entry.card = result.card;
      })
      .catch(() => { entry.status = '无法读取定稿，请刷新重试。'; })
      .finally(() => { if (approved === entry && selectedRunId === run.runId) entry.repaint?.(); });
  }
  return approved;
}

function renderAgreement(run, review) {
  const ctx = run.context ?? {};
  const agreement = ctx.delivery?.agreement;
  const approval = agreementOf(run);
  if (approval) approval.repaint = () => renderAgreement(run,review);
  const card = approval?.card;
  const rows = [];
  if (agreement?.revision) rows.push(fact('开工版本', el('code',{text:agreement.revision})));
  if (card) {
    if (card.title) $('#detail-title').textContent = card.title;
    rows.push(fact('目标',card.goal),fact('边界',card.scope));
    if (card.excluded) rows.push(fact('排除项',card.excluded));
  } else if (ctx.specSummary || ctx.investigationScope?.objective) {
    rows.push(fact('目标',ctx.specSummary || ctx.investigationScope.objective));
  } else if (ctx.targetSha) {
    rows.push(fact('发布目标',ctx.targetSha),fact('目标环境',[ctx.stagingEnv,ctx.prodEnv].filter(Boolean).join('、')));
  } else rows.push(note(approval?.status ?? (agreement ? '当前工作台未装配工单管理，仅显示开工版本与验收项编号。' : '暂无可核实的任务约定。')));
  const checks = review?.assessment.rows ?? [];
  for (const id of agreement?.criteria ?? []) {
    const check = checks.find(c => c.criterion === id);
    const text = card?.acceptanceItems?.[id] || (!Object.keys(card?.acceptanceItems ?? {}).length && card?.acceptance);
    const status = check?.result || 'pending';
    rows.push(fact(id,el('div',{},[
      el('span',{className:statusPillClass(status),text:resultLabels[status]}),
      text ? el('span',{text}) : null,
      check ? el('div',{className:'review-evidence',text:check.evidence}) : null,
    ])));
  }
  $('#detail-agreement').replaceChildren(...rows);
}

function evidenceSummary(run, view, review) {
  const ctx = run.context ?? {};
  const steps = view.stepsByRun?.[run.runId] ?? [];
  const records = (view.artifacts ?? []).filter(a => a.runId === run.runId);
  const facts = [];
  const delivery = [];
  const valid = isSha(ctx.sha);
  const check = id => {
    const step = steps.find(s => s.stepId === id);
    const proof = step?.output?.checks?.verification;
    const matches = proof && proof.headSha === ctx.sha && sameRepo(proof.repository,run.repository) && proof.pr === ctx.pr &&
      Number.isSafeInteger(proof.runId) && proof.runId > 0 && Number.isSafeInteger(proof.attempt) && proof.attempt > 0;
    if (valid && matches && step.status === 'completed' && step.output.verdict === 'passed') {
      return ['通过', '运行 ' + proof.runId, '第 ' + proof.attempt + ' 轮'].join(' · ');
    }
    return step?.status === 'completed' ? '待核实本版回执' : statusLabel(step?.status) || '暂无回执';
  };
  if (run.flowType === 'single-pr-delivery' || valid) {
    facts.push(fact('候选提交',valid ? el('code',{text:ctx.sha}) : '等待提交'));
    const reviewState = ctx.reviewPaused ? '暂停派审' : reviewLabels[review?.assessment.status ?? 'pending'];
    const counts = [[ctx.reviewRounds, '有效审查', '轮'], [ctx.reviewProtocolFailures, '协议故障', '次'],
      [ctx.reviewHumanRejections, '人工退回', '次']].filter(([count]) => Number.isSafeInteger(count))
      .map(([count,label,unit]) => [label,count,unit].join(' '));
    facts.push(fact('独立审查', [reviewState,...counts].join(' · ')));
    const published = valid && records.some(({kind,payload:p}) => kind === 'pr' && sameRepo(p.repository,run.repository) && p.pr === ctx.pr && p.sha === ctx.sha);
    const merge = valid && records.findLast(({name,payload:p}) => name === 'merge_receipt' &&
      sameRepo(p.repository,run.repository) && p.pr === ctx.pr && p.sha === ctx.sha && isSha(p.mergeSha) && p.mergeSha === ctx.mergeSha);
    if (published) {
      const link = /^[\w.-]+\/[\w.-]+$/.test(run.repository) && Number.isSafeInteger(ctx.pr)
        ? el('a',{text:'PR #' + ctx.pr + ' · 查看差异 ↗',href:'https://github.com/' + run.repository + '/pull/' + ctx.pr + '/files',
          target:'_blank',rel:'noopener noreferrer'}) : 'PR #' + ctx.pr;
      facts.push(fact('当前变更',link),fact('首轮 CI',check('checking_ci')));
    }
    const approved = valid && ctx.approval?.action === 'approve' && ctx.approval.sha === ctx.sha &&
      sameRepo(ctx.approval.repository,run.repository) && ctx.approval.pr === ctx.pr && ctx.approval.decisionId;
    delivery.push(fact('候选提交',valid ? ctx.sha : '暂无候选'),fact('首轮 CI',check('checking_ci')),
      fact('合并批准',approved ? '已批准 · ' + approved : '暂无匹配本版的批准'),fact('批准后重测',check('rechecking')),
      fact('主线合入',merge ? '已合入 · ' + merge.payload.mergeSha : '暂无匹配本版的合入回执'),
      fact('部署与生效','本次 PR 交付不包含环境验收，请核对对应的发布记录。'));
    if (merge) facts.push(fact('主线合入','已合入 · ' + merge.payload.mergeSha));
  }
  if (run.flowType === 'deploy-verify') {
    for (const [stage,env] of [['staging',ctx.stagingEnv],['prod',ctx.prodEnv]]) {
      if (!env) continue;
      const receipt = records.findLast(a => a.kind === 'deploy' && a.payload.environment === env)?.payload;
      const verified = steps.find(s => s.stepId === 'verify_' + stage);
      const current = isSha(ctx.targetSha) && receipt?.targetSha === ctx.targetSha && receipt.status === 'deployed';
      const deployed = current ? '已部署' : receipt?.status === 'rolled-back' ? '已回滚' : '待核对部署';
      const health = current && verified?.status === 'completed' && verified.output?.environment === env ? '健康验收通过' : '暂无本版健康验收回执';
      facts.push(fact(env, deployed + ' · ' + health));
      delivery.push(fact(env, [deployed,receipt?.targetSha,health].filter(Boolean).join(' · ')));
    }
  }
  for (const [key,label] of [['supersedes','原任务'],['supersededBy','新版任务']]) {
    const id = ctx[key];
    if (id) {
      const href = workspace?.href('orchestration',run.repository) || globalThis.location?.pathname;
      facts.unshift(fact(label, href ? el('a',{text:'查看' + label + ' ↗',href:href + '#run=' + encodeURIComponent(id)}) : id));
    }
  }
  if (!facts.length) {
    const latest = view.events?.findLast(e => e.runId === run.runId);
    facts.push(fact('进展', latest?.summary ?? activityOf(run)));
  }
  $('#detail-outcome').replaceChildren(...facts);
  $('#detail-delivery').replaceChildren(...(delivery.length ? delivery : [note('本次任务暂无交付回执。')]));
}

const human = w => ['approval','review_risk','review_protocol_error','user_input'].includes(w.kind);
function renderDecisions(view,run,reviews,lookup) {
  const waits = Object.values(view.waitsByRun ?? {}).flat().filter(human);
  const active = waits.filter(w => w.status === 'open' && (!run.parentRunId || w.runId === run.runId));
  const entries = selectedWaitId ? active.filter(w => w.waitId === selectedWaitId && w.runId === run.runId) : active;
  const receipt = $('#decision-receipts');
  for (const wait of waits) {
    const key = pendingDecision(wait.waitId);
    if (!key || sending.has(wait.waitId)) continue;
    if (wait.status !== 'open' || lookup === wait.waitId) {
      receipt.textContent = wait.status === 'open' ? '已回读，原事项仍待处理，请核对后重新确认。' :
        wait.resolution?.decisionId === key ? '已核实决定回执 · ' + key : '原事项已由其他操作处理或失效，请核对决定记录。';
      remember(wait.waitId,null);
    }
  }
  if (selectedWaitId && !entries.length) {
    $('#detail-waits').replaceChildren(note('这条待办已处理、已失效或不属于当前任务。'),
      el('button',{type:'button',className:'btn',text:'查看当前任务',onClick:()=>choose(run)}));
  } else {
    $('#detail-waits').replaceChildren(...(entries.length ? entries.map(w =>
      renderWaitCard(w,reviews.get(w.runId),view.runs.find(item => item.runId === w.runId) ?? run)) : [note('当前没有需要你决定的事项。')]));
  }
  const history = waits.filter(w => w.status === 'resolved' && w.runId === run.runId).reverse().map(w => {
    const action = w.card?.actions?.find(a => a.id === w.resolution?.action)?.label || w.resolution?.action;
    return fact(waitLabel(w),[action,w.resolution?.reason,w.resolvedBy,w.resolvedAt,w.binding?.sha,w.resolution?.decisionId].filter(Boolean).join(' · '));
  });
  $('#detail-history').replaceChildren(...(history.length ? history : [note('暂无人工决定记录。')]));
}

function renderLinks(run) {
  const ctx = run.context ?? {};
  const replace = (id, ...links) => $(id).replaceChildren(...links.filter(Boolean));
  replace('#related',pageLink('projects', run,'项目概览'),pageLink('worktrees', run,'工作树'));
  if (workspace?.has?.('quality')) {
    const q = new URLSearchParams({
      repo: run.repository,
      view: 'developing',
      workTask: run.runId,
      ...(run.context?.issue ? {ticket: String(run.context.issue)} : {}),
    });
    $("#related").append(el('a', {href: '/xieshu/quality/#' + q, text: '测试中心', className: 'btn sm'}));
  }
  replace('#issue-link',ctx.issue && pageLink('issues', run,'核对工单',{issue:ctx.issue}));
  replace('#delivery-link',ctx.delivery?.workflowId &&
    pageLink('deliveries',run,'交付时间线',{delivery:run.runId,runId:run.runId}));
  replace('#conversation-link',run.threadId ? pageLink('communication',run,'打开任务对话',{thread:run.threadId})
    : note('本次执行未绑定对话'));
}

let lastPaint;
async function loadDetail(runId, lookup) {
  const request = ++selection;
  const view = await apiFetch('runs/' + encodeURIComponent(runId));
  if (selectedRunId !== runId || request !== selection) return;
  if (project && view.runs.some(run => !sameRepo(run.repository,project))) throw Error('指定任务不属于当前项目。');
  const root = view.runs.find(r => r.runId === runId);
  if (!root) throw Error('未找到对应任务。');
  const waits = Object.values(view.waitsByRun ?? {}).flat();
  // Do not steal focus, close expanded evidence, or interrupt a decision on polls.
  const identity = JSON.stringify([selectedWaitId,view,waits.map(w => pendingDecision(w.waitId)),[...sending]]);
  if (lastPaint === identity && !lookup && !locateDetail && !$('#detail-view').hidden) return;
  lastPaint = identity;
  $('#detail-empty').hidden = true;
  $('#detail-view').hidden = false;
  $('#detail-title').textContent = titleOf(root);
  $('#detail-meta').textContent = '运行号 ' + root.runId + ' · ' + root.flowType + ' · ' + statusLabel(root.status);
  $('#detail-repository').textContent = [root.repository,root.context?.issue && '工单 #' + root.context.issue].filter(Boolean).join(' / ');
  $('#detail-state').className = statusPillClass(root.status);
  $('#detail-state').textContent = activityOf(root);
  renderLinks(root);
  const cancelBtn = $('#cancel-run-btn');
  cancelBtn.hidden = !['queued', 'running', 'waiting'].includes(root.status) || !!selectedWaitId;
  cancelBtn.onclick = () => {
    if (!confirm('取消 ' + root.repository + ' 的任务 ' + root.runId + ' 及全部子任务？')) return;
    apiFetch('runs/' + encodeURIComponent(root.runId) + '/cancel', { method: 'POST', body: JSON.stringify({ reason: 'board-cancel' }) })
      .then(() => refreshAll())
      .catch(err => window.alert(err.message));
  };
  const contexts = new Map(view.runs.map(run => [run.runId, run.context]));
  const visibleArtifacts = (view.artifacts ?? []).filter(a => a.kind !== 'decision_card')
    .map(a => {
      if (a.kind !== 'review') return a;
      const ctx = contexts.get(a.runId);
      const criteria = ctx?.delivery?.agreement?.criteria;
      const payload = ctx?.sha === a.payload.sha && criteria?.length ? {...a.payload,
        expectedCriteria:[...new Set([...criteria,...(Array.isArray(a.payload.expectedCriteria) ? a.payload.expectedCriteria : [])])]} : a.payload;
      return {...a,assessment:reviewResult(payload)};
    });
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

  renderDecisions(view,root,reviews,lookup);
  evidenceSummary(root,view,reviews.get(root.runId));
  renderAgreement(root,reviews.get(root.runId));
  const cards = [...reviews.values(), ...visibleArtifacts.filter(a => reviews.get(a.runId) !== a)];
  $('#detail-artifacts').replaceChildren(...(cards.length
    ? cards.map(a => renderArtifactCard(a, reviews.get(a.runId), contexts.get(a.runId)?.requireReview != null))
    : [note('暂无本次任务的验收证据。')]));
  $('#lock-strip').replaceChildren(...(view.locks ?? []).map(lock =>
    el('span',{className:'pill pill-lock',text:lock.resourceKey})));
  const events = (view.events ?? []).slice(-30).reverse();
  $('#detail-events').replaceChildren(...events.map(ev =>
    el('li',{},[el('small',{text:[ev.createdAt && new Date(ev.createdAt).toLocaleString(),'#' + ev.eventSeq].filter(Boolean).join(' · ')}),
      el('div',{text:ev.summary || ev.eventType})])));
  if (locateDetail) {
    $('.board-page').setAttribute('data-focus','task');
    if (globalThis.matchMedia?.('(max-width:960px)').matches) globalThis.scrollTo?.(0,0);
  }
  locateDetail = false;
}

function renderList() {
  const term = ($('#task-search').value || '').trim().toLowerCase();
  const runs = visibleRuns.filter(r => !term || [titleOf(r),r.repository,r.runId,r.context?.issue && '#' + r.context.issue]
    .some(field => field && String(field).toLowerCase().includes(term)));
  renderColumns(runs);
  $('#task-count').textContent = String(runs.length);
  const list = $('#run-list');
  if (!runs.length) {
    list.replaceChildren(el('div', {className:'empty-state',text:term ? '没有匹配的任务' : '暂无任务'}));
    return;
  }
  list.replaceChildren(...runs.map(run => el('button', {
    type:'button',className:'run-card' + (run.runId === selectedRunId ? ' selected' : ''),
    'aria-pressed':String(run.runId === selectedRunId),onClick:()=>choose(run),
  },[
    el('div',{className:'run-card-top'},[
      el('span',{className:statusPillClass(run.status),text:activityOf(run)}),
      run.context?.issue ? el('small',{text:'#' + run.context.issue}) : null,
    ]),
    el('strong',{text:titleOf(run)}),
    el('div',{className:'board-subtitle',text:run.repository}),
  ])));
}

async function refreshAll(lookup) {
  const filter = $('#status-filter').value;
  const query = filter ? '?rootOnly=1&status=' + encodeURIComponent(filter) : '?rootOnly=1';
  const version = ++revision;
  const data = await apiFetch('runs' + query + (project ? '&repository=' + encodeURIComponent(project.toLowerCase()) : ''));
  if (version !== revision) return;
  message(data.runs?.length >= 100 ? '仅显示最近 100 个主任务。' : '');
  waiting = new Map((data.openWaits ?? []).filter(human).map(w => [w.runId,w]));
  const runs = (data.runs ?? []).filter(run => !project || sameRepo(run.repository,project));
  visibleRuns = runs;
  $('#agent-meter').textContent = '全局执行者 ' + (data.stats?.activeAgents ?? 0) + '/' + (data.stats?.maxConcurrentAgents ?? 4);
  if (selectedRunId && filter && !runs.some(run => run.runId === selectedRunId)) {
    selectedRunId = null;
    selectedWaitId = null;
    $('#detail-view').hidden = true;
    $('#detail-empty').hidden = false;
    $('#detail-empty').textContent = '选择任务，查看约定、待处理事项与交付结果。';
    selectUrl(null);
  }
  if (!selectedRunId && !globalThis.location?.hash && !filter && globalThis.matchMedia?.('(min-width:961px)').matches) {
    selectedRunId = runs[0]?.runId;
  }
  renderList();
  if (selectedRunId) {
    const target = selectedRunId;
    try { await loadDetail(target,lookup); }
    catch (error) {
      if (selectedRunId !== target) return;
      $('#detail-view').hidden = true;
      $('#detail-empty').hidden = false;
      $('#detail-empty').textContent = '无法读取指定任务，请核对运行号、工作台授权和守护进程。';
      $('.board-page').setAttribute('data-focus','list');
      message($('#detail-empty').textContent);
      if (target !== linkedRun) throw error;
    }
  }
}

if ($('#toggle-mode')) $('#toggle-mode').addEventListener('click', () => {
  boardMode = !boardMode;
  $('#toggle-mode').textContent = boardMode ? '列表视图' : '看板视图';
  $('#kanban').hidden = !boardMode;
  $('#task-list').hidden = boardMode;
  $('.board-layout').classList.toggle('expanded',boardMode);
  renderList();
});
$('#refresh-btn').addEventListener('click', () => { approved = null; lastPaint = null; refreshAll().catch(fail); });
$('#status-filter').addEventListener('change', () => refreshAll().catch(fail));
$('#back-to-list').addEventListener('click', () => {
  $('.board-page').setAttribute('data-focus','list');
  locateDetail = false;
  selectedWaitId = null;
  selectUrl(null);
  globalThis.scrollTo?.(0,0);
});
$('#task-search').addEventListener('input', renderList);
refreshAll().catch(fail);
setInterval(() => { if (!document.hidden && !$('#action-dialog').open && !sending.size) refreshAll().catch(fail); }, 5_000);
