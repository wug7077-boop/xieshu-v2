import { isDeepStrictEqual } from 'node:util';
import { communicationError, normalizeSessionId, onlyFields } from './communication.mjs';
import {
  DEFAULT_AGENT,
} from '../platform/contracts/agent-profiles.mjs';
import { isValidMaxReviewRounds, MAX_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS } from '../platform/contracts/platform-settings.mjs';

export const DEFAULT_ISSUE_REVIEW_AGENT = DEFAULT_AGENT;

export const REVIEW_REPORT_SUBJECT = '协枢 Reviewer 结论';
export { REVIEW_WORKSPACE_ROLE } from './issue-task.mjs';
export const REVIEW_CRITERION_LIMIT = 300;
export const REVIEW_TEXT_LIMIT = 1000;
export const REVIEW_LIST_LIMIT = 30;
export const REVIEW_FINDING_SIDES = Object.freeze(['base', 'candidate']);
export const REVIEW_FINDING_SEVERITIES = Object.freeze(['blocking', 'advisory']);
export const DEFAULT_REVIEW_FINDING_SEVERITY = 'blocking';
export { DEFAULT_MAX_REVIEW_ROUNDS, isValidMaxReviewRounds, MAX_MAX_REVIEW_ROUNDS, MIN_MAX_REVIEW_ROUNDS }
  from '../platform/contracts/platform-settings.mjs';

export function normalizeMaxReviewRounds(value) {
  if (!isValidMaxReviewRounds(value)) {
    throw communicationError(
      422,
      'invalid-review-rounds',
      `发布前审查停损轮次须为 ${MIN_MAX_REVIEW_ROUNDS} 至 ${MAX_MAX_REVIEW_ROUNDS} 的安全整数`,
      {field: 'maxReviewRounds', min: MIN_MAX_REVIEW_ROUNDS, max: MAX_MAX_REVIEW_ROUNDS},
    );
  }
  return value;
}

export function reviewFindingSeverity(item) {
  return item?.severity === 'advisory' ? 'advisory' : DEFAULT_REVIEW_FINDING_SEVERITY;
}

export function isBlockingReviewFinding(item) {
  return reviewFindingSeverity(item) === 'blocking';
}

export function partitionReviewFindings(findings = []) {
  const blocking = [];
  const advisory = [];
  if (!Array.isArray(findings)) return {blocking, advisory};
  for (const item of findings) {
    if (isBlockingReviewFinding(item)) blocking.push(item);
    else advisory.push(item);
  }
  return {blocking, advisory};
}

function canonicalReviewFinding(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
  return item.severity === undefined ? {...item, severity: DEFAULT_REVIEW_FINDING_SEVERITY} : item;
}

function canonicalReviewConclusion(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Array.isArray(value.findings)) return value;
  return {...value, findings: value.findings.map(canonicalReviewFinding)};
}

export function sameReviewConclusion(left, right) {
  return isDeepStrictEqual(canonicalReviewConclusion(left), canonicalReviewConclusion(right));
}

function validReviewText(value, limit = REVIEW_TEXT_LIMIT) {
  return typeof value === 'string' && value.length <= limit && Boolean(value.trim()) &&
    !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(value);
}

function reviewText(value, label, limit = REVIEW_TEXT_LIMIT) {
  if (!validReviewText(value, limit)) {
    const actual = typeof value === 'string' ? value.length : null;
    throw communicationError(400, 'invalid-review-text',
      `${label}须为不超过 ${limit} 字符的非空文本${actual === null ? '' : `（当前 ${actual} 字符）`}`,
      {field: label, limit, ...(actual !== null && {actual})});
  }
  return value.trim();
}

export function normalizeReviewOptions(input) {
  const {mode = 'full', required, source} = onlyFields(input, ['mode', 'required', 'source'], '审查选项');
  if (!['full', 'focused'].includes(mode) || (required !== undefined && typeof required !== 'boolean') ||
      (mode === 'focused' && (required !== undefined || source !== undefined))) {
    throw communicationError(400, 'invalid-review-options', '定向审查只指定 mode，完整审查可附来源与是否必审');
  }
  const origin = source === undefined ? undefined : reviewText(source, '拟交付版本来源', 500);
  if (origin?.includes('\n')) throw communicationError(400, 'invalid-review-options', '拟交付版本来源须为单行');
  return {mode, ...(required !== undefined && {required}), ...(origin && {source: origin})};
}

