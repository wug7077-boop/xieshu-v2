import { openProjectStore } from './project-store.mjs';

export function terminalDeliveryPhase(status) {
  if (status === 'CANCELLED' || status === 'TERMINATED') return 'cancelled';
  if (status === 'FAILED' || status === 'TIMED_OUT') return 'failed';
  return null;
}

/** Called only after Temporal confirms closure of the exact original Run. */
export function observeDeliveryTermination(filename, {workflowId, runId, threadId, repository}, status) {
  const phase = terminalDeliveryPhase(status);
  if (!phase) return;
  const store = openProjectStore(filename);
  try {
    store.transaction(() => {
      const reservation = store.operation(repository, workflowId);
      if (reservation?.engineVersion !== 'v2' || reservation.runId !== runId || reservation.workflowId !== workflowId) return;
      const prior = store.latestTransitionEvent(threadId, runId);
      if (['cancelled', 'failed'].includes(prior?.payload.state.phase)) return;
      const sequence = (prior?.sequence ?? 0) + 1;
      const continuation = prior?.payload.continuation ?? {runId, items: []};
      store.appendTransitionEvent({stream: threadId, epoch: runId, sequence, kind: 'delivery.terminal-observed',
        workflowId, runId, threadId, repository, engineVersion: 'v2', payload: {
          state: {...prior?.payload.state, phase, verdict: undefined, publishedSequence: sequence},
          continuation: {...continuation, mode: 'closed', items: continuation.items.filter(item => item.claim || item.result)
            .map(item => ({...item, ready: false, ...(!item.result && {disposition: 'continuation-abandoned'})}))},
        }});
    });
  } finally { store.close(); }
}
