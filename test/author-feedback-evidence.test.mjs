import { putSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ApplicationFailure, Context } from '@temporalio/activity';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { reconcileFeedback, sendFeedback } from '../src/agents/orca.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import {
  analyzeRepairRepeat,
  appendRepairHistory,
  boundFeedbackText,
  buildRepairMemoryEntry,
  compactReviewFindings,
  DEFAULT_PATH_GATE_LIMITS,
  DEFAULT_REPAIR_MEMORY_LIMIT,
  DEFAULT_REVIEW_FINDING_LIMITS,
  formatRepairHistoryBlock,
  formatReviewFeedbackBlock,
  formatReviewSummary,
  normalizePathGateDetail,
} from '../src/domain/author-feedback.mjs';
import { parseGateManifest } from '../src/domain/delivery-core.mjs';
import { issueTaskId, taskApprovalFile } from '../src/domain/issue-task.mjs';

const repository = 'acme/feedback-demo';
const issue = 77;
const threadId = issueTaskId(repository, issue);
const workflowId = threadId + '-intake';
const runId = 'run-feedback-evidence-1';
const sessionId = '00000000-0000-4000-8000-000000000077';
const reviewerSessionId = '00000000-0000-4000-8000-000000000088';
const workspaceIdentity = 'wt2:local:00000000-0000-4000-8000-000000000099';
const branch = 'xieshu/' + threadId;
const baseSha = '1'.repeat(40);
const policyVersion = '2'.repeat(64);
const profileDigest = '3'.repeat(64);
const pathPolicyDigest = '4'.repeat(64);
const profile = {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['src/app.mjs']};

const digest = payload => createHash('sha256').update(JSON.stringify(payload)).digest('hex');
const pinAt = (entry, implementationVersion) => ({
  ...entry,
  implementationVersion,
  paramsDigest: digest([entry.id, implementationVersion]),
});

const legacyV1Manifest = parseGateManifest(issueDeliveryManifest.entries.map(entry => pinAt(entry, 'v1')));
const legacyRerunV2Manifest = parseGateManifest(
  legacyV1Manifest.entries.map(entry => entry.id === 'verified-rerun' ? pinAt(entry, 'v2') : entry),
);
const legacyReviewV2Manifest = parseGateManifest(
  issueDeliveryManifest.entries.map(entry =>
    ['candidate-review', 'merge-review', 'author-feedback'].includes(entry.id) ? pinAt(entry, 'v2') : entry),
);
const legacyReviewV3Manifest = parseGateManifest(
  issueDeliveryManifest.entries.map(entry =>
    ['candidate-review', 'merge-review'].includes(entry.id) ? pinAt(entry, 'v3')
      : entry.id === 'author-feedback' ? pinAt(entry, 'v2') : entry),
);

function git(args, cwd) {
  return execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();
}

function makeFinding(index, overrides = {}) {
  return {
    path: `src/file-${index}.mjs`,
    line: 10 + index,
    side: index % 2 === 0 ? 'base' : 'candidate',
    trigger: `trigger condition ${index}`,
    impact: `impact description ${index}`,
    evidence: `evidence trace ${index}`,
    counterevidence: `counterevidence check ${index}`,
    ...overrides,
  };
}

