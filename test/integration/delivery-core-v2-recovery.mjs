import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { consumeDeliveryTransitions } from '../../src/control/delivery-transition-consumer.mjs';
import { issueDeliveryManifest } from '../../src/control/issue-delivery-core.mjs';

const pr = 41;
const mergeSha = 'c'.repeat(40);
const applied = receipt => ({status: 'applied', receipt});
const evidence = ({gate, target}, verdict = 'pass') => ({...target, verdict, evidenceId: gate.id});

export async function runDeliveryCoreRecoveryScenarios({run, target, until, store}) {
  const initial = {...target, reportId: 'entry:39'};
  const approval = {repository: target.repository, pr, sha: target.sha, decisionId: 'original-approval'};
  const entries = issueDeliveryManifest.entries;
  const phase = async (handle, expected, reportId) => until(expected, async () => {
    const state = await handle.query('state');
    return state.phase === expected && (!reportId || state.target.reportId === reportId) && state;
  });

  function runIssue(issue, body, {reads = {}, watches = {}, effects = {}, observeTransition, terminal,
    manifestEntries = entries} = {}) {
    let sampled = initial;
    const watchCalls = [];
    const writes = [];
    const reconciliations = [];
    const providers = {};
    for (const gate of manifestEntries) {
      const {id, kind} = gate;
      providers[id] = kind === 'readonly' ? {...gate, evaluate: reads[id] ?? evidence, watch: watches[id]} : {
        ...gate, provider: id,
        dispatch(key, context) {
          writes.push({key, context});
          if (effects[id]) return effects[id].dispatch(key, context);
          if (id === 'publish-candidate') return applied({pr, head: context.target.sha});
          if (id === 'merge-candidate') return applied({mergeSha});
          return applied({operationId: key});
        },
        reconcile(key, context) {
          reconciliations.push({key, context});
          return effects[id].reconcile(key, context);
        },
      };
    }
    return run(issue, manifestEntries, providers, context => body({...context, writes, reconciliations, observe}),
      (activities, {sourceSession}) => ({
        planIssueWorkspace: () => ({operationId: 'test-workspace'}),
        launchIssueWorkspace: () => ({status: 'bound',
          binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
        bindDeliveryCore: () => ({sessionId: sourceSession}),
        async watchDeliveryTarget(_task, prior) {
          watchCalls.push({prior});
          const read = () => ({...sampled, pr: prior?.pr ?? null});
          await watchForChange(read, prior, {intervalMs: 15});
          return read();
        },
        async publishTransitionEvent(event, ...args) {
          await observeTransition?.(event);
          return activities.publishTransitionEvent(event, ...args);
        },
      }), terminal, false);

    async function observe(change) {
      const next = watchCalls.length;
      assert.ok(next, 'workspace target observation has started');
      sampled = {...sampled, ...change};
      const {prior} = await until('target watch after new sample', () => watchCalls[next]);
      return prior;
    }
  }

  function gateCalls(calls, id) {
    return calls.filter(({context}) => context.gate.id === id);
  }

  const ci = Promise.withResolvers();
  const allowCi = Promise.withResolvers();
  const review = Promise.withResolvers();
  const allowReview = Promise.withResolvers();
  await runIssue(30, async ({handle, threadId, service, writes, observe}) => {
    async function duplicate(expectedPhase, reportId, aliases) {
      const before = await phase(handle, expectedPhase);
      assert.equal(before.publicationConfirmed, true);
      const prior = await observe({reportId, ...aliases});
      assert.equal(prior.reportId, reportId, 'latest workspace sample must become the watch cursor');
      assert.deepEqual(await handle.query('state'), before, 'phase, target, publication and sequence must stay fixed');
      assert.equal(gateCalls(writes, 'review-dispatch').length, 1);
    }
    try {
      await ci.promise;
      await duplicate('checking-ci', 'entry:61');
      allowCi.resolve();
      await phase(handle, 'awaiting-approval');
      await duplicate('awaiting-approval', 'entry:83', {repository: target.repository.toLowerCase(),
        sha: target.sha.toUpperCase(), baseSha: target.baseSha.toUpperCase()});
      assert.deepEqual((await handle.query('continuationState')).items, []);
      consumeDeliveryTransitions(store);
      const {sessionId} = store.communicationThread(threadId);
      const {driveState} = service.drive(threadId, {role: 'agent', session: sessionId});
      assert.equal(driveState.state, 'WAITING_HUMAN');
      assert.deepEqual(driveState.waiting, {kind: 'merge-approval', pr, sha: target.sha});
      assert.deepEqual(store.pendingWakeOutbox(threadId), []);

      assert.deepEqual(await handle.executeUpdate('approve', {args: [approval]}), {status: 'accepted', pr, sha: target.sha});
      await review.promise;
      await duplicate('rechecking-for-merge', 'entry:99');
      allowReview.resolve();
      assert.equal((await handle.result()).mergeSha, mergeSha);
      assert.deepEqual(gateCalls(writes, 'merge-candidate').map(({context}) => context.approval), [approval]);
    } finally {
      allowCi.resolve();
      allowReview.resolve();
    }
  }, {reads: {
    async 'candidate-verification'(context) {
      ci.resolve();
      await allowCi.promise;
      return evidence(context);
    },
    async 'merge-review'(context) {
      review.resolve();
      await allowReview.promise;
      return evidence(context);
    },
  }});

  const firstReview = Promise.withResolvers();
  const allowFirstReview = Promise.withResolvers();
  await runIssue(31, async ({handle, writes, observe}) => {
    try {
      await firstReview.promise;
      await observe({reportId: 'entry:40'});
      assert.equal(gateCalls(writes, 'publish-candidate').length, 0);
      allowFirstReview.resolve();
      const published = await phase(handle, 'awaiting-approval', 'entry:40');
      const drifts = [
        {sha: 'd'.repeat(40), reportId: 'entry:41'},
        {baseSha: 'e'.repeat(40), reportId: 'entry:42'},
        {policyDigest: 'policy-2', reportId: 'entry:43'},
      ];
      const expected = [initial, {...initial, reportId: 'entry:40'}];
      let previous = published.target;
      for (const drift of drifts) {
        await observe(drift);
        const state = await phase(handle, 'awaiting-approval', drift.reportId);
        expected.push(previous = {...previous, ...drift});
        assert.deepEqual(state.target, previous);
      }
      const reviews = gateCalls(writes, 'review-dispatch');
      assert.deepEqual(reviews.map(({context}) => context.target), expected);
      assert.deepEqual(reviews.map(({context}) => context.round), [1, 2, 3, 4, 5]);
      assert.equal(new Set(reviews.map(({key}) => key)).size, expected.length);
      await handle.cancel();
      await assert.rejects(handle.result());
    } finally { allowFirstReview.resolve(); }
  }, {terminal: 'CANCELED', effects: {'review-dispatch': {
    async dispatch(key, context) {
      if (context.round === 1) {
        firstReview.resolve();
        await allowFirstReview.promise;
      }
      return applied({operationId: key});
    },
  }}});

  for (const reconcile of [true, false]) {
    const writeStarted = Promise.withResolvers();
    const mergeObserved = Promise.withResolvers();
    const releaseWrite = Promise.withResolvers();
    const persistPass = Promise.withResolvers();
    const feedback = Promise.withResolvers();
    const expiries = [];
    const expiringRead = context => {
      const expiresAt = Date.now() + 1_500;
      expiries.push(expiresAt);
      return {...evidence(context), expiresAt};
    };
    const confirmed = async () => {
      writeStarted.resolve();
      await releaseWrite.promise;
      return applied({mergeSha});
    };
    const history = await runIssue(reconcile ? 32 : 33, async ({handle, writes, reconciliations, observe}) => {
      await phase(handle, 'awaiting-approval');
      try {
        await handle.executeUpdate('approve', {args: [approval]});
        await writeStarted.promise;
        await delay(Math.max(...expiries) - Date.now() + 25);
        releaseWrite.resolve();
        if (reconcile) {
          await mergeObserved.promise;
          await observe({baseSha: mergeSha});
          assert.equal((await handle.query('state')).targetChanged, true);
          persistPass.resolve();
        }
        const result = await Promise.race([handle.result(), feedback.promise]);
        assert.equal(result.phase, 'merged');
        assert.equal(result.mergeSha, mergeSha);
        assert.equal(result.target.baseSha, target.baseSha);
        assert.equal(expiries.length, 2, 'expired readonly gates must not be replayed after the merge');
        const [write] = gateCalls(writes, 'merge-candidate');
        assert.deepEqual(gateCalls(reconciliations, 'merge-candidate').map(({key}) => key), reconcile ? [write.key] : []);
        assert.equal(gateCalls(writes, 'author-feedback').length, 0);
      } finally {
        releaseWrite.resolve();
        persistPass.resolve();
      }
    }, {reads: {
      'candidate-base': context => evidence(context, context.target.baseSha === mergeSha ? 'reject-to-author' : 'pass'),
      'merge-review': expiringRead,
      'verified-rerun': expiringRead,
    }, effects: {
      'merge-candidate': {dispatch: reconcile ? () => ({status: 'pending'}) : confirmed, reconcile: confirmed},
      'author-feedback': {dispatch() {
        feedback.resolve({phase: 'author-feedback'});
        return applied({});
      }},
    }, async observeTransition(event) {
      if (reconcile && event.kind === 'gate.evaluated' &&
          event.payload.state.gateId === 'merge-candidate' && event.payload.state.verdict === 'pass') {
        mergeObserved.resolve();
        await persistPass.promise;
      }
    }});
    assert.ok(history.events.some(event => event.activityTaskScheduledEventAttributes?.activityType.name === 'dispatchGateOnce'));
  }

  for (const [index, staleAt] of ['watch', 'wait-transition', 'reject-transition'].entries()) {
    const retrying = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const verdict = staleAt === 'reject-transition' ? 'reject-to-author' : 'wait';
    let expiresAt;
    let receiptReady = false;
    await runIssue(34 + index, async ({handle, writes, reconciliations, observe}) => {
      try {
        await retrying.promise;
        const replacement = {sha: 'f'.repeat(40), reportId: 'entry:84'};
        await observe(replacement);
        resume.resolve();
        await phase(handle, 'awaiting-approval', replacement.reportId);
        const [first, second] = gateCalls(writes, 'publish-candidate');
        assert.deepEqual(gateCalls(reconciliations, 'publish-candidate').map(({key}) => key), [first.key]);
        assert.deepEqual(second.context.previousPublication, {...initial, pr}, 'keep the original reconciled PR');
        assert.equal(second.context.target.pr, pr);
        assert.equal(gateCalls(writes, 'author-feedback').length, 0);
        await handle.cancel();
        await assert.rejects(handle.result());
      } finally { resume.resolve(); }
    }, {terminal: 'CANCELED', manifestEntries: [...entries, {...entries[0], id: 'post-publication-check'}],
      reads: {'candidate-base': context => {
      if (context.target.sha !== initial.sha) return evidence(context);
      if (receiptReady) return evidence(context, verdict);
      expiresAt = Date.now() + 1_500;
      return {...evidence(context), expiresAt};
    }}, watches: {'candidate-base': async context => {
      retrying.resolve();
      await delay(30_000, undefined, {signal: context.cancellationSignal});
      return evidence(context, verdict);
    }}, effects: {'publish-candidate': {
      dispatch: (_key, context) => context.target.sha === initial.sha
        ? {status: 'pending'} : applied({pr, head: context.target.sha}),
      async reconcile(_key, context) {
        await delay(expiresAt - Date.now() + 25);
        receiptReady = true;
        return applied({pr, head: context.target.sha});
      },
    }}, async observeTransition(event) {
      if (staleAt !== 'watch' && event.kind === 'gate.evaluated' &&
          event.payload.state.gateId === 'candidate-base' && event.payload.state.verdict === verdict) {
        retrying.resolve();
        await resume.promise;
      }
    }});
  }

  const backoff = [5, 10, 20, 40, 60, 60];
  const effect = {...entries.find(({id}) => id === 'merge-candidate'), id: 'backoff-probe'};
  const polls = [];
  await run(37, [effect], {[effect.id]: {...effect, provider: effect.id,
    dispatch: () => ({status: 'pending'}),
    reconcile(key) {
      polls.push(key);
      return polls.length <= backoff.length ? {status: 'not-found'} : applied({confirmed: true});
    },
  }}, async ({handle}) => {
    for (const [index, seconds] of backoff.entries()) {
      const timer = await until('reconciliation timer ' + index, async () =>
        (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index]);
      assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
      assert.equal(polls.length, index + 1);
      // The first poll follows its timeout. The remaining polls must wake while their timers are pending.
      if (index) await handle.signal('recheckIssueWorktree');
    }
    assert.equal((await handle.result()).phase, 'closed');
    const {events} = await handle.fetchHistory();
    assert.equal(events.filter(event => event.timerFiredEventAttributes).length, 1);
    assert.equal(events.filter(event => event.timerCanceledEventAttributes).length, backoff.length - 1);
    assert.equal(polls.length, backoff.length + 1);
    assert.equal(new Set(polls).size, 1);
  });
  await runIssue(38, async ({handle, writes, observe}) => {
    await phase(handle, 'awaiting-approval');
    for (const sha of ['d'.repeat(40), initial.sha]) {
      await observe({sha, reportId: undefined});
      await until('discovery after moving the workspace HEAD', async () => {
        const state = await handle.query('state');
        return state.phase === 'discovering-candidate' && state.target.sha === sha && !state.target.reportId;
      });
    }
    await observe({reportId: 'entry:recovered'});
    await phase(handle, 'awaiting-approval', 'entry:recovered');
    assert.deepEqual(gateCalls(writes, 'review-dispatch').map(({context}) => context.round), [1, 4]);
    await handle.cancel();
    await assert.rejects(handle.result());
  }, {terminal: 'CANCELED'});

  const confirming = Promise.withResolvers();
  const finishConfirming = Promise.withResolvers();
  let expiresAt;
  let publicationReadBack = false;
  await runIssue(39, async ({handle, writes, observe}) => {
    try {
      await confirming.promise;
      const before = await handle.query('state');
      await observe({reportId: 'entry:duplicate-during-publication'});
      assert.deepEqual(await handle.query('state'), before);
      finishConfirming.resolve();
      await phase(handle, 'awaiting-approval', initial.reportId);
      assert.equal(gateCalls(writes, 'review-dispatch').length, 1);
      await handle.cancel();
      await assert.rejects(handle.result());
    } finally { finishConfirming.resolve(); }
  }, {terminal: 'CANCELED', reads: {'candidate-base': context => {
    if (publicationReadBack) return evidence(context, 'wait');
    expiresAt = Date.now() + 1_500;
    return {...evidence(context), expiresAt};
  }}, effects: {'publish-candidate': {
    dispatch: () => ({status: 'pending'}),
    async reconcile(_key, context) {
      await delay(expiresAt - Date.now() + 25);
      publicationReadBack = true;
      return applied({pr, head: context.target.sha.toUpperCase()});
    },
  }}, async observeTransition(event) {
    const {gateId, verdict} = event.payload.state;
    if (event.kind === 'gate.evaluated' && gateId === 'publish-candidate' && verdict === 'pass') {
      confirming.resolve();
      await finishConfirming.promise;
    }
  }});

  const merge = entries.find(({id}) => id === 'merge-candidate');
  const finalCheck = {...entries[0], timing: 'pre-merge', id: 'required-after-merge'};
  const read = Promise.withResolvers();
  let cleared = false;
  await run(40, [merge, finalCheck], [{
    ...merge, provider: merge.id, dispatch: () => applied({mergeSha}), reconcile: assert.fail,
  }, {...finalCheck, evaluate(context) {
    read.resolve();
    return evidence(context, cleared ? 'pass' : 'block-for-human');
  }}], async ({handle}) => {
    await Promise.race([read.promise, handle.result().then(() => assert.fail('required trailing gate was skipped'))]);
    await until('trailing prepared-target gate blocks closure', async () =>
      (await handle.query('state')).verdict === 'block-for-human');
    cleared = true;
    await handle.signal('recheckIssueWorktree');
    assert.equal((await handle.result()).phase, 'closed');
  });

  // Unconfirmed author-feedback holds on baseSha-only drift, then immediately exits once the author delivers a newer candidate.
  const feedbackStuck = Promise.withResolvers();
  const baseDrifted = 'e'.repeat(40);
  const repaired = {sha: 'f'.repeat(40), baseSha: baseDrifted, reportId: 'entry:90'};
  await runIssue(41, async ({handle, writes, reconciliations, observe}) => {
    await feedbackStuck.promise;
    assert.equal((await handle.query('state')).phase, 'sending-feedback');
    assert.equal((await handle.query('state')).verdict, 'reconcile-required');
    // Base-only drift (same author sha + reportId) must NOT abandon the pending feedback reconciliation or resend.
    await observe({baseSha: baseDrifted});
    await delay(150);
    assert.equal((await handle.query('state')).phase, 'sending-feedback');
    assert.equal(gateCalls(writes, 'author-feedback').length, 1);
    // Once the author delivers a new candidate SHA/reportId, deliveryCoreV2 exits obsolete feedback reconciliation immediately.
    await observe(repaired);
    const awaiting = await phase(handle, 'awaiting-approval', repaired.reportId);
    assert.equal(awaiting.target.sha, repaired.sha);
    assert.equal(gateCalls(writes, 'author-feedback').length, 1);
    assert.ok(gateCalls(reconciliations, 'author-feedback').length >= 1);
    assert.equal(gateCalls(writes, 'review-dispatch').some(({context}) => context.target.sha === repaired.sha), true);
    await handle.cancel();
    await assert.rejects(handle.result());
  }, {terminal: 'CANCELED', reads: {
    'candidate-base': context => evidence(context, context.target.sha === initial.sha ? 'reject-to-author' : 'pass'),
  }, effects: {
    'author-feedback': {
      dispatch: () => ({status: 'pending'}),
      reconcile() {
        feedbackStuck.resolve();
        return {status: 'pending'};
      },
    },
  }});
  console.log('deliveryCoreV2 #328+: 12 scenarios passed (report recovery, publication binding, ordered gates, merge receipts, reconciliation timers, feedback drift escape)');
}
