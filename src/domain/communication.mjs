import { createHash } from 'node:crypto';
import { createClarificationDraft } from './clarification-draft.mjs';
import { issueTaskId } from './issue-task.mjs';
import { isValidRepository } from './project.mjs';
import { AGENT_STOP_REASONS } from './main-agent-drive.mjs';

export const COMMUNICATION_SCHEMA_VERSION = 1;
// 调查事件沿同一决定串在任务对话里：一张审批卡，其后是控制端追加的批准、派发与结果回执。
export const COMMUNICATION_EVENT_TYPES = Object.freeze(['draft.submitted', 'message.recorded', 'input.requested', 'input.resolved',
  'input.closed', 'worker.reported', 'worker.received', 'worker.alerted', 'investigation.previewed', 'investigation.approved',
  'investigation.dispatched', 'investigation.recorded', 'agent.paused', 'agent.stopped', 'claim-overdue', 'review.reported', 'delivery.changed']);
export const REQUEST_KINDS = Object.freeze(['clarification', 'choice']);
export const CLOSE_REASONS = Object.freeze(['withdrawn', 'replaced', 'target-invalid']);
// 用户事件保留实际入口，外部来源另记 principal。
export const USER_ENTRIES = Object.freeze(['workbench', 'main-agent']);
export const REFERENCE_KINDS = Object.freeze(['investigation-decision', 'issue-approval']);
export const REQUEST_STAGES = Object.freeze(['open', 'saved', 'read', 'result', 'closed']);
export const SESSION_ID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,127}$/;
export const COMMUNICATION_TEXT_LIMIT = 20_000;
const CONTEXT_EXCERPT = 2000;

const ENTRY_LABELS = { workbench: '工作台', 'main-agent': '主 Agent 会话' };
const REASON_LABELS = { withdrawn: '主 Agent 撤回', replaced: '已被新请求替换', 'target-invalid': '固定的正式记录已失效' };

export function communicationError(status, code, message, details = {}) {
  return Object.assign(new Error(message), { status, code, ...details });
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// 调用方只提交约定字段，未知字段一律拒绝，避免把意图之外的内容记入事件。
export function onlyFields(input, fields, label) {
  if (!isRecord(input)) throw communicationError(400, 'invalid-body', `${label}须为 JSON 对象`);
  if (Object.keys(input).some(key => !fields.includes(key))) {
    throw communicationError(400, 'unknown-field', `${label}含未知字段`);
  }
  return input;
}

function text(value, label, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > COMMUNICATION_TEXT_LIMIT) {
    throw communicationError(400, 'invalid-text', `${label}须为不超过 ${COMMUNICATION_TEXT_LIMIT} 字符的文本`);
  }
  return value.trim();
}

function sequence(value, label, { allowZero = false } = {}) {
  if (!Number.isSafeInteger(value) || value < (allowZero ? 0 : 1)) {
    throw communicationError(400, 'invalid-sequence', `${label}须为事件序号`);
  }
  return value;
}

function identifier(value, label, maxLength = 128) {
  if (typeof value !== 'string' || value.length > maxLength || !IDENTIFIER_PATTERN.test(value)) {
    throw communicationError(400, 'invalid-identifier', `${label}须为 1 至 ${maxLength} 位字母、数字或 . _ : -`);
  }
  return value;
}

// A dot reserves a namespace outside both legacy task names and issueTaskId.
function scopedThreadId(kind, tuple) {
  return kind + '.' + createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
}

export function communicationRepository(repository) {
  if (!isValidRepository(repository)) throw communicationError(400, 'invalid-repository', '仓库须为有效的 owner/repo');
  return repository.toLowerCase();
}