async function createFixture(t, {manifest = issueDeliveryManifest, githubMethods = {}, orcaSend = null, collectReviewMail = null, advanceReview = undefined} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xs-feedback-evidence-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const tree = path.join(root, 'worktree');
  const stateRoot = path.join(root, 'state');
  const filename = path.join(root, 'registry.sqlite');
  execFileSync('git', ['init', '-b', branch, tree], {encoding: 'utf8'});
  git(['config', 'user.email', 'test@example.invalid'], tree);
  git(['config', 'user.name', 'Test'], tree);
  await writeFile(path.join(tree, 'app.mjs'), 'export const ok = true;\n');
  git(['add', 'app.mjs'], tree);
  git(['commit', '-m', 'candidate'], tree);
  const sha = git(['rev-parse', 'HEAD'], tree);

  const store = openProjectStore(filename);
  store.put({profile, state: 'active', onboardPlan: 'plan-1'});
  store.putOperation(repository, {
    id: workflowId, workflowId, runId, engineVersion: 'v2',
    type: 'issueTaskIntake', state: 'reserved', onboardPlan: 'plan-1',
  });
  store.putCommunicationThread({
    threadId, repository, issue, sessionId,
    continuation: {intakeRunId: runId, sessionId, workspaceIdentity},
  });
  putSetting(store, 'review.dispatchEnabled', true, {repository: repository});
  store.close();

  const sentBodies = [];
  const orcaHistory = [];
  const commandRunner = async (exe, args, options) => {
    if (exe === 'git') {
      if (args[0] === 'remote') return {stdout: `git@github.com:${repository}.git\n`};
      return {stdout: execFileSync(exe, args, {...options, encoding: 'utf8'})};
    }
    if (args[0] === 'worktree' && args[1] === 'show') {
      return JSON.stringify({ok: true, result: {worktree: {
        id: 'repo::worktree', identity: {key: workspaceIdentity}, repoId: 'repo',
        projectId: 'github:' + repository, path: tree, branch: 'refs/heads/' + branch, head: sha,
      }}});
    }
    if (args[0] === 'agent' && args[1] === 'list') {
      return JSON.stringify({ok: true, result: {truncated: false, agents: [
        {orcaSessionId: sessionId, worktreeId: 'repo::worktree', state: 'done'},
      ]}});
    }
    if (args[0] === 'agent' && args[1] === 'show') {
      return JSON.stringify({ok: true, result: {
        orcaSessionId: sessionId,
        places: [{worktreeId: 'repo::worktree', state: 'done'}],
      }});
    }
    if (args[0] === 'agent' && args[1] === 'read') {
      return JSON.stringify({ok: true, result: {
        orcaSessionId: sessionId, state: 'done', entries: orcaHistory,
      }});
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      const body = args[args.indexOf('--body') + 1];
      sentBodies.push(body);
      if (orcaSend) return orcaSend(args, body);
      return JSON.stringify({ok: true, result: {message: {id: `msg_sent_${sentBodies.length}`}}});
    }
    throw new Error(`unexpected command: ${exe} ${args.join(' ')}`);
  };

  const taskInput = {
    workflowId: threadId, repository, issue, branch, baseSha,
    workspaceIdentity, sessionId, profileDigest, pathPolicyDigest,
    commandRunner,
  };
  const taskReceipt = {
    result: {
      worktree: {path: tree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
      launch: {outcome: {sessionId}},
    },
  };
  await bindDeliveryWriter(tree, taskInput, taskReceipt);
  const task = {input: taskInput, receipt: taskReceipt, plan: {operationId: 'plan-op-1'}};

  t.mock.method(Context, 'current', () => ({info: {workflowExecution: {workflowId, runId}}}));

  const activities = issueDeliveryCoreActivities({
    request: {
      workflowId: threadId, repository, issue, stateRoot,
      profileDigest, pathPolicyDigest, gateManifest: manifest,
    },
    project: profile,
    managed: {},
    filename,
    runId,
    sendAuthorFeedback: sendFeedback,
    reconcileAuthorFeedback: reconcileFeedback,
    resolveCoordinator: async () => 'term_coordinator_test',
    githubApi: async () => ({commit: {sha: baseSha}}),
    githubFactory: () => githubMethods,
    collectReviewMail: collectReviewMail ?? (async () => ({received: 0, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0})),
    ...(advanceReview && {advanceReview}),
  });

  function gateContext(gateId, {pr = null, round = 1, ...extras} = {}) {
    const gate = manifest.entries.find(entry => entry.id === gateId);
    assert.ok(gate, `gate ${gateId} missing from manifest`);
    const target = {repository, pr, branch, sha, baseSha, policyDigest: pathPolicyDigest};
    return {
      instanceId: runId,
      stage: gate.timing,
      round,
      target,
      manifestDigest: manifest.manifestDigest,
      gate,
      task,
      ...extras,
    };
  }

  function putReviewDelegation(operationId, findings, {completed = true} = {}) {
    const db = openProjectStore(filename);
    try {
      db.putIssueDelegation({
        operationId,
        threadId,
        repository,
        issue,
        status: 'assigned',
        owner: {runId, mainSessionId: sessionId},
        assignee: {
          sessionId: reviewerSessionId,
          runId: 'orca-review-run-1',
          taskId: 'task-review-1',
          dispatchId: 'dispatch-review-1',
          worktreeId: 'repo::review',
        },
        target: {id: 'repo::review'},
        scope: {kind: 'review', baseSha: sha, review: {mode: 'full', diffBaseSha: baseSha}},
        ...(completed && {
          reviewReceipt: {
            conclusion: {delegationId: operationId, sessionId: reviewerSessionId, sha, checks: [], findings, dismissed: []},
            source: {messageId: 'msg_rev_1', runId: 'orca-review-run-1', taskId: 'task-review-1', dispatchId: 'dispatch-review-1'},
          },
        }),
      });
    } finally {
      db.close();
    }
  }

  return {root, tree, stateRoot, filename, sha, task, activities, gateContext, putReviewDelegation, sentBodies, orcaHistory};
}

test('domain: compactReviewFindings and formatReviewFeedbackBlock enforce deterministic bounds', () => {
  assert.deepEqual(compactReviewFindings(null), {findings: [], totalFindings: 0, omittedFindings: 0});
  assert.deepEqual(compactReviewFindings([]), {findings: [], totalFindings: 0, omittedFindings: 0});

  // Count limit (default 10)
  const twelve = Array.from({length: 12}, (_, index) => makeFinding(index + 1));
  const byCount = compactReviewFindings(twelve);
  assert.equal(byCount.findings.length, DEFAULT_REVIEW_FINDING_LIMITS.maxFindings);
  assert.equal(byCount.totalFindings, 12);
  assert.equal(byCount.omittedFindings, 2);
  assert.equal(byCount.findings[0].side, 'candidate');
  assert.equal(byCount.findings[1].side, 'base');

  // Single-field truncation without breaking surrogate pair
  const emoji = '😀'; // 2 UTF-16 code units
  const longField = 'a'.repeat(15) + emoji + 'b'.repeat(20);
  const singleField = compactReviewFindings([makeFinding(1, {trigger: longField, evidence: 'line1\r\nline2'})], {
    maxFieldChars: 19,
  });
  assert.ok(singleField.findings[0].trigger.length <= 19);
  assert.ok(singleField.findings[0].trigger.endsWith('...'));
  assert.equal(singleField.findings[0].trigger.includes('\uFFFD'), false);
  // High surrogate at cut boundary must not remain unpaired
  const lastBeforeDots = singleField.findings[0].trigger.charCodeAt(singleField.findings[0].trigger.length - 4);
  assert.equal(lastBeforeDots >= 0xd800 && lastBeforeDots <= 0xdbff, false);
  assert.equal(singleField.findings[0].evidence, 'line1\nline2');

  // Total character budget truncation preserves prefix order
  const largeFindings = Array.from({length: 6}, (_, index) => makeFinding(index + 1, {
    trigger: 't'.repeat(450),
    impact: 'i'.repeat(450),
    evidence: 'e'.repeat(450),
    counterevidence: 'c'.repeat(450),
  }));
  const byBudget = compactReviewFindings(largeFindings);
  assert.equal(byBudget.totalFindings, 6);
  assert.equal(byBudget.findings.length, 3); // each ~1614 chars -> 3 = ~4842 <= 6000; 4th > 6000
  assert.equal(byBudget.omittedFindings, 3);
  assert.equal(byBudget.findings[0].trigger.length, DEFAULT_REVIEW_FINDING_LIMITS.maxFieldChars);

  // Format determinism and omission hint presence
  const blockWithOmission = formatReviewFeedbackBlock({delegationId: 'del-99', ...byBudget});
  assert.equal(blockWithOmission, formatReviewFeedbackBlock({delegationId: 'del-99', ...byBudget}));
  assert.match(blockWithOmission, /delegationId: del-99/);
  assert.match(blockWithOmission, /findings \(3\/6\):/);
  assert.match(blockWithOmission, /1\. src\/file-1\.mjs:11 \(candidate\)/);
  assert.match(blockWithOmission, /2\. src\/file-2\.mjs:12 \(base\)/);
  assert.match(blockWithOmission, /omittedFindings: 3/);

  const clean = compactReviewFindings([makeFinding(1, {evidence: 'first line\nsecond line'})]);
  const blockNoOmission = formatReviewFeedbackBlock({delegationId: 'del-clean', ...clean});
  assert.doesNotMatch(blockNoOmission, /omittedFindings:/);
  assert.doesNotMatch(blockNoOmission, /advisoryFindings:/);
  assert.match(blockNoOmission, /  evidence: first line\n    second line/);

  // Optional severity is preserved on compacted entries when provided, omitted when absent;
  // formatReviewFeedbackBlock stays byte-for-byte identical when advisoryFindings is absent or 0.
  assert.equal(Object.hasOwn(clean.findings[0], 'severity'), false);
  const withSeverity = compactReviewFindings([makeFinding(1, {severity: 'blocking', evidence: 'first line\nsecond line'})]);
  assert.equal(withSeverity.findings[0].severity, 'blocking');
  assert.equal(formatReviewFeedbackBlock({delegationId: 'del-clean', ...withSeverity}), blockNoOmission);
  assert.equal(formatReviewFeedbackBlock({delegationId: 'del-clean', ...withSeverity, advisoryFindings: 0}), blockNoOmission);
  const withAdvisoryNote = formatReviewFeedbackBlock({delegationId: 'del-clean', ...withSeverity, advisoryFindings: 2});
  assert.equal(
    withAdvisoryNote,
    blockNoOmission + '\nadvisoryFindings: 2（另有 2 项非阻塞 advisory 保留在原审查委托结论中，无需为此返修。）',
  );
});

test('domain: normalizePathGateDetail validates structure, preserves filename spaces, and bounds violations', () => {
  assert.equal(normalizePathGateDetail(null), null);
  assert.equal(normalizePathGateDetail({sha: 'short', baseSha, version: policyVersion, violations: [{path: 'a', rule: 'r'}]}), null);
  assert.equal(normalizePathGateDetail({sha: 'a'.repeat(40), baseSha, version: policyVersion, violations: []}), null);
  assert.equal(normalizePathGateDetail({sha: 'a'.repeat(40), baseSha, version: policyVersion, violations: [{path: 'a'}]}), null);

  const exact = normalizePathGateDetail({
    sha: 'a'.repeat(40),
    baseSha,
    version: policyVersion,
    violations: [{path: ' leading-space.sql ', rule: 'project.db', extra: 'dropped'}],
    ignored: true,
  });
  assert.deepEqual(exact, {
    sha: 'a'.repeat(40),
    baseSha,
    version: policyVersion,
    violations: [{path: ' leading-space.sql ', rule: 'project.db'}],
  });
  assert.equal(Object.hasOwn(exact, 'totalViolations'), false);
  assert.equal(Object.hasOwn(exact, 'omittedViolations'), false);

  const manyViolations = Array.from({length: 55}, (_, index) => ({path: `secret/file-${index}.env`, rule: 'project.secrets'}));
  const bounded = normalizePathGateDetail({sha: 'a'.repeat(40), baseSha, version: policyVersion, violations: manyViolations});
  assert.equal(bounded.violations.length, DEFAULT_PATH_GATE_LIMITS.maxViolations);
  assert.equal(bounded.totalViolations, 55);
  assert.equal(bounded.omittedViolations, 5);

  const surrogatePath = 'a'.repeat(15) + '😀' + 'b'.repeat(20);
  const boundedField = normalizePathGateDetail({
    sha: 'a'.repeat(40), baseSha, version: policyVersion, violations: [{path: surrogatePath, rule: 'project.secrets'}],
  }, {maxFieldChars: 19});
  assert.equal(boundedField.violations[0].path.isWellFormed(), true);
  assert.equal(Buffer.from(boundedField.violations[0].path, 'utf8').toString('utf8'), boundedField.violations[0].path);
});

test('AC1: candidate-review@v2 and merge-review@v2 deliver bounded structured findings via author-feedback@v2', async t => {
  let mailMode = 'empty';
  const fixture = await createFixture(t, {
    collectReviewMail: async (_store, _thread, _input, onReport) => {
      if (mailMode === 'unavailable') return {received: 0, duplicates: 0, rejected: [], unavailable: 1, incomplete: 0};
      if (mailMode === 'fallback-findings') {
        onReport(null, {delegationId: 'del-pending', sessionId: reviewerSessionId, sha: fixture.sha, checks: [], findings: [makeFinding(3)], dismissed: []});
        return {received: 1, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
      }
      return {received: 0, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
    },
  });
  const {activities, gateContext, putReviewDelegation, sentBodies, sha} = fixture;

  // Non-terminal wait and read-unavailable verdicts must NOT attach a receipt or summary.
  putReviewDelegation('del-pending', [], {completed: false});
  const waiting = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-pending'}}},
  }));
  assert.equal(waiting.verdict, 'wait');
  assert.equal(waiting.receipt, undefined);
  assert.equal(waiting.summary, undefined);

  mailMode = 'unavailable';
  const mailUnavailable = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-pending'}}},
  }));
  assert.equal(mailUnavailable.verdict, 'read-unavailable');
  assert.equal(mailUnavailable.receipt, undefined);
  assert.equal(mailUnavailable.summary, undefined);

  // 4330 outage mail-fallback path also attaches structured review receipt on terminal reject-to-author.
  mailMode = 'fallback-findings';
  const mailFallbackReject = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-pending'}}},
  }));
  assert.equal(mailFallbackReject.verdict, 'reject-to-author');
  assert.equal(mailFallbackReject.receipt.kind, 'review');
  assert.equal(mailFallbackReject.receipt.delegationId, 'del-pending');
  assert.equal(mailFallbackReject.receipt.findings.length, 1);

  // Clean pass verdict must NOT attach a receipt or summary.
  putReviewDelegation('del-clean', []);
  const passed = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-clean'}}},
  }));
  assert.equal(passed.verdict, 'pass');
  assert.equal(passed.receipt, undefined);
  assert.equal(passed.summary, undefined);

  // Pre-publish candidate-review@v2 with 12 findings -> bounded to 10 with omittedFindings=2.
  const twelveFindings = Array.from({length: 12}, (_, index) => makeFinding(index + 1));
  putReviewDelegation('del-candidate-v2', twelveFindings);
  const candidateReject = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-candidate-v2'}}},
  }));
  assert.equal(candidateReject.verdict, 'reject-to-author');
  assert.equal(candidateReject.receipt.kind, 'review');
  assert.equal(candidateReject.receipt.delegationId, 'del-candidate-v2');
  assert.equal(candidateReject.receipt.sha, sha);
  assert.equal(candidateReject.receipt.findings.length, 10);
  assert.equal(candidateReject.receipt.totalFindings, 12);
  assert.equal(candidateReject.receipt.omittedFindings, 2);

  const feedbackCtx = gateContext('author-feedback', {pr: null, round: 1, feedback: candidateReject});
  const intent = await activities.ensureGateIntent(feedbackCtx);
  const sent = await activities.dispatchGateOnce(feedbackCtx, intent.operationKey);
  assert.equal(sent.verdict, 'pass');
  assert.equal(sentBodies.length, 1);
  assert.doesNotMatch(sentBodies[0], /^pr:/m);
  assert.match(sentBodies[0], /delegationId: del-candidate-v2/);
  assert.match(sentBodies[0], /1\. src\/file-1\.mjs:11 \(candidate\)/);
  assert.match(sentBodies[0], /2\. src\/file-2\.mjs:12 \(base\)/);
  assert.match(sentBodies[0], /trigger: trigger condition 1/);
  assert.match(sentBodies[0], /impact: impact description 1/);
  assert.match(sentBodies[0], /evidence: evidence trace 1/);
  assert.match(sentBodies[0], /counterevidence: counterevidence check 1/);
  assert.match(sentBodies[0], /omittedFindings: 2/);

  // Pre-merge merge-review@v2 with pr: 42 -> includes pr: 42 and structured findings without omission notice.
  putReviewDelegation('del-merge-v2', [makeFinding(1)]);
  const mergeReject = await activities.evaluateGate(gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-merge-v2'},
  }));
  assert.equal(mergeReject.verdict, 'reject-to-author');
  assert.equal(mergeReject.receipt.delegationId, 'del-merge-v2');
  assert.equal(mergeReject.receipt.omittedFindings, 0);

  const mergeFeedbackCtx = gateContext('author-feedback', {pr: 42, round: 2, feedback: mergeReject});
  const mergeIntent = await activities.ensureGateIntent(mergeFeedbackCtx);
  assert.equal((await activities.dispatchGateOnce(mergeFeedbackCtx, mergeIntent.operationKey)).verdict, 'pass');
  assert.equal(sentBodies.length, 2);
  assert.match(sentBodies[1], /^pr: 42$/m);
  assert.match(sentBodies[1], /delegationId: del-merge-v2/);
  assert.match(sentBodies[1], /1\. src\/file-1\.mjs:11 \(candidate\)/);
  assert.doesNotMatch(sentBodies[1], /omittedFindings:/);
});