function list(value, label, min, normalize, limit = REVIEW_LIST_LIMIT) {
  if (!Array.isArray(value) || value.length < min || value.length > limit) {
    throw communicationError(400, 'invalid-review-conclusion',
      `${label}须为 ${min} 至 ${limit} 项的清单`, {field: label, limit, min});
  }
  return value.map((item, index) => normalize(item, index));
}

// The frozen card determines coverage, irrespective of report order. A failed
// or unverified check must never reach the no-blocking-findings pass branch.
export function validReviewChecks(checks, expectedCriteria, findings) {
  if (!Array.isArray(checks) || !checks.length || !Array.isArray(findings)) return false;
  const required = new Set(expectedCriteria);
  if (required.size ? checks.length !== required.size : checks.length > REVIEW_LIST_LIMIT) return false;
  const seen = new Set();
  const blocking = findings.some(isBlockingReviewFinding);
  for (const check of checks) {
    if (!validReviewText(check?.criterion, REVIEW_CRITERION_LIMIT) || !validReviewText(check.evidence)) return false;
    const criterion = check.criterion.trim();
    if (seen.has(criterion) || (required.size && !required.has(criterion))) return false;
    if (check.result !== 'pass' && !(blocking && ['fail', 'unknown'].includes(check.result))) return false;
    seen.add(criterion);
  }
  return true;
}

function finding(input, index = 0) {
  const {path, line, side = 'candidate', severity = DEFAULT_REVIEW_FINDING_SEVERITY, trigger, impact, evidence, counterevidence} = onlyFields(input,
    ['path', 'line', 'side', 'severity', 'trigger', 'impact', 'evidence', 'counterevidence'], '审查发现');
  const file = reviewText(path, '改动文件', 1000);
  if (/[\n\\]/u.test(file) || file.split('/').some(part => !part || part === '.' || part === '..')) {
    throw communicationError(400, 'invalid-review-location', '审查发现须定位到差异中的文件和正整数行号',
      {field: `findings[${index}].path`, actual: file});
  }
  if (!Number.isSafeInteger(line) || line < 1) {
    throw communicationError(400, 'invalid-review-location', '审查发现须定位到差异中的文件和正整数行号',
      {field: `findings[${index}].line`, actual: line});
  }
  if (!REVIEW_FINDING_SIDES.includes(side)) {
    throw communicationError(400, 'invalid-review-side', '审查发现的 side 须为 base 或 candidate',
      {field: `findings[${index}].side`, actual: side});
  }
  if (!REVIEW_FINDING_SEVERITIES.includes(severity)) {
    throw communicationError(400, 'invalid-review-severity', '审查发现严重度须为 blocking 或 advisory',
      {field: `findings[${index}].severity`, actual: severity});
  }
  return {path: file, line, side, severity, trigger: reviewText(trigger, '触发条件'), impact: reviewText(impact, '实际影响'),
    evidence: reviewText(evidence, '复现或调用链证据'), counterevidence: reviewText(counterevidence, '反证核对结果')};
}

export function normalizeReviewConclusion(input, delegation, expectedCriteria = []) {
  const {delegationId, sessionId, sha, checks, findings, dismissed = []} = onlyFields(input,
    ['delegationId', 'sessionId', 'sha', 'checks', 'findings', 'dismissed'], 'Reviewer 结论');
  if (!delegation.scope.review || delegationId !== delegation.operationId ||
      normalizeSessionId(sessionId) !== delegation.assignee.sessionId.toLowerCase()) {
    throw communicationError(403, 'review-owner-mismatch', '审查结论的成员或委托与原派发不符');
  }
  if (sha !== delegation.scope.baseSha) {
    throw communicationError(422, 'wrong-review-sha', '审查结论须对应原委托的完整候选 SHA');
  }
  return {delegationId, sessionId: delegation.assignee.sessionId, sha,
    checks: list(checks, '逐项核对', 1, item => {
      const {criterion, result, evidence} = onlyFields(item, ['criterion', 'result', 'evidence'], '验收核对');
      return {criterion: reviewText(criterion, '验收项或审查目标', REVIEW_CRITERION_LIMIT), result: reviewText(result, '实际结果'),
        evidence: reviewText(evidence, '核对证据')};
    }, Math.max(REVIEW_LIST_LIMIT, expectedCriteria.length)),
    findings: list(findings, '审查发现', 0, finding),
    dismissed: list(dismissed, '已排除的怀疑', 0, item => {
      const {suspicion, evidence} = onlyFields(item, ['suspicion', 'evidence'], '已排除的怀疑');
      return {suspicion: reviewText(suspicion, '怀疑'), evidence: reviewText(evidence, '排除证据')};
    }),
  };
}