export function communicationThreadId(repository, { issue, task, projectId, containerId, instanceId } = {}) {
  const owner = communicationRepository(repository);
  const hasIssue = Number.isSafeInteger(issue) && issue > 0 && task === undefined;
  const hasTask = typeof task === 'string' && TASK_ID_PATTERN.test(task) && issue === undefined;
  if (!hasIssue && !hasTask) throw communicationError(400, 'invalid-subject', '事项须指定一个工单编号或一个独立任务 ID');

  const tuple = [projectId, containerId, instanceId];
  if (tuple.some(value => value !== undefined)) {
    if (!tuple.every(value => typeof value === 'string' && value.trim() && value === value.trim())) {
      throw communicationError(400, 'invalid-instance', '实例须同时指定 projectId、containerId 与 instanceId');
    }
    return { threadId: scopedThreadId('instance', tuple), repository: owner, issue: issue ?? null, task: task ?? null,
      projectId, containerId, instanceId };
  }
  if (hasIssue) return { threadId: issueTaskId(owner, issue), repository: owner, issue, task: null };

  // The delivery task name is also a CLI alias for the default issue thread.
  const issueNumber = Number(/^issue-([1-9]\d*)-[a-f0-9]{24}$/.exec(task)?.[1]);
  if (Number.isSafeInteger(issueNumber) && issueTaskId(owner, issueNumber) === task) {
    return { threadId: task, repository: owner, issue: issueNumber, task: null };
  }
  return { threadId: scopedThreadId('task', [owner, task]), repository: owner, issue: null, task };
}

export function communicationSubject(thread) {
  return thread.issue === null ? `${thread.repository} 任务 ${thread.task}` : `${thread.repository}#${thread.issue}`;
}

// 策略与事件来源分开，定稿、开工和历史配置都不改变受理入口。
export function communicationEntry() {
  return 'parallel';
}

// 任务对话页面挂在工作台宿主上，按仓库和线程直达该事项。
export function workbenchThreadUrl(repository, threadId, origin = 'http://127.0.0.1:4328') {
  return `${origin}/xieshu/communication/?repository=${encodeURIComponent(repository)}&thread=${encodeURIComponent(threadId)}`;
}

export function normalizeSessionId(session) {
  if (typeof session !== 'string' || !SESSION_ID_PATTERN.test(session)) {
    throw communicationError(400, 'invalid-session', '任务主会话 ID 须为 UUID');
  }
  return session.toLowerCase();
}

export function validateOperationKey(operationKey, maxLength) {
  return identifier(operationKey, '操作键', maxLength);
}

export function validateDecisionKey(key) {
  return identifier(key, '事项决定键');
}

export function validatePrincipal(principal) {
  return identifier(principal, '授权主体标识');
}

export function validThreadId(threadId) {
  return typeof threadId === 'string' && (TASK_ID_PATTERN.test(threadId) || /^(task|instance)\.[a-f0-9]{64}$/.test(threadId));
}

export function normalizeReference(reference) {
  if (!isRecord(reference) || !REFERENCE_KINDS.includes(reference.kind) || Object.keys(reference).some(key => key !== 'kind' && key !== 'id')) {
    throw communicationError(400, 'invalid-reference', '引用须为 {kind, id}，kind 为 investigation-decision 或 issue-approval');
  }
  return { kind: reference.kind, id: identifier(reference.id, '引用 ID') };
}

// 解析 `kind:id` 形式的命令行引用。
export function parseReference(value) {
  const separator = value.indexOf(':');
  return normalizeReference({ kind: value.slice(0, separator), id: value.slice(separator + 1) });
}

export function normalizeIssueDraft(input) {
  onlyFields(input, ['repository', 'issue', 'projectId', 'containerId', 'instanceId', 'operationKey', 'expectedVersion', 'draft', 'replyTo'], '草稿提交');
  const source = onlyFields(input.draft, ['title', 'context', 'goal', 'boundaries', 'examples', 'items'], '草稿');
  if (Array.isArray(source.items)) {
    for (const item of source.items) onlyFields(item, ['id', 'status', 'text'], '草稿条目');
  }
  let draft;
  try {
    draft = createClarificationDraft(source);
  } catch (error) {
    throw communicationError(400, 'invalid-draft', error.message);
  }
  return {
    expectedVersion: input.expectedVersion === null ? null : sequence(input.expectedVersion, '草稿基准版本'),
    draft: {
      title: text(draft.title, '草稿标题'),
      context: text(draft.context, '背景', { allowEmpty: true }),
      goal: text(draft.goal, '目标'),
      boundaries: draft.boundaries.map(value => text(value, '范围')),
      examples: draft.examples.map(value => text(value, '例子')),
      items: draft.items.map(item => ({ ...item, text: text(item.text, '草稿条目') })),
    },
    replyTo: input.replyTo == null ? null : sequence(input.replyTo, '回复的事件序号'),
  };
}

