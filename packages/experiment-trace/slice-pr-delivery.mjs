export const slicePrScenarios = Object.freeze({
  'slice-pr-split': 'split',
  'slice-pr-combined': 'combined',
  'slice-pr-split-repair': 'split-repair',
});

const sha = /^[a-f0-9]{40}$/;
const eventNumber = /^[1-9]\d{0,11}$/;
const publicToken = /^[A-Za-z0-9_.:@/+-]{1,160}$/;
const childEventKey = /^child-([12])-([1-9]\d{0,11})$/;
const sourceEventKey = /^collection-([1-9]\d{0,11})$/;
const externalKey = /^(cli|transport|approval)-([1-9]\d{0,8})$/;
const id = event => String(event?.eventId);
const hasSha = value => typeof value === 'string' && sha.test(value);
const prNumber = value => Number.isSafeInteger(value) && value > 0;

function requireProof(ok, reason) {
  if (!ok) throw new Error('S14 切片 PR 证据不符：' + reason);
}

function token(value) {
  return typeof value === 'string' && publicToken.test(value) ? value : undefined;
}

function pick(value, keys) {
  return Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
}

function payload(container) {
  const row = container?.payloads?.[0];
  if (row?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof row.data !== 'string') return;
  try { return JSON.parse(Buffer.from(row.data, 'base64').toString('utf8')); }
  catch { return; }
}

const sliceGateStages = new Map([
  ['push-initial-candidate', 'pre-publish'], ['publish-candidate', 'pre-publish'],
  ['publication-readback', 'candidate'], ['candidate-verification', 'candidate'],
  ['verification-rerun', 'pre-merge'], ['verified-rerun', 'pre-merge'], ['merge-candidate', 'pre-merge'],
  ['author-feedback', 'feedback'],
]);
const readonlySliceGates = new Set(['publication-readback', 'candidate-verification', 'verified-rerun']);
const gateVerdicts = new Set(['pass', 'wait', 'reject-to-author', 'block-for-human', 'reconcile-required', 'read-unavailable']);
const readonlyActivities = new Set(['evaluateGate', 'watchGate']);
const effectActivities = new Set(['ensureGateIntent', 'dispatchGateOnce', 'reconcileGateByOriginalKey']);
const gateBindingFields = ['repository', 'pr', 'branch', 'sha', 'baseSha', 'policyDigest'];

/** Read a gate outcome only when its Activity, target and implementation match the slice child start. */
export function slicePrGateObservation(start, schedule, result) {
  if (start?.workflowType?.name !== 'deliveryCoreV2') return null;
  const input = payload(start.input);
  const context = payload(schedule?.input);
  const {gate, target, stage, round} = context ?? {};
  const manifest = input?.gateManifest;
  const timing = sliceGateStages.get(gate?.id);
  const pin = timing && Array.isArray(manifest?.entries) && manifest.entries.find(entry => entry?.id === gate.id);
  const readonly = readonlySliceGates.has(gate?.id);
  if (input?.engineVersion !== 'v2' || !input.sliceDelivery || !target || !pin || stage !== timing ||
      !Object.keys(pin).every(key => pin[key] === gate[key]) || gate.timing !== timing ||
      gate.kind !== (readonly ? 'readonly' : 'side-effect') ||
      gate.implementationVersion !== (gate.id === 'verified-rerun' ? 'v2' : 'v1') ||
      !(readonly ? readonlyActivities : effectActivities).has(schedule?.activityType?.name) ||
      context.instanceId !== start.originalExecutionRunId || !manifest.manifestDigest || context.manifestDigest !== manifest.manifestDigest ||
      !hasSha(target.sha) || !token(target.reportId) || !(target.pr === null || prNumber(target.pr)) ||
      !['repository', 'branch', 'baseSha', 'policyDigest'].every(key => target[key] === input.target?.[key]) ||
      !(round === 1 ? target.sha === input.target.sha && target.reportId === input.target.reportId :
        round === 2 && input.sliceDelivery.mode === 'split' && input.maxRepairs === 1 &&
          target.sha !== input.target.sha && prNumber(target.pr)) ||
      !gateVerdicts.has(result?.verdict)) return null;
  if (readonly && !['read-unavailable', 'reconcile-required'].includes(result.verdict) &&
      (!token(result.evidenceId) || !gateBindingFields.every(key => result[key] === target[key]))) return null;
  return {context, result};
}

function eventMap(history) {
  const events = history?.events;
  requireProof(Array.isArray(events) && events.length, '缺少 Temporal 历史');
  const byId = new Map(events.map(event => [id(event), event]));
  requireProof(byId.size === events.length && [...byId.keys()].every(key => eventNumber.test(key)), '事件编号无效或重复');
  return byId;
}

function activity(byId, eventId) {
  const result = byId.get(String(eventId))?.activityTaskCompletedEventAttributes;
  const scheduledEventId = String(result?.scheduledEventId);
  const schedule = byId.get(scheduledEventId)?.activityTaskScheduledEventAttributes;
  return {name: schedule?.activityType?.name, input: (schedule?.input?.payloads ?? []).map(row => payload({payloads: [row]})),
    output: payload(result?.result), scheduledEventId};
}

function step(eventId, layer, stage, title, outcome, decision, input, output, refs = {}) {
  return {eventId, layer, stage, title, outcome, decision, input, output,
    evidence: 'slice-pr-delivery', technical: false, ...refs};
}

