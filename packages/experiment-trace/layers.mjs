import { SLICE_COLLECTION, sliceCollectionTrace } from './slice-collection.mjs';
import { slicePrGateObservation, slicePrScenarios, slicePrTrace } from './slice-pr-delivery.mjs';
export { slicePrGateObservation };
import { WRITER_CONTENTION, writerTrace } from './writer-contention.mjs';
import { ISSUE_INTAKE, issueIntakeRows } from './issue-intake.mjs';
import { DELIVERY_CORE, deliveryCoreActivityRow, deliveryCoreRows, ordinaryDeliveryGateObservation } from './delivery-core.mjs';
export { ordinaryDeliveryGateObservation };
import { approvedCiCheckEvidence, approvedCiReplayEvidence } from './approved-ci-replay.mjs';
import { createHash } from 'node:crypto';
import { feedbackReceiptStatus } from './feedback-receipt.mjs';
import { mergeReceiptStatus, mergeReceiptReason, runningAfterMergeFailure } from './merge-receipt.mjs';
import { publicationStatus } from './publication.mjs';
import { initialPublicationReplayEvidence, initialPushReplayEvidence, initialPushStatus, knownPrReadbackEvidence } from './initial-publication-replay.mjs';

// Static numeric & string mapping for historical event traces (zero @temporalio/proto dependency).
const eventTypeEnum = Object.freeze({
  1: 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED',
  2: 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
  3: 'EVENT_TYPE_WORKFLOW_EXECUTION_FAILED',
  4: 'EVENT_TYPE_WORKFLOW_EXECUTION_TIMED_OUT',
  5: 'EVENT_TYPE_WORKFLOW_TASK_SCHEDULED',
  6: 'EVENT_TYPE_WORKFLOW_TASK_STARTED',
  7: 'EVENT_TYPE_WORKFLOW_TASK_COMPLETED',
  8: 'EVENT_TYPE_WORKFLOW_TASK_TIMED_OUT',
  9: 'EVENT_TYPE_WORKFLOW_TASK_FAILED',
  10: 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
  11: 'EVENT_TYPE_ACTIVITY_TASK_STARTED',
  12: 'EVENT_TYPE_ACTIVITY_TASK_COMPLETED',
  13: 'EVENT_TYPE_ACTIVITY_TASK_FAILED',
  14: 'EVENT_TYPE_ACTIVITY_TASK_TIMED_OUT',
  15: 'EVENT_TYPE_ACTIVITY_TASK_CANCEL_REQUESTED',
  16: 'EVENT_TYPE_ACTIVITY_TASK_CANCELED',
  17: 'EVENT_TYPE_TIMER_STARTED',
  18: 'EVENT_TYPE_TIMER_FIRED',
  19: 'EVENT_TYPE_TIMER_CANCELED',
  20: 'EVENT_TYPE_WORKFLOW_EXECUTION_CANCEL_REQUESTED',
  21: 'EVENT_TYPE_WORKFLOW_EXECUTION_CANCELED',
  22: 'EVENT_TYPE_REQUEST_CANCEL_EXTERNAL_WORKFLOW_EXECUTION_INITIATED',
  23: 'EVENT_TYPE_REQUEST_CANCEL_EXTERNAL_WORKFLOW_EXECUTION_FAILED',
  24: 'EVENT_TYPE_EXTERNAL_WORKFLOW_EXECUTION_CANCEL_REQUESTED',
  25: 'EVENT_TYPE_MARKER_RECORDED',
  26: 'EVENT_TYPE_WORKFLOW_EXECUTION_SIGNALED',
  27: 'EVENT_TYPE_WORKFLOW_EXECUTION_TERMINATED',
  28: 'EVENT_TYPE_WORKFLOW_EXECUTION_CONTINUED_AS_NEW',
  29: 'EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_INITIATED',
  30: 'EVENT_TYPE_START_CHILD_WORKFLOW_EXECUTION_FAILED',
  31: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_STARTED',
  32: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_COMPLETED',
  33: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_FAILED',
  34: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_CANCELED',
  35: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TIMED_OUT',
  36: 'EVENT_TYPE_CHILD_WORKFLOW_EXECUTION_TERMINATED',
  37: 'EVENT_TYPE_SIGNAL_EXTERNAL_WORKFLOW_EXECUTION_INITIATED',
  38: 'EVENT_TYPE_SIGNAL_EXTERNAL_WORKFLOW_EXECUTION_FAILED',
  39: 'EVENT_TYPE_EXTERNAL_WORKFLOW_EXECUTION_SIGNALED',
  40: 'EVENT_TYPE_UPSERT_WORKFLOW_SEARCH_ATTRIBUTES',
  41: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED',
  42: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_REJECTED',
  43: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_COMPLETED',
  46: 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ADMITTED',
});
const knownEventNames = new Set(Object.values(eventTypeEnum));
const terminalActivityTypes = new Set([
  'ACTIVITY_TASK_COMPLETED', 'ACTIVITY_TASK_FAILED', 'ACTIVITY_TASK_TIMED_OUT', 'ACTIVITY_TASK_CANCELED',
]);
const activityLayers = new Map([
  ['dispatchSlice', 'pattern'], ['readSliceCandidate', 'domain'],
  ['readCandidate', 'pattern'], ['sendFeedback', 'pattern'], ['reconcileFeedback', 'pattern'],
  ['watchCandidate', 'pattern'], ['watchCandidateCheck', 'pattern'], ['watchVerificationRerun', 'pattern'], ['watchIssueReview', 'pattern'],
  ['readPrePublishReview', 'domain'], ['watchPrePublishReview', 'pattern'], ['checkPreReviewBaseDrift', 'domain'],
  ['pushInitialCandidate', 'domain'], ['reconcileInitialPush', 'domain'],
  ['publishCandidate', 'domain'], ['reconcilePublication', 'domain'], ['reconcileInitialPublication', 'domain'], ['confirmCreatedPublication', 'domain'], ['inspectCandidate', 'domain'],
  ['requestVerificationRerun', 'domain'], ['inspectVerificationRerun', 'domain'], ['mergeCandidate', 'domain'], ['reconcileMerge', 'domain'],
  ['evaluateGate', 'domain'], ['watchGate', 'domain'], ['dispatchGateOnce', 'domain'], ['reconcileGateByOriginalKey', 'domain'],
  ['watchDeliveryTarget', 'pattern'],
]);

export function historyEventLayer(type, activity) {
  const suffix = type.replace(/^EVENT_TYPE_/, '');
  if (!suffix.startsWith('ACTIVITY_TASK_') || suffix === 'ACTIVITY_TASK_SCHEDULED'
      || suffix === 'ACTIVITY_TASK_STARTED' || suffix === 'ACTIVITY_TASK_CANCEL_REQUESTED') return 'engine';
  return activityLayers.get(activity) ?? 'engine';
}
const allowedDetailKeys = new Set([
  'baseSha', 'previousSha', 'proposedSha', 'candidateSha', 'approvedSha', 'approvalSha', 'headSha', 'head', 'sha',
  'pr', 'prNumber', 'ciStatus', 'status', 'phase', 'outcome', 'attempt', 'maximumAttempts', 'maxRepairs',
  'scheduleToStartSeconds', 'startToCloseSeconds', 'timerSeconds', 'intervalSeconds', 'seconds',
  'matched', 'sameSha', 'headMatches', 'candidateHeadMatches', 'approvalMatches', 'passed', 'valid',
  'accepted', 'authorized', 'receiptPresent', 'feedbackSent', 'messageReceived', 'resultPresent',
  'candidatePresent', 'checkUrlPresent', 'reportPresent', 'inputPresent', 'outputPresent', 'success',
  'retryable', 'timedOut', 'failed', 'found', 'withinBudget', 'checksPassed', 'rule', 'checks',
  'input', 'output', 'expected', 'actual', 'adapterResult', 'simulated', 'rootMatched', 'branchMatched',
  'repositoryMatched', 'identityMatched', 'worktreeMatched', 'count', 'matchingCount', 'worktreeBoundCount',
  'worktreePlaceCount', 'matchingWorktreePlaceCount', 'state', 'entryCount', 'finalCandidateMatched',
  'shaMatches', 'probe', 'verdict', 'approvalPresent', 'approvalRepositoryMatched', 'approvalPrMatched',
  'approvalShaMatched', 'decisionIdPresent', 'sessionMatched', 'headMatchesCandidate', 'ciHeadMatchesCandidate', 'headSource', 'ciSource',
  'mergeWriteCount', 'readNumber', 'prReadNumber', 'readCount', 'pr', 'pushCount', 'beforePush', 'remoteHead', 'sendCount', 'acknowledgement', 'historyBodyMatched', 'historyMessageMatched',
  'createPushCount', 'createPostCount', 'creationApplied', 'repositoryMatched', 'baseBranchMatched', 'reason', 'prReadNumbers',
  'workflowMarkerMatched', 'sameRun', 'workerRestarted',
]);
const safeEnumValues = new Set([
  'passed', 'failed', 'pending', 'confirmed', 'conflict', 'stale', 'merged', 'canceled', 'cancelled', 'timed-out', 'timeout',
  'success', 'failure', 'accepted', 'rejected', 'eligible', 'stale-candidate', 'missing-approval',
  'unverified-candidate', 'null', 'error', 'done', 'true', 'false', 'unknown', 'available', 'unavailable',
  'within-budget', 'over-budget', 'same', 'different', 'matched', 'mismatched', 'present', 'absent',
  'branch-missing', 'remote-read-unavailable', 'remote-head-mismatch', 'binding-or-scope',
  'pull-not-visible', 'read-unavailable', 'multiple-matches', 'binding-mismatch', 'created',
  'review-round-limit-reached',
]);
const safeProbeLabels = new Set(['过期 SHA', '未授权', '失败 CI']);
const safeRuleLabels = new Set(['candidate-sha', 'current-head', 'ci-passed', 'approval-present', 'approval-matches']);
const feedbackTitles = new Set(['Orca 外部反馈传输', '适配器反馈状态', '适配器反馈恢复', '核对原操作回执']);
const measuredTitles = new Set([
  '读取 Git 仓根', '读取工作树根目录', '读取当前分支', '读取 Git HEAD', '读取 origin',
  '读取工作树绑定', '列举会话数', '回读会话位置', '回读最终候选', '适配器候选判定',
  '读取 Git transport', '读取 Orca transport', '执行真实候选合并门禁',
  '反例探针：过期候选 SHA', '反例探针：缺少人工授权', '反例探针：CI 未通过',
  'GitHub 合并请求', '只读核对 GitHub 合并回执', '核对获批候选的 CI', '合并写入前复核 CI',
  'Git 首次推送候选', '只读核对首次推送', 'GitHub 创建首个 PR', '只读核对初次 PR 创建回执',
  '按编号只读核对新 PR',
  '推送前核对原 PR', '核对原 PR 的发布结果', ...feedbackTitles,
]);
const measuredDecisions = new Set([
  '按原 PR 和候选 SHA 读取 GitHub 检查', '模拟 GitHub 已按获批 SHA 合并并返回回执', '合并适配器读到同一 SHA 仍在等待，尚未发送 PUT',
  '模拟响应未匹配预期', '返回模拟仓根', '返回模拟分支', '返回模拟候选 SHA', '返回模拟仓库绑定',
  '返回模拟身份与项目绑定', '返回唯一模拟会话', '返回模拟工作树位置', '返回模拟完成态与候选标记',
  '适配器拒绝模拟观测', '适配器返回候选', '适配器返回空值', '探针调用异常',
  '探针观察到预期拒绝', '探针未观察到预期拒绝', '门禁准入', '门禁拒绝',
  '临时远端已接收候选分支，Git 推送回执丢失', '远端分支暂时不可读，保留原 Run 等待',
  '同仓同分支回读到完整候选 SHA，允许继续建 PR', 'GitHub 返回创建回执并确认原候选',
  'GitHub 返回新 PR 编号，等待核对详情', '按同一 PR 编号读取详情并确认候选',
  '模拟 GitHub 已合并，回执丢失', '回读原 PR 的合并结果',
  '原 PR 仍显示失败候选', '原 PR 已显示修复候选',
  '已发送，模拟回执丢失', '已发送并返回回执', '发送结果待核对', '适配器确认已有回执', '原会话未提供匹配的反馈消息',
]);
const phaseNames = new Set([
  'pushing-initial-candidate', 'awaiting-remote-read', 'awaiting-base-sync', 'awaiting-initial-push-reconciliation', 'creating-initial-pr', 'confirming-created-pr', 'awaiting-initial-publication-reconciliation',
  'discovering-candidate', 'awaiting-feedback-reconciliation', 'awaiting-publication-reconciliation', 'awaiting-merge-reconciliation', 'awaiting-repair-candidate', 'publishing', 'checking-ci', 'sending-feedback',
  'awaiting-approval', 'awaiting-review-risk-decision', 'rechecking-for-merge', 'merging', 'merged', 'reconciliation-required',
  'repair-budget-exhausted', 'worker-unavailable', 'failed', 'timed-out', 'terminated', 'canceled',
]);

