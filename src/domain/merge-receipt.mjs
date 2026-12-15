const SHA = /^[a-f0-9]{40}$/;

// Retain the old marker so existing pilot PR readback remains compatible.
export function pullRequestMarker(workflowId) {
  return `<!-- xieshu-v2-pilot ${workflowId} -->`;
}

function observation(status, repository, baseBranch, pr, pull, reason) {
  const head = typeof pull?.head?.sha === 'string' && SHA.test(pull.head.sha) ? pull.head.sha : null;
  return {
    status,
    repository,
    baseBranch,
    pr,
    head,
    // GitHub can expose a prospective merge_commit_sha while a PR is still open.
    // It is evidence of a merge only when the full receipt is confirmed below.
    mergeSha: status === 'confirmed' ? pull.merge_commit_sha : null,
    ...(reason ? { reason } : {}),
  };
}

/** Classify only facts present in a GitHub PR response; absent facts remain pending. */
export function observeMergeReceipt({ repository, baseBranch, branch, pr, sha, marker, pull }) {
  if (!pull || typeof pull !== 'object')
    return observation('pending', repository, baseBranch, pr, pull, 'merge-evidence-incomplete');

  if (Number.isSafeInteger(pull.number) && pull.number !== pr)
    return observation('conflict', repository, baseBranch, pr, pull, 'pull-request-number-mismatch');
  if (typeof pull.head?.repo?.full_name === 'string' && pull.head.repo.full_name !== repository)
    return observation('conflict', repository, baseBranch, pr, pull, 'head-repository-mismatch');
  if (typeof pull.base?.repo?.full_name === 'string' && pull.base.repo.full_name !== repository)
    return observation('conflict', repository, baseBranch, pr, pull, 'base-repository-mismatch');
  if (typeof pull.head?.ref === 'string' && pull.head.ref !== branch)
    return observation('conflict', repository, baseBranch, pr, pull, 'head-branch-mismatch');
  if (typeof pull.base?.ref === 'string' && pull.base.ref !== baseBranch)
    return observation('conflict', repository, baseBranch, pr, pull, 'base-branch-mismatch');
  if (typeof pull.body === 'string' && !pull.body.includes(marker))
    return observation('conflict', repository, baseBranch, pr, pull, 'workflow-marker-mismatch');
  if (typeof pull.head?.sha === 'string' && SHA.test(pull.head.sha) && pull.head.sha !== sha)
    return observation('conflict', repository, baseBranch, pr, pull, 'approved-candidate-changed');
  if (pull.state === 'closed' && pull.merged === false)
    return observation('conflict', repository, baseBranch, pr, pull, 'pull-request-closed-without-merge');
  if (pull.state === 'open' && pull.merged === true)
    return observation('conflict', repository, baseBranch, pr, pull, 'merged-pull-request-state-inconsistent');

  const completeBinding = pull.number === pr &&
    pull.head?.repo?.full_name === repository &&
    pull.base?.repo?.full_name === repository &&
    pull.head?.ref === branch &&
    pull.base?.ref === baseBranch &&
    typeof pull.body === 'string' && pull.body.includes(marker) &&
    typeof pull.head?.sha === 'string' && SHA.test(pull.head.sha) && pull.head.sha === sha;
  if (!completeBinding || !['open', 'closed'].includes(pull.state) || typeof pull.merged !== 'boolean')
    return observation('pending', repository, baseBranch, pr, pull, 'merge-evidence-incomplete');
  if (pull.merged !== true || pull.state !== 'closed' || !SHA.test(pull.merge_commit_sha ?? ''))
    return observation('pending', repository, baseBranch, pr, pull, 'merge-receipt-not-confirmed');
  return observation('confirmed', repository, baseBranch, pr, pull);
}
