import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

// Orca native worktree boundary only. Keep the real registry, read-only reservation,
// session journal, adapter and scheduler in tests that don't need a full checkout.
export function reviewHost(root, verify = () => {}) {
  const short = key => createHash('sha256').update(key).digest('hex').slice(0, 16);
  return {
    async planReviewTree(input) { return input; },
    async prepareReviewTree({ opKey }) {
      const id = short(opKey);
      const gitDir = join(root, '.git', 'worktrees', id);
      mkdirSync(gitDir, {recursive:true});
      return { id, identity:'wt2:' + id, path:join(root, id), gitDir, branch:'refs/heads/review/' + id };
    },
    async verifyReviewTree(plan, binding) { await verify(plan, binding); return binding; },
    async inspectReviewDetach() { return false; },
    async removeReviewTree() { throw new Error('still attached'); },
  };
}
