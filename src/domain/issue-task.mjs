import { createHash } from 'node:crypto';

export const REVIEW_WORKSPACE_ROLE = 'issue-review';

// Parallel slices can share a name with a dedicated worktree role.
export function legacyWriterRole(operationId, sliceId) {
  return !operationId.startsWith('slice-') && ['delivery', 'governance', REVIEW_WORKSPACE_ROLE].includes(sliceId)
    ? sliceId : 'slice';
}

export function issueTaskId(repository, issue) {
  const repositoryKey = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24);
  return 'issue-' + issue + '-' + repositoryKey;
}