test('AC1 regression: review summary truncation across UTF-16 surrogate boundary stays well-formed and reconciles after UTF-8 transport', async t => {
  const loneSurrogate = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
  const fixture = await createFixture(t, {
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  const {activities, gateContext, putReviewDelegation, sentBodies, orcaHistory} = fixture;

  // Build 4 valid findings so the joined summary exceeds 1000 UTF-16 code units and an emoji spans indices 996/997:
  // lines 1-3: 3 * (14 + 300) + 3 newlines = 945; line 4 prefix "src/f4.mjs:40 " = 14 -> 959; 959 + 37 = 996.
  const findings = [
    makeFinding(1, {path: 'src/f1.mjs', line: 10, impact: 'a'.repeat(300)}),
    makeFinding(2, {path: 'src/f2.mjs', line: 20, impact: 'b'.repeat(300)}),
    makeFinding(3, {path: 'src/f3.mjs', line: 30, impact: 'c'.repeat(300)}),
    makeFinding(4, {path: 'src/f4.mjs', line: 40, impact: 'd'.repeat(37) + '😀' + 'e'.repeat(50)}),
  ];
  const rawJoined = findings.map(f => `${f.path}:${f.line} ${f.impact}`).join('\n');
  assert.ok(rawJoined.length > 1000);
  assert.equal(rawJoined.charCodeAt(996), 0xd83d);
  assert.equal(rawJoined.charCodeAt(997), 0xde00);

  const directSummary = formatReviewSummary(compactReviewFindings(findings));
  assert.ok(directSummary.length <= 1000);
  assert.ok(directSummary.endsWith('...'));
  assert.equal(directSummary.isWellFormed(), true);
  assert.doesNotMatch(directSummary, /[\uD800-\uDFFF]/);

  putReviewDelegation('del-surrogate-boundary', findings);
  const reject = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-surrogate-boundary'}}},
  }));
  assert.equal(reject.verdict, 'reject-to-author');
  assert.equal(reject.summary, directSummary);
  assert.doesNotMatch(reject.summary, /[\uD800-\uDFFF]/);

  const fbCtx = gateContext('author-feedback', {pr: null, round: 1, feedback: reject});
  const intent = await activities.ensureGateIntent(fbCtx);
  const lost = await activities.dispatchGateOnce(fbCtx, intent.operationKey);
  assert.equal(lost.verdict, 'reconcile-required');
  assert.equal(sentBodies.length, 1);

  const body = sentBodies[0];
  assert.equal(body.isWellFormed(), true);
  assert.doesNotMatch(body, loneSurrogate);
  // Summary line itself dropped the boundary emoji cleanly while the structured review block retains the intact emoji.
  const summarySection = body.slice(body.indexOf('summary: '), body.indexOf('\n\nreviewFeedback:'));
  assert.doesNotMatch(summarySection, /[\uD800-\uDFFF]/);
  assert.match(body, /impact: d{37}😀e{50}/);

  // Simulate execFile UTF-8 transport round-trip: if any lone surrogate existed, U+FFFD would break reconcileFeedback().
  const utf8Echo = Buffer.from(body, 'utf8').toString('utf8');
  assert.equal(utf8Echo, body);
  orcaHistory.push({kind: 'message', role: 'user', text: utf8Echo, messageId: 'msg_utf8_reconciled'});
  const reconciled = await activities.reconcileGateByOriginalKey(fbCtx, intent.operationKey);
  assert.deepEqual(reconciled, {
    verdict: 'pass',
    operationKey: intent.operationKey,
    receipt: {status: 'confirmed', messageId: 'msg_utf8_reconciled'},
  });
});

test('AC2: candidate-verification@v2 and verified-rerun@v3 forward CI checkUrl via author-feedback@v2', async t => {
  const candidateUrl = 'https://github.com/acme/feedback-demo/actions/runs/5001';
  const rerunUrl = 'https://github.com/acme/feedback-demo/actions/runs/5001/attempts/2';
  const rerunOptions = [];
  let shaRef = '';
  const fixture = await createFixture(t, {
    githubMethods: {
      inspectCandidate: async () => ({status: 'failed', head: shaRef, checkUrl: candidateUrl, summary: 'candidate CI failed'}),
      inspectVerificationRerun: async (_input, _pr, _sha, _verification, options) => {
        rerunOptions.push(options);
        if (rerunOptions.length === 1) {
          return {status: 'failed', head: shaRef, checkUrl: rerunUrl, summary: 'rerun CI failed'};
        }
        return {status: 'read-unavailable', head: shaRef};
      },
    },
  });
  shaRef = fixture.sha;
  const {activities, gateContext, sentBodies} = fixture;

  const ciReject = await activities.evaluateGate(gateContext('candidate-verification', {pr: 42}));
  assert.equal(ciReject.verdict, 'reject-to-author');
  assert.deepEqual(ciReject.receipt, {kind: 'verification', checkUrl: candidateUrl});

  const ciFeedbackCtx = gateContext('author-feedback', {pr: 42, round: 1, feedback: ciReject});
  const ciIntent = await activities.ensureGateIntent(ciFeedbackCtx);
  assert.equal((await activities.dispatchGateOnce(ciFeedbackCtx, ciIntent.operationKey)).verdict, 'pass');
  assert.match(sentBodies[0], new RegExp(`^checkUrl: ${candidateUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  assert.match(sentBodies[0], /^pr: 42$/m);

  const rerunReject = await activities.evaluateGate(gateContext('verified-rerun', {pr: 42, verification: {runId: 5001, attempt: 1}}));
  assert.equal(rerunReject.verdict, 'reject-to-author');
  assert.deepEqual(rerunReject.receipt, {kind: 'verification', checkUrl: rerunUrl});
  assert.deepEqual(rerunOptions[0], {preserveReadFailure: true});

  const rerunFeedbackCtx = gateContext('author-feedback', {pr: 42, round: 2, feedback: rerunReject});
  const rerunIntent = await activities.ensureGateIntent(rerunFeedbackCtx);
  assert.equal((await activities.dispatchGateOnce(rerunFeedbackCtx, rerunIntent.operationKey)).verdict, 'pass');
  assert.match(sentBodies[1], new RegExp(`^checkUrl: ${rerunUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));

  // Non-terminal read-unavailable on verified-rerun@v3 must preserve read-unavailable without receipt.
  const unavailable = await activities.evaluateGate(gateContext('verified-rerun', {pr: 42, verification: {runId: 5001, attempt: 1}}));
  assert.equal(unavailable.verdict, 'read-unavailable');
  assert.equal(unavailable.receipt, undefined);
});

test('AC3: push-initial-candidate@v2 and publish-candidate@v2 persist and forward pathGate violations', async t => {
  let shaRef = '';
  const violations = [
    {path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'},
    {path: 'db/schema.sql', rule: 'project.database'},
  ];
  const makeBlockedError = () => ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked', {
    sha: shaRef, baseSha, version: policyVersion, violations,
  });
  const fixture = await createFixture(t, {
    githubMethods: {
      pushInitialCandidate: async () => { throw makeBlockedError(); },
      publishCandidate: async () => { throw makeBlockedError(); },
    },
  });
  shaRef = fixture.sha;
  const {activities, gateContext, sentBodies, filename, sha} = fixture;

  // 1. push-initial-candidate@v2 (pre-publish, pr: null)
  const pushCtx = gateContext('push-initial-candidate', {pr: null, round: 1});
  const pushIntent = await activities.ensureGateIntent(pushCtx);
  const pushOutcome = await activities.dispatchGateOnce(pushCtx, pushIntent.operationKey);
  assert.equal(pushOutcome.verdict, 'reject-to-author');
  assert.equal(pushOutcome.reason, '敏感路径发布门禁拒绝候选');
  assert.deepEqual(pushOutcome.receipt, {
    kind: 'path-gate',
    pathGate: {sha, baseSha, version: policyVersion, violations},
  });

  // Verify durable persistence in SQLite and idempotent readback via ensureGateIntent
  const store = openProjectStore(filename, {readOnly: true});
  try {
    assert.deepEqual(store.gateIntent(pushIntent.operationKey).error.receipt, pushOutcome.receipt);
  } finally {
    store.close();
  }
  assert.deepEqual(await activities.ensureGateIntent(pushCtx), pushOutcome);

  const pushFeedbackCtx = gateContext('author-feedback', {pr: null, round: 1, feedback: pushOutcome});
  const pushFeedbackIntent = await activities.ensureGateIntent(pushFeedbackCtx);
  assert.equal((await activities.dispatchGateOnce(pushFeedbackCtx, pushFeedbackIntent.operationKey)).verdict, 'pass');
  assert.doesNotMatch(sentBodies[0], /^pr:/m);
  const pushPathGateLine = sentBodies[0].split('\n').find(line => line.startsWith('pathGate: '));
  assert.ok(pushPathGateLine, 'push feedback must include pathGate line');
  assert.deepEqual(JSON.parse(pushPathGateLine.slice('pathGate: '.length)), {
    sha, baseSha, version: policyVersion, violations,
  });

  // 2. publish-candidate@v2 (repair on existing pr: 42)
  const publishCtx = gateContext('publish-candidate', {
    pr: 42, round: 2, stageOutcomes: {'push-initial-candidate': {verdict: 'pass', receipt: {head: sha}}},
  });
  const publishIntent = await activities.ensureGateIntent(publishCtx);
  const publishOutcome = await activities.dispatchGateOnce(publishCtx, publishIntent.operationKey);
  assert.equal(publishOutcome.verdict, 'reject-to-author');
  assert.deepEqual(publishOutcome.receipt, {
    kind: 'path-gate',
    pathGate: {sha, baseSha, version: policyVersion, violations},
  });

  const publishFeedbackCtx = gateContext('author-feedback', {pr: 42, round: 2, feedback: publishOutcome});
  const publishFeedbackIntent = await activities.ensureGateIntent(publishFeedbackCtx);
  assert.equal((await activities.dispatchGateOnce(publishFeedbackCtx, publishFeedbackIntent.operationKey)).verdict, 'pass');
  assert.match(sentBodies[1], /^pr: 42$/m);
  const publishPathGateLine = sentBodies[1].split('\n').find(line => line.startsWith('pathGate: '));
  assert.ok(publishPathGateLine, 'publish feedback must include pathGate line');
  assert.deepEqual(JSON.parse(publishPathGateLine.slice('pathGate: '.length)), {
    sha, baseSha, version: policyVersion, violations,
  });

  // 3. Over-limit violations (>50) are deterministically bounded with totalViolations & omittedViolations preserved end-to-end.
  const manyViolations = Array.from({length: 53}, (_, index) => ({path: `db/m-${index}.sql`, rule: 'project.database'}));
  const boundedFixture = await createFixture(t, {
    githubMethods: {
      pushInitialCandidate: async () => {
        throw ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked', {
          sha: boundedFixture.sha, baseSha, version: policyVersion, violations: manyViolations,
        });
      },
    },
  });
  const boundedPushCtx = boundedFixture.gateContext('push-initial-candidate', {pr: null, round: 1});
  const boundedPushIntent = await boundedFixture.activities.ensureGateIntent(boundedPushCtx);
  const boundedPushOutcome = await boundedFixture.activities.dispatchGateOnce(boundedPushCtx, boundedPushIntent.operationKey);
  assert.equal(boundedPushOutcome.receipt.pathGate.violations.length, 50);
  assert.equal(boundedPushOutcome.receipt.pathGate.totalViolations, 53);
  assert.equal(boundedPushOutcome.receipt.pathGate.omittedViolations, 3);
  const boundedFbCtx = boundedFixture.gateContext('author-feedback', {pr: null, round: 1, feedback: boundedPushOutcome});
  const boundedFbIntent = await boundedFixture.activities.ensureGateIntent(boundedFbCtx);
  assert.equal((await boundedFixture.activities.dispatchGateOnce(boundedFbCtx, boundedFbIntent.operationKey)).verdict, 'pass');
  const boundedLine = boundedFixture.sentBodies[0].split('\n').find(line => line.startsWith('pathGate: '));
  const parsedBounded = JSON.parse(boundedLine.slice('pathGate: '.length));
  assert.equal(parsedBounded.violations.length, 50);
  assert.equal(parsedBounded.totalViolations, 53);
  assert.equal(parsedBounded.omittedViolations, 3);
});

