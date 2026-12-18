import test from 'node:test';
import assert from 'node:assert/strict';
import { candidateMergeGate } from '../src/domain/shadow.mjs';
import { shadowDeliveryStep } from './fixtures/legacy/domain/shadow.mjs';

const h1='1'.repeat(40), h2='2'.repeat(40);
test('decline is event-only and a new plan does not inherit the decline',()=>{
  const view={next:{action:'plan-confirm',state:'decision',candidate:h1,decision:{candidate:h1,status:'declined-reference'}}};
  assert.equal(shadowDeliveryStep({view}).disposition,'external-wait');
  assert.equal(shadowDeliveryStep({view:{next:{...view.next,candidate:h2}}}).disposition,'observe');
});
test('handoff binds role, generation and action digest before permitting apply',()=>{
  const view={actor:'lead',actionDigest:'new',next:{action:'accept-topic-lead',state:'work'}};
  const req={view,appliedDigest:'new',expectedGeneration:2,appliedGeneration:2};
  assert.equal(shadowDeliveryStep(req).disposition,'allow');
  for(const patch of [{view:{...view,actor:'coordinator'}},{appliedDigest:'old'},{appliedGeneration:1},{attemptedAction:'assign-topic-lead'}])
    assert.equal(shadowDeliveryStep({...req,...patch}).disposition,'reject');
});
test('a decision reference must bind the current scoped operation',()=>{
  const view={next:{action:'merge',state:'work',authorization:'merge',pr:1,candidate:h2},actionDigest:'new'};
  assert.equal(shadowDeliveryStep({view,appliedDigest:'new',decision:{stage:'merge',state:'approval-reference',pr:1,candidate:h1}}).disposition,'reject');
});
test('merge requires the checked and explicitly approved current head of the same PR',()=>{
  const approval={repository:'a/b',pr:1,sha:h2,decisionId:'user-event'};
  const r={repository:'a/b',pr:1,sha:h2,currentHead:h2,approval,check:{head:h2,status:'passed'}};
  assert.equal(candidateMergeGate(r),'eligible');
  const pending = { ...r, check: {head: h2, status: 'pending'} };
  assert.equal(candidateMergeGate(pending), 'pending-check');
  assert.equal(candidateMergeGate({...pending, currentHead:h1}), 'stale-candidate');
  assert.equal(candidateMergeGate({...pending, approval:{...approval,sha:h1}}), 'missing-approval');
  assert.equal(candidateMergeGate({...r, check:{head:h1,status:'pending'}}), 'unverified-candidate');
  for(const change of [{currentHead:h1},{approval:{...approval,sha:h1}},{approval:{...approval,pr:2}},{approval:null},{check:{head:h1,status:'passed'}},{check:{head:h2,status:'pending'}}])
    assert.notEqual(candidateMergeGate({...r,...change}),'eligible');
});