function deliveryReceipt(input) {
  const { kind, url } = onlyFields(input, ['kind', 'url'], '业务回执');
  let link;
  try { link = new URL(text(url, '回执链接')); } catch { /* 拒绝无效链接 */ }
  if (!['merge', 'deployment'].includes(kind) || !link || !['https:', 'http:'].includes(link.protocol) || link.username || link.password) {
    throw communicationError(400, 'invalid-delivery-receipt', '业务回执须包含 merge 或 deployment 种类及 HTTP(S) 原始记录链接');
  }
  return { kind, url: link.href };
}

export function parseDeliveryReceipt(value) {
  const separator = value.indexOf(':');
  return deliveryReceipt({ kind: value.slice(0, separator), url: value.slice(separator + 1) });
}

function normalizeDelivery(delivery) {
  const { receipts } = onlyFields(delivery, ['receipts'], '交付结果');
  if (!Array.isArray(receipts) || receipts.length > 8) {
    throw communicationError(400, 'invalid-delivery-receipt', '交付结果的 receipts 须为数组，最多引用 8 条回执');
  }
  return { receipts: receipts.map(deliveryReceipt) };
}

export function normalizeMessage(input) {
  onlyFields(input, ['operationKey', 'text', 'replyTo', 'references', 'draftItem', 'delivery', 'expectedPrincipal'], '消息');
  const references = input.references ?? [];
  if (!Array.isArray(references) || references.length > 8) {
    throw communicationError(400, 'invalid-reference', '消息最多引用 8 条正式记录');
  }
  return {
    text: text(input.text, '消息'),
    replyTo: input.replyTo == null ? null : sequence(input.replyTo, '回复的事件序号'),
    references: references.map(normalizeReference),
    ...(input.draftItem !== undefined ? { draftItem: identifier(input.draftItem, '草稿条目编号') } : {}),
    ...(input.delivery !== undefined ? { delivery: normalizeDelivery(input.delivery) } : {}),
  };
}

export function normalizeRequest(input) {
  onlyFields(input, ['operationKey', 'kind', 'question', 'options', 'target', 'decisionKey'], '待答问题');
  if (!REQUEST_KINDS.includes(input.kind)) throw communicationError(400, 'invalid-kind', '请求种类须为 clarification 或 choice');
  const request = { kind: input.kind, question: text(input.question, '问题'), options: [], target: null };
  if (input.kind === 'choice') {
    if (!Array.isArray(input.options) || input.options.length < 2 || input.options.length > 12) {
      throw communicationError(400, 'invalid-options', '选择题须提供 2 至 12 个选项');
    }
    request.options = input.options.map(option => text(option, '选项'));
    if (new Set(request.options).size !== request.options.length) {
      throw communicationError(400, 'invalid-options', '选择题的选项不能重复');
    }
  } else if (input.options !== undefined && (!Array.isArray(input.options) || input.options.length)) {
    throw communicationError(400, 'invalid-options', '澄清问题不携带选项');
  }
  if (input.target != null) request.target = normalizeReference(input.target);
  if (input.decisionKey !== undefined) request.decisionKey = validateDecisionKey(input.decisionKey);
  return request;
}

// 澄清问题答复自由文本，选择题答复须落在该请求的候选内；两者都只受理一次。
export function normalizeAnswer(answer, request) {
  if (!isRecord(answer)) throw communicationError(400, 'invalid-answer', '答复须为 JSON 对象');
  const keys = Object.keys(answer);
  if (request.kind === 'choice') {
    if (keys.length !== 1 || keys[0] !== 'option') throw communicationError(400, 'invalid-answer', '选择题答复只接受 option');
    if (!request.options.includes(answer.option)) throw communicationError(400, 'invalid-answer', '选项不在该请求的候选内');
    return { type: 'choice', option: answer.option };
  }
  if (keys.length !== 1 || keys[0] !== 'text') throw communicationError(400, 'invalid-answer', '澄清答复只接受 text');
  return { type: 'text', text: text(answer.text, '答复') };
}

export function normalizeClosure(input) {
  onlyFields(input, ['operationKey', 'reason', 'replacement', 'detail'], '关闭请求');
  if (!CLOSE_REASONS.includes(input.reason)) {
    throw communicationError(400, 'invalid-reason', '关闭原因须为 withdrawn、replaced 或 target-invalid');
  }
  const closure = { reason: input.reason, replacement: null, detail: '' };
  if (input.reason === 'replaced') closure.replacement = identifier(input.replacement, '新请求 ID');
  else if (input.replacement !== undefined) throw communicationError(400, 'invalid-replacement', '只有替换时携带新请求 ID');
  if (input.detail !== undefined) closure.detail = text(input.detail, '关闭说明', { allowEmpty: true });
  return closure;
}

