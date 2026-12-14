import { openProjectStore } from './project-store.mjs';

const SHA40 = /^[a-f0-9]{40}$/;

/**
 * Resolve the trusted verified workflowBlob for an in-flight managed delivery.
 * Reads the current project row from registry.sqlite on every inspectCandidate check
 * without mutating the historical operations.managed snapshot.
 */
export function createWorkflowBlobResolver({filename, repository, operationId, project, managed}) {
  if (!filename || !managed) return undefined;
  return () => {
    let store;
    try {
      store = openProjectStore(filename, {readOnly: true});
      const operation = store.operation(repository, operationId);
      const row = store.get(repository);
      if (!row || !['active', 'paused'].includes(row.state) ||
          row.repositoryId !== managed.repositoryId ||
          typeof operation?.onboardPlan !== 'string' || !operation.onboardPlan ||
          row.onboardPlan !== operation.onboardPlan ||
          row.profile?.workflow !== project.workflow ||
          row.profile?.job !== project.job) {
        return {status: 'rejected'};
      }
      if (SHA40.test(row.workflowBlob ?? '')) {
        return {status: 'ok', workflowBlob: row.workflowBlob};
      }
      return {status: 'ok', workflowBlob: managed.workflowBlob};
    } catch {
      return {status: 'read-unavailable'};
    } finally {
      store?.close();
    }
  };
}
