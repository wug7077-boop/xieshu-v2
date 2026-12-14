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

/** Read a gate outcome only when its Activity, target and implementation match an ordinary deliveryCoreV2 start. */
export function ordinaryDeliveryGateObservation(start, schedule, result) {
  if (start?.workflowType?.name !== DELIVERY_CORE) return null;
  const request = corePayload(start.input);
  if (request?.engineVersion !== 'v2' || request.sliceDelivery) return null;
  const activity = schedule?.activityType?.name;
  const context = corePayload(schedule?.input);
  const gate = context?.gate;
  const manifest = request.gateManifest;
  if (!Object.hasOwn(definitions, gate?.id) || !Array.isArray(manifest?.entries)) return null;
  const pin = manifest.entries.find(entry => entry?.id === gate.id);
  const readonly = pin?.kind === 'readonly';
  const target = context.target;
  const expectedPolicyDigest = request.pathPolicyDigest ?? request.profileDigest;
  if (!pin || !Object.keys(pin).every(key => pin[key] === gate[key]) || context.stage !== pin.timing ||
      context.manifestDigest !== manifest.manifestDigest || context.instanceId !== start.originalExecutionRunId ||
      !Number.isSafeInteger(context.round) || context.round < 1 || target?.repository !== request.repository ||
      !safeSha(target?.sha) || !safeSha(target?.baseSha) || !(target.pr === null || prNumber(target.pr)) ||
      typeof target.branch !== 'string' || !target.branch.length ||
      (expectedPolicyDigest && target.policyDigest !== expectedPolicyDigest) ||
      !(readonly ? readActivities : effectActivities).has(activity) || !verdicts.has(result?.verdict)) return null;
  const operationKey = readonly ? undefined : corePayload(schedule.input, 1);
  if (!readonly && (!KEY.test(operationKey ?? '') || result.operationKey !== operationKey)) return null;
  if (readonly && ['pass', 'wait', 'reject-to-author', 'block-for-human'].includes(result.verdict) &&
      (!result.evidenceId || !['repository', 'pr', 'branch', 'sha', 'baseSha', 'policyDigest'].every(key => result[key] === target[key]))) return null;
  return {context, result};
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
  if (activity === 'publishTransitionEvent' && context?.epoch === start.originalExecutionRunId &&
      context.stream === request.workflowId && Number.isSafeInteger(context.sequence) && context.sequence > 0 &&
      context.sequence === result?.sequence && context.sequence === context.payload?.state?.publishedSequence) {
    const {phase, pr, sha, verdict, reason, reviewCircuitBreaker} = context.payload.state;
    if (context.kind === 'delivery.approved' && phase === 'rechecking-for-merge') {
      return row(event, 'approval', '记录候选批准', 'engine', 'approved', {},
        {pr: prNumber(pr) ? pr : undefined, candidateSha: safeSha(sha)}, '原 Run 持久化批准并进入合并前重测。', [schedule]);
    }
    if (context.kind === 'delivery.review-circuit-broken' && phase === 'awaiting-review-risk-decision') {
      return row(event, 'review-circuit-breaker', '发布前审查停损熔断', 'engine', 'block-for-human', {},
        fields({
          phase,
          verdict: verdicts.has(verdict) ? verdict : undefined,
          reason: reason === 'review-round-limit-reached' ? reason : undefined,
          candidateSha: safeSha(sha),
          roundCount: Number.isSafeInteger(reviewCircuitBreaker?.roundCount) ? reviewCircuitBreaker.roundCount : undefined,
          maxRounds: Number.isSafeInteger(reviewCircuitBreaker?.maxRounds) ? reviewCircuitBreaker.maxRounds : undefined,
          totalFindings: Number.isSafeInteger(reviewCircuitBreaker?.totalFindings) ? reviewCircuitBreaker.totalFindings : undefined,
        }),
        '发布前独立审查打回已达上限，原 Run 暂停自动返修并转人工裁决。', [schedule]);
    }
    if (context.kind === 'delivery.review-risk-accepted' && phase === 'publishing') {
      return row(event, 'review-risk-acceptance', '记录审查风险接受放行', 'engine', 'accepted', {},
        fields({
          phase,
          candidateSha: safeSha(sha),
          decisionId: typeof reviewCircuitBreaker?.acceptedDecision?.decisionId === 'string'
            ? reviewCircuitBreaker.acceptedDecision.decisionId : undefined,
        }),
        '维护者已提交匹配固定候选的风险接受决定，原 Run 重新执行发布前门禁。', [schedule]);
    }
    return {...row(event, 'delivery-transition', '持久化交付状态', 'engine', 'recorded', {},
      fields({phase: /^[a-z-]{1,60}$/.test(phase) ? phase : undefined, verdict: verdicts.has(verdict) ? verdict : undefined,
        sequence: result.sequence}), '原 Run 的状态跃迁已由 SQLite 确认。', [schedule]), technical: true};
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
    fields({candidateSha: target.sha, baseSha: target.baseSha, pr: target.pr, round: context.round, operationKey}),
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
  const {scenarioVersion, intents, transport, feedback} = observation ?? {};
  requireProof(scenarioVersion === undefined || scenarioVersion === 2, '试验采集版本');
  requireProof(Array.isArray(intents) && Array.isArray(transport?.github) && Array.isArray(transport?.git) && Array.isArray(feedback), 'SQLite 意图与替身传输账本');
  const terminal = events.at(-1);
  const writes = action => transport.github.filter(call => call.action === action);
  const pushes = transport.git.filter(call => call.args?.[0] === 'push');
  const gate = (stage, outcome) => rows.find(value => value.stage === stage && value.outcome === outcome);
  // The first V2 captures used three different counterexamples under the same scenario IDs.
  // Versioned captures must satisfy the current checks. Unversioned captures need positive evidence of the older behavior.
  const historical = scenarioVersion === undefined;
  const blocked = gate('candidate-scope', 'block-for-human');
  if (historical && scenario === 'publish-ambiguous' && blocked) {
    requireProof(state.phase === 'publishing' && state.verdict === 'block-for-human' &&
      state.reason === 'candidate-path-out-of-scope' && state.pr === null && blocked.input.candidateSha === state.sha &&
      rows.some(value => value.stage === 'candidate-read' && value.output.candidateSha === state.sha) &&
      completions.some(({name, input, result}) => name === 'publishTransitionEvent' &&
        input?.epoch === start.originalExecutionRunId && input.stream === request.workflowId &&
        input.sequence === result?.sequence && input.sequence === state.publishedSequence &&
        input.payload?.state?.gateId === 'candidate-base' && input.payload.state.verdict === 'block-for-human' &&
        input.payload.state.sha === state.sha) &&
      !pushes.length && !intents.length && !feedback.length &&
      transport.github.every(call => call.method === 'GET'), '历史越界候选在推送或建 PR 前被拦截');
    return rows;
  }
  const duplicateAfterPass = historical && scenario === 'publish-duplicate' && feedback.length === 0 &&
    gate('ci-check', 'pass') && !gate('ci-check', 'reject-to-author');
  const repair = !duplicateAfterPass && ['publish-repair', 'publish-duplicate', 'publish-ambiguous', 'publish-repair-readback'].includes(scenario);
  requireProof(pushes.length === (repair ? 2 : 1) &&
    ['create-pr', 'rerun-check', 'merge-pr'].every(action => writes(action).length === 1) &&
    feedback.length === (repair ? 1 : 0), '外部写入次数');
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
    const sent = gate('feedback-delivery', 'pass') ?? gate('feedback-delivery-reconciliation', 'pass');
    requireProof(rejected && sent && feedback[0].key === sent.input.operationKey &&
      feedback[0].sha === rejected.input.candidateSha && feedback[0].pr === state.pr &&
      gate('candidate-publish', 'pass')?.input.candidateSha !== state.sha &&
      intents.some(intent => intent.gateId === 'publish-candidate' && intent.targetSha === state.sha && intent.receipt?.pr === state.pr),
    '失败 CI 反馈和原 PR 返修');
    sent.output.sendCount = feedback.length;
  }
  const recoveryStage = {
    'publish-repair-readback': 'candidate-publish', 'create-pr-receipt-lost': 'candidate-publish',
    'initial-push-receipt-lost': 'initial-push', 'merge-receipt-lost': 'merge',
    'publish-ambiguous': 'feedback-delivery',
  }[scenario];
  if (recoveryStage) {
    const lost = gate(recoveryStage, 'reconcile-required');
    const recovered = gate(recoveryStage + '-reconciliation', 'pass');
    const replayed = events.some(event => event.workflowTaskCompletedEventAttributes?.identity === 'fixture-' + scenario + '-resumed');
    requireProof(lost && recovered && lost.input.operationKey === recovered.input.operationKey && replayed, '重启后沿原键回读');
    const unavailable = gate('candidate-publish-reconciliation', 'read-unavailable');
    const historicalReadback = historical && scenario === 'publish-repair-readback' &&
      unavailable?.input.operationKey === lost.input.operationKey && !gate('candidate-publish-reconciliation', 'reconcile-required');
    if (historicalReadback) {
      const calls = transport.github;
      const failed = calls.findIndex(call => call.action === 'pull' && call.method === 'GET' && call.ok === false &&
        call.pr === state.pr && call.sha === state.sha);
      const current = calls.findIndex(call => call.action === 'pull' && call.ok && call.pr === state.pr && call.sha === state.sha);
      const ci = calls.findIndex(call => call.action === 'check' && call.sha === state.sha);
      requireProof(Number(lost.eventId) < Number(unavailable.eventId) && Number(unavailable.eventId) < Number(recovered.eventId) &&
        failed >= 0 && failed < current && current < ci, '历史返修 PR 详情读取失败，恢复后继续 CI');
      recovered.relatedEventIds.push(unavailable.eventId);
    } else if (scenario === 'publish-ambiguous' || scenario === 'publish-repair-readback') {
      const pendingReads = rows.filter(value => value.stage === recoveryStage + '-reconciliation' &&
        value.outcome === 'reconcile-required' && value.input.operationKey === lost.input.operationKey);
      const worker = value => completions.find(({event}) => id(event) === value.eventId)?.event.activityTaskCompletedEventAttributes.identity;
      const pending = pendingReads.find(value => worker(value) === 'fixture-' + scenario + '-first');
      const resumed = pendingReads.find(value => worker(value) === 'fixture-' + scenario + '-resumed');
      requireProof(pending && resumed && Number(lost.eventId) < Number(pending.eventId) &&
        Number(pending.eventId) < Number(resumed.eventId) && Number(resumed.eventId) < Number(recovered.eventId),
      '重启前后只读核对保留原键待定');
      recovered.relatedEventIds.push(pending.eventId, resumed.eventId);
      if (scenario === 'publish-ambiguous') {
        const bound = completions.find(({name}) => name === 'bindDeliveryCore');
        requireProof(feedback[0].receiptLost && feedback[0].sessionId === bound?.result?.sessionId &&
          Number(recovered.eventId) < Number(gate('ci-check', 'pass')?.eventId), '原会话仅发送一次反馈并确认后继续');
      } else {
        const calls = transport.github;
        const stale = calls.findIndex(call => call.action === 'pull' && call.ok && call.pr === state.pr &&
          call.sha === feedback[0].sha && call.remoteHead === state.sha);
        const current = calls.findIndex(call => call.action === 'pull' && call.ok && call.pr === state.pr && call.sha === state.sha);
        const ci = calls.findIndex(call => call.action === 'check' && call.sha === state.sha);
        requireProof(stale >= 0 && stale < current && current < ci, 'PR 成功返回旧 HEAD 时禁止开始修复候选的 CI');
        for (const observed of pendingReads) {
          Object.assign(observed.output, {pr: state.pr, head: calls[stale].sha, remoteHead: state.sha});
        }
      }
    }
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
    const repeatedSha = duplicateAfterPass ? state.sha : feedback[0].sha;
    const samples = rows.filter(value => value.stage === 'candidate-read' && value.output.candidateSha === repeatedSha);
    const published = gate('candidate-publish', 'pass');
    const preceding = duplicateAfterPass ? gate('ci-check', 'pass') : gate('feedback-delivery', 'pass');
    const bound = completions.find(({name}) => name === 'bindDeliveryCore');
    requireProof(published && preceding && samples.length === 2 && samples[0].output.reportId !== samples[1].output.reportId &&
      Number(published.eventId) < Number(preceding.eventId) && Number(preceding.eventId) < Number(samples[1].eventId) &&
      intents.filter(intent => intent.gateId === 'publish-candidate' && intent.targetSha === repeatedSha).length === 1 &&
      (duplicateAfterPass ? published.output.pr === state.pr && preceding.input.candidateSha === state.sha :
        feedback[0].sessionId === bound?.result?.sessionId), '重复候选保留原 PR 和意图');
    Object.assign(samples[1], {stage: 'duplicate-candidate-read',
      title: duplicateAfterPass ? '回读重复已发布候选报告' : '回读重复失败候选报告', outcome: 'deduplicated',
      output: {...samples[1].output, pr: state.pr, sendCount: feedback.length},
      decision: duplicateAfterPass ? '原会话再次报告已通过 CI 的 SHA，复用原发布意图和 PR。' :
        '原会话再次报告失败 SHA，原 PR 与反馈意图保持绑定。',
      relatedEventIds: [...samples[1].relatedEventIds, published.eventId, preceding.eventId]});
  }
  rows.push(row(terminal, 'workflow-completed', '交付合并完成', 'engine', 'merged', {},
    {pr: state.pr, candidateSha: state.sha, mergeSha: state.mergeSha}, 'Workflow 以确认的合并 SHA 收口。'));
  const seen = new Set();
  return rows.map(value => {
    const key = JSON.stringify([value.stage, value.outcome, value.input, value.output]);
    const repeated = seen.has(key);
    seen.add(key);
    return repeated ? {...value, technical: true} : value;
  });
}
