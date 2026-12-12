import { createHash } from 'node:crypto';
import { temporalTimeline } from './delivery-event.mjs';
import { issueSliceSource } from './live-slice-collection.mjs';
import { eventStatus } from './temporal-event-presentation.mjs';

export const slicePrType = 'slicePrDelivery';
export const slicePrChildTypes = Object.freeze(['autoSinglePr', 'deliveryCoreV2']);
export const slicePrQueue = id => 'xieshu-v2-slice-pr/' + id;
const identifier = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const runId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const branch = /^(?!.*\.\.)(?!.*\/\/)[\w-][\w./-]{0,199}$/;
const parentId = /^slice-pr-[a-f\d]{32}$/;
const childId = /^(slice-pr-[a-f\d]{32})-(1|2|combined)$/;
const commonParentPhases = new Set(['delivering', 'merged', 'needs-attention']);
const combinedOnlyParentPhases = new Set(['preparing-integration', 'integration-blocked']);
const fixedCorePhases = new Set([
  'registered', 'discovering-candidate', 'evaluating-gates', 'publishing', 'confirming-created-pr',
  'checking-ci', 'awaiting-approval', 'rechecking-for-merge', 'reconciliation-required', 'merged',
]);
const repairCorePhases = new Set(['sending-feedback', 'awaiting-repair-candidate']);

function validParentPhase(mode, phase) {
  return commonParentPhases.has(phase) || (mode === 'combined' && combinedOnlyParentPhases.has(phase));
}

function matches(regex, value) {
  return typeof value === 'string' && regex.test(value);
}

function releaseId(sourceWorkflowId, sourceRunId) {
  return 'slice-pr-' + createHash('sha256').update(JSON.stringify([sourceWorkflowId, sourceRunId])).digest('hex').slice(0, 32);
}

function modeAndSource(link, id) {
  return matches(identifier, link?.sourceWorkflowId) && matches(runId, link.sourceRunId) &&
    ['split', 'combined'].includes(link.mode) && releaseId(link.sourceWorkflowId, link.sourceRunId) === id;
}

function sourceSlices(link) {
  const count = link?.mode === 'split' ? 1 : 2;
  return Array.isArray(link?.slices) && link.slices.length === count &&
    new Set(link.slices.map(slice => slice?.id)).size === count &&
    link.slices.every(slice => matches(identifier, slice?.id) && matches(sha, slice.sha));
}

function pinnedSliceTarget(input, candidateSha) {
  const {target} = input;
  return input.engineVersion === 'v2' && matches(hash, input.gateManifest?.manifestDigest) &&
    Array.isArray(input.gateManifest.entries) && target?.pr === null && matches(sha, target.sha) && target.sha === candidateSha &&
    target.repository === input.repository && target.branch === input.branch && target.baseSha === input.baseSha &&
    target.policyDigest === input.profileDigest && typeof target.reportId === 'string' && target.reportId.length > 0 &&
    (input.maxRepairs === 0 || (input.maxRepairs === 1 && input.sliceDelivery?.mode === 'split'));
}

