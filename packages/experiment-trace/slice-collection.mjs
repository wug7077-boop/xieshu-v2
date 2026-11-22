export const SLICE_COLLECTION = 'parallel-slice-collection';

const sha = /^[a-f0-9]{40}$/;
const eventNumber = /^[1-9]\d{0,11}$/;
const slotIds = ['A', 'B'];

function requireProof(ok, reason) {
  if (!ok) throw new Error('S13 双切片证据不符：' + reason);
}

function payloads(container) {
  return (container?.payloads ?? []).map(item => item.metadata?.encoding === 'anNvbi9wbGFpbg=='
    ? JSON.parse(Buffer.from(item.data, 'base64').toString('utf8')) : undefined);
}

function pick(value, keys) {
  return Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
}

const bindingFields = ['workspaceIdentity', 'sessionId', 'branch', 'writerEventId', 'gitDirKey'];
const candidateFields = ['sha', 'reportId'];
const same = (left, right, fields) => !!left && !!right && fields.every(field => left[field] === right[field]);

export function sliceCollectionEvidence(observation, id) {
  const match = /^(cli|transport)-([1-9]\d{0,8})$/.exec(id);
  if (!match) return null;
  const [, source, ordinal] = match;
  const row = observation?.[source]?.[Number(ordinal) - 1];
  if (!row) return null;
  const keys = source === 'cli'
    ? ['step', 'exitCode', 'signal', 'worker', 'workflowId', 'runId']
    : ['action', 'workflowId', 'sliceId', 'workspaceIdentity', 'sessionId', 'worker', 'reportId', 'token', 'sha'];
  return {source, ordinal: Number(ordinal), ...pick(row, keys)};
}

function projectStep(eventId, layer, stage, title, outcome, decision, input, output, options = {}) {
  return {eventId, layer, stage, title, outcome, decision, input, output, technical: false,
    evidence: 'slice-collection', relatedEventIds: [], ...options};
}

function sourceRef(rows, source, row) {
  const index = rows.indexOf(row);
  return index < 0 ? null : source + '-' + (index + 1);
}

function readAt(events, id) {
  const event = events.get(String(id));
  const terminal = event?.activityTaskCompletedEventAttributes;
  const scheduled = events.get(String(terminal?.scheduledEventId))?.activityTaskScheduledEventAttributes;
  return {
    id: String(id), scheduledEventId: String(terminal?.scheduledEventId),
    startedEventId: String(terminal?.startedEventId), name: scheduled?.activityType?.name,
    args: payloads(scheduled?.input), result: payloads(terminal?.result)[0],
    identity: terminal?.identity,
  };
}

function actionLinks(activity, ...relatedEventIds) {
  return {scheduledEventId: activity.scheduledEventId, relatedEventIds: [...new Set(
    [activity.scheduledEventId, activity.startedEventId, ...relatedEventIds].filter(id => eventNumber.test(id)),
  )]};
}

