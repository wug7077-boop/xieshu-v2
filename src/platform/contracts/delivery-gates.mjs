import { createHash } from 'node:crypto';
import { validGateTarget } from '../../domain/delivery-core.mjs';

export {
  GATE_VERDICTS, evaluateCandidatePublication, evaluateGateAdmission, evaluateMergeReadback,
  evaluateSeparatedGateStage, isGateEvidenceValid, normalizeGateOutcome, parseGateManifest,
} from '../../domain/delivery-core.mjs';

const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function separatedGateOperationKey({instanceId, stage, provider, repository, pr, branch, targetSha, baseSha, policyDigest, round}) {
  if (![instanceId, stage, provider].every(text) || !validGateTarget({repository, pr, branch, sha: targetSha, baseSha, policyDigest}) ||
      !Number.isSafeInteger(round) || round < 0) throw new TypeError('副作用门禁操作键缺少有效绑定');
  return `delivery-gate:${digest([instanceId, stage, provider, repository, pr, branch, targetSha, baseSha, policyDigest, round])}`;
}
