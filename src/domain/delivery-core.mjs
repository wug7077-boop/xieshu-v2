import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { classifyInitialPublicationDetail, matchCreatedPublication } from './initial-publication.mjs';
import { observeMergeReceipt } from './merge-receipt.mjs';

// Later entries take precedence. The first gate in manifest order wins ties.
export const GATE_VERDICTS = Object.freeze([
  'pass', 'wait', 'reject-to-author', 'block-for-human', 'read-unavailable', 'reconcile-required',
]);

const text = value => typeof value === 'string' && value.length > 0 && value === value.trim();
const digest = value => bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))));
const SHA40 = /^[a-f0-9]{40}$/;
const SINGLE_LINE_ID = /^[^\r\n\u0000-\u001f\u007f]{1,128}$/;
const UNSAFE_REASON_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

export const DEFAULT_MAX_REVIEW_ROUNDS = 3;
export const MIN_MAX_REVIEW_ROUNDS = 1;
export const MAX_MAX_REVIEW_ROUNDS = 20;
export const REVIEW_RISK_REASON_LIMIT = 1000;
export const INITIAL_READ_UNAVAILABLE_DELAY_MS = 5_000;
export const MAX_READ_UNAVAILABLE_DELAY_MS = 60_000;
export const HISTORY_BUDGET_MAX_EVENTS = 35_000;
export const HISTORY_BUDGET_MAX_BYTES = 35_000_000;

const isPlainObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function compactActivityReceipt(receipt) {
  if (!isPlainObject(receipt)) return receipt;
  const compact = {};
  if (Object.hasOwn(receipt, 'ok')) compact.ok = receipt.ok;
  if (Object.hasOwn(receipt, 'role')) compact.role = receipt.role;
  if (Object.hasOwn(receipt, 'writer')) {
    const writer = receipt.writer;
    if (isPlainObject(writer)) {
      const compactWriter = {};
      if (Object.hasOwn(writer, 'status')) compactWriter.status = writer.status;
      if (Object.hasOwn(writer, 'holder')) compactWriter.holder = writer.holder;
      compact.writer = compactWriter;
    } else {
      compact.writer = writer;
    }
  }
  if (isPlainObject(receipt.result)) {
    const result = {};
    const rawTree = receipt.result.worktree;
    if (isPlainObject(rawTree)) {
      const worktree = {};
      if (rawTree.path !== undefined) worktree.path = rawTree.path;
      if (rawTree.branch !== undefined) worktree.branch = rawTree.branch;
      if (isPlainObject(rawTree.identity) && rawTree.identity.key !== undefined) {
        worktree.identity = {key: rawTree.identity.key};
      }
      if (Object.keys(worktree).length > 0) result.worktree = worktree;
    }
    const sessionId = receipt.result.launch?.outcome?.sessionId;
    if (sessionId !== undefined) {
      result.launch = {outcome: {sessionId}};
    }
    if (Object.keys(result).length > 0) compact.result = result;
  }
  return compact;
}

/** Trim bulky workspace prompt and launch metadata before passing task to periodic Activities. */
export function compactActivityTask(task) {
  if (!task) return undefined;
  const plan = isPlainObject(task.plan)
    ? {
        operationId: task.plan.operationId,
        ...(Object.hasOwn(task.plan, 'enableGitHooks') ? {enableGitHooks: task.plan.enableGitHooks} : {}),
      }
    : undefined;
  return {
    input: task.input,
    ...(Object.hasOwn(task, 'receipt') ? {receipt: compactActivityReceipt(task.receipt)} : {}),
    ...(plan !== undefined ? {plan} : {}),
  };
}

/** Exponential backoff for read-unavailable retries (5s -> 10s -> 20s -> 40s -> 60s). */
export function nextReadUnavailableDelayMs(
  currentDelayMs,
  {initialMs = INITIAL_READ_UNAVAILABLE_DELAY_MS, maxMs = MAX_READ_UNAVAILABLE_DELAY_MS} = {},
) {
  const current = typeof currentDelayMs === 'number' && !Number.isNaN(currentDelayMs) ? currentDelayMs : initialMs;
  return Math.min(Math.max(current, initialMs) * 2, maxMs);
}