export function normalizeAgentPause(input) {
  onlyFields(input, ['operationKey', 'reason'], '主 Agent 阻塞申报');
  return {reason: text(input.reason, '阻塞原因')};
}

export function normalizeAgentStop(input) {
  const {fingerprint, reason} = onlyFields(input, ['operationKey', 'fingerprint', 'reason'], '主 Agent 停止报告');
  if (!AGENT_STOP_REASONS.includes(reason) || typeof fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw communicationError(400, 'invalid-agent-stop', '停止报告须带当前推进状态指纹与停止原因');
  }
  return {fingerprint, reason};
}

function answerText(answer) {
  return answer.type === 'choice' ? `选择「${answer.option}」` : answer.text;
}

function excerpt(value) {
  return value.length > CONTEXT_EXCERPT ? value.slice(0, CONTEXT_EXCERPT) + '…（全文见 communication show）' : value;
}

// 请求状态是事件序列上的投影：一条请求只接受一次终结结果，答复之后带 replyTo 的主 Agent 消息是它的结果。
export function projectCommunication(events, { readSequence = 0 } = {}) {
  const requests = [];
  const byId = new Map();
  for (const event of events) {
    if (event.type === 'input.requested') {
      const { requestId, ...content } = event.request;
      const request = { requestId, ...content, sequence: event.sequence, at: event.at, actor: event.actor,
        state: 'open', answer: null, resolution: null, closure: null, result: null };
      requests.push(request);
      byId.set(requestId, request);
    } else if (event.type === 'input.resolved' || event.type === 'input.closed') {
      const request = byId.get(event.resolution?.requestId ?? event.closure?.requestId);
      // 领域层不受理序列之外的终结事件，控制端也不会写入；投影保持首次终结结果。
      if (!request || request.state !== 'open') continue;
      const settled = { sequence: event.sequence, at: event.at, actor: event.actor };
      if (event.type === 'input.resolved') {
        Object.assign(request, { state: 'resolved', answer: event.resolution.answer, resolution: settled });
      } else {
        const { reason, replacement, detail } = event.closure;
        Object.assign(request, { state: 'closed', closure: { ...settled, reason, replacement, detail } });
      }
    } else if (event.actor.role === 'agent' && (event.type === 'message.recorded' || event.type === 'draft.submitted')) {
      const replyTo = (event.message ?? event.draft).replyTo;
      const target = replyTo != null && requests.find(item => item.resolution?.sequence === replyTo || item.sequence === replyTo);
      if (target && !target.result) target.result = { sequence: event.sequence };
    }
  }
  const lastSequence = events.at(-1)?.sequence ?? 0;
  const receivedReports = new Set(events.filter(event => event.type === 'worker.received').map(event => event.reception.reportSequence));
  return {
    requests,
    lastSequence,
    pending: events.filter(event => event.sequence > readSequence &&
      (event.actor.role !== 'agent' || (event.notice && event.type === 'message.recorded')) &&
      !(event.type === 'message.recorded' && event.actor.role === 'control') && !event.timelineOnly &&
      !['agent.stopped', 'claim-overdue'].includes(event.type) && !receivedReports.has(event.sequence)),
  };
}

// 用户答复走到哪一步：待答、已保存待读取、主 Agent 已读、已回传结果，或已关闭。
export function requestStage(request, readSequence) {
  if (request.state === 'open' || request.state === 'closed') return request.state;
  if (request.result) return 'result';
  return request.resolution.sequence <= readSequence ? 'read' : 'saved';
}

// Keep generated shell commands on the bound instance even when multiple businesses share an issue.
export function communicationTargetArgs(thread) {
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const argument = String(thread.issue ?? thread.task);
  const value = TASK_ID_PATTERN.test(argument) ? argument : quote(argument);
  const subject = thread.issue === null ? `--task ${value}` : `--issue ${value}`;
  if (thread.instanceId === undefined) return subject;
  return `${subject} --project-id ${quote(thread.projectId)} --container-id ${quote(thread.containerId)} --instance-id ${quote(thread.instanceId)}`;
}

