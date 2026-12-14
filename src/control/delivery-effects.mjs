// Both delivery paths use these receipts. The caller owns authorization and repair policy.
export const applied = receipt => ({status: 'applied', receipt});
export const pending = () => ({status: 'pending'});
export const rejected = (verdict, reason, extra) => ({status: 'rejected', error: {verdict, reason, ...extra}});

export async function dispatchDeliveryEffect(effect, key, context, rejectCandidate) {
  try { return await effect.dispatch(key, context); }
  catch (error) { return effectError(error, rejectCandidate); }
}

function effectError(error, rejectCandidate) {
  const type = error?.type ?? error?.constructor?.name;
  if (['InitialReadUnavailable', 'MergeCheckPendingBeforeWrite', 'FeedbackTargetUnavailable',
    'ScopeExtensionLedgerUnreadable'].includes(type)) return rejected('read-unavailable', error.message);
  if (type === 'GitHubWriteRejected') return rejected('block-for-human', error.message);
  if (['SensitivePathsBlocked', 'BaseBranchDiverged', 'MergeVerificationChangedBeforeWrite'].includes(type) ||
      error?.conflictReason === 'base-diverged') {
    return rejectCandidate ? rejectCandidate(error) : rejected('block-for-human', error.message);
  }
  if (error?.conflictReason) return rejected('block-for-human', error.conflictReason);
  // An unclassified exception may follow an external write. Keep the intent for readback.
  throw error;
}

function readback(receipt, matches, project) {
  if (receipt?.status === 'confirmed' && matches(receipt)) return applied(project(receipt));
  if (receipt?.status === 'conflict') return rejected('block-for-human', receipt.reason);
  if (receipt?.status === 'pending' && receipt.reason?.endsWith('unavailable')) throw new Error(receipt.reason);
  return pending();
}

const sha = /^[a-f0-9]{40}$/;
const matchesPr = (receipt, target) => Number.isSafeInteger(receipt.pr) && receipt.pr > 0 &&
  (target.pr === null || target.pr === receipt.pr);

// Keep dispatch and reconciliation paired. In particular, never create a second PR
// to recover a missing response, or issue a second POST to observe a rerun.
export function githubDeliveryEffects({githubFor, inputFor, beforeMerge, slice = false}) {
  function existingPush(target) {
    return applied(slice ? {skipped: true, pr: target.pr} : {head: target.sha, observedPr: target.pr});
  }
  function repairFor({target, previousPublication: previous}) {
    if (!previous?.pr || previous.sha === target.sha || (slice && previous.pr !== target.pr)) return;
    return {pr: previous.pr, previousSha: previous.sha};
  }
  return {
    'push-initial-candidate': {
      async dispatch(_key, context) {
        const {target} = context;
        if (target.pr) return existingPush(target);
        const receipt = await githubFor(context).pushInitialCandidate(inputFor(context), target.sha);
        return receipt.head === target.sha ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {target} = context;
        if (target.pr) return existingPush(target);
        const receipt = await githubFor(context).reconcileInitialPush(inputFor(context), target.sha);
        return readback(receipt, observed => observed.remoteHead === target.sha, () => ({head: target.sha}));
      },
    },
    'publish-candidate': {
      async dispatch(key, context) {
        const {target, previousPublication, stageOutcomes} = context;
        const repair = repairFor(context);
        if (slice && target.pr !== null && !repair) return rejected('block-for-human', 'repair-publication-binding-missing');
        if (target.pr && previousPublication?.sha === target.sha) return this.reconcile(key, context);
        const prepared = !target.pr && !previousPublication
          ? {...stageOutcomes['push-initial-candidate']?.receipt, recordCreatedPr: true} : undefined;
        const receipt = await githubFor(context).publishCandidate(inputFor(context), target.sha, repair, prepared);
        if (!matchesPr(receipt, target)) return pending();
        if (receipt.status === 'created') return applied({pr: receipt.pr, head: target.sha, needsReadback: true});
        return receipt.head === target.sha ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {target} = context;
        const github = githubFor(context);
        const input = inputFor(context);
        const repair = repairFor(context);
        const receipt = await (repair ? github.reconcilePublication(input, target.sha, repair) :
          target.pr ? github.confirmCreatedPublication(input, target.sha, target.pr) :
            github.reconcileInitialPublication(input, target.sha));
        return readback(receipt, observed => observed.head === target.sha && observed.remoteHead === target.sha &&
          matchesPr(observed, target), ({pr, head}) => ({pr, head}));
      },
    },
    'verification-rerun': {
      async dispatch(_key, context) {
        const {target, verification, approval} = context;
        // A sibling slice can advance the base. The adapter checks its live verification.
        if (!verification || (!slice && verification.baseSha !== target.baseSha)) {
          return rejected('block-for-human', 'verification-baseline-mismatch');
        }
        return applied(await githubFor(context).requestVerificationRerun(inputFor(context), approval, target.pr, target.sha, verification));
      },
      async reconcile(_key, context) {
        const {target, verification} = context;
        const receipt = await githubFor(context).reconcileVerificationRequest(inputFor(context), target.pr, target.sha, verification);
        return readback(receipt, observed => observed.runId === verification.runId &&
          observed.expectedAttempt === verification.attempt + 1,
        ({runId, previousAttempt, expectedAttempt}) => ({runId, previousAttempt, expectedAttempt}));
      },
    },
    'merge-candidate': {
      async dispatch(_key, context) {
        const {target, approval, verification} = context;
        const receipt = await githubFor(context).mergeCandidate({...inputFor(context), approval, verification}, target.pr, target.sha,
          {beforeWrite: () => beforeMerge(context)});
        return sha.test(receipt.mergeSha ?? '') ? applied(receipt) : pending();
      },
      async reconcile(_key, context) {
        const {target, approval} = context;
        const receipt = await githubFor(context).reconcileMerge(inputFor(context), approval);
        return readback(receipt, observed => observed.pr === target.pr && observed.head === target.sha &&
          sha.test(observed.mergeSha ?? ''), ({mergeSha}) => ({mergeSha}));
      },
    },
  };
}