test('AC4: historical v1, verified-rerun@v2, and review@v2 pins load cleanly, stay byte-for-byte unchanged, and reconcile legacy intents', async t => {
  // 1. Validate all 4 stages across all 5 manifest generations (all-v1, v1+rerun@v2, review@v2, review@v3, latest review@v4+feedback@v3).
  for (const manifest of [legacyV1Manifest, legacyRerunV2Manifest, legacyReviewV2Manifest, legacyReviewV3Manifest, issueDeliveryManifest]) {
    const fixture = await createFixture(t, {manifest});
    for (const stage of ['pre-publish', 'candidate', 'pre-merge', 'feedback']) {
      fixture.activities.validateGateStage({
        instanceId: runId,
        stage,
        round: 1,
        target: {repository, pr: stage === 'pre-publish' ? null : 42, branch, sha: fixture.sha, baseSha, policyDigest: pathPolicyDigest},
        manifestDigest: manifest.manifestDigest,
      });
    }
  }

  // 2. Historical verified-rerun@v2 preserves read failure but emits NO failure receipt.
  let v2Sha = '';
  const rerunV2Calls = [];
  const rerunV2Fixture = await createFixture(t, {
    manifest: legacyRerunV2Manifest,
    githubMethods: {
      inspectVerificationRerun: async (_input, _pr, _sha, _verification, options) => {
        rerunV2Calls.push(options);
        return {status: 'failed', head: v2Sha, checkUrl: 'https://github.com/acme/feedback-demo/actions/runs/777', summary: 'rerun fail'};
      },
    },
  });
  v2Sha = rerunV2Fixture.sha;
  const rerunV2Outcome = await rerunV2Fixture.activities.evaluateGate(
    rerunV2Fixture.gateContext('verified-rerun', {pr: 42, verification: {runId: 777, attempt: 1}}),
  );
  assert.deepEqual(rerunV2Calls, [{preserveReadFailure: true}]);
  assert.equal(rerunV2Outcome.verdict, 'reject-to-author');
  assert.equal(rerunV2Outcome.receipt, undefined);

  // 3. Historical v1 gates emit NO structured receipts and author-feedback@v1 reconciles pre-existing v1 intent file byte-for-byte.
  let v1Sha = '';
  const rerunV1Calls = [];
  const v1Fixture = await createFixture(t, {
    manifest: legacyV1Manifest,
    githubMethods: {
      inspectCandidate: async () => ({status: 'failed', head: v1Sha, checkUrl: 'https://github.com/acme/feedback-demo/actions/runs/888', summary: 'ci fail'}),
      inspectVerificationRerun: async (_input, _pr, _sha, _verification, options) => {
        rerunV1Calls.push(options);
        return {status: 'failed', head: v1Sha, checkUrl: 'https://github.com/acme/feedback-demo/actions/runs/888/attempts/2', summary: 'rerun fail'};
      },
      pushInitialCandidate: async () => {
        throw ApplicationFailure.nonRetryable('敏感路径发布门禁拒绝候选', 'SensitivePathsBlocked', {
          sha: v1Sha, baseSha, version: policyVersion, violations: [{path: '.github/workflows/ci.yml', rule: 'platform.github-workflows'}],
        });
      },
    },
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  v1Sha = v1Fixture.sha;
  const {activities, gateContext, putReviewDelegation, sentBodies, orcaHistory, stateRoot, sha} = v1Fixture;

  putReviewDelegation('del-v1', [makeFinding(1)]);
  const reviewV1 = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-v1'}}},
  }));
  assert.equal(reviewV1.verdict, 'reject-to-author');
  assert.equal(reviewV1.summary, 'src/file-1.mjs:11 impact description 1');
  assert.equal(reviewV1.receipt, undefined);

  const ciV1 = await activities.evaluateGate(gateContext('candidate-verification', {pr: 42}));
  assert.equal(ciV1.verdict, 'reject-to-author');
  assert.equal(ciV1.receipt, undefined);

  const rerunV1 = await activities.evaluateGate(gateContext('verified-rerun', {pr: 42, verification: {runId: 888, attempt: 1}}));
  assert.deepEqual(rerunV1Calls, [{preserveReadFailure: false}]);
  assert.equal(rerunV1.verdict, 'reject-to-author');
  assert.equal(rerunV1.receipt, undefined);

  const pushV1Ctx = gateContext('push-initial-candidate', {pr: null, round: 1});
  const pushV1Intent = await activities.ensureGateIntent(pushV1Ctx);
  const pushV1Outcome = await activities.dispatchGateOnce(pushV1Ctx, pushV1Intent.operationKey);
  assert.equal(pushV1Outcome.verdict, 'reject-to-author');
  assert.equal(Object.hasOwn(pushV1Outcome, 'receipt'), false);

  // Even if feedback carries a v2-like receipt, author-feedback@v1 produces the exact byte-for-byte v1 body
  // and reconciles a pre-existing v1 feedback/<opId>.json intent without payload mismatch.
  const v1FeedbackCtx = gateContext('author-feedback', {
    pr: null,
    round: 1,
    feedback: {
      verdict: 'reject-to-author',
      reason: 'review-findings',
      summary: 'src/file-1.mjs:11 impact description 1',
      receipt: {kind: 'review', delegationId: 'del-v1', sha, findings: [makeFinding(1)], totalFindings: 1, omittedFindings: 0},
    },
  });
  const fbIntent = await activities.ensureGateIntent(v1FeedbackCtx);
  const expectedV1Body = [
    `workflowId: ${threadId}`,
    `key: ${fbIntent.operationKey}`,
    `sha: ${sha}`,
    'pr: ',
    'checkUrl: ',
    'summary: src/file-1.mjs:11 impact description 1',
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${threadId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');

  // Dispatch loses reply -> intent enters reconcile-required with exact v1 body written to disk.
  const lost = await activities.dispatchGateOnce(v1FeedbackCtx, fbIntent.operationKey);
  assert.equal(lost.verdict, 'reconcile-required');
  assert.equal(sentBodies[0], expectedV1Body);

  const receiptDir = path.join(path.dirname(taskApprovalFile(stateRoot, threadId)), 'feedback');
  const [receiptFile] = await readdir(receiptDir);
  const savedIntent = JSON.parse(await readFile(path.join(receiptDir, receiptFile), 'utf8'));
  assert.equal(savedIntent.body, expectedV1Body);

  // Orca session history confirms the original v1 message -> reconcileGateByOriginalKey confirms cleanly.
  orcaHistory.push({kind: 'message', role: 'user', text: expectedV1Body, messageId: 'msg_v1_reconciled'});
  const reconciled = await activities.reconcileGateByOriginalKey(v1FeedbackCtx, fbIntent.operationKey);
  assert.deepEqual(reconciled, {
    verdict: 'pass',
    operationKey: fbIntent.operationKey,
    receipt: {status: 'confirmed', messageId: 'msg_v1_reconciled'},
  });
});

test('TD-01a AC2: candidate-review@v3 and merge-review@v3 pass pure advisory, partition mixed findings, and keep merge-candidate aligned', async t => {
  let mailFallbackFindings = null;
  let mergeCalled = 0;
  const mergeSha = 'f'.repeat(40);
  const fixture = await createFixture(t, {
    githubMethods: {
      mergeCandidate: async (_input, _pr, _sha, {beforeWrite}) => {
        await beforeWrite();
        mergeCalled++;
        return {mergeSha};
      },
    },
    collectReviewMail: async (_store, _thread, _input, onReport) => {
      if (!mailFallbackFindings) return {received: 0, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
      onReport(null, {
        delegationId: 'del-mail-advisory',
        sessionId: reviewerSessionId,
        sha: fixture.sha,
        checks: [],
        findings: mailFallbackFindings,
        dismissed: [],
      });
      return {received: 1, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
    },
  });
  const {activities, gateContext, putReviewDelegation, sentBodies, orcaHistory, filename} = fixture;

  // 1. Pure advisory findings pass candidate-review@v3 and merge-review@v3 with lightweight audit receipt
  // (persistedInStore: true when already in SQLite), while zero-finding passes omit receipt entirely.
  const advisoryOnly = [
    makeFinding(1, {severity: 'advisory', impact: '风格建议 1'}),
    makeFinding(2, {severity: 'advisory', impact: '理论边角 2'}),
  ];
  putReviewDelegation('del-advisory-only', advisoryOnly);
  const candidatePass = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-advisory-only'}}},
  }));
  assert.equal(candidatePass.verdict, 'pass');
  assert.deepEqual(candidatePass.receipt, {
    kind: 'review',
    delegationId: 'del-advisory-only',
    sha: fixture.sha,
    advisoryFindings: 2,
    persistedInStore: true,
  });
  assert.equal(candidatePass.summary, undefined);

  const mergePass = await activities.evaluateGate(gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-advisory-only'},
  }));
  assert.equal(mergePass.verdict, 'pass');
  assert.deepEqual(mergePass.receipt, {
    kind: 'review',
    delegationId: 'del-advisory-only',
    sha: fixture.sha,
    advisoryFindings: 2,
    persistedInStore: true,
  });
  assert.equal(mergePass.summary, undefined);

  // Zero-finding pass on v3 emits no receipt.
  putReviewDelegation('del-zero-v3', []);
  const zeroPass = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-zero-v3'}}},
  }));
  assert.equal(zeroPass.verdict, 'pass');
  assert.equal(zeroPass.receipt, undefined);
  assert.equal(zeroPass.summary, undefined);

  // merge-candidate pre-write recheck follows merge-review@v3 severity semantics and allows pure advisory merge.
  const mergeCtx = gateContext('merge-candidate', {
    pr: 42,
    round: 1,
    review: {operationId: 'del-advisory-only'},
    approval: {decisionId: 'dec-1'},
    verification: {runId: 1, attempt: 1, baseSha},
  });
  const mergeIntent = await activities.ensureGateIntent(mergeCtx);
  const merged = await activities.dispatchGateOnce(mergeCtx, mergeIntent.operationKey);
  assert.equal(merged.verdict, 'pass');
  assert.deepEqual(merged.receipt, {mergeSha});
  assert.equal(mergeCalled, 1);

  const store = openProjectStore(filename, {readOnly: true});
  try {
    const saved = store.issueDelegations(threadId).find(item => item.operationId === 'del-advisory-only');
    assert.equal(saved.reviewReceipt.conclusion.findings.length, 2);
    assert.deepEqual(saved.reviewReceipt.conclusion.findings.map(item => item.severity), ['advisory', 'advisory']);
  } finally {
    store.close();
  }

  // 2. 4330 outage mail-fallback path passes pure advisory on v3 without writing SQLite,
  // recording lightweight audit receipt with persistedInStore: false.
  putReviewDelegation('del-mail-advisory', [], {completed: false});
  mailFallbackFindings = [makeFinding(9, {severity: 'advisory'})];
  const mailPass = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-mail-advisory'}}},
  }));
  assert.equal(mailPass.verdict, 'pass');
  assert.deepEqual(mailPass.receipt, {
    kind: 'review',
    delegationId: 'del-mail-advisory',
    sha: fixture.sha,
    advisoryFindings: 1,
    persistedInStore: false,
  });
  assert.equal(mailPass.summary, undefined);

  const mailMergePass = await activities.evaluateGate(gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-mail-advisory'},
  }));
  assert.equal(mailMergePass.verdict, 'pass');
  assert.deepEqual(mailMergePass.receipt, {
    kind: 'review',
    delegationId: 'del-mail-advisory',
    sha: fixture.sha,
    advisoryFindings: 1,
    persistedInStore: false,
  });

  const storeAfterMailFallback = openProjectStore(filename, {readOnly: true});
  try {
    const untouched = storeAfterMailFallback.issueDelegations(threadId).find(item => item.operationId === 'del-mail-advisory');
    assert.equal(untouched.reviewReceipt, undefined, 'readonly review gate must never write SQLite on 4330 fallback');
  } finally {
    storeAfterMailFallback.close();
  }
  mailFallbackFindings = null;

  // 3. Mixed blocking + legacy (no severity) + advisory findings:
  // only blocking + legacy go into summary and receipt; advisory count is attached and rendered cleanly.
  const mixed = [
    makeFinding(1, {severity: 'advisory', impact: '不应打回的建议'}),
    makeFinding(2, {severity: 'blocking', impact: '真实功能缺陷'}),
    makeFinding(3, {impact: '历史无 severity 兜底为 blocking'}),
    makeFinding(4, {severity: 'advisory', impact: '第二条非阻塞建议'}),
  ];
  putReviewDelegation('del-mixed-v3', mixed);
  const mixedReject = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-mixed-v3'}}},
  }));
  assert.equal(mixedReject.verdict, 'reject-to-author');
  assert.equal(mixedReject.reason, 'review-findings');
  assert.equal(mixedReject.receipt.kind, 'review');
  assert.equal(mixedReject.receipt.totalFindings, 2);
  assert.equal(mixedReject.receipt.omittedFindings, 0);
  assert.equal(mixedReject.receipt.advisoryFindings, 2);
  assert.deepEqual(mixedReject.receipt.findings.map(item => item.path), ['src/file-2.mjs', 'src/file-3.mjs']);
  assert.equal(mixedReject.receipt.findings[0].severity, 'blocking');
  assert.equal(Object.hasOwn(mixedReject.receipt.findings[1], 'severity'), false);
  assert.match(mixedReject.summary, /真实功能缺陷/);
  assert.match(mixedReject.summary, /历史无 severity 兜底为 blocking/);
  assert.doesNotMatch(mixedReject.summary, /不应打回的建议|第二条非阻塞建议/);

  const mixedFbCtx = gateContext('author-feedback', {pr: null, round: 1, feedback: mixedReject});
  const mixedFbIntent = await activities.ensureGateIntent(mixedFbCtx);
  assert.equal((await activities.dispatchGateOnce(mixedFbCtx, mixedFbIntent.operationKey)).verdict, 'pass');
  assert.equal(sentBodies.length, 1);
  assert.match(sentBodies[0], /findings \(2\/2\):/);
  assert.match(sentBodies[0], /src\/file-2\.mjs:12/);
  assert.match(sentBodies[0], /src\/file-3\.mjs:13/);
  assert.doesNotMatch(sentBodies[0], /src\/file-1\.mjs|src\/file-4\.mjs/);
  assert.match(sentBodies[0], /advisoryFindings: 2（另有 2 项非阻塞 advisory 保留在原审查委托结论中，无需为此返修。）/);

  // 4. Blocking-only rejection on v3 omits advisoryFindings so the feedback body has zero extra noise.
  putReviewDelegation('del-blocking-only-v3', [makeFinding(5, {severity: 'blocking'})]);
  const blockingReject = await activities.evaluateGate(gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-blocking-only-v3'},
  }));
  assert.equal(blockingReject.verdict, 'reject-to-author');
  assert.equal(Object.hasOwn(blockingReject.receipt, 'advisoryFindings'), false);
  const blockingFbCtx = gateContext('author-feedback', {pr: 42, round: 2, feedback: blockingReject});
  const blockingFbIntent = await activities.ensureGateIntent(blockingFbCtx);
  assert.equal((await activities.dispatchGateOnce(blockingFbCtx, blockingFbIntent.operationKey)).verdict, 'pass');
  assert.doesNotMatch(sentBodies[1], /advisoryFindings:/);
  assert.equal(orcaHistory.length, 0);
});

