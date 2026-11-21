const SHA = /^[a-f0-9]{40}$/;

function observation(status, pr, head, remoteHead, reason) {
  return {
    status,
    pr,
    head,
    remoteHead,
    ...(reason ? { reason } : {}),
  };
}

function boundCreate(pull, { repository, baseBranch, branch, marker }) {
  return pull?.head?.repo?.full_name === repository && pull?.base?.repo?.full_name === repository &&
    pull?.head?.ref === branch && pull?.base?.ref === baseBranch &&
    typeof pull?.body === 'string' && pull.body.includes(marker);
}

// Only values actually present in the listing may report a mismatch; the
// same shapes with absent fields stay pending until GitHub provides them.
function bindingMismatch(pull, binding) {
  if (typeof pull?.head?.repo?.full_name === 'string' && pull.head.repo.full_name !== binding.repository)
    return 'head-repository-mismatch';
  if (typeof pull?.base?.repo?.full_name === 'string' && pull.base.repo.full_name !== binding.repository)
    return 'base-repository-mismatch';
  if (typeof pull?.head?.ref === 'string' && pull.head.ref !== binding.branch) return 'head-branch-mismatch';
  if (typeof pull?.base?.ref === 'string' && pull.base.ref !== binding.baseBranch) return 'base-branch-mismatch';
  if (typeof pull?.body === 'string' && !pull.body.includes(binding.marker)) return 'workflow-marker-mismatch';
  return null;
}

/** Classify a read-only listing that must rediscover the unique PR this workflow created. */
export function observeCreateReceipt({ repository, baseBranch, branch, sha, marker, remoteHead, pullRequests } = {}) {
  const binding = { repository, baseBranch, branch, marker };
  if (remoteHead === undefined) return observation('pending', null, null, null, 'create-evidence-incomplete');
  if (remoteHead === null) return observation('conflict', null, null, null, 'branch-missing');
  if (typeof remoteHead !== 'string' || !SHA.test(remoteHead) || remoteHead !== sha)
    return observation('conflict', null, null, null, 'unexpected-head');
  if (!Array.isArray(pullRequests)) return observation('pending', null, null, remoteHead, 'create-evidence-incomplete');

  const matches = pullRequests.filter(pull => boundCreate(pull, binding));
  if (matches.length > 1) return observation('conflict', null, null, remoteHead, 'multiple-matching-pull-requests');
  if (matches.length === 1) {
    const pull = matches[0];
    const head = typeof pull.head?.sha === 'string' && SHA.test(pull.head.sha) ? pull.head.sha : null;
    if (head === null) return observation('pending', null, null, remoteHead, 'create-evidence-incomplete');
    if (head !== sha) return observation('conflict', null, head, remoteHead, 'unexpected-head');
    if (!Number.isSafeInteger(pull.number) || pull.number < 1)
      return observation('pending', null, head, remoteHead, 'create-evidence-incomplete');
    if (pull.state === 'closed') return observation('conflict', null, head, remoteHead, 'pull-request-closed');
    if (pull.state !== 'open') return observation('pending', null, head, remoteHead, 'create-evidence-incomplete');
    return observation('confirmed', pull.number, head, remoteHead);
  }

  // No fully bound PR yet. A listing entry that already claims this branch or
  // candidate with a conflicting binding is a human-review conflict; anything
  // else simply is not visible enough to confirm.
  const occupying = pullRequests.find(pull => pull?.head?.sha === sha || pull?.head?.ref === branch);
  if (occupying) {
    const mismatch = bindingMismatch(occupying, binding);
    if (mismatch) return observation('conflict', null, null, remoteHead, mismatch);
  }
  return observation('pending', null, null, remoteHead, 'pull-request-not-visible');
}