export function slicePrParent(info, start, input) {
  const id = info.workflowId;
  if (!matches(parentId, id) || start?.workflowType?.name !== slicePrType ||
      info.taskQueue !== slicePrQueue(id) || start.taskQueue?.name !== info.taskQueue ||
      start.originalExecutionRunId !== info.runId || input?.workflowId !== id || !modeAndSource(input, id) ||
      !issueSliceSource(input.repository, input.sourceWorkflowId, input.issue) ||
      !matches(hash, input.resourceDigest) || !Array.isArray(input.deliveries) ||
      input.deliveries.length !== (input.mode === 'split' ? 2 : 1)) return null;
  const deliveries = input.deliveries.map((item, index) => {
    const expected = id + '-' + (input.mode === 'split' ? index + 1 : 'combined');
    const child = item?.input;
    if (!matches(identifier, item?.id) || child?.workflowId !== expected || child.repository !== input.repository ||
        !matches(branch, child.branch) || !matches(branch, child.baseBranch) || !matches(sha, child.baseSha) ||
        !modeAndSource(child.sliceDelivery, id) || child.sliceDelivery.mode !== input.mode || child.sliceDelivery.issue !== input.issue ||
        !sourceSlices(child.sliceDelivery) || (input.mode === 'split' ?
          item.id !== child.sliceDelivery.slices[0].id || item.sha !== child.sliceDelivery.slices[0].sha : item.id !== 'combined')) return null;
    if (child.engineVersion === 'v2' && (input.mode === 'split' ? !pinnedSliceTarget(child, item.sha) :
      child.target !== undefined || child.maxRepairs !== 0 || !matches(hash, child.gateManifest?.manifestDigest))) return null;
    return {id: item.id, workflowId: expected, branch: child.branch, ...(item.sha && {sha: item.sha}),
      workflowType: child.engineVersion === 'v2' ? 'deliveryCoreV2' : 'autoSinglePr',
      sourceSlices: child.sliceDelivery.slices.map(slice => ({id: slice.id, sha: slice.sha}))};
  });
  if (deliveries.includes(null) || new Set(deliveries.map(item => item.id)).size !== deliveries.length) return null;
  return {workflowId: id, repository: input.repository, mode: input.mode, sourceWorkflowId: input.sourceWorkflowId,
    sourceRunId: input.sourceRunId, ...(input.issue !== undefined && {issue: input.issue}), deliveries};
}

export function slicePrChildQueue(id) {
  const parent = childId.exec(id)?.[1];
  return parent ? slicePrQueue(parent) : null;
}

export function slicePrChild(info, start, input) {
  const [, parent, suffix] = childId.exec(info.workflowId) ?? [];
  if (!parent || !slicePrChildTypes.includes(info.type) || start?.workflowType?.name !== info.type ||
      info.taskQueue !== slicePrQueue(parent) || start.taskQueue?.name !== info.taskQueue ||
      start.originalExecutionRunId !== info.runId || start.parentWorkflowExecution?.workflowId !== parent ||
      !matches(runId, start.parentWorkflowExecution.runId) || input?.workflowId !== info.workflowId ||
      !modeAndSource(input.sliceDelivery, parent) || !sourceSlices(input.sliceDelivery) ||
      !issueSliceSource(input.repository, input.sliceDelivery.sourceWorkflowId, input.sliceDelivery.issue) ||
      !matches(hash, input.profileDigest) || !matches(branch, input.branch) || !matches(branch, input.baseBranch) ||
      !matches(sha, input.baseSha) || !matches(/^wt2:.+$/, input.workspaceIdentity)) return null;
  const candidateSha = info.type === 'deliveryCoreV2' ? input.target?.sha : input.candidateSha;
  if (!matches(sha, candidateSha) || (info.type === 'deliveryCoreV2' && !pinnedSliceTarget(input, candidateSha))) return null;
  return suffix === 'combined' ? (input.sliceDelivery.mode === 'combined' && input.sessionId === undefined ? input : null)
    : (input.sliceDelivery.mode === 'split' && matches(runId, input.sessionId) &&
      candidateSha === input.sliceDelivery.slices[0].sha ? input : null);
}

export function slicePrCoreState(state, input) {
  const repairable = input?.sliceDelivery?.mode === 'split' && input?.maxRepairs === 1;
  if (state?.engineVersion !== 'v2' ||
      !(fixedCorePhases.has(state.phase) || (repairable && repairCorePhases.has(state.phase)))) return null;
  if (state.mergeSha !== undefined && state.mergeSha !== null &&
      (state.phase !== 'merged' || !matches(sha, state.mergeSha))) return null;
  const {target} = state;
  if (!target) return ['registered', 'discovering-candidate'].includes(state.phase) ? state : null;
  if (typeof target !== 'object' || Array.isArray(target)) return null;
  const pin = input.target;
  const repair = repairable && state.attempt === 2 && state.sha !== pin.sha && matches(sha, state.sha) &&
    typeof target.reportId === 'string' && target.reportId.length > 0;
  const prValid = target.pr === null ? state.phase !== 'merged' : (Number.isSafeInteger(target.pr) && target.pr > 0);
  const mergeValid = state.phase !== 'merged' || matches(sha, state.mergeSha);
  return ['repository', 'branch', 'baseSha', 'policyDigest'].every(key => target[key] === pin[key]) &&
    target.sha === state.sha && target.pr === state.pr && prValid && mergeValid &&
    (state.reportId === undefined || typeof state.reportId === 'string') &&
    (repair || (state.attempt === 1 && state.sha === pin.sha && target.reportId === pin.reportId)) ? state : null;
}

