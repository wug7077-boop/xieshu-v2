import { parseCandidateMarker } from './candidate-marker.mjs';
import {
  communicationError, normalizeMessage, normalizeRequest, normalizeSessionId, onlyFields, validateOperationKey,
} from './communication.mjs';

export const WORKER_REPORT_SUBJECT = '协枢 Worker 报告';
const states = ['checkpoint', 'needs_input', 'stuck', 'done'];

function reportText(value, label, limit, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || [...value].length > limit ||
      /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) {
    throw communicationError(400, 'invalid-worker-report', `${label}须为不超过 ${limit} 字符的非空文本`);
  }
  return value.trim();
}

function outputReference(input) {
  const {kind, reference, label} = onlyFields(input, ['kind', 'reference', 'label'], '产物引用');
  const ref = reportText(reference, '产物引用', 2048);
  if (!['artifact', 'pr_created', 'pr_reviewed'].includes(kind)) {
    throw communicationError(400, 'invalid-report-output', '产物种类须为 artifact、pr_created 或 pr_reviewed');
  }
  if (kind !== 'artifact') {
    const link = URL.parse(ref);
    const github = link && /^(?:www\.)?github\.com$|\.ghe\.io$/u.test(link.hostname) && !link.port &&
      /^\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*\/?$/u.test(link.pathname);
    const gitlab = link && /^(?:\/[\w.-]+){2,}\/-\/merge_requests\/[1-9]\d*\/?$/u.test(link.pathname);
    if (!link || !['http:', 'https:'].includes(link.protocol) || link.username || link.password || /[?#]/u.test(ref) || (!github && !gitlab)) {
      throw communicationError(400, 'invalid-report-output', 'PR 产物须引用具体的 HTTP(S) 变更请求');
    }
  }
  const name = label === undefined ? '' : reportText(label, '产物名称', 256, true);
  return {kind, reference: ref, ...(name && {label: name})};
}

function candidateOf(marker, delegation, state) {
  const candidate = parseCandidateMarker(marker);
  if (!candidate || marker !== marker.trim() || candidate.reportFor !== delegation.threadId ||
      delegation.scope.kind !== 'candidate' || state !== 'done') {
    throw communicationError(422, 'wrong-report-candidate', '交卷标记须包含本任务 ID 和候选完整 SHA');
  }
  return candidate;
}

export function normalizeWorkerReport(input, delegation) {
  const {key, delegationId, report, candidate} = onlyFields(input, ['key', 'delegationId', 'report', 'candidate'], 'Worker 报告');
  const {sessionId, state, note, outputs = []} = onlyFields(report, ['sessionId', 'state', 'note', 'outputs'], 'AO 状态报告');
  if (delegationId !== delegation.operationId || normalizeSessionId(sessionId) !== delegation.assignee.sessionId.toLowerCase()) {
    throw communicationError(403, 'report-owner-mismatch', '报告中的委托或会话与原 Worker 回执不符');
  }
  if (!states.includes(state) || !Array.isArray(outputs) || outputs.length > 16) {
    throw communicationError(400, 'invalid-worker-report', 'Worker 报告须有四种状态之一，最多引用 16 份产物');
  }
  if (delegation.scope.kind === 'candidate' && state === 'done' && candidate === undefined) {
    throw communicationError(422, 'report-candidate-required', '候选 Worker 交卷须附本任务的完整 SHA 标记');
  }
  return {key: validateOperationKey(key), state, note: reportText(note, '说明', 1000), outputs: outputs.map(outputReference),
    ...(candidate !== undefined && {candidate: candidateOf(candidate, delegation, state)})};
}

export function normalizeNativeCompletion(body, {outcome, reportPath}, delegation) {
  if (outcome !== 'succeeded' && outcome !== 'failed') {
    throw communicationError(400, 'invalid-worker-completion', '原生完成邮件缺少有效的 outcome');
  }
  const state = outcome === 'succeeded' ? 'done' : 'stuck';
  const note = reportText(body, '原生完成说明', 20_000);
  const outputs = reportPath ? [outputReference({kind: 'artifact', reference: reportPath})] : [];
  const marker = note.split(/\r?\n/u).at(-1);
  return {state, note, outputs, ...(marker.startsWith('XIESHU_CANDIDATE ') && {candidate: candidateOf(marker, delegation, state)})};
}

export function normalizeWorkerReceipt(input) {
  const {note} = onlyFields(input, ['note'], '主 Agent 核收');
  return {note: reportText(note, '核收说明', 2000)};
}

export function normalizeWorkerNotice(input) {
  const {reason} = onlyFields(input, ['reason', 'question', 'options', 'commitment', 'impact', 'text', 'receipts'], '工单通知');
  if (reason === 'user-decision') {
    const {question, options} = onlyFields(input, ['reason', 'question', 'options'], '用户决定');
    return {reason, request: normalizeRequest({kind: options === undefined ? 'clarification' : 'choice', question, options})};
  }
  if (reason === 'commitment-at-risk') {
    const {commitment, impact} = onlyFields(input, ['reason', 'commitment', 'impact'], '交付承诺受影响');
    return {reason, message: normalizeMessage({text:
      `受影响的交付承诺：${reportText(commitment, '原交付承诺', 2000)}\n影响：${reportText(impact, '实际影响', 2000)}`})};
  }
  if (reason === 'issue-ready') {
    const {text, receipts} = onlyFields(input, ['reason', 'text', 'receipts'], '整单可交付');
    if (!Array.isArray(receipts) || !receipts.length) {
      throw communicationError(422, 'delivery-receipt-required', '整单交付须附原业务流程的合并或部署回执');
    }
    return {reason, message: normalizeMessage({text, delivery: {receipts}})};
  }
  throw communicationError(400, 'invalid-report-notice', '工单通知须说明待用户决定、原交付承诺受影响或整单可交付');
}
