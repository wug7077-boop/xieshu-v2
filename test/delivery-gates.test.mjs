import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryGateEvidence } from '../packages/experiment-records/src/delivery-gates.mjs';
import { issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { deliverySummary, rules } from '../packages/precommit-workbench/client/gate-rules.js';

const repository = 'acme/tool';
const workflowId = 'issue-55';
const blocked = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const mergeSha = 'c'.repeat(40);
const baseSha = 'd'.repeat(40);
const version = 'e'.repeat(64);
const pathPolicyDigest = 'f'.repeat(64);
const branch = 'xieshu/' + workflowId;
const input = {repository, workflowId, branch, baseBranch:'main', pathPolicyDigest};
const approval = {repository, pr:12, sha:candidate, decisionId:'decision-12'};

function payload(...values) {
  return {payloads: values.map(value => ({
    metadata:{encoding:'anNvbi9wbGFpbg=='},
    data:Buffer.from(JSON.stringify(value)).toString('base64'),
  }))};
}

function historyFor() {
  const events = [];
  function event(type, key, detail) {
    const eventId = events.length + 1;
    events.push({eventId, eventType:'EVENT_TYPE_' + type, [key + 'EventAttributes']:detail});
    return eventId;
  }
  function schedule(name, args) {
    return event('ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduled', {activityType:{name}, input:payload(...args)});
  }
  function completed(name, args, result) {
    return event('ACTIVITY_TASK_COMPLETED', 'activityTaskCompleted', {
      scheduledEventId:schedule(name, args), result:payload(result),
    });
  }
  function rejected(args, details) {
    return event('ACTIVITY_TASK_FAILED', 'activityTaskFailed', {
      scheduledEventId:schedule('pushInitialCandidate', args),
      failure:{applicationFailureInfo:{type:'SensitivePathsBlocked', details:payload(details)}},
    });
  }
  event('WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStarted', {input:payload(input)});
  const details = {sha:blocked, baseSha, version, violations:[{rule:'project.path', path:'private/deploy.yml'}]};
  const blockEvent = rejected([input, blocked], details);
  rejected([{...input, workflowId:'another-task'}, blocked], details);
  rejected([input, candidate], details);
  const feedbackEvent = completed('sendFeedback', [input, {
    key:workflowId + ':' + blocked + ':path-policy', sha:blocked, pathGate:details,
  }], {messageId:'receipt'});
  const publishEvent = completed('publishCandidate', [input, candidate], {head:candidate, pr:12});
  completed('reconcilePublication', [input, candidate, {pr:12, previousSha:blocked}],
    {head:candidate, remoteHead:null, pr:12, status:'pending'});
  const ciEvent = completed('inspectCandidate', [input, 12, candidate], {head:candidate, status:'passed'});
  completed('inspectCandidate', [input, 12, blocked], {head:blocked, status:'failed'});
  completed('inspectCandidate', [input, 19, candidate], {head:candidate, status:'failed'});
  completed('inspectCandidate', [{...input, workflowId:'another-task'}, 12, candidate], {head:candidate, status:'failed'});
  const accepted = event('WORKFLOW_EXECUTION_UPDATE_ACCEPTED', 'workflowExecutionUpdateAccepted',
    {acceptedRequest:{input:{name:'approve', args:payload(approval)}}});
  const merged = completed('mergeCandidate', [{...input, approval}, 12, candidate], {mergeSha});
  completed('mergeCandidate', [{...input, approval:{...approval, decisionId:'unrelated'}}, 12, candidate], {mergeSha});
  return {history:{events}, publishEvent, ciEvent, blockEvent, feedbackEvent, accepted, merged};
}

test('gate evidence binds CI, approval, merge and earlier path failures to one Run', () => {
  const {history, publishEvent, ciEvent, blockEvent, feedbackEvent, accepted, merged} = historyFor();
  const scope = {repository, candidateSha:candidate, pr:'https://github.com/acme/tool/pull/12', mergeSha};
  const evidence = deliveryGateEvidence(history, scope);
  assert.equal(evidence.pathPolicyDigest, pathPolicyDigest);
  assert.equal(evidence.publication.eventId, publishEvent);
  assert.deepEqual(evidence.ci, {eventId:ciEvent, status:'passed', checkUrl:null});
  assert.equal(evidence.approval.eventId, accepted);
  assert.deepEqual(evidence.merge, {eventId:merged, sha:mergeSha});
  assert.deepEqual(evidence.blocks, [{
    eventId:blockEvent, feedbackEventId:feedbackEvent, activity:'pushInitialCandidate',
    candidateSha:blocked, baseSha, version, violations:[{rule:'project.path', path:'private/deploy.yml'}],
  }]);
  const other = deliveryGateEvidence(history, {...scope, candidateSha:blocked});
  assert.equal(other.approval, null);
  assert.equal(other.merge, null);
  assert.equal(other.ci.status, 'failed');
});

test('ordinary deliveryCoreV2 gate evidence projects publication, CI, rerun, merge and path blocks', () => {
  const runId = '33333333-3333-4333-8333-333333333333';
  const manifest = issueDeliveryManifest;
  const gate = id => manifest.entries.find(entry => entry.id === id);
  const keyFor = digit => 'delivery-gate:' + digit.repeat(64);
  const v2Start = {
    engineVersion: 'v2',
    repository,
    workflowId,
    issue: 55,
    baseBranch: 'main',
    profileDigest: '1'.repeat(64),
    pathPolicyDigest,
    pathMode: 'strict',
    gateManifest: manifest,
  };
  const events = [];
  function event(type, key, detail) {
    const eventId = events.length + 1;
    events.push({eventId, eventType: 'EVENT_TYPE_' + type, [key + 'EventAttributes']: detail});
    return eventId;
  }
  function completed(name, args, result) {
    const scheduledEventId = event('ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduled',
      {activityType: {name}, input: payload(...args)});
    return event('ACTIVITY_TASK_COMPLETED', 'activityTaskCompleted', {scheduledEventId, result: payload(result)});
  }

  event('WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStarted', {
    workflowType: {name: 'deliveryCoreV2'},
    originalExecutionRunId: runId,
    input: payload(v2Start),
  });

  const blockedTarget = {repository, pr: null, branch, sha: blocked, baseSha, policyDigest: pathPolicyDigest, reportId: 'rep-1'};
  const pathGate = {sha: blocked, baseSha, version, violations: [{rule: 'project.path', path: 'private/deploy.yml'}]};
  const blockEvent = completed('dispatchGateOnce', [{
    instanceId: runId, stage: 'pre-publish', round: 1, target: blockedTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('push-initial-candidate'),
  }, keyFor('1')], {verdict: 'reject-to-author', operationKey: keyFor('1'), reason: '敏感路径阻断',
    receipt: {kind: 'path-gate', pathGate}});
  const feedbackEvent = completed('dispatchGateOnce', [{
    instanceId: runId, stage: 'feedback', round: 1, target: blockedTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('author-feedback'),
    feedback: {reason: '敏感路径阻断', receipt: {kind: 'path-gate', pathGate}},
  }, keyFor('2')], {verdict: 'pass', operationKey: keyFor('2'), receipt: {status: 'confirmed', messageId: 'msg-1'}});

  const preTarget = {repository, pr: null, branch, sha: candidate, baseSha, policyDigest: pathPolicyDigest, reportId: 'rep-2'};
  const prTarget = {...preTarget, pr: 12};
  const publishEvent = completed('dispatchGateOnce', [{
    instanceId: runId, stage: 'pre-publish', round: 2, target: preTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('publish-candidate'),
  }, keyFor('3')], {verdict: 'pass', operationKey: keyFor('3'), receipt: {pr: 12, head: candidate}});

  const verification = {
    repository, pr: 12, headSha: candidate, headBranch: branch, baseBranch: 'main',
    runId: 7001, attempt: 1, baseSha, testedSha: candidate,
  };
  const ciEvent = completed('evaluateGate', [{
    instanceId: runId, stage: 'candidate', round: 2, target: prTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('candidate-verification'),
  }], {
    verdict: 'pass', repository, pr: 12, branch, sha: candidate, baseSha, policyDigest: pathPolicyDigest,
    evidenceId: 'ev-ci-1', receipt: verification,
  });

  const accepted = event('WORKFLOW_EXECUTION_UPDATE_ACCEPTED', 'workflowExecutionUpdateAccepted',
    {acceptedRequest: {input: {name: 'approve', args: payload(approval)}}});
  event('WORKFLOW_EXECUTION_UPDATE_COMPLETED', 'workflowExecutionUpdateCompleted',
    {acceptedEventId: accepted, outcome: {success: payload({status: 'accepted', pr: 12, sha: candidate})}});

  const rerunEvent = completed('dispatchGateOnce', [{
    instanceId: runId, stage: 'pre-merge', round: 2, target: prTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('verification-rerun'), approval, verification,
  }, keyFor('4')], {
    verdict: 'pass', operationKey: keyFor('4'),
    receipt: {status: 'requested', runId: 7001, previousAttempt: 1, expectedAttempt: 2},
  });
  const rerunProof = {...verification, attempt: 2};
  const verifiedRerunEvent = completed('evaluateGate', [{
    instanceId: runId, stage: 'pre-merge', round: 2, target: prTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('verified-rerun'), verification,
  }], {
    verdict: 'pass', repository, pr: 12, branch, sha: candidate, baseSha, policyDigest: pathPolicyDigest,
    evidenceId: 'ev-rerun-2', receipt: rerunProof,
  });
  const mergeEvent = completed('dispatchGateOnce', [{
    instanceId: runId, stage: 'pre-merge', round: 2, target: prTarget,
    manifestDigest: manifest.manifestDigest, gate: gate('merge-candidate'), approval, verification: rerunProof,
  }, keyFor('5')], {verdict: 'pass', operationKey: keyFor('5'), receipt: {mergeSha}});

  const scope = {repository, candidateSha: candidate, pr: 'https://github.com/acme/tool/pull/12', mergeSha};
  const evidence = deliveryGateEvidence({events}, scope);
  assert.equal(evidence.publication.eventId, publishEvent);
  assert.equal(evidence.publication.activity, 'publishCandidate');
  assert.equal(evidence.ci.eventId, ciEvent);
  assert.equal(evidence.ci.status, 'passed');
  assert.equal(evidence.approval.eventId, accepted);
  assert.equal(evidence.verification.candidate.eventId, ciEvent);
  assert.equal(evidence.verification.premerge.eventId, verifiedRerunEvent);
  assert.equal(evidence.verification.premerge.status, 'passed');
  assert.ok(rerunEvent < verifiedRerunEvent);
  assert.deepEqual(evidence.merge, {eventId: mergeEvent, sha: mergeSha});
  assert.deepEqual(evidence.blocks, [{
    eventId: blockEvent, feedbackEventId: feedbackEvent, activity: 'pushInitialCandidate',
    candidateSha: blocked, baseSha, version, violations: pathGate.violations,
  }]);

  const summary = deliverySummary(rules, {
    project: {repository, profileDigest: v2Start.profileDigest, workflow: 'ci.yml', job: 'checks',
      pathPolicy: {rules: []}, pathAllowlist: {enabled: true, paths: ['README.md']}},
    task: {issue: 55, workflowId, runId, policy: {state: 'pinned', version, digest: pathPolicyDigest, mode: 'strict', allowlist: ['README.md'], rules: [], exceptions: []}},
    run: {status: 'available', workflowId, runId, issue: 55, evidenceSource: 'history', phase: 'merged',
      executionStatus: 'COMPLETED', pr: scope.pr, candidateSha: candidate, mergeSha, ciStatus: 'passed', gateEvidence: evidence},
    deliveries: {status: 'available', runs: [{workflowId, runId, issue: 55}]},
  });
  assert.equal(summary.kind, 'pass');
  assert.equal(summary.title, '候选已合并');
});
