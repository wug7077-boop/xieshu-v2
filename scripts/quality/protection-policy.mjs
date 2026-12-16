// Local rehearsal only. An operator supplies the pin, trusted shadow receipt,
// intended head and identities. Nothing here authenticates a hosted reviewer.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const unique = rows => Array.isArray(rows) && rows.every(row => typeof row === 'string' && row.trim()) &&
  rows.length === new Set(rows).size;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const identity = value => typeof value === 'string' && /^[\w-]+$/.test(value) && value.toLowerCase();

export function evaluateProtection({policy, report, author, head, review}) {
  if (policy.schemaVersion !== 1 || !['observe', 'enforce'].includes(policy.mode) ||
      !/^[\w.-]+\/[\w.-]+$/.test(policy.repository) || !sha(policy.baselineSha) ||
      !digest(policy.baselineDigest) || !unique(policy.protectedIds) || !policy.protectedIds.length ||
      (policy.requireExpiry !== undefined && typeof policy.requireExpiry !== 'boolean') ||
      !unique(policy.watch) || !unique(policy.reviewers) || !policy.reviewers.every(identity) ||
      !identity(author) || !sha(head)) throw new Error('独立策略、候选或作者无效');
  const {repository, baselineSha, baselineDigest, mode} = policy;
  const evidenceDigest = hash({policy, report, author: identity(author), head});
  function outcome(status) {
    return {mode, repository, baselineSha, head, runId: report.runId, evidenceDigest, status,
      wouldBlock: mode === 'enforce' && !['observed', 'reviewed'].includes(status),
      retestIds: unique(report.retestIds) ? report.retestIds : policy.protectedIds};
  }
  if (report.schemaVersion !== 1 || report.mode !== 'baseline-shadow' || report.repository !== repository ||
      report.baselineSha !== baselineSha || report.baselineDigest !== baselineDigest || report.headSha !== head ||
      typeof report.runId !== 'string' || !report.runId || !report.wholeFiles ||
      !['observed', 'review', 'gap'].includes(report.verdict) || !Array.isArray(report.findings) ||
      !['expected','discovered','selected','executed','passed'].every(key => unique(report[key])) ||
      !policy.protectedIds.every(id => report.expected.includes(id))) return outcome('unavailable');

  const watched = report.watched ?? [];
  if (!Array.isArray(watched) || !unique(watched.map(row => row.file)) ||
      !policy.watch.every(file => watched.some(item => item.file === file && digest(item.baselineDigest))) ||
      watched.some(row => !digest(row.baselineDigest) || !(row.candidateDigest === null || digest(row.candidateDigest)))) {
    return outcome('unavailable');
  }
  // A review can resolve a change in a test or fixture. It cannot substitute for a run.
  const relevant = !unique(report.retestIds) || !report.retestIds.length ||
    report.retestIds.some(id => policy.protectedIds.includes(id));
  // A contradictory summary must not turn a recorded execution failure into
  // an approvable fixture change. Keep unrelated IDs outside this rollout.
  const failed = report.findings.some(item => item?.code === 'file-failed' ? relevant :
    policy.protectedIds.includes(item?.id) &&
      (['not-selected', 'not-discovered'].includes(item.code) || /^result-/.test(item.code)));
  if (failed || (relevant && report.verdict === 'gap') || policy.protectedIds.some(id =>
    !['discovered','selected','executed','passed'].every(key => report[key].includes(id)))) return outcome('gap');
  if ((!relevant || (!report.findings.length && report.verdict === 'observed')) &&
      watched.every(row => row.baselineDigest === row.candidateDigest)) return outcome('observed');
  if (!review) return outcome('review');
  const reviewer = identity(review.reviewer);
  if (!reviewer || reviewer === identity(author) || !policy.reviewers.some(person => identity(person) === reviewer) ||
      review.evidenceDigest !== evidenceDigest || review.repository !== repository || review.headSha !== head ||
      review.runId !== report.runId || review.decision !== 'approve' ||
      typeof review.reason !== 'string' || !review.reason.trim()) return outcome('review-invalid');
  // A supplied deadline applies even for legacy policies. Re-evaluate it on
  // each use of the receipt, without accepting a clock from the review file.
  if (policy.requireExpiry || review.expiresAt !== undefined) {
    const {expiresAt} = review;
    if (typeof expiresAt !== 'string' || expiresAt.length !== 24) return outcome('review-invalid');
    const end = Date.parse(expiresAt);
    if (!Number.isFinite(end) || new Date(end).toISOString() !== expiresAt) return outcome('review-invalid');
    if (end <= Date.now()) return outcome('review-expired');
  }
  return outcome('reviewed');
}

if (import.meta.main) {
  try {
    const {values} = parseArgs({options: Object.fromEntries(['policy', 'report', 'review', 'author', 'head']
      .map(key => [key, {type: 'string'}]))});
    const read = key => JSON.parse(readFileSync(values[key], 'utf8'));
    const result = evaluateProtection({...values, policy: read('policy'), report: read('report'),
      review: values.review ? read('review') : undefined});
    console.log(JSON.stringify(result, null, 2));
    if (result.wouldBlock) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