test('TD-01a AC3: legacy v1 and v2 review pins reject advisory-only findings and reconcile legacy v2 feedback byte-for-byte', async t => {
  const advisoryOnly = [makeFinding(1, {severity: 'advisory', impact: '仅建议发现'})];

  // Legacy v1 rejects advisory-only findings with flat summary and no receipt; merge-candidate beforeWrite blocks too.
  const v1 = await createFixture(t, {
    manifest: legacyV1Manifest,
    githubMethods: {
      mergeCandidate: async (_input, _pr, _sha, {beforeWrite}) => {
        await beforeWrite();
        assert.fail('legacy v1 merge-candidate must not pass pure advisory review');
      },
    },
  });
  v1.putReviewDelegation('del-advisory-v1', advisoryOnly);
  const v1Candidate = await v1.activities.evaluateGate(v1.gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-advisory-v1'}}},
  }));
  assert.equal(v1Candidate.verdict, 'reject-to-author');
  assert.equal(v1Candidate.summary, 'src/file-1.mjs:11 仅建议发现');
  assert.equal(v1Candidate.receipt, undefined);
  const v1Merge = await v1.activities.evaluateGate(v1.gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-advisory-v1'},
  }));
  assert.equal(v1Merge.verdict, 'reject-to-author');
  assert.equal(v1Merge.receipt, undefined);
  const v1MergeWriteCtx = v1.gateContext('merge-candidate', {
    pr: 42,
    round: 1,
    review: {operationId: 'del-advisory-v1'},
    approval: {decisionId: 'dec-v1'},
    verification: {runId: 1, attempt: 1, baseSha},
  });
  const v1MergeWriteIntent = await v1.activities.ensureGateIntent(v1MergeWriteCtx);
  const v1MergeWriteOutcome = await v1.activities.dispatchGateOnce(v1MergeWriteCtx, v1MergeWriteIntent.operationKey);
  assert.equal(v1MergeWriteOutcome.verdict, 'block-for-human');
  assert.equal(v1MergeWriteOutcome.reason, 'review-changed-before-merge');

  // Legacy v2 rejects advisory-only findings with full findings receipt (no advisoryFindings field),
  // blocks merge-candidate beforeWrite, and reconciles a pre-existing v2 feedback intent byte-for-byte.
  const v2 = await createFixture(t, {
    manifest: legacyReviewV2Manifest,
    githubMethods: {
      mergeCandidate: async (_input, _pr, _sha, {beforeWrite}) => {
        await beforeWrite();
        assert.fail('legacy v2 merge-candidate must not pass pure advisory review');
      },
    },
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  v2.putReviewDelegation('del-advisory-v2', advisoryOnly);
  const v2Candidate = await v2.activities.evaluateGate(v2.gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-advisory-v2'}}},
  }));
  assert.equal(v2Candidate.verdict, 'reject-to-author');
  assert.equal(v2Candidate.receipt.kind, 'review');
  assert.equal(v2Candidate.receipt.findings.length, 1);
  assert.equal(Object.hasOwn(v2Candidate.receipt, 'advisoryFindings'), false);

  const v2Merge = await v2.activities.evaluateGate(v2.gateContext('merge-review', {
    pr: 42,
    review: {operationId: 'del-advisory-v2'},
  }));
  assert.equal(v2Merge.verdict, 'reject-to-author');
  assert.equal(v2Merge.receipt.findings.length, 1);
  assert.equal(Object.hasOwn(v2Merge.receipt, 'advisoryFindings'), false);

  const v2MergeWriteCtx = v2.gateContext('merge-candidate', {
    pr: 42,
    round: 1,
    review: {operationId: 'del-advisory-v2'},
    approval: {decisionId: 'dec-v2'},
    verification: {runId: 1, attempt: 1, baseSha},
  });
  const v2MergeWriteIntent = await v2.activities.ensureGateIntent(v2MergeWriteCtx);
  const v2MergeWriteOutcome = await v2.activities.dispatchGateOnce(v2MergeWriteCtx, v2MergeWriteIntent.operationKey);
  assert.equal(v2MergeWriteOutcome.verdict, 'block-for-human');
  assert.equal(v2MergeWriteOutcome.reason, 'review-changed-before-merge');

  const v2FbCtx = v2.gateContext('author-feedback', {pr: null, round: 1, feedback: v2Candidate});
  const v2FbIntent = await v2.activities.ensureGateIntent(v2FbCtx);
  const expectedV2Body = [
    `workflowId: ${threadId}`,
    `key: ${v2FbIntent.operationKey}`,
    `sha: ${v2.sha}`,
    'checkUrl: ',
    'summary: src/file-1.mjs:11 仅建议发现',
    '',
    'reviewFeedback:',
    'delegationId: del-advisory-v2',
    'findings (1/1):',
    '1. src/file-1.mjs:11 (candidate)',
    '  trigger: trigger condition 1',
    '  impact: 仅建议发现',
    '  evidence: evidence trace 1',
    '  counterevidence: counterevidence check 1',
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${threadId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');
  const lost = await v2.activities.dispatchGateOnce(v2FbCtx, v2FbIntent.operationKey);
  assert.equal(lost.verdict, 'reconcile-required');
  assert.equal(v2.sentBodies[0], expectedV2Body);
  v2.orcaHistory.push({kind: 'message', role: 'user', text: expectedV2Body, messageId: 'msg_v2_reconciled'});
  assert.deepEqual(await v2.activities.reconcileGateByOriginalKey(v2FbCtx, v2FbIntent.operationKey), {
    verdict: 'pass',
    operationKey: v2FbIntent.operationKey,
    receipt: {status: 'confirmed', messageId: 'msg_v2_reconciled'},
  });
});

