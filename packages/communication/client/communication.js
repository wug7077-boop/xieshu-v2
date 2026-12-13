const byId = id => document.getElementById(id);
const repositoryPicker = byId('repository-select');
const refreshButton = byId('refresh');
const channelPill = byId('channel-pill');
const channelNotice = byId('channel-notice');
const feedback = byId('feedback');
const list = byId('thread-list');
const threadEmpty = byId('thread-empty');
const section = byId('thread');
const timeline = byId('timeline');
const messageText = byId('message-text');
const sendButton = byId('send');
const cancelProposal = byId('cancel-proposal');
const params = new URLSearchParams(location.search);
const stages = {open: '待答复', saved: '答复已保存', read: '任务主 Agent 已读', result: '已回传结果', closed: '已关闭'};
const reasons = {withdrawn: '任务主 Agent 撤回了请求', replaced: '请求已被新请求替换', 'target-invalid': '请求固定的正式记录已失效'};
const referenceStates = {current: '当前生效', superseded: '已被取代', missing: '记录已不存在'};
const referenceKinds = {'investigation-decision': '调查决定', 'issue-approval': '工单定稿'};
const investigationStates = {pending: '待批准', approved: '已批准', stale: '已失效'};
const dispatchStates = {delivered: '已派发', 'awaiting-session': '等待绑定会话', 'pending-reconciliation': '派发待核对'};
// 宿主装配 investigations 后，卡片从工作台导航识别「调查详情」入口。
const detailsPage = document.querySelector('a[href="/xieshu/investigations/"]')
  ? '/xieshu/investigations/' : '';
const workerStates = {checkpoint: '阶段进展', needs_input: '待输入', stuck: '受阻', done: 'Worker 已交卷'};
const noticeLabels = {'user-decision': '需要用户决定', 'commitment-at-risk': '原交付承诺受影响', 'issue-ready': '整单可交付'};
const driveLabels = {RUNNABLE: '推进中', WAITING_EXTERNAL: '等待外部', WAITING_HUMAN: '待用户交接', TERMINAL: '已结束'};
const deliveryWaitLabels = {'merge-approval': '待合并批准', 'review-risk-decision': '待审查裁决'};
const stopReasons = {'block-limit': '连续阻断达到上限', 'native-exit': '主会话退出', interrupted: '原生回合中断', 'api-error': '原生 API 调用失败'};
let service;
let threads = [];
let view;
let repository = '';
let threadId = params.get('thread') ?? '';
let loading = 0;
let rendered = '';
let renderedDrive = '';
// 带 #event-N 打开时定位一次原审批事件；之后的刷新重建时间线不再抢回滚动位置。
let anchor = /^#event-(\d+)$/.exec(location.hash ?? '')?.[1];
// 回执不明的提交保留原操作键：同一内容再次提交仍用这个键，控制端不会重复记录。
let attempt;
let proposal;
let sendingMessage = false;
const drafts = new Map();
// 批准沿决定 ID 提交：提交期间同一决定的再次点击不重复发送，回执不明时再点仍回到同一决定。
const approving = new Set();

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showFeedback(message = '', status) {
  feedback.textContent = message;
  feedback.hidden = !message;
  feedback.className = 'feedback' + (status ? ' is-' + status : '');
}

const subjectOf = thread => thread.issue === null ? thread.repository + ' 任务 ' + thread.task : thread.repository + '#' + thread.issue;
const readOnly = thread => thread?.capabilities?.includes('read-only-workspace');
const mergeReceipt = thread => thread?.capabilities?.includes('pr-merge') === false ? null : thread?.mergedDelivery;
const canWrite = () => Boolean(service && view && view.thread.threadId === threadId &&
  !mergeReceipt(view.thread) && !view.thread.releasedAt);
const deliveryWaitLabel = drive => drive?.state === 'WAITING_HUMAN' && Object.hasOwn(deliveryWaitLabels, drive.waiting?.kind)
  ? deliveryWaitLabels[drive.waiting.kind] : '';
const timeOf = value => new Date(value).toLocaleString('zh-CN', {hour12: false});

function whoOf(actor) {
  if (actor.role === 'source') return '登记来源 · ' + actor.principal;
  if (actor.role === 'agent') return '任务主 Agent';
  if (actor.role === 'worker') return 'Worker 进展';
  return actor.role === 'control' ? '控制端' : actor.entry === 'workbench' ? '用户 · 工作台' : '用户 · 主会话';
}

// 旧事件可能由另一端补录，actor 仅标识实际记录人。
function approvedBy({investigationApproval: {source}, actor}) {
  if (source?.type === 'operator-main-agent') return '用户 · 主会话';
  if (source?.type === 'operator-workbench') return '用户 · 工作台';
  return source?.principal || source?.type || whoOf(actor);
}

const answerText = answer => answer.type === 'choice' ? '选择「' + answer.option + '」' : answer.text;

async function checked(response) {
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || '任务对话暂不可用'), {status: response.status, code: result.code});
  return result;
}

