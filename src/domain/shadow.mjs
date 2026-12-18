// Inputs must already be bound to the same hosting repository and PR by its adapter.
export function candidateMergeGate({repository, pr, sha, currentHead, approval, check}) {
  if (typeof repository !== 'string' || !repository || !Number.isSafeInteger(pr) || pr < 1 ||
      !/^[a-f0-9]{40}$/.test(sha ?? '') || currentHead !== sha) return 'stale-candidate';
  if (approval?.repository !== repository || approval.pr !== pr || approval.sha !== sha ||
      typeof approval.decisionId !== 'string' || !approval.decisionId.trim()) return 'missing-approval';
  if (check?.status === 'pending' && check.head === sha) return 'pending-check';
  if (check?.status !== 'passed' || check.head !== sha) return 'unverified-candidate';
  return 'eligible';
}
