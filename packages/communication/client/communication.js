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
const detailsPage = globalThis.workbench?.has('investigations') || document.querySelector('a[href="/xieshu/investigations/"]')
  ? '/xieshu/investigations/' : '';
const workerStates = {checkpoint: '阶段进展', needs_input: '待输入', stuck: '受阻', done: 'Worker 已交卷'};
const noticeLabels = {'user-decision': '需要用户决定', 'commitment-at-risk': '原交付承诺受影响', 'issue-ready': '整单可交付'};
const driveLabels = {RUNNABLE: '推进中', WAITING_EXTERNAL: '等待外部', WAITING_HUMAN: '待用户交接', TERMINAL: '已结束'};
const stopReasons = {'block-limit': '连续阻断达到上限', 'native-exit': '主会话退出', interrupted: '原生回合中断', 'api-error': '原生 API 调用失败'};
let service;
let threads = [];
let view;
let repository = '';
let threadId = params.get('thread') ?? '';
let viewEpoch = 0;
let refreshSeq = 0;
let inFlightRefresh = null;
let queuedRefresh = null;
let rendered = '';
let renderedDrive = '';
let renderedActions = '';
// 带 #event-N 打开时定位一次原审批事件；之后的刷新重建时间线不再抢回滚动位置。
let anchor = /^#event-(\d+)$/.exec(location.hash ?? '')?.[1];
// 每个未决用户操作按自身维度独立保存操作键、载荷与原授权主体，互不覆盖。
const pendingOps = new Map();
// 已成功登记手动催办的告警键：在服务端投影尚未切到 superseded/settled 前保持按钮禁用，防止重复点击。
const settledRenudges = new Set();
let proposal;
const drafts = new Map();
// 批准沿事项与决定 ID 隔离：提交期间同一决定的再次点击不重复发送，回执不明时再点仍回到同一决定。
const approving = new Set();
// 合并批准按线程与候选（PR + 完整 SHA）保存本次决定 ID 与操作键，回执不明时重试沿用同一决定 ID。
const mergeApprovals = new Map();
// 审查停损风险放行按线程与熔断候选（完整 SHA）保存理由草稿、本次决定 ID 与操作键，回执不明时重试沿用同一决定 ID。
const reviewRiskAcceptances = new Map();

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
const waitingLabelOf = drive => {
  const labels = service?.waitingLabels;
  const kind = drive?.waiting?.kind;
  return drive?.state === 'WAITING_HUMAN' && labels && typeof labels === 'object' &&
    typeof kind === 'string' && Object.hasOwn(labels, kind) && typeof labels[kind] === 'string'
    ? labels[kind] : '';
};
const timeOf = value => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN', {hour12: false});
};
const arrayOf = value => Array.isArray(value) ? value : [];
const linesOf = value => Array.isArray(value) ? value.join('\n') : (value ?? '');
// 客户端只把 http(s) 回执渲染成可点击链接，其余值降级为纯文本。
function safeHttpUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : null;
  } catch {
    return null;
  }
}
// 仓库名必须是 owner/name 形式才允许拼 GitHub 链接，异常值不渲染链接。
const githubRepositoryUrl = repository => typeof repository === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repository)
  ? 'https://github.com/' + repository : null;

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
  let result;
  try {
    result = await response.json();
  } catch {
    throw Object.assign(new Error('控制端返回了无法解析的回执'), {
      status: response.ok ? 502 : response.status,
      code: 'bad-response',
      uncertain: true,
    });
  }
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw Object.assign(new Error('控制端返回了无法识别的回执'), {
      status: response.ok ? 502 : response.status,
      code: 'bad-response',
      uncertain: true,
    });
  }
  if (!response.ok || result.code === 'bad-response') {
    throw Object.assign(new Error(result.error || '任务对话暂不可用'), {
      status: response.ok ? 502 : response.status,
      code: result.code,
      uncertain: !response.status || response.status >= 500 || result.code === 'bad-response',
    });
  }
  return result;
}

const readApi = async pathname => checked(await fetch('api/' + pathname));

function currentViewKey() {
  return repository + '\0' + threadId;
}

// 写操作发出或视图切换时，令早于此刻的读请求失效，防止写前旧快照或旧视图响应覆盖新状态。
function invalidateStaleReads() {
  refreshSeq++;
  inFlightRefresh = null;
  queuedRefresh = null;
}

function actorOfService(status) {
  const actor = status?.actor;
  if (!actor || typeof actor.role !== 'string' || typeof actor.entry !== 'string' ||
      typeof actor.principal !== 'string' || !actor.principal) return null;
  return {role: actor.role, entry: actor.entry, principal: actor.principal};
}

function sameActor(left, right) {
  return Boolean(left && right && left.role === right.role && left.entry === right.entry &&
    typeof left.principal === 'string' && left.principal.length > 0 && left.principal === right.principal);
}

// 显式重试必须明确核实原主体与当前授权主体一致；缺主体或主体变化均禁止重投。
function actorMatchesForRetry(op, currentService) {
  return Boolean(op.actor && sameActor(op.actor, actorOfService(currentService)));
}

function proposalMatchesContent(currentProposal, content) {
  if (!currentProposal) return content.replyTo === undefined && content.draftItem === undefined;
  return currentProposal.replyTo === content.replyTo && currentProposal.draftItem === content.draftItem;
}

function hasInFlightMessage(id) {
  for (const op of pendingOps.values()) {
    if (op.kind === 'message' && op.threadId === id && op.state === 'in-flight') return true;
  }
  return false;
}

function payloadMatchesEvent(op, event) {
  if (op.kind === 'message') {
    if (event.type !== 'message.recorded' || !event.message) return false;
    const expectedReplyTo = op.content.replyTo ?? null;
    const expectedDraftItem = op.content.draftItem ?? undefined;
    return event.message.text === op.content.text
      && (event.message.replyTo ?? null) === expectedReplyTo
      && (event.message.draftItem ?? undefined) === expectedDraftItem;
  }
  if (op.kind === 'answer') {
    if (event.type !== 'input.resolved' || !event.resolution) return false;
    if (event.resolution.requestId !== op.requestId) return false;
    const actual = event.resolution.answer;
    const expected = op.content.answer;
    if ('option' in expected) return actual?.type === 'choice' && actual.option === expected.option;
    return actual?.type === 'text' && actual.text === expected.text;
  }
  return false;
}

const VALID_RENUDGE_STATUSES = new Set(['deferred', 'uncertain', 'delivered', 'claim-overdue', 'superseded', 'settled']);
const VALID_DISPATCH_STATUSES = new Set(['delivered', 'awaiting-session', 'pending-reconciliation', 'failed']);
const TERMINAL_REJECTION_CODES = new Set(['request-not-open', 'target-invalid', 'delivery-merged', 'thread-released']);

function verifyWriteReceipt(op, receipt) {
  const invalid = (message = '控制端未返回有效回执') =>
    Object.assign(new Error(message), {status: 502, code: 'invalid-receipt', uncertain: true});
  const conflict = (message = '控制端回执与原提交的键、主体或载荷不一致') =>
    Object.assign(new Error(message), {status: 409, code: 'receipt-mismatch', conflict: true});

  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || receipt.error || receipt.code) {
    throw invalid(receipt?.error);
  }
  if (op.kind === 'renudge') {
    if (receipt.operationKey === undefined || !VALID_RENUDGE_STATUSES.has(receipt.status) || !Array.isArray(receipt.itemIds)) {
      throw invalid();
    }
    if (receipt.operationKey !== op.operationKey) throw conflict();
    if (receipt.threadId !== undefined && receipt.threadId !== op.threadId) throw conflict();
    return receipt;
  }
  const expectedType = op.kind === 'message' ? 'message.recorded' : 'input.resolved';
  const payloadField = op.kind === 'message' ? 'message' : 'resolution';
  if (!Number.isSafeInteger(receipt.sequence) || receipt.sequence < 1
      || typeof receipt.threadId !== 'string'
      || typeof receipt.type !== 'string'
      || typeof receipt.operationKey !== 'string'
      || !receipt[payloadField] || typeof receipt[payloadField] !== 'object') {
    throw invalid();
  }
  if (receipt.threadId !== op.threadId || receipt.type !== expectedType || receipt.operationKey !== op.operationKey) {
    throw conflict();
  }
  if (op.actor) {
    if (!receipt.actor || typeof receipt.actor !== 'object') throw invalid();
    if (!sameActor(op.actor, receipt.actor)) throw conflict();
  }
  if (!payloadMatchesEvent(op, {type: expectedType, [payloadField]: receipt[payloadField]})) {
    throw conflict();
  }
  return receipt;
}

