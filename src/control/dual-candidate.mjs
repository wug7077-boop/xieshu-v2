import { isDeepStrictEqual } from 'node:util';

function candidateEvidence(delegation, events) {
  const reports = events.filter(event => event.type === 'worker.reported' &&
    event.report.delegationId === delegation.operationId);
  // An old mailbox item may be collected individually after a later report.
  if (reports.every(({report}) => Number.isSafeInteger(report.source.sequence))) {
    reports.sort((a, b) => a.report.source.sequence - b.report.source.sequence || a.sequence - b.sequence);
  } else if (reports.every(({report}) => Number.isFinite(Date.parse(report.source.at)))) {
    reports.sort((a, b) => Date.parse(a.report.source.at) - Date.parse(b.report.source.at) || a.sequence - b.sequence);
  }
  return reports;
}

function candidateResult(round, slot, delegations, events) {
  const delegation = delegations.find(item => item.round === round.round && item.slot === slot &&
    isDeepStrictEqual(item.owner, round.owner));
  if (!delegation) {
    return {slot, owner: round.owner, status: 'not-dispatched', outputs: [], evidence: [], unfinished: ['尚无委托回执']};
  }
  const {owner, operationId, assignee, target, receipt, reason} = delegation;
  const reports = candidateEvidence(delegation, events);
  const latest = reports.at(-1)?.report;
  const status = latest?.state ?? delegation.status;
  const completed = reports.filter(({report}) => report.state === 'done');
  const sha = status === 'done' && completed.findLast(({report}) => report.candidate)?.report.candidate.sha;
  const outputs = [...new Map(reports.flatMap(({report}) => report.outputs)
    .map(output => [JSON.stringify(output), output])).values()];
  const unfinished = [];
  if (status !== 'done') unfinished.push(latest?.note ?? reason ?? (assignee ? '尚未交卷' : '待核对委托回执'));
  else if (!sha && !completed.some(({report}) => report.outputs.length)) unfinished.push('交卷回执缺少产物引用或完整 SHA');
  return {slot, owner, operationId, status, ...(assignee && {assignee}), ...(receipt && {receipt}),
    ...(target && {worktree: {id: target.id, identity: target.identity, path: target.path, branch: target.branch}}),
    ...(sha && {sha}), ...(latest && {note: latest.note}), outputs, unfinished,
    evidence: reports.map(({eventId, sequence, report}) => ({eventId, sequence, state: report.state, source: report.source}))};
}

export function dualCandidateReadback(round, delegations, events) {
  if (!round.dualPlan) return undefined;
  const {decision, acceptance, slots} = round.dualPlan;
  return {decision, baseSha: round.scope.baseSha, objective: round.scope.objective, acceptance,
    candidates: slots.map(slot => candidateResult(round, slot, delegations, events)),
    selected: round.selections?.at(-1) ?? null};
}
