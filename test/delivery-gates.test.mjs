import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryGateEvidence } from '../packages/experiment-records/src/delivery-gates.mjs';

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