const readApi = async pathname => checked(await fetch('api/' + pathname));

// 同一内容在回执不明后重试时沿用原操作键；控制端给出定论（受理或拒绝）后这次提交就此结束。
async function writeApi(pathname, method, content) {
  const fingerprint = JSON.stringify(content);
  if (attempt?.pathname !== pathname || attempt.fingerprint !== fingerprint) {
    attempt = {pathname, fingerprint, operationKey: crypto.randomUUID()};
  }
  try {
    const receipt = await checked(await fetch('api/' + pathname, {
      method,
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({operationKey: attempt.operationKey, ...content}),
    }));
    attempt = undefined;
    return receipt;
  } catch (error) {
    if (error.status < 500) attempt = undefined;
    throw error;
  }
}

// 引用调查决定的消息和后续问题回到它的审批卡；其余引用只显示状态。
function referenceLabel(reference, references) {
  const state = references[reference.kind + ':' + reference.id];
  const summary = state?.summary;
  let detail = referenceStates[state?.status] ?? '';
  if (summary?.topic) detail = investigationStates[summary.status] + ' · ' + summary.topic;
  const card = reference.kind === 'investigation-decision' && view?.investigations.find(item => item.decisionId === reference.id);
  const label = element(card ? 'a' : 'span', 'reference', referenceKinds[reference.kind] + ' ' + reference.id + (detail ? ' · ' + detail : ''));
  if (card) label.href = '#event-' + card.sequence;
  return label;
}

function pointer(sequence, text) {
  const link = element('a', '', text + ' #' + sequence);
  link.href = '#event-' + sequence;
  return link;
}

const cardPointer = (sequence, text) => sequence == null ? '' : pointer(sequence, text);

function dispatchProgress(status, reason) {
  const label = status === 'awaiting-session' ? '正在等待绑定的任务会话在原 Run 派发' : dispatchStates[status] ?? status;
  return [label, reason].filter(Boolean).join('：');
}

function submitButton(label, primary, decisionId, submit) {
  const button = element('button', primary ? 'btn primary' : 'btn', label);
  button.type = 'button';
  button.addEventListener('click', () => {
    if (!approving.has(decisionId)) submit();
  });
  return button;
}

// 一次提交沿同一决定办理：已批准时重试只核对派发，控制端不会重复派发。
async function approveInvestigation(event, revision) {
  const {threadId} = event;
  const {decisionId} = event.investigation;
  approving.add(decisionId);
  showFeedback('正在提交调查批准…');
  const status = {delivered: ['已批准，调查已沿原决定派发。', 'ok'],
    'awaiting-session': ['调查已批准，派发进度会在审批卡上自动更新。', 'ok'],
    'pending-reconciliation': ['已批准，派发待核对。可点「核对派发状态」沿原决定重试，不会重复派发。', 'ok']};
  try {
    const result = await checked(await fetch('api/threads/' + threadId + '/investigation-approvals', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({decisionId, revision}),
    }));
    const [message, kind] = status[result.dispatch.status] ?? ['已批准，但派发未完成：' + (result.dispatch.reason ?? '原因未说明'), 'error'];
    showFeedback(message, kind);
  } catch (error) {
    showFeedback(error.message + (error.status ? '。可刷新后查看最新进展。' : ' 提交结果不明，再次点击沿同一决定核对，不会重复批准或派发。'), 'error');
  } finally {
    approving.delete(decisionId);
  }
  await refresh();
}