function compareCombinedHashes(steps, {sha: candidate, mergeSha}) {
  // The integration commit message contains the publication Run identity.
  // The caller has verified both exact SHAs across the source, child and transport evidence.
  const stable = fields => Object.fromEntries(Object.entries(fields).map(([key, value]) => [key,
    value === candidate ? 'combined-candidate' : value === mergeSha ? 'combined-merge' : value]));
  return steps.map(row => ({...row, stableInput: stable(row.input), stableOutput: stable(row.output)}));
}

function ref(rows, prefix, row) {
  const index = rows.indexOf(row);
  return index < 0 ? null : prefix + '-' + (index + 1);
}

function matchingResult(result, delivery) {
  return result?.phase === 'merged' && result.pr === delivery.pr &&
    result.sha === delivery.sha && result.mergeSha === delivery.mergeSha;
}

function sourceProof(observation) {
  const {report, collectionHistory} = observation;
  const events = eventMap(collectionHistory);
  const first = collectionHistory.events[0]?.workflowExecutionStartedEventAttributes;
  const completedEvent = events.get(String(report.source?.completedEventId));
  const result = payload(completedEvent?.workflowExecutionCompletedEventAttributes?.result);
  requireProof(first?.workflowType?.name === 'parallelSliceCollection' &&
    first.originalExecutionRunId === report.sourceRunId && payload(first.input)?.workflowId === report.sourceWorkflowId &&
    completedEvent === collectionHistory.events.at(-1) && result?.phase === 'ready-for-integration' &&
    result.workflowId === report.sourceWorkflowId && result.repository === report.repository &&
    Array.isArray(result.slices) && result.slices.length === 2 &&
    Array.isArray(report.source?.slices) && report.source.slices.length === 2, '原 S13 Run 未收齐两个切片');
  const slices = report.source.slices;
  requireProof(new Set(slices.map(slice => slice.id)).size === 2 && slices.every(slice => {
    const proved = result.slices.find(row => row.id === slice.id);
    return token(slice.id) && hasSha(slice.sha) && hasSha(slice.baseSha) &&
      token(slice.workspaceIdentity) && token(slice.branch) && proved?.phase === 'accepted' &&
      proved.baseSha === slice.baseSha && proved.workspaceIdentity === slice.workspaceIdentity &&
      proved.candidate?.sha === slice.sha && proved.binding?.branch === slice.branch;
  }), '原 S13 Run 的切片、工作树、分支或 SHA 不符');
  return {slices, eventId: id(completedEvent)};
}

