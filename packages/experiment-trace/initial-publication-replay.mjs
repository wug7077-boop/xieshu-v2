const SHA = /^[a-f0-9]{40}$/i;

const idOf = event => {
  const id = event?.eventId ?? event?.eventID;
  return typeof id === 'string' && /^\d+$/.test(id) ? id
    : Number.isSafeInteger(id) && id >= 0 ? String(id) : null;
};
const attrsOf = event => Object.entries(event ?? {}).find(([key, value]) =>
  key.endsWith('EventAttributes') && value && typeof value === 'object')?.[1] ?? event?.attributes ?? {};
const typeOf = event => String(event?.eventType ?? event?.event_type ?? event?.type ?? '')
  .replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_')
  .replace(/^_+|_+$/g, '').toUpperCase().replace(/^EVENT_TYPE_/, '');
const decode = payload => {
  if (payload && Object.hasOwn(payload, 'value')) return payload.value;
  if (typeof payload?.data !== 'string') return payload;
  try { return JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8')); } catch { return undefined; }
};
const values = input => Array.isArray(input?.payloads) ? input.payloads.map(decode)
  : Array.isArray(input) ? input.map(decode) : input == null ? [] : [decode(input)];
const resultOf = attrs => values(attrs?.result)[0];
const validSha = value => typeof value === 'string' && SHA.test(value);
const same = (left, right) => typeof left === 'string' && typeof right === 'string' && left === right;

/**
 * Correlate the initial-PR recovery observation to the actual Temporal history and
 * adapter evidence. Returns null unless the same-Run restart, original write, exact
 * binding, readbacks and CI transition can all be tied to concrete events.
 */
export function initialPublicationReplayEvidence(facts, events, adapterObservations = {}) {
  if (facts?.kind !== 'initial-publication-worker-replay' || facts.sameRun !== true ||
      facts.resumedPhase !== 'awaiting-initial-publication-reconciliation' ||
      !facts.previousWorkerIdentity || !facts.workerIdentity || facts.previousWorkerIdentity === facts.workerIdentity ||
      !validSha(facts.head) || facts.createPostCount !== 1 || facts.createPushCount !== 1) return null;
  const ordered = [...(Array.isArray(events) ? events : [])].sort((a, b) => Number(idOf(a)) - Number(idOf(b)));
  const task = ordered.find(event => idOf(event) === String(facts.eventId) &&
    typeOf(event) === 'WORKFLOW_TASK_COMPLETED' && attrsOf(event).identity === facts.workerIdentity);
  const started = ordered.find(event => typeOf(event) === 'WORKFLOW_EXECUTION_STARTED' &&
    attrsOf(event).originalExecutionRunId === facts.runId);
  const workflowInput = started && values(attrsOf(started).input)[0];
  if (!task || !started || !workflowInput || workflowInput.workflowId !== facts.workflowId ||
      !same(attrsOf(started).workflowId, facts.workflowId)) return null;
  const scheduled = ordered.filter(event => typeOf(event) === 'ACTIVITY_TASK_SCHEDULED');
  const original = scheduled.find(event => attrsOf(event).activityType?.name === 'publishCandidate' &&
    values(attrsOf(event).input)[0]?.workflowId === facts.workflowId);
  if (!original || Number(idOf(original)) >= Number(idOf(task))) return null;
  const [binding, candidate] = values(attrsOf(original).input);
  const candidateSha = typeof candidate === 'string' ? candidate : candidate?.sha;
  if (!validSha(candidateSha) || candidateSha.toLowerCase() !== facts.head.toLowerCase() ||
      !same(binding?.repository, workflowInput.repository) || !same(binding?.branch, workflowInput.branch) ||
      !same(binding?.baseBranch, workflowInput.baseBranch)) return null;
  const publishObservation = (adapterObservations?.[attrsOf(original).activityId] ?? [])
    .find(item => item?.title === 'GitHub 创建首个 PR');
  const created = publishObservation?.output;
  if (created?.creationApplied !== true || created?.acknowledgement !== 'lost' ||
      created?.createPostCount !== 1 || created?.createPushCount !== 1 ||
      !same(created.repository, binding.repository) || !same(created.branch, binding.branch) ||
      !same(created.baseBranch, binding.baseBranch) || !same(created.head, candidateSha) ||
      !Number.isSafeInteger(created.pr) || created.pr < 1) return null;
  const failed = ordered.find(event => typeOf(event) === 'ACTIVITY_TASK_FAILED' &&
    String(attrsOf(event).scheduledEventId) === idOf(original) &&
    attrsOf(event).identity === facts.previousWorkerIdentity);
  if (!failed || Number(idOf(failed)) >= Number(idOf(task))) return null;
  const reads = scheduled.filter(event => attrsOf(event).activityType?.name === 'reconcileInitialPublication' &&
    Number(idOf(event)) > Number(idOf(task)));
  if (reads.length !== 2) return null;
  if (reads.some(read => {
    const [readBinding, readSha] = values(attrsOf(read).input);
    return !same(readBinding?.repository, binding.repository) || !same(readBinding?.branch, binding.branch) ||
      !same(readBinding?.baseBranch, binding.baseBranch) || readSha !== candidateSha;
  })) return null;
  const readResults = reads.map(read => ordered.find(event => typeOf(event) === 'ACTIVITY_TASK_COMPLETED' &&
    String(attrsOf(event).scheduledEventId) === idOf(read)));
  if (readResults.some(result => !result)) return null;
  const [pending, confirmed] = readResults.map(result => resultOf(attrsOf(result)));
  if (pending?.status !== 'pending' || confirmed?.status !== 'confirmed' ||
      !same(confirmed.repository, binding.repository) || !same(confirmed.branch, binding.branch) ||
      !same(confirmed.baseBranch, binding.baseBranch) || confirmed.pr !== created.pr ||
      !same(confirmed.head, candidateSha)) return null;
  const ci = scheduled.find(event => attrsOf(event).activityType?.name === 'inspectCandidate' &&
    Number(idOf(event)) > Number(idOf(readResults[1])) &&
    values(attrsOf(event).input).some(value => value === created.pr) &&
    values(attrsOf(event).input).some(value => value === candidateSha));
  const ciResult = ci && ordered.find(event => typeOf(event) === 'ACTIVITY_TASK_COMPLETED' &&
    String(attrsOf(event).scheduledEventId) === idOf(ci) && resultOf(attrsOf(event))?.status === 'passed' &&
    same(resultOf(attrsOf(event))?.head, candidateSha));
  if (!ci || !ciResult) return null;
  return { task, started, original, failed, reads, readResults, ci, ciResult,
    binding, candidateSha, pr: created.pr, publishObservation };
}