function canonicalType(event) {
  const raw = event?.eventType ?? event?.type;
  if (typeof raw === 'number') {
    const name = eventTypeEnum[raw];
    return typeof name === 'string' && knownEventNames.has(name) ? name.slice('EVENT_TYPE_'.length) : `UNKNOWN_${raw}`;
  }
  if (typeof raw === 'string') {
    const upper = raw
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .toUpperCase()
      .replace(/^EVENT_TYPE_/, '');
    if (knownEventNames.has(`EVENT_TYPE_${upper}`)) return upper;
    return `UNKNOWN_${upper.slice(0, 80) || 'EVENT'}`;
  }
  const attrName = Object.keys(event ?? {}).find(key => key.endsWith('EventAttributes'));
  if (attrName) {
    const base = attrName.slice(0, -'EventAttributes'.length)
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase();
    if (knownEventNames.has(`EVENT_TYPE_${base}`)) return base;
  }
  return 'UNKNOWN_EVENT';
}
function eventAttrs(event) {
  const key = Object.keys(event ?? {}).find(name => name.endsWith('EventAttributes'));
  if (key && isObject(event[key])) return event[key];
  return isObject(event?.attributes) ? event.attributes : {};
}
function eventId(event) {
  const value = event?.eventId ?? event?.eventID;
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  return null;
}
function orderEvents(events) {
  return (Array.isArray(events) ? events : []).map((event, index) => ({ event, index, id: eventId(event) }))
    .sort((a, b) => {
      if (a.id !== null && b.id !== null) {
        const left = BigInt(a.id); const right = BigInt(b.id);
        if (left !== right) return left < right ? -1 : 1;
      } else if (a.id !== null) return -1;
      else if (b.id !== null) return 1;
      return a.index - b.index;
    });
}
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function decodePayload(payload) {
  if (!isObject(payload)) return undefined;
  if (Object.hasOwn(payload, 'value')) return payload.value;
  const data = payload.data;
  if (typeof data !== 'string') return undefined;
  try {
    const decoded = Buffer.from(data, 'base64').toString('utf8');
    return JSON.parse(decoded);
  } catch {
    return undefined;
  }
}
function payloadValues(input) {
  if (Array.isArray(input?.payloads)) return input.payloads.map(decodePayload);
  if (Array.isArray(input)) return input.map(value => isObject(value) && Object.hasOwn(value, 'data') ? decodePayload(value) : value);
  if (isObject(input) && Object.hasOwn(input, 'data')) return [decodePayload(input)];
  if (input === undefined || input === null) return [];
  return [input];
}
function resultValue(result) {
  if (Array.isArray(result?.payloads)) return decodePayload(result.payloads[0]);
  if (isObject(result) && Object.hasOwn(result, 'data')) return decodePayload(result);
  if (Object.hasOwn(result ?? {}, 'value')) return result.value;
  return undefined;
}
function sha(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value) ? value : undefined;
}
function safeInt(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const number = Number(value);
    if (Number.isSafeInteger(number)) return number;
  }
  return undefined;
}
function durationSeconds(value) {
  // Temporal CLI history uses the protobuf JSON duration format.
  if (typeof value === 'string' && /^\d{1,12}(?:\.\d{1,9})?s$/.test(value))
    return Number(value.slice(0, -1));
  if (!isObject(value) || (!Object.hasOwn(value, 'seconds') && !Object.hasOwn(value, 'nanos'))) return undefined;
  const seconds = Number(value.seconds ?? 0);
  const nanos = Number(value.nanos ?? 0);
  if (!Number.isFinite(seconds) || !Number.isFinite(nanos) || seconds < 0 || nanos < 0) return undefined;
  return seconds + nanos / 1_000_000_000;
}
function validName(value) {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(value) ? value : undefined;
}
function activityName(event) {
  return validName(eventAttrs(event).activityType?.name) ?? 'unknown';
}
function activityInput(name, attrs) {
  const args = payloadValues(attrs?.input);
  const first = isObject(args[0]) ? args[0] : {};
  if (name === 'readCandidate') return compact({ baseSha: sha(first.baseSha), previousSha: sha(args[1]) });
  if (name === 'readPrePublishReview' || name === 'watchPrePublishReview' || name === 'checkPreReviewBaseDrift') return compact({ candidateSha: sha(args[1]) });
  if (name === 'publishCandidate' || name === 'reconcilePublication') {
    return compact({ candidateSha: sha(args[1]) ?? sha(first.sha), preparedHead: sha(args[3]?.head), previousSha: sha(args[2]?.previousSha), pr: safeInt(args[2]?.pr) });
  }
  if (name === 'confirmCreatedPublication') return compact({
    candidateSha: sha(args[1]), pr: safeInt(args[2]), branch: safeBranch(first.branch),
    baseBranch: safeBranch(first.baseBranch), repositoryMatched: typeof first.repository === 'string' &&
      first.repository.split('/').length === 2 && first.repository.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part)),
  });
  if (name === 'reconcileInitialPublication' || name === 'pushInitialCandidate' || name === 'reconcileInitialPush') return compact({
    candidateSha: sha(args[1]), branch: safeBranch(first.branch), baseBranch: safeBranch(first.baseBranch),
    repositoryMatched: typeof first.repository === 'string' && first.repository.split('/').length === 2 &&
      first.repository.split('/').every(part => /^[A-Za-z0-9_.-]+$/.test(part)),
  });
  if (name === 'reconcileMerge') {
    const approval = args[1];
    return compact({ candidateSha: sha(approval?.sha), pr: safeInt(approval?.pr), decisionIdPresent: Boolean(approval?.decisionId) });
  }
  if (name === 'inspectCandidate') return compact({ pr: safeInt(args[1]), candidateSha: sha(args[2]) });
  if (name === 'sendFeedback' || name === 'reconcileFeedback') {
    const feedback = isObject(args[1]) ? args[1] : {};
    return compact({
      candidateSha: sha(feedback.sha), pr: safeInt(feedback.pr),
      checkUrlPresent: typeof feedback.checkUrl === 'string' && feedback.checkUrl.length > 0,
      summaryPresent: typeof feedback.summary === 'string' && feedback.summary.length > 0,
    });
  }
  if (name === 'mergeCandidate') {
    const approval = isObject(first.approval) ? first.approval : {};
    return compact({ candidateSha: sha(args[2]), pr: safeInt(args[1]), approvalSha: sha(approval.sha) });
  }
  return {};
}
function compact(record) {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}
function safeBranch(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_./-]{1,120}$/.test(value) ? value : undefined;
}
function simulationMode(environment) {
  let text = '';
  try { text = JSON.stringify(environment ?? '').toLowerCase(); } catch { /* do not expose arbitrary environment objects */ }
  return /mock|simulat|fixture|fake|模拟|演练/.test(text);
}
function safePhase(value) {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9-]{0,50}$/.test(value)) return null;
  return phaseNames.has(value) ? value : `unrecognized:${value}`;
}
function safeEnvironment(environment) {
  const record = typeof environment === 'string' ? { mode: environment } : isObject(environment) ? environment : {};
  const allowed = value => typeof value === 'string' && /^[A-Za-z㐀-鿿_-]{1,40}$/.test(value) ? value : undefined;
  return compact({ mode: allowed(record.mode), domain: allowed(record.domain), engine: allowed(record.engine) });
}
function isWorkflowTask(type) {
  return type.startsWith('WORKFLOW_TASK_');
}
function eventRefs(value) {
  if (value === undefined || value === null) return [];
  const parsed = safeInt(value);
  return parsed === undefined ? [] : [String(parsed)];
}
function makeRow(event, type, fields = {}) {
  return {
    eventId: eventId(event),
    layer: fields.layer ?? 'engine',
    stage: fields.stage ?? type.toLowerCase().replaceAll('_', '-'),
    title: fields.title ?? '时序事件',
    outcome: fields.outcome ?? '已记录事件',
    input: fields.input ?? {},
    decision: fields.decision ?? '仅呈现历史中可观察到的事实。',
    output: fields.output ?? {},
    relatedEventIds: [...new Set((fields.relatedEventIds ?? []).filter(value => value !== null && value !== undefined).map(String))],
    technical: Boolean(fields.technical),
    evidence: fields.evidence ?? 'history',
    ...(fields.details ? { details: fields.details } : {}),
  };
}
function activityLabel(name) {
  return ({
    pushInitialCandidate: '首次推送候选分支', reconcileInitialPush: '只读核对首次推送',
    readCandidate: '读取候选', watchCandidate: '观察候选变化', watchCandidateCheck: '观察 CI 变化',
    watchVerificationRerun: '等待重测结果', requestVerificationRerun: '请求合并前重测', inspectVerificationRerun: '读取合并前重测结果',
    watchIssueReview: '观察审查变化', publishCandidate: '发布候选', inspectCandidate: '检查 CI',
    readPrePublishReview: '核对发布前审查与 HEAD', watchPrePublishReview: '观察发布前审查与 HEAD', checkPreReviewBaseDrift: '审查前核对目标分支前移',
    sendFeedback: '发送反馈', reconcileFeedback: '核对反馈回执', reconcilePublication: '核对返修发布', mergeCandidate: '合并候选', reconcileMerge: '只读核对合并回执', reconcileInitialPublication: '核对首次 PR 创建回执', confirmCreatedPublication: '按编号只读核对新 PR', unknown: '未知活动',
  })[name] ?? '未知活动';
}
function ciStatus(value) {
  return ['passed', 'failed', 'pending', 'stale'].includes(value) ? value : undefined;
}
function environmentEvidence(layer, isSimulated) {
  if (layer === 'engine') return 'history';
  return isSimulated ? 'simulation' : 'unknown';
}
function observationDetails(observations, activityId) {
  if (!activityId || !isObject(observations)) return undefined;
  const entries = observations[activityId];
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  return entries.filter(isObject).map(entry => ({
    title: measuredTitles.has(entry.title) ? entry.title : '受控适配器观测',
    input: safeDetailObject(entry.input, feedbackTitles.has(entry.title)),
    decision: measuredDecisions.has(entry.decision) ? entry.decision : '未显示非白名单判定文案。',
    output: safeDetailObject(entry.output, feedbackTitles.has(entry.title)),
  }));
}
function fingerprint(uuid) {
  if (typeof uuid !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid)) return undefined;
  return createHash('sha256').update(uuid.toLowerCase()).digest('hex').slice(0, 12);
}