test('TD-01a B2: review-dispatch passes pinned candidate-review severity mode to advanceDeliveryCandidateReview', async t => {
  for (const [label, manifest, expectedRespectSeverity] of [
    ['legacy v1', legacyV1Manifest, false],
    ['legacy v2', legacyReviewV2Manifest, false],
    ['latest v3', issueDeliveryManifest, true],
  ]) {
    const calls = [];
    const fx = await createFixture(t, {
      manifest,
      advanceReview: async (_store, _registration, _candidate, options) => {
        calls.push(options);
        return {status: 'assigned', operationId: `op-${label}`};
      },
    });
    const ctx = fx.gateContext('review-dispatch', {pr: null, round: 1});
    const intent = await fx.activities.ensureGateIntent(ctx);
    const outcome = await fx.activities.dispatchGateOnce(ctx, intent.operationKey);
    assert.equal(outcome.verdict, 'pass');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].respectSeverity, expectedRespectSeverity, `${label} must pass respectSeverity=${expectedRespectSeverity}`);
  }
});

test('TD-01a B1 race: concurrent SQLite authoritative blocking receipt overrides stale advisory-only mail fallback', async t => {
  let putAuthoritativeReceipt;
  const fixture = await createFixture(t, {
    collectReviewMail: async (_store, _thread, _input, onReport) => {
      // During mail-fallback read, an authoritative conclusion with a blocking finding is persisted to SQLite
      // (e.g. via collect-reports --message-id), while the inbox callback observes an earlier advisory-only mail.
      putAuthoritativeReceipt();
      onReport(null, {
        delegationId: 'del-race-v3',
        sessionId: reviewerSessionId,
        sha: fixture.sha,
        checks: [],
        findings: [makeFinding(1, {severity: 'advisory', impact: '过时邮箱首封仅建议'})],
        dismissed: [],
      });
      return {received: 1, duplicates: 0, rejected: [], unavailable: 0, incomplete: 0};
    },
  });
  const {activities, gateContext, putReviewDelegation, sha} = fixture;

  putReviewDelegation('del-race-v3', [], {completed: false});
  putAuthoritativeReceipt = () => {
    putReviewDelegation('del-race-v3', [
      makeFinding(2, {severity: 'blocking', impact: '已落库权威阻塞发现'}),
      makeFinding(3, {severity: 'advisory', impact: '已落库非阻塞建议'}),
    ], {completed: true});
  };

  const outcome = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: {'review-dispatch': {verdict: 'pass', receipt: {operationId: 'del-race-v3'}}},
  }));
  assert.equal(outcome.verdict, 'reject-to-author');
  assert.equal(outcome.reason, 'review-findings');
  assert.equal(outcome.receipt.kind, 'review');
  assert.equal(outcome.receipt.delegationId, 'del-race-v3');
  assert.equal(outcome.receipt.sha, sha);
  assert.equal(outcome.receipt.totalFindings, 1);
  assert.equal(outcome.receipt.advisoryFindings, 1);
  assert.deepEqual(outcome.receipt.findings.map(item => item.path), ['src/file-2.mjs']);
  assert.match(outcome.summary, /已落库权威阻塞发现/);
  assert.doesNotMatch(outcome.summary, /过时邮箱首封仅建议/);
});

test('TD-01b AC2: domain repair memory builds bounded entries, tracks repeat fingerprints, and renders soft-stop guidance', () => {
  assert.equal(DEFAULT_REPAIR_MEMORY_LIMIT, 5);
  assert.equal(formatRepairHistoryBlock([]), '');
  assert.equal(formatRepairHistoryBlock(null), '');

  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const emojiImpact = 'x'.repeat(155) + '😀' + 'y'.repeat(30);
  const reviewOutcome1 = {
    verdict: 'reject-to-author',
    reason: 'review-findings',
    receipt: {
      kind: 'review',
      delegationId: 'del-1',
      sha: sha1,
      findings: [
        makeFinding(1, { path: 'src/a.mjs', line: 10, impact: emojiImpact }),
        makeFinding(2, { path: 'src/b.mjs', line: 20, impact: 'second defect' }),
        makeFinding(3, { path: 'src/c.mjs', line: 30, impact: 'third defect' }),
        makeFinding(4, { path: 'src/d.mjs', line: 40, impact: 'fourth truncated' }),
      ],
    },
  };
  const entry1 = buildRepairMemoryEntry({ round: 1, sha: sha1, stage: 'pre-publish', gateId: 'candidate-review', outcome: reviewOutcome1 });
  assert.equal(entry1.round, 1);
  assert.equal(entry1.sha, sha1);
  assert.equal(entry1.stage, 'pre-publish');
  assert.equal(entry1.gateId, 'candidate-review');
  assert.equal(entry1.reason, 'review-findings');
  assert.equal(entry1.highlights.length, 3);
  assert.equal(entry1.highlights[0].isWellFormed(), true);
  assert.ok(entry1.highlights[0].length <= 160);
  assert.match(entry1.fingerprint, /^[a-f0-9]{16}$/);

  // Same finding on a new commit SHA and shifted line number yields the exact same fingerprint.
  const entry2Same = buildRepairMemoryEntry({
    round: 2,
    sha: sha2,
    stage: 'pre-publish',
    gateId: 'candidate-review',
    outcome: {
      ...reviewOutcome1,
      receipt: {
        ...reviewOutcome1.receipt,
        delegationId: 'del-2',
        sha: sha2,
        findings: reviewOutcome1.receipt.findings.map(item => ({ ...item, line: item.line + 5 })),
      },
    },
  });
  assert.equal(entry2Same.fingerprint, entry1.fingerprint);

  // Verification failures with different checkUrl share the same fingerprint.
  const ci1 = buildRepairMemoryEntry({
    round: 1, sha: sha1, stage: 'candidate', gateId: 'candidate-verification',
    outcome: { verdict: 'reject-to-author', reason: 'unit-test-failed', receipt: { kind: 'verification', checkUrl: 'https://github.com/a/b/actions/runs/1' } },
  });
  const ci2 = buildRepairMemoryEntry({
    round: 2, sha: sha2, stage: 'candidate', gateId: 'candidate-verification',
    outcome: { verdict: 'reject-to-author', reason: 'unit-test-failed', receipt: { kind: 'verification', checkUrl: 'https://github.com/a/b/actions/runs/2' } },
  });
  assert.equal(ci1.fingerprint, ci2.fingerprint);

  // Path-gate violations produce deterministic highlights and fingerprints.
  const pg = buildRepairMemoryEntry({
    round: 3, sha: sha2, stage: 'pre-publish', gateId: 'push-initial-candidate',
    outcome: {
      verdict: 'reject-to-author',
      reason: '敏感路径拒绝',
      receipt: { kind: 'path-gate', pathGate: { violations: [{ path: '.github/workflows/ci.yml', rule: 'platform.github-workflows' }] } },
    },
  });
  assert.deepEqual(pg.highlights, ['platform.github-workflows: .github/workflows/ci.yml']);
  assert.notEqual(pg.fingerprint, entry1.fingerprint);

  // Sliding window preserves latest 5 entries without mutating input array.
  let history = [];
  for (let i = 1; i <= 7; i++) {
    history = appendRepairHistory(history, { ...entry1, round: i, fingerprint: `fp-${i}` });
  }
  assert.deepEqual(history.map(item => item.round), [3, 4, 5, 6, 7]);

  // Repeat analysis: consecutive vs non-consecutive.
  assert.deepEqual(analyzeRepairRepeat([], entry1), { repeatCount: 0, consecutiveSame: false, priorRounds: [] });
  const consecutive = analyzeRepairRepeat([entry1], entry2Same);
  assert.deepEqual(consecutive, { repeatCount: 1, consecutiveSame: true, priorRounds: [1] });
  const singleNonConsecutive = analyzeRepairRepeat([entry1, pg], entry2Same);
  assert.deepEqual(singleNonConsecutive, { repeatCount: 1, consecutiveSame: false, priorRounds: [1] });
  const doubleNonConsecutive = analyzeRepairRepeat([entry1, pg, entry2Same, { ...pg, round: 4 }], { ...entry2Same, round: 5 });
  assert.deepEqual(doubleNonConsecutive, { repeatCount: 2, consecutiveSame: false, priorRounds: [1, 2] });

  // Format block: non-repeated omits soft-stop; consecutive or repeatCount>=2 emits XIESHU_BLOCKED soft-stop guidance.
  const plainBlock = formatRepairHistoryBlock([entry1], { repeatCount: 0, consecutiveSame: false, priorRounds: [] });
  assert.match(plainBlock, /repairHistory \(1\):/);
  assert.doesNotMatch(plainBlock, /XIESHU_BLOCKED|repeatWarning/);

  const consecutiveBlock = formatRepairHistoryBlock([entry1], consecutive);
  assert.match(consecutiveBlock, /repeatWarning:/);
  assert.match(consecutiveBlock, /XIESHU_BLOCKED/);

  const doubleBlock = formatRepairHistoryBlock([entry1, pg, entry2Same, { ...pg, round: 4 }], doubleNonConsecutive);
  assert.match(doubleBlock, /repeatWarning:.*1、2/);
  assert.match(doubleBlock, /XIESHU_BLOCKED/);
});

