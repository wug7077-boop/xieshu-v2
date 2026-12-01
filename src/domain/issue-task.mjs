import { createHash } from 'node:crypto';
import path from 'node:path';

export function issueTaskId(repository, issue) {
  const repositoryKey = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24);
  return 'issue-' + issue + '-' + repositoryKey;
}

export function taskApprovalFile(stateRoot, workflowId) {
  return path.resolve(stateRoot, workflowId, 'approval.json');
}