// 统一收敛写操作失败状态：不确定回执、408、身份冲突、键冲突及曾未决操作遭遇的非终结拒绝绝不销键。
function settleOperationError(op, error) {
  if (error.conflict
      || error.code === 'idempotency-payload-mismatch'
      || (error.code === 'wake-conflict' && /操作键已用于/.test(error.message))) {
    op.state = 'conflict';
    op.hadUncertain = true;
    return {kind: 'conflict', keepPending: true};
  }
  if (error.code === 'principal-mismatch') {
    op.state = 'principal-mismatch';
    op.hadUncertain = true;
    return {kind: 'principal-mismatch', keepPending: true};
  }
  if (error.uncertain || !error.status || error.status === 408 || error.status >= 500 || error.code === 'bad-response') {
    op.state = 'pending-reconciliation';
    op.hadUncertain = true;
    return {kind: 'uncertain', keepPending: true};
  }
  // 一旦该操作键曾结果不明，后续重试遇 401/403/429 等非终结拒绝不得销键，避免恢复后新键重投导致双写。
  if (op.hadUncertain && !(error.status === 409 && TERMINAL_REJECTION_CODES.has(error.code))) {
    op.state = 'pending-reconciliation';
    return {kind: 'uncertain', keepPending: true};
  }
  pendingOps.delete(op.slotKey);
  return {kind: 'rejected', keepPending: false};
}

// 将当前屏幕上存活的表单与动作按钮禁用态同内存中的在途操作同步，避免时间线重建导致控件永久锁定。
function syncInFlightControls() {
  const currentThreadId = view?.thread?.threadId;
  if (!currentThreadId) return;
  for (const form of timeline.querySelectorAll('form[data-request]')) {
    const busy = pendingOps.get('answer:' + currentThreadId + ':' + form.dataset.request)?.state === 'in-flight';
    for (const control of form.querySelectorAll('button, textarea, input')) control.disabled = busy;
  }
  for (const button of timeline.querySelectorAll('button[data-renudge]')) {
    const key = 'renudge:' + currentThreadId + ':' + button.dataset.renudge;
    button.disabled = pendingOps.get(key)?.state === 'in-flight' || settledRenudges.has(key);
  }
  for (const button of timeline.querySelectorAll('button[data-approval]')) {
    button.disabled = approving.has(button.dataset.approval);
  }
}

// 优先复用当前事项的受权投影核对未决操作；必须严格核实原主体、原键与载荷，绝不靠身份或纯文本猜测。
function inspectProjection(op, threadView) {
  if (!threadView || threadView.thread.threadId !== op.threadId) return {status: 'unknown'};
  if (op.kind === 'renudge') {
    const alert = threadView.events.find(event => event.type === 'claim-overdue' && event.eventId === op.eventId);
    if (alert && (alert.wakeStatus === 'superseded' || alert.wakeStatus === 'settled')) {
      return {status: 'confirmed', wakeStatus: alert.wakeStatus};
    }
    return {status: 'unknown'};
  }
  if (op.kind === 'approval') {
    const card = threadView.investigations?.find(item => item.decisionId === op.decisionId);
    if (!card) return {status: 'unknown'};
    if (card.status !== 'pending' || card.revision !== op.revision) {
      return {status: 'confirmed', card};
    }
    return {status: 'unknown'};
  }
  if (op.actor) {
    const sameKey = threadView.events.find(event =>
      event.operationKey === op.operationKey && sameActor(op.actor, event.actor));
    if (sameKey) {
      return payloadMatchesEvent(op, sameKey)
        ? {status: 'confirmed', event: sameKey}
        : {status: 'conflict', event: sameKey};
    }
  }
  if (op.kind === 'answer') {
    const req = threadView.requests?.find(item => item.requestId === op.requestId);
    if (req && req.stage !== 'open') return {status: 'closed-elsewhere', request: req};
  }
  return {status: 'unknown'};
}

function reconcilePendingWithView(threadView, currentService) {
  const confirmedSlots = [];
  const conflictSlots = [];
  const currentActor = actorOfService(currentService);
  // 只有在成功刷新并重新核实当前授权主体与原主体一致后，才把 principal-mismatch 解冻回 pending-reconciliation。
  if (currentActor) {
    for (const op of pendingOps.values()) {
      if (op.state === 'principal-mismatch' && sameActor(op.actor, currentActor)) {
        op.state = 'pending-reconciliation';
      }
    }
  }
  if (!threadView) return {confirmedSlots, conflictSlots};
  const currentThreadId = threadView.thread.threadId;
  for (const [slotKey, op] of [...pendingOps.entries()]) {
    if (op.threadId !== currentThreadId || op.state === 'in-flight') continue;
    const result = inspectProjection(op, threadView);
    if (result.status === 'confirmed') {
      pendingOps.delete(slotKey);
      confirmedSlots.push(slotKey);
      if (op.kind === 'message' && threadId === currentThreadId &&
          messageText.value.trim() === op.content.text && proposalMatchesContent(proposal, op.content)) {
        messageText.value = '';
        proposal = undefined;
      } else if (op.kind === 'answer') {
        drafts.delete(op.requestId);
      }
    } else if (result.status === 'conflict') {
      op.state = 'conflict';
      conflictSlots.push(slotKey);
    } else if (result.status === 'closed-elsewhere') {
      pendingOps.delete(slotKey);
      drafts.delete(op.requestId);
    }
  }
  return {confirmedSlots, conflictSlots};
}