test('TD-01b AC3 & AC4: v4 review gates honor verified reviewRiskAcceptance across pre-publish, pre-merge, and beforeWrite while v3/v2/v1 ignore it; author-feedback@v3 forwards repairHistory and v2 stays byte-identical', async t => {
  const mergeSha = 'e'.repeat(40);
  let mergeCalls = 0;
  const fixture = await createFixture(t, {
    githubMethods: {
      mergeCandidate: async (_input, _pr, _sha, { beforeWrite }) => {
        await beforeWrite();
        mergeCalls++;
        return { mergeSha };
      },
    },
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  const { activities, gateContext, putReviewDelegation, sentBodies, orcaHistory, sha, filename } = fixture;

  const mixed = [
    makeFinding(1, { severity: 'blocking', impact: 'blocking defect' }),
    makeFinding(2, { severity: 'advisory', impact: 'advisory note' }),
  ];
  putReviewDelegation('del-risk-v4', mixed);

  const validAcceptance = {
    sha,
    delegationId: 'del-risk-v4',
    decisionId: 'risk-dec-42',
    reason: '维护者已评估影响并批准风险放行',
  };

  // 1. Valid reviewRiskAcceptance passes candidate-review@v4, merge-review@v4, and merge-candidate.beforeWrite.
  const prePublishPass = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-risk-v4' } } },
    reviewRiskAcceptance: validAcceptance,
  }));
  assert.equal(prePublishPass.verdict, 'pass');
  assert.deepEqual(prePublishPass.receipt, {
    kind: 'review-risk-accepted',
    delegationId: 'del-risk-v4',
    sha,
    decisionId: 'risk-dec-42',
    reason: '维护者已评估影响并批准风险放行',
    blockingFindings: 1,
    advisoryFindings: 1,
  });

  const preMergePass = await activities.evaluateGate(gateContext('merge-review', {
    pr: 42,
    review: { operationId: 'del-risk-v4' },
    reviewRiskAcceptance: validAcceptance,
  }));
  assert.deepEqual(preMergePass.receipt, prePublishPass.receipt);

  const mergeCtx = gateContext('merge-candidate', {
    pr: 42,
    round: 1,
    review: { operationId: 'del-risk-v4' },
    reviewRiskAcceptance: validAcceptance,
    approval: { decisionId: 'dec-merge-1' },
    verification: { runId: 1, attempt: 1, baseSha },
  });
  const mergeIntent = await activities.ensureGateIntent(mergeCtx);
  const merged = await activities.dispatchGateOnce(mergeCtx, mergeIntent.operationKey);
  assert.equal(merged.verdict, 'pass');
  assert.deepEqual(merged.receipt, { mergeSha });
  assert.equal(mergeCalls, 1);

  // 2. Mismatched sha, delegationId, empty reason, pending review, or disabled plugin NEVER bypass review.
  for (const bad of [
    { ...validAcceptance, sha: '0'.repeat(40) },
    { ...validAcceptance, delegationId: 'del-other' },
    { ...validAcceptance, decisionId: 'bad\nid' },
    { ...validAcceptance, reason: '   ' },
  ]) {
    const rejected = await activities.evaluateGate(gateContext('candidate-review', {
      stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-risk-v4' } } },
      reviewRiskAcceptance: bad,
    }));
    assert.equal(rejected.verdict, 'reject-to-author');
  }
  putReviewDelegation('del-pending-v4', [], { completed: false });
  const pendingWait = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-pending-v4' } } },
    reviewRiskAcceptance: { ...validAcceptance, delegationId: 'del-pending-v4' },
  }));
  assert.equal(pendingWait.verdict, 'wait');

  const db = openProjectStore(filename);
  putSetting(db, 'review.dispatchEnabled', false, {repository: repository});
  db.close();
  const disabledBlock = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-risk-v4' } } },
    reviewRiskAcceptance: validAcceptance,
  }));
  assert.equal(disabledBlock.verdict, 'block-for-human');
  assert.equal(disabledBlock.reason, 'review-disabled');
  const dbRestore = openProjectStore(filename);
  putSetting(dbRestore, 'review.dispatchEnabled', true, {repository: repository});
  dbRestore.close();

  // 3. author-feedback@v3 attaches repairHistory + repeatWarning and reconciles deterministically.
  const rejectOutcome = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-risk-v4' } } },
  }));
  assert.equal(rejectOutcome.verdict, 'reject-to-author');
  const entry = buildRepairMemoryEntry({ round: 1, sha, stage: 'pre-publish', gateId: 'candidate-review', outcome: rejectOutcome });
  const fbCtx = gateContext('author-feedback', {
    pr: null,
    round: 2,
    feedback: rejectOutcome,
    repairHistory: [entry],
    repeat: { repeatCount: 1, consecutiveSame: true, priorRounds: [1] },
  });
  const fbIntent = await activities.ensureGateIntent(fbCtx);
  const lost = await activities.dispatchGateOnce(fbCtx, fbIntent.operationKey);
  assert.equal(lost.verdict, 'reconcile-required');
  assert.match(sentBodies[0], /repairHistory \(1\):/);
  assert.match(sentBodies[0], /repeatWarning:/);
  assert.match(sentBodies[0], /XIESHU_BLOCKED/);
  orcaHistory.push({ kind: 'message', role: 'user', text: sentBodies[0], messageId: 'msg_v3_reconciled' });
  assert.deepEqual(await activities.reconcileGateByOriginalKey(fbCtx, fbIntent.operationKey), {
    verdict: 'pass',
    operationKey: fbIntent.operationKey,
    receipt: { status: 'confirmed', messageId: 'msg_v3_reconciled' },
  });

  // 4. Legacy v3 manifest ignores reviewRiskAcceptance AND author-feedback@v2 ignores repairHistory (byte-identical to v2).
  const v3 = await createFixture(t, {
    manifest: legacyReviewV3Manifest,
    githubMethods: {
      mergeCandidate: async (_input, _pr, _sha, { beforeWrite }) => {
        await beforeWrite();
        assert.fail('legacy v3 merge-candidate must NOT honor reviewRiskAcceptance');
      },
    },
  });
  v3.putReviewDelegation('del-legacy-v3', [makeFinding(1, { severity: 'blocking', impact: 'legacy v3 block' })]);
  const v3Risk = { ...validAcceptance, sha: v3.sha, delegationId: 'del-legacy-v3' };
  const v3Reject = await v3.activities.evaluateGate(v3.gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-legacy-v3' } } },
    reviewRiskAcceptance: v3Risk,
  }));
  assert.equal(v3Reject.verdict, 'reject-to-author');
  const v3MergeWriteCtx = v3.gateContext('merge-candidate', {
    pr: 42,
    round: 1,
    review: { operationId: 'del-legacy-v3' },
    reviewRiskAcceptance: v3Risk,
    approval: { decisionId: 'dec-v3' },
    verification: { runId: 1, attempt: 1, baseSha },
  });
  const v3MergeIntent = await v3.activities.ensureGateIntent(v3MergeWriteCtx);
  const v3MergeOutcome = await v3.activities.dispatchGateOnce(v3MergeWriteCtx, v3MergeIntent.operationKey);
  assert.equal(v3MergeOutcome.verdict, 'block-for-human');
  assert.equal(v3MergeOutcome.reason, 'review-changed-before-merge');

  const v2FbCtx = v3.gateContext('author-feedback', {
    pr: null,
    round: 2,
    feedback: v3Reject,
    repairHistory: [entry],
    repeat: { repeatCount: 1, consecutiveSame: true, priorRounds: [1] },
  });
  const v2FbIntent = await v3.activities.ensureGateIntent(v2FbCtx);
  assert.equal((await v3.activities.dispatchGateOnce(v2FbCtx, v2FbIntent.operationKey)).verdict, 'pass');
  assert.doesNotMatch(v3.sentBodies[0], /repairHistory|repeatWarning/);
});

