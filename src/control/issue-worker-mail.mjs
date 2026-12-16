import { isDeepStrictEqual } from 'node:util';
import { command, orca } from '../agents/native-orca.mjs';
import { readOrcaWorkerSender } from '../agents/worker-dispatch.mjs';
import { communicationError, onlyFields, validateOperationKey } from '../domain/communication.mjs';
import { normalizeReviewConclusion, REVIEW_REPORT_SUBJECT } from '../domain/issue-review.mjs';
import { normalizeNativeCompletion, normalizeWorkerReport, WORKER_REPORT_SUBJECT } from '../domain/issue-worker-report.mjs';

export function reportDelegations(store, thread) {
  return thread.issue ? store.issueDelegations(thread.threadId).filter(record => {
    const {assignee, owner, target} = record;
    return record.status !== 'withdrawn' && record.threadId === thread.threadId &&
      record.repository.toLowerCase() === thread.repository &&
      record.issue === thread.issue && owner?.mainSessionId === thread.sessionId &&
      assignee?.sessionId && assignee.runId && assignee.taskId && assignee.dispatchId && assignee.worktreeId === target?.id;
  }) : [];
}

const inboxLimits = [200, 400, 800, 1600, 3200];

async function readInbox(runId, messageId, run) {
  const mailbox = 'run:' + runId;
  let window;
  let previousSize;
  for (const limit of inboxLimits) {
    let result;
    try {
      ({result} = await orca(run, ['orchestration', 'inbox', '--terminal', mailbox, '--limit', String(limit), '--full']));
      if (!Array.isArray(result.messages)) throw Error('原生收件箱返回格式不完整');
    } catch (error) {
      if (window) return window;
      throw error;
    }
    const {messages, count, truncated} = result;
    const incomplete = truncated === true || count > messages.length || messages.length >= limit || messages.length === previousSize;
    window = {mail: messages.filter(mail => mail.run_id === runId && mail.to_handle === mailbox), incomplete};
    if (!incomplete || window.mail.some(mail => mail.id === messageId) || messages.length === previousSize) return window;
    previousSize = messages.length;
  }
  return window;
}

function json(value) {
  try { return JSON.parse(value); }
  catch { return null; }
}

function matchesSender(mail, delegation, sender) {
  if (sender.paneKey && sender.paneKey !== mail.sender_pane_key) return false;
  return mail.from_handle === (sender.handle ?? 'orca_session_id:' + delegation.assignee.sessionId);
}

function matchesAlertSender(mail, payload, delegation, sender) {
  const {sessionId, runId} = delegation.assignee;
  if ((payload.sessionId !== undefined && payload.sessionId !== sessionId) ||
      (payload.handle !== undefined && payload.handle !== mail.from_handle) ||
      (payload.runId !== undefined && payload.runId !== runId)) return false;
  if (mail.sender_pane_key != null) return matchesSender(mail, delegation, sender);
  // Orca-generated failures can omit the pane. Only alerts may use this fallback.
  return mail.from_handle === (sender.handle ?? 'orca_session_id:' + sessionId) &&
    payload.handle === mail.from_handle && payload.sessionId === sessionId;
}

function nativeAlert(mail, payload, delegation) {
  const {runId, taskId, dispatchId} = delegation.assignee;
  const reason = payload.failureKind === 'providerResponseFailed' ? 'providerResponseFailed'
    : payload.turnOutcome === 'failure' ? 'turnFailed' : 'escalation';
  // Do not forward subject, body, error or arbitrary provider strings into the conversation.
  const source = {messageId: mail.id, runId, taskId, dispatchId};
  if (typeof mail.created_at === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z$/.test(mail.created_at) &&
      Number.isFinite(Date.parse(mail.created_at))) source.at = mail.created_at;
  if (Number.isSafeInteger(mail.sequence) && mail.sequence > 0) source.sequence = mail.sequence;
  return {delegationId: delegation.operationId, role: delegation.scope.review ? 'reviewer' : 'worker', reason, source};
}

function decodeReport(mail, payload, delegation) {
  if (delegation.scope.review || mail.subject === REVIEW_REPORT_SUBJECT) {
    // worker_done 结束原派发；原派发已结束后，同一委托仍可用 status 补交修正后的结论。
    const channel = mail.type === 'worker_done' ? payload?.outcome === 'succeeded' : mail.type === 'status';
    if (mail.subject !== REVIEW_REPORT_SUBJECT || !channel) {
      throw communicationError(422, 'review-conclusion-required',
        'Reviewer 交卷须用 worker_done --outcome succeeded，或在原派发已结束后用同一委托的 status 补交结构化结论');
    }
    return normalizeReviewConclusion(json(mail.body), delegation);
  }
  if (mail.subject !== WORKER_REPORT_SUBJECT) return normalizeNativeCompletion(mail.body, payload, delegation);
  const report = normalizeWorkerReport(json(mail.body), delegation);
  if (mail.type === 'worker_done' && (report.state !== (payload.outcome === 'succeeded' ? 'done' : 'stuck') ||
      !['succeeded', 'failed'].includes(payload.outcome))) {
    throw communicationError(422, 'invalid-worker-completion', 'AO 报告与原生完成状态不符');
  }
  return report;
}

