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