// 待裁决状态来自当前业务投影。已读事件不会吞掉仍待处理的提醒，阶段变化后不再提示。
function waitingReminder(waiting) {
  if (waiting?.kind === 'investigation-approval') {
    return `调查 \`${waiting.id}\` 待批准。请回读整版预览和范围，操作员可在工作台审批卡或原主会话明确批准。`;
  }
  if (waiting?.kind === 'merge-approval') {
    const pr = waiting.pr ? `PR #${waiting.pr}` : '原 PR';
    return `等待人工合并批准。请核对本仓库的 ${pr} 和完整候选 SHA${waiting.sha ? ' ' + waiting.sha : ''}。普通留言不能替代批准。`;
  }
  if (waiting?.kind === 'review-risk-decision') {
    return `审查停损，等待维护者裁决。请核对完整候选 SHA${waiting.sha ? ' ' + waiting.sha : ''} 及原审查记录。`;
  }
  return '';
}

// 会话 Hook 注入的上下文：读回的用户沟通、仍在待答的请求、当前入口与回传命令。
export function buildCommunicationContext({ thread, controlRoot, pending = [], openRequests = [], waiting, includeEventActions = true }) {
  const reminder = waitingReminder(waiting);
  if (!pending.length && !openRequests.length && !reminder) return '';
  const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const prefix = controlRoot ? `npm --prefix ${quote(controlRoot)} run --silent project --` : 'npm run --silent project --';
  const target = communicationTargetArgs(thread);
  const lines = [
    `[xieshu:communication:active repo=${thread.repository} thread=${thread.threadId}]`,
    `本会话是事项 \`${communicationSubject(thread)}\` 的任务主 Agent，线程 \`${thread.threadId}\`。协枢取回了下方沟通。实际收到后显式确认；中断后可沿原读点重读。`,
  ];
  let needsRead = false;
  for (const event of pending) {
    if (event.type === 'message.recorded') {
      if (event.message.text.length > CONTEXT_EXCERPT || event.message.references?.length) needsRead = true;
      if (event.notice) {
        lines.push(`- 事件 #${event.sequence} 交付通知（报告 #${event.notice.reportSequence}）：${excerpt(event.message.text)}`);
        continue;
      }
      const reply = event.message.draftItem ? `（提议修改事件 #${event.message.replyTo} 的草稿条目 ${event.message.draftItem}）`
        : event.message.replyTo === null ? '' : `（回复事件 #${event.message.replyTo}）`;
      lines.push(`- 事件 #${event.sequence} 用户消息${reply}，来自${ENTRY_LABELS[event.actor.entry] ?? event.actor.principal ?? '登记来源'}：${excerpt(event.message.text)}`);
    } else if (event.type === 'input.resolved') {
      const answer = answerText(event.resolution.answer);
      if (answer.length > CONTEXT_EXCERPT) needsRead = true;
      lines.push(`- 事件 #${event.sequence} 用户答复了请求 \`${event.resolution.requestId}\`（事件 #${event.resolution.requestSequence}）：${excerpt(answer)}`);
    } else if (event.type === 'input.closed') {
      const { requestId, reason, detail } = event.closure;
      lines.push(`- 事件 #${event.sequence} 请求 \`${requestId}\` 已关闭（${REASON_LABELS[reason] ?? reason}）${detail ? '：' + detail : ''}`);
    } else if (event.type === 'review.reported') {
      lines.push(`- 事件 #${event.sequence} 独立审查已交回，委托 ${event.review.delegationId}，候选 ${event.review.sha}。请回读委托结论并确认已读。`);
    } else if (event.type === 'delivery.changed') {
      const {phase, pr, sha, mergeSha} = event.delivery;
      const evidence = [pr && `PR #${pr}`, sha && `候选 SHA ${sha}`, mergeSha && `合并提交 ${mergeSha}`].filter(Boolean);
      lines.push(`- 事件 #${event.sequence} 交付状态更新为 ${[phase, ...evidence].join('，')}，请回读原交付记录。`);
    } else if (event.type === 'worker.reported') {
      lines.push(`- 事件 #${event.sequence} 本单 Worker 报告 \`${event.report.state}\`，原委托 \`${event.report.delegationId}\`。`);
    } else if (event.type === 'investigation.approved') {
      const {decisionId, previewSequence, source} = event.investigationApproval;
      const approver = source?.type === 'operator-main-agent' ? ENTRY_LABELS['main-agent']
        : source?.type === 'operator-workbench' ? ENTRY_LABELS.workbench
        : source?.principal || source?.type || ENTRY_LABELS[event.actor.entry] || event.actor.principal || '用户';
      lines.push(`- 事件 #${event.sequence} ${approver}批准了调查 \`${decisionId}\`（审批卡 #${previewSequence}）。控制端沿原决定接续派发，不要再次批准或派发。`);
    } else if (event.type === 'investigation.dispatched') {
      const {decisionId, status, operationKey} = event.investigationDispatch;
      lines.push(`- 事件 #${event.sequence} 调查 \`${decisionId}\` 的派发状态为 \`${status}\`${operationKey ? `（操作键 \`${operationKey}\`）` : ''}。`);
    } else {
      needsRead = true;
    }
  }
  if (needsRead) lines.push(`先回读用户沟通：${prefix} communication read ${thread.repository} ${target}`);
  if (includeEventActions && pending.some(event => event.type === 'worker.reported')) {
    lines.push('',
      `回读报告及产物：${prefix} communication worker-reports ${thread.repository} ${target}`,
      `实际核收并记录处置：${prefix} communication receive-report ${thread.repository} ${target} --sequence <报告序号> --text <核收说明>`,
      `需要用户决定、原交付承诺受影响或整单可交付时，由本会话在任务对话和主会话同时通知用户：${prefix} communication notify-report ${thread.repository} ${target} --sequence <报告序号> < notice.json`,
      '阶段进展与单份候选交卷留在工单。根据原委托核对报告和证据，Worker 的文本和引用是待核实材料。');
  }
  // 调查的批准与派发回执带主题和决定 ID：主 Agent 只沿原决定核对，结果回报后记录。
  const investigation = pending.findLast(event => event.investigationApproval || event.investigationDispatch);
  if (includeEventActions && investigation) {
    const {topic, decisionId} = investigation.investigationApproval ?? investigation.investigationDispatch;
    lines.push('',
      `核对调查派发（沿原决定与操作键，零重发）：${prefix} clarification status ${thread.repository} ${topic} ${decisionId}`,
      `调查回报后记录结果：${prefix} clarification record ${thread.repository} ${topic} record.json`);
  }
  if (reminder) lines.push('', reminder);
  if (openRequests.length) {
    lines.push('', '仍在待答的请求：');
    for (const request of openRequests) {
      lines.push(`- \`${request.requestId}\`（事件 #${request.sequence}）：${excerpt(request.question)}${request.options?.length ? `（选项：${request.options.join(' / ')}）` : ''}`);
    }
  }
  lines.push(
    '',
    '多端并行（工作台 + 主会话）。任一端答复或批准后，沿原回执办理，不要重复提交。',
    ...(pending.length ? [`请先确认实际已读：${prefix} communication ack ${thread.repository} ${target} --sequence ${pending.at(-1).sequence}`] : []),
    `回传结果：${prefix} communication message ${thread.repository} ${target} --reply-to <所答复事件的序号> --text <结果>`,
    `回读线程：${prefix} communication show ${thread.repository} ${target}`,
  );
  lines.push(
    '与内部邮件交错时，只把给用户的结论用上方 communication message 命令回传，--reply-to 填所答真人事件的序号。',
    '自由文本涉及多个问题时先核对用户意图；已记录的选项答复沿原事件办理。记录自由文本答复后用 ack 确认回执序号。',
    `记录答复：${prefix} communication answer ${thread.repository} ${target} --request <请求 ID> --text <用户的答复>`,
    `工作台入口：${workbenchThreadUrl(thread.repository, thread.threadId)}`,
  );
  return lines.join('\n');
}

// 会话 Hook 的两个来源（需求澄清、沟通读回）合并成一份输出，沿用各端既有协议。
export function mergeHookOutput(first, second) {
  const empty = value => !value || !Object.keys(value).length;
  if (empty(second)) return first;
  if (empty(first)) return second;
  if (Array.isArray(first.injectSteps) && Array.isArray(second.injectSteps)) {
    return { injectSteps: [...first.injectSteps, ...second.injectSteps] };
  }
  if (first.hookSpecificOutput?.additionalContext && second.hookSpecificOutput?.additionalContext) {
    return { hookSpecificOutput: {
      ...first.hookSpecificOutput,
      additionalContext: `${first.hookSpecificOutput.additionalContext}\n\n${second.hookSpecificOutput.additionalContext}`,
    } };
  }
  return first;
}