export async function collectIssueWorkerMail(store, thread, input, recordReport,
  {run = command, operationId, activeIds, recordAlert} = {}) {
  onlyFields(input, ['messageId'], 'Worker 收件');
  const messageId = input.messageId === undefined ? null : validateOperationKey(input.messageId);
  const delegations = reportDelegations(store, thread)
    .filter(record => (!activeIds || activeIds.has(record.operationId)) && (operationId === undefined || record.operationId === operationId));
  const runIds = [...new Set(delegations.map(record => record.assignee.runId))];
  const inboxes = await Promise.allSettled(runIds.map(runId => readInbox(runId, messageId, run)));
  const windows = inboxes.flatMap(inbox => inbox.status === 'fulfilled' ? [inbox.value] : []);
  const unavailable = inboxes.length - windows.length;
  const incomplete = windows.filter(window => window.incomplete).length;
  const mail = windows.flatMap(window => window.mail);
  const reportSenders = new Map();
  const alertSenders = new Map();
  const summary = {received: 0, duplicates: 0, rejected: [], unavailable, incomplete};
  if (recordAlert) Object.assign(summary, {alerts: 0, alertDuplicates: 0});
  let matched = false;
  for (const message of mail.sort((a, b) => a.sequence - b.sequence)) {
    if (messageId && message.id !== messageId) continue;
    const isReport = message.type === 'worker_done' || [WORKER_REPORT_SUBJECT, REVIEW_REPORT_SUBJECT].includes(message.subject);
    // Structured Worker escalations remain reports. Review gates may opt in to read-only native alerts via recordAlert.
    const isAlert = !isReport && recordAlert && message.type === 'escalation';
    if (!isReport && !isAlert) continue;
    const payload = json(message.payload);
    const origins = delegations.filter(({assignee}) => assignee.runId === message.run_id &&
      assignee.taskId === payload?.taskId && assignee.dispatchId === payload?.dispatchId);
    if (origins.length !== 1) continue;
    const [delegation] = origins;
    matched = true;
    try {
      validateOperationKey(message.id);
      // The mailbox entry and the frozen assignment are the authority, never the body or a caller-supplied sender.
      const senders = isAlert ? alertSenders : reportSenders;
      if (!senders.has(delegation.operationId)) {
        const sender = delegation.assignee.sender ?? await readOrcaWorkerSender(delegation, run).catch(() => null);
        // Share verified identities, but a transient alert lookup failure must not suppress a report.
        if (sender) {
          reportSenders.set(delegation.operationId, sender);
          alertSenders.set(delegation.operationId, sender);
        } else senders.set(delegation.operationId, null);
      }
      const sender = senders.get(delegation.operationId);
      if (!sender) throw communicationError(503, 'report-sender-unavailable', '暂未核对原生派发的发送身份');
      const verified = isAlert ? matchesAlertSender(message, payload, delegation, sender) : matchesSender(message, delegation, sender);
      if (!verified) {
        throw communicationError(403, 'report-owner-mismatch', '发送成员与原委托不符');
      }
      if (isAlert) {
        if (recordAlert(delegation, nativeAlert(message, payload, delegation)).duplicate) summary.alertDuplicates++;
        else summary.alerts++;
        continue;
      }
      const report = decodeReport(message, payload, delegation);
      if (recordReport(delegation, report, message).duplicate) summary.duplicates++;
      else summary.received++;
    } catch (cause) {
      // A failed alert write must not starve later reports in the same mailbox.
      const error = isAlert && cause.status === undefined
        ? communicationError(503, 'worker-alert-unavailable', '运行告警暂未记录，可沿原邮件 ID 重试')
        : cause;
      if (error.status === undefined || messageId) throw error;
      summary.rejected.push({messageId: isAlert && error.code === 'invalid-identifier' ? null : message.id,
        type: message.type,
        code: error.code, error: error.message,
        ...(error.field !== undefined && {field: error.field}),
        ...(error.limit !== undefined && {limit: error.limit}),
        ...(error.actual !== undefined && {actual: error.actual})});
    }
  }
  if (messageId && !matched) {
    if (unavailable) throw communicationError(503, 'worker-mail-unavailable', '暂未读全原委托的收件箱，请沿原邮件 ID 回查');
    if (incomplete) throw communicationError(503, 'worker-mail-incomplete', '原生只读收件窗口未读全，暂无法判断该邮件是否存在');
    throw communicationError(404, 'worker-report-not-found', '该邮件无本单原委托的投递证据');
  }
  return summary;
}

export function sameReportAssignment(current, original) {
  return current.operationId === original.operationId && isDeepStrictEqual(current.owner, original.owner) &&
    isDeepStrictEqual(current.assignee, original.assignee) && isDeepStrictEqual(current.scope, original.scope) &&
    current.round === original.round && current.slot === original.slot;
}
