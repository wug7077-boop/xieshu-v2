export function sliceDeliveryTarget(input, sha, reportId = input.workflowId + ':' + sha) {
  const {repository, branch, baseSha, profileDigest} = input;
  return {repository, pr: null, branch, sha, baseSha, policyDigest: profileDigest, reportId};
}
