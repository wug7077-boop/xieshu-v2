export const DELIVERY_CORE = 'deliveryCoreV2';

const SHA = /^[a-f0-9]{40}$/;
const KEY = /^delivery-gate:[a-f0-9]{64}$/;
const REPORT = /^[\w.:-]{1,128}$/;
const verdicts = new Set(['pass', 'wait', 'reject-to-author', 'block-for-human', 'reconcile-required', 'read-unavailable']);
const definitions = {
  'candidate-base': ['candidate-scope', '核对候选范围'],
  'review-dispatch': ['review-dispatch', '派发独立审查'],
  'candidate-review': ['candidate-review', '核对候选审查'],
  'push-initial-candidate': ['initial-push', '首次推送候选'],
  'publish-candidate': ['candidate-publish', '发布候选'],
  'publication-readback': ['created-publication-confirmation', '核对 PR 和远端分支'],
  'candidate-verification': ['ci-check', '核对当前候选 CI'],
  'merge-review': ['merge-review', '核对合并前审查'],
  'verification-rerun': ['verification-rerun', '请求合并前重测'],
  'verified-rerun': ['verified-rerun', '核对合并前重测'],
  'merge-candidate': ['merge', '合并已批准候选'],
  'author-feedback': ['feedback-delivery', '反馈给原作者'],
};
const readActivities = new Set(['evaluateGate', 'watchGate']);
const effectActivities = new Set(['dispatchGateOnce', 'reconcileGateByOriginalKey']);
const prNumber = pr => Number.isSafeInteger(pr) && pr > 0;
const safeSha = value => SHA.test(value ?? '') ? value : undefined;
const id = event => String(event.eventId);
const fields = value => Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined));

export function corePayload(container, index = 0) {
  const item = container?.payloads?.[index];
  if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof item.data !== 'string') return undefined;
  try { return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8')); }
  catch { return undefined; }
}

export function coreCompletions(events) {
  const byId = new Map(events.map(event => [id(event), event]));
  return events.flatMap(event => {
    const complete = event.activityTaskCompletedEventAttributes;
    const schedule = byId.get(String(complete?.scheduledEventId));
    const attrs = schedule?.activityTaskScheduledEventAttributes;
    return attrs ? [{event, schedule, name: attrs.activityType?.name,
      input: corePayload(attrs.input), result: corePayload(complete.result)}] : [];
  });
}

function row(event, stage, title, layer, outcome, input, output, decision, related = []) {
  return {eventId: id(event), stage, title, layer, outcome, input, output, decision,
    relatedEventIds: related.map(id), technical: false, evidence: 'history'};
}

export function deliveryCoreActivityRow(start, schedule, event) {
  if (start?.workflowType?.name !== DELIVERY_CORE) return null;
  const request = corePayload(start.input);
  if (request?.engineVersion !== 'v2' || request.sliceDelivery) return null;
  const scheduled = schedule?.activityTaskScheduledEventAttributes;
  const activity = scheduled?.activityType?.name;
  const context = corePayload(scheduled?.input);
  const result = corePayload(event.activityTaskCompletedEventAttributes?.result);
  if (activity === 'watchDeliveryTarget' && result?.repository === request.repository && safeSha(result.sha) && REPORT.test(result.reportId ?? '')) {
    return row(event, 'candidate-read', '读取原会话候选', 'pattern', 'observed',
      {previousSha: safeSha(corePayload(scheduled.input, 1)?.sha)},
      {candidateSha: result.sha, reportId: result.reportId},
      '原 Run 从绑定的工作树和会话样本读取候选。', [schedule]);
  }
  if (activity === 'publishTransitionEvent' && context?.kind === 'delivery.approved' && context.epoch === start.originalExecutionRunId &&
      context.sequence === result?.sequence && context.payload?.state?.phase === 'rechecking-for-merge') {
    const {pr, sha} = context.payload.state;
    return row(event, 'approval', '记录候选批准', 'engine', 'approved', {},
      {pr: prNumber(pr) ? pr : undefined, candidateSha: safeSha(sha)}, '原 Run 持久化批准并进入合并前重测。', [schedule]);
  }
  const gate = context?.gate;
  const manifest = request.gateManifest;
  if (!Object.hasOwn(definitions, gate?.id) || !Array.isArray(manifest?.entries)) return null;
  const pin = manifest.entries.find(entry => entry?.id === gate.id);
  const readonly = pin?.kind === 'readonly';
  const target = context.target;
  if (!pin || !Object.keys(pin).every(key => pin[key] === gate[key]) || context.stage !== pin.timing ||
      context.manifestDigest !== manifest.manifestDigest || context.instanceId !== start.originalExecutionRunId ||
      !Number.isSafeInteger(context.round) || context.round < 1 || target?.repository !== request.repository ||
      !safeSha(target?.sha) || !safeSha(target?.baseSha) || !(target.pr === null || prNumber(target.pr)) ||
      !(readonly ? readActivities : effectActivities).has(activity) || !verdicts.has(result?.verdict)) return null;
  const operationKey = readonly ? undefined : corePayload(scheduled.input, 1);
  if (!readonly && (!KEY.test(operationKey ?? '') || result.operationKey !== operationKey)) return null;
  if (readonly && ['pass', 'wait', 'reject-to-author', 'block-for-human'].includes(result.verdict) &&
      (!result.evidenceId || !['repository', 'pr', 'branch', 'sha', 'baseSha', 'policyDigest'].every(key => result[key] === target[key]))) return null;

  const [stage, title] = definitions[gate.id];
  const recovery = activity === 'reconcileGateByOriginalKey';
  const receipt = result.receipt;
  return {...row(event, stage + (recovery ? '-reconciliation' : ''), recovery ? '沿原键只读核对 · ' + title : title,
    readonly ? 'domain' : 'pattern', result.verdict,
    fields({candidateSha: target.sha, baseSha: target.baseSha, pr: target.pr, attempt: context.round, operationKey}),
    fields({verdict: result.verdict, status: ['passed', 'failed', 'pending', 'confirmed'].includes(receipt?.status) ? receipt.status : undefined,
      pr: prNumber(receipt?.pr) ? receipt.pr : undefined, head: safeSha(receipt?.head), remoteHead: safeSha(receipt?.remoteHead),
      mergeSha: safeSha(receipt?.mergeSha), testedSha: safeSha(receipt?.testedSha),
      attempt: Number.isSafeInteger(receipt?.attempt) ? receipt.attempt : undefined,
      expectedAttempt: Number.isSafeInteger(receipt?.expectedAttempt) ? receipt.expectedAttempt : undefined}),
    recovery ? '使用原意图的操作键查证外部结果。' : readonly ? '按固定清单核对本轮候选与观测证据。' : '分离式门禁执行器按意图账本派发一次。',
    [schedule]), iteration: context.round};
}

