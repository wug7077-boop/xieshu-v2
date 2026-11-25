import { createHash } from 'node:crypto';
import { projectTemporalEventEvidence, temporalTimeline } from './delivery-event.mjs';
import { eventStatus } from './temporal-event-presentation.mjs';
import { issueCardEvidence } from './live-issue-card.mjs';

export const sliceCollectionType = 'parallelSliceCollection';
export const sliceCollectionQueue = id => 'xieshu-v2-slice-collection/' + id;

const id = /^[a-zA-Z0-9][\w.-]{0,99}$/;
const sha = /^[a-f0-9]{40}$/;
const hash = /^[a-f0-9]{64}$/;
const operation = /^slice-[a-f0-9]{64}$/;
const workspace = /^wt2:[^\s\u0000-\u001f\u007f]{1,500}$/;
const session = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const branch = /^(?![/-])(?!.*\.\.)(?!.*\/\/)[^\u0000-\u0020\u007f~^:?*\\\[]{1,255}$/;
const reportId = /^[^\u0000-\u001f\u007f]{1,512}$/;
const sliceKeys = ['id', 'workspaceIdentity', 'baseSha', 'operationId'];
const bindingKeys = ['workspaceIdentity', 'branch', 'sessionId', 'gitDirKey', 'writerEventId'];
const activityTitles = {
  dispatchSlice: '派发切片',
  readSliceCandidate: '读取切片候选',
};
const rejectionReasons = {
  'report-for-other-slice': '候选回报指向其他切片，本次拒绝。',
  'duplicate-report': '这一回报已被处理，本次拒绝。',
  'sha-not-current': '回报的 SHA 与切片当前候选不符，本次拒绝。',
  'candidate-not-descendant': '该提交不在切片获准基线上，本次拒绝。',
  'candidate-outside-allowed-paths': '提交变更超出切片允许路径，本次拒绝。',
};
const waitReasons = {
  'writer-binding-unavailable': '暂未证实原会话仍持有本切片的写入权。',
  'awaiting-completed-report': '原会话尚未给出可读的候选回报。',
  'worktree-changed-during-read': '工作树或写入权在核对时变化，等待再次核对。',
  'worktree-not-at-approved-base': '工作树当前状态与获准的起始提交不同。',
  'worktree-held': '已有操作持有此工作树的写入权。',
  'physical-worktree-held': '已有操作持有同一物理工作树的写入权。',
  'launch-receipt-unconfirmed': '启动回执未确认，等待核对原操作。',
};

function matches(value, pattern) {
  return typeof value === 'string' && pattern.test(value);
}

function matchesFields(expected, value, keys) {
  return !!expected && !!value && keys.every(key => expected[key] === value[key]);
}

function select(value, keys) {
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

function fingerprint(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

export function issueSliceSource(repository, workflowId, issue) {
  if (issue === undefined) return true;
  if (typeof repository !== 'string' || !Number.isSafeInteger(issue) || issue <= 0) return false;
  const key = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24);
  return workflowId === 'issue-' + issue + '-' + key + '-intake';
}

export function sliceCollectionInput(input) {
  if (!input || ![input.profileDigest, input.planDigest, input.resourceDigest].every(value => matches(value, hash)) ||
      !Array.isArray(input.slices) || input.slices.length !== 2 ||
      !input.slices.every(slice => matches(slice?.id, id) && matches(slice.workspaceIdentity, workspace) &&
        matches(slice.baseSha, sha) && matches(slice.operationId, operation))) return null;
  if (sliceKeys.filter(key => key !== 'baseSha').some(key => input.slices[0][key] === input.slices[1][key])) return null;
  const {workflowId, repository, issue, issueRevision} = input;
  if (!issueSliceSource(repository, workflowId, issue) ||
      (issue === undefined ? issueRevision !== undefined : !matches(issueRevision, hash))) return null;
  const card = issue !== undefined && input.issueCard?.revision === issueRevision ? issueCardEvidence(input.issueCard) : {};
  return { workflowId, repository, ...(issue !== undefined && {issue, issueRevision}),
    ...card,
    slices: input.slices.map(slice => select(slice, sliceKeys)) };
}

function confirmedBinding(slice, value) {
  if (value?.workspaceIdentity !== slice.workspaceIdentity || !matches(value.branch, branch) ||
      !matches(value.sessionId, session) || !matches(value.gitDirKey, hash) ||
      !Number.isSafeInteger(value.writerEventId) || value.writerEventId <= 0) return null;
  return select(value, bindingKeys);
}

function boundFields(binding) {
  return { branch: binding.branch, sessionFingerprint: fingerprint(binding.sessionId), writerRecordNumber: binding.writerEventId };
}

export function sliceCollectionProjection(history, input, decode) {
  const summaries = new Map(input.slices.map(slice => [slice.id, { id: slice.id, phase: 'dispatching',
    workspaceFingerprint: fingerprint(slice.workspaceIdentity), initialHead: slice.baseSha, operationId: slice.operationId }]));
  const bindings = new Map();
  const candidates = new Map();
  const rejections = new Map(input.slices.map(slice => [slice.id, new Map()]));
  const schedules = new Map();
  const highlights = new Map();
  let readyEventId;

  function add(event, title, badge, description, output, options = {}) {
    const { input: operationInput, relatedEventIds, activityRole, layer = 'domain', highlighted = true } = options;
    const eventId = Number(event.eventId);
    highlights.set(eventId, {
      title, layer, activityLabel: operationInput?.activity ? activityTitles[operationInput.activity] + ' · ' + operationInput.sliceId : null,
      activityRole, technical: false, highlighted,
      fields: { ...operationInput, ...output },
      presentation: { ...eventStatus(badge), description, group: '双切片候选收集' },
      step: { input: operationInput, decision: description, output, relatedEventIds },
    });
  }

  for (const event of history.events) {
    const eventId = Number(event.eventId);
    if (event.eventType === 'EVENT_TYPE_WORKFLOW_EXECUTION_STARTED' && eventId === 1) {
      add(event, '登记双切片父任务', '已登记', 'Temporal 已登记两个独立工作树和各自的起始提交。',
        { phase: 'collecting-candidates', sliceCount: input.slices.length },
        { layer: 'engine', input: { workflowType: sliceCollectionType, repository: input.repository,
          ...(input.issue !== undefined && {issue: input.issue, issueRevision: input.issueRevision}),
          ...(input.planCommit && {planCommit: input.planCommit, planPath: input.planPath}) } });
      continue;
    }
    const scheduled = event.activityTaskScheduledEventAttributes;
    const activity = scheduled?.activityType?.name;
    if (Object.hasOwn(activityTitles, activity)) {
      const argument = decode(scheduled.input);
      const slice = input.slices.find(row => matchesFields(row, argument, sliceKeys));
      if (!slice) continue;
      if (activity === 'readSliceCandidate' &&
          !matchesFields(bindings.get(slice.id), decode(scheduled.input, 1), bindingKeys)) continue;
      const summary = summaries.get(slice.id);
      const fields = { activity, sliceId: slice.id, operationId: slice.operationId,
        workspaceFingerprint: summary.workspaceFingerprint, initialHead: slice.baseSha };
      const title = activityTitles[activity] + ' · ' + slice.id;
      const previousRejectedReportIds = decode(scheduled.input, 2);
      schedules.set(eventId, { slice, activity, fields, title, previousRejectedReportIds });
      add(event, title, '已调度', 'Temporal 已调度这个切片的 Activity。', {},
        { layer: 'engine', activityRole: 'scheduled', input: fields, relatedEventIds: [1] });
      continue;
    }

    const started = event.activityTaskStartedEventAttributes;
    const startedSchedule = Number(started?.scheduledEventId);
    const startedAction = schedules.get(startedSchedule);
    if (startedAction && startedSchedule < eventId) {
      add(event, '开始执行 · ' + startedAction.title, '执行中', 'Worker 开始处理已调度的切片 Activity。',
        { scheduledEventId: startedSchedule }, { layer: 'engine', activityRole: 'started', input: startedAction.fields,
          highlighted: false, relatedEventIds: [startedSchedule] });
      continue;
    }
    const completed = event.activityTaskCompletedEventAttributes;
    const attrs = completed ?? event.activityTaskFailedEventAttributes ?? event.activityTaskTimedOutEventAttributes;
    const scheduledEventId = Number(attrs?.scheduledEventId);
    const action = schedules.get(scheduledEventId);
    if (action && scheduledEventId < eventId) {
      const { slice, activity, fields, title } = action;
      const summary = summaries.get(slice.id);
      const result = decode(completed?.result);
      const rejectedReports = rejections.get(slice.id);
      const relatedEventIds = [scheduledEventId];
      const started = Number(attrs?.startedEventId);
      if (started > scheduledEventId && started < eventId) relatedEventIds.push(started);
      if (summary.bindingEventId && activity === 'readSliceCandidate') relatedEventIds.push(summary.bindingEventId);
      const details = { activityRole: 'result', input: fields, relatedEventIds };
      const binding = activity === 'dispatchSlice' && result?.status === 'confirmed' && confirmedBinding(slice, result.binding);
      if (binding && !bindings.has(slice.id) && [...bindings.values()].every(other =>
        ['sessionId', 'gitDirKey', 'branch'].every(key => other[key] !== binding[key]))) {
        bindings.set(slice.id, binding);
        const values = { ...boundFields(binding), phase: 'awaiting-candidate' };
        Object.assign(summary, values, { bindingEventId: eventId });
        add(event, '绑定工作树与会话 · ' + slice.id, '已绑定',
          '写入权账本确认了该工作树和 Claude 会话。', { scheduledEventId, ...values }, details);
      } else if (activity === 'readSliceCandidate' && result?.status === 'accepted' &&
          matches(result.candidate?.sha, sha) && result.candidate.sha !== slice.baseSha &&
          matches(result.candidate.reportId, reportId) && !rejectedReports.has(result.candidate.reportId) && !candidates.has(slice.id)) {
        candidates.set(slice.id, result.candidate);
        const paths = result.candidate.allowedPaths;
        const allowedPaths = Array.isArray(paths) && paths.length && paths.every(file => typeof file === 'string' && file.length)
          ? paths : undefined;
        Object.assign(summary, { phase: 'accepted', candidateSha: result.candidate.sha, candidateEventId: eventId,
          ...(allowedPaths && {allowedPaths}) });
        add(event, '接受切片候选 · ' + slice.id, '已接受', '候选来自该切片绑定的会话，提交与工作树核对通过。',
          { scheduledEventId, candidateSha: result.candidate.sha, reportFingerprint: fingerprint(result.candidate.reportId) }, details);
      } else if (activity === 'readSliceCandidate' && result?.status === 'rejected' &&
          Object.hasOwn(rejectionReasons, result.reason) && matches(result.reportId, reportId) &&
          (result.reason !== 'duplicate-report' || (rejectedReports.has(result.reportId) &&
            Array.isArray(action.previousRejectedReportIds) && action.previousRejectedReportIds.includes(result.reportId)))) {
        const firstRejectionId = rejectedReports.get(result.reportId);
        if (firstRejectionId) relatedEventIds.push(firstRejectionId);
        else rejectedReports.set(result.reportId, eventId);
        add(event, '拒绝切片回报 · ' + slice.id, '已拒绝', rejectionReasons[result.reason],
          { scheduledEventId, sliceReason: result.reason, reportFingerprint: fingerprint(result.reportId) }, details);
      } else {
        const wait = result?.status === 'pending' && Object.hasOwn(waitReasons, result.reason);
        const writerRecordNumber = Number.isSafeInteger(result?.writerEventId) && result.writerEventId > 0 ? result.writerEventId : undefined;
        add(event, title, '需核对', wait ? waitReasons[result.reason] : '本次 Activity 尚无可确认的绑定或候选。',
          { scheduledEventId, ...(wait && { sliceReason: result.reason }), ...(writerRecordNumber && { writerRecordNumber }) },
          { ...details, highlighted: activity === 'dispatchSlice' || !completed });
      }
      continue;
    }
    if (event.eventType !== 'EVENT_TYPE_WORKFLOW_EXECUTION_COMPLETED') continue;
    const result = decode(event.workflowExecutionCompletedEventAttributes?.result);
    if (result?.phase === 'ready-for-integration' && result.workflowId === input.workflowId &&
        result.repository === input.repository && Array.isArray(result.slices) && result.slices.length === input.slices.length &&
        input.slices.every(slice => {
          const row = result.slices.find(item => matchesFields(slice, item, sliceKeys));
          return row?.phase === 'accepted' && matchesFields(candidates.get(slice.id), row.candidate, ['sha', 'reportId']) &&
            matchesFields(bindings.get(slice.id), row.binding, bindingKeys);
        })) {
      readyEventId = eventId;
      add(event, '父任务收齐两个候选', '已完成', '原父任务核对两个切片的候选均已收齐，进入待整合。',
        { phase: 'ready-for-integration', sliceCount: result.slices.length },
        { layer: 'engine', input: { repository: input.repository },
          relatedEventIds: [...summaries.values()].map(row => row.candidateEventId) });
    }
  }

  const technical = projectTemporalEventEvidence(history);
  const timeline = temporalTimeline(history, { events: [] }).map(row => {
    const evidence = technical[row.key];
    return { ...row, eventType: evidence.eventType, ...highlights.get(row.eventId),
      fields: { ...evidence.fields, ...highlights.get(row.eventId)?.fields } };
  });
  return { timeline, slices: [...summaries.values()], readyEventId };
}