async function sendOperation(op) {
  invalidateStaleReads();
  const payload = {
    operationKey: op.operationKey,
    ...op.content,
    ...(op.actor?.principal && {expectedPrincipal: op.actor.principal}),
  };
  const receipt = await checked(await fetch('api/' + op.pathname, {
    method: op.method,
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(payload),
  }));
  return verifyWriteReceipt(op, receipt);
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

function submitButton(label, primary, key, submit) {
  const button = element('button', primary ? 'btn primary' : 'btn', label);
  button.type = 'button';
  button.dataset.approval = key;
  button.disabled = approving.has(key);
  button.addEventListener('click', () => {
    if (!approving.has(key)) return submit();
  });
  return button;
}

// 一次提交沿同一决定办理：待批准未核清前保护原主体；已获批后可沿原决定核对派发，控制端不会重复派发。
async function approveInvestigation(event, revision) {
  const source = event.threadId;
  const sourceEpoch = viewEpoch;
  const {decisionId} = event.investigation;
  const key = source + ':' + decisionId;
  const slotKey = 'approval:' + source + ':' + decisionId + ':' + revision;
  const inView = () => threadId === source && viewEpoch === sourceEpoch;
  const currentCard = view?.thread?.threadId === source
    ? view.investigations?.find(item => item.decisionId === decisionId) : null;
  const cardPending = (currentCard?.status ?? 'pending') === 'pending';

  let op = pendingOps.get(slotKey);
  if (op) {
    if (op.state === 'in-flight') return;
    if (!cardPending) {
      pendingOps.delete(slotKey);
      op = undefined;
    } else if (op.state === 'conflict') {
      if (inView()) showFeedback('原调查批准存在回执冲突，待核对状态已保留，不能沿原决定盲目重投。', 'error');
      return;
    } else if (op.state === 'principal-mismatch' || !actorMatchesForRetry(op, service)) {
      if (inView()) showFeedback('当前工作台授权主体已变化或无法核实，待批准操作保留待核对状态，不能以其他主体重投。', 'error');
      return;
    }
  }
  if (!op && cardPending) {
    op = {
      slotKey, kind: 'approval', threadId: source, decisionId, revision,
      actor: actorOfService(service), state: 'in-flight',
    };
    pendingOps.set(slotKey, op);
  } else if (op) {
    op.state = 'in-flight';
  }

  approving.add(key);
  syncInFlightControls();
  if (inView()) showFeedback('正在提交调查批准…');
  const status = {delivered: ['已批准，调查已沿原决定派发。', 'ok'],
    'awaiting-session': ['调查已批准，派发进度会在审批卡上自动更新。', 'ok'],
    'pending-reconciliation': ['已批准，派发待核对。可点「核对派发状态」沿原决定重试，不会重复派发。', 'ok']};
  let uncertainSlot = null;
  try {
    invalidateStaleReads();
    const expectedPrincipal = (op ? op.actor : actorOfService(service))?.principal;
    const result = await checked(await fetch('api/threads/' + source + '/investigation-approvals', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({decisionId, revision, ...(expectedPrincipal && {expectedPrincipal})}),
    }));
    if (result.error || result.code
        || typeof result.threadId !== 'string'
        || typeof result.decisionId !== 'string'
        || typeof result.revision !== 'string'
        || !result.dispatch || !VALID_DISPATCH_STATUSES.has(result.dispatch.status)) {
      throw Object.assign(new Error('控制端未返回有效的调查派发回执'), {status: 502, code: 'invalid-receipt', uncertain: true});
    }
    if (result.threadId !== source || result.decisionId !== decisionId || result.revision !== revision) {
      throw Object.assign(new Error('控制端回执与当前调查决定或事项不一致'), {status: 409, code: 'receipt-mismatch', conflict: true});
    }
    if (op) pendingOps.delete(slotKey);
    const [message, kind] = status[result.dispatch.status] ?? ['已批准，但派发未完成：' + (result.dispatch.reason ?? '原因未说明'), 'error'];
    if (inView()) showFeedback(message, kind);
  } catch (error) {
    const outcome = op
      ? settleOperationError(op, error)
      : {
        kind: error.conflict ? 'conflict'
          : error.code === 'principal-mismatch' ? 'principal-mismatch'
          : (error.uncertain || !error.status || error.status === 408 || error.status >= 500 || error.code === 'bad-response') ? 'uncertain'
          : 'rejected',
        keepPending: Boolean(error.conflict || error.uncertain || !error.status || error.status === 408 || error.status >= 500),
      };
    if (op && outcome.keepPending) uncertainSlot = slotKey;
    if (inView()) {
      const suffix = outcome.kind === 'uncertain'
        ? ' 待核对：提交结果不明，再次点击沿同一决定核对，不会重复批准或派发。'
        : outcome.kind === 'conflict'
          ? ' 原调查批准存在回执冲突，已保留待核对状态。'
          : outcome.kind === 'principal-mismatch'
            ? ' 原调查批准已保留待核对状态，不能以其他主体重投。'
            : '。可刷新后查看最新进展。';
      showFeedback(error.message + suffix, 'error');
    }
  } finally {
    approving.delete(key);
    syncInFlightControls();
  }
  if (inView()) await refresh({reason: 'after-write', uncertainSlot});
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
    ['允许范围', linesOf(investigation.permissions)],
    ['待查问题', linesOf(investigation.questions)], ['目标工作树', investigation.target.path + '\n' + investigation.target.identity],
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
  const approvalKey = event.threadId + ':' + decisionId;
  if (writable && state === 'pending') {
    actions.append(submitButton(hostPermissions ? '批准宿主权限实跑' : '批准调查', true, approvalKey, submit));
  }
  else if (writable && state === 'approved' && !['delivered', 'awaiting-session'].includes(dispatch?.status)) {
    actions.append(submitButton('核对派发状态', false, approvalKey, submit));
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
    for (const option of arrayOf(request.options)) {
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
    return submitAnswer(form, request);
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
    if (!Array.isArray(values) || !values.length) continue;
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
          if (!canWrite() || hasInFlightMessage(event.threadId) || view.thread.threadId !== event.threadId) return;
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
  const label = kind === 'merge' ? '合并回执' : '部署回执';
  const href = safeHttpUrl(url);
  if (!href) return element('span', 'reference', label);
  const link = element('a', 'reference', label);
  link.href = href;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

// The alert identifies one manual retry. A lost HTTP reply or a second open tab reuses that key.
function renderWakeAlert(item, event) {
  const {wakeKey, deliveredAt, itemIds} = event.alert;
  const thread = view.thread;
  const threadId = thread.threadId;
  const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
  const task = String(thread.task);
  const subject = thread.issue == null ? '--task ' + (/^[a-z0-9][a-z0-9-]{0,127}$/.test(task) ? task : quote(task))
    : '--issue ' + (Number.isSafeInteger(thread.issue) ? thread.issue : quote(String(thread.issue)));
  const repo = /^[\w.-]+(\/[\w.-]+)?$/.test(thread.repository) ? thread.repository : quote(thread.repository);
  const target = thread.instanceId === undefined ? subject
    : `${subject} --project-id ${quote(thread.projectId)} --container ${quote(thread.containerId)} --instance ${quote(thread.instanceId)}`;
  const list = element('ul', 'options');
  list.append(...arrayOf(event.pendingItemIds ?? itemIds).map(id => element('li', '', id)));
  item.classList.add('wake-overdue');
  item.append(element('h3', 'delivery-title', '唤醒已送达，主会话认领超时'),
    element('p', 'text', '送达时间 · ' + timeOf(deliveredAt)), list,
    element('p', 'hint', '在原主会话交接时回读待办'),
    element('code', '', `npm run project -- communication read ${repo} ${target}`));
  if (event.wakeStatus === 'superseded' || event.wakeStatus === 'settled') {
    item.append(element('p', 'hint', event.wakeStatus === 'settled' ? '主会话已接手' : '已登记手动补发'));
    return;
  }
  if (!canWrite()) return;
  const slotKey = 'renudge:' + threadId + ':' + event.eventId;
  const button = element('button', '', '手动重发一次');
  button.type = 'button';
  button.dataset.renudge = event.eventId;
  button.disabled = pendingOps.get(slotKey)?.state === 'in-flight' || settledRenudges.has(slotKey);
  button.addEventListener('click', async () => {
    if (button.disabled || settledRenudges.has(slotKey) || !canWrite() || view.thread.threadId !== threadId) return;
    const source = threadId;
    const sourceEpoch = viewEpoch;
    const inView = () => threadId === source && viewEpoch === sourceEpoch;
    let op = pendingOps.get(slotKey);
    if (op) {
      if (op.state === 'in-flight') return;
      const check = inspectProjection(op, view);
      if (check.status === 'confirmed') {
        pendingOps.delete(slotKey);
        settledRenudges.add(slotKey);
        syncInFlightControls();
        if (inView()) showFeedback('手动唤醒已登记。', 'ok');
        return;
      }
      if (op.state === 'conflict') {
        if (inView()) showFeedback('原操作键存在结果冲突，待核对状态已保留，不能沿原键重试。', 'error');
        return;
      }
      if (op.state === 'principal-mismatch' || !actorMatchesForRetry(op, service)) {
        if (inView()) showFeedback('当前工作台授权主体已变化或无法核实，手动唤醒保留待核对状态。', 'error');
        return;
      }
    } else {
      op = {
        slotKey, kind: 'renudge', threadId: source, eventId: event.eventId, wakeKey,
        pathname: 'threads/' + source + '/re-nudge', method: 'POST',
        operationKey: 're-nudge-' + event.eventId, content: {wakeKey},
        payloadKey: JSON.stringify({wakeKey}), actor: actorOfService(service), state: 'in-flight',
      };
      pendingOps.set(slotKey, op);
    }
    op.state = 'in-flight';
    syncInFlightControls();
    let uncertainSlot = null;
    try {
      await sendOperation(op);
      pendingOps.delete(slotKey);
      settledRenudges.add(slotKey);
      if (inView()) showFeedback('手动唤醒已登记。', 'ok');
    } catch (error) {
      const outcome = settleOperationError(op, error);
      if (outcome.keepPending) uncertainSlot = slotKey;
      if (inView()) {
        const suffix = outcome.kind === 'uncertain'
          ? ' 待核对：提交结果不明，再次点击沿原告警键核对。'
          : outcome.kind === 'principal-mismatch'
            ? ' 原手动唤醒已保留待核对状态。'
            : outcome.kind === 'conflict'
              ? ' 原操作键存在结果冲突，已保留待核对状态。'
              : '';
        showFeedback(error.message + suffix, 'error');
      }
    }
    syncInFlightControls();
    if (inView()) await refresh({reason: 'after-write', uncertainSlot});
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
    evidence.dataset.detailKey = event.type + ':' + event.sequence;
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
    if (event.delivery.reviewGatePassedAt) {
      item.append(note(['发布前审查门禁已放行 · ' + timeOf(event.delivery.reviewGatePassedAt) + '。审查报告另行收件。']));
    }
    const githubBase = githubRepositoryUrl(repository);
    if (pr) {
      if (githubBase) {
        const link = element('a', '', 'PR #' + pr);
        link.href = githubBase + '/pull/' + encodeURIComponent(pr);
        item.append(link);
      } else {
        item.append(element('p', 'text', 'PR #' + pr));
      }
    }
    if (sha) item.append(element('p', 'text', '候选 SHA · ' + sha));
    if (mergeSha) {
      if (githubBase) {
        const link = element('a', '', '合并提交 · ' + mergeSha);
        link.href = githubBase + '/commit/' + encodeURIComponent(mergeSha);
        item.append(link);
      } else {
        item.append(element('p', 'text', '合并提交 · ' + mergeSha));
      }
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
    evidence.dataset.detailKey = event.type + ':' + event.sequence;
    evidence.append(element('summary', '', '委托回执与产物'), element('p', '', '原生邮件 ' + source.messageId + ' · 派发 ' + source.dispatchId));
    if (candidate) evidence.append(element('p', '', '候选 SHA ' + candidate.sha));
    if (arrayOf(outputs).length) {
      const artifacts = element('ul', 'options');
      artifacts.append(...arrayOf(outputs).map(output => element('li', '', (output.label ?? output.kind) + ' · ' + output.reference)));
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
      ...arrayOf(event.message.references).map(reference => referenceLabel(reference, references)),
      ...arrayOf(event.message.delivery?.receipts).map(deliveryLink),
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
      options.append(...arrayOf(request.options).map(option => element('li', '', option)));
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

async function submitMergeApproval(sourceThreadId, pr, sha) {
  if (!canWrite() || view?.thread?.threadId !== sourceThreadId) return;
  const sourceEpoch = viewEpoch;
  const inView = () => threadId === sourceThreadId && viewEpoch === sourceEpoch;
  const key = sourceThreadId + ':' + pr + ':' + sha;
  let current = mergeApprovals.get(key);
  if (!current || current.status === 'rejected') {
    current = {
      operationKey: crypto.randomUUID(),
      decisionId: 'merge-' + crypto.randomUUID(),
      pr,
      sha,
      actor: actorOfService(service),
      status: 'submitting',
      message: '正在核对原 Run 并提交合并批准…',
    };
    mergeApprovals.set(key, current);
  } else if (current.status === 'submitting' || current.status === 'accepted') {
    return;
  } else {
    if (!actorMatchesForRetry(current, service)) {
      showFeedback('当前工作台授权主体已变化或无法核实，原合并批准保留待核对状态，不能沿原决定重投。', 'error');
      return;
    }
    current.status = 'submitting';
    current.message = '正在沿原决定 ID（' + current.decisionId + '）重试合并批准…';
  }
  renderedActions = '';
  renderThreadActions(view.availableActions, view.thread, view.driveState, view.codeGovernanceSummary, view.decisionTarget);
  showFeedback(current.message);
  try {
    const receipt = await checked(await fetch('api/threads/' + sourceThreadId + '/merge-approvals', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        operationKey: current.operationKey,
        decisionId: current.decisionId,
        pr,
        sha,
      }),
    }));
    current.status = 'accepted';
    current.receipt = receipt;
    current.message = '已受理合并批准 · 决定 ID ' + receipt.decisionId + ' · PR #' + receipt.pr;
    if (inView()) {
      showFeedback('已受理合并批准（PR #' + receipt.pr + ' · 决定 ID ' + receipt.decisionId + '），原 Run 正在合并前复核。', 'ok');
    }
  } catch (error) {
    if (!error.status || error.status >= 500) {
      current.status = 'uncertain';
      current.message = '提交结果不明，再次点击将沿用同一决定 ID（' + current.decisionId + '）核对，不会重复批准。';
      if (inView()) {
        showFeedback(error.message + ' 提交结果不明，再次点击将沿用同一决定 ID 核对，不会重复批准。', 'error');
      }
    } else {
      current.status = 'rejected';
      current.message = error.message;
      if (inView()) {
        showFeedback(error.message + '。可刷新后查看最新进展。', 'error');
      }
    }
  }
  if (!inView()) return;
  renderedActions = '';
  if (view) renderThreadActions(view.availableActions, view.thread, view.driveState, view.codeGovernanceSummary, view.decisionTarget);
  await refresh({reason: 'after-write'});
}

async function submitReviewRiskAcceptance(sourceThreadId, sha, reasonInput) {
  if (!canWrite() || view?.thread?.threadId !== sourceThreadId) return;
  const sourceEpoch = viewEpoch;
  const inView = () => threadId === sourceThreadId && viewEpoch === sourceEpoch;
  const key = sourceThreadId + ':' + sha;
  let current = reviewRiskAcceptances.get(key);
  if (!current) {
    current = {
      sha,
      reason: '',
      status: 'idle',
      message: null,
    };
    reviewRiskAcceptances.set(key, current);
  }
  if (current.status === 'submitting' || current.status === 'accepted') return;
  if (current.status !== 'uncertain') {
    const rawReason = typeof reasonInput === 'string' ? reasonInput : (current.reason ?? '');
    current.reason = rawReason;
    current.submittedReason = rawReason;
    current.operationKey = crypto.randomUUID();
    current.decisionId = 'risk-' + crypto.randomUUID();
    current.status = 'submitting';
    current.message = '正在核对原 Run 并提交审查停损风险放行…';
  } else {
    current.status = 'submitting';
    current.message = '正在沿原决定 ID（' + current.decisionId + '）重试风险放行…';
  }
  renderedActions = '';
  renderThreadActions(view.availableActions, view.thread, view.driveState, view.codeGovernanceSummary, view.decisionTarget);
  showFeedback(current.message);
  try {
    const receipt = await checked(await fetch('api/threads/' + sourceThreadId + '/review-risk-acceptances', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        operationKey: current.operationKey,
        decisionId: current.decisionId,
        sha,
        reason: current.submittedReason,
      }),
    }));
    current.status = 'accepted';
    current.receipt = receipt;
    current.message = '已受理风险放行 · 决定 ID ' + receipt.decisionId + ' · 候选 ' + receipt.sha.slice(0, 12);
    if (inView()) {
      showFeedback('已受理审查停损风险放行（决定 ID ' + receipt.decisionId + '），原 Run 正在发布候选。', 'ok');
    }
  } catch (error) {
    if (!error.status || error.status >= 500) {
      current.status = 'uncertain';
      current.message = '提交结果不明，再次点击将沿用同一决定 ID（' + current.decisionId + '）核对，不会重复放行。';
      if (inView()) {
        showFeedback(error.message + ' 提交结果不明，再次点击将沿用同一决定 ID 核对，不会重复放行。', 'error');
      }
    } else {
      current.status = 'rejected';
      current.message = error.message;
      if (inView()) {
        showFeedback(error.message, 'error');
      }
    }
  }
  if (!inView()) return;
  renderedActions = '';
  if (view) renderThreadActions(view.availableActions, view.thread, view.driveState, view.codeGovernanceSummary, view.decisionTarget);
  await refresh({reason: 'after-write'});
}

const SHA40_RE = /^[a-f0-9]{40}$/;
const GATE_STATUS_LABELS = {pass: '通过', fail: '失败', error: '异常', warn: '告警', skipped: '跳过'};

function formatGovDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  return (ms / 1000).toFixed(1) + 's';
}

function safeGovernanceUrl(url, repo) {
  if (typeof url === 'string' && url.startsWith('/xieshu/repo-governance/')) return url;
  return '/xieshu/repo-governance/' + (typeof repo === 'string' && repo ? '?repository=' + encodeURIComponent(repo) : '');
}

// 仅接受与当前完整 40 位候选 SHA 精确匹配的代码治理摘要，SHA 不符时绝不展示旧回执绿灯。
function matchedGovernanceSummary(summary, expectedSha, repo) {
  if (!summary || typeof summary !== 'object' || typeof expectedSha !== 'string' || !SHA40_RE.test(expectedSha)) {
    return null;
  }
  if (summary.candidateSha !== expectedSha) return null;
  const rawReport = summary.report;
  const report = rawReport && typeof rawReport === 'object' &&
      rawReport.commitSha === expectedSha && Array.isArray(rawReport.gates)
    ? rawReport
    : null;
  const conflicts = Array.isArray(summary.conflicts)
    ? summary.conflicts.filter(item => item && typeof item === 'object' && typeof item.code === 'string')
    : [];
  if (!report && !conflicts.length) return null;
  return {
    candidateSha: expectedSha,
    governanceUrl: safeGovernanceUrl(summary.governanceUrl, summary.repository ?? repo),
    binding: summary.binding ?? null,
    report,
    conflicts,
  };
}

function renderGovernanceConflicts(conflicts, governanceUrl) {
  const box = element('div', 'code-governance-conflict');
  box.setAttribute('role', 'alert');
  box.setAttribute('data-governance-conflicts', 'true');
  const head = element('div', 'code-governance-conflict-head');
  head.append(element('strong', 'code-governance-conflict-title', '代码治理冲突警示 · 候选清单与控制端权威绑定不一致'));
  const link = element('a', 'code-governance-link', '前往治理中心核对');
  link.href = governanceUrl;
  link.setAttribute('data-governance-link', 'true');
  head.append(link);
  box.append(head);
  const items = element('ul', 'code-governance-conflict-list');
  for (const conflict of conflicts) {
    const row = element('li', 'code-governance-conflict-item');
    row.append(element('code', 'code-governance-code', conflict.code), ' ',
      element('span', '', conflict.message || conflict.code));
    items.append(row);
  }
  box.append(items);
  return box;
}

function renderGovernanceReportSummary(report, governanceUrl, binding, keepOpen) {
  const box = element('div', 'code-governance-summary');
  box.setAttribute('data-governance-report', 'true');
  const head = element('div', 'code-governance-summary-head');
  const warned = Number.isFinite(report.warned) ? report.warned : 0;
  const skipped = Number.isFinite(report.skipped) ? report.skipped : 0;
  const allPassed = report.total > 0 && report.passed === report.total && warned === 0 && skipped === 0;
  const tone = report.failed > 0 ? 'is-stopped' : allPassed ? 'is-enabled' : 'is-wait';
  const summaryText = `${report.passed}/${report.total} 门禁通过 · ${skipped} 跳过` +
    (warned > 0 ? ` · ${warned} 告警` : '') +
    ` · 耗时 ${formatGovDuration(report.durationMs)} · 匹配 SHA` +
    (report.failed > 0 ? ` · ${report.failed} 失败` : '');
  head.append(element('span', 'pill ' + tone, summaryText));
  if (binding?.tier) head.append(element('span', 'hint', '绑定档位 ' + binding.tier));
  const link = element('a', 'code-governance-link', '代码治理中心');
  link.href = governanceUrl;
  link.setAttribute('data-governance-link', 'true');
  head.append(link);
  box.append(head);

  const details = element('details', 'code-governance-details');
  details.open = Boolean(keepOpen);
  details.append(element('summary', '', `展开门禁明细（${report.gates.length} 项）`));
  const gateList = element('ul', 'code-governance-gate-list');
  for (const gate of report.gates) {
    const row = element('li', 'code-governance-gate-item');
    const gateTone = gate.status === 'pass' ? 'is-enabled'
      : gate.status === 'fail' || gate.status === 'error' ? 'is-stopped' : 'is-wait';
    row.append(
      element('code', 'reference', gate.id),
      element('span', 'pill ' + gateTone, GATE_STATUS_LABELS[gate.status] ?? gate.status),
      element('span', 'hint', formatGovDuration(gate.durationMs)),
    );
    if (gate.skipReason) row.append(element('span', 'hint', '原因：' + gate.skipReason));
    if (Array.isArray(gate.violations) && gate.violations.length) {
      row.append(element('span', 'hint merge-approval-status is-error', gate.violations[0].message || gate.violations[0].code));
    }
    gateList.append(row);
  }
  details.append(gateList);
  box.append(details);
  return box;
}

// 按服务端下发的 availableActions 渲染线程级操作区。
function renderThreadActions(availableActions, thread, driveState, codeGovernanceSummary, decisionTarget) {
  const actions = Array.isArray(availableActions) ? availableActions : [];
  const slot = byId('thread-actions');
  slot.dataset.availableActions = actions.join(',');
  const waiting = driveState?.waiting;
  const onBoard = decisionTarget === 'orchestration';
  function showBoardLink(panel) {
    slot.hidden = false;
    const link = element('a', 'button', '到编排看板核对当前 Run 与候选后办理');
    link.href = '/xieshu/orchestration/';
    panel.append(link);
    slot.replaceChildren(panel);
  }
  const canApproveMerge = (onBoard || actions.includes('merge-approval')) &&
    waiting?.kind === 'merge-approval' &&
    Number.isSafeInteger(waiting.pr) && waiting.pr > 0 &&
    typeof waiting.sha === 'string' && waiting.sha.length > 0;
  const canAcceptReviewRisk = (onBoard || actions.includes('review-risk-acceptance')) &&
    waiting?.kind === 'review-risk-decision' &&
    typeof waiting.sha === 'string' && waiting.sha.length > 0;
  slot.hidden = !actions.length && !canApproveMerge && !canAcceptReviewRisk;
  if (!canApproveMerge && !canAcceptReviewRisk) {
    renderedActions = '';
    slot.replaceChildren();
    return;
  }
  if (canApproveMerge) {
    const {pr, sha} = waiting;
    const key = thread.threadId + ':' + pr + ':' + sha;
    const current = mergeApprovals.get(key);
    const writable = canWrite();
    const gov = matchedGovernanceSummary(codeGovernanceSummary, sha, thread.repository);
    const signature = JSON.stringify(['merge-approval', thread.threadId, onBoard, actions, pr, sha, writable,
      current?.status ?? null, current?.decisionId ?? null, current?.message ?? null, gov]);
    if (signature === renderedActions) return;
    const wasDetailsOpen = Boolean(slot.querySelector('details.code-governance-details')?.open);
    renderedActions = signature;
    slot.replaceChildren();

    const panel = element('div', 'merge-approval-panel');
    if (gov?.conflicts.length) {
      panel.append(renderGovernanceConflicts(gov.conflicts, gov.governanceUrl));
    }
    if (gov?.report) {
      panel.append(renderGovernanceReportSummary(gov.report, gov.governanceUrl, gov.binding, wasDetailsOpen));
    }
    const meta = element('div', 'merge-approval-meta');
    meta.append(element('span', 'hint', '核对合并目标 '));
    const pull = element('a', '', 'PR #' + pr);
    pull.href = 'https://github.com/' + thread.repository + '/pull/' + pr;
    pull.target = '_blank';
    pull.rel = 'noopener noreferrer';
    meta.append(pull, element('span', 'hint', ' · 完整候选 SHA '), element('code', 'reference', sha));
    panel.append(meta);

    if (onBoard) return showBoardLink(panel);
    const controls = element('div', 'merge-approval-controls');
    const label = current?.status === 'submitting' ? '正在提交合并批准…'
      : current?.status === 'accepted' ? '已受理合并批准'
      : current?.status === 'uncertain' ? '沿原决定重试批准'
      : '批准合并';
    const button = element('button', 'btn primary', label);
    button.type = 'button';
    button.dataset.action = 'merge-approval';
    button.disabled = !writable || current?.status === 'submitting' || current?.status === 'accepted';
    button.addEventListener('click', () => {
      submitMergeApproval(thread.threadId, pr, sha);
    });
    const tone = current?.status === 'accepted' ? ' is-ok'
      : current?.status === 'uncertain' || current?.status === 'rejected' ? ' is-error' : '';
    const statusText = current?.message ?? '核对 PR 与完整候选 SHA 后提交，控制端将原子写入批准原件并通知原 Run。';
    controls.append(button, element('span', 'merge-approval-status hint' + tone, statusText));
    panel.append(controls);
    slot.append(panel);
    return;
  }

  const {sha} = waiting;
  const key = thread.threadId + ':' + sha;
  const current = reviewRiskAcceptances.get(key);
  const writable = canWrite();
  const signature = JSON.stringify(['review-risk-acceptance', thread.threadId, onBoard, actions, sha, writable,
    current?.status ?? null, current?.decisionId ?? null, current?.message ?? null]);
  if (signature === renderedActions) return;
  renderedActions = signature;
  slot.replaceChildren();

  const panel = element('div', 'review-risk-panel');
  const meta = element('div', 'review-risk-meta');
  meta.append(element('span', 'hint', '核对审查停损候选 · 完整候选 SHA '), element('code', 'reference', sha));
  panel.append(meta);

  if (onBoard) return showBoardLink(panel);
  const locked = current?.status === 'submitting' || current?.status === 'accepted' || current?.status === 'uncertain';
  const reasonField = element('textarea', 'field review-risk-reason');
  reasonField.rows = 2;
  reasonField.placeholder = '填写按风险接受放行的理由（不超过 1000 字符）';
  reasonField.setAttribute('aria-label', '审查停损风险放行理由');
  reasonField.dataset.action = 'review-risk-reason';
  reasonField.value = locked ? (current?.submittedReason ?? current?.reason ?? '') : (current?.reason ?? '');
  reasonField.disabled = !writable || locked;
  reasonField.addEventListener('input', () => {
    let entry = reviewRiskAcceptances.get(key);
    if (!entry) {
      entry = {sha, reason: '', status: 'idle', message: null};
      reviewRiskAcceptances.set(key, entry);
    }
    entry.reason = reasonField.value;
  });
  panel.append(reasonField);

  const controls = element('div', 'review-risk-controls');
  const label = current?.status === 'submitting' ? '正在提交风险放行…'
    : current?.status === 'accepted' ? '已受理风险放行'
    : current?.status === 'uncertain' ? '沿原决定重试放行'
    : '按风险放行';
  const button = element('button', 'btn primary', label);
  button.type = 'button';
  button.dataset.action = 'review-risk-acceptance';
  button.disabled = !writable || current?.status === 'submitting' || current?.status === 'accepted';
  button.addEventListener('click', () => {
    submitReviewRiskAcceptance(thread.threadId, sha, reasonField.value);
  });
  const tone = current?.status === 'accepted' ? ' is-ok'
    : current?.status === 'uncertain' || current?.status === 'rejected' ? ' is-error' : '';
  const statusText = current?.message ?? '核对完整候选 SHA 并填写理由后提交，控制端将向原 Run 发送风险接受放行决定。';
  controls.append(button, element('span', 'review-risk-status hint' + tone, statusText));
  panel.append(controls);
  slot.append(panel);
}

// 只有事件、读点或入口变化时才重建时间线；重建前收起未提交的草稿，重建后放回原处。
function renderThread() {
  section.hidden = !view;
  if (!view) {
    renderThreadActions([]);
    return;
  }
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
  const waitingLabel = !agentStopped && waitingLabelOf(driveState);
  const driveSignature = JSON.stringify([thread.threadId, driveLabel, waitingLabel, driveState?.reason, driveState?.waiting, agentStopped]);
  if (driveSignature !== renderedDrive) {
    renderedDrive = driveSignature;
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
  renderThreadActions(availableActions, thread, driveState, view.codeGovernanceSummary, view.decisionTarget);
  // 审批卡失效或等待原因变化时可以没有新事件。
  const signature = JSON.stringify([thread.threadId, thread.lastSequence, thread.readSequence, merged, thread.releasedAt,
    thread.capabilities, canWrite(),
    events.filter(event => event.type === 'claim-overdue').map(event => [event.sequence, event.wakeStatus, event.pendingItemIds]),
    investigations.map(card => [card.decisionId, card.status, card.dispatches.at(-1), card.waitingReason])]);
  if (signature === rendered) {
    syncInFlightControls();
    return;
  }
  rendered = signature;
  const focused = document.activeElement?.closest('form[data-request]')?.dataset.request;
  for (const form of timeline.querySelectorAll('form[data-request]')) {
    drafts.set(form.dataset.request, form.querySelector('textarea')?.value ?? form.querySelector('input:checked')?.value ?? '');
  }
  const openDetails = new Set([...timeline.querySelectorAll('details')]
    .filter(node => node.open && node.dataset.detailKey).map(node => node.dataset.detailKey));
  const latestDraft = events.findLast(event => event.type === 'draft.submitted');
  timeline.replaceChildren(...events.map(event => {
    try {
      return renderEvent(event, requests, references, latestDraft?.sequence, thread.readSequence, thread.repository);
    } catch (error) {
      // 单条历史事件缺字段时降级为错误行，不影响其余事件渲染。
      return element('li', 'event', '此事件渲染失败 · #' + event.sequence + ' · ' + (error?.message ?? '未知原因'));
    }
  }));
  for (const form of timeline.querySelectorAll('form[data-request]')) {
    const draft = drafts.get(form.dataset.request) ?? '';
    const textarea = form.querySelector('textarea');
    const fields = [...form.querySelectorAll('input, textarea')];
    if (textarea) textarea.value = draft;
    for (const radio of fields) {
      if (radio.type === 'radio') radio.checked = radio.value === draft;
    }
    if (form.dataset.request === focused) fields[0]?.focus();
  }
  for (const node of timeline.querySelectorAll('details')) {
    if (node.dataset.detailKey && openDetails.has(node.dataset.detailKey)) node.open = true;
  }
  syncInFlightControls();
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
    : service ? '' : '控制端沟通接口未启动或不可达。请在可信控制树运行：xieshu daemon';
  renderComposer();
}

function renderComposer() {
  const sending = hasInFlightMessage(threadId);
  const disabled = sending || !canWrite();
  messageText.disabled = sendButton.disabled = disabled;
  cancelProposal.disabled = sending;
  byId('draft-proposal').hidden = !proposal;
  byId('draft-proposal-label').textContent = proposal ? '提议修改草稿 v' + proposal.version + ' · 条目 ' + proposal.draftItem : '';
}

function renderThreads() {
  byId('thread-count').textContent = threads.length || '';
  const focusedId = list.contains(document.activeElement)
    ? document.activeElement.dataset.threadId : null;
  const replacement = threads.map(thread => {
    const button = element('button', 'thread-item' + (thread.agentStopped ? ' has-stopped-agent' : ''));
    button.type = 'button';
    button.setAttribute('data-thread-id', thread.threadId);
    button.setAttribute('aria-current', String(thread.threadId === threadId));
    button.append(element('span', 'thread-subject', subjectOf(thread)));
    const state = element('span', 'thread-state');
    if (readOnly(thread)) state.append(element('span', 'pill', '只读验收'));
    if (thread.agentStopped) state.append(element('span', 'pill is-stopped', '异常已停止'));
    const waitingLabel = waitingLabelOf(thread.driveState);
    if (waitingLabel) state.append(element('span', 'pill is-wait', waitingLabel));
    if (thread.openRequests) state.append(element('span', 'pill is-wait', thread.openRequests + ' 项待答'));
    if (thread.unread) state.append(element('span', 'count', thread.unread + ' 条待主 Agent 读取'));
    state.append(element('span', 'hint', timeOf(thread.updatedAt)));
    button.append(state, element('span', 'thread-session', '任务主会话 ' + thread.sessionId));
    button.addEventListener('click', () => openThread(thread.threadId));
    const item = element('li');
    item.append(button);
    return item;
  });
  list.replaceChildren(...replacement);
  if (focusedId) {
    replacement.find(item => item.querySelector('button')?.dataset.threadId === focusedId)
      ?.querySelector('button').focus({preventScroll: true});
  }
  threadEmpty.hidden = Boolean(threads.length);
  threadEmpty.textContent = !repository ? (service?.repositories?.length ? '请选择项目以查看事项。' : '尚未登记仓库。') : '该仓库的事项尚未绑定任务主会话。';
}

function runRefresh({report = false, reason = 'manual', uncertainSlot = null} = {}) {
  const seq = ++refreshSeq;
  const targetRepo = repository;
  const targetThread = threadId;
  const targetEpoch = viewEpoch;
  const viewKey = currentViewKey();
  const isCurrent = () => seq === refreshSeq && targetEpoch === viewEpoch
    && targetRepo === repository && targetThread === threadId;
  const promise = (async () => {
    try {
      const status = await readApi('service');
      if (!isCurrent()) return;
      const requested = targetRepo || new URLSearchParams(location.search).get('repository');
      const nextRepo = status.repositories.find(repo => repo.toLowerCase() === requested?.toLowerCase())
        ?? (globalThis.workbench || requested ? '' : status.repositories[0]) ?? '';
      const unavailableRepo = Boolean(requested && !nextRepo);
      const listed = nextRepo ? await readApi('threads?repository=' + encodeURIComponent(nextRepo)) : {threads: []};
      if (!isCurrent()) return;
      const detail = listed.threads.some(thread => thread.threadId === targetThread)
        ? await readApi('threads/' + targetThread) : null;
      if (!isCurrent()) return;

      repository = nextRepo;
      repositoryPicker.replaceChildren(...status.repositories.map(repo => new Option(repo, repo)));
      if (!repository) repositoryPicker.add(new Option('请选择项目', ''));
      repositoryPicker.value = repository;
      repositoryPicker.disabled = !status.repositories.length;
      service = status;
      threads = listed.threads;
      view = detail?.thread.threadId === targetThread ? detail : null;
      const url = new URL(location.href);
      for (const [key, value] of [['repository', repository], ['thread', threadId]]) {
        if (key === 'repository' && unavailableRepo) continue;
        if (value) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
      history.replaceState(null, '', url);
      const reconciled = reconcilePendingWithView(view, service);
      renderService();
      renderThreads();
      renderThread();
      if (unavailableRepo) {
        showFeedback('目标项目没有对话权限，请切换项目。', 'error');
      } else if (targetThread && !view) {
        showFeedback('所选事项未在该项目的授权清单中找到，请核对链接或重新选择。', 'error');
      } else if (uncertainSlot && reconciled.confirmedSlots.includes(uncertainSlot)) {
        showFeedback('这条提交已在时间线确认记录。', 'ok');
      } else if (uncertainSlot && reconciled.conflictSlots.includes(uncertainSlot)) {
        showFeedback('原操作键存在结果冲突，请核对时间线。', 'error');
      } else if (reconciled.confirmedSlots.length > 0 && reason !== 'after-write') {
        showFeedback('此前待核对的提交已在时间线确认记录。', 'ok');
      } else if (reconciled.conflictSlots.length > 0 && reason !== 'after-write') {
        showFeedback('原操作键存在结果冲突，请核对时间线。', 'error');
      } else if (report) {
        showFeedback();
      }
    } catch (error) {
      if (!isCurrent()) return;
      if (error.code === 'control-end-unavailable') {
        service = undefined;
        renderService();
        renderThread();
      }
      if (report) showFeedback(error.message, 'error');
    } finally {
      if (inFlightRefresh?.seq === seq) {
        inFlightRefresh = null;
        const next = queuedRefresh;
        queuedRefresh = null;
        if (next && seq === refreshSeq && targetEpoch === viewEpoch) {
          runRefresh({report: next.report, reason: 'manual'});
        }
      }
    }
  })();
  inFlightRefresh = {seq, viewKey, reason, promise};
  return promise;
}

function refresh({report = false, reason = 'manual', uncertainSlot = null} = {}) {
  const viewKey = currentViewKey();
  const forceNew = reason === 'navigate' || reason === 'after-write';
  if (!forceNew && inFlightRefresh && inFlightRefresh.viewKey === viewKey) {
    if (reason === 'poll') return inFlightRefresh.promise;
    queuedRefresh = {report: Boolean(queuedRefresh?.report || report)};
    return inFlightRefresh.promise;
  }
  if (forceNew) queuedRefresh = null;
  return runRefresh({report, reason, uncertainSlot});
}

function openThread(id) {
  viewEpoch++;
  invalidateStaleReads();
  drafts.clear();
  threadId = id;
  view = null;
  renderThread();
  rendered = '';
  renderedDrive = '';
  renderedActions = '';
  messageText.value = '';
  proposal = undefined;
  showFeedback();
  renderComposer();
  refresh({report: true, reason: 'navigate'});
}

async function submitAnswer(form, request) {
  if (!canWrite() || !view.requests.some(item => item.requestId === request.requestId && item.stage === 'open')) return;
  const textarea = form.querySelector('textarea');
  const picked = textarea?.value.trim() ?? form.querySelector('input:checked')?.value;
  if (!picked) return showFeedback(request.kind === 'choice' ? '请先选择一个选项。' : '请先填写答复。', 'error');
  drafts.set(request.requestId, picked);
  const source = threadId;
  const sourceEpoch = viewEpoch;
  const inView = () => threadId === source && viewEpoch === sourceEpoch;
  const content = {answer: request.kind === 'choice' ? {option: picked} : {text: picked}};
  const payloadKey = JSON.stringify(content);
  const slotKey = 'answer:' + source + ':' + request.requestId;

  let op = pendingOps.get(slotKey);
  if (op) {
    if (op.state === 'in-flight') return;
    const check = inspectProjection(op, view);
    if (check.status === 'confirmed') {
      pendingOps.delete(slotKey);
      drafts.delete(request.requestId);
      if (inView()) showFeedback('这份答复此前已保存。任务主 Agent 读取后会在这里显示。', 'ok');
      await refresh({reason: 'after-write'});
      return;
    }
    if (check.status === 'closed-elsewhere') {
      pendingOps.delete(slotKey);
      drafts.delete(request.requestId);
      if (inView()) showFeedback('该请求已由其他入口处理或关闭。', 'error');
      await refresh({reason: 'after-write'});
      return;
    }
    if (check.status === 'conflict' || op.state === 'conflict') {
      op.state = 'conflict';
      if (inView()) showFeedback('原操作键存在结果冲突，待核对状态已保留，不能沿原键重试。', 'error');
      return;
    }
    if (op.payloadKey !== payloadKey) {
      if (inView()) showFeedback('该请求存在待核对的答复，不能更换内容重投；请先刷新核对或按原内容重试。', 'error');
      return;
    }
    if (op.state === 'principal-mismatch' || !actorMatchesForRetry(op, service)) {
      if (inView()) showFeedback('当前工作台授权主体已变化或无法核实，原答复保留待核对状态，不能沿原键重发。', 'error');
      return;
    }
  } else {
    op = {
      slotKey, kind: 'answer', threadId: source, requestId: request.requestId,
      pathname: 'threads/' + source + '/input-requests/' + request.requestId + '/answer',
      method: 'PUT', operationKey: crypto.randomUUID(), content, payloadKey,
      actor: actorOfService(service), state: 'in-flight',
    };
    pendingOps.set(slotKey, op);
  }
  op.state = 'in-flight';
  syncInFlightControls();
  let uncertainSlot = null;
  try {
    const receipt = await sendOperation(op);
    pendingOps.delete(slotKey);
    drafts.delete(request.requestId);
    if (inView()) {
      showFeedback((receipt.duplicate ? '这份答复此前已保存。' : '答复已保存。') + '任务主 Agent 读取后会在这里显示。', 'ok');
    }
  } catch (error) {
    const outcome = settleOperationError(op, error);
    if (outcome.keepPending) uncertainSlot = slotKey;
    // 明确拒绝的 409 表示这份答复已无法受理：请求状态或固定目标变了，旧草稿不再保留。
    if (!outcome.keepPending && error.status === 409) {
      drafts.delete(request.requestId);
      if (inView()) {
        form.remove();
        timeline.querySelector('form[data-request="' + request.requestId + '"]')?.remove();
      }
    }
    if (inView()) {
      const suffix = outcome.kind === 'uncertain'
        ? ' 待核对：提交结果不明，再次提交同一内容不会重复记录。'
        : outcome.kind === 'principal-mismatch'
          ? ' 原答复已保留待核对状态，不能沿原键重发。'
          : outcome.kind === 'conflict'
            ? ' 原操作键存在结果冲突，已保留待核对状态。'
            : '。可刷新后查看最新进展。';
      showFeedback(error.message + suffix, 'error');
    }
  }
  syncInFlightControls();
  if (inView()) await refresh({reason: 'after-write', uncertainSlot});
}

byId('composer').addEventListener('submit', async event => {
  event.preventDefault();
  const text = messageText.value.trim();
  if (!text || messageText.disabled || !canWrite()) return;
  const source = threadId;
  const sourceEpoch = viewEpoch;
  if (hasInFlightMessage(source)) return;
  const inView = () => threadId === source && viewEpoch === sourceEpoch;
  const target = proposal;
  const content = target ? {text, replyTo: target.replyTo, draftItem: target.draftItem} : {text};
  const payloadKey = JSON.stringify(content);
  const slotKey = 'message:' + source + ':' + payloadKey;

  let op = pendingOps.get(slotKey);
  if (op) {
    if (op.state === 'in-flight') return;
    const check = inspectProjection(op, view);
    if (check.status === 'confirmed') {
      pendingOps.delete(slotKey);
      if (inView() && messageText.value.trim() === text && proposal === target) {
        messageText.value = '';
        proposal = undefined;
        renderComposer();
      }
      if (inView()) showFeedback('这条消息此前已记录。任务主 Agent 下次运行时读回。', 'ok');
      if (inView()) await refresh({reason: 'after-write'});
      return;
    }
    if (check.status === 'conflict' || op.state === 'conflict') {
      op.state = 'conflict';
      if (inView()) showFeedback('原操作键存在结果冲突，待核对状态已保留，不能沿原键重试。', 'error');
      return;
    }
    if (op.state === 'principal-mismatch' || !actorMatchesForRetry(op, service)) {
      if (inView()) showFeedback('当前工作台授权主体已变化或无法核实，原留言保留待核对状态，不能沿原键重发。', 'error');
      return;
    }
  } else {
    op = {
      slotKey, kind: 'message', threadId: source,
      pathname: 'threads/' + source + '/messages', method: 'POST',
      operationKey: crypto.randomUUID(), content, payloadKey,
      actor: actorOfService(service), state: 'in-flight',
    };
    pendingOps.set(slotKey, op);
  }
  op.state = 'in-flight';
  renderComposer();
  let uncertainSlot = null;
  try {
    const receipt = await sendOperation(op);
    pendingOps.delete(slotKey);
    if (inView()) {
      if (messageText.value.trim() === text && proposal === target) {
        messageText.value = '';
        proposal = undefined;
      }
      showFeedback((receipt.duplicate ? '这条消息此前已记录。' : '消息已记录。') + '任务主 Agent 下次运行时读回。', 'ok');
    }
  } catch (error) {
    const outcome = settleOperationError(op, error);
    if (outcome.keepPending) uncertainSlot = slotKey;
    if (inView()) {
      const suffix = outcome.kind === 'uncertain'
        ? ' 待核对：提交结果不明，再次提交同一内容不会重复记录。'
        : outcome.kind === 'principal-mismatch'
          ? ' 原留言已保留待核对状态，不能沿原键重发。'
          : outcome.kind === 'conflict'
            ? ' 原操作键存在结果冲突，已保留待核对状态。'
            : '';
      showFeedback(error.message + suffix, 'error');
    }
  }
  renderComposer();
  if (inView()) await refresh({reason: 'after-write', uncertainSlot});
});

cancelProposal.addEventListener('click', () => {
  proposal = undefined;
  renderComposer();
  showFeedback('已取消关联草稿条目，发送后将作为普通留言。');
});

repositoryPicker.addEventListener('change', () => {
  viewEpoch++;
  invalidateStaleReads();
  if (globalThis.workbench) return location.assign(workbench.href('communication',repositoryPicker.value));
  repository = repositoryPicker.value;
  threadId = '';
  view = null;
  threads = [];
  renderThread();
  renderThreads();
  drafts.clear();
  rendered = '';
  renderedDrive = '';
  renderedActions = '';
  messageText.value = '';
  proposal = undefined;
  showFeedback();
  renderComposer();
  refresh({report: true, reason: 'navigate'});
});
refreshButton.addEventListener('click', () => refresh({report: true, reason: 'manual'}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh({reason: 'visible'});
});
setInterval(() => {
  if (document.visibilityState === 'visible') refresh({reason: 'poll'});
}, 3000);
refresh({report: true, reason: 'navigate'});
