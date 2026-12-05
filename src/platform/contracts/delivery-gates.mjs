import { createHash } from 'node:crypto';
import { classifyInitialPublicationDetail, matchCreatedPublication } from '../../domain/initial-publication.mjs';
import { observeMergeReceipt } from '../../domain/merge-receipt.mjs';

// Later entries take precedence. The first gate in manifest order wins ties.
export const GATE_VERDICTS = Object.freeze([
  'pass', 'wait', 'reject-to-author', 'block-for-human', 'read-unavailable', 'reconcile-required',
]);

const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Pin the declared order and hash a canonical projection of each entry. */
export function parseGateManifest(entries) {
  if (!Array.isArray(entries)) throw new TypeError('门禁清单必须是有序数组');
  const ids = new Set();
  const pinned = Array.from(entries, entry => {
    const {timing, id, kind, implementationVersion, paramsDigest} = entry ?? {};
    if (![timing, id, implementationVersion, paramsDigest].every(text) || !['readonly', 'side-effect'].includes(kind)) {
      throw new TypeError('门禁条目必须包含阶段、ID、类型、实现版本及参数摘要');
    }
    if (ids.has(id)) throw new TypeError(`门禁 ID 重复：${id}`);
    ids.add(id);
    return Object.freeze({timing, id, kind, implementationVersion, paramsDigest});
  });
  return Object.freeze({entries: Object.freeze(pinned), manifestDigest: digest(pinned)});
}

const targetTextFields = ['repository', 'branch', 'sha', 'baseSha', 'policyDigest'];

function validTarget(target) {
  return !!target && targetTextFields.every(field => text(target[field])) &&
    (target.pr === null || Number.isSafeInteger(target.pr) && target.pr > 0);
}

function millis(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    return Date.parse(value);
  }
  return NaN;
}

export function isGateEvidenceValid(result, target, now) {
  if (!validTarget(target) || !text(result?.evidenceId) || result.pr !== target.pr ||
      !targetTextFields.every(field => result[field] === target[field])) return false;
  if (result.expiresAt === undefined) return true;
  const expiry = millis(result.expiresAt);
  const current = millis(now);
  return Number.isFinite(expiry) && Number.isFinite(current) && current < expiry;
}

export function separatedGateOperationKey({instanceId, stage, provider, repository, pr, branch, targetSha, baseSha, policyDigest, round}) {
  if (![instanceId, stage, provider].every(text) || !validTarget({repository, pr, branch, sha: targetSha, baseSha, policyDigest}) ||
      !Number.isSafeInteger(round) || round < 0) throw new TypeError('副作用门禁操作键缺少有效绑定');
  return `delivery-gate:${digest([instanceId, stage, provider, repository, pr, branch, targetSha, baseSha, policyDigest, round])}`;
}

export function normalizeGateOutcome(gate, outcome, target, now) {
  if (!GATE_VERDICTS.includes(outcome?.verdict)) return {verdict: 'read-unavailable', reason: 'invalid-gate-outcome'};
  if (gate.kind === 'readonly' && !['read-unavailable', 'reconcile-required'].includes(outcome.verdict) &&
      !isGateEvidenceValid(outcome, target, now)) return {verdict: 'read-unavailable', reason: 'invalid-gate-evidence'};
  return outcome;
}

/** `outcomes` is keyed by gate ID. Use `target.stage` to select a timing in a multi-stage manifest. */
export function evaluateSeparatedGateStage(manifest, outcomes, target, now) {
  const ordered = [];
  let deciding = {verdict: 'pass'};
  for (const gate of manifest.entries) {
    if (target.stage !== undefined && gate.timing !== target.stage) continue;
    const outcome = Object.hasOwn(outcomes, gate.id)
      ? normalizeGateOutcome(gate, outcomes[gate.id], target, now)
      : {verdict: 'wait', reason: 'gate-not-evaluated'};
    const result = {...outcome, gateId: gate.id};
    ordered.push(result);
    if (GATE_VERDICTS.indexOf(result.verdict) > GATE_VERDICTS.indexOf(deciding.verdict)) deciding = result;
  }
  return {...deciding, outcomes: ordered};
}

/** Check stage entry against the frozen policy before using any provider. */
export function evaluateGateAdmission(manifest, target, expectedManifestDigest = manifest?.manifestDigest) {
  if (!validTarget(target)) return {verdict: 'block-for-human', reason: 'invalid-gate-target'};
  try {
    const pinned = parseGateManifest(manifest?.entries);
    if (pinned.manifestDigest === manifest.manifestDigest && pinned.manifestDigest === expectedManifestDigest) {
      return {verdict: 'pass', manifest: pinned};
    }
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  return {verdict: 'block-for-human', reason: 'gate-manifest-mismatch'};
}

function readbackOutcome(observation) {
  if (observation.status === 'confirmed') return {verdict: 'pass', receipt: observation};
  return {verdict: observation.status === 'conflict' ? 'block-for-human' : 'reconcile-required',
    reason: observation.reason};
}

/** Check a published candidate against the original PR and an independent remote ref observation. */
export function evaluateCandidatePublication({target, baseBranch, marker, pull, remoteHead}) {
  if (!validTarget(target) || !text(baseBranch) || !text(marker)) {
    return {verdict: 'block-for-human', reason: 'invalid-publication-binding'};
  }
  if (pull === undefined || remoteHead === undefined) return {verdict: 'read-unavailable'};
  const detail = classifyInitialPublicationDetail(pull, {...target, baseBranch, marker}, target.pr ?? undefined);
  return readbackOutcome(matchCreatedPublication(detail, target.sha, remoteHead));
}

/** Verify a merge receipt for the approved PR and exact candidate. */
export function evaluateMergeReadback({target, baseBranch, marker, pull}) {
  if (!validTarget(target) || target.pr === null || !text(baseBranch) || !text(marker)) {
    return {verdict: 'block-for-human', reason: 'invalid-merge-binding'};
  }
  if (pull === undefined) return {verdict: 'read-unavailable'};
  return readbackOutcome(observeMergeReceipt({...target, baseBranch, marker, pull}));
}