function requireProof(ok, reason) {
  if (!ok) throw new Error('V2 单 PR 试验证据不符：' + reason);
}

export function deliveryCoreRows(history, state, observation, scenario) {
  const events = history?.events ?? [];
  const startEvent = events[0];
  const start = startEvent?.workflowExecutionStartedEventAttributes;
  const request = corePayload(start?.input);
  requireProof(start?.workflowType?.name === DELIVERY_CORE && request?.engineVersion === 'v2' &&
    request.workflowId === scenario && !request.sliceDelivery && state?.engineVersion === 'v2' &&
    !events.some(event => event.startChildWorkflowExecutionInitiatedEventAttributes), '独立单 PR Run');
  const completions = coreCompletions(events);
  const rows = [row(startEvent, 'workflow-started', '启动 V2 单 PR 交付', 'engine', 'registered',
    {workflowType: DELIVERY_CORE}, {}, 'Temporal 按固定清单启动单个交付 Run。')];
  for (const {schedule, event} of completions) {
    const activity = deliveryCoreActivityRow(start, schedule, event);
    if (activity) rows.push(activity);
  }
  const {intents, transport, feedback} = observation ?? {};
  requireProof(Array.isArray(intents) && Array.isArray(transport?.github) && Array.isArray(transport?.git) && Array.isArray(feedback), 'SQLite 意图与替身传输账本');
  const terminal = events.at(-1);
  const writes = action => transport.github.filter(call => call.action === action);
  const pushes = transport.git.filter(call => call.args?.[0] === 'push');
  const gate = (stage, outcome) => rows.find(value => value.stage === stage && value.outcome === outcome);
  const blocked = scenario === 'publish-ambiguous';
  const repair = scenario === 'publish-repair' || scenario === 'publish-repair-readback';
  requireProof(pushes.length === (blocked ? 0 : repair ? 2 : 1) &&
    ['create-pr', 'rerun-check', 'merge-pr'].every(action => writes(action).length === (blocked ? 0 : 1)), '外部写入次数');
  if (blocked) {
    requireProof(state.phase === 'publishing' && state.verdict === 'block-for-human' && state.pr === null &&
      gate('candidate-scope', 'block-for-human') && intents.length === 0, '越界候选在创建意图之前被拦截');
    return rows;
  }
  const merge = writes('merge-pr')[0];
  const result = corePayload(terminal.workflowExecutionCompletedEventAttributes?.result);
  const rerun = gate('verified-rerun', 'pass');
  const approvals = events.filter(event => event.workflowExecutionUpdateCompletedEventAttributes?.outcome?.success);
  const approved = approvals.some(event => {
    const complete = event.workflowExecutionUpdateCompletedEventAttributes;
    const accepted = events.find(value => id(value) === String(complete.acceptedEventId));
    const input = accepted?.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input;
    const decision = corePayload(input?.args);
    return input?.name === 'approve' && decision?.repository === request.repository && decision?.sha === state.sha &&
      decision?.pr === state.pr && REPORT.test(decision?.decisionId ?? '') && corePayload(complete.outcome.success)?.status === 'accepted';
  });
  requireProof(state.phase === 'merged' && result?.phase === state.phase && state.sha === result.target?.sha &&
    safeSha(state.mergeSha) && state.mergeSha === merge.mergeSha && result.mergeSha === state.mergeSha &&
    merge.pr === state.pr && merge.requestedSha === state.sha && approved && gate('approval', 'approved') &&
    rerun?.output.attempt === 2 && rerun.input.candidateSha === state.sha, '原批准、重测与合并回执');
  for (const intent of intents) {
    const matching = rows.filter(value => value.input.operationKey === intent.operationKey);
    requireProof(intent.instanceId === start.originalExecutionRunId && intent.state === 'confirmed' &&
      matching.filter(value => !value.stage.endsWith('-reconciliation')).length === 1 &&
      matching.some(value => value.outcome === 'pass' && value.input.candidateSha === intent.targetSha), '同键只派发一次');
    const lost = matching.find(value => value.outcome === 'reconcile-required');
    const recovered = matching.find(value => value.stage.endsWith('-reconciliation') && value.outcome === 'pass');
    if (lost && recovered) recovered.relatedEventIds.push(lost.eventId);
  }
  if (repair) {
    const rejected = gate('ci-check', 'reject-to-author');
    const sent = gate('feedback-delivery', 'pass');
    requireProof(rejected && sent && feedback.length === 1 && feedback[0].key === sent.input.operationKey &&
      feedback[0].sha === rejected.input.candidateSha && feedback[0].pr === state.pr &&
      gate('candidate-publish', 'pass')?.input.candidateSha !== state.sha &&
      intents.some(intent => intent.gateId === 'publish-candidate' && intent.targetSha === state.sha && intent.receipt?.pr === state.pr),
    '失败 CI 反馈和原 PR 返修');
  }
  const recoveryStage = {
    'publish-repair-readback': 'candidate-publish', 'create-pr-receipt-lost': 'candidate-publish',
    'initial-push-receipt-lost': 'initial-push', 'merge-receipt-lost': 'merge',
  }[scenario];
  if (recoveryStage) {
    const lost = gate(recoveryStage, 'reconcile-required');
    const recovered = gate(recoveryStage + '-reconciliation', 'pass');
    const replayed = events.some(event => event.workflowTaskCompletedEventAttributes?.identity === 'fixture-' + scenario + '-resumed');
    requireProof(lost && recovered && lost.input.operationKey === recovered.input.operationKey && replayed, '重启后沿原键回读');
  }
  if (scenario === 'known-pr-readback-unavailable') {
    const unavailable = gate('created-publication-confirmation', 'read-unavailable');
    const confirmed = gate('created-publication-confirmation', 'pass');
    requireProof(unavailable?.input.pr === state.pr && confirmed?.input.pr === state.pr &&
      Number(unavailable.eventId) < Number(confirmed.eventId), '按已知 PR 编号恢复回读');
  }
  if (scenario === 'approved-ci-pending') {
    const pending = gate('verified-rerun', 'wait');
    requireProof(pending?.output.status === 'pending' && Number(pending.eventId) < Number(rerun.eventId) &&
      completions.some(({name, input}) => name === 'publishTransitionEvent' && input?.payload?.state?.phase === 'rechecking-for-merge' &&
        input.payload.state.gateId === 'verified-rerun' && input.payload.state.verdict === 'wait'), '获批后保持在重测阶段');
  }
  if (scenario === 'publish-duplicate') {
    const samples = rows.filter(value => value.stage === 'candidate-read' && value.output.candidateSha === state.sha);
    const published = gate('candidate-publish', 'pass');
    requireProof(samples.length === 2 && samples[0].output.reportId !== samples[1].output.reportId &&
      Number(published.eventId) < Number(samples[1].eventId) && intents.filter(intent => intent.gateId === 'publish-candidate').length === 1,
    '相同 SHA 的后续报告复用原发布意图');
    Object.assign(samples[1], {stage: 'duplicate-candidate-read', title: '回读重复候选报告', outcome: 'deduplicated',
      decision: '新报告仍指向原 SHA，原发布意图和 PR 保持绑定。', relatedEventIds: [...samples[1].relatedEventIds, published.eventId]});
  }
  rows.push(row(terminal, 'workflow-completed', '交付合并完成', 'engine', 'merged', {},
    {pr: state.pr, candidateSha: state.sha, mergeSha: state.mergeSha}, 'Workflow 以确认的合并 SHA 收口。'));
  return rows;
}
