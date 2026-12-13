import { Client, Connection } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { createHash } from 'node:crypto';
import { deliveryGateEvidence } from './delivery-gates.mjs';
import { projectHistoryStep } from '@xieshu-v2/experiment-trace/layers';
import {
  projectDeliveryEvent,
  temporalEventDetail,
  temporalTimeline,
} from './delivery-event.mjs';
import { orderedTimeline } from './deliveries.mjs';
import { intakePhases, registrationEvents } from './live-issue-registration.mjs';
import { sliceCollectionInput, sliceCollectionProjection, sliceCollectionQueue, sliceCollectionType } from './live-slice-collection.mjs';
import { slicePrChild, slicePrChildQueue, slicePrChildTypes, slicePrCoreState, slicePrParent, slicePrProjection, slicePrQueue,
  slicePrType } from './live-slice-pr-delivery.mjs';

const WORKFLOW_ID = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const RUN_ID = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const SHA = /^[a-f\d]{40}$/i;
const HASH = /^[a-f\d]{64}$/i;
const REPOSITORY = /^[a-zA-Z0-9][\w-]*\/[a-zA-Z0-9][\w.-]*$/;
const BRANCH = /^(?!.*\.\.)(?!.*\/\/)[\w-][\w./-]{0,199}$/;
const RPC_DEADLINE_MS = 4_000;
const registrationTypes = ['issueTaskIntake', 'readOnlyAcceptance', 'issueCoordination'];
const liveTypes = [...registrationTypes, sliceCollectionType, slicePrType, ...slicePrChildTypes];
const readonlyCapabilities = Object.freeze(['read-only-workspace', 'communication-thread', 'acceptance-report']);
const ordinaryCorePhases = new Set([
  'registered', 'awaiting-worktree-plan', 'launching', 'awaiting-worktree-reconciliation', 'awaiting-task-conversation',
  'coordinating', 'discovering-candidate', 'evaluating-gates', 'publishing', 'confirming-created-pr', 'checking-ci',
  'awaiting-review', 'awaiting-approval', 'awaiting-review-risk-decision', 'rechecking-for-merge', 'sending-feedback',
  'awaiting-repair-candidate', 'reconciliation-required', 'merged', 'closed', 'cancelled', 'failed',
]);
const PUBLIC_REASON_CODE = /^[a-z][a-z0-9-]{0,63}$/;
const SAFE_SINGLE_LINE = /^[^\r\n\u0000-\u001f\u007f]{1,128}$/;
const UNSAFE_TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/u;
const workspaceBindActivities = new Set(['launchIssueWorkspace', 'recoverIssueWorkspace']);

function matches(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}

function isSha(value) {
  return matches(SHA, value);
}

function isHash(value) {
  return matches(HASH, value);
}

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function workflowId(value) {
  if (typeof value !== 'string' || !WORKFLOW_ID.test(value))
    throw problem(404, '没有此交付');
  return value;
}

function timestamp(value) {
  return value instanceof Date && Number.isFinite(value.getTime())
    ? value.toISOString()
    : null;
}

