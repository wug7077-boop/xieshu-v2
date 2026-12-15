import {canVerifyChildMerge} from '../domain/issue-continuation.mjs';
import {issueTaskId} from '../domain/issue-task.mjs';
import {observeMergeReceipt, pullRequestMarker} from '../domain/merge-receipt.mjs';
import {api} from '../github/api.mjs';

export function childMergeSummary(repository, evidence, pull) {
  const {issue, runId, pr, baseBranch, sha, mergeSha} = evidence;
  const workflowId = issueTaskId(repository, issue);
  const receipt = observeMergeReceipt({repository, baseBranch, branch: 'xieshu/' + workflowId,
    pr, sha, marker: pullRequestMarker(workflowId), pull});
  if (receipt.status !== 'confirmed' || receipt.mergeSha !== mergeSha) {
    throw new Error(`子单 #${issue} 的合并回执未通过核对（${receipt.reason ?? 'merge-sha-mismatch'}），待办保留。`);
  }
  return [
    `子单 #${issue} 核对通过，${repository} 的 PR #${pr} 已合入 ${baseBranch}。`,
    `原 Run ${runId}`, `候选 SHA ${sha}`, `合并 SHA ${mergeSha}`,
  ].join('\n');
}

// Only the original agent runs this command. The Workflow still owns the claim and result.
export async function verifyChildMerge({client, actor, threadId, repository, id, request = api}) {
  const status = await client.continuation(threadId);
  const item = status.items?.find(entry => entry.id === id);
  if (item?.kind === 'child' && item.step?.action === 'verify-merge' && item.result) {
    return {status: 'settled', result: item.result};
  }
  if (status.mode !== 'active' || !canVerifyChildMerge(item)) {
    throw new Error('只可核对已就绪、绑定原 Run 和目标分支的子单合入待办。');
  }
  const claimed = await client.changeContinuation(threadId, 'claim', {id});
  if (claimed.status === 'settled') return claimed;
  if (!(claimed.status === 'claimed' || (claimed.status === 'already-claimed' && claimed.canProceed)) ||
      !canVerifyChildMerge(claimed.item)) throw new Error(claimed.reason ?? '暂无法确认原认领，请回读续办状态。');

  const {operationKey} = claimed.claim;
  const {evidence} = claimed.item;
  const pull = await request(repository, 'pulls/' + evidence.pr);
  const summary = childMergeSummary(repository, evidence, pull);
  // A previous attempt may have recorded the message but lost the result receipt.
  const prior = claimed.status === 'already-claimed' &&
    (await client.view(threadId, actor)).events.find(event => event.operationKey === operationKey);
  if (prior && (prior.type !== 'message.recorded' || prior.actor.session !== actor.session || prior.message.text !== summary)) {
    throw new Error('原认领键已有其他结果，请核对原事件后按原键回传。');
  }
  const {sequence} = prior || await client.message(threadId, {operationKey, text: summary}, actor);
  const result = await client.changeContinuation(threadId, 'result', {id, operationKey, sequence, outcome: 'completed'});
  if (result.status !== 'settled') throw new Error(result.reason ?? '结果未确认，请沿原待办重试。');
  return {...result, summary};
}
