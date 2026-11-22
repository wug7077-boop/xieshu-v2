// S12 IDs address the resource database or a CLI invocation in the capture.
export const WRITER_CONTENTION = 'writer-contention';

function requireEvidence(ok, detail) {
  if (!ok) throw new Error('S12 写入权证据不符：' + detail);
}

function sameOwner(left, right) {
  return !!left && !!right && ['workflowId', 'sliceId', 'operationId']
    .every(key => typeof left[key] === 'string' && left[key] && left[key] === right[key]);
}

function publicOwner(owner) {
  if (!owner) return null;
  return Object.fromEntries(['workflowId', 'sliceId', 'operationId', 'workspaceIdentity', 'launchState', 'sessionId', 'nativeOperationId']
    .filter(k => typeof owner[k] === 'string').map(k => [k, owner[k]]));
}

export function writerEvidence(observation, key) {
  const ref = /^(cli|transport)-([1-9]\d{0,8})$/.exec(key);
  if (ref) {
    const [source, ordinal] = ref.slice(1);
    const row = observation[source]?.[Number(ordinal) - 1];
    if (!row) return null;
    const fields = source === 'cli'
      ? ['step', 'action', 'workspaceIdentity', 'exitCode', 'signal', 'observedError']
      : ['action', 'workspaceIdentity', 'sessionId', 'workflowId', 'sliceId', 'operationId', 'state', 'detached'];
    return {source, ordinal: Number(ordinal), ...Object.fromEntries(fields.filter(k => row[k] !== undefined).map(k => [k, row[k]])),
      ...(row.requester && {requester: publicOwner(row.requester)}), ...(row.result?.eventId && {ledgerEventId: row.result.eventId})};
  }
  const match = /^ledger-([1-9]\d{0,12})$/.exec(key);
  if (!match) return null;
  const row = observation.ledger?.find(event => event.eventId === Number(match[1]));
  if (!row) return null;
  return {
    source: 'sqlite', eventId: row.eventId, recordedAt: row.recordedAt, action: row.action,
    status: row.status, reason: row.reason, repository: row.repository,
    workspaceIdentity: row.workspaceIdentity, requester: publicOwner(row.requester), holder: publicOwner(row.holder),
  };
}

const actionNames = {
  start: '回读写入会话', acquire: '申请工作树写入权', 'begin-launch': '登记会话启动', 'remember-native-operation': '保存 Orca 操作键',
  'confirm-launch': '核对写入会话', release: '释放工作树写入权',
};