// 调查审批卡：固定内容来自预览事件，当前状态、回执和后续问题的序号来自控制端的调查卡投影。
function renderInvestigation(event, requests) {
  const {investigation} = event;
  const {objective, decisionId} = investigation;
  const hostPermissions = investigation.executionMode === 'host-permissions';
  const card = view.investigations.find(item => item.decisionId === decisionId);
  const state = card?.status ?? 'pending';
  const body = element('div', 'investigation');
  body.append(element('h3', 'investigation-title', '调查审批 · ' + objective));
  const facts = element('dl', 'investigation-facts');
  const {path, commit, blob} = investigation.draft;
  for (const [label, value] of [['主题', investigation.topic], ['执行方式', hostPermissions ? '宿主权限实跑' : '只读'],
    ...(investigation.executionNotice ? [['权限说明', investigation.executionNotice]] : []),
    ['允许范围', investigation.permissions.join('\n')],
    ['待查问题', investigation.questions.join('\n')], ['目标工作树', investigation.target.path + '\n' + investigation.target.identity],
    ['代码基准', investigation.codeBase], ['决定 ID', decisionId], ['预览版本', card?.revision ?? investigation.revision],
    ['固定草稿', [path, commit, blob].join('\n')]]) {
    facts.append(element('dt', '', label), element('dd', '', value));
  }
  body.append(facts);
  const dispatch = card?.dispatches.at(-1) && view.events.find(item => item.sequence === card.dispatches.at(-1))?.investigationDispatch;
  const approval = card?.approval?.[0] && view.events.find(item => item.sequence === card.approval[0]);
  body.append(note([
    element('span', 'pill investigation-' + state, investigationStates[state]),
    ...(state === 'stale' ? ['草稿、绑定或预览已变化，不能再批准，请回 A 生成新预览。'] : []),
    ...(approval ? [approvedBy(approval) + ' · 批准于 ' + timeOf(approval.investigationApproval.decidedAt)] : []),
    ...(dispatch?.status === 'delivered' ? ['已派发 · Run ' + dispatch.delivery.runId + ' · Task ' + dispatch.delivery.taskId] : []),
    ...(dispatch && dispatch.status !== 'delivered' ? [dispatchProgress(dispatch.status,
      dispatch.status === 'awaiting-session' ? card.waitingReason ?? dispatch.reason : dispatch.reason)] : []),
    ...requests.filter(request => request.target?.kind === 'investigation-decision' && request.target.id === decisionId)
      .map(request => pointer(request.sequence, request.state === 'open' ? '待答复的后续问题' : '后续问题')),
  ]));
  const actions = element('div', 'investigation-actions');
  const revision = card?.revision ?? investigation.revision;
  const submit = () => {
    if (canWrite() && view.thread.threadId === event.threadId) approveInvestigation(event, revision);
  };
  const writable = canWrite() && !readOnly(view.thread);
  if (writable && state === 'pending') {
    actions.append(submitButton(hostPermissions ? '批准宿主权限实跑' : '批准调查', true, decisionId, submit));
  }
  else if (writable && state === 'approved' && !['delivered', 'awaiting-session'].includes(dispatch?.status)) {
    actions.append(submitButton('核对派发状态', false, decisionId, submit));
  }
  if (detailsPage) {
    const details = element('a', 'btn', '调查详情');
    details.href = detailsPage + '?repository=' + encodeURIComponent(repository) + '&decision=' + encodeURIComponent(decisionId);
    actions.append(details);
  }
  body.append(actions);
  return body;
}

// 把若干说明片段排成一行；没有内容时不留空行。
function note(pieces) {
  if (!pieces.length) return null;
  const line = element('p', 'hint');
  pieces.forEach((piece, index) => {
    if (index) line.append(' · ');
    line.append(piece);
  });
  return line;
}

function answerForm(request) {
  const form = element('form', 'answer');
  form.dataset.request = request.requestId;
  const label = '答复：' + request.question;
  if (request.kind === 'choice') {
    const group = element('div', 'choices');
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-label', label);
    for (const option of request.options) {
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'answer-' + request.requestId;
      radio.value = option;
      const label = element('label', 'choice');
      label.append(radio, document.createTextNode(option));
      group.append(label);
    }
    form.append(group);
  } else {
    const textarea = element('textarea', 'field');
    textarea.rows = 2;
    textarea.maxLength = 20000;
    textarea.setAttribute('aria-label', label);
    form.append(textarea);
  }
  const submit = element('button', 'btn primary', '提交答复');
  submit.type = 'submit';
  form.append(submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    submitAnswer(form, request);
  });
  form.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') form.requestSubmit();
  });
  return form;
}

function renderDraft(event, current) {
  const { draft, sequence } = event;
  const body = element('div', 'draft');
  body.append(element('h3', '', '草稿 v' + draft.version + ' · ' + draft.title));
  if (draft.replyTo != null) body.append(note([pointer(draft.replyTo, '回应')]));
  body.append(element('p', 'text', draft.goal));
  if (draft.context) body.append(element('p', 'text', draft.context));
  for (const [title, values] of [['范围', draft.boundaries], ['关键例子', draft.examples]]) {
    if (!values.length) continue;
    const items = element('ul', 'draft-list');
    items.append(...values.map(value => element('li', '', value)));
    body.append(element('h4', '', title), items);
  }
  for (const [title, status] of [['已定事项', 'confirmed'], ['未决问题', 'open']]) {
    body.append(element('h4', '', title));
    const items = element('ul', 'draft-list');
    for (const item of draft.items.filter(row => row.status === status)) {
      const row = element('li', 'draft-item');
      row.append(element('span', '', item.id + ' · ' + item.text));
      if (current && canWrite()) {
        const change = element('button', 'btn', '提议修改');
        change.type = 'button';
        change.setAttribute('aria-label', '提议修改条目 ' + item.id);
        change.addEventListener('click', () => {
          if (!canWrite() || sendingMessage || view.thread.threadId !== event.threadId) return;
          proposal = { replyTo: sequence, draftItem: item.id, version: draft.version };
          renderComposer();
          messageText.focus();
        });
        row.append(change);
      }
      items.append(row);
    }
    body.append(items.children.length ? items : element('p', 'hint', '暂无'));
  }
  return body;
}