/** Decide when an in-flight Run should stop timer retries and wait passively for recheck. */
export function isHistoryBudgetNearLimit(
  info,
  {maxEvents = HISTORY_BUDGET_MAX_EVENTS, maxBytes = HISTORY_BUDGET_MAX_BYTES} = {},
) {
  const {historyLength = 0, historySize = 0, continueAsNewSuggested = false} = info ?? {};
  return Boolean(continueAsNewSuggested) || historyLength >= maxEvents || historySize >= maxBytes;
}

export function isValidMaxReviewRounds(value) {
  return Number.isSafeInteger(value) && value >= MIN_MAX_REVIEW_ROUNDS && value <= MAX_MAX_REVIEW_ROUNDS;
}

/** Validate a maintainer's review-risk acceptance decision against the pinned circuit-broken candidate. */
export function validateReviewRiskAcceptance(decision, expected) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
    return {valid: false, reason: '风险接受决定须为 JSON 对象'};
  }
  if (!expected || typeof expected !== 'object' || !text(expected.repository) || !SHA40.test(expected.sha ?? '')) {
    return {valid: false, reason: '缺少有效的熔断目标绑定'};
  }
  const {repository, sha, decisionId, reason} = decision;
  if (typeof repository !== 'string' || repository !== expected.repository) {
    return {valid: false, reason: '风险接受决定须匹配原仓库'};
  }
  if (typeof sha !== 'string' || !SHA40.test(sha) || sha !== expected.sha) {
    return {valid: false, reason: '风险接受决定须匹配当前熔断候选的完整 40 位 SHA'};
  }
  if (!text(decisionId) || !SINGLE_LINE_ID.test(decisionId)) {
    return {valid: false, reason: '决定 ID 须为 128 字符以内的非空单行标识'};
  }
  if (typeof reason !== 'string' || !reason.trim() || reason.length > REVIEW_RISK_REASON_LIMIT ||
      UNSAFE_REASON_CONTROL.test(reason) || (typeof reason.isWellFormed === 'function' && !reason.isWellFormed())) {
    return {valid: false, reason: `风险接受理由须为不超过 ${REVIEW_RISK_REASON_LIMIT} 字符的非空安全文本`};
  }
  return {
    valid: true,
    decision: {
      repository,
      sha,
      decisionId,
      reason: reason.trim(),
    },
  };
}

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

export function sameGateTarget(left, right) {
  return !!left && !!right && left.pr === right.pr && targetTextFields.every(field => left[field] === right[field]);
}

export function validGateTarget(target) {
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
  if (!validGateTarget(target) || !text(result?.evidenceId) || !sameGateTarget(result, target)) return false;
  if (result.expiresAt === undefined) return true;
  const expiry = millis(result.expiresAt);
  const current = millis(now);
  return Number.isFinite(expiry) && Number.isFinite(current) && current < expiry;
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
  if (!validGateTarget(target)) return {verdict: 'block-for-human', reason: 'invalid-gate-target'};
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
  if (!validGateTarget(target) || !text(baseBranch) || !text(marker)) {
    return {verdict: 'block-for-human', reason: 'invalid-publication-binding'};
  }
  if (pull === undefined || remoteHead === undefined) return {verdict: 'read-unavailable'};
  const detail = classifyInitialPublicationDetail(pull, {...target, baseBranch, marker}, target.pr ?? undefined);
  return readbackOutcome(matchCreatedPublication(detail, target.sha, remoteHead));
}

/** Verify a merge receipt for the approved PR and exact candidate. */
export function evaluateMergeReadback({target, baseBranch, marker, pull}) {
  if (!validGateTarget(target) || target.pr === null || !text(baseBranch) || !text(marker)) {
    return {verdict: 'block-for-human', reason: 'invalid-merge-binding'};
  }
  if (pull === undefined) return {verdict: 'read-unavailable'};
  return readbackOutcome(observeMergeReceipt({...target, baseBranch, marker, pull}));
}

/** Only an explicit pre-write read failure proves the rerun was never sent. */
export function gateFailureVerdict(error, fallback) {
  for (let cause = error, depth = 0; cause && depth < 8; cause = cause.cause, depth++) {
    if (cause.type === 'VerificationRerunReadUnavailable') return 'read-unavailable';
    if (cause.type === 'VerificationRerunUncertain') return 'reconcile-required';
  }
  return fallback;
}