function safeDetailObject(value, feedback = false) {
  if (!isObject(value)) return {};
  const result = feedback ? compact({
    sessionFingerprint: fingerprint(value.sessionId),
    targetSessionFingerprint: fingerprint(value.targetSessionId),
    operationFingerprint: fingerprint(value.operationId),
  }) : {};
  for (const [key, item] of Object.entries(value)) {
    if (!allowedDetailKeys.has(key) || /^(?:workflowId|sessionId|orcaSessionId|identity|identityKey|decisionId|messageId|reportId|checkUrl|url|path|worktreePath|repository|branch|token|secret|credential|summary)$/i.test(key)) continue;
    if (Array.isArray(item)) {
      if (key === 'checks') result[key] = item.map(entry => safeDetailValue('rule', entry)).filter(entry => entry !== undefined);
      if (key === 'prReadNumbers') result[key] = item.map(safeInt).filter(entry => entry !== undefined).slice(0, 20);
      continue;
    }
    if (isObject(item)) {
      if (key === 'input' || key === 'output' || key === 'expected' || key === 'actual' || key === 'adapterResult') result[key] = safeDetailObject(item);
      continue;
    }
    const clean = safeDetailValue(key, item);
    if (clean !== undefined) result[key] = clean;
  }
  return result;
}
function safeDetailValue(key, value) {
  if (['sendCount', 'readNumber', 'prReadNumber', 'readCount', 'pr', 'createPostCount', 'createPushCount', 'pushCount', 'mergeWriteCount'].includes(key)) return safeInt(value);
  if (key === 'acknowledgement') return ['lost', 'received'].includes(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  if (/sha$/i.test(key) || key === 'head' || key === 'remoteHead') return sha(value);
  if (['actual', 'expected'].includes(key) && sha(value)) return sha(value);
  const text = value.trim();
  if (key === 'phase' && ['initial', 'post-restart'].includes(text)) return text;
  if (key === 'status' && ['complete', 'created'].includes(text)) return text;
  if (safeEnumValues.has(text.toLowerCase())) return text;
  if (key === 'probe' && safeProbeLabels.has(text)) return text;
  if ((key === 'headSource' || key === 'ciSource') && text === 'local-fixture') return text;
  if (key === 'rule' && safeRuleLabels.has(text)) return text;
  return undefined;
}
// Match the original write and its readback by their recorded binding and feedback arguments.
function feedbackOperation(scheduleAttrs) {
  const [binding, feedback] = payloadValues(scheduleAttrs?.input);
  if (!binding?.workflowId || !binding.sessionId || !feedback?.key || !sha(feedback.sha)) return null;
  return JSON.stringify([binding.workflowId, binding.sessionId, binding.workspaceIdentity,
    feedback.key, feedback.sha, feedback.pr, feedback.checkUrl, feedback.summary]);
}

function publicationOperation(schedule) {
  const [binding, candidate, repair] = payloadValues(eventAttrs(schedule).input);
  if (!binding?.workflowId || !binding.sessionId || !sha(candidate) || !sha(repair?.previousSha) || !safeInt(repair.pr)) return undefined;
  return JSON.stringify([binding.workflowId, binding.sessionId, binding.workspaceIdentity, binding.repository, binding.branch,
    binding.baseBranch, repair.pr, repair.previousSha, candidate]);
}

function originalPublication(schedule, maps) {
  if (!schedule) return undefined;
  const operation = publicationOperation(schedule);
  if (!operation) return undefined;
  return [...maps.scheduled.values()].find(event => Number(eventId(event)) < Number(eventId(schedule)) &&
    activityName(event) === 'publishCandidate' && publicationOperation(event) === operation);
}

function createdPublicationFor(schedule, maps) {
  if (!schedule) return undefined;
  const [binding, candidate, createdPrValue, prepared] = payloadValues(eventAttrs(schedule).input);
  const createdPr = safeInt(createdPrValue) ?? safeInt(prepared?.createdPr);
  if (!binding?.workflowId || !sha(candidate) || !createdPr) return undefined;
  return [...maps.scheduled.values()].find(event => {
    if (activityName(event) !== 'publishCandidate' || Number(eventId(event)) >= Number(eventId(schedule))) return false;
    const [originalBinding, originalCandidate] = payloadValues(eventAttrs(event).input);
    const terminal = (maps.terminals.get(eventId(event)) ?? []).find(item => canonicalType(item) === 'ACTIVITY_TASK_COMPLETED');
    const result = terminal && resultValue(eventAttrs(terminal).result);
    return originalBinding?.workflowId === binding.workflowId && originalCandidate === candidate &&
      result?.status === 'created' && result.pr === createdPr;
  });
}

function originalMerge(readback, maps) {
  if (!readback) return {};
  const [binding, decision] = payloadValues(eventAttrs(readback).input);
  if (!binding?.workflowId || !binding.baseBranch || !decision?.decisionId || !sha(decision.sha) ||
      !safeInt(decision.pr) || decision.repository !== binding.repository) return {};
  const sameDecision = other => other?.repository === decision.repository && other.pr === decision.pr &&
    other.sha === decision.sha && other.decisionId === decision.decisionId;
  const original = [...maps.scheduled.values()].find(event => {
    if (activityName(event) !== 'mergeCandidate' || Number(eventId(event)) >= Number(eventId(readback))) return false;
    const [input, pr, candidate] = payloadValues(eventAttrs(event).input);
    return input?.workflowId === binding.workflowId && input.repository === binding.repository &&
      input.baseBranch === binding.baseBranch && pr === decision.pr && candidate === decision.sha && sameDecision(input.approval);
  });
  if (!original) return {};
  const approval = [...maps.eventById.values()].find(event => {
    if (canonicalType(event) !== 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED' || Number(eventId(event)) >= Number(eventId(original))) return false;
    const request = eventAttrs(event).acceptedRequest?.input;
    return request?.name === 'approve' && sameDecision(payloadValues(request.args)[0]);
  });
  return { original, approval };
}

function mergeReceiptDecision(status) {
  return ({
    confirmed: '原 PR 的仓库、目标分支与获批候选匹配，GitHub 回读提供了合并 SHA。',
    pending: '当前回读缺少确认合并的证据，原 Run 继续等待。',
    conflict: '回读发现绑定或合并状态冲突，需人工核对。',
  })[status] ?? '本次回读没有可验证的合并结果。';
}

function pairedActivityMaps(events) {
  const feedbackWrites = new Map();
  const scheduled = new Map();
  const starts = new Map();
  const terminals = new Map();
  const eventById = new Map();
  for (const event of events) {
    const id = eventId(event);
    if (id) eventById.set(id, event);
    const type = canonicalType(event);
    const attrs = eventAttrs(event);
    if (type === 'ACTIVITY_TASK_SCHEDULED' && id) {
      scheduled.set(id, event);
      if (activityName(event) === 'sendFeedback') {
        const operation = feedbackOperation(attrs);
        if (operation) feedbackWrites.set(operation, feedbackWrites.has(operation) ? null : id);
      }
    }
    if (type === 'ACTIVITY_TASK_STARTED') {
      const scheduleId = eventRefs(attrs.scheduledEventId)[0];
      if (scheduleId) starts.set(scheduleId, [...(starts.get(scheduleId) ?? []), event]);
    }
    if (terminalActivityTypes.has(type)) {
      const scheduleId = eventRefs(attrs.scheduledEventId)[0];
      if (scheduleId) terminals.set(scheduleId, [...(terminals.get(scheduleId) ?? []), event]);
    }
  }
  return { scheduled, starts, terminals, eventById, feedbackWrites };
}
function timerPairMaps(events) {
  const started = new Map();
  const fired = new Map();
  for (const event of events) {
    const type = canonicalType(event);
    const attrs = eventAttrs(event);
    const id = eventId(event);
    if (type === 'TIMER_STARTED' && id) started.set(id, event);
    if (type === 'TIMER_FIRED') {
      const startId = eventRefs(attrs.startedEventId)[0];
      if (startId) fired.set(startId, event);
    }
  }
  return { started, fired };
}
function eventOutcome(type) {
  if (type.endsWith('_SCHEDULED')) return '已调度';
  if (type.endsWith('_STARTED')) return '已启动';
  if (type.endsWith('_COMPLETED') || type.endsWith('_FIRED') || type.endsWith('_ACCEPTED')) return '已完成';
  if (type.endsWith('_FAILED')) return '失败';
  if (type.endsWith('_TIMED_OUT')) return '超时';
  if (type.endsWith('_CANCELED') || type.endsWith('_CANCELLED')) return '已取消';
  if (type.endsWith('_CANCEL_REQUESTED')) return '已请求取消';
  if (type.endsWith('_TERMINATED')) return '已终止';
  if (type.endsWith('_REJECTED')) return '已拒绝';
  if (type.endsWith('_SIGNALED')) return '已接收信号';
  return '已记录事件';
}
function projectActivityRow(event, type, maps, observations, isSimulated) {
  const attrs = eventAttrs(event);
  const name = type === 'ACTIVITY_TASK_SCHEDULED' ? activityName(event) : undefined;
  const scheduleId = type === 'ACTIVITY_TASK_SCHEDULED' ? eventId(event) : eventRefs(attrs.scheduledEventId)[0];
  const scheduleEvent = maps.scheduled.get(scheduleId);
  const scheduleAttrs = scheduleEvent ? eventAttrs(scheduleEvent) : {};
  const activity = scheduleEvent ? activityName(scheduleEvent) : name ?? 'unknown';
  const input = scheduleEvent ? activityInput(activity, scheduleAttrs) : {};
  const starts = maps.starts.get(scheduleId) ?? [];
  const terminalEvents = maps.terminals.get(scheduleId) ?? [];
  const related = type === 'ACTIVITY_TASK_SCHEDULED'
    ? [...starts, ...terminalEvents].map(eventId)
    : [scheduleId, ...eventRefs(attrs.startedEventId), ...starts.filter(start => eventId(start) !== eventId(event)).map(eventId),
      ...terminalEvents.filter(terminal => eventId(terminal) !== eventId(event)).map(eventId)];
  const attempt = type === 'ACTIVITY_TASK_STARTED'
    ? safeInt(attrs.attempt)
    : starts.map(start => safeInt(eventAttrs(start).attempt)).filter(value => value !== undefined).at(-1)
      ?? safeInt(eventAttrs(maps.eventById.get(eventRefs(attrs.startedEventId)[0]) ?? {}).attempt);
  const layer = historyEventLayer(type, activity);
  const label = activity === 'publishCandidate' && input.preparedHead ? '发布首个 PR' : activityLabel(activity);
  const stageSuffix = type.replace('ACTIVITY_TASK_', '').toLowerCase().replaceAll('_', '-');
  if (type === 'ACTIVITY_TASK_SCHEDULED') {
    const retry = scheduleAttrs.retryPolicy ?? {};
    const maximumAttempts = safeInt(retry.maximumAttempts);
    const output = compact({
      activityName: activity === 'unknown' ? undefined : activity,
      attemptLimit: maximumAttempts,
      retryLimitBounded: maximumAttempts === undefined ? undefined : maximumAttempts > 0,
      scheduleToStartSeconds: durationSeconds(scheduleAttrs.scheduleToStartTimeout),
      startToCloseSeconds: durationSeconds(scheduleAttrs.startToCloseTimeout),
      scheduleToCloseSeconds: durationSeconds(scheduleAttrs.scheduleToCloseTimeout),
    });
    return makeRow(event, type, {
      layer, stage: `activity-${activity}-scheduled`, title: `${label}已调度`, outcome: '已调度，等待执行器领取。',
      input, output, relatedEventIds: related, technical: false,
      decision: maximumAttempts !== undefined
        ? maximumAttempts > 0
          ? `Temporal 历史记录该活动的最大尝试次数为 ${maximumAttempts}；不表示活动内部规则已验证。`
          : 'Temporal 历史记录最大尝试次数为 0，未设置正数重试上限；不表示活动内部规则已验证。'
        : 'Temporal 历史记录该活动已调度；未提供重试上限。',
      evidence: 'history',
    });
  }
  if (type === 'ACTIVITY_TASK_STARTED') {
    const attemptText = attempt === undefined ? '未记录次数' : `第 ${attempt} 次尝试`;
    return makeRow(event, type, {
      layer: 'engine', stage: `activity-${activity}-started`, title: `${label}已启动`, outcome: `活动执行器已启动（${attemptText}）。`,
      input, output: compact({ attempt, previousFailureObserved: isObject(attrs.lastFailure) }), relatedEventIds: related,
      decision: attempt === undefined ? '启动事件存在，但没有可读取的尝试次数。' : `Temporal 历史记录本次活动尝试次数为 ${attempt}。`,
      evidence: 'history',
    });
  }
  if (type === 'ACTIVITY_TASK_CANCEL_REQUESTED') {
    return makeRow(event, type, {
      layer: 'engine', stage: `activity-${activity}-cancel-requested`, title: `${label}收到取消请求`,
      outcome: '已请求取消；活动尚未出现终态。', input,
      output: compact({ attempt }), relatedEventIds: related,
      decision: '取消请求不是 Activity 终态；不能推断为已取消或未产生副作用。', evidence: 'history',
    });
  }
  const result = type === 'ACTIVITY_TASK_COMPLETED' ? resultValue(attrs.result) : undefined;
  const failureObserved = type === 'ACTIVITY_TASK_FAILED' && isObject(attrs.failure);
  const details = observationDetails(observations, scheduleAttrs.activityId);
  let output = {};
  let decision = '';
  if (activity === 'readCandidate') {
    const candidateSha = sha(result?.sha);
    output = compact({ candidateSha, candidatePresent: Boolean(candidateSha) });
    decision = candidateSha
      ? `Temporal 历史记录 readCandidate 返回候选 SHA ${candidateSha}；未从历史证明 adapter 内部校验。`
      : '读结果中没有可验证的候选 SHA；不推断候选有效或通过。';
  } else if (activity === 'readPrePublishReview') {
    const head = sha(result?.head);
    const headMatches = head && input.candidateSha ? head === input.candidateSha : undefined;
    const review = result?.review;
    const status = headMatches && review?.sha === head && ['awaiting-review', 'completed'].includes(review.status)
      ? review.status : undefined;
    output = compact({head, headMatches, status});
    decision = headMatches === true ? '回执中的本地 HEAD 与锁定候选一致。'
      : headMatches === false ? '回执中的本地 HEAD 已偏离锁定候选。' : '本次本地 HEAD 核对待取得回执。';
  } else if (activity === 'watchPrePublishReview') {
    const recheck = typeof result === 'boolean' ? result : undefined;
    output = compact({recheck});
    decision = recheck === true ? '观察返回，Workflow 将重读审查登记与本地 HEAD。'
      : recheck === false ? '观察窗口结束，等待下一段观察。' : '本次观察待取得回执。';
  } else if (activity === 'checkPreReviewBaseDrift') {
    const drifted = typeof result?.drifted === 'boolean' ? result.drifted : undefined;
    const remoteBaseSha = sha(result?.remoteBaseSha);
    output = compact({drifted, remoteBaseSha});
    decision = drifted === true ? '审查前核对到目标分支已前移且远端零写入，转入等待同步最新主线。'
      : drifted === false ? '审查前核对未触发主线同步恢复，继续既有独立审查路径。' : '本次审查前主线核对待取得回执。';
  } else if (activity === 'pushInitialCandidate') {
    const returnedSha = sha(result?.head);
    output = compact({ returnedSha, observedPr: safeInt(result?.observedPr) });
    decision = returnedSha && returnedSha === input.candidateSha
      ? '推送准备已完成，返回的分支 SHA 与候选一致，可以进入首个 PR 的发布步骤。'
      : '尚未取得与候选 SHA 一致的分支回执。';
    if (failureObserved && attrs.failure.applicationFailureInfo?.type === 'InitialPushUncertain') {
      output.pushUncertain = true;
      decision = '首次推送缺少回执，须先只读核对原远端分支。';
    }
  } else if (activity === 'reconcileInitialPush') {
    const [binding, candidate] = payloadValues(scheduleAttrs.input);
    const status = initialPushStatus(result, binding, candidate);
    const observed = details?.find(step => step.title === '只读核对首次推送')?.output;
    output = compact({ status, remoteHead: sha(result?.remoteHead), reason: safeDetailValue('reason', result?.reason),
      pushCount: safeInt(observed?.pushCount), createPostCount: safeInt(observed?.createPostCount) });
    decision = pushReadDecision(status, result?.reason);
  } else if (activity === 'publishCandidate') {
    const returnedSha = sha(result?.head);
    const pr = safeInt(result?.pr);
    output = compact({ pr, returnedSha, resultPresent: isObject(result), status: result?.status === 'created' ? 'created' : undefined });
    const createdObservation = result?.status === 'created'
      ? details?.find(step => step.title === 'GitHub 创建首个 PR')?.output : undefined;
    if (createdObservation) Object.assign(output, compact({
      createPostCount: safeInt(createdObservation.createPostCount),
      createPushCount: safeInt(createdObservation.createPushCount),
    }));
    const matches = input.candidateSha && returnedSha ? input.candidateSha.toLowerCase() === returnedSha.toLowerCase() : undefined;
    decision = result?.status === 'created' && pr
      ? `GitHub 返回新 PR #${pr}。PR 详情和候选 SHA 尚未核验，当前不能检查 CI。`
      : matches === undefined
      ? '发布返回缺少候选 SHA 或请求输入；无法判断返回 head 是否匹配。'
      : `发布返回 PR ${pr ?? '未知'} 与 SHA；返回 head${matches ? '与' : '不与'}请求候选 SHA 一致。历史未证明 adapter 内部校验规则。`;
    const last = details?.filter(step => step.title === '核对原 PR 的发布结果').at(-1)?.output;
    if (failureObserved && last?.head === input.previousSha && last?.readNumber) {
      Object.assign(output, last);
      decision = `修复候选推送后，第 ${last.readNumber} 次回读的 PR 仍显示失败 SHA，尚缺修复 SHA 的发布回执。`;
    }
    const creation = details?.find(step => step.title === 'GitHub 创建首个 PR');
    if (failureObserved && creation?.output.creationApplied === true && creation.output.acknowledgement === 'lost') {
      Object.assign(output, compact({
        creationApplied: true,
        acknowledgement: 'lost',
        createPostCount: safeInt(creation.output.createPostCount),
        createPushCount: safeInt(creation.output.createPushCount),
        pr: safeInt(creation.output.pr),
        returnedSha: sha(creation.output.head),
      }));
      decision = 'GitHub 已创建 PR，但创建请求的响应丢失。创建次数来自模拟外部传输记录。';
    }
    if (pr && matches && input.preparedHead === input.candidateSha && creation?.output.creationApplied === true &&
        creation.output.acknowledgement === 'received') {
      Object.assign(output, compact({ creationApplied: true, acknowledgement: 'received',
        pushCount: safeInt(creation.output.pushCount), createPostCount: safeInt(creation.output.createPostCount) }));
      decision = '使用已确认的分支创建首个 PR，返回的 PR head 与原候选 SHA 一致。';
    }
    if (result?.status === 'created' && pr) {
      const detailsRead = [...maps.scheduled.values()].find(event => {
        if (activityName(event) !== 'confirmCreatedPublication' || Number(eventId(event)) <= Number(eventId(scheduleEvent))) return false;
        const [binding, candidateSha, createdPr] = payloadValues(eventAttrs(event).input);
        return binding?.workflowId === payloadValues(scheduleAttrs.input)[0]?.workflowId &&
          candidateSha === input.candidateSha && createdPr === pr;
      });
      if (detailsRead) related.push(eventId(detailsRead), ...(maps.terminals.get(eventId(detailsRead)) ?? []).map(eventId));
    }
  } else if (activity === 'confirmCreatedPublication') {
    const [binding, candidateSha, requestedPr] = payloadValues(scheduleAttrs.input);
    const status = ['pending', 'confirmed', 'conflict'].includes(result?.status) ? result.status : undefined;
    const prMatches = Number.isSafeInteger(requestedPr) && requestedPr > 0 && result?.pr === requestedPr;
    const bindingMatches = result?.repository === binding?.repository && result?.branch === binding?.branch &&
      result?.baseBranch === binding?.baseBranch;
    const head = sha(result?.head);
    const remoteHead = sha(result?.remoteHead);
    const confirmed = status === 'confirmed' && prMatches && bindingMatches &&
        head === candidateSha && remoteHead === candidateSha && Boolean(sha(candidateSha));
    const conflict = status === 'conflict' || (result?.pr != null && !prMatches) ||
      (result?.repository != null && !bindingMatches) || (head && head !== candidateSha) ||
      (remoteHead && remoteHead !== candidateSha);
    const observed = details?.find(step => step.title === '按编号只读核对新 PR')?.output;
    output = compact({ status: confirmed ? 'confirmed' : conflict ? 'conflict' : 'pending',
      pr: prMatches ? requestedPr : safeInt(result?.pr) ?? safeInt(requestedPr), prReadNumber: safeInt(observed?.prReadNumber),
      readNumber: safeInt(observed?.readNumber),
      head: confirmed ? head : undefined, remoteHead, createPostCount: safeInt(observed?.createPostCount),
      createPushCount: safeInt(observed?.createPushCount), reason: safeDetailValue('reason', result?.reason) });
    decision = confirmed
      ? `只读确认原 PR #${requestedPr} 的仓库、分支和候选 SHA 均匹配，可以继续检查 CI。`
      : conflict ? '按原 PR 编号读取时发现绑定冲突，转人工核对。'
        : '原 PR 编号已保存，但本次详情读取未能确认绑定，原 Run 继续等待。';
    const original = createdPublicationFor(scheduleEvent, maps);
    if (original) related.push(eventId(original), ...(maps.terminals.get(eventId(original)) ?? []).map(eventId));
    if (confirmed && type === 'ACTIVITY_TASK_COMPLETED') {
      const ci = [...maps.scheduled.values()].find(event => activityName(event) === 'inspectCandidate' &&
        Number(eventId(event)) > Number(eventId(scheduleEvent)) &&
        payloadValues(eventAttrs(event).input).some(value => value === requestedPr) &&
        payloadValues(eventAttrs(event).input).some(value => value === candidateSha));
      if (ci) related.push(eventId(ci), ...(maps.terminals.get(eventId(ci)) ?? []).map(eventId));
    }
  } else if (activity === 'reconcilePublication') {
    const status = publicationStatus(result, input.candidateSha, input.pr);
    const last = details?.filter(step => step.title === '核对原 PR 的发布结果').at(-1)?.output;
    output = compact({ status, pr: safeInt(result?.pr), head: sha(result?.head), remoteHead: sha(result?.remoteHead),
      readNumber: last?.readNumber, pushCount: last?.pushCount, sendCount: last?.sendCount });
    decision = publicationDecision(status, result?.reason);
    const original = originalPublication(scheduleEvent, maps);
    if (original) related.push(eventId(original), ...(maps.terminals.get(eventId(original)) ?? []).map(eventId));
  } else if (activity === 'reconcileInitialPublication') {
    const observed = details?.find(step => step.title === '只读核对初次 PR 创建回执')?.output;
    const [expectedBinding, candidate] = payloadValues(scheduleAttrs.input);
    const candidateSha = sha(result?.head);
    const pr = safeInt(result?.pr);
    const status = ['pending', 'confirmed', 'conflict'].includes(result?.status) ? result.status : undefined;
    const bindingMatches = result?.repository === expectedBinding?.repository && result?.branch === expectedBinding?.branch &&
      result?.baseBranch === expectedBinding?.baseBranch;
    const confirmed = status === 'confirmed' && bindingMatches && pr !== undefined &&
      candidateSha && candidateSha.toLowerCase() === candidate?.toLowerCase() &&
      (result.remoteHead === undefined || sha(result.remoteHead) === candidateSha);
    output = compact({
      status: confirmed ? 'confirmed' : status === 'conflict' ? 'conflict' : 'pending',
      pr: confirmed ? pr : undefined,
      head: confirmed ? candidateSha : undefined,
      remoteHead: sha(result?.remoteHead),
      readNumber: safeInt(observed?.readNumber),
      createPostCount: safeInt(observed?.createPostCount),
      createPushCount: safeInt(observed?.createPushCount),
      reason: observed?.reason,
    });
    decision = confirmed
      ? '唯一开放 PR 的仓库、源分支、目标分支、流程标记和候选 SHA 都与原任务匹配。现在可以继续检查该 PR。'
      : status === 'conflict'
        ? 'PR 回读发现与原任务绑定不一致，不能继续自动处理。'
        : observed?.reason === 'pull-not-visible'
          ? 'GitHub 暂未返回匹配的 PR，原 Run 保留待核对状态并稍后重读。'
          : '本次回读尚未取得完整匹配的 PR 证据，原 Run 继续等待。';
    const binding = payloadValues(scheduleAttrs.input)[0];
    const original = [...maps.scheduled.values()].find(event => activityName(event) === 'publishCandidate' &&
      Number(eventId(event)) < Number(scheduleId) &&
      payloadValues(eventAttrs(event).input).some(value => value?.workflowId === binding?.workflowId));
    if (original) related.push(eventId(original), ...(maps.terminals.get(eventId(original)) ?? []).map(eventId));
    if (confirmed && type === 'ACTIVITY_TASK_COMPLETED') {
      const ci = [...maps.scheduled.values()].find(event => activityName(event) === 'inspectCandidate' &&
        Number(eventId(event)) > Number(scheduleId) &&
        payloadValues(eventAttrs(event).input).some(value => value === pr) &&
        payloadValues(eventAttrs(event).input).some(value => value === candidateSha));
      const ciResult = ci && (maps.terminals.get(eventId(ci)) ?? []).find(event =>
        canonicalType(event) === 'ACTIVITY_TASK_COMPLETED' && resultValue(eventAttrs(event).result)?.status === 'passed');
      if (ci) related.push(eventId(ci));
      if (ciResult) related.push(eventId(ciResult));
    }
  } else if (activity === 'reconcileMerge') {
    const [binding, approval] = payloadValues(scheduleAttrs.input);
    const status = mergeReceiptStatus(result, binding, approval);
    const transport = details?.find(entry => entry.title === '只读核对 GitHub 合并回执')?.output;
    output = compact({ status, reason: mergeReceiptReason(result), head: sha(result?.head), mergeSha: status === 'confirmed' ? sha(result.mergeSha) : undefined,
      mergeWriteCount: transport?.mergeWriteCount, readNumber: transport?.readNumber });
    decision = output.reason ? output.reason + '。' + mergeReceiptDecision(status) : mergeReceiptDecision(status);
    const links = originalMerge(scheduleEvent, maps);
    if (links.approval) related.push(eventId(links.approval));
    if (links.original) related.push(eventId(links.original), ...(maps.terminals.get(eventId(links.original)) ?? []).map(eventId));
  } else if (activity === 'inspectCandidate') {
    const status = ciStatus(result?.status);
    const headSha = sha(result?.head);
    output = compact({ ciStatus: status, headSha, checkUrlPresent: typeof result?.checkUrl === 'string' && result.checkUrl.length > 0 });
    const matches = input.candidateSha && headSha ? input.candidateSha.toLowerCase() === headSha.toLowerCase() : undefined;
    decision = status === undefined
      ? '检查返回缺少可识别 CI 状态；不能判定 CI 通过。'
      : `CI 返回 ${status}${matches === undefined ? '；未获得可比较的请求与返回 SHA' : `；返回 head${matches ? '与' : '不与'}请求 SHA 一致`}。仅呈现返回事实。`;
    if (details?.some(entry => entry.title === '核对获批候选的 CI')) {
      const check = approvedCiCheckEvidence(scheduleEvent, result, [...maps.eventById.values()], observations);
      if (check) {
        input.approvalSha = input.candidateSha;
        output.mergeWriteCount = check.mergeWriteCount;
        related.push(eventId(check.approval));
        decision = `按批准记录核对同一 PR 与 SHA。CI 返回 ${status}，此时模拟 GitHub 共收到 ${check.mergeWriteCount} 次合并 PUT。`;
      }
    }
  } else if (activity === 'sendFeedback') {
    const receipt = typeof result?.messageId === 'string' && result.messageId.length > 0;
    output = receipt ? { receiptPresent: true } : { receiptObserved: false };
    const transfer = details?.find(entry => entry.title === 'Orca 外部反馈传输');
    const intent = details?.find(entry => entry.title === '适配器反馈状态' || entry.title === '适配器反馈恢复');
    if (transfer) {
      const facts = transfer.output;
      const [binding] = payloadValues(scheduleAttrs.input);
      input.boundSessionFingerprint = fingerprint(binding?.sessionId);
      Object.assign(output, compact({
        targetSessionFingerprint: facts.targetSessionFingerprint, operationFingerprint: facts.operationFingerprint,
        sendCount: safeInt(facts.sendCount), acknowledgement: facts.acknowledgement, intentState: intent?.output.status,
      }));
    }
    if (output.acknowledgement === 'lost' && output.intentState === 'pending' && type === 'ACTIVITY_TASK_FAILED') {
      decision = '模拟传输已收下反馈，回执丢失。适配器保留已尝试的发送记录，反馈 Activity 以失败结束。';
    } else {
      decision = receipt ? 'Activity 返回了反馈回执；回执标识已隐藏。' : '未观察到反馈回执；历史不能证明远端是否收到反馈。';
    }
  } else if (activity === 'reconcileFeedback') {
    const status = feedbackReceiptStatus(result);
    const [binding] = payloadValues(scheduleAttrs.input);
    const observed = details?.find(step => ['核对原操作回执', '适配器反馈恢复'].includes(step.title))?.output;
    Object.assign(input, compact({ boundSessionFingerprint: fingerprint(binding?.sessionId) }));
    output = compact({
      status, receiptPresent: status === undefined ? undefined : status === 'confirmed',
      operationFingerprint: observed?.operationFingerprint, sendCount: observed?.sendCount,
      historyBodyMatched: observed?.historyBodyMatched, messageIdMatched: observed?.historyMessageMatched,
    });
    const originalId = maps.feedbackWrites.get(feedbackOperation(scheduleAttrs));
    if (originalId && Number(originalId) < Number(scheduleId)) {
      related.push(originalId, ...(maps.terminals.get(originalId) ?? [])
        .filter(item => Number(eventId(item)) < Number(scheduleId)).map(eventId));
    }
    decision = status === 'confirmed' ? '已按原操作取得反馈回执，可以继续等原会话的返修候选。'
      : status === 'pending' ? '本次回读仍缺匹配回执，原任务继续等待核对。'
        : '本次核对没有返回可确认的反馈回执。';
  } else if (activity === 'mergeCandidate') {
    const approvalSha = input.approvalSha;
    const candidateSha = input.candidateSha;
    const mergeSha = sha(result?.mergeSha);
    const approvalMatches = approvalSha && candidateSha ? approvalSha.toLowerCase() === candidateSha.toLowerCase() : undefined;
    output = compact({ approvalSha, candidateSha, mergeSha, approvalMatches });
    decision = mergeSha
      ? `mergeCandidate 返回合并 SHA ${mergeSha}${approvalMatches === undefined ? '' : `；历史输入中的批准候选${approvalMatches ? '与' : '不与'}合并候选一致`}。adapter 内部授权校验不由此历史证明。`
      : '未观察到合并 SHA；不能判定合并完成或授权校验通过。';
    if (failureObserved && attrs.failure.applicationFailureInfo?.type === 'MergeReceiptUncertain') {
      output.receiptUncertain = true;
      decision = 'Worker 未取得可靠的 GitHub 合并回执，需要回读原 PR。';
    }
    const transfer = details?.find(entry => entry.title === 'GitHub 合并请求');
    if (failureObserved && attrs.failure?.applicationFailureInfo?.type === 'MergeCheckPendingBeforeWrite') {
      output.ciStatus = 'pending';
      decision = '合并适配器最后一次读到 CI 待定，合并被推迟。';
      const read = details?.find(entry => entry.title === '合并写入前复核 CI' && entry.input.pr === input.pr &&
        entry.input.candidateSha === candidateSha && entry.output.status === 'pending' &&
        entry.output.head === candidateSha && entry.output.mergeWriteCount === 0);
      if (approvalMatches && read) output.mergeWriteCount = 0;
    }
    if (!failureObserved && mergeSha && approvalMatches && transfer?.input.pr === input.pr &&
        transfer.input.candidateSha === candidateSha && transfer.output.sha === candidateSha &&
        transfer.output.acknowledgement === 'received' && transfer.output.mergeWriteCount > 0) {
      Object.assign(output, { mergeWriteCount: transfer.output.mergeWriteCount, acknowledgement: 'received' });
    }
    if (failureObserved && transfer?.output.acknowledgement === 'lost' && transfer.output.mergeWriteCount > 0) {
      Object.assign(output, { mergeWriteCount: transfer.output.mergeWriteCount, acknowledgement: 'lost' });
      decision = '模拟 GitHub 已执行合并并丢弃回执，Worker 未取得合并 SHA。';
    }
  } else {
    output = { activityName: activity === 'unknown' ? 'unknown' : activity, resultPresent: isObject(result), failureObserved };
    decision = `记录到${label}终态；没有该 Activity 的领域映射或受控 adapter 观测。`;
  }
  // Older workflows performed the same git push inside publishCandidate.
  const pushed = details?.find(step => step.title === 'Git 首次推送候选')?.output;
  if (failureObserved && ['pushInitialCandidate', 'publishCandidate'].includes(activity) &&
      pushed?.acknowledgement === 'lost' && pushed.remoteHead && pushed.remoteHead === input.candidateSha) {
    Object.assign(output, compact({ acknowledgement: 'lost', remoteHead: pushed.remoteHead,
      pushCount: safeInt(pushed.pushCount), createPostCount: safeInt(pushed.createPostCount) }));
    decision = '模拟 Git 远端已收到原候选，推送回执丢失。写入次数取自此事件时的外部传输记录。';
  }
  const isKnown = activityLayers.has(activity);
  const evidence = details?.length ? 'adapter' : isKnown ? environmentEvidence(layer, isSimulated) : 'unknown';
  if (details?.length) decision += ' 详细规则来自受控 adapter 观测。';
  else if (isKnown) decision += isSimulated
    ? ' 当前 mode/domain 标记为模拟；没有 adapter 内部规则观测。'
    : ' 没有 adapter 观测，内部规则结果未知。';
  let terminalOutcome = type === 'ACTIVITY_TASK_COMPLETED' ? `${label}返回完成`
    : type === 'ACTIVITY_TASK_FAILED' ? `${label}执行失败`
      : type === 'ACTIVITY_TASK_TIMED_OUT' ? `${label}执行超时` : `${label}已取消`;
  if (activity === 'reconcilePublication' && output.status) {
    const read = output.readNumber ? `第 ${output.readNumber} 次回读` : '回读';
    const outcomes = { confirmed: '已确认修复 SHA', conflict: '发现发布证据冲突', pending: '仍待核对' };
    terminalOutcome = `${read}${outcomes[output.status]}`;
  }
  if (activity === 'reconcileInitialPush' && output.status) {
    terminalOutcome = { confirmed: '远端分支与候选 SHA 一致', conflict: '首次推送证据冲突', pending: '远端分支仍待核对' }[output.status];
  }
  if (activity === 'reconcileInitialPublication' && output.status) {
    const read = output.readNumber ? `第 ${output.readNumber} 次回读` : '回读';
    terminalOutcome = output.status === 'confirmed' ? `${read}已确认首个 PR`
      : output.status === 'conflict' ? `${read}发现发布冲突` : `${read}仍待核对首个 PR`;
  }
  if (activity === 'reconcileMerge' && output.status) {
    terminalOutcome = { pending: '合并回执待核对', confirmed: '已确认原 PR 合并', conflict: '合并证据冲突' }[output.status];
  }
  return makeRow(event, type, {
    layer, stage: `activity-${activity}-${stageSuffix}`, title: `${label}${stageSuffix === 'completed' ? '结果' : '终态'}`,
    outcome: terminalOutcome, input, output, relatedEventIds: related, decision, evidence, details,
  });
}
function projectTimerRow(event, type, timerMaps) {
  const attrs = eventAttrs(event);
  const id = eventId(event);
  if (type === 'TIMER_STARTED') {
    const paired = timerMaps.fired.get(id);
    return makeRow(event, type, {
      layer: 'engine', stage: 'timer-started', title: '定时器已启动', outcome: '时序引擎等待计时开始。',
      input: {}, output: compact({ intervalSeconds: durationSeconds(attrs.startToFireTimeout) }),
      relatedEventIds: paired ? [eventId(paired)] : [],
      decision: durationSeconds(attrs.startToFireTimeout) === undefined ? '定时器已启动，但历史没有可读取的间隔。' : `Temporal 历史记录定时等待 ${durationSeconds(attrs.startToFireTimeout)} 秒。`,
    });
  }
  const startId = eventRefs(attrs.startedEventId)[0];
  const started = timerMaps.started.get(startId);
  const interval = started ? durationSeconds(eventAttrs(started).startToFireTimeout) : undefined;
  return makeRow(event, type, {
    layer: 'engine', stage: type === 'TIMER_FIRED' ? 'timer-fired' : 'timer-canceled',
    title: type === 'TIMER_FIRED' ? '定时器触发' : '定时器已取消',
    outcome: type === 'TIMER_FIRED' ? '等待时间结束' : '等待被取消', input: compact({ intervalSeconds: interval }),
    output: {}, relatedEventIds: startId ? [startId] : [],
    decision: startId ? `该事件关联已启动的定时器${interval === undefined ? '' : `（${interval} 秒）`}。` : '历史没有对应的定时器启动事件。',
  });
}
function pushReadDecision(status, reason) {
  return status === 'confirmed' ? '只读取得原仓库源分支的完整 SHA，与候选一致，可以继续发布首个 PR。'
      : status === 'conflict' ? '远端分支或任务绑定与候选冲突，转人工核对。'
        : reason === 'branch-missing' ? '本次只读查询尚未看见原远端分支，原 Run 继续等待。'
          : '本次只读查询尚未取得原远端分支与候选匹配的证据。';
}

function publicationDecision(status, reason) {
  if (status === 'confirmed') return '原 PR 与远端分支都指向修复 SHA，工作流可以继续检查 CI。';
  if (status === 'pending') return reason === 'previous-head-visible'
    ? '回读仍看到失败 SHA，继续等待原 PR 和分支同时确认修复 SHA。'
    : '本次回读尚未取得足够的发布证据，继续等待核对。';
  if (status === 'conflict') {
    const reasons = { 'pr-closed': '原 PR 已关闭', 'pr-binding': 'PR 绑定不匹配', 'branch-missing': '远端分支缺失',
      'unexpected-head': 'PR 或分支出现意外 SHA', 'binding-or-scope': '候选绑定或变更范围不匹配',
      'base-diverged': '修复候选未包含目标分支的当前基线' };
    return `${Object.hasOwn(reasons, reason) ? reasons[reason] : '发布证据冲突'}，需要人工核对。`;
  }
  return '本次核对没有返回可验证的发布结果。';
}

function projectUpdateRow(event, type, eventById) {
  const attrs = eventAttrs(event);
  if (type === 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED' || type === 'WORKFLOW_EXECUTION_UPDATE_ADMITTED' || type === 'WORKFLOW_EXECUTION_UPDATE_REJECTED') {
    const request = attrs.acceptedRequest?.input ?? attrs.admittedRequest?.input ?? attrs.request?.input ?? {};
    const args = payloadValues(request.args);
    const approval = isObject(args[0]) ? args[0] : {};
    const updateName = validName(request.name);
    const acceptedOutcomes = { reconcileFeedback: '反馈核对请求已接受', reconcilePublication: '发布核对请求已接受', reconcileMerge: '合并回执核对请求已接受', approve: '审批更新已接受' };
    const linked = type === 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED'
      ? [...eventById.entries()].find(([, candidate]) => canonicalType(candidate) === 'WORKFLOW_EXECUTION_UPDATE_COMPLETED' && String(eventAttrs(candidate).acceptedEventId) === eventId(event))
      : undefined;
    return makeRow(event, type, {
      layer: 'engine', stage: type.toLowerCase().replaceAll('_', '-'), title: '工作流更新',
      outcome: type === 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED' ? (Object.hasOwn(acceptedOutcomes, updateName) ? acceptedOutcomes[updateName] : '更新已接受')
        : type === 'WORKFLOW_EXECUTION_UPDATE_REJECTED' ? '更新已拒绝' : '更新已进入处理',
      input: compact({ updateName, candidateSha: sha(args[0]), approvalSha: sha(approval.sha), pr: safeInt(approval.pr) }),
      output: compact({ updateName }), relatedEventIds: linked ? [eventId(linked[1])] : [],
      decision: updateName === 'approve'
        ? 'Temporal 历史记录 approve 更新的接受/处理状态及可解码的候选 SHA；不暴露 decisionId，也不推断未记录的校验细节。'
        : '仅呈现 Temporal 历史记录的更新生命周期。',
    });
  }
  const acceptedId = eventRefs(attrs.acceptedEventId)[0];
  const acceptedEvent = acceptedId ? eventById.get(acceptedId) : undefined;
  const acceptedAttrs = acceptedEvent ? eventAttrs(acceptedEvent) : {};
  const request = acceptedAttrs.acceptedRequest?.input ?? {};
  const args = payloadValues(request.args);
  const approval = isObject(args[0]) ? args[0] : {};
  const outcome = attrs.outcome?.success;
  const updateResult = resultValue(outcome);
  const updateFailure = attrs.outcome?.failure;
  const publication = request.name === 'reconcilePublication';
  const mergeRead = request.name === 'reconcileMerge';
  const pushRead = publication && isObject(updateResult) && Object.hasOwn(updateResult, 'remoteHead') &&
    !Object.hasOwn(updateResult, 'pr') && !Object.hasOwn(updateResult, 'head');
  const binding = pushRead ? payloadValues(eventAttrs(eventById.get('1')).input)[0] : undefined;
  const status = pushRead ? initialPushStatus(updateResult, binding, args[0]) : publication ? publicationStatus(updateResult, args[0], updateResult?.pr)
    : mergeRead && (['pending', 'conflict'].includes(updateResult?.status) ||
      (updateResult?.status === 'confirmed' && sha(args[0]) && args[0] === updateResult.head && sha(updateResult.mergeSha))) ? updateResult.status
    : request.name === 'reconcileFeedback' ? feedbackReceiptStatus(updateResult)
    : request.name === 'approve' && updateResult?.status === 'accepted' && updateResult.pr === approval.pr &&
      sha(updateResult.sha) === approval.sha ? 'accepted' : undefined;
  return makeRow(event, type, {
    layer: 'engine', stage: 'workflow-execution-update-completed', title: '工作流更新处理完成',
    outcome: updateFailure ? '更新处理失败' : '更新处理成功',
    input: compact({ updateName: validName(request.name), candidateSha: sha(args[0]), approvalSha: sha(approval.sha), pr: safeInt(approval.pr) }),
    output: compact({ mergeSha: !mergeRead || status === 'confirmed' ? sha(updateResult?.mergeSha) : undefined, success: !updateFailure,
      status, head: publication ? sha(updateResult?.head) : undefined, remoteHead: publication ? sha(updateResult?.remoteHead) : undefined }),
    relatedEventIds: acceptedId ? [acceptedId] : [],
    decision: updateFailure ? '更新失败；失败详情已省略。' : pushRead ? pushReadDecision(status, updateResult?.reason)
      : publication ? publicationDecision(status, updateResult?.reason) : mergeRead ? (status ? 'Workflow 返回本次合并回执核对结果。' : '本次核对请求返回的证据不完整。') : request.name === 'reconcileFeedback'
      ? 'Workflow 返回本次反馈核对结果。' : status === 'accepted' ? '工作流记录了对这一 PR 和候选 SHA 的批准。' : updateResult?.mergeSha
      ? `更新返回合并 SHA ${sha(updateResult.mergeSha)}。`
      : '更新已完成，但历史未包含可验证的合并 SHA。',
  });
}
function projectLifecycleRow(event, type, environment, eventById) {
  const attrs = eventAttrs(event);
  if (type === 'WORKFLOW_EXECUTION_STARTED') {
    const inputValues = payloadValues(attrs.input);
    const workflowInput = isObject(inputValues[0]) ? inputValues[0] : {};
    return makeRow(event, type, {
      layer: 'engine', stage: 'workflow-started', title: '工作流启动', outcome: 'Temporal 工作流已启动。',
      input: compact({ baseSha: sha(workflowInput.baseSha), maxRepairs: safeInt(workflowInput.maxRepairs) }),
      output: safeEnvironment(environment), decision: '启动参数仅投影安全字段；workflow 身份、仓库位置与会话标识均已省略。',
    });
  }
  if (type === 'WORKFLOW_EXECUTION_COMPLETED') {
    const output = resultValue(attrs.result);
    return makeRow(event, type, {
      layer: 'engine', stage: 'workflow-completed', title: '工作流完成', outcome: 'Temporal 工作流正常完成。',
      output: compact({ phase: safePhase(output?.phase) }), decision: '完成状态来自 Temporal workflow 结果。',
    });
  }
  const outcomes = {
    WORKFLOW_EXECUTION_FAILED: ['工作流失败', 'Temporal 工作流失败；错误正文已省略。'],
    WORKFLOW_EXECUTION_TIMED_OUT: ['工作流超时', 'Temporal 工作流执行超时。'],
    WORKFLOW_EXECUTION_CANCELED: ['工作流取消', 'Temporal 工作流已取消。'],
    WORKFLOW_EXECUTION_TERMINATED: ['工作流终止', 'Temporal 工作流被终止。'],
    WORKFLOW_EXECUTION_CONTINUED_AS_NEW: ['工作流继续执行', 'Temporal 创建了新的 workflow run。'],
    WORKFLOW_EXECUTION_CANCEL_REQUESTED: ['工作流收到取消请求', 'Temporal 记录了取消请求。'],
    WORKFLOW_EXECUTION_SIGNALED: ['工作流收到 Signal', 'Temporal 记录了 Signal；原始内容已省略。'],
  };
  const [title, decision] = outcomes[type] ?? ['Temporal 工作流事件', '仅呈现 Temporal 历史中可观察到的生命周期事实。'];
  const related = type === 'WORKFLOW_EXECUTION_CONTINUED_AS_NEW' && attrs.newExecutionRunId ? [] : [];
  return makeRow(event, type, {
    layer: 'engine', stage: type.toLowerCase().replaceAll('_', '-'), title, outcome: eventOutcome(type),
    output: type === 'WORKFLOW_EXECUTION_SIGNALED' ? { signalPayloadPresent: payloadValues(attrs.input).length > 0 } : {},
    relatedEventIds: related, decision,
  });
}
function projectWorkflowTask(event, type) {
  const attrs = eventAttrs(event);
  const output = compact({
    attempt: safeInt(attrs.attempt),
    scheduledEventId: safeInt(attrs.scheduledEventId),
    startedEventId: safeInt(attrs.startedEventId),
  });
  const verb = type.endsWith('_SCHEDULED') ? '已调度' : type.endsWith('_STARTED') ? '已启动' : type.endsWith('_COMPLETED') ? '已完成' : type.endsWith('_TIMED_OUT') ? '超时' : '失败';
  return makeRow(event, type, {
    layer: 'engine', stage: type.toLowerCase().replaceAll('_', '-'), title: `工作流任务${verb}`,
    outcome: `工作流任务${verb}。`, output, technical: true,
    relatedEventIds: [...eventRefs(attrs.scheduledEventId), ...eventRefs(attrs.startedEventId)],
    decision: 'Temporal 执行引擎事件，保留供展开查看；不代表业务 Activity 的 adapter 校验。', evidence: 'history',
  });
}
function projectGeneric(event, type) {
  const attrs = eventAttrs(event);
  return makeRow(event, type, {
    layer: 'engine', stage: type.toLowerCase().replaceAll('_', '-'), title: type.startsWith('UNKNOWN_') ? '未知时序事件' : '时序引擎事件',
    outcome: type.startsWith('UNKNOWN_') ? '历史包含未识别事件，仍保留该行。' : eventOutcome(type),
    output: type.startsWith('UNKNOWN_') ? compact({ eventType: typeof event.eventType === 'string' ? event.eventType.slice(0, 80) : undefined }) : {},
    decision: '未对该事件推断业务规则；仅显示其存在。', evidence: type.startsWith('UNKNOWN_') ? 'unknown' : 'history',
  });
}

// Driver observations record transport counts. Bind them to this execution's failed write
// and, when the Workflow owns the readback, its recorded Activity result.
function feedbackRecoveryRow(observation, maps, events) {
  const facts = observation?.output;
  if (!facts || facts.workerRestarted !== true ||
      !['reconciliation-required', 'awaiting-feedback-reconciliation', 'awaiting-repair-candidate'].includes(facts.phase) ||
      typeof observation.operationKey !== 'string' || !observation.operationKey) return null;
  const replay = observation.title === '重启 Worker 并回放原执行';
  if (!replay && observation.title !== '沿原操作键核对反馈回执') return null;
  const scheduled = [...maps.scheduled.values()].find(event => {
    const attrs = eventAttrs(event);
    return activityName(event) === 'sendFeedback' && attrs.activityId === facts.activityId &&
      payloadValues(attrs.input)[1]?.key === observation.operationKey;
  });
  if (!scheduled) return null;
  const scheduleId = eventId(scheduled);
  const failure = maps.terminals.get(scheduleId)?.find(event => canonicalType(event) === 'ACTIVITY_TASK_FAILED');
  if (!failure) return null;
  const legacy = facts.phase === 'reconciliation-required';
  let witness;
  if (legacy) {
    witness = events.find(event => canonicalType(event) === 'WORKFLOW_EXECUTION_COMPLETED' &&
      resultValue(eventAttrs(event).result)?.phase === facts.phase);
    if (!witness) return null;
  } else if (!replay) {
    const operation = feedbackOperation(eventAttrs(scheduled));
    const readback = [...maps.scheduled.values()].find(event =>
      activityName(event) === 'reconcileFeedback' && eventAttrs(event).activityId === facts.readbackActivityId &&
      operation && feedbackOperation(eventAttrs(event)) === operation);
    if (!readback) return null;
    const expected = facts.phase === 'awaiting-repair-candidate' ? 'confirmed' : 'pending';
    witness = maps.terminals.get(eventId(readback))?.find(event =>
      canonicalType(event) === 'ACTIVITY_TASK_COMPLETED' && feedbackReceiptStatus(resultValue(eventAttrs(event).result)) === expected);
    if (!witness || (expected === 'confirmed' ? facts.status !== 'complete' || facts.messageIdMatched !== true : facts.status !== 'pending'))
      return null;
  }
  const task = maps.eventById.get(String(legacy ? eventAttrs(witness).workflowTaskCompletedEventId : facts.resumedTaskEventId));
  const resumedTask = task && canonicalType(task) === 'WORKFLOW_TASK_COMPLETED' &&
    eventId(task) === facts.resumedTaskEventId && Number(eventId(task)) > Number(eventId(failure)) &&
    eventAttrs(task).identity && eventAttrs(failure).identity && eventAttrs(task).identity !== eventAttrs(failure).identity;
  if (!legacy && !resumedTask) return null;
  const [binding, receipt] = payloadValues(eventAttrs(scheduled).input);
  const before = safeInt(facts.sendCountBefore);
  const after = safeInt(facts.sendCount);
  const matched = facts.messageIdMatched === true && facts.status === 'complete';
  let title = observation.title;
  let outcome = '重启后工作流仍为待核对';
  let decision = '场景驱动沿原操作键调用适配器，记录核对结果。';
  if (replay) {
    decision = resumedTask ? '原 Worker 报告反馈 Activity 失败，新 Worker 完成后续工作流任务。场景查询记录了此时的待核对状态。'
      : '场景驱动在新 Worker 上查询原执行，工作流仍为待核对。';
  } else if (facts.historyBodyMatched === false && facts.messageIdMatched === false && facts.status === 'pending') {
    title = '原会话缺少匹配的反馈消息';
    outcome = '本地回执仍为待核对';
    decision = '原会话的可见历史中缺少与反馈正文匹配的消息，适配器保留原操作的待核对记录。';
  } else if (matched && before !== undefined && after === before) {
    decision = '场景驱动沿原操作键回读原会话。历史消息与持久回执的消息 ID 匹配，核对前后发送次数相同。';
  }
  if (!legacy && matched) {
    outcome = '已核对回执，原工作流等待返修候选';
    decision = 'Workflow 的核对 Activity 找到原消息回执，查询显示原执行恢复等待返修候选。';
  }
  return makeRow({}, '', {
    layer: replay ? 'engine' : 'pattern', stage: 'recovery-reconciliation', title,
    outcome, decision, evidence: 'scenario',
    input: compact({ boundSessionFingerprint: fingerprint(binding?.sessionId), candidateSha: sha(receipt.sha),
      pr: safeInt(receipt.pr), operationFingerprint: fingerprint(facts.operationId) }),
    output: compact({ workerRestarted: true, phase: facts.phase, sendCountBefore: before,
      sendCount: after, historyBodyMatched: typeof facts.historyBodyMatched === 'boolean' ? facts.historyBodyMatched : undefined,
      messageIdMatched: typeof facts.messageIdMatched === 'boolean' ? facts.messageIdMatched : undefined,
      intentState: ['pending', 'complete'].includes(facts.status) ? facts.status : undefined }),
    relatedEventIds: [scheduleId, eventId(failure), resumedTask ? eventId(task) : null, witness ? eventId(witness) : null],
  });
}

// Enrich the first workflow task completed by the replacement Worker, keeping its event ID and position.
function workerReplayRow(facts, maps, events) {
  const mergeRead = facts.kind === 'merge-worker-replay';
  const activity = mergeRead ? 'reconcileMerge' : 'reconcilePublication';
  const phase = mergeRead ? 'awaiting-merge-reconciliation' : 'awaiting-publication-reconciliation';
  const startEvent = events.find(event => canonicalType(event) === 'WORKFLOW_EXECUTION_STARTED');
  if (!startEvent || !facts.previousWorkerIdentity || !facts.workerIdentity || facts.previousWorkerIdentity === facts.workerIdentity ||
      facts.phase !== phase || !fingerprint(facts.runId)) return null;
  const start = eventAttrs(startEvent);
  const [binding] = payloadValues(start.input);
  if (!binding?.workflowId || binding.workflowId !== facts.workflowId || start.originalExecutionRunId !== facts.runId) return null;
  const readback = [...maps.scheduled.values()].find(event => activityName(event) === activity &&
    eventAttrs(event).activityId === facts.readbackActivityId);
  const { original, approval } = mergeRead ? originalMerge(readback, maps) : { original: originalPublication(readback, maps) };
  if (mergeRead && (!approval || safeInt(facts.mergeWriteCount) === undefined)) return null;
  if (!original) return null;
  const failure = (maps.terminals.get(eventId(original)) ?? []).find(event =>
    canonicalType(event) === 'ACTIVITY_TASK_FAILED' && eventAttrs(event).identity === facts.previousWorkerIdentity);
  if (!failure || !readback) return null;
  const resumed = events.find(event => canonicalType(event) === 'WORKFLOW_TASK_COMPLETED' &&
    Number(eventId(event)) > Number(eventId(failure)) && Number(eventId(event)) < Number(eventId(readback)) &&
    eventAttrs(event).identity === facts.workerIdentity);
  if (!resumed) return null;
  if (mergeRead) return makeRow(resumed, canonicalType(resumed), {
    layer: 'engine', stage: 'merge-worker-replay', title: '重启 Worker 并核对原合并', outcome: '原 Run 继续等待合并回执',
    input: activityInput(activity, eventAttrs(readback)),
    decision: '新 Worker 接手同一 Run，沿用原批准只读核对。合并请求次数来自试验夹具的外部传输记录。',
    output: { workerRestarted: true, sameRun: true, runFingerprint: fingerprint(facts.runId),
      phase: facts.phase, mergeWriteCount: safeInt(facts.mergeWriteCount) },
    relatedEventIds: [eventId(startEvent), eventId(approval), eventId(original), eventId(failure), eventId(readback)], evidence: 'scenario',
  });
  return makeRow(resumed, canonicalType(resumed), {
    layer: 'engine', stage: 'publication-worker-replay', title: '重启 Worker 并核对原 PR', outcome: '原 Run 继续等待发布回执',
    input: activityInput('reconcilePublication', eventAttrs(readback)),
    decision: '新 Worker 接手同一 Run。场景查询仍为待核对，下一次核对只读取原 PR 与远端分支。',
    output: compact({ workerRestarted: true, sameRun: true, runFingerprint: fingerprint(facts.runId), phase: facts.phase,
      pushCount: safeInt(facts.pushCount), sendCount: safeInt(facts.sendCount) }),
    relatedEventIds: [eventId(startEvent), eventId(original), eventId(failure), eventId(readback)], evidence: 'scenario',
  });
}

function initialPublicationReplayRow(facts, events, adapterObservations) {
  const proof = initialPublicationReplayEvidence(facts, events, adapterObservations);
  if (!proof || !fingerprint(facts.runId)) return null;
  const { task, started, original, failed, reads, readResults, ci, ciResult, binding, candidateSha } = proof;
  return makeRow(task, canonicalType(task), {
    layer: 'engine', stage: 'initial-publication-worker-replay',
    title: '重启 Worker 等待核对首个 PR',
    outcome: '同一 Run 恢复，继续等待 PR 核对',
    input: compact({ candidateSha, branch: safeBranch(binding.branch), baseBranch: safeBranch(binding.baseBranch) }),
    decision: '新 Worker 接手原 Run，沿用原候选 SHA，并进入等待首次 PR 核对状态。后续回读结果和 CI 按各自事件记录。',
    output: { workerRestarted: true, sameRun: true, runFingerprint: fingerprint(facts.runId),
      candidateSha, createPostCount: 1, createPushCount: 1,
      phase: 'awaiting-initial-publication-reconciliation' },
    relatedEventIds: [eventId(started), eventId(original), eventId(failed), ...reads.map(eventId),
      ...readResults.map(eventId), eventId(ci), eventId(ciResult)],
    evidence: 'scenario',
  });
}

function initialPushReplayRow(facts, events, observations) {
  const proof = initialPushReplayEvidence(facts, events, observations);
  if (!proof) return null;
  const { task, started, original, failed, binding, candidateSha, reads, readResults, publish, published } = proof;
  return makeRow(task, canonicalType(task), {
    layer: 'engine', stage: 'initial-push-worker-replay', title: '重启 Worker 核对首次推送',
    outcome: '同一 Run 恢复，继续等待分支核对',
    input: compact({ candidateSha, branch: safeBranch(binding.branch), baseBranch: safeBranch(binding.baseBranch) }),
    decision: '新 Worker 接手同一 Run，沿原候选等待只读核对。此时的写入计数取自重启观测。',
    output: { workerRestarted: true, sameRun: true, runFingerprint: fingerprint(facts.runId),
      pushCount: facts.pushCount, createPostCount: facts.createPostCount, phase: facts.resumedPhase },
    relatedEventIds: [started, original, failed, ...reads, ...readResults, publish, published].filter(Boolean).map(eventId),
    evidence: 'scenario',
  });
}

function knownPrReplayRow(facts, events, adapterObservations) {
  const proof = knownPrReadbackEvidence(facts, events, adapterObservations);
  if (!proof) return null;
  const { started, task, create, createdEvent, beforeRestartObservation, readResults, ci } = proof;
  return makeRow(task, canonicalType(task), {
    layer: 'engine', stage: 'known-pr-readback-worker-replay', title: '重启 Worker 核对已创建的 PR',
    outcome: '同一 Run 恢复，继续只读核对原 PR 编号',
    input: compact({ candidateSha: facts.candidateSha, pr: facts.pr }),
    decision: '新 Worker 接手同一 Run，沿用已记录的 PR 编号执行只读核对。此时没有再次创建 PR。',
    output: { workerRestarted: true, sameRun: true, runFingerprint: fingerprint(facts.runId),
      pr: facts.pr, createPostCount: facts.createPostCount, createPushCount: facts.createPushCount,
      prReadNumber: beforeRestartObservation.prReadNumber,
      readbackStatus: facts.readbackStatus, phase: 'awaiting-initial-publication-reconciliation' },
    relatedEventIds: [eventId(started), eventId(create), eventId(createdEvent),
      ...readResults.map(eventId), ...(ci ? [eventId(ci)] : [])],
    evidence: 'scenario',
  });
}

function approvedCiReplayRow(facts, events, observations) {
  const proof = approvedCiReplayEvidence(facts, events, observations);
  if (!proof) return null;
  return makeRow(proof.task, canonicalType(proof.task), {
    layer: 'engine', stage: facts.kind, title: '重启 Worker 继续合并前 CI 复核',
    outcome: '同一 Run 继续等待获批 SHA 的 CI',
    input: { pr: facts.pr, approvalSha: facts.candidateSha },
    decision: '新 Worker 接手原 Run。重启前后的检查仍绑定原批准，模拟 GitHub 两次读数均为零次合并 PUT。',
    output: { sameRun: true, workerRestarted: true, runFingerprint: fingerprint(facts.runId),
      ciStatus: 'pending', phase: facts.phase, mergeWriteCount: 0 },
    relatedEventIds: [proof.started, proof.approval, proof.before, proof.after].map(eventId),
    evidence: 'scenario',
  });
}

/** Project a complete Temporal history into privacy-filtered pattern/domain/engine rows. */
function sliceGateRow(event, type, maps, start) {
  if (type !== 'ACTIVITY_TASK_COMPLETED') return null;
  const attrs = eventAttrs(event);
  const scheduled = String(attrs.scheduledEventId);
  const schedule = maps.scheduled.get(scheduled);
  const gate = slicePrGateObservation(start, schedule && eventAttrs(schedule), resultValue(attrs.result));
  if (!gate) return null;
  const {context: {gate: pin, target, round}, result: {verdict, receipt}} = gate;
  return makeRow(event, type, {
    layer: 'domain', stage: 'slice-gate-' + pin.id, title: '切片交付门禁 · ' + pin.id, outcome: verdict,
    input: {candidateSha: target.sha, pr: target.pr, baseSha: target.baseSha, attempt: round},
    output: compact({verdict, mergeSha: sha(receipt?.mergeSha), testedSha: sha(receipt?.testedSha),
      expectedAttempt: safeInt(receipt?.expectedAttempt), attempt: safeInt(receipt?.attempt)}),
    decision: '按子 Run 固定的门禁清单核对这一轮的候选与回执。',
    relatedEventIds: [scheduled],
  });
}

function historyProjection(history, environment, adapterObservations) {
  const ordered = orderEvents(history?.events);
  const events = ordered.map(item => item.event);
  const maps = pairedActivityMaps(events);
  const timerMaps = timerPairMaps(events);
  const simulated = simulationMode(environment);
  const start = events[0]?.workflowExecutionStartedEventAttributes;
  function rowFor(event) {
    const type = canonicalType(event);
    if (type.startsWith('WORKFLOW_TASK_')) return projectWorkflowTask(event, type);
    if (type === 'ACTIVITY_TASK_COMPLETED') {
      const core = deliveryCoreActivityRow(start, maps.scheduled.get(String(eventAttrs(event).scheduledEventId)), event);
      if (core) return core;
    }
    if (type.startsWith('ACTIVITY_TASK_')) return sliceGateRow(event, type, maps, start) ??
      projectActivityRow(event, type, maps, adapterObservations, simulated);
    if (type.startsWith('TIMER_')) return projectTimerRow(event, type, timerMaps);
    if (type.startsWith('WORKFLOW_EXECUTION_UPDATE_')) return projectUpdateRow(event, type, maps.eventById);
    if (type.startsWith('WORKFLOW_EXECUTION_')) return projectLifecycleRow(event, type, environment, maps.eventById);
    return projectGeneric(event, type);
  }
  return { events, maps, rowFor };
}

export function projectHistoryStep(history, id) {
  const { maps, rowFor } = historyProjection(history);
  const event = maps.eventById.get(String(id));
  if (!event) return null;
  const { layer, input, output, relatedEventIds, decision } = rowFor(event);
  const step = { layer, input, decision, output, relatedEventIds };
  // The signed delivery also exposes its verified binding and decision ID.
  // Use the recorded action here instead of the experiment archive's coverage note.
  if (canonicalType(event) === 'WORKFLOW_EXECUTION_STARTED')
    step.decision = 'Temporal 使用任务的启动参数创建这次 Workflow 执行。';
  if (canonicalType(event) === 'WORKFLOW_EXECUTION_UPDATE_ACCEPTED' && input.updateName === 'approve')
    step.decision = input.pr && input.approvalSha
      ? 'Workflow 已接受合并批准请求。该请求记录了获批的 PR 和完整候选 SHA。'
      : 'Workflow 已接受合并批准请求。';
  return step;
}

function checkpointRows(rows, steps) {
  const byId = new Map(steps.map(row => [row.eventId, row]));
  return rows.map(row => byId.get(row.eventId) ?? {...row, technical: true});
}

export function projectLayerTrace({ history, state, environment, scenario, adapterObservations, recoveryObservations, observedRun, duplicateReadObservation, deliveryCore, issueIntake, writerContention, sliceCollection, slicePrDelivery } = {}) {
  if (Object.hasOwn(slicePrScenarios, scenario)) {
    const {coverage, phase, steps} = slicePrTrace(history, slicePrDelivery, slicePrScenarios[scenario]);
    return {coverage, phase, rows: steps};
  }
  if (scenario === WRITER_CONTENTION) {
    const {coverage, phase, rows, steps} = writerTrace(writerContention);
    return {coverage, phase, rows, comparisonEventIds: steps.map(row => row.eventId)};
  }
  const { events, maps, rowFor } = historyProjection(history, environment, adapterObservations);
  const rows = events.map(rowFor);
  if (scenario === SLICE_COLLECTION) {
    const {coverage, phase, steps} = sliceCollectionTrace(history, sliceCollection);
    if (coverage === 'cli') return {coverage, phase, rows: steps};
    // Binding both slices is a prerequisite. Their dispatch completion order can vary.
    const dispatches = steps.filter(row => row.stage === 'slice-dispatched').sort((a, b) => a.sliceId.localeCompare(b.sliceId));
    const comparisonEventIds = steps.map(row => (row.stage === 'slice-dispatched' ? dispatches.shift() : row).eventId);
    return {coverage, phase, rows: checkpointRows(rows, steps), comparisonEventIds};
  }
  if (scenario === ISSUE_INTAKE) {
    const business = issueIntakeRows(history, issueIntake);
    if (!events.length) return { coverage: 'cli', rows: business, phase: 'unsupported' };
    const managed = events[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name === DELIVERY_CORE;
    const byId = new Map(business.map(row => [row.eventId, row]));
    return { coverage: 'history', phase: issueIntake.report.phaseAfterPublication ?? issueIntake.report.phase,
      rows: managed ? checkpointRows(rows, business) : rows.map(row => byId.get(row.eventId) ?? row) };
  }
  if (deliveryCore || events[0]?.workflowExecutionStartedEventAttributes?.workflowType?.name === DELIVERY_CORE) {
    const business = deliveryCoreRows(history, state, deliveryCore, scenario);
    return {coverage: 'history', phase: state.phase, rows: checkpointRows(rows, business)};
  }
  if (scenario === 'publish-duplicate') {
    const feedback = rows.filter(row => row.stage === 'activity-sendFeedback-completed' &&
      row.output?.receiptPresent === true && row.output.sendCount === 1 &&
      row.output.acknowledgement === 'received' && row.input?.candidateSha &&
      row.input.boundSessionFingerprint && row.input.boundSessionFingerprint === row.output.targetSessionFingerprint);
    for (const row of rows) {
      if (row.stage !== 'activity-readCandidate-completed' || row.output?.candidatePresent !== false) continue;
      if (duplicateReadObservation?.completedEventId !== row.eventId ||
          duplicateReadObservation.returnedSha !== null ||
          duplicateReadObservation.workflowId !== 'publish-duplicate' ||
          !duplicateReadObservation.sessionId || !duplicateReadObservation.workspaceIdentity) continue;
      const previousSha = row.input?.previousSha;
      if (!previousSha || duplicateReadObservation.previousSha !== previousSha ||
          duplicateReadObservation.proposedSha !== previousSha) continue;
      const scheduledEvent = (row.relatedEventIds ?? []).map(id => maps.eventById.get(String(id)))
        .find(event => canonicalType(event) === 'ACTIVITY_TASK_SCHEDULED' && activityName(event) === 'readCandidate');
      const scheduledAttrs = scheduledEvent && eventAttrs(scheduledEvent);
      const activityInput = scheduledAttrs && payloadValues(scheduledAttrs.input)[0];
      if (String(scheduledAttrs?.activityId) !== String(duplicateReadObservation.activityId) ||
          activityInput?.workflowId !== duplicateReadObservation.workflowId ||
          activityInput?.sessionId !== duplicateReadObservation.sessionId ||
          activityInput?.workspaceIdentity !== duplicateReadObservation.workspaceIdentity) continue;
      const sessionRead = row.details?.some(detail => detail.title === '回读最终候选' &&
        detail.output?.sessionMatched === true && detail.output.finalCandidateMatched === true &&
        detail.output.candidateSha === previousSha);
      const returnedNull = row.details?.some(detail => detail.title === '适配器候选判定' &&
        detail.output?.status === 'null' && detail.input?.previousSha === previousSha &&
        detail.input?.proposedSha === previousSha);
      if (!sessionRead || !returnedNull) continue;
      const priorFeedback = feedback.filter(entry => entry.input.candidateSha === previousSha &&
        entry.input.boundSessionFingerprint === fingerprint(duplicateReadObservation.sessionId) &&
        Number(entry.eventId) < Number(row.eventId));
      if (priorFeedback.length !== 1) continue;
      const [feedbackEvent] = priorFeedback;
      row.output.repeatedCandidateSha = previousSha;
      row.output.priorFeedbackSendCount = feedbackEvent.output.sendCount;
      row.output.priorFeedbackEventId = feedbackEvent.eventId;
      row.decision = '原绑定会话仍报告同一 SHA；适配器未将其作为新候选返回。此前对应的失败反馈已发送一次并取得回执。';
      row.relatedEventIds = [...new Set([
        ...(row.relatedEventIds ?? []), feedbackEvent.eventId, ...(feedbackEvent.relatedEventIds ?? []),
      ].map(String))];
    }
  }
  for (const observation of Array.isArray(recoveryObservations) ? recoveryObservations : []) {
    if (['publication-worker-replay', 'merge-worker-replay', 'initial-publication-worker-replay', 'initial-push-worker-replay', 'known-pr-readback-worker-replay', 'approved-ci-worker-replay'].includes(observation?.kind)) {
      let replay;
      if (observation.kind === 'approved-ci-worker-replay') replay = approvedCiReplayRow(observation, events, adapterObservations);
      else if (observation.kind === 'initial-push-worker-replay') replay = initialPushReplayRow(observation, events, adapterObservations);
      else if (observation.kind === 'initial-publication-worker-replay') replay = initialPublicationReplayRow(observation, events, adapterObservations);
      else if (observation.kind === 'known-pr-readback-worker-replay') replay = knownPrReplayRow(observation, events, adapterObservations);
      else replay = workerReplayRow(observation, maps, events);
      if (replay) {
        const index = rows.findIndex(row => row.eventId === replay.eventId && row.stage === 'workflow-task-completed');
        if (index >= 0) rows[index] = replay;
      }
    } else {
      const row = feedbackRecoveryRow(observation, maps, events);
      if (row) rows.push(row);
    }
  }
  const running = scenario === 'merge-receipt-lost' && !state?.phase ? runningAfterMergeFailure(observedRun, events) : null;
  if (running) {
    const row = rows.find(item => item.eventId === running.workflowTaskFailedEventId);
    row.technical = false;
    row.outcome = '工作流任务失败，Run 仍在运行';
    row.decision = '合并 Activity 失败后，Worker 处理历史时发生错误。Temporal 在取证时仍报告该 Run 正在运行，未取得业务阶段。';
    row.output.runStatus = running.status;
    row.relatedEventIds.push(running.mergeActivityFailedEventId);
    row.evidence = 'scenario';
  }
  let phase = safePhase(state?.phase);
  if (phase === null) {
    const terminal = [...events].reverse().find(event => [
      'WORKFLOW_EXECUTION_COMPLETED', 'WORKFLOW_EXECUTION_FAILED', 'WORKFLOW_EXECUTION_TIMED_OUT',
      'WORKFLOW_EXECUTION_TERMINATED', 'WORKFLOW_EXECUTION_CANCELED',
    ].includes(canonicalType(event)));
    if (terminal) {
      const terminalType = canonicalType(terminal);
      phase = terminalType === 'WORKFLOW_EXECUTION_COMPLETED'
        ? safePhase(resultValue(eventAttrs(terminal).result)?.phase) ?? 'merged'
        : ({
          WORKFLOW_EXECUTION_FAILED: 'failed', WORKFLOW_EXECUTION_TIMED_OUT: 'timed-out',
          WORKFLOW_EXECUTION_TERMINATED: 'terminated', WORKFLOW_EXECUTION_CANCELED: 'canceled',
        })[terminalType];
    }
  }
  const hasValidHistoryRows = rows.some(row => typeof row.eventId === 'string' && row.eventId.length > 0);
  return { coverage: hasValidHistoryRows ? 'history' : 'missing', rows, phase, ...(running ? { observedRun: running } : {}) };
}
