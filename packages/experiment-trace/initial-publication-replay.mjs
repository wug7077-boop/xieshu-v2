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
 * adapter evidence. Later readbacks and CI are optional links on the restart row.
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
  // The restart is already observable before the first read. Link any
  // subsequent evidence for this binding that is actually present in the capture.
  const reads = scheduled.filter(event => {
    const a = attrsOf(event);
    if (a.activityType?.name !== 'reconcileInitialPublication' || Number(idOf(event)) <= Number(idOf(task))) return false;
    const [input, sha] = values(a.input);
    return input?.workflowId === facts.workflowId && same(input.repository, binding.repository) &&
      same(input.branch, binding.branch) && same(input.baseBranch, binding.baseBranch) && sha === candidateSha;
  });
  const readIds = new Set(reads.map(idOf));
  const readResults = ordered.filter(event => typeOf(event) === 'ACTIVITY_TASK_COMPLETED' &&
    readIds.has(String(attrsOf(event).scheduledEventId)));
  const confirmed = readResults.find(event => {
    const result = resultOf(attrsOf(event));
    return result?.status === 'confirmed' && same(result.repository, binding.repository) &&
      same(result.branch, binding.branch) && same(result.baseBranch, binding.baseBranch) &&
      result.pr === created.pr && same(result.head, candidateSha) &&
      (result.remoteHead === undefined || same(result.remoteHead, candidateSha));
  });
  const ci = confirmed && scheduled.find(event => {
    const a = attrsOf(event);
    const [input, pr, sha] = values(a.input);
    return a.activityType?.name === 'inspectCandidate' && Number(idOf(event)) > Number(idOf(confirmed)) &&
      input?.workflowId === facts.workflowId && pr === created.pr && sha === candidateSha;
  });
  const ciResult = ci && ordered.find(event => typeOf(event) === 'ACTIVITY_TASK_COMPLETED' &&
    String(attrsOf(event).scheduledEventId) === idOf(ci));
  return { task, started, original, failed, reads, readResults, ci, ciResult, binding, candidateSha };
}
