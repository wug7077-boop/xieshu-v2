import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { deliveryCoreActivities } from '../../src/control/delivery-core-activities.mjs';
import { consumeDeliveryTransitions } from '../../src/control/delivery-transition-consumer.mjs';
import { issueDeliveryManifest } from '../../src/control/issue-delivery-core.mjs';
import { parseGateManifest } from '../../src/domain/delivery-core.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';

const execFileAsync = promisify(execFile);
const deliveryCli = fileURLToPath(new URL('../../bin/delivery.mjs', import.meta.url));
const pr = 41;
const mergeSha = 'c'.repeat(40);
const applied = receipt => ({status: 'applied', receipt});
const evidence = ({gate, target}, verdict = 'pass') => ({...target, verdict, evidenceId: gate.id});

export async function runDeliveryCoreRecoveryScenarios({run, target, until, store, address, workflowBundle, openPort, filename, repository}) {
  const initial = {...target, reportId: 'entry:39'};
  const approval = {repository: target.repository, pr, sha: target.sha, decisionId: 'original-approval'};
  const entries = issueDeliveryManifest.entries;
  const phase = async (handle, expected, reportId) => until(expected, async () => {
    const state = await handle.query('state');
    return state.phase === expected && (!reportId || state.target.reportId === reportId) && state;
  });

  function runIssue(issue, body, {reads = {}, watches = {}, effects = {}, observeTransition, terminal,
    manifestEntries = entries, inputOverrides = {}} = {}) {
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
      }), terminal, false, inputOverrides);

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
  // TD-01b Scenario 1: Default 3-round review circuit breaker -> repairHistory -> CLI accept-review-risk -> full pre-publish/pre-merge -> merged.
  const cbSha1 = initial.sha;
  const cbSha2 = '1'.repeat(40);
  const cbSha3 = '2'.repeat(40);
  const baseReads = [];
  const candidateReviewContexts = [];
  const mergeReviewContexts = [];
  const feedbackContexts = [];
  const blockingFinding = {
    path: 'src/core.mjs',
    line: 42,
    side: 'candidate',
    severity: 'blocking',
    trigger: 'null input',
    impact: 'throws TypeError',
    evidence: 'direct dereference',
    counterevidence: 'no caller guard',
  };
  await runIssue(42, async ({handle, workflowId, threadId, service, writes, observe}) => {
    await until('round 1 feedback sent', () => feedbackContexts.length === 1);
    assert.deepEqual(feedbackContexts[0].repairHistory, []);
    assert.deepEqual(feedbackContexts[0].repeat, {repeatCount: 0, consecutiveSame: false, priorRounds: []});

    await observe({sha: cbSha2, reportId: 'entry:cb-2'});
    await until('round 2 feedback sent with repairHistory + repeat', () => feedbackContexts.length === 2);
    assert.equal(feedbackContexts[1].repairHistory.length, 1);
    assert.equal(feedbackContexts[1].repairHistory[0].sha, cbSha1);
    assert.equal(feedbackContexts[1].repairHistory[0].gateId, 'candidate-review');
    assert.deepEqual(feedbackContexts[1].repeat, {repeatCount: 1, consecutiveSame: true, priorRounds: [1]});

    await observe({sha: cbSha3, reportId: 'entry:cb-3'});
    const broken = await phase(handle, 'awaiting-review-risk-decision', 'entry:cb-3');
    assert.equal(broken.verdict, 'block-for-human');
    assert.equal(broken.reason, 'review-round-limit-reached');
    assert.equal(feedbackContexts.length, 2, 'circuit break must NOT dispatch redundant author-feedback');
    assert.equal(gateCalls(writes, 'author-feedback').length, 2);
    assert.equal(broken.reviewCircuitBreaker.roundCount, 3);
    assert.equal(broken.reviewCircuitBreaker.maxRounds, 3);
    assert.equal(broken.reviewCircuitBreaker.sha, cbSha3);
    assert.equal(broken.reviewCircuitBreaker.totalFindings, 1);
    assert.equal(broken.reviewCircuitBreaker.advisoryFindings, 1);
    assert.equal(broken.reviewCircuitBreaker.acceptedDecision, null);
    assert.ok(broken.reviewCircuitBreaker.delegationId);

    // Continuation ready item + compact thread_drive_snapshots projection + mainAgentDrive.
    const cont = await handle.query('continuationState');
    assert.equal(cont.items.filter(item => item.ready).length, 1);
    consumeDeliveryTransitions(store);
    const snap = store.threadDriveSnapshot(threadId);
    assert.equal(snap.delivery.phase, 'awaiting-review-risk-decision');
    assert.deepEqual(snap.delivery.reviewCircuitBreaker, {
      roundCount: 3, maxRounds: 3, sha: cbSha3, totalFindings: 1, acceptedDecision: null,
    });
    assert.equal(Object.hasOwn(snap.delivery.reviewCircuitBreaker, 'findings'), false);
    const {sessionId: threadSession} = store.communicationThread(threadId);
    assert.equal(service.drive(threadId, {role: 'agent', session: threadSession}).driveState.state, 'RUNNABLE');

    // Run real bin/delivery.mjs accept-review-risk CLI: reject invalid payloads, accept valid, idempotent replay, reject conflicting decisionId.
    const runDeliveryCli = (...args) => execFileAsync(process.execPath, [deliveryCli, ...args], {
      env: {...process.env, TEMPORAL_ADDRESS: address},
    });
    const riskDecision = {
      repository: target.repository,
      sha: cbSha3,
      decisionId: 'risk-dec-42',
      reason: '维护者已核对影响范围并决定按风险接受放行',
    };
    for (const bad of [
      {...riskDecision, sha: cbSha2},
      {...riskDecision, repository: 'other/repo'},
      {...riskDecision, reason: '   '},
    ]) {
      await assert.rejects(
        runDeliveryCli('accept-review-risk', workflowId, JSON.stringify(bad)),
        error => error.code === 1 && /Review risk acceptance rejected/.test(error.stderr),
      );
    }
    const acceptedOut = JSON.parse((await runDeliveryCli('accept-review-risk', workflowId, JSON.stringify(riskDecision))).stdout);
    assert.deepEqual(acceptedOut, {workflowId, result: {status: 'accepted', sha: cbSha3, decisionId: 'risk-dec-42'}});
    // Same decisionId is idempotent.
    const replayOut = JSON.parse((await runDeliveryCli('accept-review-risk', workflowId, JSON.stringify(riskDecision))).stdout);
    assert.deepEqual(replayOut, acceptedOut);
    // Different decisionId on same candidate is rejected.
    await assert.rejects(
      runDeliveryCli('accept-review-risk', workflowId, JSON.stringify({...riskDecision, decisionId: 'risk-dec-conflict'})),
      error => error.code === 1 && /Review risk acceptance rejected/.test(error.stderr),
    );

    const awaitingApproval = await phase(handle, 'awaiting-approval', 'entry:cb-3');
    assert.equal(awaitingApproval.pr, pr);
    assert.equal(awaitingApproval.reviewCircuitBreaker.acceptedDecision.decisionId, 'risk-dec-42');
    // pre-publish re-ran candidate-base, reused review-dispatch (1 dispatch for cbSha3), and executed push + publish normally.
    assert.ok(baseReads.filter(sha => sha === cbSha3).length >= 2);
    assert.equal(gateCalls(writes, 'review-dispatch').filter(({context}) => context.target.sha === cbSha3).length, 1);
    assert.equal(gateCalls(writes, 'push-initial-candidate').filter(({context}) => context.target.sha === cbSha3).length, 1);
    assert.equal(gateCalls(writes, 'publish-candidate').filter(({context}) => context.target.sha === cbSha3).length, 1);
    const passedCandidateReview = candidateReviewContexts.at(-1);
    assert.deepEqual(passedCandidateReview.reviewRiskAcceptance, {
      sha: cbSha3,
      delegationId: broken.reviewCircuitBreaker.delegationId,
      decisionId: 'risk-dec-42',
      reason: riskDecision.reason,
    });

    await handle.executeUpdate('approve', {args: [{...approval, sha: cbSha3}]});
    const merged = await handle.result();
    assert.equal(merged.phase, 'merged');
    assert.equal(merged.mergeSha, mergeSha);
    assert.deepEqual(mergeReviewContexts.at(-1).reviewRiskAcceptance, passedCandidateReview.reviewRiskAcceptance);
    assert.deepEqual(gateCalls(writes, 'merge-candidate')[0].context.reviewRiskAcceptance, passedCandidateReview.reviewRiskAcceptance);
  }, {
    reads: {
      'candidate-base'(context) {
        baseReads.push(context.target.sha);
        return evidence(context);
      },
      'candidate-review'(context) {
        candidateReviewContexts.push(context);
        const delegationId = context.stageOutcomes['review-dispatch']?.receipt?.operationId;
        if (context.reviewRiskAcceptance?.sha === context.target.sha &&
            context.reviewRiskAcceptance.delegationId === delegationId &&
            context.reviewRiskAcceptance.decisionId === 'risk-dec-42') {
          return {
            ...evidence(context, 'pass'),
            receipt: {kind: 'review-risk-accepted', delegationId, sha: context.target.sha, decisionId: 'risk-dec-42'},
          };
        }
        return {
          ...evidence(context, 'reject-to-author'),
          reason: 'review-findings',
          summary: 'src/core.mjs:42 throws TypeError',
          receipt: {
            kind: 'review',
            delegationId,
            sha: context.target.sha,
            findings: [blockingFinding],
            totalFindings: 1,
            omittedFindings: 0,
            advisoryFindings: 1,
          },
        };
      },
      'merge-review'(context) {
        mergeReviewContexts.push(context);
        assert.equal(context.reviewRiskAcceptance?.sha, cbSha3);
        assert.equal(context.reviewRiskAcceptance?.decisionId, 'risk-dec-42');
        return evidence(context, 'pass');
      },
    },
    effects: {
      'author-feedback': {
        dispatch(_key, context) {
          feedbackContexts.push(context);
          return applied({status: 'confirmed', messageId: 'msg-cb-' + feedbackContexts.length});
        },
      },
    },
  });

  // TD-01b Scenario 2: Custom maxReviewRounds=2 -> new failing SHA during wait immediately re-breaks (no infinite loop) -> clean SHA clears breaker & merges without risk acceptance.
  const s2Sha2 = '3'.repeat(40);
  const s2Sha3 = '4'.repeat(40);
  const s2Sha4 = '5'.repeat(40);
  const s2MergeContexts = [];
  await runIssue(43, async ({handle, writes, observe}) => {
    await until('scenario 2 round 1 feedback', () => gateCalls(writes, 'author-feedback').length === 1);
    await observe({sha: s2Sha2, reportId: 'entry:s2-2'});
    const firstBreak = await phase(handle, 'awaiting-review-risk-decision', 'entry:s2-2');
    assert.equal(firstBreak.reviewCircuitBreaker.roundCount, 2);
    assert.equal(firstBreak.reviewCircuitBreaker.maxRounds, 2);

    // Author pushes s2Sha3 that still fails review -> immediately re-breaks without sending author-feedback.
    await observe({sha: s2Sha3, reportId: 'entry:s2-3'});
    const secondBreak = await phase(handle, 'awaiting-review-risk-decision', 'entry:s2-3');
    assert.equal(secondBreak.reviewCircuitBreaker.roundCount, 3);
    assert.equal(secondBreak.reviewCircuitBreaker.sha, s2Sha3);
    assert.equal(gateCalls(writes, 'author-feedback').length, 1);

    // Risk acceptance for superseded sha2 is rejected.
    await assert.rejects(
      handle.executeUpdate('acceptReviewRisk', {args: [{repository: target.repository, sha: s2Sha2, decisionId: 'stale', reason: 'old sha'}]}),
      error => error?.cause?.type === 'InvalidReviewRiskAcceptance',
    );

    // Author pushes clean s2Sha4 -> clears reviewCircuitBreaker, passes without any risk acceptance, and merges.
    await observe({sha: s2Sha4, reportId: 'entry:s2-4'});
    const cleanApproval = await phase(handle, 'awaiting-approval', 'entry:s2-4');
    assert.equal(cleanApproval.reviewCircuitBreaker, undefined);
    await handle.executeUpdate('approve', {args: [{...approval, sha: s2Sha4}]});
    const result = await handle.result();
    assert.equal(result.phase, 'merged');
    assert.equal(s2MergeContexts.at(-1).reviewRiskAcceptance, undefined);
    assert.equal(gateCalls(writes, 'merge-candidate')[0].context.reviewRiskAcceptance, undefined);
  }, {
    inputOverrides: {maxReviewRounds: 2},
    reads: {
      'candidate-review'(context) {
        if (context.target.sha === s2Sha4) return evidence(context, 'pass');
        return {
          ...evidence(context, 'reject-to-author'),
          reason: 'review-findings',
          summary: 'still failing',
          receipt: {
            kind: 'review',
            delegationId: context.stageOutcomes['review-dispatch']?.receipt?.operationId,
            sha: context.target.sha,
            findings: [blockingFinding],
            totalFindings: 1,
            omittedFindings: 0,
          },
        };
      },
      'merge-review'(context) {
        s2MergeContexts.push(context);
        return evidence(context, 'pass');
      },
    },
  });

  // TD-01b Scenario 3: New SHA pushed AFTER acceptReviewRisk automatically invalidates the prior risk acceptance.
  const s3Sha1 = initial.sha;
  const s3Sha2 = '6'.repeat(40);
  const s3CiWaiting = Promise.withResolvers();
  const s3SeenAcceptances = [];
  await runIssue(44, async ({handle, writes, observe}) => {
    await phase(handle, 'awaiting-review-risk-decision', initial.reportId);
    await handle.executeUpdate('acceptReviewRisk', {args: [{
      repository: target.repository, sha: s3Sha1, decisionId: 'risk-s3-1', reason: 'accept sha1',
    }]});
    await s3CiWaiting.promise;
    // Before merge, author submits a new SHA s3Sha2 -> risk acceptance for s3Sha1 must NOT carry over to s3Sha2!
    await observe({sha: s3Sha2, reportId: 'entry:s3-2'});
    const ready = await phase(handle, 'awaiting-approval', 'entry:s3-2');
    assert.equal(ready.reviewCircuitBreaker, undefined);
    await handle.executeUpdate('approve', {args: [{...approval, sha: s3Sha2}]});
    const merged = await handle.result();
    assert.equal(merged.phase, 'merged');
    assert.deepEqual(
      s3SeenAcceptances.filter(item => item.sha === s3Sha2).map(item => item.acceptance),
      [undefined, undefined],
    );
    assert.equal(gateCalls(writes, 'merge-candidate')[0].context.reviewRiskAcceptance, undefined);
  }, {
    inputOverrides: {maxReviewRounds: 1},
    reads: {
      'candidate-review'(context) {
        s3SeenAcceptances.push({gate: 'candidate-review', sha: context.target.sha, acceptance: context.reviewRiskAcceptance});
        if (context.target.sha === s3Sha2 || context.reviewRiskAcceptance?.sha === s3Sha1) return evidence(context, 'pass');
        return {
          ...evidence(context, 'reject-to-author'),
          reason: 'review-findings',
          receipt: {
            kind: 'review',
            delegationId: context.stageOutcomes['review-dispatch']?.receipt?.operationId,
            sha: context.target.sha,
            findings: [blockingFinding],
            totalFindings: 1,
            omittedFindings: 0,
          },
        };
      },
      'candidate-verification'(context) {
        if (context.target.sha === s3Sha1) {
          s3CiWaiting.resolve();
          return evidence(context, 'wait');
        }
        return evidence(context, 'pass');
      },
      'merge-review'(context) {
        s3SeenAcceptances.push({gate: 'merge-review', sha: context.target.sha, acceptance: context.reviewRiskAcceptance});
        return evidence(context, 'pass');
      },
    },
    watches: {
      'candidate-verification': async context => {
        await delay(30_000, undefined, {signal: context.cancellationSignal});
        return evidence(context, 'wait');
      },
    },
  });

  // TD-01b B1 regression: pre-upgrade reservation pinned to candidate-review@v3 / merge-review@v3
  // (with maxReviewRounds omitted) cold-starting on upgraded code must stay on legacy repair behavior
  // after 3 consecutive review rejections instead of deadlocking in an un-acceptably circuit-broken state.
  const legacyV3Entries = entries.map(entry =>
    ['candidate-review', 'merge-review'].includes(entry.id)
      ? {...entry, implementationVersion: 'v3', paramsDigest: 'legacy-v3-' + entry.id}
      : entry.id === 'author-feedback'
        ? {...entry, implementationVersion: 'v2', paramsDigest: 'legacy-v2-' + entry.id}
        : entry,
  );
  const b1Shas = [initial.sha, '7'.repeat(40), '8'.repeat(40), '9'.repeat(40)];
  await runIssue(45, async ({handle, writes, observe}) => {
    await until('legacy round 1 feedback', () => gateCalls(writes, 'author-feedback').length === 1);
    assert.equal(gateCalls(writes, 'author-feedback')[0].context.repairHistory, undefined);
    await observe({sha: b1Shas[1], reportId: 'entry:b1-2'});
    await until('legacy round 2 feedback', () => gateCalls(writes, 'author-feedback').length === 2);
    await observe({sha: b1Shas[2], reportId: 'entry:b1-3'});
    await until('legacy round 3 feedback without circuit breaker deadlock', () => gateCalls(writes, 'author-feedback').length === 3);
    const afterThird = await handle.query('state');
    assert.notEqual(afterThird.phase, 'awaiting-review-risk-decision');
    assert.equal(afterThird.reviewCircuitBreaker, undefined);

    await observe({sha: b1Shas[3], reportId: 'entry:b1-4'});
    await phase(handle, 'awaiting-approval', 'entry:b1-4');
    await handle.executeUpdate('approve', {args: [{...approval, sha: b1Shas[3]}]});
    const merged = await handle.result();
    assert.equal(merged.phase, 'merged');
    assert.equal(merged.sha, b1Shas[3]);
    assert.equal(gateCalls(writes, 'author-feedback').length, 3);
  }, {
    manifestEntries: legacyV3Entries,
    reads: {
      'candidate-review'(context) {
        if (context.target.sha === b1Shas[3]) return evidence(context, 'pass');
        return {
          ...evidence(context, 'reject-to-author'),
          reason: 'review-findings',
          summary: 'legacy v3 finding',
          receipt: {
            kind: 'review',
            delegationId: context.stageOutcomes['review-dispatch']?.receipt?.operationId,
            sha: context.target.sha,
            findings: [blockingFinding],
            totalFindings: 1,
            omittedFindings: 0,
          },
        };
      },
    },
  });

  // TD-02 Integration Scenarios (run concurrently so the full 5->10->20->40->60->60 timer sequence overlaps with all other checks).
  const decodeJsonPayload = payload => JSON.parse(Buffer.from(payload.data, 'base64').toString('utf8'));
  const td02CompactScenario = async () => {
    const promptSentinel = 'TD02_BULKY_PROMPT_SENTINEL_' + 'x'.repeat(25_000);
    const workspaceIdentity = 'wt2:td02-46';
    const profileDigest = 'a'.repeat(64);
    let watchedOnce = false;
    let boundTask;
    let capturedThreadId;
    let capturedRunId;
    const providers = {};
    for (const gate of entries) {
      const {id, kind} = gate;
      if (kind === 'readonly') {
        providers[id] = {
          ...gate,
          evaluate(context) {
            if (id === 'publication-readback' && !watchedOnce) return evidence(context, 'wait');
            return evidence(context);
          },
          ...(id === 'publication-readback' && {
            watch(context) {
              watchedOnce = true;
              return evidence(context, 'pass');
            },
          }),
        };
      } else {
        providers[id] = {
          ...gate,
          provider: id,
          dispatch(key, context) {
            if (id === 'publish-candidate') return applied({pr, head: context.target.sha});
            if (id === 'merge-candidate') return applied({mergeSha});
            return applied({operationId: key});
          },
          reconcile: assert.fail,
        };
      }
    }
    const history = await run(46, entries, providers, async ({handle, threadId, runId}) => {
      capturedThreadId = threadId;
      capturedRunId = runId;
      await phase(handle, 'awaiting-approval', initial.reportId);
      await handle.executeUpdate('approve', {args: [approval]});
      const merged = await handle.result();
      assert.equal(merged.phase, 'merged');
      assert.equal(merged.mergeSha, mergeSha);
    }, (_activities, {sourceSession}) => ({
      planIssueWorkspace: () => ({
        operationId: 'td02-plan-46',
        enableGitHooks: true,
        repoPath: '/srv/orca/source/example',
        allowedPaths: ['src/**', 'test/**'],
        issueCard: {title: 'TD-02 bulky issue card', body: 'y'.repeat(2_000)},
        prompt: promptSentinel,
      }),
      launchIssueWorkspace: () => ({
        status: 'bound',
        binding: {
          input: {
            workflowId: issueTaskId(repository, 46),
            repository,
            issue: 46,
            profileDigest,
            sessionId: sourceSession,
            branch: target.branch,
            baseSha: target.baseSha,
            workspaceIdentity,
          },
          receipt: {
            ok: true,
            writer: {
              status: 'confirmed',
              confirmationSource: 'orca-launch-receipt',
              eventId: 99,
              extraPadding: 'w'.repeat(4_000),
              holder: {
                operationId: 'td02-plan-46',
                repository: repository.toLowerCase(),
                workspaceIdentity,
                gitDirKey: 'd'.repeat(64),
                workflowId: issueTaskId(repository, 46),
                sliceId: 'delivery',
                sessionId: sourceSession,
              },
            },
            recovery: {source: 'orca-launch-receipt', notes: 'r'.repeat(2_000)},
            result: {
              worktree: {
                id: 'wt-46',
                repoId: 'repo-46',
                path: '/tmp/worktree-46',
                branch: 'refs/heads/' + target.branch,
                head: target.baseSha,
                comment: 'xieshu:intake:td02-plan-46',
                identity: {key: workspaceIdentity, extra: 'i'.repeat(1_000)},
              },
              launch: {
                worktreeId: 'wt-46',
                outcome: {kind: 'structured', sessionId: sourceSession, raw: 'l'.repeat(2_000)},
                prompt: {outcome: 'journaled', text: promptSentinel},
              },
              naming: {status: 'confirmed', detail: 'n'.repeat(2_000)},
            },
          },
        },
      }),
      bindDeliveryCore(taskArg) {
        boundTask = taskArg;
        return {sessionId: sourceSession};
      },
      async watchDeliveryTarget(_task, prior) {
        const read = () => ({...initial, pr: prior?.pr ?? null});
        await watchForChange(read, prior, {intervalMs: 15});
        return read();
      },
    }), 'COMPLETED', false, {profileDigest});

    assert.equal(watchedOnce, true);
    assert.equal(boundTask.plan.enableGitHooks, true);
    assert.equal(boundTask.plan.prompt, undefined);
    assert.equal(boundTask.receipt.writer.status, 'confirmed');
    assert.equal(boundTask.receipt.writer.holder.operationId, 'td02-plan-46');
    assert.equal(boundTask.receipt.result.worktree.path, '/tmp/worktree-46');
    assert.equal(boundTask.receipt.result.worktree.identity.key, workspaceIdentity);
    assert.ok(history.events.some(event => {
      const marker = event.markerRecordedEventAttributes;
      return marker?.markerName === 'core_patch' &&
        decodeJsonPayload(marker.details['patch-data'].payloads[0]).id === 'delivery-core-v2-compact-activity-task-v1';
    }));

    const checkedActivities = new Set([
      'bindDeliveryCore', 'watchDeliveryTarget', 'validateGateStage', 'evaluateGate', 'watchGate',
      'ensureGateIntent', 'dispatchGateOnce',
    ]);
    const strictTwoKbActivities = new Set(['bindDeliveryCore', 'watchDeliveryTarget', 'validateGateStage', 'watchGate']);
    const observedActivities = new Set();
    let smallEvaluateGateSeen = false;
    for (const event of history.events) {
      const scheduled = event.activityTaskScheduledEventAttributes;
      const name = scheduled?.activityType?.name;
      if (!checkedActivities.has(name)) continue;
      observedActivities.add(name);
      const rawJson = Buffer.from(scheduled.input.payloads[0].data, 'base64').toString('utf8');
      const payloadBytes = Buffer.byteLength(rawJson, 'utf8');
      assert.ok(!rawJson.includes('TD02_BULKY_PROMPT_SENTINEL_'), `${name} must not serialize plan.prompt`);
      const parsed = JSON.parse(rawJson);
      if (parsed?.task) {
        assert.ok(Buffer.byteLength(JSON.stringify(parsed.task), 'utf8') < 1_500,
          `${name} task payload must be < 1.5KB`);
      }
      if (strictTwoKbActivities.has(name)) {
        assert.ok(payloadBytes < 2_048, `${name} payload must be < 2KB, got ${payloadBytes}`);
      } else {
        assert.ok(payloadBytes < 3_072, `${name} payload must be < 3KB, got ${payloadBytes}`);
        if (name === 'evaluateGate' && payloadBytes < 2_048) smallEvaluateGateSeen = true;
      }
      if (name === 'validateGateStage') {
        assert.deepEqual(Object.keys(parsed).sort(),
          ['instanceId', 'manifestDigest', 'round', 'stage', 'target']);
      }
    }
    assert.equal(smallEvaluateGateSeen, true, 'expected evaluateGate payload < 2KB');
    for (const required of ['bindDeliveryCore', 'watchDeliveryTarget', 'validateGateStage', 'evaluateGate', 'watchGate']) {
      assert.ok(observedActivities.has(required), `expected ${required} in history`);
    }

    // Verify live-deliveries.mjs still extracts original binding from launchIssueWorkspace history.
    const liveSource = createLiveDeliverySource({address});
    try {
      const liveRecord = await liveSource.read(capturedThreadId, capturedRunId);
      assert.equal(liveRecord.phase, 'merged');
      assert.equal(liveRecord.mergeSha, mergeSha);
      assert.equal(liveRecord.binding.branch, target.branch);
      assert.equal(liveRecord.binding.initialHead, target.baseSha);
      assert.equal(liveRecord.binding.sessionFingerprint.length, 12);
      assert.equal(liveRecord.binding.workspaceFingerprint.length, 12);
    } finally {
      await liveSource.close();
    }
  };

  const td02ReadonlyBackoffScenario = async () => {
    let readonlyPass = false;
    const evalGate = {...entries.find(({id}) => id === 'candidate-base'), timing: 'candidate', id: 'td02-readonly-backoff'};
    await run(47, [evalGate], {
      [evalGate.id]: {
        ...evalGate,
        evaluate(context) {
          if (readonlyPass) return evidence(context, 'pass');
          return {...evidence(context, 'read-unavailable'), reason: 'net-eval-unavailable'};
        },
        watch(context) {
          if (readonlyPass) return evidence(context, 'pass');
          return {...evidence(context, 'read-unavailable'), reason: 'net-watch-unavailable'};
        },
      },
    }, async ({handle}) => {
      const expectedBackoff = [5, 10, 20, 40, 60, 60];
      for (const [index, seconds] of expectedBackoff.entries()) {
        const timer = await until('td02 readonly backoff timer ' + index, async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
          75_000);
        assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
        if (index === 0) {
          const current = await handle.query('state');
          assert.equal(current.verdict, 'read-unavailable');
          assert.equal(current.reason, 'net-watch-unavailable');
        }
      }
      await handle.signal('recheckIssueWorktree');
      const resetTimer = await until('td02 readonly backoff reset timer', async () =>
        (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[expectedBackoff.length],
        15_000);
      assert.equal(Number(resetTimer.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
      readonlyPass = true;
      await handle.signal('recheckIssueWorktree');
      assert.equal((await handle.result()).phase, 'closed');
      const {events} = await handle.fetchHistory();
      assert.equal(events.filter(event => event.timerFiredEventAttributes).length, expectedBackoff.length - 1);
      assert.equal(events.filter(event => event.timerCanceledEventAttributes).length, 2);
    }, undefined, 'COMPLETED', true, {}, 200_000);
  };

  const td02SideEffectBackoffScenario = async () => {
    let sideEffectPass = false;
    const seGate = {...entries.find(({id}) => id === 'merge-candidate'), timing: 'candidate', id: 'td02-side-effect-backoff'};
    await run(48, [seGate], {
      [seGate.id]: {
        ...seGate,
        provider: seGate.id,
        dispatch() {
          if (sideEffectPass) return applied({ok: true});
          return {status: 'rejected', error: {verdict: 'read-unavailable', reason: 'delivery-project-paused'}};
        },
        reconcile: assert.fail,
      },
    }, async ({handle}) => {
      const expected = [5, 10, 20];
      for (const [index, seconds] of expected.entries()) {
        const timer = await until('td02 side-effect backoff timer ' + index, async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
          30_000);
        assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
      }
      await handle.signal('recheckIssueWorktree');
      const resetTimer = await until('td02 side-effect backoff reset timer', async () =>
        (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[expected.length],
        15_000);
      assert.equal(Number(resetTimer.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
      sideEffectPass = true;
      await handle.signal('recheckIssueWorktree');
      assert.equal((await handle.result()).phase, 'closed');
      const {events} = await handle.fetchHistory();
      assert.equal(events.filter(event => event.timerFiredEventAttributes).length, 2);
      assert.equal(events.filter(event => event.timerCanceledEventAttributes).length, 2);
    }, undefined, 'COMPLETED', true, {}, 60_000);
  };

  const td02MonitorBackoffScenario = async () => {
    let watchAttempts = 0;
    const providers = Object.fromEntries(entries.map(gate => [gate.id, gate.kind === 'readonly'
      ? {...gate, evaluate: evidence}
      : {...gate, provider: gate.id, dispatch: key => applied({operationId: key}), reconcile: assert.fail}]));
    await run(49, entries, providers, async ({handle}) => {
      const expected = [5, 10, 20];
      for (const [index, seconds] of expected.entries()) {
        const timer = await until('td02 monitor backoff timer ' + index, async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
          30_000);
        assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
      }
      // Recheck cancels the pending 20s timer and resets error backoff to 5s.
      await handle.signal('recheckIssueWorktree');
      const afterRecheckTimer = await until('td02 monitor recheck reset timer', async () =>
        (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[3],
        15_000);
      assert.equal(Number(afterRecheckTimer.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
      // After that 5s timer fires, attempt 5 succeeds (resets backoff to 5s instead of 10s), then attempt 6 fails -> 5s timer.
      const afterRecoveryTimer = await until('td02 monitor recovery reset timer', async () =>
        (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[4],
        20_000);
      assert.equal(Number(afterRecoveryTimer.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
      assert.ok(watchAttempts >= 6);
      await handle.cancel();
      await assert.rejects(handle.result());
      const {events: monitorEvents} = await handle.fetchHistory();
      assert.equal(monitorEvents.filter(event => event.workflowTaskFailedEventAttributes).length, 0,
        'cancelling during monitorTarget error backoff must not cause unhandled rejection workflow task failures');
    }, (_activities, {sourceSession}) => ({
      planIssueWorkspace: () => ({operationId: 'td02-monitor-49'}),
      launchIssueWorkspace: () => ({status: 'bound',
        binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
      bindDeliveryCore: () => ({sessionId: sourceSession}),
      async watchDeliveryTarget() {
        watchAttempts += 1;
        if (watchAttempts === 5) return {...target, pr: null, reportId: undefined};
        throw new Error('simulated watchDeliveryTarget network outage #' + watchAttempts);
      },
    }), 'CANCELED', false, {}, 60_000);
  };

  const td02HistoryBudgetPauseScenario = async () => {
    // Use a dedicated Temporal dev server with low suggestContinueAsNew threshold (no production Input backdoors).
    const budgetPort = await openPort();
    const budgetAddress = '127.0.0.1:' + budgetPort;
    const budgetServer = spawn(process.env.TEMPORAL_CLI ?? 'temporal', [
      'server', 'start-dev', '--headless', '--ip', '127.0.0.1', '--port', String(budgetPort),
      '--dynamic-config-value', 'limit.historyCount.suggestContinueAsNew=10',
    ], {stdio: 'ignore'});
    const budgetStopped = once(budgetServer, 'exit');
    let budgetConn;
    let budgetNative;
    try {
      await until('budget Temporal server', () => new Promise(resolve => {
        const socket = net.connect(budgetPort, '127.0.0.1', () => { socket.end(); resolve(true); });
        socket.once('error', () => resolve(false));
      }));
      budgetConn = await Connection.connect({address: budgetAddress});
      budgetNative = await NativeConnection.connect({address: budgetAddress});
      const budgetClient = new Client({connection: budgetConn});

      async function runBudgetCase(issue, gateEntries, providers, body, {prepared = true, extra = () => ({})} = {}) {
        const manifest = parseGateManifest(gateEntries);
        const threadId = issueTaskId(repository, issue);
        const workflowId = threadId + '-intake';
        const sourceSession = '11111111-1111-4111-8111-1111111111' + issue;
        const taskQueue = 'xieshu-v2-' + workflowId;
        const started = await budgetClient.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [
          {engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest,
            ...(prepared && {target, sessionId: sourceSession})},
        ]});
        const runId = started.firstExecutionRunId;
        const handle = budgetClient.workflow.getHandle(workflowId, runId);
        store.putOperation(repository, {type: 'issueTaskIntake', id: workflowId, workflowId, runId, engineVersion: 'v2',
          address: budgetAddress, onboardPlan: 'fixture-onboard', state: 'reserved'});
        const service = communicationService(store);
        service.bind({repository, issue, session: sourceSession});
        const thread = store.communicationThread(threadId);
        store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: thread.sessionId}});
        const activities = deliveryCoreActivities({filename, workflowId, runId, threadId, repository, manifest, providers: Object.values(providers)});
        const worker = await Worker.create({
          connection: budgetNative, taskQueue, workflowBundle, maxHeartbeatThrottleInterval: '1 second',
          activities: {...activities, ...extra(activities, {workflowId, runId, threadId, sourceSession})},
        });
        let rawHistory;
        await worker.runUntil(async () => {
          await body({handle, runId, workflowId, threadId});
          rawHistory = await handle.fetchHistory();
        }, {promiseCompletionTimeout: '5s'});
        assert.equal((await handle.describe()).runId, runId, 'must stay on original runId without continueAsNew');
        assert.ok(rawHistory.events.some(event => event.workflowTaskStartedEventAttributes?.suggestContinueAsNew),
          'Temporal server must have set suggestContinueAsNew');
        await Worker.runReplayHistory({workflowBundle}, rawHistory, workflowId);
      }

      // (a) Readonly gate read-unavailable pauses with history-budget-paused, 0 timers, wakes on recheck.
      let roPass = false;
      const roGate = {...entries.find(({id}) => id === 'candidate-base'), timing: 'candidate', id: 'td02-budget-readonly'};
      await runBudgetCase(53, [roGate], {
        [roGate.id]: {
          ...roGate,
          evaluate: c => evidence(c, roPass ? 'pass' : 'read-unavailable'),
          watch: c => evidence(c, roPass ? 'pass' : 'read-unavailable'),
        },
      }, async ({handle, runId}) => {
        const paused = await until('readonly history-budget-paused', async () => {
          const state = await handle.query('state');
          return state.verdict === 'read-unavailable' && state.reason === 'history-budget-paused' && state;
        });
        assert.equal(paused.runId, runId);
        await delay(300);
        const beforeWake = await handle.fetchHistory();
        assert.equal(beforeWake.events.filter(event => event.timerStartedEventAttributes).length, 0);
        roPass = true;
        await handle.signal('recheckIssueWorktree');
        assert.equal((await handle.result()).phase, 'closed');
      });

      // (b) Side-effect gate read-unavailable pauses with history-budget-paused, 0 timers, wakes on recheck.
      let sePass = false;
      const seGate = {...entries.find(({id}) => id === 'merge-candidate'), timing: 'candidate', id: 'td02-budget-side-effect'};
      await runBudgetCase(54, [seGate], {
        [seGate.id]: {
          ...seGate, provider: seGate.id,
          dispatch: () => sePass ? applied({ok: true}) : {status: 'rejected', error: {verdict: 'read-unavailable', reason: 'outage'}},
          reconcile: assert.fail,
        },
      }, async ({handle, runId}) => {
        const paused = await until('side-effect history-budget-paused', async () => {
          const state = await handle.query('state');
          return state.verdict === 'read-unavailable' && state.reason === 'history-budget-paused' && state;
        });
        assert.equal(paused.runId, runId);
        await delay(300);
        assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        sePass = true;
        await handle.signal('recheckIssueWorktree');
        assert.equal((await handle.result()).phase, 'closed');
      });

      // (c) executeEffect reconciliation pauses with history-budget-paused, 0 timers, wakes on recheck.
      let reconcilePass = false;
      let reconcileCalls = 0;
      const recGate = {...entries.find(({id}) => id === 'merge-candidate'), timing: 'candidate', id: 'td02-budget-reconcile'};
      await runBudgetCase(55, [recGate], {
        [recGate.id]: {
          ...recGate, provider: recGate.id,
          dispatch: () => ({status: 'pending'}),
          reconcile() {
            reconcileCalls += 1;
            return reconcilePass ? applied({ok: true}) : {status: 'not-found'};
          },
        },
      }, async ({handle, runId}) => {
        const paused = await until('reconcile history-budget-paused', async () => {
          const state = await handle.query('state');
          return state.verdict === 'read-unavailable' && state.reason === 'history-budget-paused' && state;
        });
        assert.equal(paused.runId, runId);
        await delay(300);
        assert.equal(reconcileCalls, 1);
        assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        reconcilePass = true;
        await handle.signal('recheckIssueWorktree');
        assert.equal((await handle.result()).phase, 'closed');
        assert.equal(reconcileCalls, 2);
      });

      // (d) monitorTarget stops scheduling error timers when near history budget and resumes on recheck.
      let monitorPass = false;
      let monitorCalls = 0;
      const monitorProviders = Object.fromEntries(entries.map(gate => [gate.id, gate.kind === 'readonly'
        ? {...gate, evaluate: evidence}
        : {...gate, provider: gate.id, dispatch: (key, context) => {
          if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
          if (gate.id === 'merge-candidate') return applied({mergeSha});
          return applied({operationId: key});
        }, reconcile: assert.fail}]));
      await runBudgetCase(56, entries, monitorProviders, async ({handle, runId}) => {
        await until('monitor error observed', () => monitorCalls === 1);
        await delay(400);
        assert.equal(monitorCalls, 1, 'monitorTarget must not retry on a timer while near history budget');
        assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        monitorPass = true;
        await handle.signal('recheckIssueWorktree');
        const ready = await phase(handle, 'awaiting-approval', initial.reportId);
        assert.equal(ready.runId, runId);
        await handle.executeUpdate('approve', {args: [approval]});
        const merged = await handle.result();
        assert.equal(merged.phase, 'merged');
        assert.equal(merged.mergeSha, mergeSha);
      }, {
        prepared: false,
        extra: (_activities, {sourceSession}) => ({
          planIssueWorkspace: () => ({operationId: 'td02-budget-monitor-56'}),
          launchIssueWorkspace: () => ({status: 'bound',
            binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
          bindDeliveryCore: () => ({sessionId: sourceSession}),
          async watchDeliveryTarget(_task, prior) {
            monitorCalls += 1;
            if (!monitorPass) throw new Error('budget-monitor-outage');
            const read = () => ({...initial, pr: prior?.pr ?? null});
            await watchForChange(read, prior, {intervalMs: 15});
            return read();
          },
        }),
      });
    } finally {
      await budgetNative?.close();
      await budgetConn?.close();
      budgetServer.kill('SIGTERM');
      await budgetStopped.catch(() => {});
    }
  };

  const td02Results = await Promise.allSettled([
    td02CompactScenario(),
    td02ReadonlyBackoffScenario(),
    td02SideEffectBackoffScenario(),
    td02MonitorBackoffScenario(),
    td02HistoryBudgetPauseScenario(),
  ]);
  const td02Failed = td02Results.find(result => result.status === 'rejected');
  if (td02Failed) throw td02Failed.reason;

  console.log('deliveryCoreV2 #328+: 21 scenarios passed (report recovery, publication binding, ordered gates, merge receipts, reconciliation timers, feedback drift escape, review circuit breaker, risk acceptance, legacy v3 cold-start & TD-02 compaction/backoff/history-budget convergence)');
}