function childProof(parentEvents, report, children, delivery, index) {
  const ordinal = index + 1;
  const matches = children.filter(row => row.workflowId === delivery.workflowId);
  requireProof(matches.length === 1 && matches[0].id === delivery.id && matches[0].runId === delivery.runId,
    '发布子 Run 与报告不一致');
  const child = matches[0];
  const history = child.history;
  const events = eventMap(history);
  const start = history.events[0]?.workflowExecutionStartedEventAttributes;
  const startInput = payload(start?.input);
  const workflowType = start?.workflowType?.name;
  const v2 = workflowType === 'deliveryCoreV2';
  const started = [...parentEvents.values()].find(event => {
    const result = event.childWorkflowExecutionStartedEventAttributes;
    return result?.workflowExecution?.workflowId === delivery.workflowId && result.workflowExecution.runId === delivery.runId;
  });
  const startedId = id(started);
  const completed = [...parentEvents.values()].find(event => {
    const result = event.childWorkflowExecutionCompletedEventAttributes;
    return result?.workflowExecution?.workflowId === delivery.workflowId && result.workflowExecution.runId === delivery.runId;
  });
  requireProof(['autoSinglePr', 'deliveryCoreV2'].includes(workflowType) &&
    (!delivery.workflowType || delivery.workflowType === workflowType) && start.originalExecutionRunId === delivery.runId &&
    start.parentWorkflowExecution?.workflowId === report.workflowId && start.parentWorkflowExecution.runId === report.runId &&
    startInput?.workflowId === delivery.workflowId && startInput.repository === report.repository &&
    startInput.branch === delivery.branch && startInput.workspaceIdentity === delivery.workspaceIdentity &&
    startInput.sliceDelivery?.sourceWorkflowId === report.sourceWorkflowId &&
    startInput.sliceDelivery.sourceRunId === report.sourceRunId && startInput.sliceDelivery.mode === report.mode &&
    Array.isArray(startInput.sliceDelivery.slices) && startInput.sliceDelivery.slices.length === delivery.sourceSlices.length &&
    startInput.sliceDelivery.slices.every(slice => delivery.sourceSlices.includes(slice.id) &&
      report.source.slices.some(source => source.id === slice.id && source.sha === slice.sha)) &&
    (v2 ? startInput.engineVersion === 'v2' && startInput.target?.sha === (delivery.initialSha ?? delivery.sha) &&
      startInput.target.pr === null && startInput.target.branch === delivery.branch && token(startInput.target.reportId) :
      startInput.candidateSha === (delivery.initialSha ?? delivery.sha)) &&
    started?.childWorkflowExecutionStartedEventAttributes?.workflowType?.name === workflowType &&
    completed?.childWorkflowExecutionCompletedEventAttributes?.workflowType?.name === workflowType &&
    (!report.points || report.points.childStarts.some(point => point.workflowId === delivery.workflowId && String(point.eventId) === startedId)) &&
    matchingResult(payload(completed?.childWorkflowExecutionCompletedEventAttributes?.result), delivery),
    '发布父子 Run 的绑定或返回值不符');

  const {published, ci, approval, merge, completed: end} = delivery.points;
  const {rerun, verifiedRerun} = delivery.points;
  const ordered = [published, ci, approval, ...(v2 ? [rerun, verifiedRerun] : []), merge, end].map(Number);
  requireProof(ordered.every((value, position) => Number.isSafeInteger(value) && value > (ordered[position - 1] ?? 0)),
    '发布、CI、批准与合并事件顺序不符');
  const publication = activity(events, published);
  const verification = activity(events, ci);
  const receipt = activity(events, merge);
  const request = events.get(String(approval))?.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input;
  const approved = payload(request?.args);
  const result = payload(events.get(String(end))?.workflowExecutionCompletedEventAttributes?.result);
  requireProof(request?.name === 'approve' && approved?.repository === report.repository && approved.pr === delivery.pr &&
    approved.sha === delivery.sha && token(approved.decisionId) &&
    String(end) === id(history.events.at(-1)) && matchingResult(result, delivery) && matchingResult(child.result, delivery),
  '发布子 Run 的批准或终态不符');

  if (v2) {
    const update = history.events.find(event => String(event.workflowExecutionUpdateCompletedEventAttributes?.acceptedEventId) === String(approval))
      ?.workflowExecutionUpdateCompletedEventAttributes;
    const decision = payload(update?.outcome?.success);
    const readback = passedGate(events, start, published, 'publication-readback', delivery);
    const check = passedGate(events, start, ci, 'candidate-verification', delivery);
    const requested = passedGate(events, start, rerun, 'verification-rerun', delivery);
    const verified = passedGate(events, start, verifiedRerun, 'verified-rerun', delivery);
    const merged = passedGate(events, start, merge, 'merge-candidate', delivery);
    const baseline = check?.result.receipt;
    requireProof(decision?.status === 'accepted' && decision.pr === delivery.pr && decision.sha === delivery.sha &&
      readback?.result.receipt?.head === delivery.sha && readback.result.receipt.remoteHead === delivery.sha &&
      readback.result.receipt.pr === delivery.pr && baseline?.headSha === delivery.sha && baseline.pr === delivery.pr &&
      prNumber(baseline.runId) && prNumber(baseline.attempt) &&
      requested?.context.approval?.decisionId === approved.decisionId && requested.result.receipt?.runId === baseline.runId &&
      requested.result.receipt.expectedAttempt === baseline.attempt + 1 &&
      verified?.result.receipt?.runId === baseline.runId && verified.result.receipt.attempt === baseline.attempt + 1 &&
      verified.result.receipt.pr === delivery.pr && verified.result.receipt.headSha === delivery.sha &&
      merged?.context.approval?.decisionId === approved.decisionId && merged.result.receipt?.mergeSha === delivery.mergeSha,
    'v2 门禁缺少同一候选的发布回读、初验、获批重测或合并回执');
  } else requireProof(['publishCandidate', 'confirmCreatedPublication'].includes(publication.name) &&
    publication.input[0]?.workflowId === delivery.workflowId && publication.input[1] === delivery.sha &&
    publication.output?.pr === delivery.pr &&
    (publication.name === 'publishCandidate' && publication.output?.status === 'created' || publication.output?.head === delivery.sha) &&
    verification.name === 'inspectCandidate' && verification.input[0]?.workflowId === delivery.workflowId &&
    verification.input[1] === delivery.pr && verification.input[2] === delivery.sha &&
    verification.output?.status === 'passed' && verification.output.head === delivery.sha &&
    receipt.name === 'mergeCandidate' && receipt.input[0]?.workflowId === delivery.workflowId &&
    receipt.input[0]?.approval?.decisionId === approved.decisionId && receipt.input[1] === delivery.pr &&
    receipt.input[2] === delivery.sha && receipt.output?.mergeSha === delivery.mergeSha,
    '发布子 Run 的候选、检查、批准与合并回执不符');
  return {ordinal, workflowType, startedId, approved};
}

function passedGate(events, start, eventId, gateId, delivery) {
  const observed = activity(events, eventId);
  const gate = slicePrGateObservation(start, events.get(observed.scheduledEventId)?.activityTaskScheduledEventAttributes, observed.output);
  return gate?.context.gate.id === gateId && gate.context.target.pr === delivery.pr &&
    gate.context.target.sha === delivery.sha && gate.result.verdict === 'pass' ? gate : null;
}