export function evaluateReviewFeedback(target, review, {respectSeverity = true} = {}) {
  if (!validGateTarget(target)) return {verdict: 'block-for-human', reason: 'invalid-review-binding'};
  if (review === undefined) return {verdict: 'read-unavailable'};
  if (review === null) return {verdict: 'pass'};
  if (review.sha !== target.sha || review.selectedSha !== target.sha) {
    return {verdict: 'wait', reason: 'review-target-changed'};
  }
  if (!review.enabled) return {verdict: 'block-for-human', reason: 'review-disabled'};
  if (review.status !== 'completed') return {verdict: 'wait', reason: 'review-pending'};
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const rejected = respectSeverity ? findings.some(item => item?.severity !== 'advisory') : findings.length > 0;
  if (rejected) return {verdict: 'reject-to-author', reason: 'review-findings'};
  return {verdict: 'pass'};
}

/** The epoch is the original Run ID. Each Run starts its stream at sequence 1. */
export function transitionEvent(stream, epoch, sequence, kind, payload) {
  if (![stream, epoch, kind].every(text) || !Number.isSafeInteger(sequence) || sequence < 1 ||
      !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('交付跃迁缺少流、Run、序号、类型或载荷');
  }
  return {stream, epoch, sequence, kind, payload};
}

export function deliveryWorkItemId(revision, stage, gateId, condition, next) {
  return 'delivery:' + digest([revision, stage, gateId, condition, next]);
}

function blocked(reason) {
  return {status: 'blocked', reason};
}

/** Identify an existing Update or business operation before applying any decision. */
export function continuationReplay(byUpdateId, byOperation, action, command, updateId) {
  const {id, sessionId, commandKey, operationKey, sequence, outcome} = command;
  const key = JSON.stringify([action, commandKey]);
  const binding = JSON.stringify([key, sessionId, id, operationKey, sequence, outcome]);
  const previous = byUpdateId.get(updateId) ?? byOperation.get(key);
  return {key, binding, ...(previous && {
    response: previous.binding === binding ? previous.response : blocked('continuation-command-conflict'),
  })};
}

export function claimContinuation(state, command, at) {
  if (!state.sessionId || command.sessionId !== state.sessionId) return blocked('continuation-session-mismatch');
  const item = state.items.find(item => item.id === command.id);
  if (!item) return blocked('continuation-item-not-found');
  if (item.result) return {status: 'settled', result: item.result};
  if (item.claim) return {status: 'already-claimed', claim: item.claim, item, canProceed: item.ready && state.mode === 'active'};
  if (state.mode !== 'active' || !item.ready) return blocked('continuation-not-ready');
  const operationKey = 'continuation-' + digest([state.runId, state.sessionId, item.id, command.commandKey]);
  const claim = {operationKey, at, ...(item.answerSequence && {answerSequence: item.answerSequence})};
  return {status: 'claimed', claim, item: {...item, claim}};
}

export function finishContinuation(state, command, observed) {
  if (!state.sessionId || command.sessionId !== state.sessionId) return blocked('continuation-session-mismatch');
  const item = state.items.find(item => item.id === command.id);
  if (!item?.claim || item.claim.operationKey !== command.operationKey ||
      !Number.isSafeInteger(command.sequence) || command.sequence < 1 ||
      !['completed', 'blocked'].includes(command.outcome)) return blocked('continuation-result-mismatch');
  if (item.result) {
    return item.result.sequence === command.sequence && item.result.outcome === command.outcome
      ? {status: 'settled', result: item.result} : blocked('continuation-result-conflict');
  }
  if (item.disposition) return blocked(item.disposition);
  if (observed === undefined) return {status: 'read-result', claim: item.claim};
  if (observed?.sequence !== command.sequence || observed.operationKey !== item.claim.operationKey ||
      observed.sessionId !== state.sessionId || !text(observed.eventId)) return blocked('continuation-result-not-recorded');
  return {status: 'settled', result: {...observed, outcome: command.outcome}};
}
