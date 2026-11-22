const SHA = /^[a-f0-9]{40}$/;

function observation(status, binding, pr, head, reason) {
  return {
    status,
    repository: binding.repository,
    baseBranch: binding.baseBranch,
    branch: binding.branch,
    pr: Number.isSafeInteger(pr) && pr > 0 ? pr : null,
    head: typeof head === 'string' && SHA.test(head) ? head : null,
    ...(reason ? { reason } : {}),
  };
}

/** Classify one PR response without treating absent GitHub fields as a mismatch. */
function inspectInitialPull(pull, binding, expectedPr) {
  if (!pull || typeof pull !== 'object') {
    return observation('pending', binding, expectedPr, null, 'pull-evidence-incomplete');
  }

  const number = Number.isSafeInteger(pull.number) && pull.number > 0 ? pull.number : null;
  const head = typeof pull.head?.sha === 'string' && SHA.test(pull.head.sha) ? pull.head.sha : null;
  if (number !== null && expectedPr !== undefined && number !== expectedPr) {
    return observation('conflict', binding, expectedPr, head, 'pull-number-mismatch');
  }
  if (pull.state === 'closed') {
    return observation('conflict', binding, number ?? expectedPr, head, 'pull-not-open');
  }
  if (typeof pull.head?.repo?.full_name === 'string' && pull.head.repo.full_name !== binding.repository) {
    return observation('conflict', binding, number ?? expectedPr, head, 'head-repository-mismatch');
  }
  if (typeof pull.base?.repo?.full_name === 'string' && pull.base.repo.full_name !== binding.repository) {
    return observation('conflict', binding, number ?? expectedPr, head, 'base-repository-mismatch');
  }
  if (typeof pull.head?.ref === 'string' && pull.head.ref !== binding.branch) {
    return observation('conflict', binding, number ?? expectedPr, head, 'head-branch-mismatch');
  }
  if (typeof pull.base?.ref === 'string' && pull.base.ref !== binding.baseBranch) {
    return observation('conflict', binding, number ?? expectedPr, head, 'base-branch-mismatch');
  }
  if (typeof pull.body === 'string' && !pull.body.includes(binding.marker)) {
    return observation('conflict', binding, number ?? expectedPr, head, 'workflow-marker-mismatch');
  }
  if (head !== null && head !== binding.sha) {
    return observation('conflict', binding, number ?? expectedPr, head, 'candidate-sha-mismatch');
  }

  const complete = number !== null &&
    (expectedPr === undefined || number === expectedPr) &&
    pull.state === 'open' &&
    pull.head?.repo?.full_name === binding.repository &&
    pull.base?.repo?.full_name === binding.repository &&
    pull.head?.ref === binding.branch &&
    pull.base?.ref === binding.baseBranch &&
    typeof pull.body === 'string' && pull.body.includes(binding.marker) &&
    head === binding.sha;
  return complete
    ? observation('candidate', binding, number, head)
    : observation('pending', binding, number ?? expectedPr, head, 'pull-evidence-incomplete');
}

/** Turn the list and exact-PR reads into a single recovery verdict. */
export function classifyInitialPublicationList(pulls, binding) {
  if (!Array.isArray(pulls)) {
    return observation('pending', binding, null, null, 'pull-list-incomplete');
  }
  if (pulls.length === 0) {
    return observation('pending', binding, null, null, 'pull-not-visible');
  }
  if (pulls.length !== 1) {
    return observation('conflict', binding, null, null, 'multiple-matching-pulls');
  }
  return inspectInitialPull(pulls[0], binding);
}

export function classifyInitialPublicationDetail(pull, binding, pr) {
  const result = inspectInitialPull(pull, binding, pr);
  if (result.status !== 'candidate') return result;
  return { ...result, status: 'confirmed' };
}

/** Match the known PR read with an independent read of its original remote ref. */
export function matchCreatedPublication(receipt, candidateSha, remoteHead) {
  const result = { ...receipt, remoteHead: remoteHead ?? null };
  if (remoteHead !== undefined && remoteHead !== candidateSha) {
    return {
      ...result,
      status: 'conflict',
      reason: remoteHead === null ? 'branch-missing' : 'remote-head-mismatch',
    };
  }
  if (receipt.status === 'conflict') {
    return { ...result, status: 'conflict', reason: receipt.reason ?? 'receipt-binding' };
  }
  if (receipt.status !== 'confirmed') {
    return { ...result, status: 'pending', reason: receipt.reason ?? 'pull-evidence-incomplete' };
  }
  if (remoteHead === undefined) {
    return { ...result, status: 'pending', reason: 'remote-read-unavailable' };
  }
  if (receipt.head !== candidateSha) {
    return { ...result, status: 'conflict', reason: 'candidate-sha-mismatch' };
  }
  return { ...result, status: 'confirmed' };
}

/** A missing ref can still be a delayed observation of the original push. */
export function observeInitialPush(binding, candidate, remoteHead) {
  const result = { ...binding, remoteHead: remoteHead ?? null };
  if (remoteHead === undefined) return { ...result, status: 'pending', reason: 'remote-read-unavailable' };
  if (remoteHead === null) return { ...result, status: 'pending', reason: 'branch-missing' };
  if (remoteHead !== candidate) return { ...result, status: 'conflict', reason: 'remote-head-mismatch' };
  return { ...result, status: 'confirmed' };
}

// The push succeeded before the lost create response. A PR can still show
// its old head after the remote ref has moved or been deleted.
export function matchInitialPublicationRemote(receipt, remoteHead) {
  if (remoteHead === undefined) {
    return { ...receipt, status: 'pending', reason: 'remote-read-unavailable' };
  }
  if (remoteHead === null || remoteHead !== receipt.head) {
    return { ...receipt, remoteHead, status: 'conflict', reason: remoteHead === null ? 'branch-missing' : 'remote-head-mismatch' };
  }
  return { ...receipt, remoteHead };
}