export function slicePrTrace(history, observation, mode) {
  const {report, transport, cli, children} = observation ?? {};
  if (mode === 'split-repair') {
    requireProof(report?.mode === mode, '分开返修场景无有效报告');
    if (report.status === 'unsupported') return slicePrTrace(history, {...observation, report: {...report, mode:'split'}}, 'split');
    return splitRepairTrace(history, observation);
  }
  requireProof(report?.mode === mode && ['split', 'combined'].includes(mode) &&
    token(report.repository) && token(report.sourceWorkflowId) &&
    Array.isArray(cli) && Array.isArray(children) && Array.isArray(transport), '场景、源任务和报告不符');
  const missingSource = report.status === 'unsupported' && report.sourceRunId === null &&
    report.source?.status === 'unsupported' && !observation.collectionHistory?.events?.length;
  requireProof(missingSource || token(report.sourceRunId), '缺少原 S13 Run');
  const proof = missingSource ? null : sourceProof(observation);
  const slices = proof?.slices ?? [];
  const sourceRefs = proof ? ['collection-' + proof.eventId] : [];
  const initial = cli.find(entry => entry.step === 'publish');
  const source = {mode, repository: report.repository, sourceWorkflowId: report.sourceWorkflowId, sourceRunId: report.sourceRunId,
    ...(proof && {acceptedSliceASha: slices[0].sha, acceptedSliceBSha: slices[1].sha})};
  const cliRef = ref(cli, 'cli', initial);
  if (report.status === 'unsupported') {
    requireProof(initial && Number.isSafeInteger(initial.exitCode) && initial.exitCode > 0 &&
      !initial.workflowId && !history?.events?.length && !children.length &&
      !transport.some(row => ['push', 'create-pr', 'merge-pr'].includes(row.action)),
      '对照缺少真实 CLI 拒绝或存在 PR 写入');
    return {coverage: 'cli', phase: 'unsupported', steps: [
      step(cliRef, 'pattern', 'slice-pr-start', '从已收齐的切片发布 PR', 'unsupported',
        '对照版本的实际发布命令被拒绝，没有发起 PR 写入。', source,
        {exitCode: initial.exitCode, createPostCount: 0, mergeWriteCount: 0}, {sourceRefs}),
    ]};
  }

  const count = mode === 'split' ? 2 : 1;
  const deliveries = report.deliveries;
  requireProof(report.status === 'passed' && token(report.workflowId) && token(report.runId) &&
    report.points && Array.isArray(report.points.childStarts) && report.points.childStarts.length === count &&
    children.length === count && Array.isArray(deliveries) && deliveries.length === count &&
    new Set(deliveries.map(delivery => delivery.workflowId)).size === count &&
    new Set(deliveries.map(delivery => delivery.pr)).size === count &&
    new Set(deliveries.map(delivery => delivery.branch)).size === count && deliveries.every(delivery =>
      token(delivery.id) && token(delivery.workflowId) && token(delivery.runId) &&
      token(delivery.workspaceIdentity) && token(delivery.branch) && hasSha(delivery.sha) &&
      hasSha(delivery.mergeSha) && prNumber(delivery.pr) && delivery.points && Array.isArray(delivery.sourceSlices)),
    '发布父 Run 和实际子交付数量或标识不符');
  const parentEvents = eventMap(history);
  const start = parentEvents.get(String(report.points.started))?.workflowExecutionStartedEventAttributes;
  const end = parentEvents.get(String(report.points.ended));
  const args = payload(start?.input);
  const result = payload(end?.workflowExecutionCompletedEventAttributes?.result);
  requireProof(start === history.events[0]?.workflowExecutionStartedEventAttributes && start.workflowType?.name === 'slicePrDelivery' &&
    start.originalExecutionRunId === report.runId && args?.workflowId === report.workflowId &&
    args.sourceWorkflowId === report.sourceWorkflowId && args.sourceRunId === report.sourceRunId &&
    args.repository === report.repository && args.mode === mode &&
    end === history.events.at(-1) && result?.phase === 'merged' &&
    Array.isArray(result.deliveries) && result.deliveries.length === count &&
    deliveries.every(delivery => result.deliveries.some(row => row.id === delivery.id &&
      row.workflowId === delivery.workflowId && row.runId === delivery.runId &&
      row.sha === delivery.sha && matchingResult(row.result, delivery))),
    '发布父 Run 的源任务、模式或结果不符');
  const resumed = cli.find(entry => entry.step === 'restarted');
  const sameRun = initial?.workflowId === report.workflowId && initial.runId === report.runId &&
    resumed?.workflowId === report.workflowId && resumed.runId === report.runId;
  requireProof(sameRun && typeof initial.signal === 'string' && resumed.exitCode === 0, '发布 CLI 重启未接回原 Run');

  const steps = [step(String(report.points.started), 'pattern', 'slice-pr-start', '从已收齐的切片发布 PR', 'registered',
    mode === 'split' ? '按操作员指定的分开模式，为两个验收通过的切片分别运行独立交付。' :
      '按操作员指定的合成模式，把两个通过验收的候选交给同一整合工作树。',
    source, {workflowId: report.workflowId, runId: report.runId, deliveryCount: count}, {sourceRefs: [...sourceRefs, cliRef]})];
  if (mode === 'split') {
    requireProof(slices.every(slice => deliveries.some(delivery => delivery.sourceSlices.length === 1 &&
      delivery.sourceSlices[0] === slice.id && delivery.sha === slice.sha && delivery.branch === slice.branch &&
      delivery.workspaceIdentity === slice.workspaceIdentity)), '分开模式的 PR 未保持两个原候选');
  } else {
    const [delivery] = deliveries;
    const preparedId = String(report.points.prepared);
    const prepared = activity(parentEvents, preparedId);
    requireProof(prepared.name === 'prepareSliceIntegration' && prepared.output?.status === 'prepared' &&
      prepared.output.sha === delivery.sha && delivery.sourceSlices.length === 2 &&
      slices.every(slice => delivery.sourceSlices.includes(slice.id) && delivery.sha !== slice.sha &&
        delivery.workspaceIdentity !== slice.workspaceIdentity && delivery.branch !== slice.branch) &&
      report.integration?.sha === delivery.sha && report.integration.workspaceIdentity === delivery.workspaceIdentity &&
      Array.isArray(report.integration.containsSourceShas) &&
      slices.every(slice => report.integration.containsSourceShas.includes(slice.sha)),
      '合成模式缺少两份来源或新的整合候选');
    steps.push(step(preparedId, 'domain', 'slice-pr-integrated', '整合工作树生成候选', 'prepared',
      '整合 Activity 返回新的候选 SHA，后续 PR、检查和批准均绑定此提交。',
      {...source, workspaceIdentity: delivery.workspaceIdentity, branch: delivery.branch},
      {candidateSha: delivery.sha}, {relatedEventIds: [String(report.points.started)], sourceRefs: [...sourceRefs, prepared.scheduledEventId]}));
  }

  const writes = new Map(['push', 'create-pr', 'merge-pr'].map(action => [action, transport.filter(row => row.action === action)]));
  requireProof([...writes.values()].every(records => records.length === count), '实际推送、建 PR 或合并请求次数不符');
  const rejected = report.wrongApprovals;
  requireProof(Array.isArray(rejected) && rejected.length === 2 && rejected.every(row => {
    const delivery = deliveries.find(item => item.workflowId === row.workflowId);
    return delivery && row.accepted === false && prNumber(row.pr) && hasSha(row.sha) &&
      Number.isSafeInteger(row.exitCode) && row.exitCode > 0 && row.writeCountBefore === 0 && row.writeCountAfter === 0 &&
      (row.pr !== delivery.pr || row.sha !== delivery.sha);
  }), '缺少串线或原切片 SHA 批准被拒的证据');
  const rejection = rejected[0];
  const invalid = step('approval-1', 'domain', 'slice-pr-invalid-approval', '拒绝与交付候选不符的批准', 'rejected',
    '试验向发布子 Run 提交错误的 PR 或候选 SHA。批准被拒，传输账本没有新增合并请求。',
    {workflowId: rejection.workflowId, pr: rejection.pr, approvalSha: rejection.sha}, {mergeWriteCount: 0},
    {sourceRefs: ['approval-2']});
  let lastChildStart;
  for (const [index, delivery] of deliveries.entries()) {
    const proof = childProof(parentEvents, report, children, delivery, index);
    const eventRef = eventId => 'child-' + proof.ordinal + '-' + eventId;
    const writeRef = action => {
      const record = writes.get(action).find(row => row.branch === delivery.branch && row.sha === delivery.sha &&
        (action === 'push' || row.pr === delivery.pr));
      requireProof(record, action + ' 传输未绑定实际 PR 或 SHA');
      return ref(transport, 'transport', record);
    };
    const details = {workflowId: delivery.workflowId, runId: delivery.runId, branch: delivery.branch,
      workspaceIdentity: delivery.workspaceIdentity, pr: delivery.pr, candidateSha: delivery.sha};
    const ship = mode === 'split' ? '切片 ' + delivery.sourceSlices[0] : '整合候选';
    const {published, ci, approval, rerun, verifiedRerun, merge, completed} = delivery.points;
    lastChildStart ??= proof.startedId;
    steps.push(
      step(proof.startedId, 'engine', 'slice-pr-child-start', ship + ' 启动交付子任务', 'registered',
        '父任务启动单 PR 交付子 Run，可回读子 Run 的启动绑定。', {...details, sourceSlices: delivery.sourceSlices},
        {deliveryCount: count, workflowType: proof.workflowType}, {sourceRefs: [eventRef(1)]}),
      step(eventRef(published), 'pattern', 'slice-pr-published', ship + ' 发布 PR #' + delivery.pr, 'published',
        '已记录实际模拟创建请求，可核对推送、PR 和完整候选 SHA。', details,
        {pushCount: 1, createPostCount: 1}, {relatedEventIds: [proof.startedId], sourceRefs: [writeRef('push'), writeRef('create-pr')]}),
      step(eventRef(ci), 'domain', 'slice-pr-checked', ship + ' 通过 CI', 'ci-passed',
        '单 PR 流程确认这次检查覆盖同一个 PR 编号和完整候选 SHA。', details, {ciStatus: 'passed'},
        {relatedEventIds: [eventRef(published)]}),
      ...(index === 0 ? [invalid] : []),
      step(eventRef(approval), 'domain', 'slice-pr-approved', ship + ' 接受指定 SHA 的批准', 'accepted',
        '原交付子 Run 接受与仓库、PR、候选 SHA 都一致的决定。', details,
        {approvalSha: delivery.sha, decisionId: proof.approved.decisionId}, {relatedEventIds: [eventRef(ci)]}),
      step(eventRef(merge), 'pattern', 'slice-pr-merged', ship + ' 回读合并结果', 'merged',
        '模拟 GitHub 传输收到一笔精确 SHA 的合并请求，子任务读取合并回执。', details,
        {mergeSha: delivery.mergeSha, mergeWriteCount: 1}, {relatedEventIds: [eventRef(approval)],
          sourceRefs: [writeRef('merge-pr'), eventRef(completed), ...(rerun && verifiedRerun ? [eventRef(rerun), eventRef(verifiedRerun)] : [])]}),
    );
  }
  steps.push(step(String(report.points.ended), 'engine', 'slice-pr-completed', '发布父任务收齐合并回执', 'merged',
    '发布进程重启后仍沿原发布 Run 推进，父任务在子 Run 全部返回后完成。',
    {mode, runId: report.runId, workflowId: report.workflowId, deliveryCount: count},
    {phase: result.phase, sameRun, pushCount: count, createPostCount: count, mergeWriteCount: count},
    {relatedEventIds: [lastChildStart, ...deliveries.map((delivery, index) => 'child-' + (index + 1) + '-' + delivery.points.merge)],
      sourceRefs: [cliRef, ref(cli, 'cli', resumed)]}));
  return {coverage: 'history', phase: 'merged', steps: mode === 'combined' ? compareCombinedHashes(steps, deliveries[0]) : steps};
}