export function writerTrace(observation) {
  const {report, ledger, cli, transport} = observation ?? {};
  requireEvidence(report?.repository && Array.isArray(ledger) && Array.isArray(cli) && Array.isArray(transport), '资源、命令与传输记录');
  const launches = transport.filter(e => e.action === 'launch');
  if (report.status === 'unsupported') {
    const probe = cli.findIndex(row => row.step === report.probeStep && row.workspaceIdentity === report.resources?.left);
    const eventId = 'cli-' + (probe + 1);
    const refused = writerEvidence(observation, eventId);
    requireEvidence(Number.isSafeInteger(refused?.exitCode) && refused.exitCode !== 0 &&
      [report.resources?.left, report.resources?.right].every(identity => identity && cli.some(
        row => row.action === 'start' && row.workspaceIdentity === identity && Number.isInteger(row.exitCode) && row.exitCode !== 0)) &&
      ledger.length === 0 && transport.length === 0,
      '原版本拒绝写入入口且未启动会话');
    const step = {eventId, evidence: 'writer-cli', layer: 'pattern', stage: 'writer-independent',
      title: '申请独立工作树的写入权', outcome: 'writer-unsupported', technical: false,
      sourceRefs: cli.map((_, i) => 'cli-' + (i + 1)), input: {repository: report.repository, workspaceIdentity: refused.workspaceIdentity}, decision: '实际调用该版本的启动入口，命令退出，传输账本中没有启动会话。',
      output: {exitCode: refused.exitCode, launchCount: 0}, relatedEventIds: []};
    return {coverage: 'writer', phase: 'writer-unsupported', rows: [step], steps: [step]};
  }
  requireEvidence(report.status === 'passed' && ledger.length, '候选账本');
  const byId = new Map(ledger.map(row => [row.eventId, row]));
  requireEvidence(byId.size === ledger.length && ledger.every(row => Number.isSafeInteger(row.eventId) && row.eventId > 0 &&
    row.repository === report.repository && typeof row.workspaceIdentity === 'string' && row.workspaceIdentity &&
    sameOwner(row.requester, row.requester) && typeof row.status === 'string'), '资源事件身份');
  const {resources, points, winner, loser, successor} = report;
  requireEvidence(resources?.left && resources.right && resources.shared && new Set(Object.values(resources)).size === 3 &&
    winner && loser && successor && !sameOwner(winner, loser) && !sameOwner(winner, successor) && points?.independent?.length === 2, '切片与工作树');
  const selected = new Map();
  function highlight(id, resource, validate, step) {
    const row = byId.get(id);
    requireEvidence(row && row.workspaceIdentity === resource && validate(row), step.title);
    requireEvidence(!selected.has(id), '重复的验收事件引用');
    selected.set(id, step);
  }
  const owns = (e, owner) => sameOwner(e.requester, owner) && sameOwner(e.holder, owner);
  const ok = (...statuses) => e => statuses.includes(e.status);
  const refs = (...ids) => ids.map(n => 'ledger-' + n);
  const pointsForIndependent = points.independent.map(id => byId.get(id));
  requireEvidence(pointsForIndependent.every(Boolean) &&
    new Set(pointsForIndependent.map(e => e.workspaceIdentity)).size === 2 &&
    pointsForIndependent.every(e => [resources.left, resources.right].includes(e.workspaceIdentity)) &&
    !sameOwner(pointsForIndependent[0].requester, pointsForIndependent[1].requester), '独立切片及两棵工作树');
  const lastIndependent = Math.max(...points.independent);
  const otherIndependent = Math.min(...points.independent);
  requireEvidence(pointsForIndependent.every(e => owns(e, e.requester) && ok('acquired','confirmed','launch')(e)), '两笔独立写入持有');
  highlight(lastIndependent, byId.get(lastIndependent).workspaceIdentity, () => true, {
    stage: 'writer-independent', title: '两棵工作树分别取得写入权', outcome: 'both-held',
    decision: '两个切片使用不同工作树，各自取得写入权并启动一个会话。', relatedEventIds: refs(otherIndependent),
  });
  highlight(points.raceGranted, resources.shared, e => owns(e, winner) && e.action === 'acquire' && e.status === 'acquired', {
    stage: 'writer-race-granted', title: '胜方取得共享工作树写入权', outcome: 'writer-held',
    decision: '两个独立进程争用这棵树，资源账本把写入权授予先取得它的切片。',
  });
  const denied = e => sameOwner(e.requester, loser) && sameOwner(e.holder, winner) && e.status === 'busy';
  highlight(points.raceDenied, resources.shared, denied, {
    stage: 'writer-race-denied', title: '另一切片被拒绝写入', outcome: 'writer-busy',
    decision: '资源端读取到另一个切片正持有此树，拒绝本次申请。拒绝原因与当前持有者保存在同一账本事件中。',
  });
  const killed = cli.findIndex(row => row.signal === 'SIGKILL' && sameOwner(row.requester, winner) && row.workspaceIdentity === resources.shared);
  requireEvidence(killed >= 0, '首次启动进程在取得回执前被终止');
  highlight(points.pending, resources.shared, e => owns(e, winner) && e.status === 'pending', {
    stage: 'writer-pending', title: '重启时尚未看见原会话', outcome: 'writer-pending',
    decision: '原进程在取得回执前终止。重启时会话列表无法确认首次启动的结果，保留原写入权并等待核对。',
    relatedEventIds: refs(points.launchAttempt), sourceRefs: ['cli-' + (killed + 1)],
  });
  highlight(points.restarted, resources.shared, e => owns(e, winner) && ok('confirmed','reconcile','resumed')(e), {
    stage: 'writer-resume', title: '原持有者重启并接回会话', outcome: 'writer-resumed',
    decision: '重启后按原操作键回读，确认先前启动的同一会话。模拟 Orca 在移交前仅收到一次启动。', relatedEventIds: refs(points.pending, points.launchAttempt),
  });
  highlight(points.stillDenied, resources.shared, denied, {
    stage: 'writer-resume-denied', title: '重启后仍拒绝第二个写入者', outcome: 'writer-busy',
    decision: '重启后再次竞争仍读到原持有者，资源端继续拒绝，模拟 Orca 仍只收到原来的启动。', relatedEventIds: refs(points.raceDenied),
  });
  highlight(points.invalidRelease, resources.shared, e => sameOwner(e.holder, winner) && !sameOwner(e.requester, winner) &&
    e.action === 'release' && ok('conflict','stale','busy')(e), {
    stage: 'writer-invalid-release', title: '拒绝非持有者释放', outcome: 'writer-denied',
    decision: '请求的派发操作与有效持有者不匹配，账本保留原写入权。',
  });
  const attached = ['release-while-working', 'release-while-attached'].map(step => cli.find(row => row.step === step));
  requireEvidence(attached.every(row => row?.exitCode > 0 && owns(byId.get(row.result?.eventId) ?? {}, winner) &&
    row.result.status === 'busy' && row.result.reason === 'session-still-attached'), '持有者仍挂接时的两次释放请求');
  highlight(points.released, resources.shared, e => sameOwner(e.requester, winner) && e.action === 'release' && e.status === 'released', {
    stage: 'writer-release', title: '原持有者明确释放', outcome: 'writer-released',
    decision: '持有者仍在工作时，或会话结束但依然挂接时，释放均被拒绝。确认脱离后按原操作键释放。', relatedEventIds: refs(...attached.map(row => row.result.eventId)),
  });
  highlight(points.successor, resources.shared, e => owns(e, successor) && ok('confirmed','acquired','launch')(e), {
    stage: 'writer-successor', title: '新持有者接管已释放的树', outcome: 'writer-transferred',
    decision: '上一次释放后，资源端记录新的写入持有者。', relatedEventIds: refs(points.released),
  });
  highlight(points.staleRelease, resources.shared, e => sameOwner(e.requester, winner) && sameOwner(e.holder, successor) &&
    e.action === 'release' && ok('already-released','stale','conflict')(e), {
    stage: 'writer-stale-release', title: '旧释放请求不能撤销新持有者', outcome: 'writer-protected',
    decision: '旧操作再次申请释放时，新持有者保持有效。', relatedEventIds: refs(points.successor),
  });
  const launchesFor = resource => launches.filter(e => e.workspaceIdentity === resource);
  requireEvidence(launchesFor(resources.left).length === 1 && launchesFor(resources.right).length === 1 &&
    launchesFor(resources.shared).length === 2 && launches.length === 4 &&
    [resources.left, resources.right].every(resource => {
      const holder = pointsForIndependent.find(row => row.workspaceIdentity === resource)?.holder;
      const call = launchesFor(resource)[0];
      return sameOwner(call, holder) && call.sessionId === holder.sessionId;
    }) &&
    report.launchCounts?.sharedBeforeRestart === 1 && report.launchCounts.sharedAfterRestart === 1, '模拟 Orca 传输次数');
  requireEvidence(launchesFor(resources.shared).every((call, i) => {
    const confirmation = byId.get(i === 0 ? points.restarted : points.successor);
    return sameOwner(call, confirmation.holder) && call.sessionId === confirmation.holder.sessionId;
  }), '传输侧会话与重启、移交回执一致');
  const permit = byId.get(points.launchAttempt);
  requireEvidence(permit?.workspaceIdentity === resources.shared && permit.action === 'begin-launch' &&
    permit.status === 'launch' && owns(permit, winner), '唯一启动许可');
  const rows = ledger.map(e => {
    const point = selected.get(e.eventId);
    const sourceRefs = [...(point?.sourceRefs ?? [])];
    cli.forEach((call, i) => { if (call.result?.eventId === e.eventId) sourceRefs.push('cli-' + (i + 1)); });
    if (e.action === 'confirm-launch' || e.eventId === points.launchAttempt)
      transport.forEach((call, i) => {
        if (call.action === 'launch' && call.workspaceIdentity === e.workspaceIdentity && sameOwner(call, e.holder))
          sourceRefs.push('transport-' + (i + 1));
      });
    return {eventId: 'ledger-' + e.eventId, evidence: 'writer-ledger', layer: 'domain', technical: !point,
      title: actionNames[e.action] ?? '工作树写入权事件', stage: 'writer-' + e.action, outcome: e.status,
      decision: '资源端在共享写入账本记录了此操作。', relatedEventIds: [],
      input: {workspaceIdentity: e.workspaceIdentity, requestingSliceId: e.requester.sliceId, workflowId: e.requester.workflowId, operationId: e.requester.operationId},
      output: {status: e.status, reason: e.reason, requesterHoldsResource: sameOwner(e.requester, e.holder),
        ...(e.holder?.workspaceIdentity && {holderWorkspaceIdentity: e.holder.workspaceIdentity}),
        holderWorkflowId: e.holder?.workflowId ?? null, holderSliceId: e.holder?.sliceId ?? null, holderOperationId: e.holder?.operationId ?? null, ...(e.holder?.sessionId && {sessionId: e.holder.sessionId})},
      ...point, sourceRefs};
  });
  // The winner and loser can reach the ledger in either order. Preserve actual row order
  // for evidence and compare the same acceptance checkpoints across versions.
  const steps = Array.from(selected.keys(), id => rows.find(row => row.eventId === 'ledger-' + id));
  return {coverage: 'writer', phase: 'writer-transferred', rows, steps};
}