test('TD-01b B3: lone UTF-16 surrogates in reviewer findings are normalized via toWellFormed so lost-receipt reconcile matches UTF-8 round-trip', async t => {
  const loneFinding = {
    path: 'src/bad\ud800path.mjs',
    line: 7,
    side: 'candidate',
    severity: 'blocking',
    trigger: 'trigger \udfff edge',
    impact: 'broken \ud800 surrogate impact',
    evidence: 'ev \ud800',
    counterevidence: 'ce \udfff',
  };
  const compacted = compactReviewFindings([loneFinding]);
  for (const field of ['path', 'trigger', 'impact', 'evidence', 'counterevidence']) {
    assert.equal(compacted.findings[0][field].isWellFormed(), true);
    assert.doesNotMatch(compacted.findings[0][field], /[\uD800-\uDFFF]/);
  }
  const summary = formatReviewSummary(compacted);
  assert.equal(summary.isWellFormed(), true);
  assert.doesNotMatch(summary, /[\uD800-\uDFFF]/);

  // Valid astral surrogate pairs (emoji) are still preserved intact.
  const emojiCompacted = compactReviewFindings([makeFinding(1, { impact: '保持有效 😀 代理对' })]);
  assert.equal(emojiCompacted.findings[0].impact, '保持有效 😀 代理对');
  assert.equal(emojiCompacted.findings[0].impact.isWellFormed(), true);

  const memEntry = buildRepairMemoryEntry({
    round: 1,
    sha: 'a'.repeat(40),
    stage: 'pre-publish',
    gateId: 'candidate-review',
    outcome: {
      reason: 'review-findings',
      summary,
      receipt: { kind: 'review', findings: [loneFinding] },
    },
  });
  assert.equal(memEntry.highlights[0].isWellFormed(), true);
  assert.doesNotMatch(memEntry.highlights[0], /[\uD800-\uDFFF]/);

  // Full author-feedback@v3 lost-receipt -> UTF-8 argv round-trip -> reconcileGateByOriginalKey flow.
  const fixture = await createFixture(t, {
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  const { activities, gateContext, putReviewDelegation, sentBodies, orcaHistory, stateRoot, sha } = fixture;
  putReviewDelegation('del-lone-surrogate', [loneFinding]);
  const rejectOutcome = await activities.evaluateGate(gateContext('candidate-review', {
    stageOutcomes: { 'review-dispatch': { verdict: 'pass', receipt: { operationId: 'del-lone-surrogate' } } },
  }));
  assert.equal(rejectOutcome.verdict, 'reject-to-author');
  assert.doesNotMatch(JSON.stringify(rejectOutcome), /\\u[dD][89a-fA-F][0-9a-fA-F]{2}|[\uD800-\uDFFF]/);

  const priorEntry = buildRepairMemoryEntry({
    round: 1, sha, stage: 'pre-publish', gateId: 'candidate-review', outcome: rejectOutcome,
  });
  const fbCtx = gateContext('author-feedback', {
    pr: null,
    round: 2,
    feedback: rejectOutcome,
    repairHistory: [priorEntry],
    repeat: { repeatCount: 1, consecutiveSame: true, priorRounds: [1] },
  });
  const fbIntent = await activities.ensureGateIntent(fbCtx);
  const lost = await activities.dispatchGateOnce(fbCtx, fbIntent.operationKey);
  assert.equal(lost.verdict, 'reconcile-required');
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].isWellFormed(), true);
  assert.doesNotMatch(sentBodies[0], /[\uD800-\uDFFF]/);

  const receiptDir = path.join(path.dirname(taskApprovalFile(stateRoot, threadId)), 'feedback');
  const [receiptFile] = await readdir(receiptDir);
  const savedIntent = JSON.parse(await readFile(path.join(receiptDir, receiptFile), 'utf8'));
  const utf8RoundTrip = Buffer.from(sentBodies[0], 'utf8').toString('utf8');
  assert.equal(savedIntent.body, utf8RoundTrip);

  orcaHistory.push({ kind: 'message', role: 'user', text: utf8RoundTrip, messageId: 'msg_wellformed_reconciled' });
  const reconciled = await activities.reconcileGateByOriginalKey(fbCtx, fbIntent.operationKey);
  assert.deepEqual(reconciled, {
    verdict: 'pass',
    operationKey: fbIntent.operationKey,
    receipt: { status: 'confirmed', messageId: 'msg_wellformed_reconciled' },
  });
});

test('TD-01b B3a: legacy author-feedback@v2 reconciles pre-upgrade persisted complete intent containing raw lone surrogates while v3 normalizes them', async t => {
  const loneFinding = {
    path: 'src/legacy\ud800.mjs',
    line: 9,
    side: 'candidate',
    severity: 'blocking',
    trigger: 'legacy trigger \udfff',
    impact: 'legacy \ud800 surrogate impact',
    evidence: 'legacy ev \ud800',
    counterevidence: 'legacy ce',
  };
  const legacyFixture = await createFixture(t, {
    manifest: legacyReviewV3Manifest,
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  const rawFeedback = {
    verdict: 'reject-to-author',
    reason: 'review-findings',
    summary: 'src/legacy\ud800.mjs:9 legacy \ud800 surrogate impact',
    receipt: {
      kind: 'review',
      delegationId: 'del-legacy-lone',
      sha: legacyFixture.sha,
      findings: [loneFinding],
      totalFindings: 1,
      omittedFindings: 0,
    },
  };
  const v2Ctx = legacyFixture.gateContext('author-feedback', {
    pr: null,
    round: 1,
    feedback: rawFeedback,
  });
  const v2Intent = await legacyFixture.activities.ensureGateIntent(v2Ctx);
  // Transition gate_intents to reconcile-required as in an in-flight pre-upgrade run whose receipt was lost.
  const v2Lost = await legacyFixture.activities.dispatchGateOnce(v2Ctx, v2Intent.operationKey);
  assert.equal(v2Lost.verdict, 'reconcile-required');
  const receiptDir = path.join(path.dirname(taskApprovalFile(legacyFixture.stateRoot, threadId)), 'feedback');
  const [receiptFile] = await readdir(receiptDir);
  const receiptPath = path.join(receiptDir, receiptFile);
  const preUpgradeV2Body = [
    `workflowId: ${threadId}`,
    `key: ${v2Intent.operationKey}`,
    `sha: ${legacyFixture.sha}`,
    'checkUrl: ',
    `summary: ${rawFeedback.summary}`,
    '',
    formatReviewFeedbackBlock(rawFeedback.receipt, { wellFormed: false }),
    '',
    '请根据以上反馈修复问题，运行测试，并提交修复。修复提交通过验证后，在本 Orca 会话的最终答复最后一行输出：',
    `XIESHU_CANDIDATE ${threadId} <完整SHA>`,
    '不要推送远端，也不要自行创建 PR。',
  ].join('\n');
  assert.match(preUpgradeV2Body, /\ud800/, 'pre-upgrade v2 persisted body intentionally retains raw lone surrogate');
  const persisted = JSON.parse(await readFile(receiptPath, 'utf8'));
  assert.equal(persisted.body, preUpgradeV2Body);
  // Persist the pre-upgrade complete feedback intent (state: 'complete', raw lone surrogate in body).
  await writeFile(receiptPath, JSON.stringify({
    ...persisted,
    body: preUpgradeV2Body,
    state: 'complete',
    attemptedAt: '2026-12-07T00:00:00.000Z',
    messageId: 'msg_legacy_v2_complete',
  }, null, 2));

  // Reconciling the persisted pre-upgrade author-feedback@v2 intent must succeed directly without payload mismatch.
  const confirmed = await legacyFixture.activities.reconcileGateByOriginalKey(v2Ctx, v2Intent.operationKey);
  assert.deepEqual(confirmed, {
    verdict: 'pass',
    operationKey: v2Intent.operationKey,
    receipt: { status: 'confirmed', messageId: 'msg_legacy_v2_complete' },
  });

  // Meanwhile author-feedback@v3 normalizes raw lone surrogates in reviewFeedback and reconciles across UTF-8 round-trip.
  const v3Fixture = await createFixture(t, {
    orcaSend: () => { throw new Error('response lost after delivery'); },
  });
  const v3Feedback = {
    ...rawFeedback,
    summary: 'src/legacy\ufffd.mjs:9 legacy \ufffd surrogate impact',
    receipt: { ...rawFeedback.receipt, sha: v3Fixture.sha },
  };
  const v3Ctx = v3Fixture.gateContext('author-feedback', {
    pr: null,
    round: 1,
    feedback: v3Feedback,
  });
  const v3Intent = await v3Fixture.activities.ensureGateIntent(v3Ctx);
  const v3Lost = await v3Fixture.activities.dispatchGateOnce(v3Ctx, v3Intent.operationKey);
  assert.equal(v3Lost.verdict, 'reconcile-required');
  assert.equal(v3Fixture.sentBodies[0].isWellFormed(), true);
  assert.doesNotMatch(v3Fixture.sentBodies[0], /[\uD800-\uDFFF]/);
  const utf8RoundTrip = Buffer.from(v3Fixture.sentBodies[0], 'utf8').toString('utf8');
  v3Fixture.orcaHistory.push({ kind: 'message', role: 'user', text: utf8RoundTrip, messageId: 'msg_v3_wellformed_ok' });
  assert.deepEqual(await v3Fixture.activities.reconcileGateByOriginalKey(v3Ctx, v3Intent.operationKey), {
    verdict: 'pass',
    operationKey: v3Intent.operationKey,
    receipt: { status: 'confirmed', messageId: 'msg_v3_wellformed_ok' },
  });
});

test('boundFeedbackText enforces default/custom limits, invalid limit fallback, and well-formed surrogate handling', () => {
  assert.equal(boundFeedbackText('abc', 2), 'ab');
  const long = 'x'.repeat(2000);
  assert.equal(boundFeedbackText(long).length, 1000);
  assert.equal(boundFeedbackText(long, 17).length, 17);
  assert.equal(boundFeedbackText(long, 0).length, 1000);
  const broken = 'a\uD800b';
  assert.equal(boundFeedbackText(broken, 3).isWellFormed(), true);
  assert.equal(boundFeedbackText(broken, 1), 'a');
});