function deliveryLink({kind, url}) {
  const link = element('a', 'reference', kind === 'merge' ? '合并回执' : '部署回执');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// The alert identifies one manual retry. A lost HTTP reply or a second open tab reuses that key.
function renderWakeAlert(item, event) {
  const {wakeKey, deliveredAt, itemIds} = event.alert;
  const thread = view.thread;
  const threadId = thread.threadId;
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const task = String(thread.task);
  const subject = thread.issue == null ? '--task ' + (/^[a-z0-9][a-z0-9-]{0,127}$/.test(task) ? task : quote(task))
    : '--issue ' + thread.issue;
  const target = thread.instanceId === undefined ? subject
    : `${subject} --project-id ${quote(thread.projectId)} --container ${quote(thread.containerId)} --instance ${quote(thread.instanceId)}`;
  const list = element('ul', 'options');
  list.append(...(event.pendingItemIds ?? itemIds).map(id => element('li', '', id)));
  item.classList.add('wake-overdue');
  item.append(element('h3', 'delivery-title', '唤醒已送达，主会话认领超时'),
    element('p', 'text', '送达时间 · ' + timeOf(deliveredAt)), list,
    element('p', 'hint', '在原主会话交接时回读待办'),
    element('code', '', `npm run project -- communication read ${thread.repository} ${target}`));
  if (event.wakeStatus === 'superseded' || event.wakeStatus === 'settled') {
    item.append(element('p', 'hint', event.wakeStatus === 'settled' ? '主会话已接手' : '已登记手动补发'));
    return;
  }
  if (!canWrite()) return;
  const button = element('button', '', '手动重发一次');
  button.type = 'button';
  button.addEventListener('click', async () => {
    if (button.disabled || !canWrite() || view.thread.threadId !== threadId) return;
    button.disabled = true;
    try {
      await writeApi('threads/' + threadId + '/re-nudge', 'POST', {operationKey: 're-nudge-' + event.eventId, wakeKey});
      showFeedback('手动唤醒已登记。', 'ok');
    } catch (error) {
      showFeedback(error.message, 'error');
      button.disabled = false;
    }
  });
  item.append(button);
}

function renderEvent(event, requests, references, latestDraftSequence, readSequence, repository) {
  const internal = ['worker.reported', 'worker.received', 'worker.alerted', 'investigation.dispatched'].includes(event.type);
  const item = element('li', 'event ' + (internal ? 'worker-progress' : event.actor.role === 'agent' ? 'from-agent' : 'from-user'));
  item.id = 'event-' + event.sequence;
  const head = element('div', 'event-h');
  const author = whoOf(event.actor);
  const approver = event.investigationApproval && approvedBy(event);
  const backfilled = approver && approver !== author;
  if (backfilled) head.append('记录人 ');
  head.append(element('span', 'who', author), element('span', 'seq', '#' + event.sequence),
    element('time', 'hint', timeOf(event.at)));
  item.append(head);
  const requestId = (event.request ?? event.resolution ?? event.closure)?.requestId;
  const request = requestId && requests.find(item => item.requestId === requestId);
  if (event.notice) item.append(note([noticeLabels[event.notice.reason], pointer(event.notice.reportSequence, '原报告')]));
  if (event.type === 'draft.submitted') {
    item.append(renderDraft(event, event.sequence === latestDraftSequence));
  } else if (event.type === 'agent.stopped') {
    const {reason, phase, pending, lastSummary} = event.stoppage;
    item.classList.add('agent-stopped');
    const list = element('ul', 'options');
    list.append(...pending.map(task => element('li', '', task.reason)));
    item.append(element('h3', 'delivery-title', '主 Agent 异常已停止'),
      element('p', 'text', `${stopReasons[reason] ?? reason} · ${phase === 'task-conversation' ? '任务对话' : phase}`), list);
    if (lastSummary) item.append(element('p', 'text', '最后回传摘要 · ' + lastSummary));
  } else if (event.type === 'claim-overdue') {
    renderWakeAlert(item, event);
  } else if (event.type === 'worker.alerted') {
    const {role, reason, delegationId, source} = event.alert;
    const title = role === 'reviewer' ? '独立审查运行告警' : 'Worker 运行告警';
    const label = reason === 'providerResponseFailed' ? '模型服务响应失败'
      : reason === 'turnFailed' ? '本轮执行失败' : 'Orca 发出运行告警';
    const evidence = element('details', 'worker-evidence');
    evidence.append(element('summary', '', '查看告警来源'), element('p', '',
      `委托 ${delegationId} · 派发 ${source.dispatchId} · 原生邮件 ${source.messageId}`));
    item.classList.add('worker-alert');
    item.append(element('h3', 'delivery-title', title), element('p', 'text',
      `${label}。后续进展以正式报告为准。`));
    if (source.at) item.append(note(['发生时间 ' + timeOf(source.at)]));
    item.append(evidence);
  } else if (event.type === 'review.reported') {
    const {delegationId, sha, findings, blockingFindings, advisoryFindings} = event.review;
    const breakdown = Number.isSafeInteger(blockingFindings) && blockingFindings >= 0 &&
      Number.isSafeInteger(advisoryFindings) && advisoryFindings >= 0
      ? `（阻塞 ${blockingFindings} / 建议 ${advisoryFindings}）` : '';
    item.append(element('h3', 'delivery-title', '独立审查结论已到达'),
      element('p', 'text', `委托 ${delegationId} · 候选 ${sha} · ${findings} 项发现${breakdown}`));
  } else if (event.type === 'delivery.changed') {
    const {phase, pr, sha, mergeSha} = event.delivery;
    const labels = {'evaluating-gates': '已发现候选，进入门禁评估', 'checking-ci': 'PR 已就绪，正在检查 CI',
      'awaiting-repair-candidate': '候选已打回，等待返修', 'awaiting-base-sync': '需同步最新主线',
      'awaiting-review-risk-decision': '审查停损，等待人工裁决', 'awaiting-approval': '等待人工合并批准',
      merged: '已合入主线', cancelled: '交付已取消', closed: '交付已结项', failed: '交付执行失败'};
    item.append(element('h3', 'delivery-title', '交付状态更新'), element('p', 'text', labels[phase] ?? phase));
    if (pr) {
      const link = element('a', '', 'PR #' + pr);
      link.href = 'https://github.com/' + repository + '/pull/' + pr;
      item.append(link);
    }
    if (sha) item.append(element('p', 'text', '候选 SHA · ' + sha));
    if (mergeSha) {
      const link = element('a', '', '合并提交 · ' + mergeSha);
      link.href = 'https://github.com/' + repository + '/commit/' + mergeSha;
      item.append(link);
    }
  } else if (event.type === 'agent.paused') {
    item.append(element('h3', 'delivery-title', '主 Agent 申报阻塞'), element('p', 'text', event.pause.reason));
  } else if (event.type === 'worker.reported') {
    const {state, note: reportNote, delegationId, slot, outputs, candidate, source} = event.report;
    item.append(note([
      element('span', 'pill', workerStates[state]),
      ...(slot ? ['候选 ' + slot] : []),
      '委托 ' + delegationId,
      'Worker 会话 ' + event.actor.session,
    ]), element('p', 'text', reportNote));
    const evidence = element('details', 'worker-evidence');
    evidence.append(element('summary', '', '委托回执与产物'), element('p', '', '原生邮件 ' + source.messageId + ' · 派发 ' + source.dispatchId));
    if (candidate) evidence.append(element('p', '', '候选 SHA ' + candidate.sha));
    if (outputs.length) {
      const artifacts = element('ul', 'options');
      artifacts.append(...outputs.map(output => element('li', '', (output.label ?? output.kind) + ' · ' + output.reference)));
      evidence.append(artifacts);
    }
    item.append(evidence);
  } else if (event.type === 'worker.received') {
    item.append(note([pointer(event.reception.reportSequence, '核收报告')]), element('p', 'text', event.reception.note));
  } else if (event.type === 'message.recorded') {
    if (event.actor.role === 'user') {
      const read = event.sequence <= readSequence;
      head.append(element('span', 'pill ' + (read ? 'stage-read' : 'stage-saved'),
        read ? stages.read : '待主 Agent 读取'));
    }
    if (event.message.delivery) item.append(element('h3', 'delivery-title', '交付结果'));
    item.append(element('p', 'text', event.message.text));
    // 没有回复对象也没有引用的普通消息下面不留说明行。
    const links = note([
      ...(event.notice || event.message.replyTo === null ? [] : [pointer(event.message.replyTo,
        event.message.draftItem ? '提议修改条目 ' + event.message.draftItem : '回复')]),
      ...event.message.references.map(reference => referenceLabel(reference, references)),
      ...(event.message.delivery?.receipts ?? []).map(deliveryLink),
    ]);
    if (links) item.append(links);
  } else if (event.type === 'input.requested') {
    item.classList.add('request');
    item.append(element('p', 'text', event.request.question));
    item.append(note([
      element('span', 'pill stage-' + request.stage, stages[request.stage]),
      request.kind === 'choice' ? '选择题' : '澄清问题',
      ...(event.request.target ? [referenceLabel(event.request.target, references)] : []),
      ...(request.resolution ? [pointer(request.resolution.sequence, '答复')] : []),
      ...(request.closure ? [pointer(request.closure.sequence, '关闭原因')] : []),
    ]));
    if (request.kind === 'choice') {
      const options = element('ul', 'options');
      options.append(...request.options.map(option => element('li', '', option)));
      item.append(options);
    }
    if (request.stage === 'open' && canWrite()) item.append(answerForm(request));
  } else if (event.type === 'input.resolved') {
    item.classList.add('resolution');
    item.append(element('p', 'text', answerText(event.resolution.answer)));
    item.append(note([
      element('span', 'pill stage-' + request.stage, stages[request.stage]),
      '答复了 #' + event.resolution.requestSequence + ' 的请求',
      ...(request.result ? [pointer(request.result.sequence, '处理结果')] : []),
    ]));
  } else if (event.type === 'investigation.previewed') {
    item.classList.add('investigation-card');
    item.append(renderInvestigation(event, requests));
  } else if (event.type === 'investigation.approved') {
    const {decisionId, previewSequence} = event.investigationApproval;
    item.classList.add('investigation-approval');
    item.append(element('p', 'text', (backfilled ? approver : '') + '批准了调查 ' + decisionId));
    item.append(note([cardPointer(previewSequence, '审批卡')]));
  } else if (event.type === 'investigation.dispatched') {
    // 各阶段沿自己的事件序号回到原审批卡。
    const {decisionId, status, operationKey, delivery, reason, previewSequence} = event.investigationDispatch;
    item.classList.add('investigation-dispatch');
    item.append(element('p', 'text', '调查 ' + decisionId + (status === 'delivered'
      ? ' 已派发：Run ' + delivery.runId + ' · Task ' + delivery.taskId + ' · Dispatch ' + delivery.dispatchId
      : ' ' + dispatchProgress(status, reason))), note([
      element('span', 'pill stage-' + (status === 'delivered' ? 'result' : 'open'), dispatchStates[status] ?? status),
      ...(operationKey ? ['操作键 ' + operationKey] : []), cardPointer(previewSequence, '审批卡')]));
  } else if (event.type === 'investigation.recorded') {
    const {decisionId, conclusion, evidenceLocation, boundaryImpact, previewSequence} = event.investigationRecord;
    item.classList.add('investigation-finding');
    item.append(element('p', 'text', '调查结果（' + decisionId + '）：' + conclusion), note([
      ...(boundaryImpact === 'boundary-changed' ? ['边界有变，回到 A 修订草稿'] : []),
      '证据 ' + evidenceLocation, cardPointer(previewSequence, '审批卡')]));
  } else if (event.type === 'input.closed') {
    item.classList.add('closure');
    const {reason, replacement, detail} = event.closure;
    item.append(element('p', 'text', (reasons[reason] ?? reason) + (detail ? '：' + detail : '')));
    item.append(note(['结束了 #' + event.closure.requestSequence + ' 的请求', ...(replacement ? ['新请求 ' + replacement] : [])]));
  }
  return item;
}

function renderDeliveryWait(drive, thread, {waiting, reason}, label) {
  const {kind, pr, sha} = waiting;
  drive.append(element('strong', 'pill is-wait', label));
  if (kind === 'merge-approval' && Number.isSafeInteger(pr) && pr > 0) {
    const pull = element('a', '', 'PR #' + pr);
    pull.href = 'https://github.com/' + thread.repository + '/pull/' + pr;
    pull.target = '_blank';
    pull.rel = 'noopener noreferrer';
    drive.append(pull);
  }
  if (sha) {
    const candidate = element('span', 'hint', '候选 SHA ');
    candidate.append(element('code', 'reference', sha));
    drive.append(candidate);
  }
  if (kind === 'merge-approval') {
    const delivery = element('a', '', '真实交付');
    delivery.href = '/xieshu/experiments/deliveries?' + new URLSearchParams({repo: thread.repository, delivery: thread.threadId});
    drive.append(delivery);
  } else {
    drive.append(element('span', 'hint', reason));
  }
}

// 按服务端下发的 availableActions 预留线程级操作区；具体写入按钮由后续子单接入。
function renderThreadActions(availableActions) {
  const actions = Array.isArray(availableActions) ? availableActions : [];
  const slot = byId('thread-actions');
  slot.dataset.availableActions = actions.join(',');
  slot.hidden = !actions.length;
  slot.replaceChildren();
}

// 只有事件、读点或入口变化时才重建时间线；重建前收起未提交的草稿，重建后放回原处。
function renderThread() {
  section.hidden = !view;
  if (!view) return;
  const {thread, events, requests, references, investigations, driveState, agentStopped, availableActions} = view;
  const labels = view.capabilityLabels && typeof view.capabilityLabels === 'object' ? view.capabilityLabels : {};
  byId('thread-title').textContent = subjectOf(thread);
  byId('thread-meta').textContent = '任务主会话 ' + thread.sessionId + ' · 主 Agent 已读至事件 #' + thread.readSequence +
    ' · 最近更新 ' + timeOf(thread.updatedAt);
  if (thread.capabilities?.length) byId('thread-meta').append(' · ' +
    (readOnly(thread) ? '只读验收 · ' : '') + thread.capabilities.map(value => Object.hasOwn(labels, value) ? labels[value] : value).join('、'));
  if (thread.acceptanceReport?.sequence) {
    byId('thread-meta').append(' · ', pointer(thread.acceptanceReport.sequence, '验收报告'));
  }
  const merged = mergeReceipt(thread);
  if (merged) {
    byId('thread-meta').append(' · 已合并 · ', deliveryLink({
      kind: 'merge', url: 'https://github.com/' + thread.repository + '/commit/' + merged.mergeSha,
    }));
  }
  const drive = byId('thread-drive');
  const driveLabel = driveLabels[driveState?.state];
  const driveSignature = JSON.stringify([thread.threadId, driveLabel, driveState?.reason, driveState?.waiting, agentStopped]);
  if (driveSignature !== renderedDrive) {
    renderedDrive = driveSignature;
    const waitingLabel = !agentStopped && deliveryWaitLabel(driveState);
    drive.className = waitingLabel ? 'thread-drive feedback' : 'thread-drive';
    drive.hidden = !driveLabel;
    drive.replaceChildren();
    if (waitingLabel) {
      renderDeliveryWait(drive, thread, driveState, waitingLabel);
    } else if (driveLabel) {
      const tone = agentStopped ? 'is-stopped' : driveState.state.startsWith('WAITING') ? 'is-wait' : 'is-enabled';
      drive.append(element('span', 'pill ' + tone, agentStopped ? '异常已停止' : driveLabel),
        agentStopped ? pointer(agentStopped.sequence, stopReasons[agentStopped.reason] ?? '停止报告')
          : element('span', 'hint', driveState.reason));
    }
  }
  renderThreadActions(availableActions);
  // 审批卡失效或等待原因变化时可以没有新事件。
  const signature = JSON.stringify([thread.threadId, thread.lastSequence, thread.readSequence, merged, thread.releasedAt,
    thread.capabilities, canWrite(),
    events.filter(event => event.type === 'claim-overdue').map(event => [event.sequence, event.wakeStatus, event.pendingItemIds]),
    investigations.map(card => [card.decisionId, card.status, card.dispatches.at(-1), card.waitingReason])]);
  if (signature === rendered) return;
  rendered = signature;
  const focused = document.activeElement?.closest('form[data-request]')?.dataset.request;
  for (const form of timeline.querySelectorAll('form[data-request]')) {
    drafts.set(form.dataset.request, form.querySelector('textarea')?.value ?? form.querySelector('input:checked')?.value ?? '');
  }
  const latestDraft = events.findLast(event => event.type === 'draft.submitted');
  timeline.replaceChildren(...events.map(event => renderEvent(event, requests, references, latestDraft?.sequence, thread.readSequence, thread.repository)));
  for (const form of timeline.querySelectorAll('form[data-request]')) {
    const draft = drafts.get(form.dataset.request) ?? '';
    const textarea = form.querySelector('textarea');
    const fields = [...form.querySelectorAll('input, textarea')];
    if (textarea) textarea.value = draft;
    else fields.find(radio => radio.value === draft)?.setAttribute('checked', '');
    if (form.dataset.request === focused) fields[0]?.focus();
  }
  // 从「调查详情」回到任务对话时定位到原审批事件；首次渲染前目标还不存在。
  if (anchor) {
    document.getElementById('event-' + anchor)?.scrollIntoView();
    anchor = null;
  }
}

function renderService() {
  const merged = mergeReceipt(view?.thread);
  const released = Boolean(view?.thread?.releasedAt);
  channelPill.textContent = service ? '多端并行（工作台 + 主会话）' : '控制端未启动';
  channelPill.className = service ? 'pill is-enabled' : 'pill';
  channelNotice.hidden = Boolean(service && !merged && !released);
  channelNotice.textContent = merged ? '本事项已合并，历史仍可查看，留言已关闭。'
    : released ? '本事项已释放主会话，历史仍可查看，留言已关闭。'
    : service ? '' : '控制端沟通接口未启动或不可达。请在可信控制树运行：npm run project -- communication serve';
  renderComposer();
}

function renderComposer() {
  const disabled = sendingMessage || !canWrite();
  messageText.disabled = sendButton.disabled = disabled;
  cancelProposal.disabled = sendingMessage;
  byId('draft-proposal').hidden = !proposal;
  byId('draft-proposal-label').textContent = proposal ? '提议修改草稿 v' + proposal.version + ' · 条目 ' + proposal.draftItem : '';
}

function renderThreads() {
  byId('thread-count').textContent = threads.length || '';
  list.replaceChildren(...threads.map(thread => {
    const button = element('button', 'thread-item' + (thread.agentStopped ? ' has-stopped-agent' : ''));
    button.type = 'button';
    button.setAttribute('aria-current', String(thread.threadId === threadId));
    button.append(element('span', 'thread-subject', subjectOf(thread)));
    const state = element('span', 'thread-state');
    if (readOnly(thread)) state.append(element('span', 'pill', '只读验收'));
    if (thread.agentStopped) state.append(element('span', 'pill is-stopped', '异常已停止'));
    const waitingLabel = deliveryWaitLabel(thread.driveState);
    if (waitingLabel) state.append(element('span', 'pill is-wait', waitingLabel));
    if (thread.openRequests) state.append(element('span', 'pill is-wait', thread.openRequests + ' 项待答'));
    if (thread.unread) state.append(element('span', 'count', thread.unread + ' 条待主 Agent 读取'));
    state.append(element('span', 'hint', timeOf(thread.updatedAt)));
    button.append(state, element('span', 'thread-session', '任务主会话 ' + thread.sessionId));
    button.addEventListener('click', () => openThread(thread.threadId));
    const item = element('li');
    item.append(button);
    return item;
  }));
  threadEmpty.hidden = Boolean(threads.length);
  threadEmpty.textContent = !repository ? '尚未登记仓库。' : '该仓库的事项尚未绑定任务主会话。';
}

async function refresh({report = false} = {}) {
  const current = ++loading;
  try {
    const status = await readApi('service');
    const requested = params.get('repository');
    if (!status.repositories.includes(repository)) {
      repository = status.repositories.find(repo => repo.toLowerCase() === requested?.toLowerCase()) ?? status.repositories[0] ?? '';
    }
    repositoryPicker.replaceChildren(...status.repositories.map(repo => new Option(repo, repo)));
    repositoryPicker.value = repository;
    repositoryPicker.disabled = !repository;
    const listed = repository ? await readApi('threads?repository=' + encodeURIComponent(repository)) : {threads: []};
    const detail = listed.threads.some(thread => thread.threadId === threadId) ? await readApi('threads/' + threadId) : null;
    if (current !== loading) return;
    service = status;
    threads = listed.threads;
    view = detail?.thread.threadId === threadId ? detail : null;
    const url = new URL(location.href);
    for (const [key, value] of [['repository', repository], ['thread', threadId]]) {
      if (value) url.searchParams.set(key, value);
      else url.searchParams.delete(key);
    }
    history.replaceState(null, '', url);
    renderService();
    renderThreads();
    renderThread();
    if (report) showFeedback();
  } catch (error) {
    if (current !== loading) return;
    if (error.code === 'control-end-unavailable') {
      service = undefined;
      renderService();
      renderThread();
    }
    if (report) showFeedback(error.message, 'error');
  }
}

function openThread(id) {
  drafts.clear();
  threadId = id;
  rendered = '';
  messageText.value = '';
  proposal = undefined;
  renderComposer();
  refresh({report: true});
}

async function submitAnswer(form, request) {
  if (!canWrite() || !view.requests.some(item => item.requestId === request.requestId && item.stage === 'open')) return;
  const textarea = form.querySelector('textarea');
  const picked = textarea?.value.trim() ?? form.querySelector('input:checked')?.value;
  if (!picked) return showFeedback(request.kind === 'choice' ? '请先选择一个选项。' : '请先填写答复。', 'error');
  const fields = [...form.querySelectorAll('button, textarea, input')];
  for (const field of fields) field.disabled = true;
  try {
    const receipt = await writeApi('threads/' + threadId + '/input-requests/' + request.requestId + '/answer', 'PUT',
      {answer: request.kind === 'choice' ? {option: picked} : {text: picked}});
    drafts.delete(request.requestId);
    showFeedback((receipt.duplicate ? '这份答复此前已保存。' : '答复已保存。') + '任务主 Agent 读取后会在这里显示。', 'ok');
  } catch (error) {
    // 409 表示这份答复已无法受理：请求状态或固定目标变了，旧草稿不再保留。
    if (error.status === 409) {
      drafts.delete(request.requestId);
      form.remove();
    }
    showFeedback(error.message + (error.status ? '。可刷新后查看最新进展。' : ' 提交结果不明，再次提交同一内容不会重复记录。'), 'error');
  }
  await refresh();
  for (const field of fields) field.disabled = false;
}

byId('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const text = messageText.value.trim();
  if (!text || messageText.disabled) return;
  const source = threadId;
  const target = proposal;
  const content = target ? {text, replyTo: target.replyTo, draftItem: target.draftItem} : {text};
  sendingMessage = true;
  renderComposer();
  try {
    const receipt = await writeApi('threads/' + source + '/messages', 'POST', content);
    if (threadId === source && messageText.value.trim() === text && proposal === target) {
      messageText.value = '';
      proposal = undefined;
    }
    showFeedback((receipt.duplicate ? '这条消息此前已记录。' : '消息已记录。') + '任务主 Agent 下次运行时读回。', 'ok');
  } catch (error) {
    showFeedback(error.message + (error.status ? '' : ' 提交结果不明，再次提交同一内容不会重复记录。'), 'error');
  }
  await refresh();
  sendingMessage = false;
  renderComposer();
});

cancelProposal.addEventListener('click', () => {
  proposal = undefined;
  renderComposer();
});

repositoryPicker.addEventListener('change', () => {
  repository = repositoryPicker.value;
  threadId = '';
  drafts.clear();
  rendered = '';
  messageText.value = '';
  proposal = undefined;
  renderComposer();
  refresh({report: true});
});
refreshButton.addEventListener('click', () => refresh({report: true}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
});
setInterval(() => {
  if (document.visibilityState === 'visible') refresh();
}, 3000);
refresh({report: true});