function splitRepairTrace(history, observation) {
  const {report, transport, cli, children} = observation;
  const fixed = report.status === 'passed';
  const {slices} = sourceProof(observation);
  const parent = eventMap(history);
  const started = history.events[0];
  const ended = history.events.at(-1);
  const start = started.workflowExecutionStartedEventAttributes;
  const finish = payload(ended.workflowExecutionCompletedEventAttributes?.result);
  requireProof(start?.originalExecutionRunId === report.runId && payload(start.input)?.mode === 'split' &&
    payload(start.input)?.sourceRunId === report.sourceRunId && finish?.phase === (fixed ? 'merged' : 'needs-attention'),
    '分开返修的发布父 Run 不符');
  const [a, b] = report.deliveries ?? [];
  requireProof(children?.length === 2 && a?.id === 'A' && b?.id === 'B', '缺少并行交付证据');
  const runs = [a, b].map(delivery => {
    const run = children.find(row => row.workflowId === delivery.workflowId && row.runId === delivery.runId);
    const events = eventMap(run?.history);
    const startChild = run.history.events[0]?.workflowExecutionStartedEventAttributes;
    const workflowType = startChild?.workflowType?.name;
    const outcome = payload(run.history.events.at(-1).workflowExecutionCompletedEventAttributes?.result);
    const receipt = [...parent.values()].find(event => {
      const child = event.childWorkflowExecutionCompletedEventAttributes;
      return child?.workflowType?.name === workflowType && child.workflowExecution?.workflowId === delivery.workflowId &&
        child.workflowExecution.runId === delivery.runId && payload(child.result)?.phase === outcome?.phase;
    });
    requireProof(receipt && ['autoSinglePr', 'deliveryCoreV2'].includes(workflowType) &&
      startChild.originalExecutionRunId === delivery.runId &&
      startChild.parentWorkflowExecution?.workflowId === report.workflowId && startChild.parentWorkflowExecution.runId === report.runId &&
      outcome?.phase === delivery.phase && outcome.pr === delivery.pr && outcome.sha === delivery.sha &&
      slices.some(slice => slice.id === delivery.id && slice.sha === delivery.initialSha && slice.branch === delivery.branch),
      '分开返修子 Run、原切片或 PR 不符');
    return {events, startChild, workflowType, receipt: id(receipt)};
  });
  const v2 = runs[1].workflowType === 'deliveryCoreV2';
  requireProof(runs[0].workflowType === runs[1].workflowType, '分开返修子 Run 的交付引擎不同');
  const locate = ({events}, name, matches) => [...events.keys()].find(key => {
    const observed = activity(events, key);
    return observed.name === name && matches(observed);
  });
  const gateFor = (run, key) => {
    const observed = activity(run.events, key);
    const schedule = run.events.get(observed.scheduledEventId)?.activityTaskScheduledEventAttributes;
    return slicePrGateObservation(run.startChild, schedule, observed.output);
  };
  const locateGate = (run, name, matches) => [...run.events.keys()].find(key => {
    const observed = gateFor(run, key);
    return observed?.context.gate.id === name && matches(observed);
  });
  const bDetails = {workflowId:b.workflowId, runId:b.runId, pr:b.pr, candidateSha:b.initialSha};
  const bEvent = key => 'child-2-' + key;
  const aEvent = key => 'child-1-' + key;
  const failed = v2 ? locateGate(runs[1], 'candidate-verification', ({context, result}) =>
    context.target.pr === b.pr && context.target.sha === b.initialSha && result.verdict === 'reject-to-author') :
    locate(runs[1], 'inspectCandidate', row => row.input[1] === b.pr &&
    row.input[2] === b.initialSha && row.output?.status === 'failed' && row.output.head === b.initialSha);
  requireProof(failed && a.phase === 'merged', '缺少 B 初始 CI 失败或 A 的合并回执');
  const failedCheck = activity(runs[1].events, failed).output;
  const checkUrl = v2 ? failedCheck.receipt?.checkUrl : failedCheck.checkUrl;
  const transportWrites = action => transport.filter(row => row.ok && row.action === action);
  requireProof(transportWrites('push').length === (fixed ? 3 : 2) &&
    transportWrites('create-pr').length === 2 && transportWrites('merge-pr').length === (fixed ? 2 : 1) &&
    transportWrites('merge-pr').some(row => row.pr === a.pr && row.requestedSha === a.sha && row.mergeSha === a.mergeSha),
    '分开返修的 Git 与 GitHub 写入证据不符');
  const steps = [
    step(id(started), 'pattern', 'split-repair-start', '发布两个切片 PR', 'registered', '以分开方式发布原收集 Run 的两个候选。',
      {sourceRunId:report.sourceRunId}, {runId:report.runId, workflowType:runs[1].workflowType}),
    step(bEvent(failed), 'domain', 'split-repair-ci-failed', 'B 的初始候选未通过 CI', 'failed', '同一个 PR 和完整 SHA 的检查返回失败。',
      bDetails, {checkUrl}),
  ];
  if (!fixed) {
    requireProof(report.status === 'repair-blocked' && b.phase === 'repair-budget-exhausted' && report.feedbackSends === 0,
      '基准未记录实际的返修预算终态');
    steps.push(step(runs[1].receipt, 'engine', 'split-repair-feedback', 'B 的返修预算已用尽', 'repair-budget-exhausted',
      'B 的子 Run 结束。A 独立合并，父 Run 将 B 留给人工处理。', bDetails, {feedbackSends:0}));
    return {coverage:'history', phase:finish.phase, steps};
  }
  const {repair} = report;
  if (v2) {
    for (const [index, delivery] of [a, b].entries()) {
      childProof(parent, {...report, mode:'split'}, children, {...delivery, sourceSlices:[delivery.id]}, index);
    }
  }
  const feedback = v2 ? locateGate(runs[1], 'author-feedback', ({context, result}) => context.target.sha === b.initialSha &&
    context.target.pr === b.pr && context.feedback?.verdict === 'reject-to-author' &&
    context.feedback.receipt?.checkUrl === checkUrl && payload(runs[1].startChild.input)?.sessionId === repair?.feedback.sessionId &&
    result.verdict === 'pass' && result.receipt?.messageId === repair?.feedback.messageId) :
    locate(runs[1], 'sendFeedback', row => row.input[1]?.sha === b.initialSha &&
    row.input[1]?.pr === b.pr && row.input[1]?.checkUrl === checkUrl && row.input[0]?.sessionId === repair?.feedback.sessionId &&
    row.output?.messageId === repair?.feedback.messageId);
  const resumed = cli.find(entry => entry.step === 'restarted');
  const resumedApproval = cli.find(entry => entry.step === 'restarted-after-repair');
  const [sent] = transportWrites('feedback-send');
  const scopeRejected = [...runs[1].events.values()].find(event =>
    event.activityTaskFailedEventAttributes?.failure?.message?.includes('超出受信任 allowlist'));
  const refusal = cli.find(entry => entry.step === 'split-repair-B-old' && entry.exitCode > 0);
  const aMerge = activity(runs[0].events, a.points?.merge);
  const bPublish = activity(runs[1].events, b.points?.published);
  const bCheck = activity(runs[1].events, b.points?.ci);
  const bMerge = activity(runs[1].events, b.points?.merge);
  const mergeOf = row => v2 ? row.output?.receipt?.mergeSha : row.output?.mergeSha;
  const repairsOriginalPr = v2 ? locateGate(runs[1], 'publish-candidate', ({context, result}) =>
    context.target.sha === b.sha && context.target.pr === b.pr && context.previousPublication?.pr === b.pr &&
    context.previousPublication.sha === b.initialSha && result.verdict === 'pass' &&
    result.receipt?.pr === b.pr && result.receipt.head === b.sha) :
    bPublish.name === 'publishCandidate' && bPublish.input[2]?.pr === b.pr && bPublish.input[2]?.previousSha === b.initialSha &&
    bPublish.output?.pr === b.pr && bPublish.output.head === b.sha;
  const selected = v2 && locate(runs[1], 'watchDeliveryTarget', row => row.input[1]?.sha === b.initialSha &&
    row.input[1]?.pr === b.pr && row.output?.sha === b.sha && row.output.pr === b.pr && token(row.output.reportId));
  const checkPassed = v2 ? bCheck.output?.verdict === 'pass' && bCheck.output.receipt?.headSha === b.sha :
    bCheck.output?.head === b.sha && bCheck.output.status === 'passed';
  const approved = payload(runs[1].events.get(String(b.points?.approval))?.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.args);
  requireProof(feedback && report.feedbackSends === 1 && transportWrites('feedback-send').length === 1 &&
    sent.sessionId === repair.feedback.sessionId && sent.messageId === repair.feedback.messageId &&
    sent.sliceId === b.id && scopeRejected && mergeOf(aMerge) === a.mergeSha &&
    resumed?.runId === report.runId && resumed.workflowId === report.workflowId && resumed.signal === 'SIGKILL' &&
    resumedApproval?.runId === report.runId && resumedApproval.workflowId === report.workflowId && resumedApproval.exitCode === 0 &&
    repair.restart.sameRun && repair.restart.feedbackSends === 1 && repair.restart.push === 2 && repair.restart.post === 2 && repair.restart.put === 1 &&
    refusal && b.phase === 'merged' && repair.fixedSha === b.sha && b.sha !== b.initialSha &&
    repairsOriginalPr && (!v2 || (selected && Number(selected) > Number(feedback) && Number(selected) < Number(repairsOriginalPr))) &&
    checkPassed &&
    approved?.pr === b.pr && approved.sha === b.sha && approved.repository === report.repository &&
    mergeOf(bMerge) === b.mergeSha && transportWrites('merge-pr').some(row => row.pr === b.pr && row.requestedSha === b.sha),
    '原切片反馈、重启、修复、CI 或批准证据不符');
  steps.push(
    step(bEvent(feedback), 'pattern', 'split-repair-feedback', '反馈送达 B 的原会话', 'sent',
      '反馈绑定失败 SHA、原 PR 和 CI 链接。传输账本只记录一次发送。', bDetails, {checkUrl, feedbackSends:1},
      {sourceRefs:[ref(transport, 'transport', sent)]}),
    step(aEvent(a.points.merge), 'domain', 'split-repair-sibling-merged', 'A 独立合并', 'merged',
      'A 走自己的 CI、批准和合并。B 的子 Run 继续等待修复。', {pr:a.pr, candidateSha:a.sha}, {mergeSha:a.mergeSha}),
    step(bEvent(id(scopeRejected)), 'domain', 'split-repair-scope', '拒绝越过 B 路径的修复', 'rejected',
      '该回报包含 A 的文件。Git 远端仍保留 B 的原候选。', {pr:b.pr, candidateSha:repair.outOfScope}, {accepted:false}),
    step(ref(cli, 'cli', resumed), 'engine', 'split-repair-resumed', '重启后继续等待 B', 'resumed',
      '原父子 Run 接续。重启没有增加推送、建 PR、合并或反馈发送。', bDetails, repair.restart),
    step(bEvent(b.points.published), 'domain', 'split-repair-updated', '修复 SHA 更新 B 的原 PR', 'published',
      '对照当前目标分支检查原切片允许路径，保留失败 SHA 为祖先。', bDetails, {candidateSha:b.sha}),
    step(bEvent(b.points.ci), 'domain', 'split-repair-checked', 'B 的修复通过 CI', 'ci-passed',
      '重新核对原 PR 上的新候选。旧 SHA 的批准请求被拒绝。', {pr:b.pr, candidateSha:b.sha}, {checkUrl:bCheck.output.checkUrl},
      {sourceRefs:[ref(cli, 'cli', resumedApproval), ref(cli, 'cli', refusal)]}),
    step(bEvent(b.points.approval), 'domain', 'split-repair-approved', '仅接受 B 的新 SHA 批准', 'accepted',
      '同一个 PR 以修复后的完整 SHA 重新取得批准。', {pr:b.pr, candidateSha:b.sha}, {decisionId:approved.decisionId}),
    step(bEvent(b.points.merge), 'pattern', 'split-repair-merged', '回读 B 的合并回执', 'merged',
      '实际模拟合并请求使用 B 修复后的完整 SHA。', {pr:b.pr, candidateSha:b.sha}, {mergeSha:b.mergeSha}),
    step(id(ended), 'engine', 'split-repair-completed', '发布父 Run 收齐两份回执', 'merged',
      '父 Run 在两个子 Run 都返回合并回执后结束。', {runId:report.runId}, {phase:finish.phase},
      {sourceRefs:[runs[0].receipt, runs[1].receipt]}),
  );
  return {coverage:'history', phase:finish.phase, steps};
}

