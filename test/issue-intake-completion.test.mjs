import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { activities, handlers } from './fixtures/issue-intake-workflow-runtime.mjs';

const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@temporalio/workflow') {
    return next(new URL('./fixtures/issue-intake-workflow-runtime.mjs', import.meta.url).href, context);
  }
  return next(specifier === './issue-continuation' ? specifier + '.ts' : specifier, context);
} });
const { issueTaskIntake } = await import('../src/engine/issue-intake.ts');
hooks.deregister();

for (const scenario of ['merged', 'merged with reportId', 'closed before merge', 'claim in flight during merge', 'child failure']) {
  test('continuation delivery on intake completion: ' + scenario, async () => {
    const runId = 'delivery-run';
    const sessionId = 'session-1';
    const result = scenario === 'merged with reportId'
      ? { phase: 'merged', sha: 'a'.repeat(40), pr: 20, reportId: 'report' }
      : { phase: 'merged', sha: 'a'.repeat(40), pr: 20 };
    const delivery = { state: 'active', phase: 'merging', runId };
    const session = { state: 'busy' };
    const childResult = Promise.withResolvers();
    const watchingAgain = Promise.withResolvers();
    const claimReadStarted = Promise.withResolvers();
    const claimReadResult = Promise.withResolvers();
    Object.assign(activities, {
      child: { firstExecutionRunId: runId, result: () => childResult.promise },
      planIssueWorkspace: () => ({ operationId: 'op' }),
      launchIssueWorkspace: () => ({ status: 'bound', binding: { input: {}, receipt: {} } }),
      attachIssueConversation: () => ({ registration: { sessionId }, plan: { steps: [], replies: false } }),
      readIssueContinuation() {
        claimReadStarted.resolve();
        return claimReadResult.promise;
      },
      watchIssueContinuation(_scope, prior) {
        if (!prior.delivery) return { delivery, session };
        watchingAgain.resolve();
        return new Promise(() => {});
      },
    });
    const intake = issueTaskIntake({ bindTaskConversation: true });
    await watchingAgain.promise;
    if (scenario === 'closed before merge') {
      assert.equal((await handlers.get('setIssueContinuationMode')('closed')).mode, 'closed');
    }
    if (scenario === 'claim in flight during merge') {
      const claim = handlers.get('claimIssueContinuation')({ role: 'agent', session: sessionId }, 'step-1');
      await claimReadStarted.promise;
      childResult.resolve(result);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(handlers.get('issueContinuation')().mode, 'closed');
      assert.deepEqual(handlers.get('issueContinuation')().delivery, { ...result, reportId: undefined, state: 'ended', runId });
      claimReadResult.resolve({ delivery, session });
      assert.deepEqual(await claim, { status: 'blocked', reason: '工单续办当前不可认领' });
      const { continuation, ...top } = await intake;
      assert.deepEqual(top, result);
      assert.deepEqual(continuation.delivery, { ...top, reportId: undefined, state: 'ended', runId });
      assert.deepEqual(continuation.session, session);
      assert.deepEqual(continuation.items, []);
      assert.deepEqual(continuation.wakes, []);
    } else if (scenario === 'child failure') {
      const error = new Error('child failed');
      childResult.reject(error);
      await assert.rejects(intake, error);
      assert.deepEqual(handlers.get('issueContinuation')().delivery, delivery);
    } else {
      childResult.resolve(result);
      const { continuation, ...top } = await intake;
      assert.deepEqual(top, result);
      assert.deepEqual(continuation.delivery, { reportId: undefined, ...top, state: 'ended', runId });
      assert.deepEqual(continuation.session, session);
      assert.deepEqual(continuation.items, []);
      assert.deepEqual(continuation.wakes, []);
    }
  });
}

test('claim SLA releases only fresh items and caps wake history without a Temporal timer', async t => {
  const deliveredAt = '2026-01-01T00:00:00.000Z';
  t.mock.timers.enable({apis: ['Date'], now: Date.parse(deliveredAt)});
  const sessionId = 'bound-agent';
  const childResult = Promise.withResolvers();
  const sent = [];
  let poll;
  let facts = {session: {state: 'idle'}, requests: []};
  Object.assign(activities, {
    child: {firstExecutionRunId: 'delivery-run', result: () => childResult.promise},
    planIssueWorkspace: () => ({operationId: 'plan'}),
    launchIssueWorkspace: () => ({status: 'bound', binding: {input: {}, receipt: {}}}),
    attachIssueConversation: () => ({registration: {sessionId}, plan: {steps: [], replies: true}}),
    watchIssueContinuation() { poll = Promise.withResolvers(); return poll.promise; },
    readIssueContinuation: () => facts,
    sendIssueContinuation(_scope, wake) {
      sent.push(wake.itemIds);
      return {status: 'delivered', messageId: 'msg_' + sent.length, deliveredAt};
    },
  });
  const execution = issueTaskIntake({bindTaskConversation: true});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  for (let id = 1; id <= 65; id++) {
    facts = {...facts, requests: [...facts.requests, {id: String(id), sequence: id, answer: {sequence: id + 100}}]};
    poll.resolve(facts);
    await tick();
    assert.deepEqual(sent.at(-1), ['reply:' + id]);
    if (id === 1) {
      t.mock.timers.tick(299_999);
      poll.resolve(facts);
      await tick();
      assert.equal(handlers.get('issueContinuation')().wakes[0].status, 'delivered');
      t.mock.timers.tick(1);
    }
  }
  poll.resolve(facts);
  await tick();
  const snapshot = handlers.get('issueContinuation')();
  assert.equal(snapshot.wakes.length, 64);
  assert.ok(snapshot.wakes.every(wake => wake.status === 'claim-overdue'));
  assert.equal(sent.length, 65);
  assert.equal((await handlers.get('claimIssueContinuation')({role: 'agent', session: sessionId}, 'reply:65')).status, 'claimed');
  assert.equal(handlers.get('issueContinuation')().wakes.at(-1).status, 'settled');
  childResult.resolve({phase: 'cancelled'});
  await execution;
});