export function slicePrProjection(history, input, decode, state) {
  const deliveries = new Map(input.deliveries.map(delivery => [delivery.workflowId, {...delivery}]));
  const highlights = new Map();
  const repairableChildren = new Set();
  const pinnedTargets = new Map();
  const matchingState = state?.workflowId === input.workflowId && state.sourceRunId === input.sourceRunId &&
    state.mode === input.mode;
  let phase = matchingState && validParentPhase(input.mode, state.phase) ? state.phase : null;
  let completedObserved = false;
  let integrationSha;

  function add(event, title, status, description, fields = {}, relatedEventIds = []) {
    const eventId = Number(event.eventId);
    const presentation = {...eventStatus(status), description, group: '切片 PR 发布'};
    highlights.set(eventId, { title, presentation, fields, technical: false, highlighted: true,
      layer: fields.activity ? 'domain' : 'engine', selectedEvidence: fields,
      step: {input: {mode: input.mode, ...(input.issue !== undefined && {issue: input.issue})},
        decision: description, output: fields, relatedEventIds} });
  }

  const events = new Map(history.events.map(event => [String(event.eventId), event]));
  for (const event of history.events) {
    const eventId = Number(event.eventId);
    if (eventId === 1) {
      add(event, '登记切片 PR 发布方式', '已登记', input.mode === 'split' ? '已选分开发布，每个切片交给各自的发布子 Run。' :
        '已选合成发布，两个已验收的切片生成一个整合候选。',
      {mode: input.mode, sourceWorkflowId: input.sourceWorkflowId, sourceRunId: input.sourceRunId, deliveryCount: deliveries.size});
    }
    const activity = event.activityTaskCompletedEventAttributes;
    if (activity) {
      const scheduled = events.get(String(activity.scheduledEventId))?.activityTaskScheduledEventAttributes;
      if (scheduled?.activityType?.name === 'prepareSliceIntegration') {
        const result = decode(activity.result);
        if (result?.status === 'prepared' && matches(sha, result.sha)) {
          integrationSha = result.sha;
          add(event, '生成整合候选', '已完成', '整合工作树生成了新的候选提交。',
            {activity: 'prepareSliceIntegration', candidateSha: result.sha}, [1, Number(activity.scheduledEventId)]);
        } else if (result?.status === 'blocked') {
          add(event, '整合候选需要核对', '需核对', '整合暂无法完成，请核对工作树状态和冲突。',
            {activity: 'prepareSliceIntegration', ...(matches(identifier, result.reason) && {reason: result.reason})},
            [1, Number(activity.scheduledEventId)]);
        }
      }
    }
    const started = event.childWorkflowExecutionStartedEventAttributes;
    if (started) {
      const delivery = deliveries.get(started.workflowExecution?.workflowId);
      const scheduled = events.get(String(started.initiatedEventId))?.startChildWorkflowExecutionInitiatedEventAttributes;
      const args = decode(scheduled?.input);
      const candidate = delivery?.sha ?? integrationSha;
      const type = started.workflowType?.name;
      if (delivery && matches(runId, started.workflowExecution.runId) && matches(sha, candidate) &&
          slicePrChildTypes.includes(type) && (!delivery.workflowType || type === delivery.workflowType) &&
          (!scheduled?.workflowType || scheduled.workflowType.name === type) && scheduled?.workflowId === delivery.workflowId &&
          args?.workflowId === delivery.workflowId && args.branch === delivery.branch &&
          (type === 'deliveryCoreV2' ? pinnedSliceTarget(args, candidate) : args.candidateSha === candidate)) {
        Object.assign(delivery, {runId: started.workflowExecution.runId, workflowType: type, sha: candidate, eventId});
        if (input.mode === 'split' && args.maxRepairs === 1) repairableChildren.add(delivery.workflowId);
        if (type === 'deliveryCoreV2') {
          pinnedTargets.set(delivery.workflowId, {
            repository: args.target.repository,
            branch: args.target.branch,
            baseSha: args.target.baseSha,
            policyDigest: args.target.policyDigest,
          });
        }
        add(event, '启动交付子 Run', '已登记', '可打开该发布子 Run，回读 PR、CI、批准和合并。',
          {workflowId: delivery.workflowId, runId: delivery.runId, workflowType: type, candidateSha: candidate, branch: delivery.branch}, [1]);
      }
    }
    const completed = event.childWorkflowExecutionCompletedEventAttributes;
    if (completed) {
      const delivery = deliveries.get(completed.workflowExecution?.workflowId);
      const result = decode(completed.result);
      // The result must come from the exact child Run observed above. Only a split
      // child started with one repair can finish at its second candidate.
      const repaired = repairableChildren.has(delivery?.workflowId) && result?.attempt === 2 &&
        matches(sha, result.sha) && result.sha !== delivery.sha;
      const typeMatches = completed.workflowType?.name === delivery?.workflowType ||
        (!completed.workflowType && delivery?.workflowType === 'autoSinglePr');
      const pin = pinnedTargets.get(delivery?.workflowId);
      const target = result?.target;
      const coreMatches = delivery?.workflowType !== 'deliveryCoreV2' || (
        result?.engineVersion === 'v2' && Boolean(pin) &&
        Boolean(target) && typeof target === 'object' && !Array.isArray(target) &&
        matches(sha, result.sha) && target.sha === result.sha &&
        target.pr === result.pr && target.branch === pin.branch &&
        target.repository === pin.repository && target.baseSha === pin.baseSha &&
        target.policyDigest === pin.policyDigest
      );
      if (delivery?.runId && completed.workflowExecution.runId === delivery.runId && typeMatches && coreMatches &&
          (result?.sha === delivery.sha || repaired) &&
          result?.phase === 'merged' && Number.isSafeInteger(result.pr) && result.pr > 0 && matches(sha, result.mergeSha)) {
        Object.assign(delivery, {pr: result.pr, mergeSha: result.mergeSha, completionEventId: eventId,
          ...(repaired && {repairedSha: result.sha})});
        add(event, '取得交付子 Run 的合并回执', '已合并',
          repaired ? '原交付子 Run 返回返修候选在原 PR 的合并回执。' : '子 Run 返回指定 PR 与候选的合并回执。',
          {workflowId: delivery.workflowId, pr: result.pr, candidateSha: result.sha, mergeSha: result.mergeSha}, [delivery.eventId]);
      }
    }
    if (event.workflowExecutionCompletedEventAttributes) {
      completedObserved = true;
      const result = decode(event.workflowExecutionCompletedEventAttributes.result);
      const valid = result?.workflowId === input.workflowId && result.sourceRunId === input.sourceRunId && result.mode === input.mode;
      phase = valid && validParentPhase(input.mode, result.phase) ? result.phase : null;
      if (phase === 'merged' && (deliveries.size === 0 || [...deliveries.values()].some(delivery => !delivery.mergeSha))) {
        phase = 'needs-attention';
      }
      if (phase) add(event, '发布父 Run 结束', phase === 'merged' ? '已合并' : '需核对',
        phase === 'merged' ? '发布父 Run 已取得全部交付子的合并回执。' : '发布父 Run 返回待处理状态。',
        {phase, deliveryCount: deliveries.size}, [...deliveries.values()].flatMap(delivery => delivery.completionEventId ?? []));
    }
  }
  if (!completedObserved && phase === 'merged' &&
      (deliveries.size === 0 || [...deliveries.values()].some(delivery => !delivery.mergeSha))) {
    phase = null;
  }
  return {phase, deliveries: [...deliveries.values()], timeline: temporalTimeline(history, {events: []}).map(row => {
    const patch = highlights.get(row.eventId);
    return {...row, ...patch, eventType: events.get(String(row.eventId))?.eventType};
  })};
}