export function slicePrSourceEvent(observation, key) {
  const matched = childEventKey.exec(key);
  if (matched) {
    const [, index, eventId] = matched;
    const delivery = observation?.report?.deliveries?.[Number(index) - 1];
    const child = observation?.children?.find(row => row.workflowId === delivery?.workflowId && row.runId === delivery?.runId);
    return child?.history?.events?.find(event => id(event) === eventId);
  }
  const source = sourceEventKey.exec(key);
  return source && observation?.collectionHistory?.events?.find(event => id(event) === source[1]);
}

export function slicePrExternalEvidence(observation, key) {
  const matched = externalKey.exec(key);
  if (!matched) return null;
  const [, source, ordinal] = matched;
  const row = (source === 'approval' ? observation?.report?.wrongApprovals : observation?.[source])?.[Number(ordinal) - 1];
  if (!row) return null;
  const keys = source === 'cli' ? ['step', 'worker', 'workflowId', 'runId', 'signal']
    : source === 'approval' ? ['workflowId', 'decisionId']
    : row.action === 'feedback-send' ? ['action', 'sliceId', 'sessionId', 'messageId'] : ['action', 'method', 'branch'];
  const fields = Object.fromEntries(Object.entries(pick(row, keys)).filter(([, value]) => token(value)));
  if (Number.isSafeInteger(row.exitCode)) fields.exitCode = row.exitCode;
  if (prNumber(row.pr)) fields.pr = row.pr;
  if (hasSha(row.sha)) fields.sha = row.sha;
  if (source === 'approval') {
    if (typeof row.accepted === 'boolean') fields.accepted = row.accepted;
    for (const field of ['writeCountBefore', 'writeCountAfter'])
      if (Number.isSafeInteger(row[field]) && row[field] >= 0) fields[field] = row[field];
  }
  return {source, ordinal: Number(ordinal), ...fields};
}