test('an Activity lost before gateway admission retries its original key only after confirmed absence', async () => {
  const child = Promise.withResolvers();
  const keys = [];
  let poll;
  const facts = {session: {state: 'idle'}, requests: [{id: 'input', sequence: 1, answer: {sequence: 2}}]};
  Object.assign(activities, {
    child: {firstExecutionRunId: 'child', result: () => child.promise},
    planIssueWorkspace: () => ({operationId: 'plan'}),
    launchIssueWorkspace: () => ({status: 'bound', binding: {input: {}, receipt: {}}}),
    attachIssueConversation: () => ({registration: {sessionId: 'owner'}, plan: {steps: [], replies: true}}),
    watchIssueContinuation() { poll = Promise.withResolvers(); return poll.promise; },
    sendIssueContinuation(_scope, wake) {
      keys.push(wake.id);
      if (keys.length === 1) throw Error('Activity did not reach the gateway');
      return {status: 'delivered', messageId: 'msg_unique'};
    },
  });
  const execution = issueTaskIntake({bindTaskConversation: true});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  for (const mail of [undefined, {reason: 'gateway unavailable'}, {status: 'uncertain'}]) {
    poll.resolve({...facts, mail});
    await tick();
    assert.equal(keys.length, 1);
  }
  poll.resolve({...facts, mail: {missing: true}});
  await tick();
  assert.deepEqual(keys, [keys[0], keys[0]]);
  assert.equal(handlers.get('issueContinuation')().wakes[0].messageId, 'msg_unique');
  child.resolve({phase: 'closed'});
  await execution;
});

test('a partial claim keeps the original multi-item wake pending until all replies are claimed', async t => {
  const deliveredAt = '2026-01-01T00:00:00.000Z';
  t.mock.timers.enable({apis: ['Date'], now: Date.parse(deliveredAt)});
  const child = Promise.withResolvers();
  const actor = {role: 'agent', session: 'owner'};
  const sent = [];
  const request = (id, sequence) => ({id, sequence, answer: {sequence: sequence + 1}});
  const facts = {session: {state: 'idle'}, requests: [request('a', 1), request('b', 3)]};
  let poll;
  Object.assign(activities, {
    child: {firstExecutionRunId: 'child', result: () => child.promise},
    planIssueWorkspace: () => ({operationId: 'plan'}),
    launchIssueWorkspace: () => ({status: 'bound', binding: {input: {}, receipt: {}}}),
    attachIssueConversation: () => ({registration: {sessionId: actor.session}, plan: {steps: [], replies: true}}),
    watchIssueContinuation() { poll = Promise.withResolvers(); return poll.promise; },
    readIssueContinuation: () => facts,
    sendIssueContinuation(_scope, wake) {
      sent.push(wake.itemIds);
      return {status: 'delivered', messageId: 'msg_' + sent.length, deliveredAt};
    },
  });
  const execution = issueTaskIntake({bindTaskConversation: true});
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const snapshot = () => handlers.get('issueContinuation')();
  const claim = id => handlers.get('claimIssueContinuation')(actor, 'reply:' + id);
  await tick();
  poll.resolve(facts);
  await tick();
  assert.deepEqual(sent, [['reply:a', 'reply:b']]);
  assert.equal((await claim('a')).status, 'claimed');
  assert.equal(snapshot().wakes[0].status, 'delivered');
  await tick();
  t.mock.timers.tick(300_000);
  facts.requests.push(request('c', 5));
  poll.resolve(facts);
  await tick();
  assert.equal(snapshot().wakes[0].status, 'claim-overdue');
  assert.deepEqual(sent, [['reply:a', 'reply:b'], ['reply:c']]);
  assert.equal((await claim('b')).status, 'claimed');
  assert.equal(snapshot().wakes[0].status, 'settled');
  child.resolve({phase: 'closed'});
  await execution;
});