function decode(value, index = 0) {
  try {
    const item = value?.payloads?.[index];
    if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof item.data !== 'string') return null;
    return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

function inputFor(info, history, expectedId) {
  const start = history.events?.[0]?.workflowExecutionStartedEventAttributes;
  const input = decode(start?.input);
  if (registrationTypes.includes(info.type)) {
    if (!input || !matches(REPOSITORY, input.repository) ||
        !matches(BRANCH, input.baseBranch) ||
        !Number.isSafeInteger(input.issue) || input.issue <= 0 || !isHash(input.profileDigest)) return null;
    if (info.type === 'readOnlyAcceptance' &&
        (input.acceptance !== 'read-only' || input.coordinationOnly || input.engineVersion === 'v2')) return null;
    if (info.type === 'issueCoordination' &&
        (input.coordinationOnly !== true || input.acceptance !== undefined || input.engineVersion === 'v2')) return null;
    let deliveryId;
    if (input.businessType === 'acceptance') {
      if (input.acceptance !== 'read-only' || typeof input.projectId !== 'string' || !input.projectId.trim() ||
          input.projectId.trim() !== input.projectId || input.bindTaskConversation !== true || input.coordinationOnly ||
          input.containerId !== 'acceptance' || input.instanceId !== 'issue:' + input.issue) return null;
      const tuple = [input.projectId, input.containerId, input.instanceId];
      deliveryId = 'instance.' + createHash('sha256').update(JSON.stringify(tuple)).digest('hex');
    } else {
      const key = createHash('sha256').update(input.repository.toLowerCase()).digest('hex').slice(0, 24);
      deliveryId = 'issue-' + input.issue + '-' + key;
    }
    return input.workflowId === deliveryId && deliveryId === expectedId && info.workflowId === deliveryId + '-intake' &&
      info.taskQueue === 'xieshu-v2-' + info.workflowId && start?.workflowType?.name === info.type &&
      start.taskQueue?.name === info.taskQueue ? input : null;
  }
  if (info.type === sliceCollectionType) {
    return info.workflowId === expectedId && input?.workflowId === expectedId &&
      typeof input.repository === 'string' && REPOSITORY.test(input.repository) &&
      info.taskQueue === sliceCollectionQueue(expectedId) && start?.workflowType?.name === info.type &&
      start.taskQueue?.name === info.taskQueue ? sliceCollectionInput(input) : null;
  }
  if (info.type === slicePrType) {
    return info.workflowId === expectedId && typeof input?.repository === 'string' &&
      REPOSITORY.test(input.repository) ? slicePrParent(info, start, input) : null;
  }
  if (slicePrChildTypes.includes(info.type) && info.taskQueue === slicePrChildQueue(expectedId)) {
    return info.workflowId === expectedId && matches(REPOSITORY, input?.repository) ? slicePrChild(info, start, input) : null;
  }
  if (isOrdinaryDeliveryCoreV2(info)) {
    if (!input || input.engineVersion !== 'v2' || input.sliceDelivery || input.target ||
        !matches(REPOSITORY, input.repository) ||
        !matches(BRANCH, input.baseBranch) ||
        !Number.isSafeInteger(input.issue) || input.issue <= 0 ||
        !isHash(input.profileDigest) ||
        !isHash(input.gateManifest?.manifestDigest) || !Array.isArray(input.gateManifest?.entries)) {
      return null;
    }
    const key = createHash('sha256').update(input.repository.toLowerCase()).digest('hex').slice(0, 24);
    const deliveryId = 'issue-' + input.issue + '-' + key;
    return input.workflowId === deliveryId && deliveryId === expectedId &&
      info.workflowId === deliveryId + '-intake' &&
      info.taskQueue === 'xieshu-v2-' + info.workflowId &&
      start?.workflowType?.name === 'deliveryCoreV2' &&
      start.taskQueue?.name === info.taskQueue ? input : null;
  }
  const valid = info.workflowId === expectedId &&
    info.type === 'autoSinglePr' &&
    info.taskQueue === 'xieshu-v2-' + expectedId &&
    start?.workflowType?.name === 'autoSinglePr' &&
    start.taskQueue?.name === info.taskQueue &&
    input?.workflowId === expectedId &&
    typeof input.repository === 'string' && REPOSITORY.test(input.repository) &&
    (input.issue === undefined || (Number.isSafeInteger(input.issue) && input.issue > 0)) &&
    typeof input.branch === 'string' && BRANCH.test(input.branch) &&
    typeof input.baseBranch === 'string' && BRANCH.test(input.baseBranch) &&
    typeof input.workspaceIdentity === 'string' && input.workspaceIdentity.length > 0 &&
    matches(RUN_ID, input.sessionId) &&
    isSha(input.baseSha) &&
    (isHash(input.profileDigest) || (input.profileDigest === undefined &&
      input.repository === 'wug7077-boop/xieshu-v2-pilot' && input.baseBranch === 'main' &&
      input.workspaceIdentity.startsWith('wt2:') && input.maxRepairs === undefined));
  return valid ? input : null;
}

function safeRows(history) {
  const events = [];
  for (const event of history.events ?? []) {
    try {
      events.push(projectDeliveryEvent(history, event.eventId));
    } catch (error) {
      if (error.status !== 422) throw error;
    }
  }
  return events;
}

function isSliceChild(info) {
  return slicePrChildTypes.includes(info.type) && info.taskQueue === slicePrChildQueue(info.workflowId);
}

function isOrdinaryDeliveryCoreV2(info) {
  return info.type === 'deliveryCoreV2' &&
    typeof info.workflowId === 'string' && info.workflowId.endsWith('-intake') &&
    info.taskQueue === 'xieshu-v2-' + info.workflowId;
}

function ordinaryDeliveryCoreState(state, input) {
  if (state?.engineVersion !== 'v2' || !ordinaryCorePhases.has(state.phase)) return null;
  if (state.target !== undefined && state.target !== null) {
    if (typeof state.target !== 'object' || Array.isArray(state.target) || state.target.repository !== input.repository) return null;
    if (state.target.sha !== undefined && !isSha(state.target.sha)) return null;
    if (state.target.baseSha !== undefined && !isSha(state.target.baseSha)) return null;
    if (state.target.branch !== undefined && typeof state.target.branch !== 'string') return null;
    if (state.target.policyDigest !== undefined && typeof state.target.policyDigest !== 'string') return null;
    if (state.target.pr !== undefined && state.target.pr !== null &&
        !(Number.isSafeInteger(state.target.pr) && state.target.pr > 0)) return null;
  }
  if (state.sha !== undefined && state.sha !== null && !isSha(state.sha)) return null;
  if (state.pr !== undefined && state.pr !== null && !(Number.isSafeInteger(state.pr) && state.pr > 0)) return null;
  if (state.mergeSha !== undefined && state.mergeSha !== null &&
      (state.phase !== 'merged' || !isSha(state.mergeSha))) return null;
  if (state.target?.sha && state.sha && state.target.sha.toLowerCase() !== state.sha.toLowerCase()) return null;
  if (state.target?.pr !== undefined && state.pr !== undefined && state.target.pr !== state.pr) return null;
  if (state.phase === 'merged') {
    const mergedPr = state.pr ?? state.target?.pr;
    const mergedSha = state.sha ?? state.target?.sha;
    if (!isSha(state.mergeSha) || !isSha(mergedSha) ||
        !(Number.isSafeInteger(mergedPr) && mergedPr > 0)) return null;
  }
  if (state.reviewCircuitBreaker !== undefined && state.reviewCircuitBreaker !== null &&
      (typeof state.reviewCircuitBreaker !== 'object' || Array.isArray(state.reviewCircuitBreaker) ||
        (state.reviewCircuitBreaker.sha !== undefined && !isSha(state.reviewCircuitBreaker.sha)))) {
    return null;
  }
  return state;
}

function publicReason(reason, phase) {
  if (typeof reason !== 'string' || !reason.trim()) return undefined;
  if (PUBLIC_REASON_CODE.test(reason)) return reason;
  return phase === 'awaiting-worktree-reconciliation'
    ? 'worktree-reconciliation-pending'
    : 'internal-reason-redacted';
}

function safeSingleLine(value) {
  return typeof value === 'string' && value.length > 0 && value === value.trim() && SAFE_SINGLE_LINE.test(value)
    ? value
    : null;
}

function safeAcceptedDecision(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return null;
  const decisionId = safeSingleLine(decision.decisionId);
  const reason = typeof decision.reason === 'string' && decision.reason.trim() &&
      decision.reason.length <= 1000 && !UNSAFE_TEXT_CONTROL.test(decision.reason)
    ? decision.reason.trim()
    : null;
  const acceptedAt = typeof decision.acceptedAt === 'string' && Number.isFinite(Date.parse(decision.acceptedAt))
    ? decision.acceptedAt
    : null;
  if (!decisionId || !reason) return null;
  return {
    decisionId,
    reason,
    ...(acceptedAt && { acceptedAt }),
  };
}

function publicReviewCircuitBreaker(breaker) {
  if (!breaker || typeof breaker !== 'object' || Array.isArray(breaker)) return undefined;
  // Explicitly whitelist metadata only; never expose reviewer findings or summary text on public HTTP routes.
  return {
    ...(typeof breaker.sha === 'string' && SHA.test(breaker.sha) && { sha: breaker.sha }),
    ...(Number.isSafeInteger(breaker.roundCount) && breaker.roundCount >= 0 && { roundCount: breaker.roundCount }),
    ...(Number.isSafeInteger(breaker.maxRounds) && breaker.maxRounds > 0 && { maxRounds: breaker.maxRounds }),
    delegationId: safeSingleLine(breaker.delegationId),
    ...(Number.isSafeInteger(breaker.totalFindings) && breaker.totalFindings >= 0 && { totalFindings: breaker.totalFindings }),
    ...(Number.isSafeInteger(breaker.omittedFindings) && breaker.omittedFindings >= 0 && { omittedFindings: breaker.omittedFindings }),
    ...(Number.isSafeInteger(breaker.advisoryFindings) && breaker.advisoryFindings >= 0 && { advisoryFindings: breaker.advisoryFindings }),
    acceptedDecision: safeAcceptedDecision(breaker.acceptedDecision),
  };
}

function fingerprintOrNull(value) {
  return typeof value === 'string' && value.length > 0
    ? createHash('sha256').update(value).digest('hex').slice(0, 12)
    : null;
}

function ordinaryBinding(history, input, state) {
  let branch = input.branch ?? null;
  let initialHead = typeof input.baseSha === 'string' && SHA.test(input.baseSha) ? input.baseSha : null;
  let sessionId = input.sessionId ?? null;
  let workspaceIdentity = input.workspaceIdentity ?? null;
  const events = history?.events ?? [];
  const byId = new Map(events.map(event => [Number(event.eventId), event]));
  for (let i = events.length - 1; i >= 0; i--) {
    const completed = events[i]?.activityTaskCompletedEventAttributes;
    if (!completed) continue;
    const scheduled = byId.get(Number(completed.scheduledEventId))?.activityTaskScheduledEventAttributes;
    if (!workspaceBindActivities.has(scheduled?.activityType?.name)) continue;
    const result = decode(completed.result);
    if (result?.status === 'bound' && result.binding?.input) {
      branch ??= typeof result.binding.input.branch === 'string' ? result.binding.input.branch : null;
      initialHead ??= typeof result.binding.input.baseSha === 'string' && SHA.test(result.binding.input.baseSha)
        ? result.binding.input.baseSha : null;
      sessionId ??= typeof result.binding.input.sessionId === 'string' ? result.binding.input.sessionId : null;
      workspaceIdentity ??= typeof result.binding.input.workspaceIdentity === 'string'
        ? result.binding.input.workspaceIdentity : null;
      break;
    }
  }
  branch ??= typeof state?.target?.branch === 'string' ? state.target.branch : null;
  return {
    branch,
    initialHead,
    sessionFingerprint: fingerprintOrNull(sessionId),
    workspaceFingerprint: fingerprintOrNull(workspaceIdentity),
  };
}

function observedOrdinaryCandidate(history, repository) {
  const events = history?.events ?? [];
  const byId = new Map(events.map(event => [Number(event.eventId), event]));
  for (let i = events.length - 1; i >= 0; i--) {
    const completed = events[i]?.activityTaskCompletedEventAttributes;
    if (!completed) continue;
    const scheduled = byId.get(Number(completed.scheduledEventId))?.activityTaskScheduledEventAttributes;
    if (scheduled?.activityType?.name !== 'watchDeliveryTarget') continue;
    const result = decode(completed.result);
    if (result?.repository === repository && isSha(result?.sha)) return result.sha;
  }
  return null;
}

function runSummary(info) {
  const registration = registrationTypes.includes(info.type);
  const acceptance = registration && info.input?.acceptance === 'read-only';
  return { runId: info.runId, status: info.status.name, startedAt: timestamp(info.startTime),
    ...(acceptance && {acceptance: true, businessType: 'acceptance', capabilities: readonlyCapabilities}),
    ...(registration && { registration: true }),
    ...(info.type === sliceCollectionType && { sliceCollection: true }),
    ...(info.type === slicePrType && { slicePrDelivery: true, mode: info.mode }),
    ...(isSliceChild(info) && { slicePrChild: true, mode: info.mode, workflowType: info.type }),
    ...(isOrdinaryDeliveryCoreV2(info) && { workflowType: info.type }) };
}

function stateFromHistory(history) {
  const completed = [...(history.events ?? [])].reverse().find(
    (event) => event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED',
  );
  return decode(completed?.workflowExecutionCompletedEventAttributes?.result);
}

export function createLiveDeliverySource({
  address,
  connectionFactory = (options) => Connection.lazy(options),
  clientFactory = (options) => new Client(options),
}) {
  if (typeof address !== 'string' || !address.trim())
    throw new Error('Temporal address is required');
  const connection = connectionFactory({ address, connectTimeout: RPC_DEADLINE_MS });
  const client = clientFactory({ connection });
  let closed = false;

  async function rpc(run) {
    if (closed) throw problem(503, 'Temporal 在途任务服务已关闭');
    try {
      return await client.workflow.withDeadline(Date.now() + RPC_DEADLINE_MS, run);
    } catch {
      throw problem(503, 'Temporal 在途任务读取超时或暂不可用');
    }
  }

  async function executions(id) {
    return rpc(async () => {
      const candidates = [];
      const types = `WorkflowType IN ('${liveTypes.join("', '")}')`;
      const query = id ? `WorkflowId IN ('${id}', '${id}-intake') AND ${types}` : types;
      for await (const info of client.workflow.list({ query, pageSize: 100 })) {
        const taskQueue = info.type === sliceCollectionType ? sliceCollectionQueue(info.workflowId)
          : info.type === slicePrType ? slicePrQueue(info.workflowId) : 'xieshu-v2-' + info.workflowId;
        const ordinaryCore = isOrdinaryDeliveryCoreV2(info);
        if (
          liveTypes.includes(info.type) &&
          (isSliceChild(info) || ordinaryCore || (info.type !== 'deliveryCoreV2' && info.taskQueue === taskQueue)) &&
          WORKFLOW_ID.test(info.workflowId) &&
          (!id || info.workflowId === id || ((registrationTypes.includes(info.type) || ordinaryCore) && info.workflowId === id + '-intake'))
        ) candidates.push(info);
      }
      const rows = [];
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
        for (;;) {
          const index = next++;
          if (index >= candidates.length) return;
          const info = candidates[index];
          try {
            const response = await client.workflow.workflowService.getWorkflowExecutionHistory({
              namespace: client.workflow.options.namespace,
              execution: { workflowId: info.workflowId, runId: info.runId },
              maximumPageSize: 1,
            });
            const history = JSON.parse(historyToJSON(response.history));
            const deliveryId = registrationTypes.includes(info.type) || isOrdinaryDeliveryCoreV2(info)
              ? info.workflowId.replace(/-intake$/, '') : info.workflowId;
            const input = inputFor(info, history, deliveryId);
            if (input) rows.push({ ...info, input, deliveryId, repository: input.repository, issue: input.issue ?? input.sliceDelivery?.issue,
              mode: input.mode ?? input.sliceDelivery?.mode });
          } catch (error) {
            if (error.code !== 5 && error.code !== 'NOT_FOUND') throw error;
          }
        }
      }));
      return rows;
    });
  }

  function preferredRun(rows) {
    return rows.find(row => row.type === 'deliveryCoreV2') ??
      rows.find(row => slicePrChildTypes.includes(row.type)) ??
      rows[0];
  }

  function latestFirst(rows) {
    return rows.toSorted((left, right) =>
      (right.startTime?.getTime() ?? 0) - (left.startTime?.getTime() ?? 0),
    );
  }

  async function chosenRun(id, requestedRunId) {
    if (requestedRunId !== undefined && !matches(RUN_ID, requestedRunId))
      throw problem(404, '没有此 Workflow Run');
    const rows = latestFirst(await executions(id));
    const selected = requestedRunId
      ? rows.find((row) => row.runId === requestedRunId)
      : preferredRun(rows);
    if (!selected) throw problem(404, requestedRunId ? '没有此 Workflow Run' : '没有此交付');
    return { selected, rows };
  }

  async function load(id, requestedRunId, { queryState = true, allowTerminalSummary = false } = {}) {
    const { selected, rows } = await chosenRun(id, requestedRunId);
    const handle = client.workflow.getHandle(selected.workflowId, selected.runId);
    const description = await rpc(() => handle.describe());
    let rawHistory;
    try {
      rawHistory = await rpc(() => handle.fetchHistory());
    } catch (error) {
      // The start event has already validated the selected Run. Describe independently confirms its terminal status.
      if (!allowTerminalSummary || error.status !== 503 || description.status.name !== 'TERMINATED' ||
          description.runId !== selected.runId || description.workflowId !== selected.workflowId ||
          description.type !== selected.type || description.taskQueue !== selected.taskQueue) throw error;
      return { selected, rows, description, input: selected.input, queryStatus: 'terminal' };
    }
    const history = JSON.parse(historyToJSON(rawHistory));
    const input = inputFor(description, history, id);
    if (!input) throw problem(404, '没有此交付');
    let state = null;
    let queryStatus = 'unavailable';
    if (description.status.name === 'RUNNING' && queryState) {
      try {
        const queryName = registrationTypes.includes(selected.type) ? 'issueStatus'
          : selected.type === sliceCollectionType ? 'sliceCollectionStatus'
          : selected.type === slicePrType ? 'slicePrStatus' : 'state';
        state = await rpc(() => handle.query(queryName));
        queryStatus = 'confirmed';
      } catch (error) {
        if (error.status !== 503) throw error;
      }
    } else if (description.status.name !== 'RUNNING') {
      state = stateFromHistory(history);
      queryStatus = 'terminal';
    }
    if (selected.type === 'deliveryCoreV2') {
      state = isSliceChild(selected)
        ? slicePrCoreState(state, input)
        : isOrdinaryDeliveryCoreV2(selected)
          ? ordinaryDeliveryCoreState(state, input)
          : null;
      if (!state && queryStatus === 'confirmed') queryStatus = 'unavailable';
    }
    return { selected, rows, description, history, input, state, queryStatus };
  }

  return {
    async list() {
      const grouped = new Map();
      for (const row of latestFirst(await executions())) {
        const rows = grouped.get(row.deliveryId) ?? [];
        rows.push(row);
        grouped.set(row.deliveryId, rows);
      }
      return [...grouped.entries()].map(([id, rows]) => {
        const row = preferredRun(rows);
        return { workflowId: id, ...runSummary(row), evidenceSource: 'live', repository: row.repository,
          ...(row.issue !== undefined && { issue: row.issue }), runs: rows.map(runSummary) };
      });
    },

    async read(workflowIdValue, runId) {
      const id = workflowId(workflowIdValue);
      const { selected, rows, description, history, input, state, queryStatus } =
        await load(id, runId, { allowTerminalSummary: true });
      if (!history) {
        return { workflowId: id, ...(isOrdinaryDeliveryCoreV2(selected) && { temporalWorkflowId: selected.workflowId }),
          ...runSummary({ ...selected, status: description.status }),
          runs: rows.map(runSummary), repository: input.repository, targetBranch: input.baseBranch,
          ...(selected.issue !== undefined && { issue: selected.issue }),
          phase: null, queryStatus, evidenceSource: 'live', historyUnavailable: true,
          eventCount: description.historyLength, events: [], timeline: [], binding: null, pr: null };
      }
      if (registrationTypes.includes(selected.type)) {
        const timeline = registrationEvents(history, input, decode);
        const last = timeline.findLast(row => row.fields.phase);
        const phase = description.status.name === 'RUNNING'
          ? (intakePhases.has(state?.phase) ? state.phase : last?.fields.phase)
          : null;
        return { workflowId: id, temporalWorkflowId: selected.workflowId, ...runSummary({...selected, status: description.status}),
          runs: rows.map(runSummary), repository: input.repository, targetBranch: input.baseBranch, issue: input.issue,
          phase, queryStatus,
          evidenceSource: 'live', events: timeline.filter(row => row.highlighted).map(row => ({eventId: row.eventId, eventType: row.eventType, ...row.fields})),
          eventCount: history.events.length, timeline: orderedTimeline(timeline), binding: null, pr: null };
      }
      if (selected.type === sliceCollectionType) {
        const { timeline, slices, readyEventId } = sliceCollectionProjection(history, input, decode);
        const collecting = state?.phase === 'collecting-candidates' && state.workflowId === id && state.repository === input.repository;
        const phase = readyEventId ? 'ready-for-integration' : collecting ? 'collecting-candidates' : null;
        return { workflowId: id, ...runSummary(selected), temporalWorkflowId: selected.workflowId,
          runs: rows.map(runSummary), repository: input.repository, status: description.status.name, phase, queryStatus,
          ...(input.issue !== undefined && {issue: input.issue}),
          evidenceSource: 'live', slices, evidenceEvents: { readyForIntegration: readyEventId },
          events: timeline.filter(row => row.highlighted).map(row => ({ eventId: row.eventId, eventType: row.eventType, ...row.fields })),
          eventCount: history.events.length, timeline: orderedTimeline(timeline), binding: null, pr: null };
      }
      if (selected.type === slicePrType) {
        const release = slicePrProjection(history, input, decode, state);
        const effectiveQueryStatus = queryStatus === 'confirmed' && release.phase === null ? 'unavailable' : queryStatus;
        return {workflowId: id, ...runSummary(selected), temporalWorkflowId: selected.workflowId,
          runs: rows.map(runSummary), repository: input.repository, status: description.status.name, queryStatus: effectiveQueryStatus,
          ...(input.issue !== undefined && {issue: input.issue}),
          evidenceSource: 'live', sourceWorkflowId: input.sourceWorkflowId, sourceRunId: input.sourceRunId,
          phase: release.phase, deliveries: release.deliveries, eventCount: history.events.length,
          timeline: orderedTimeline(release.timeline), binding: null, pr: null,
          events: release.timeline.filter(row => row.highlighted).map(row => ({eventId: row.eventId, eventType: row.eventType, ...row.fields}))};
      }
      const projected = safeRows(history);
      const ordinaryCore = isOrdinaryDeliveryCoreV2(selected);
      const index = {
        repository: input.repository,
        targetBranch: input.baseBranch,
        binding: ordinaryCore
          ? ordinaryBinding(history, input, state)
          : {
              branch: input.branch,
              initialHead: input.baseSha,
              sessionFingerprint: fingerprintOrNull(input.sessionId),
              workspaceFingerprint: fingerprintOrNull(input.workspaceIdentity),
            },
        events: projected.map(({ eventId, eventType, fields }) => ({ eventId, eventType, ...fields })),
      };
      const phase = state?.phase ?? null;
      // With no answering Worker, keep the last observed business facts and leave phase unknown.
      const core = selected.type === 'deliveryCoreV2';
      const observedCandidate = projected.findLast(({fields}) => fields.activity === 'readCandidate' && fields.candidateSha)?.fields.candidateSha
        ?? (ordinaryCore ? observedOrdinaryCandidate(history, input.repository) : undefined);
      const candidate = core
        ? state?.sha ?? state?.target?.sha ?? observedCandidate ?? input.target?.sha ?? null
        : state ? state.sha : observedCandidate;
      const forCandidate = ({ fields }) => fields.candidateSha === candidate && Boolean(candidate);
      const published = projected.findLast(row => forCandidate(row) && row.fields.head === candidate &&
        (row.fields.activity === 'publishCandidate' ||
          (['confirmCreatedPublication', 'reconcileInitialPublication', 'reconcilePublication'].includes(row.fields.activity) &&
            row.fields.status === 'confirmed')));
      const prNumber = state ? (state.pr ?? state.target?.pr ?? null) : published?.fields.pr;
      const candidateRead = projected.findLast(row => forCandidate(row) && (row.fields.activity === 'readCandidate' ||
        (core && row.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED')));
      const forPull = row => forCandidate(row) && row.fields.pr === prNumber;
      const ciEvent = projected.findLast(row => forPull(row) && row.fields.activity === 'inspectCandidate');
      const mergeEvent = projected.findLast(event => {
        const { fields, eventId } = event;
        if (!forPull(event) || !fields.mergeSha || (state && fields.mergeSha !== state.mergeSha)) return false;
        if (fields.activity === 'mergeCandidate') return true;
        if (fields.activity !== 'reconcileMerge' || fields.status !== 'confirmed' ||
            fields.repository !== input.repository || fields.targetBranch !== input.baseBranch) return false;
        return projected.some(row => row.eventId < eventId && forPull(row) && row.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_UPDATE_ACCEPTED' &&
          row.fields.update === 'approve' && row.fields.repository === input.repository && row.fields.decisionId === fields.decisionId);
      });
      const check = ciEvent?.fields;
      const mergeSha = mergeEvent?.fields.mergeSha ??
        (ordinaryCore && state?.phase === 'merged' && Number.isSafeInteger(prNumber) && prNumber > 0 &&
          isSha(candidate) && isSha(state?.mergeSha) ? state.mergeSha : null);
      const runHistory = temporalTimeline(history, index);
      const issue = input.issue ?? input.sliceDelivery?.issue;
      const pr = Number.isSafeInteger(prNumber) && prNumber > 0
        ? `https://github.com/${input.repository}/pull/${prNumber}` : null;
      const candidateSha = isSha(candidate) ? candidate : null;
      const reason = core ? publicReason(state?.reason, phase) : undefined;
      const reviewCircuitBreaker = core ? publicReviewCircuitBreaker(state?.reviewCircuitBreaker) : undefined;
      return {
        workflowId: id,
        ...(ordinaryCore && { temporalWorkflowId: selected.workflowId, workflowType: selected.type }),
        runId: selected.runId,
        runs: rows.map(runSummary),
        repository: input.repository,
        targetBranch: input.baseBranch,
        binding: index.binding,
        ...(isSliceChild(selected) && {slicePrChild: true, mode: input.sliceDelivery.mode, workflowType: selected.type,
          slicePathScope: input.maxRepairs === 1 ? 'frozen' : 'project',
          sourceWorkflowId: input.sliceDelivery.sourceWorkflowId, sourceRunId: input.sliceDelivery.sourceRunId,
          releaseWorkflowId: 'slice-pr-' + createHash('sha256')
            .update(JSON.stringify([input.sliceDelivery.sourceWorkflowId, input.sliceDelivery.sourceRunId])).digest('hex').slice(0, 32),
          releaseRunId: history.events[0].workflowExecutionStartedEventAttributes.parentWorkflowExecution.runId,
          sourceSlices: input.sliceDelivery.slices.map(slice => ({id: slice.id, sha: slice.sha}))}),
        ...(issue !== undefined && {issue}),
        status: description.status.name,
        startedAt: timestamp(selected.startTime),
        events: index.events,
        phase,
        ...(core && state?.verdict && {verdict: state.verdict}),
        ...(reason && {reason}),
        ...(reviewCircuitBreaker && {reviewCircuitBreaker}),
        queryStatus,
        evidenceSource: 'live',
        evidenceEvents: {
          candidate: candidateRead?.eventId ?? published?.eventId ?? null,
          ci: ciEvent?.eventId ?? null,
          merge: mergeEvent?.eventId ?? null,
        },
        pr, candidateSha,
        gateEvidence: deliveryGateEvidence(history, {repository: input.repository, pr, candidateSha, mergeSha}),
        ci: check?.checkUrl ?? null,
        ciStatus: check ? (check.head === candidate ? check.status : 'stale') : null,
        mergeSha,
        githubReadback: mergeSha ? { merged: true, mergeSha } : null,
        timeline: orderedTimeline(runHistory),
      };
    },

    async event(workflowIdValue, key, runId) {
      const id = workflowId(workflowIdValue);
      const eventId = Number(key);
      if (!/^[1-9]\d{0,15}$/.test(String(key)) || !Number.isSafeInteger(eventId))
        throw problem(404, '没有此交付事件');
      const loaded = await load(id, runId, { queryState: false });
      if (registrationTypes.includes(loaded.selected.type)) {
        const row = registrationEvents(loaded.history, loaded.input, decode).find(item => item.eventId === eventId);
        if (!row) throw problem(404, '没有此登记事件');
        return { key: row.key, eventId, eventType: row.eventType, fields: row.fields, time: row.time, source: 'live',
          temporalWorkflowId: loaded.selected.workflowId, runId: loaded.selected.runId };
      }
      if (loaded.selected.type === sliceCollectionType) {
        const { timeline } = sliceCollectionProjection(loaded.history, loaded.input, decode);
        const row = timeline.find(item => item.eventId === eventId);
        if (!row) throw problem(404, '没有此切片事件');
        return { key: row.key, eventId, eventType: row.eventType, fields: row.fields, time: row.time, source: 'live',
          temporalWorkflowId: loaded.selected.workflowId, runId: loaded.selected.runId, step: row.step };
      }
      if (loaded.selected.type === slicePrType) {
        const {timeline} = slicePrProjection(loaded.history, loaded.input, decode, loaded.state);
        const row = timeline.find(item => item.eventId === eventId);
        if (!row) throw problem(404, '没有此发布事件');
        return {key: row.key, eventId, eventType: row.eventType, fields: row.fields, time: row.time, source: 'live',
          temporalWorkflowId: loaded.selected.workflowId, runId: loaded.selected.runId, step: row.step};
      }
      const projected = safeRows(loaded.history);
      const detail = temporalEventDetail(loaded.history, { events: projected }, eventId);
      let step = projectHistoryStep(loaded.history, eventId);
      if (loaded.selected.type === 'deliveryCoreV2' &&
          detail.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED' &&
          loaded.state === null && step) {
        step = {
          ...step,
          decision: '完成结果未通过绑定核验，不作为合并或终态业务结论。',
          output: { status: 'unverified' },
        };
      }
      return {
        ...detail,
        evidenceFile: undefined,
        source: 'live',
        ...(isOrdinaryDeliveryCoreV2(loaded.selected) && { temporalWorkflowId: loaded.selected.workflowId }),
        repository: loaded.input.repository,
        step,
      };
    },

    async close() {
      closed = true;
      await connection.close();
    },
  };
}
