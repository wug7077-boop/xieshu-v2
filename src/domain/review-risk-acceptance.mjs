import { communicationError, onlyFields, validateOperationKey } from './communication.mjs';
import { REVIEW_RISK_REASON_LIMIT, validateReviewRiskAcceptance } from './delivery-core.mjs';

const SHA40 = /^[a-f0-9]{40}$/;
const PLACEHOLDER_REPO = 'xieshu/placeholder';

const nonEmptyText = value => typeof value === 'string' && value.trim().length > 0;

export { REVIEW_RISK_REASON_LIMIT, validateReviewRiskAcceptance };

export function normalizeReviewRiskAcceptanceInput(input) {
  onlyFields(input, ['operationKey', 'decisionId', 'sha', 'reason'], '审查停损风险放行');
  const operationKey = validateOperationKey(input.operationKey);
  const expectedSha = typeof input.sha === 'string' && SHA40.test(input.sha) ? input.sha : '0'.repeat(40);
  const validated = validateReviewRiskAcceptance(
    {
      repository: PLACEHOLDER_REPO,
      sha: input.sha,
      decisionId: input.decisionId,
      reason: input.reason,
    },
    {repository: PLACEHOLDER_REPO, sha: expectedSha},
  );
  if (!validated.valid || !validated.decision) {
    throw communicationError(400, 'invalid-review-risk-acceptance', validated.reason ?? '风险接受决定无效');
  }
  return {
    operationKey,
    decisionId: validated.decision.decisionId,
    sha: validated.decision.sha,
    reason: validated.decision.reason,
  };
}

export function reviewRiskAcceptanceSource(actor) {
  if (actor?.role === 'user' && actor.entry === 'workbench') return 'operator-workbench';
  if (actor?.role === 'source' && nonEmptyText(actor.principal)) return 'operator-source:' + actor.principal;
  throw communicationError(403, 'scope-denied', '接入身份未获审查停损风险放行授权');
}
