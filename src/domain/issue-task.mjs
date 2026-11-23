import { createHash } from 'node:crypto';

export function issueTaskId(repository, issue) {
  const repositoryKey = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 24);
  return 'issue-' + issue + '-' + repositoryKey;
}
