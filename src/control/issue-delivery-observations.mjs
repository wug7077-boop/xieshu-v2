import { isDeepStrictEqual } from 'node:util';
import { openProjectStore } from './project-store.mjs';

// Keep unsynchronized observations with their verified intake reservation. The
// original controller can finish draining the queue even after its child closes.
export function issueDeliveryObservations(filename, {repository, workflowId, intakeRunId}, gateway) {
  const id = workflowId + '-intake';
  function reservation(action) {
    const store = openProjectStore(filename);
    try {
      return store.transaction(() => {
        const row = store.operation(repository, id);
        if (row?.type !== 'issueTaskIntake' || row.workflowId !== id || !['reserved', 'done'].includes(row.state) ||
            (row.runId && row.runId !== intakeRunId)) throw new Error('交付观察与工单登记 Run 不符');
        if (!row.runId) {
          row.runId = intakeRunId;
          store.putOperation(repository, row);
        }
        return action(row, () => store.putOperation(repository, row));
      });
    } finally { store.close(); }
  }

  reservation(() => {});
  function record({phase, state, runId, pr, sha, mergeSha, check, review}) {
    if (!phase) return;
    reservation((row, save) => {
      const prior = row.deliveryWakeSync ?? {version: 0, pending: []};
      const child = runId ?? prior.childRunId;
      const delivery = {phase, state, ...(child && {runId: child}), ...(pr && {pr}), ...(sha && {sha}),
        ...(mergeSha && {mergeSha}), ...(check && {ci: check}), ...(review === 'completed' && {review})};
      const kind = state === 'ended' ? 'terminal' : check ? 'ci' : review ? 'review' : 'candidate';
      if (!isDeepStrictEqual(prior.latest?.[kind], delivery)) {
        const version = prior.version + 1;
        const entry = {intakeRunId, operationKey: 'delivery-' + intakeRunId + '-' + version, delivery};
        row.deliveryWakeSync = {version, childRunId: child, latest: {...prior.latest, [kind]: delivery}, pending: [...prior.pending, entry]};
        save();
      }
    });
  }

  async function drain() {
    let pending = reservation(row => row.deliveryWakeSync?.pending[0]);
    while (pending) {
      await gateway.sync(pending);
      pending = reservation((row, save) => {
        const queue = row.deliveryWakeSync.pending;
        if (queue[0]?.operationKey === pending.operationKey) {
          queue.shift();
          save();
        }
        return queue[0];
      });
    }
  }
  let syncing;
  function flush() {
    syncing ??= drain().finally(() => { syncing = undefined; });
    return syncing;
  }
  return {record, flush};
}
