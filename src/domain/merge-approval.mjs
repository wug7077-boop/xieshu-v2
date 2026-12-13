import { communicationError, onlyFields, validateOperationKey } from './communication.mjs';

export const ISSUE_INTAKE_WORKFLOW_PATTERN = /^issue-([1-9]\d*)-[a-f0-9]{24}-intake$/;
// 同时满足 packages/experiment-records/src/delivery-event.mjs 的 ID 正则与单行 128 字符上限。
export const MERGE_DECISION_ID_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
export const MERGE_SHA_PATTERN = /^[a-f0-9]{40}$/;

const nonEmptyText = value => typeof value === 'string' && value.trim().length > 0;

export function approvalTaskWorkflowId(workflowId) {
  return ISSUE_INTAKE_WORKFLOW_PATTERN.test(workflowId)
    ? workflowId.slice(0, -'-intake'.length)
    : workflowId;
}

export function buildMergeApprovalRecord({workflowId, repository, pr, sha, decisionId, source}) {
  return {
    action: 'merge',
    workflowId: approvalTaskWorkflowId(workflowId),
    repository,
    pr,
    sha,
    decisionId,
    source,
  };
}

export function isValidMergeApprovalFields(approval, {strictDecisionId = false} = {}) {
  const {repository, pr, sha, decisionId, source} = approval ?? {};
  const validDecisionId = strictDecisionId
    ? typeof decisionId === 'string' && MERGE_DECISION_ID_PATTERN.test(decisionId)
    : nonEmptyText(decisionId);
  return nonEmptyText(repository) &&
    Number.isSafeInteger(pr) && pr > 0 &&
    typeof sha === 'string' && MERGE_SHA_PATTERN.test(sha) &&
    validDecisionId &&
    nonEmptyText(source);
}

export function matchesMergeApprovalRecord(record, workflowId, approval, options = {}) {
  if (!isValidMergeApprovalFields(approval, options)) return false;
  const expected = buildMergeApprovalRecord({workflowId, ...approval});
  return Boolean(record) && typeof record === 'object' &&
    Object.entries(expected).every(([key, value]) => record[key] === value);
}

export function normalizeMergeApprovalInput(input) {
  onlyFields(input, ['operationKey', 'decisionId', 'pr', 'sha'], '合并批准');
  const operationKey = validateOperationKey(input.operationKey);
  if (typeof input.decisionId !== 'string' || !MERGE_DECISION_ID_PATTERN.test(input.decisionId)) {
    throw communicationError(400, 'invalid-decision-id', '决定 ID 须为 1 至 128 位字母、数字或 . _ : -');
  }
  if (!Number.isSafeInteger(input.pr) || input.pr <= 0) {
    throw communicationError(400, 'invalid-pr', 'PR 编号须为正整数');
  }
  if (typeof input.sha !== 'string' || !MERGE_SHA_PATTERN.test(input.sha)) {
    throw communicationError(400, 'invalid-sha', '候选 SHA 须为完整 40 位小写十六进制提交哈希');
  }
  return {
    operationKey,
    decisionId: input.decisionId,
    pr: input.pr,
    sha: input.sha,
  };
}

export function mergeApprovalSource(actor) {
  if (actor?.role === 'user' && actor.entry === 'workbench') return 'operator-workbench';
  if (actor?.role === 'source' && nonEmptyText(actor.principal)) return 'operator-source:' + actor.principal;
  throw communicationError(403, 'scope-denied', '接入身份未获合并批准授权');
}