export function sliceCollectionTrace(history, observation) {
  const {report, transport, cli} = observation ?? {};
  requireProof(report?.workflowId && report.repository && Array.isArray(cli) &&
    Array.isArray(transport) && Array.isArray(report.executions), '父任务与命令、传输捕获');
  const {workflowId, repository, runId, points, beforeRestart, afterRestart} = report;
  const launches = transport.filter(row => row.action === 'launch');
  const first = cli.find(row => row.step === 'first');
  const restart = cli.find(row => row.step === 'restarted');
  if (report.status === 'unsupported') {
    requireProof(first && Number.isSafeInteger(first.exitCode) && first.exitCode > 0 &&
      launches.length === 0 && report.executions.length === 0 && !history?.events?.length, '实测旧 CLI 拒绝，尚未启动父任务或会话');
    const id = sourceRef(cli, 'cli', first);
    return {coverage: 'cli', phase: 'unsupported', steps: [
      projectStep(id, 'pattern', 'slice-collection-start', '通过 CLI 发起双切片父任务', 'unsupported',
        '实际调用基准版双切片入口，CLI 退出，Temporal 无父任务，Orca 未启动会话。',
        {workflowId, repository}, {exitCode: first.exitCode, launchCount: 0}),
    ]};
  }

  requireProof(report.status === 'passed' && runId && points && first?.signal === 'SIGKILL' &&
    first.worker !== undefined && restart?.exitCode === 0 && restart.worker !== undefined && first.worker !== restart.worker &&
    first.workflowId === workflowId && restart.workflowId === workflowId && first.runId === runId && restart.runId === runId &&
    report.executions.length === 1 && report.executions[0].workflowId === workflowId &&
    report.executions[0].runId === runId && report.executions[0].type === 'parallelSliceCollection', '两个进程服务同一个父 Run');
  const raw = history?.events ?? [];
  const events = new Map(raw.map(event => [String(event.eventId), event]));
  const start = events.get(points.started)?.workflowExecutionStartedEventAttributes;
  const [request] = payloads(start?.input);
  const end = events.get(points.completed)?.workflowExecutionCompletedEventAttributes;
  const [result] = payloads(end?.result);
  requireProof(start?.originalExecutionRunId === runId && start.workflowType?.name === 'parallelSliceCollection' &&
    request?.workflowId === workflowId && request.repository === repository &&
    result?.workflowId === workflowId && result.repository === repository && result.phase === 'ready-for-integration' &&
    raw.at(-1) === events.get(points.completed) && report.result?.phase === result.phase, '同一父 Run 启动与完成');
  const {slices: plans} = request;
  const {slices} = result;
  requireProof([plans, slices, report.result.slices, beforeRestart?.slices, afterRestart?.slices]
    .every(rows => Array.isArray(rows) && rows.length === 2 && slotIds.every(id => rows.some(row => row.id === id))) &&
    [beforeRestart, afterRestart].every(status => status.workflowId === workflowId && status.repository === repository &&
      status.phase === 'collecting-candidates'), '两个检查点只收齐 A，父任务仍在等待');

  const planById = new Map(plans.map(slice => [slice.id, slice]));
  const completedDispatches = raw.filter(event => event.activityTaskCompletedEventAttributes)
    .map(event => readAt(events, event.eventId))
    .filter(activity => activity.name === 'dispatchSlice' && activity.result?.status === 'confirmed');
  requireProof(completedDispatches.length === 2 && launches.length === 2 &&
    new Set(slices.map(slice => slice.workspaceIdentity)).size === 2 &&
    new Set(slices.map(slice => slice.binding?.gitDirKey)).size === 2 &&
    new Set(slices.map(slice => slice.binding?.sessionId)).size === 2 &&
    new Set(slices.map(slice => slice.operationId)).size === 2, '独立工作树、会话与稳定派发键各两个');
  const [a, b] = slotIds.map(id => slices.find(slice => slice.id === id));
  const boundAt = new Map();
  for (const slice of [a, b]) {
    const {id, binding, candidate} = slice;
    const plan = planById.get(id);
    const dispatch = completedDispatches.find(activity => activity.args[0]?.id === id);
    const launch = launches.find(row => row.sliceId === id);
    requireProof(plan?.workspaceIdentity && plan.operationId && sha.test(plan.baseSha) &&
      same(plan, slice, ['id', 'workspaceIdentity', 'operationId', 'baseSha']) &&
      same(plan, dispatch?.args[0], ['id', 'workspaceIdentity', 'operationId', 'baseSha']) &&
      same(binding, dispatch?.result?.binding, bindingFields) && binding.workspaceIdentity === slice.workspaceIdentity &&
      typeof binding.branch === 'string' && binding.sessionId && /^[a-f0-9]{64}$/.test(binding.gitDirKey) &&
      Number(binding.writerEventId) > 0 && launch?.workflowId === workflowId && launch.worker === first.worker &&
      same(binding, launch, ['workspaceIdentity', 'sessionId']) && slice.phase === 'accepted' &&
      sha.test(candidate?.sha) && candidate.reportId && same(candidate,
        report.result.slices.find(row => row.id === id).candidate, candidateFields) &&
      report.launchCounts?.beforeRestart?.[id] === 1 && report.launchCounts?.afterRestart?.[id] === 1,
      '切片 ' + id + ' 的唯一启动回执与最终候选');
    boundAt.set(id, {dispatch, launch});
  }
  for (const status of [beforeRestart, afterRestart]) {
    const activeA = status.slices.find(slice => slice.id === 'A');
    const activeB = status.slices.find(slice => slice.id === 'B');
    requireProof(activeA.phase === 'accepted' && same(activeA.candidate, a.candidate, candidateFields) &&
      activeB.phase === 'awaiting-candidate' && !activeB.candidate &&
      same(activeA.binding, a.binding, bindingFields) && same(activeB.binding, b.binding, bindingFields),
      '重启前后保留 A 的 SHA 和两个原会话');
  }

  const acceptedA = readAt(events, points.acceptedA);
  const rejectedB = readAt(events, points.rejectedB);
  const duplicateB = readAt(events, points.duplicateB);
  const scopedB = readAt(events, points.rejectedScopeB);
  const lateDuplicate = readAt(events, points.nonConsecutiveDuplicateB);
  const acceptedB = readAt(events, points.acceptedB);
  const reports = transport.filter(row => row.action === 'fixture-report');
  const originalRejection = reports.find(row => row.sliceId === 'B' && row.reportId === rejectedB.result?.reportId);
  const resumedRead = transport.find(row => row.action === 'read' && row.sliceId === 'B' && row.worker === restart.worker &&
    row.reportId === rejectedB.result?.reportId && same(row, b.binding, ['workspaceIdentity', 'sessionId']));
  const checkpoints = [points.started, points.acceptedA, points.rejectedB, points.duplicateB,
    points.rejectedScopeB, points.nonConsecutiveDuplicateB, points.acceptedB, points.completed];
  requireProof(checkpoints.every((point, i) => typeof point === 'string' && eventNumber.test(point) &&
    (!i || Number(checkpoints[i - 1]) < Number(point))) &&
    [...boundAt.values()].every(value => Number(value.dispatch.id) < Number(points.acceptedA)), '派发、先交 A、拒绝、重启、再交 B、结束的事件顺序');
  for (const [activity, slice] of [[acceptedA, a], [rejectedB, b], [duplicateB, b], [scopedB, b], [lateDuplicate, b], [acceptedB, b]]) {
    requireProof(activity.name === 'readSliceCandidate' &&
      same(activity.args[0], slice, ['id', 'operationId', 'baseSha', 'workspaceIdentity']) &&
      same(activity.args[1], slice.binding, bindingFields), '候选回读必须来自原切片、操作和会话');
  }
  requireProof(acceptedA.result?.status === 'accepted' && same(acceptedA.result.candidate, a.candidate, candidateFields) &&
    acceptedB.result?.status === 'accepted' && same(acceptedB.result.candidate, b.candidate, candidateFields) &&
    [a, b].every(slice => reports.some(row => row.sliceId === slice.id && row.token === workflowId + '/' + slice.id &&
      same(row, slice.candidate, candidateFields) && same(row, slice.binding, ['workspaceIdentity', 'sessionId']))),
    '最终两个 SHA 分别对应原会话中的正确候选格式');
  requireProof(rejectedB.result?.status === 'rejected' && rejectedB.result.reason === 'report-for-other-slice' &&
    originalRejection?.token === workflowId + '/A' && same(originalRejection, b.binding, ['workspaceIdentity', 'sessionId']) &&
    duplicateB.result?.status === 'rejected' && duplicateB.result.reason === 'duplicate-report' &&
    duplicateB.result.reportId === rejectedB.result.reportId && Array.isArray(duplicateB.args[2]) &&
    duplicateB.args[2].includes(rejectedB.result.reportId) && resumedRead &&
    acceptedA.identity && rejectedB.identity === acceptedA.identity && duplicateB.identity &&
    duplicateB.identity !== rejectedB.identity && acceptedB.identity === duplicateB.identity,
    '错误切片回报被拒，重启后识别原回报为重复');

  const outOfScope = reports.find(row => row.sliceId === 'B' && row.token === workflowId + '/B' &&
    row.reportId === scopedB.result?.reportId && same(row, b.binding, ['workspaceIdentity', 'sessionId']));
  requireProof(scopedB.result?.status === 'rejected' && scopedB.result.reason === 'candidate-outside-allowed-paths' &&
    outOfScope && sha.test(outOfScope.sha) && outOfScope.sha !== b.candidate.sha, 'B 的越界候选被拒');
  const resent = reports.findLast(row => row !== originalRejection && row.sliceId === 'B' &&
    row.reportId === originalRejection.reportId && row.token === originalRejection.token && row.sha === originalRejection.sha &&
    same(row, b.binding, ['workspaceIdentity', 'sessionId']));
  requireProof(resent && lateDuplicate.result?.status === 'rejected' && lateDuplicate.result.reason === 'duplicate-report' &&
    lateDuplicate.result.reportId === rejectedB.result.reportId && Array.isArray(lateDuplicate.args[2]) &&
    [rejectedB.result.reportId, scopedB.result.reportId].every(id => lateDuplicate.args[2].includes(id)), '被其他回报隔开的旧回报仍为重复');
  requireProof(!transport.some(row => row.action === 'read' && row.sliceId === 'A' && row.worker === restart.worker),
    '重启后原候选 A 仍然保留，未重新收取');

  const steps = [projectStep(points.started, 'pattern', 'slice-collection-start', '通过 CLI 发起双切片父任务', 'registered',
    'Temporal 为明确的两项切片登记一次父任务，后续派发与候选归集沿这次 Run 继续。',
    {workflowId, repository, sliceCount: plans.length}, {runId, phase: 'collecting-candidates'})];
  const sliceInput = slice => ({workflowId, sliceId: slice.id, ...pick(slice, ['workspaceIdentity', 'baseSha', 'operationId']),
    ...pick(slice.binding, ['sessionId', 'branch'])});
  const acceptedStep = (activity, slice, decision) => projectStep(activity.id, 'domain', 'slice-candidate-accepted',
    '切片 ' + slice.id + ' 的候选通过核对', 'accepted', decision, sliceInput(slice),
    {candidateSha: slice.candidate.sha, reportId: slice.candidate.reportId}, {
      ...actionLinks(activity, boundAt.get(slice.id).dispatch.id), sliceId: slice.id,
    });
  for (const slice of [a, b].sort((left, right) => Number(boundAt.get(left.id).dispatch.id) - Number(boundAt.get(right.id).dispatch.id))) {
    const {dispatch, launch} = boundAt.get(slice.id);
    steps.push(projectStep(dispatch.id, 'pattern', 'slice-dispatched', '切片 ' + slice.id + ' 绑定 Claude 会话', 'confirmed',
      '该切片在自己的工作树取得写入权，Orca 回执确认原生会话。该树只收到一次模拟启动。',
      sliceInput(slice), {writerLedgerEventId: slice.binding.writerEventId, launchCount: 1}, {
        ...actionLinks(dispatch, points.started), sliceId: slice.id, sourceRefs: [sourceRef(transport, 'transport', launch)],
      }));
  }
  steps.push(acceptedStep(acceptedA, a, '候选归属、工作树与 SHA 已核对，父任务存下切片 A 的候选并继续等待切片 B。'));
  steps.push(projectStep(rejectedB.id, 'domain', 'slice-candidate-rejected', '切片 B 的错归属回报被拒绝', 'rejected',
    '回报来自 B 的会话却声明切片 A，父任务保留已接受的 A 并继续等待 B。',
    {...sliceInput(b), reportedSliceId: 'A'}, pick(rejectedB.result, ['reason', 'reportId']), {
      ...actionLinks(rejectedB, boundAt.get('B').dispatch.id, points.acceptedA), sliceId: 'B',
      sourceRefs: [sourceRef(transport, 'transport', originalRejection)],
    }));
  steps.push(projectStep(duplicateB.id, 'engine', 'slice-worker-resumed', 'Worker 重启后接回父 Run', 'duplicate-report',
    '新进程继续原 Run，切片 A 的 SHA 仍在，切片 B 的旧回报被识别为重复，两个会话均未重派。',
    {...sliceInput(b), runId, acceptedSliceASha: a.candidate.sha},
    {sameRun: true, launchCount: launches.length, ...pick(duplicateB.result, ['reason', 'reportId'])}, {
      ...actionLinks(duplicateB, points.acceptedA, points.rejectedB), sliceId: 'B',
      sourceRefs: [sourceRef(cli, 'cli', first), sourceRef(cli, 'cli', restart), sourceRef(transport, 'transport', resumedRead)],
    }));
  steps.push(projectStep(scopedB.id, 'domain', 'slice-candidate-scope-rejected', '切片 B 的越界候选被拒绝', 'rejected',
    '切片 B 的会话和候选 SHA 都已对上。候选包含超出本切片授权范围的变更，父任务继续等待 B。',
    {...sliceInput(b), candidateSha: outOfScope.sha}, pick(scopedB.result, ['reason', 'reportId']), {
      ...actionLinks(scopedB, duplicateB.id), sliceId: 'B', sourceRefs: [sourceRef(transport, 'transport', outOfScope)],
    }));
  steps.push(projectStep(lateDuplicate.id, 'domain', 'slice-candidate-duplicate', '切片 B 再次重投旧回报被拒绝', 'rejected',
    '中间已经处理了另一份候选，父任务仍能识别最初的回报 ID，继续等待新候选。',
    sliceInput(b), pick(lateDuplicate.result, ['reason', 'reportId']), {
      ...actionLinks(lateDuplicate, points.rejectedB, points.rejectedScopeB), sliceId: 'B',
      sourceRefs: [sourceRef(transport, 'transport', resent)],
    }));
  steps.push(acceptedStep(acceptedB, b, '切片 B 的新回报绑定原会话，当前工作树 HEAD 与完整候选 SHA 一致。'));
  steps.push(projectStep(points.completed, 'engine', 'slice-collection-completed', '两个切片收齐，父任务待整合', 'ready-for-integration',
    '父任务持有两个独立核对通过的候选及各自的回报证据。',
    {workflowId, repository, runId}, {phase: result.phase, sliceCount: slices.length,
      acceptedSliceASha: a.candidate.sha, acceptedSliceBSha: b.candidate.sha},
    {relatedEventIds: [points.acceptedA, points.acceptedB]}));
  return {coverage: 'history', phase: result.phase, steps};
}
