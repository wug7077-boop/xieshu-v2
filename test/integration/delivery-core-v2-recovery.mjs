import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CompleteAsyncError } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createLiveDeliverySource } from '../../packages/experiment-records/src/live-deliveries.mjs';
import { planIssueWorktree, prepareIssueWorktree } from '../../src/agents/issue-worktree.mjs';
import { inspectOrcaWorkerLifecycle } from '../../src/agents/worker-dispatch.mjs';
import { watchForChange } from '../../src/control/activity-watch.mjs';
import { digest, grantAccess, machineCredential } from '../../src/control/communication-access.mjs';
import { communicationClient, listenCommunication } from '../../src/control/communication-http.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { deliveryCoreActivities } from '../../src/control/delivery-core-activities.mjs';
import { consumeDeliveryTransitions } from '../../src/control/delivery-transition-consumer.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../../src/control/issue-delivery-core.mjs';
import { classifyDeliveryReviewFailure } from '../../src/control/issue-review.mjs';
import { collectIssueWorkerMail } from '../../src/control/issue-worker-mail.mjs';
import { recoverMergeApprovalCommands } from '../../src/control/merge-approval-client.mjs';
import { pendingIssueWorkspace } from '../../src/control/run-issue-task.mjs';
import {
  recoverReviewRiskAcceptanceCommands,
  reviewRiskAcceptanceUpdateId,
} from '../../src/control/review-risk-acceptance-client.mjs';
import { sliceDeliveryManifest } from '../../src/control/slice-pr-activities.mjs';
import {
  REVIEW_RISK_REASON_LIMIT,
  parseGateManifest,
  validateReviewRiskAcceptance,
} from '../../src/domain/delivery-core.mjs';
import { reviewerBrief, REVIEW_REPORT_SUBJECT } from '../../src/domain/issue-review.mjs';
import { issueTaskId, taskApprovalFile } from '../../src/domain/issue-task.mjs';
import { matchesMergeApprovalRecord } from '../../src/domain/merge-approval.mjs';

const execFileAsync = promisify(execFile);
const deliveryCli = fileURLToPath(new URL('../../bin/delivery.mjs', import.meta.url));
const pr = 41;
const mergeSha = 'c'.repeat(40);
const applied = receipt => ({status: 'applied', receipt});
const evidence = ({gate, target}, verdict = 'pass') => ({...target, verdict, evidenceId: gate.id});

export async function runDeliveryCoreRecoveryScenarios({run, target, until, store, address, workflowBundle, openPort, filename, repository, client, native}) {
  const initial = {...target, reportId: 'entry:39'};
  const approval = {repository: target.repository, pr, sha: target.sha, decisionId: 'original-approval'};
  const entries = issueDeliveryManifest.entries;
  const phase = async (handle, expected, reportId) => until(expected, async () => {
    const state = await handle.query('state');
    return state.phase === expected && (!reportId || state.target.reportId === reportId) && state;
  });

  function runIssue(issue, body, {reads = {}, watches = {}, effects = {}, observeTransition, terminal, pendingTargetWatch,
    manifestEntries = entries, inputOverrides = {}, timeoutMs} = {}) {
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
          if (prior && pendingTargetWatch) return pendingTargetWatch(prior);
          const read = () => ({...sampled, pr: prior?.pr ?? null});
          await watchForChange(read, prior, {intervalMs: 15});
          return read();
        },
        async publishTransitionEvent(event, ...args) {
          await observeTransition?.(event);
          return activities.publishTransitionEvent(event, ...args);
        },
      }), terminal, false, inputOverrides, timeoutMs);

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

  async function assertTargetWatchSettled({events}, resolution = 'activityTaskCanceledEventAttributes') {
    const watch = events.findLast(event =>
      event.activityTaskScheduledEventAttributes?.activityType.name === 'watchDeliveryTarget');
    assert.ok(watch);
    const requested = events.findIndex(event =>
      event.activityTaskCancelRequestedEventAttributes?.scheduledEventId === watch.eventId);
    const settled = events.findIndex(event => event[resolution]?.scheduledEventId === watch.eventId);
    assert.ok(requested >= 0 && settled > requested && settled < events.length - 1,
      'the target watch must settle after cancellation is requested and before the Workflow closes');
    await Worker.runReplayHistory({workflowBundle}, {events}, events[0].workflowExecutionStartedEventAttributes.workflowId);
    return events[settled][resolution];
  }

  async function runLostTargetWatch() {
    const history = await runIssue(88, async ({handle}) => {
      await phase(handle, 'awaiting-approval');
      await handle.executeUpdate('approve', {args: [approval]});
      assert.equal((await handle.result()).mergeSha, mergeSha);
    }, {
      // Simulate a worker disappearing after accepting the Activity. No heartbeat or completion follows.
      pendingTargetWatch() { throw new CompleteAsyncError(); },
    });
    const timeout = await assertTargetWatchSettled(history, 'activityTaskTimedOutEventAttributes');
    assert.equal(timeout.failure.timeoutFailureInfo.timeoutType, 'TIMEOUT_TYPE_HEARTBEAT');
  }

  const runRecoveryBatch1 = async () => {
  const ci = Promise.withResolvers();
  const allowCi = Promise.withResolvers();
  const review = Promise.withResolvers();
  const allowReview = Promise.withResolvers();
  const mergedHistory = await runIssue(30, async ({handle, threadId, service, writes, observe}) => {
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

  await assertTargetWatchSettled(mergedHistory);

  const firstReview = Promise.withResolvers();
  const allowFirstReview = Promise.withResolvers();
  const canceledHistory = await runIssue(31, async ({handle, writes, observe}) => {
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

  await assertTargetWatchSettled(canceledHistory);

  for (const reconcile of [true, false]) {
    const writeStarted = Promise.withResolvers();
    const mergeObserved = Promise.withResolvers();
    const releaseWrite = Promise.withResolvers();
    const persistPass = Promise.withResolvers();
    const feedback = Promise.withResolvers();
    const reads = [];
    let readsAtDispatch;
    const expiringRead = context => {
      const expiresAt = Date.now() + 1_500;
      reads.push({id: context.gate.id, expiresAt});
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
        // A slow worker can legitimately refresh expired evidence before dispatch.
        assert.deepEqual(readsAtDispatch.slice(-2).map(read => read.id), ['merge-review', 'verified-rerun']);
        await delay(readsAtDispatch.at(-1).expiresAt - Date.now() + 25);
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
        assert.deepEqual(reads, readsAtDispatch, 'expired readonly gates must not be replayed after the merge');
        assert.equal(gateCalls(writes, 'merge-candidate').length, 1);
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
      'merge-candidate': {
        dispatch() {
          readsAtDispatch = reads.slice();
          return reconcile ? {status: 'pending'} : confirmed();
        },
        reconcile: confirmed,
      },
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
  };

  const runRecoveryBatch2 = async () => {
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
  };

  const runRecoveryBatch3 = async () => {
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
    // This case starts six real CLI processes in sequence, each with its own Temporal client.
    timeoutMs: 120_000,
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
  };

  // TD-02 Integration Scenarios (run concurrently so the 5->10->20 live timer sequences overlap;
  // full 5->10->20->40->60->60 cap progression is covered by run(37) and unit tests on nextReadUnavailableDelayMs).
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
      const expectedBackoff = [5, 10, 20];
      for (const [index, seconds] of expectedBackoff.entries()) {
        const timer = await until('td02 readonly backoff timer ' + index, async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
          30_000);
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
    }, undefined, 'COMPLETED', true, {}, 60_000);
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

      async function runBudgetCase(issue, gateEntries, providers, body, {prepared = true, slice = false, inputOverrides = {}, extra = () => ({})} = {}) {
        const manifest = parseGateManifest(gateEntries);
        const threadId = slice ? 'slice-td02-budget-' + issue : issueTaskId(repository, issue);
        const workflowId = slice ? threadId : threadId + '-intake';
        const sourceSession = '11111111-1111-4111-8111-1111111111' + issue;
        const taskQueue = 'xieshu-v2-' + workflowId;
        const started = await budgetClient.workflow.start('deliveryCoreV2', {workflowId, taskQueue, args: [
          {engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest,
            ...(prepared && {target, sessionId: sourceSession}), ...inputOverrides},
        ]});
        const runId = started.firstExecutionRunId;
        const handle = budgetClient.workflow.getHandle(workflowId, runId);
        if (!slice) {
          store.putOperation(repository, {type: 'issueTaskIntake', id: workflowId, workflowId, runId, engineVersion: 'v2',
            address: budgetAddress, onboardPlan: 'fixture-onboard', state: 'reserved'});
          const service = communicationService(store);
          service.bind({repository, issue, session: sourceSession});
          const thread = store.communicationThread(threadId);
          store.putCommunicationThread({...thread, continuation: {intakeRunId: runId, sessionId: thread.sessionId}});
        }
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

      // (d) B2: monitorTarget publishes candidate.watch-paused in discovering-candidate, stops error timers,
      // and clears verdict/reason via candidate.watch-resumed when watch recovers returning null.
      let monitorMode56 = 'error';
      let monitorCalls = 0;
      const monitorProviders = Object.fromEntries(entries.map(gate => [gate.id, gate.kind === 'readonly'
        ? {...gate, evaluate: evidence}
        : {...gate, provider: gate.id, dispatch: (key, context) => {
          if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
          if (gate.id === 'merge-candidate') return applied({mergeSha});
          return applied({operationId: key});
        }, reconcile: assert.fail}]));
      await runBudgetCase(56, entries, monitorProviders, async ({handle, runId, threadId}) => {
        const paused = await until('monitor discovering-candidate history-budget-paused', async () => {
          const state = await handle.query('state');
          return state.phase === 'discovering-candidate' &&
            state.verdict === 'read-unavailable' &&
            state.reason === 'history-budget-paused' && state;
        });
        assert.equal(paused.runId, runId);
        await delay(400);
        assert.equal(monitorCalls, 1, 'monitorTarget must not retry on a timer while near history budget');
        assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        const pausedEvents = store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused');
        assert.equal(pausedEvents.length, 1);
        assert.equal(pausedEvents[0].payload.state.phase, 'discovering-candidate');
        assert.equal(pausedEvents[0].payload.state.verdict, 'read-unavailable');
        assert.equal(pausedEvents[0].payload.state.reason, 'history-budget-paused');

        // Recover with null -> clears verdict/reason without spawning extra error retry timers.
        monitorMode56 = 'idle';
        await handle.signal('recheckIssueWorktree');
        const resumed = await until('monitor candidate.watch-resumed cleared verdict/reason', async () => {
          const state = await handle.query('state');
          return state.phase === 'discovering-candidate' && state.verdict === undefined && state.reason === undefined && state;
        });
        assert.equal(resumed.runId, runId);
        assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-resumed').length, 1);
        const timersAfterIdle = (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes);
        assert.ok(timersAfterIdle.length <= 1, `expected at most the single 5s idle sleep timer, got ${timersAfterIdle.length}`);
        if (timersAfterIdle.length === 1) {
          assert.equal(Number(timersAfterIdle[0].timerStartedEventAttributes.startToFireTimeout.seconds), 5);
        }

        // Next poll returns a valid candidate and completes on the original Run.
        monitorMode56 = 'candidate';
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
            if (monitorMode56 === 'error') throw new Error('budget-monitor-outage');
            if (monitorMode56 === 'idle') return null;
            const read = () => ({...initial, pr: prior?.pr ?? null});
            await watchForChange(read, prior, {intervalMs: 15});
            return read();
          },
        }),
      });

      // (e) B2: when foreground is already past discovering-candidate (checking-ci), monitorTarget history-budget pause
      // must NOT overwrite the foreground gate's verdict/reason or emit candidate.watch-paused.
      let ci57Pass = false;
      let monitor57Pass = false;
      let monitor57Calls = 0;
      const inCheckingCi57 = Promise.withResolvers();
      const providers57 = Object.fromEntries(entries.map(gate => {
        if (gate.id === 'candidate-verification') {
          return [gate.id, {
            ...gate,
            evaluate(context) {
              if (ci57Pass) return evidence(context, 'pass');
              return {...evidence(context, 'wait'), reason: 'ci-pending'};
            },
            async watch(context) {
              inCheckingCi57.resolve();
              await delay(30_000, undefined, {signal: context.cancellationSignal});
              return {...evidence(context, 'wait'), reason: 'ci-pending'};
            },
          }];
        }
        return [gate.id, gate.kind === 'readonly'
          ? {...gate, evaluate: evidence}
          : {...gate, provider: gate.id, dispatch: (key, context) => {
            if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
            if (gate.id === 'merge-candidate') return applied({mergeSha});
            return applied({operationId: key});
          }, reconcile: assert.fail}];
      }));
      await runBudgetCase(57, entries, providers57, async ({handle, runId, threadId}) => {
        await inCheckingCi57.promise;
        await until('foreground waiting in checking-ci', async () => {
          const state = await handle.query('state');
          return state.phase === 'checking-ci' && state.verdict === 'wait' && state.reason === 'ci-pending';
        });
        await until('monitor error during checking-ci', () => monitor57Calls === 2);
        await delay(400);
        assert.equal(monitor57Calls, 2);
        assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        const fg = await handle.query('state');
        assert.equal(fg.phase, 'checking-ci');
        assert.equal(fg.verdict, 'wait');
        assert.equal(fg.reason, 'ci-pending');
        assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused').length, 0);
        ci57Pass = true;
        monitor57Pass = true;
        await handle.signal('recheckIssueWorktree');
        await phase(handle, 'awaiting-approval', initial.reportId);
        await handle.executeUpdate('approve', {args: [approval]});
        const merged = await handle.result();
        assert.equal(merged.phase, 'merged');
        assert.equal(merged.mergeSha, mergeSha);
      }, {
        prepared: false,
        extra: (_activities, {sourceSession}) => ({
          planIssueWorkspace: () => ({operationId: 'td02-budget-monitor-57'}),
          launchIssueWorkspace: () => ({status: 'bound',
            binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
          bindDeliveryCore: () => ({sessionId: sourceSession}),
          async watchDeliveryTarget(_task, prior) {
            monitor57Calls += 1;
            if (monitor57Calls === 1) return {...initial, pr: null};
            await inCheckingCi57.promise;
            if (!monitor57Pass) throw new Error('budget-monitor-outage-during-ci');
            const read = () => ({...initial, pr: prior?.pr ?? null});
            await watchForChange(read, prior, {intervalMs: 15});
            return read();
          },
        }),
      });

      // (f) B3: waitForSliceRepair under suggestContinueAsNew does NOT overwrite concurrent sending-feedback,
      // publishes candidate.watch-paused once entering awaiting-repair-candidate, clears to verdict: 'wait' on recovery,
      // and accepts a valid repair candidate to merge on the original Run.
      const sliceEntries = sliceDeliveryManifest(1).entries;
      const sliceTarget59 = {...target, pr: null, reportId: 'slice:59:1'};
      const repairSha59 = 'e'.repeat(40);
      const feedbackInReconcile59 = Promise.withResolvers();
      const releaseFeedback59 = Promise.withResolvers();
      let repairCalls59 = 0;
      let repairMode59 = 'error';
      const sliceProviders59 = Object.fromEntries(sliceEntries.map(gate => {
        if (gate.kind === 'readonly') {
          return [gate.id, {
            ...gate,
            evaluate(context) {
              if (gate.id === 'candidate-verification' && context.target.sha === sliceTarget59.sha) {
                return {...evidence(context, 'reject-to-author'), reason: 'ci-failed'};
              }
              return evidence(context);
            },
          }];
        }
        if (gate.id === 'author-feedback') {
          return [gate.id, {
            ...gate, provider: gate.id,
            dispatch: () => ({status: 'pending'}),
            async reconcile() {
              feedbackInReconcile59.resolve();
              await releaseFeedback59.promise;
              return applied({messageId: 'fb-59'});
            },
          }];
        }
        return [gate.id, {
          ...gate, provider: gate.id,
          dispatch(key, context) {
            if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
            if (gate.id === 'merge-candidate') return applied({mergeSha});
            return applied({operationId: key});
          },
          reconcile: assert.fail,
        }];
      }));
      await runBudgetCase(59, sliceEntries, sliceProviders59, async ({handle, runId, threadId}) => {
        try {
          await feedbackInReconcile59.promise;
          await until('slice repair watch failed during sending-feedback', () => repairCalls59 === 1);
          await delay(300);
          const duringFeedback = await handle.query('state');
          assert.equal(duringFeedback.phase, 'sending-feedback');
          assert.equal(duringFeedback.verdict, 'reconcile-required');
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused').length, 0);
          assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);

          releaseFeedback59.resolve();
          const paused = await until('slice repair watch paused after entering awaiting-repair-candidate', async () => {
            const state = await handle.query('state');
            return state.phase === 'awaiting-repair-candidate' &&
              state.verdict === 'read-unavailable' &&
              state.reason === 'history-budget-paused' && state;
          });
          assert.equal(paused.runId, runId);
          await delay(300);
          assert.equal(repairCalls59, 1, 'waitForSliceRepair must not re-invoke watchDeliveryTarget while paused');
          assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused').length, 1);

          // Recheck with null return clears status back to verdict: 'wait', reason: undefined.
          repairMode59 = 'idle';
          await handle.signal('recheckIssueWorktree');
          const resumed = await until('slice repair candidate.watch-resumed', async () => {
            const state = await handle.query('state');
            return state.phase === 'awaiting-repair-candidate' && state.verdict === 'wait' && state.reason === undefined && state;
          });
          assert.equal(resumed.runId, runId);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-resumed').length, 1);

          // Deliver valid repair candidate after the 5s idle sleep and merge on original Run.
          repairMode59 = 'candidate';
          const ready = await phase(handle, 'awaiting-approval', 'slice:59:2');
          assert.equal(ready.target.sha, repairSha59);
          await handle.executeUpdate('approve', {args: [{...approval, sha: repairSha59}]});
          const merged = await handle.result();
          assert.equal(merged.phase, 'merged');
          assert.equal(merged.mergeSha, mergeSha);
          assert.equal(merged.target.sha, repairSha59);
        } finally {
          releaseFeedback59.resolve();
        }
      }, {
        prepared: false,
        slice: true,
        inputOverrides: {target: sliceTarget59, sliceDelivery: {mode: 'split'}, maxRepairs: 1},
        extra: () => ({
          async watchDeliveryTarget(_task, prior) {
            repairCalls59 += 1;
            if (repairMode59 === 'error') {
              await feedbackInReconcile59.promise;
              throw new Error('slice-repair-outage-59');
            }
            if (repairMode59 === 'idle') return null;
            return {...sliceTarget59, pr: prior.pr, sha: repairSha59, reportId: 'slice:59:2'};
          },
        }),
      });

      const waitProcessed = (handle, label, predicate) => until(label, async () => {
        const {events} = await handle.fetchHistory();
        const trigger = events.find(predicate);
        if (!trigger) return false;
        return events.some(event =>
          event.workflowTaskCompletedEventAttributes && Number(event.eventId) > Number(trigger.eventId));
      });

      // (g) T1a: recheckIssueWorktree arriving while monitorTarget's watchDeliveryTarget is in flight (before failure)
      // must NOT be swallowed under history budget pressure; monitorTarget retries immediately without pausing or timers.
      const inFlight61 = Promise.withResolvers();
      const releaseFail61 = Promise.withResolvers();
      let monitorCalls61 = 0;
      await runBudgetCase(61, entries, monitorProviders, async ({handle, runId, threadId}) => {
        try {
          await inFlight61.promise;
          await handle.signal('recheckIssueWorktree');
          await waitProcessed(handle, 'T1a monitor recheck processed before activity failure',
            event => event.workflowExecutionSignaledEventAttributes?.signalName === 'recheckIssueWorktree');
          releaseFail61.resolve();
          const ready = await phase(handle, 'awaiting-approval', initial.reportId);
          assert.equal(ready.runId, runId);
          await handle.executeUpdate('approve', {args: [approval]});
          const merged = await handle.result();
          assert.equal(merged.phase, 'merged');
          assert.equal(merged.mergeSha, mergeSha);
          assert.ok(monitorCalls61 >= 2);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused').length, 0);
          assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        } finally {
          releaseFail61.resolve();
        }
      }, {
        prepared: false,
        extra: (_activities, {sourceSession}) => ({
          planIssueWorkspace: () => ({operationId: 'td02-t1a-61'}),
          launchIssueWorkspace: () => ({status: 'bound',
            binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
          bindDeliveryCore: () => ({sessionId: sourceSession}),
          async watchDeliveryTarget(_task, prior) {
            monitorCalls61 += 1;
            if (monitorCalls61 === 1) {
              inFlight61.resolve();
              await releaseFail61.promise;
              throw new Error('in-flight-monitor-outage-61');
            }
            const read = () => ({...initial, pr: prior?.pr ?? null});
            await watchForChange(read, prior, {intervalMs: 15});
            return read();
          },
        }),
      });

      // (h) T1b: recheckIssueWorktree arriving while waitForSliceRepair's watchDeliveryTarget is in flight (before failure)
      // must NOT be swallowed under history budget pressure; waitForSliceRepair retries immediately without pausing or timers.
      const sliceTarget62 = {...target, pr: null, reportId: 'slice:62:1'};
      const repairSha62 = 'a'.repeat(39) + '2';
      const inFlight62 = Promise.withResolvers();
      const releaseFail62 = Promise.withResolvers();
      let repairCalls62 = 0;
      const sliceProviders62 = Object.fromEntries(sliceEntries.map(gate => {
        if (gate.kind === 'readonly') {
          return [gate.id, {
            ...gate,
            evaluate(context) {
              if (gate.id === 'candidate-verification' && context.target.sha === sliceTarget62.sha) {
                return {...evidence(context, 'reject-to-author'), reason: 'ci-failed'};
              }
              return evidence(context);
            },
          }];
        }
        return [gate.id, {
          ...gate, provider: gate.id,
          dispatch(key, context) {
            if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
            if (gate.id === 'merge-candidate') return applied({mergeSha});
            return applied({operationId: key});
          },
          reconcile: assert.fail,
        }];
      }));
      await runBudgetCase(62, sliceEntries, sliceProviders62, async ({handle, runId, threadId}) => {
        try {
          await phase(handle, 'awaiting-repair-candidate', sliceTarget62.reportId);
          await inFlight62.promise;
          await handle.signal('recheckIssueWorktree');
          await waitProcessed(handle, 'T1b slice repair recheck processed before activity failure',
            event => event.workflowExecutionSignaledEventAttributes?.signalName === 'recheckIssueWorktree');
          releaseFail62.resolve();
          const ready = await phase(handle, 'awaiting-approval', 'slice:62:2');
          assert.equal(ready.target.sha, repairSha62);
          await handle.executeUpdate('approve', {args: [{...approval, sha: repairSha62}]});
          const merged = await handle.result();
          assert.equal(merged.phase, 'merged');
          assert.equal(merged.mergeSha, mergeSha);
          assert.equal(repairCalls62, 2);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.watch-paused').length, 0);
          assert.equal((await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes).length, 0);
        } finally {
          releaseFail62.resolve();
        }
      }, {
        prepared: false,
        slice: true,
        inputOverrides: {target: sliceTarget62, sliceDelivery: {mode: 'split'}, maxRepairs: 1},
        extra: () => ({
          async watchDeliveryTarget(_task, prior) {
            repairCalls62 += 1;
            if (repairCalls62 === 1) {
              inFlight62.resolve();
              await releaseFail62.promise;
              throw new Error('in-flight-slice-outage-62');
            }
            return {...sliceTarget62, pr: prior.pr, sha: repairSha62, reportId: 'slice:62:2'};
          },
        }),
      });

      // (i) T2a: cancelling workflow after monitorTarget's candidate.watch-paused has committed sequence N to SQLite
      // (receipt still in flight) must let the non-cancellable transition finish and write delivery.cancelled at N + 1.
      const pausedCommitted63 = Promise.withResolvers();
      const releasePausedReceipt63 = Promise.withResolvers();
      await runBudgetCase(63, entries, monitorProviders, async ({handle, runId, threadId}) => {
        try {
          const pausedSeq = await pausedCommitted63.promise;
          await handle.cancel();
          await waitProcessed(handle, 'T2a monitor cancel processed while watch-paused receipt is in flight',
            event => Boolean(event.workflowExecutionCancelRequestedEventAttributes));
          releasePausedReceipt63.resolve();
          await assert.rejects(handle.result());
          assert.equal((await handle.describe()).status.name, 'CANCELLED');
          const {events} = await handle.fetchHistory();
          assert.equal(events.filter(event => event.workflowTaskFailedEventAttributes).length, 0);
          assert.equal(events.filter(event =>
            event.activityTaskFailedEventAttributes?.failure?.applicationFailureInfo?.type === 'DeliveryTransitionConflict').length, 0);
          const rows = store.transitionEvents(threadId, runId);
          assert.deepEqual(rows.map(row => row.sequence), Array.from({length: rows.length}, (_, index) => index + 1));
          const pausedRow = rows.find(row => row.kind === 'candidate.watch-paused');
          assert.equal(pausedRow?.sequence, pausedSeq);
          assert.equal(rows.at(-1)?.kind, 'delivery.cancelled');
          assert.equal(rows.at(-1)?.sequence, pausedSeq + 1);
        } finally {
          releasePausedReceipt63.resolve();
        }
      }, {
        prepared: false,
        extra: (activities, {sourceSession}) => ({
          planIssueWorkspace: () => ({operationId: 'td02-t2a-63'}),
          launchIssueWorkspace: () => ({status: 'bound',
            binding: {input: {sessionId: sourceSession, branch: target.branch, baseSha: target.baseSha}, receipt: {}}}),
          bindDeliveryCore: () => ({sessionId: sourceSession}),
          async watchDeliveryTarget() {
            throw new Error('t2a-monitor-outage-63');
          },
          async publishTransitionEvent(event, ...args) {
            const receipt = await activities.publishTransitionEvent(event, ...args);
            if (event.kind === 'candidate.watch-paused') {
              pausedCommitted63.resolve(receipt.sequence);
              await releasePausedReceipt63.promise;
            }
            return receipt;
          },
        }),
      });

      // (j) T2b: cancelling slice workflow after waitForSliceRepair's candidate.watch-paused has committed sequence N
      // to SQLite (receipt still in flight) must let the transition finish and write delivery.cancelled at N + 1.
      const sliceTarget64 = {...target, pr: null, reportId: 'slice:64:1'};
      const pausedCommitted64 = Promise.withResolvers();
      const releasePausedReceipt64 = Promise.withResolvers();
      await runBudgetCase(64, sliceEntries, sliceProviders62, async ({handle, runId, threadId}) => {
        try {
          const pausedSeq = await pausedCommitted64.promise;
          await handle.cancel();
          await waitProcessed(handle, 'T2b slice cancel processed while watch-paused receipt is in flight',
            event => Boolean(event.workflowExecutionCancelRequestedEventAttributes));
          releasePausedReceipt64.resolve();
          await assert.rejects(handle.result());
          assert.equal((await handle.describe()).status.name, 'CANCELLED');
          const {events} = await handle.fetchHistory();
          assert.equal(events.filter(event => event.workflowTaskFailedEventAttributes).length, 0);
          assert.equal(events.filter(event =>
            event.activityTaskFailedEventAttributes?.failure?.applicationFailureInfo?.type === 'DeliveryTransitionConflict').length, 0);
          const rows = store.transitionEvents(threadId, runId);
          assert.deepEqual(rows.map(row => row.sequence), Array.from({length: rows.length}, (_, index) => index + 1));
          const pausedRow = rows.find(row => row.kind === 'candidate.watch-paused');
          assert.equal(pausedRow?.sequence, pausedSeq);
          assert.equal(rows.at(-1)?.kind, 'delivery.cancelled');
          assert.equal(rows.at(-1)?.sequence, pausedSeq + 1);
        } finally {
          releasePausedReceipt64.resolve();
        }
      }, {
        prepared: false,
        slice: true,
        inputOverrides: {target: sliceTarget64, sliceDelivery: {mode: 'split'}, maxRepairs: 1},
        extra: activities => ({
          async watchDeliveryTarget() {
            throw new Error('t2b-slice-outage-64');
          },
          async publishTransitionEvent(event, ...args) {
            const receipt = await activities.publishTransitionEvent(event, ...args);
            if (event.kind === 'candidate.watch-paused') {
              pausedCommitted64.resolve(receipt.sequence);
              await releasePausedReceipt64.promise;
            }
            return receipt;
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

  // B1 integration: real issueDeliveryCoreActivities().watchDeliveryTarget propagates githubApi outage to monitorTarget
  // -> 5s -> 10s -> 20s exponential backoff -> recheck resets to 5s -> recovery resets to 5s.
  const td02RealWatchBackoffScenario = async () => {
    const scratch = await mkdtemp(path.join(tmpdir(), 'xieshu-td02-b1-int-'));
    try {
      const tree = path.join(scratch, 'repo');
      const stateRoot = path.join(scratch, 'state');
      await mkdir(tree, {recursive: true});
      await mkdir(stateRoot, {recursive: true});
      const git = (...args) => execFileSync('git', args, {cwd: tree, encoding: 'utf8'}).trim();
      git('init', '-b', 'main');
      git('config', 'user.name', 'Test User');
      git('config', 'user.email', 'test@example.com');
      await writeFile(path.join(tree, 'sum.mjs'), 'export const a = 1;\n');
      git('add', 'sum.mjs');
      git('commit', '-m', 'init');
      const realBaseSha = git('rev-parse', 'HEAD');
      git('checkout', '-b', target.branch);
      await writeFile(path.join(tree, 'sum.mjs'), 'export const a = 2;\n');
      git('add', 'sum.mjs');
      git('commit', '-m', 'candidate');
      const realCandidateSha = git('rev-parse', 'HEAD');
      const realTree = await realpath(tree);
      const workspaceIdentity = 'wt2:td02-b1-60';
      const workerSession = '22222222-2222-4222-8222-222222222260';
      let stopped = true, stoppedReads = 0, writes = 0;
      const profileDigest = 'b'.repeat(64);
      const pathPolicyDigest = 'c'.repeat(64);
      let githubAttempts = 0;
      let githubOnline = false;
      const providers = Object.fromEntries(entries.map(gate => [gate.id, gate.kind === 'readonly'
        ? {...gate, evaluate: evidence}
        : {...gate, provider: gate.id, dispatch: (key, context) => {
          writes++;
          if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
          if (gate.id === 'merge-candidate') return applied({mergeSha});
          return applied({operationId: key});
        }, reconcile: assert.fail}]));
      await run(60, entries, providers, async ({handle, threadId, runId, service, workflowId}) => {
        // The checkout advanced, but the bound worker stopped before delivering a candidate.
        await until('stopped worker is re-observed on the original Run', async () =>
          stoppedReads >= 2 && (await handle.query('state')).reason === 'worker-session-stopped');
        assert.equal(githubAttempts, 0);
        assert.equal(writes, 0);
        const {items} = await handle.query('continuationState');
        assert.equal(items.length, 1);
        assert.match(items[0].next, /异常停止/);
        consumeDeliveryTransitions(store);
        const {sessionId} = store.communicationThread(threadId);
        const {driveState} = service.drive(threadId, {role: 'agent', session: sessionId});
        assert.equal(driveState.state, 'RUNNABLE');
        assert.deepEqual(driveState.pending.map(item => item.itemId), [items[0].id]);
        assert.equal(store.pendingWakeOutbox(threadId).length, 1);
        const live = createLiveDeliverySource({address});
        try {
          const record = await live.read(threadId, runId);
          assert.equal(record.phase, 'discovering-candidate');
          assert.equal(record.reason, 'worker-session-stopped');
          assert.equal(record.verdict, 'block-for-human');
        } finally { await live.close(); }
        await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        stopped = false;
        for (const [index, seconds] of [5, 10, 20].entries()) {
          const timer = await until('td02 B1 real watch backoff timer ' + index, async () =>
            (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
            30_000);
          assert.equal(Number(timer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
        }
        // Recheck resets backoff back to 5s.
        await handle.signal('recheckIssueWorktree');
        const recheckReset = await until('td02 B1 recheck reset timer', async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[3],
          15_000);
        assert.equal(Number(recheckReset.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
        // Let the 5s timer fire naturally (advancing errorDelayMs to 10s), then let githubApi recover once so real
        // watchDeliveryTarget delivers candidate (resetting errorDelayMs back to 5s), then fail again -> 5s timer (not 10s).
        githubOnline = true;
        const ready = await phase(handle, 'awaiting-approval', 'e60');
        assert.equal(ready.target.sha, realCandidateSha);
        assert.deepEqual((await handle.query('continuationState')).items, []);
        consumeDeliveryTransitions(store);
        assert.equal(store.pendingWakeOutbox(threadId).length, 0);
        assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'candidate.worker-stopped').length, 1);
        const afterRecovery = await until('td02 B1 post-recovery backoff timer', async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[4],
          20_000);
        assert.equal(Number(afterRecovery.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
        assert.ok(githubAttempts >= 6);
        await handle.cancel();
        await assert.rejects(handle.result());
        const {events} = await handle.fetchHistory();
        assert.equal(events.filter(event => event.workflowTaskFailedEventAttributes).length, 0);
      }, (_activities, {threadId, runId, sourceSession}) => {
        const commandRunner = async (exe, args, options) => {
          if (exe === 'git') {
            if (args[0] === 'remote') return {stdout: `git@github.com:${repository}.git\n`};
            return {stdout: execFileSync(exe, args, {...options, encoding: 'utf8'})};
          }
          if (args[0] === 'worktree' && args[1] === 'show') {
            return JSON.stringify({ok: true, result: {worktree: {
              id: 'wt-60', identity: {key: workspaceIdentity}, repoId: 'repo-60',
              projectId: 'github:' + repository, path: realTree, branch: 'refs/heads/' + target.branch, head: realCandidateSha,
            }}});
          }
          if (args[0] === 'agent' && args[1] === 'list') {
            return JSON.stringify({ok: true, result: {truncated: false, agents: [{orcaSessionId: workerSession, worktreeId: 'wt-60', state: 'done'}]}});
          }
          if (args[0] === 'agent' && args[1] === 'show') {
            return JSON.stringify({ok: true, result: {orcaSessionId: workerSession, places: [{worktreeId: 'wt-60', state: 'done'}]}});
          }
          if (args[0] === 'agent' && args[1] === 'read') {
            const entries = [{kind: 'message', role: 'assistant', text: '正在验证候选'}, {kind: 'error', id: 'stop-60'}];
            if (stopped) {
              stoppedReads++;
              return JSON.stringify({ok: true, result: {orcaSessionId: workerSession, entries}});
            }
            entries.push({id: 'e60', kind: 'message', role: 'assistant', text: `ready\nXIESHU_CANDIDATE ${threadId} ${realCandidateSha}`});
            return JSON.stringify({ok: true, result: {orcaSessionId: workerSession, state: 'done', entries}});
          }
          throw new Error(`unexpected command: ${exe} ${args.join(' ')}`);
        };
        const production = issueDeliveryCoreActivities({
          request: {
            workflowId: threadId, repository, issue: 60, stateRoot,
            profileDigest, pathPolicyDigest, gateManifest: issueDeliveryManifest,
          },
          project: {repository, baseBranch: 'main', workflow: 'ci.yml', job: 'test', allowedPaths: ['sum.mjs']},
          managed: {},
          filename,
          runId,
          githubApi: async () => {
            githubAttempts += 1;
            if (githubOnline) {
              githubOnline = false;
              return {commit: {sha: realBaseSha}};
            }
            throw new Error('ENETUNREACH simulated github outage #' + githubAttempts);
          },
        });
        return {
          planIssueWorkspace: () => ({operationId: 'td02-b1-plan-60'}),
          launchIssueWorkspace: () => ({
            status: 'bound',
            binding: {
              input: {
                workflowId: threadId, repository, issue: 60, profileDigest, pathPolicyDigest,
                sessionId: workerSession, branch: target.branch, baseSha: realBaseSha, workspaceIdentity,
              },
              receipt: {
                result: {
                  worktree: {path: realTree, branch: 'refs/heads/' + target.branch, identity: {key: workspaceIdentity}},
                  launch: {outcome: {sessionId: workerSession}},
                },
              },
            },
          }),
          bindDeliveryCore: () => ({sessionId: sourceSession}),
          watchDeliveryTarget: (taskArg, prior) =>
            production.watchDeliveryTarget({...taskArg, input: {...taskArg.input, commandRunner}}, prior),
        };
      }, 'CANCELED', false, {profileDigest}, 60_000);
    } finally {
      await rm(scratch, {recursive: true, force: true});
    }
  };

  // B3 integration: split-slice waitForSliceRepair backs off 5s -> 10s -> 20s on read errors,
  // resets to 5s on recheckIssueWorktree, and completes merge once a valid repair candidate arrives.
  const td02SliceRepairBackoffScenario = async () => {
    const manifest = sliceDeliveryManifest(1);
    const sliceWorkflowId = 'slice-td02-backoff-58';
    const taskQueue = 'xieshu-v2-' + sliceWorkflowId;
    const sliceTarget58 = {...target, pr: null, reportId: 'slice:58:1'};
    const repairSha58 = 'd'.repeat(40);
    let repairReady = false;
    let repairWatchCalls = 0;
    const started = await client.workflow.start('deliveryCoreV2', {
      workflowId: sliceWorkflowId,
      taskQueue,
      args: [{
        engineVersion: 'v2', workflowId: sliceWorkflowId, issue: 58, repository, baseBranch: 'main',
        gateManifest: manifest, target: sliceTarget58, sliceDelivery: {mode: 'split'}, maxRepairs: 1,
      }],
    });
    const runId = started.firstExecutionRunId;
    const handle = client.workflow.getHandle(sliceWorkflowId, runId);
    const providers = manifest.entries.map(gate => {
      if (gate.kind === 'readonly') {
        return {
          ...gate,
          evaluate(context) {
            if (gate.id === 'candidate-verification' && context.target.sha === sliceTarget58.sha) {
              return {...evidence(context, 'reject-to-author'), reason: 'ci-failed'};
            }
            return evidence(context);
          },
        };
      }
      return {
        ...gate, provider: gate.id,
        dispatch(key, context) {
          if (gate.id === 'publish-candidate') return applied({pr, head: context.target.sha});
          if (gate.id === 'merge-candidate') return applied({mergeSha});
          return applied({operationId: key});
        },
        reconcile: assert.fail,
      };
    });
    const activities = deliveryCoreActivities({filename, workflowId: sliceWorkflowId, runId, threadId: sliceWorkflowId, repository, manifest, providers});
    const worker = await Worker.create({
      connection: native, taskQueue, workflowBundle, maxHeartbeatThrottleInterval: '1 second',
      activities: {
        ...activities,
        async watchDeliveryTarget(_task, prior) {
          repairWatchCalls += 1;
          if (!repairReady) throw new Error('slice-repair-read-failure #' + repairWatchCalls);
          return {...sliceTarget58, pr: prior.pr, sha: repairSha58, reportId: 'slice:58:2'};
        },
      },
    });
    const timeout = Promise.withResolvers();
    const timer = setTimeout(() => timeout.reject(new Error('Case timed out: slice-58')), 60_000);
    try {
      await worker.runUntil(() => Promise.race([(async () => {
        for (const [index, seconds] of [5, 10, 20].entries()) {
          const startedTimer = await until('td02 B3 slice repair backoff timer ' + index, async () =>
            (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[index],
            30_000);
          assert.equal(Number(startedTimer.timerStartedEventAttributes.startToFireTimeout.seconds), seconds);
        }
        await handle.signal('recheckIssueWorktree');
        const resetTimer = await until('td02 B3 slice repair reset timer', async () =>
          (await handle.fetchHistory()).events.filter(event => event.timerStartedEventAttributes)[3],
          15_000);
        assert.equal(Number(resetTimer.timerStartedEventAttributes.startToFireTimeout.seconds), 5);
        repairReady = true;
        await handle.signal('recheckIssueWorktree');
        const ready = await phase(handle, 'awaiting-approval', 'slice:58:2');
        assert.equal(ready.target.sha, repairSha58);
        await handle.executeUpdate('approve', {args: [{...approval, sha: repairSha58}]});
        const merged = await handle.result();
        assert.equal(merged.phase, 'merged');
        assert.equal(merged.mergeSha, mergeSha);
        assert.equal(merged.target.sha, repairSha58);
        const rawHistory = await handle.fetchHistory();
        assert.equal(rawHistory.events.filter(event => event.timerFiredEventAttributes).length, 2);
        assert.equal(rawHistory.events.filter(event => event.timerCanceledEventAttributes).length, 2);
        assert.ok(rawHistory.events.some(event => {
          const marker = event.markerRecordedEventAttributes;
          return marker?.markerName === 'core_patch' &&
            JSON.parse(Buffer.from(marker.details['patch-data'].payloads[0].data).toString('utf8')).id === 'delivery-core-v2-slice-repair-backoff-v1';
        }));
      })(), timeout.promise]), {promiseCompletionTimeout: '5s'});
    } finally {
      clearTimeout(timer);
    }
  };

  const td02Results = await Promise.allSettled([
    runLostTargetWatch(),
    runRecoveryBatch1(),
    runRecoveryBatch2(),
    runRecoveryBatch3(),
    td02CompactScenario(),
    td02ReadonlyBackoffScenario(),
    td02SideEffectBackoffScenario(),
    td02MonitorBackoffScenario(),
    td02RealWatchBackoffScenario(),
    td02SliceRepairBackoffScenario(),
    td02HistoryBudgetPauseScenario(),
  ]);
  const td02Failed = td02Results.find(result => result.status === 'rejected');
  if (td02Failed) throw td02Failed.reason;

  // #420 integration: 4330 merge approval end-to-end on real deliveryCoreV2 Runs (AC1–AC6).
  const runMergeApprovalIntegration = async () => {
  const mergeApprovalTemp = await mkdtemp(path.join(tmpdir(), 'xieshu-merge-approval-int-'));
  try {
    const mergeReview59 = Promise.withResolvers();
    const allowMergeReview59 = Promise.withResolvers();
    await runIssue(59, async ({handle, runId, threadId, workflowId, service, writes}) => {
      const stateRoot = path.join(mergeApprovalTemp, 'state-59');
      const approvalFile = taskApprovalFile(stateRoot, threadId);
      const existingOp = store.operation(repository, workflowId);
      store.putOperation(repository, {
        ...existingOp,
        repository,
        intakeRequest: {workflowId: threadId, issue: 59, stateRoot},
      });
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-approval');
        consumeDeliveryTransitions(store);
        const envFor = name => ({XIESHU_COMMUNICATION_HOME: path.join(mergeApprovalTemp, 'creds-59', name)});
        const makeClient = (role, name, extra = {}) => {
          const env = envFor(name);
          grantAccess(store, {role, repository: repository.toLowerCase(), api: listening.url, env, ...extra});
          const {token} = machineCredential(role, extra.session, env);
          return communicationClient(listening.url, {token, session: extra.session});
        };
        const workbench = makeClient('workbench', 'wb');
        const reader = makeClient('reader', 'reader', {threadId});
        const sourceNoMerge = makeClient('source', 'source-plain', {threadId, userActions: ['answer']});
        const thread = store.communicationThread(threadId);
        const agentClient = makeClient('agent', 'agent', {threadId, session: thread.sessionId});

        assert.deepEqual((await workbench.view(threadId)).availableActions, ['merge-approval']);

        // AC5: reader / unauthorized source / main-agent rejected with 403.
        const probeBody = {operationKey: 'int-auth', decisionId: 'int-auth-1', pr, sha: target.sha};
        await assert.rejects(reader.approveMerge(threadId, probeBody), {status: 403, code: 'scope-denied'});
        await assert.rejects(sourceNoMerge.approveMerge(threadId, probeBody), {status: 403, code: 'scope-denied'});
        await assert.rejects(agentClient.approveMerge(threadId, probeBody, {entry: 'main-agent'}), {status: 403, code: 'scope-denied'});

        // AC2: mismatched sha or pr returns 409 without creating approval.json.
        await assert.rejects(
          workbench.approveMerge(threadId, {operationKey: 'int-bad-sha', decisionId: 'int-bad-1', pr, sha: 'f'.repeat(40)}),
          {status: 409, code: 'merge-approval-candidate-mismatch'},
        );
        await assert.rejects(
          workbench.approveMerge(threadId, {operationKey: 'int-bad-pr', decisionId: 'int-bad-2', pr: pr + 1, sha: target.sha}),
          {status: 409, code: 'merge-approval-candidate-mismatch'},
        );
        await assert.rejects(stat(approvalFile), {code: 'ENOENT'});

        // AC1: workbench merge approval writes CLI-compatible approval.json and transitions Run to rechecking-for-merge.
        const first = await workbench.approveMerge(threadId, {
          operationKey: 'int-approve-59',
          decisionId: 'int-decision-59',
          pr,
          sha: target.sha,
        });
        assert.equal(first.status, 'accepted');
        assert.equal(first.pr, pr);
        assert.equal(first.sha, target.sha);
        assert.equal(first.decisionId, 'int-decision-59');
        assert.equal(first.source, 'operator-workbench');
        const fileJson = JSON.parse(await readFile(approvalFile, 'utf8'));
        assert.deepEqual(fileJson, {
          action: 'merge',
          workflowId: threadId,
          repository,
          pr,
          sha: target.sha,
          decisionId: 'int-decision-59',
          source: 'operator-workbench',
        });
        assert.equal(matchesMergeApprovalRecord(fileJson, workflowId, {
          repository, pr, sha: target.sha, decisionId: 'int-decision-59', source: 'operator-workbench',
        }), true);

        await mergeReview59.promise;
        assert.equal((await handle.query('state')).phase, 'rechecking-for-merge');
        const countApproveUpdates = async () => (await handle.fetchHistory()).events.filter(event =>
          event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'approve').length;
        assert.equal(await countApproveUpdates(), 1);

        // AC3: retrying with the same decisionId while in rechecking-for-merge replays identical receipt without new Update.
        assert.deepEqual(await workbench.approveMerge(threadId, {
          operationKey: 'int-approve-59', decisionId: 'int-decision-59', pr, sha: target.sha,
        }), first);
        assert.deepEqual(await workbench.approveMerge(threadId, {
          operationKey: 'int-approve-59-retry-new-key', decisionId: 'int-decision-59', pr, sha: target.sha,
        }), first);
        assert.equal(await countApproveUpdates(), 1);

        // AC4: another decisionId for the same candidate returns 409 and keeps approval.json untouched.
        const rawOriginal = await readFile(approvalFile, 'utf8');
        await assert.rejects(workbench.approveMerge(threadId, {
          operationKey: 'int-approve-59-other', decisionId: 'int-decision-59-other', pr, sha: target.sha,
        }), {status: 409, code: 'merge-approval-conflict'});
        assert.equal(await readFile(approvalFile, 'utf8'), rawOriginal);

        allowMergeReview59.resolve();
        const finalState = await handle.result();
        assert.equal(finalState.phase, 'merged');
        assert.equal(finalState.mergeSha, mergeSha);
        assert.deepEqual(gateCalls(writes, 'merge-candidate').map(({context}) => context.approval), [{
          repository, pr, sha: target.sha, decisionId: 'int-decision-59', source: 'operator-workbench',
        }]);
      } finally {
        allowMergeReview59.resolve();
        await listening.close();
      }
    }, {reads: {
      async 'merge-review'(context) {
        mergeReview59.resolve();
        await allowMergeReview59.promise;
        return evidence(context);
      },
    }});

    // AC6: Update dispatched to real Temporal, process restarts before receipt is persisted -> startup recovery fetches
    // the exact receipt by original updateId without rewriting approval.json or sending a duplicate Update.
    const mergeReview60 = Promise.withResolvers();
    const allowMergeReview60 = Promise.withResolvers();
    await runIssue(60, async ({handle, runId, threadId, workflowId, service}) => {
      const stateRoot = path.join(mergeApprovalTemp, 'state-60');
      const approvalFile = taskApprovalFile(stateRoot, threadId);
      const existingOp = store.operation(repository, workflowId);
      store.putOperation(repository, {
        ...existingOp,
        repository,
        intakeRequest: {workflowId: threadId, issue: 60, stateRoot},
      });
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-approval');
        const decisionId = 'int-recover-60';
        const operationKey = 'int-recover-op-60';
        const updateId = 'merge-approval-' + digest(JSON.stringify([threadId, runId, pr, target.sha, decisionId]));
        const approvalRecord = {
          action: 'merge',
          workflowId: threadId,
          repository,
          pr,
          sha: target.sha,
          decisionId,
          source: 'operator-workbench',
        };
        store.reserveMergeApprovalCommand({
          threadId, runId, operationKey, decisionId, pr, sha: target.sha, updateId,
          payload: {repository, pr, sha: target.sha, decisionId, source: 'operator-workbench'},
        });
        await mkdir(path.dirname(approvalFile), {recursive: true});
        const originalFileContent = JSON.stringify(approvalRecord, null, 2) + '\n';
        await writeFile(approvalFile, originalFileContent, 'utf8');
        store.markMergeApprovalFileWritten(updateId);
        const beforeRestart = await stat(approvalFile);

        // Simulate 4330 having sent the approve Update to Temporal before crashing prior to persisting the receipt.
        const directOutcome = await handle.executeUpdate('approve', {
          updateId,
          args: [{repository, pr, sha: target.sha, decisionId, source: 'operator-workbench'}],
        });
        assert.deepEqual(directOutcome, {status: 'accepted', pr, sha: target.sha});
        await mergeReview60.promise;
        assert.equal(store.pendingMergeApprovalCommands().some(row => row.updateId === updateId), true);

        // Simulate 4330 restart recovery against real Temporal.
        await recoverMergeApprovalCommands(store);
        assert.equal(store.pendingMergeApprovalCommands().some(row => row.updateId === updateId), false);
        assert.equal(await readFile(approvalFile, 'utf8'), originalFileContent);
        assert.equal((await stat(approvalFile)).mtimeMs, beforeRestart.mtimeMs);
        const approveCount = (await handle.fetchHistory()).events.filter(event =>
          event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'approve').length;
        assert.equal(approveCount, 1);

        const env = {XIESHU_COMMUNICATION_HOME: path.join(mergeApprovalTemp, 'creds-60')};
        grantAccess(store, {role: 'workbench', repository: repository.toLowerCase(), api: listening.url, env});
        const workbench = communicationClient(listening.url, {token: machineCredential('workbench', undefined, env).token});
        const replayed = await workbench.approveMerge(threadId, {operationKey, decisionId, pr, sha: target.sha});
        assert.deepEqual(replayed, {
          status: 'accepted',
          threadId,
          workflowId,
          runId,
          repository,
          pr,
          sha: target.sha,
          decisionId,
          source: 'operator-workbench',
          updateId,
        });

        allowMergeReview60.resolve();
        assert.equal((await handle.result()).phase, 'merged');
      } finally {
        allowMergeReview60.resolve();
        await listening.close();
      }
    }, {reads: {
      async 'merge-review'(context) {
        mergeReview60.resolve();
        await allowMergeReview60.promise;
        return evidence(context);
      },
    }});

    // AC4 (CLI-first): CLI writes approval.json and approves on real Temporal, then 4330 rejects another decisionId with 409 and preserves approval.json.
    const mergeReview61 = Promise.withResolvers();
    const allowMergeReview61 = Promise.withResolvers();
    await runIssue(61, async ({handle, threadId, workflowId, service}) => {
      const stateRoot = path.join(mergeApprovalTemp, 'state-61');
      const approvalFile = taskApprovalFile(stateRoot, threadId);
      const existingOp = store.operation(repository, workflowId);
      store.putOperation(repository, {
        ...existingOp,
        repository,
        intakeRequest: {workflowId: threadId, issue: 61, stateRoot},
      });
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-approval');
        const cliDecision = {repository, pr, sha: target.sha, decisionId: 'cli-first-61', source: 'operator-cli'};
        const cliRecord = {action: 'merge', workflowId: threadId, ...cliDecision};
        await mkdir(path.dirname(approvalFile), {recursive: true});
        const cliFileContent = JSON.stringify(cliRecord, null, 2) + '\n';
        await writeFile(approvalFile, cliFileContent, 'utf8');
        await execFileAsync(process.execPath, [deliveryCli, 'approve', workflowId, JSON.stringify(cliDecision), '--approval-file', approvalFile], {
          env: {...process.env, TEMPORAL_ADDRESS: address, XIESHU_PROJECT_STATE: filename},
        });
        await mergeReview61.promise;

        const env = {XIESHU_COMMUNICATION_HOME: path.join(mergeApprovalTemp, 'creds-61')};
        grantAccess(store, {role: 'workbench', repository: repository.toLowerCase(), api: listening.url, env});
        const workbench = communicationClient(listening.url, {token: machineCredential('workbench', undefined, env).token});
        await assert.rejects(
          workbench.approveMerge(threadId, {operationKey: 'wb-after-cli-61', decisionId: 'wb-decision-61', pr, sha: target.sha}),
          {status: 409},
        );
        assert.equal(await readFile(approvalFile, 'utf8'), cliFileContent);

        allowMergeReview61.resolve();
        assert.equal((await handle.result()).phase, 'merged');
      } finally {
        allowMergeReview61.resolve();
        await listening.close();
      }
    }, {reads: {
      async 'merge-review'(context) {
        mergeReview61.resolve();
        await allowMergeReview61.promise;
        return evidence(context);
      },
    }});
  } finally {
    await rm(mergeApprovalTemp, {recursive: true, force: true});
  }
  };

  // #421 integration: 4330 review-risk-acceptance end-to-end on real deliveryCoreV2 Runs (AC1–AC5).
  const runReviewRiskIntegration = async () => {
  const reviewRiskTemp = await mkdtemp(path.join(tmpdir(), 'xieshu-review-risk-int-'));
  try {
    const blockingFinding421 = {
      severity: 'blocking',
      location: 'src/demo.mjs:10',
      problem: 'blocking review finding for circuit breaker',
      impact: 'requires explicit risk acceptance',
      suggestion: 'verify manually or fix',
    };
    const reviewRiskReads = (seen) => ({
      'candidate-review'(context) {
        if (seen) seen.push({gate: 'candidate-review', sha: context.target.sha, acceptance: context.reviewRiskAcceptance});
        if (context.reviewRiskAcceptance?.sha === context.target.sha) return evidence(context, 'pass');
        return {
          ...evidence(context, 'reject-to-author'),
          reason: 'review-findings',
          receipt: {
            kind: 'review',
            delegationId: context.stageOutcomes['review-dispatch']?.receipt?.operationId,
            sha: context.target.sha,
            findings: [blockingFinding421],
            totalFindings: 1,
            omittedFindings: 0,
          },
        };
      },
      'merge-review'(context) {
        if (seen) seen.push({gate: 'merge-review', sha: context.target.sha, acceptance: context.reviewRiskAcceptance});
        return evidence(context, 'pass');
      },
    });

    // AC1–AC4: real deliveryCoreV2 awaiting-review-risk-decision -> 4330 accept -> publishing -> merged.
    const enteredPublishing65 = Promise.withResolvers();
    const allowPublish65 = Promise.withResolvers();
    const seenAcceptances65 = [];
    await runIssue(65, async ({handle, runId, threadId, workflowId, service}) => {
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-review-risk-decision');
        consumeDeliveryTransitions(store);
        const envFor = name => ({XIESHU_COMMUNICATION_HOME: path.join(reviewRiskTemp, 'creds-65', name)});
        const makeClient = (role, name, extra = {}) => {
          const env = envFor(name);
          grantAccess(store, {role, repository: repository.toLowerCase(), api: listening.url, env, ...extra});
          const {token} = machineCredential(role, extra.session, env);
          return communicationClient(listening.url, {token, session: extra.session});
        };
        const workbench = makeClient('workbench', 'wb');
        const reader = makeClient('reader', 'reader', {threadId});
        const sourceNoRisk = makeClient('source', 'source-plain', {threadId, userActions: ['merge-approval']});
        const thread = store.communicationThread(threadId);
        const agentClient = makeClient('agent', 'agent', {threadId, session: thread.sessionId});

        // 主会话认领并完成熔断通知续办项后，线程投影转为 WAITING_HUMAN (review-risk-decision)，工作台获得 review-risk-acceptance 动作。
        const beforeClaim = await workbench.view(threadId);
        const cbItem = beforeClaim.driveState.pending.find(item => item.kind === 'continuation');
        assert.ok(cbItem, 'expected continuation item notifying circuit break');
        const claimed = await handle.executeUpdate('claimContinuation', {
          args: [{id: cbItem.itemId, sessionId: thread.sessionId, commandKey: 'claim-cb-65'}],
        });
        assert.equal(claimed.status, 'claimed');
        const reported = await agentClient.message(threadId, {
          operationKey: claimed.claim.operationKey,
          text: '发布前审查触发停损熔断，请在任务对话确认是否按风险放行。',
        });
        const finished = await handle.executeUpdate('finishContinuation', {
          args: [{
            id: cbItem.itemId,
            sessionId: thread.sessionId,
            commandKey: 'finish-cb-65',
            operationKey: claimed.claim.operationKey,
            sequence: reported.sequence,
            outcome: 'completed',
          }],
        });
        assert.equal(finished.status, 'settled');
        consumeDeliveryTransitions(store);
        const readyView = await workbench.view(threadId);
        assert.deepEqual(readyView.driveState.waiting, {kind: 'review-risk-decision', sha: target.sha});
        assert.deepEqual(readyView.availableActions, ['review-risk-acceptance']);

        // AC4: reader / unauthorized source / main-agent rejected with 403.
        const probeBody = {operationKey: 'int-risk-auth', decisionId: 'int-risk-auth-1', sha: target.sha, reason: '人工核对确认'};
        await assert.rejects(reader.acceptReviewRisk(threadId, probeBody), {status: 403, code: 'scope-denied'});
        await assert.rejects(sourceNoRisk.acceptReviewRisk(threadId, probeBody), {status: 403, code: 'scope-denied'});
        await assert.rejects(agentClient.acceptReviewRisk(threadId, probeBody, {entry: 'main-agent'}), {status: 403, code: 'scope-denied'});

        // AC2: mismatched sha, empty reason, overlong reason return 4xx matching validateReviewRiskAcceptance; Run unchanged.
        const expectedShaMsg = validateReviewRiskAcceptance(
          {repository, sha: 'f'.repeat(40), decisionId: 'bad-sha', reason: '人工核对确认'},
          {repository, sha: target.sha},
        ).reason;
        const expectedReasonMsg = validateReviewRiskAcceptance(
          {repository, sha: target.sha, decisionId: 'bad-reason', reason: ''},
          {repository, sha: target.sha},
        ).reason;
        await assert.rejects(
          workbench.acceptReviewRisk(threadId, {operationKey: 'int-bad-sha', decisionId: 'int-bad-1', sha: 'f'.repeat(40), reason: '人工核对确认'}),
          {status: 409, code: 'review-risk-acceptance-candidate-mismatch', message: expectedShaMsg},
        );
        await assert.rejects(
          workbench.acceptReviewRisk(threadId, {operationKey: 'int-empty-reason', decisionId: 'int-bad-2', sha: target.sha, reason: '   '}),
          {status: 400, code: 'invalid-review-risk-acceptance', message: expectedReasonMsg},
        );
        await assert.rejects(
          workbench.acceptReviewRisk(threadId, {operationKey: 'int-long-reason', decisionId: 'int-bad-3', sha: target.sha, reason: 'x'.repeat(REVIEW_RISK_REASON_LIMIT + 1)}),
          {status: 400, code: 'invalid-review-risk-acceptance', message: expectedReasonMsg},
        );
        assert.equal((await handle.query('state')).phase, 'awaiting-review-risk-decision');
        const countRiskUpdates = async () => (await handle.fetchHistory()).events.filter(event =>
          event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'acceptReviewRisk').length;
        assert.equal(await countRiskUpdates(), 0);

        // AC1: workbench accepts current sha with valid reason -> accepted receipt & Run enters publishing.
        const first = await workbench.acceptReviewRisk(threadId, {
          operationKey: 'int-risk-65',
          decisionId: 'int-risk-decision-65',
          sha: target.sha,
          reason: '已核对全部阻塞发现，确认按低风险放行',
        });
        assert.equal(first.status, 'accepted');
        assert.equal(first.threadId, threadId);
        assert.equal(first.workflowId, workflowId);
        assert.equal(first.runId, runId);
        assert.equal(first.repository, repository);
        assert.equal(first.sha, target.sha);
        assert.equal(first.decisionId, 'int-risk-decision-65');
        assert.equal(first.reason, '已核对全部阻塞发现，确认按低风险放行');
        assert.equal(first.source, 'operator-workbench');

        await enteredPublishing65.promise;
        const acceptedTransition65 = store.transitionEvents(threadId, runId)
          .find(row => row.kind === 'delivery.review-risk-accepted');
        assert.equal(acceptedTransition65?.payload?.state?.phase, 'publishing');
        assert.equal(await countRiskUpdates(), 1);

        // AC3: same decisionId retry replays exact receipt without sending another Update.
        assert.deepEqual(await workbench.acceptReviewRisk(threadId, {
          operationKey: 'int-risk-65',
          decisionId: 'int-risk-decision-65',
          sha: target.sha,
          reason: '已核对全部阻塞发现，确认按低风险放行',
        }), first);
        assert.deepEqual(await workbench.acceptReviewRisk(threadId, {
          operationKey: 'int-risk-65-retry-new-key',
          decisionId: 'int-risk-decision-65',
          sha: target.sha,
          reason: '已核对全部阻塞发现，确认按低风险放行',
        }), first);
        await assert.rejects(workbench.acceptReviewRisk(threadId, {
          operationKey: 'int-risk-65-diff-reason',
          decisionId: 'int-risk-decision-65',
          sha: target.sha,
          reason: '同一决定换了不同理由',
        }), {status: 409, code: 'review-risk-acceptance-conflict'});
        assert.equal(await countRiskUpdates(), 1);

        // AC3: different decisionId for same candidate returns 409.
        await assert.rejects(workbench.acceptReviewRisk(threadId, {
          operationKey: 'int-risk-65-other',
          decisionId: 'int-risk-decision-65-other',
          sha: target.sha,
          reason: '另一个决定 ID',
        }), {status: 409, code: 'review-risk-acceptance-conflict'});

        allowPublish65.resolve();
        await phase(handle, 'awaiting-approval');
        await handle.executeUpdate('approve', {args: [approval]});
        const finalState = await handle.result();
        assert.equal(finalState.phase, 'merged');
        assert.equal(finalState.mergeSha, mergeSha);
        const mergeReviewSeen = seenAcceptances65.find(item => item.gate === 'merge-review');
        assert.equal(mergeReviewSeen?.acceptance?.decisionId, 'int-risk-decision-65');
        assert.equal(mergeReviewSeen?.acceptance?.reason, '已核对全部阻塞发现，确认按低风险放行');
      } finally {
        allowPublish65.resolve();
        await listening.close();
      }
    }, {
      inputOverrides: {maxReviewRounds: 1},
      reads: reviewRiskReads(seenAcceptances65),
      effects: {
        'publish-candidate': {
          async dispatch(_key, context) {
            enteredPublishing65.resolve();
            await allowPublish65.promise;
            return applied({pr, head: context.target.sha});
          },
          reconcile: assert.fail,
        },
      },
    });

    // AC5: Update dispatched to real Temporal, 4330 restarts before persisting receipt -> recovery returns exact receipt without re-sending.
    const enteredPublishing66 = Promise.withResolvers();
    const allowPublish66 = Promise.withResolvers();
    await runIssue(66, async ({handle, runId, threadId, workflowId, service}) => {
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-review-risk-decision');
        const decisionId = 'int-risk-recover-66';
        const operationKey = 'int-risk-recover-op-66';
        const reason = '崩溃恢复测试：确认按风险放行';
        const updateId = reviewRiskAcceptanceUpdateId(threadId, runId, target.sha, decisionId);
        store.reserveReviewRiskAcceptanceCommand({
          threadId,
          runId,
          operationKey,
          decisionId,
          sha: target.sha,
          updateId,
          payload: {repository, sha: target.sha, decisionId, reason, source: 'operator-workbench'},
        });

        // Simulate 4330 having sent acceptReviewRisk Update to Temporal before crashing prior to persisting receipt.
        const directOutcome = await handle.executeUpdate('acceptReviewRisk', {
          updateId,
          args: [{repository, sha: target.sha, decisionId, reason}],
        });
        assert.deepEqual(directOutcome, {status: 'accepted', sha: target.sha, decisionId});
        await enteredPublishing66.promise;
        assert.equal(store.pendingReviewRiskAcceptanceCommands().some(row => row.updateId === updateId), true);

        // Simulate 4330 restart recovery against real Temporal.
        await recoverReviewRiskAcceptanceCommands(store);
        assert.equal(store.pendingReviewRiskAcceptanceCommands().some(row => row.updateId === updateId), false);
        const riskUpdateCount = (await handle.fetchHistory()).events.filter(event =>
          event.workflowExecutionUpdateAcceptedEventAttributes?.acceptedRequest?.input?.name === 'acceptReviewRisk').length;
        assert.equal(riskUpdateCount, 1);

        const env = {XIESHU_COMMUNICATION_HOME: path.join(reviewRiskTemp, 'creds-66')};
        grantAccess(store, {role: 'workbench', repository: repository.toLowerCase(), api: listening.url, env});
        const workbench = communicationClient(listening.url, {token: machineCredential('workbench', undefined, env).token});
        const replayed = await workbench.acceptReviewRisk(threadId, {operationKey, decisionId, sha: target.sha, reason});
        assert.deepEqual(replayed, {
          status: 'accepted',
          threadId,
          workflowId,
          runId,
          repository,
          sha: target.sha,
          decisionId,
          reason,
          source: 'operator-workbench',
          updateId,
        });

        allowPublish66.resolve();
        await phase(handle, 'awaiting-approval');
        await handle.executeUpdate('approve', {args: [approval]});
        assert.equal((await handle.result()).phase, 'merged');
      } finally {
        allowPublish66.resolve();
        await listening.close();
      }
    }, {
      inputOverrides: {maxReviewRounds: 1},
      reads: reviewRiskReads(),
      effects: {
        'publish-candidate': {
          async dispatch(_key, context) {
            enteredPublishing66.resolve();
            await allowPublish66.promise;
            return applied({pr, head: context.target.sha});
          },
          reconcile: assert.fail,
        },
      },
    });

    // AC3 (CLI-first): CLI accepts review risk on real Temporal, then 4330 rejects another decisionId with 409.
    const enteredPublishing67 = Promise.withResolvers();
    const allowPublish67 = Promise.withResolvers();
    await runIssue(67, async ({handle, threadId, workflowId, service}) => {
      const listening = await listenCommunication(service, {port: 0});
      try {
        await phase(handle, 'awaiting-review-risk-decision');
        const cliDecision = {repository, sha: target.sha, decisionId: 'cli-risk-first-67', reason: 'CLI 放行'};
        await execFileAsync(process.execPath, [deliveryCli, 'accept-review-risk', workflowId, JSON.stringify(cliDecision)], {
          env: {...process.env, TEMPORAL_ADDRESS: address, XIESHU_PROJECT_STATE: filename},
        });
        await enteredPublishing67.promise;

        const env = {XIESHU_COMMUNICATION_HOME: path.join(reviewRiskTemp, 'creds-67')};
        grantAccess(store, {role: 'workbench', repository: repository.toLowerCase(), api: listening.url, env});
        const workbench = communicationClient(listening.url, {token: machineCredential('workbench', undefined, env).token});
        await assert.rejects(
          workbench.acceptReviewRisk(threadId, {
            operationKey: 'wb-after-cli-67', decisionId: 'wb-risk-67', sha: target.sha, reason: '工作台重复提交',
          }),
          {status: 409, code: 'review-risk-acceptance-conflict'},
        );

        allowPublish67.resolve();
        await phase(handle, 'awaiting-approval');
        await handle.executeUpdate('approve', {args: [approval]});
        assert.equal((await handle.result()).phase, 'merged');
      } finally {
        allowPublish67.resolve();
        await listening.close();
      }
    }, {
      inputOverrides: {maxReviewRounds: 1},
      reads: reviewRiskReads(),
      effects: {
        'publish-candidate': {
          async dispatch(_key, context) {
            enteredPublishing67.resolve();
            await allowPublish67.promise;
            return applied({pr, head: context.target.sha});
          },
          reconcile: assert.fail,
        },
      },
    });
  } finally {
    await rm(reviewRiskTemp, {recursive: true, force: true});
  }
  };

  const runPreCreateWorkspaceRecoveryIntegration = async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'xieshu-v2-precreate-'));
    const gitExec = (args, cwd) => execFileAsync('git', args, {cwd, encoding: 'utf8'}).then(res => res.stdout);
    const repoId = 'repo-precreate-447';
    const sessionUuid = issue => `22222222-2222-4222-8222-2222222222${String(issue).padStart(2, '0')}`;
    const createRepoFixture = async issue => {
      const dir = path.join(tempRoot, 'issue-' + issue);
      const source = path.join(dir, 'source');
      const treePath = path.join(dir, 'tree');
      await mkdir(dir, {recursive: true});
      await gitExec(['init', '--quiet', '-b', 'main', source], tempRoot);
      await gitExec(['config', 'user.name', 'PreCreate Fixture'], source);
      await gitExec(['config', 'user.email', 'precreate@example.invalid'], source);
      await gitExec(['commit', '--allow-empty', '--quiet', '-m', 'base'], source);
      const baseSha = (await gitExec(['rev-parse', 'HEAD'], source)).trim();
      await gitExec(['update-ref', 'refs/remotes/origin/main', baseSha], source);
      await gitExec(['remote', 'add', 'origin', `https://github.com/${repository}.git`], source);
      return {dir, source, treePath, baseSha};
    };

    const makeWorkspaceActivities = ({issue, fixture, faults = {}}) => {
      const metrics = {planCalls: 0, launchCalls: 0, recoverCalls: 0, createAttempts: 0, creates: 0, agentLaunches: 0, launchOpIds: []};
      const sessionId = sessionUuid(issue);
      let frozenPlan;
      let tree;
      let launchedAgent;
      let repoListFaults = faults.failRepoListBeforeCreate ?? 0;
      let gitBranchFaults = faults.failGitBranchBeforeCreate ?? 0;
      let recoverRepoListFaults = faults.failRepoListInRecover ?? 0;
      let repoPathOverride = null;
      const runCmd = async (program, args, cwd) => {
        if (program === 'git') {
          if (args[0] === 'branch' && args[1] === '--list' && gitBranchFaults > 0) {
            gitBranchFaults--;
            throw new Error('transient pre-create git branch query failure');
          }
          return gitExec(args, cwd);
        }
        const [group, action] = args;
        if (group === 'repo' && action === 'list') {
          if (frozenPlan && !tree && repoListFaults > 0) {
            repoListFaults--;
            throw new Error('transient pre-create orca repo list failure');
          }
          if (metrics.recoverCalls > 0 && recoverRepoListFaults > 0) {
            recoverRepoListFaults--;
            throw new Error('transient recovery orca repo list failure');
          }
          return JSON.stringify({ok: true, result: {repos: [{
            id: repoId, kind: 'git', path: repoPathOverride ?? fixture.source,
            gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository.toLowerCase()},
          }]}});
        }
        if (group === 'worktree' && action === 'create') {
          metrics.createAttempts++;
          if (faults.createUnsent && metrics.createAttempts === 1) {
            return JSON.stringify({ok: false, error: {message: 'transport unavailable', data: {requestSent: false}}});
          }
          metrics.creates++;
          await gitExec(['worktree', 'add', '--quiet', '-b', frozenPlan.branch, fixture.treePath, frozenPlan.baseRef], fixture.source);
          tree = {
            repoId, projectId: 'github:' + repository, linkedIssue: issue,
            id: `${repoId}::${fixture.treePath}`, identity: {key: `wt2:local:precreate-${issue}`},
            path: fixture.treePath, branch: 'refs/heads/' + frozenPlan.branch,
            head: fixture.baseSha, baseRef: frozenPlan.baseRef,
            comment: 'xieshu-issue-intake ' + frozenPlan.operationId, displayName: frozenPlan.workflowId,
          };
          if (faults.conflictingCreateReceipt) {
            return JSON.stringify({ok: false, error: {message: 'create receipt lost',
              data: {requestSent: false, operationId: 'native-create-' + issue}}});
          }
          return JSON.stringify({ok: true, result: {worktree: tree}});
        }
        if (group === 'worktree' && action === 'list') {
          return JSON.stringify({ok: true, result: {worktrees: tree ? [tree] : []}});
        }
        if (group === 'worktree' && action === 'show') {
          return JSON.stringify({ok: true, result: {worktree: tree}});
        }
        if (group === 'worktree' && action === 'set') {
          tree = {...tree, displayName: args[args.indexOf('--display-name') + 1]};
          return JSON.stringify({ok: true, result: {worktree: tree}});
        }
        if (group === 'agent' && action === 'list') {
          return JSON.stringify({ok: true, result: {agents: launchedAgent ? [launchedAgent] : []}});
        }
        if (group === 'agent' && action === 'show') {
          return JSON.stringify({ok: true, result: {orcaSessionId: sessionId, places: launchedAgent ? [launchedAgent] : []}});
        }
        if (group === 'agent' && action === 'read') {
          return JSON.stringify({ok: true, result: {
            orcaSessionId: sessionId, kind: 'chat', agent: 'claude',
            entries: [{kind: 'message', role: 'user', text: frozenPlan.prompt}],
          }});
        }
        if (group === 'agent' && action === 'launch') {
          metrics.agentLaunches++;
          launchedAgent = {kind: 'chat', agent: 'claude', worktreeId: tree.id, orcaSessionId: sessionId};
          if (faults.loseLaunchReceipt) {
            faults.loseLaunchReceipt = false;
            throw new Error('lost native agent launch receipt');
          }
          return JSON.stringify({ok: true, result: {
            worktreeId: tree.id, outcome: {kind: 'structured', sessionId}, prompt: {outcome: 'journaled'},
          }});
        }
        throw new Error('unexpected command ' + program + ' ' + args.join(' '));
      };
      const observeWorktree = async (plan, {recover, nativeOperationId}) => {
        try {
          const receipt = await prepareIssueWorktree(plan, {run: runCmd, recover, nativeOperationId});
          return {
            status: 'bound',
            binding: {
              input: {sessionId: receipt.result.launch.outcome.sessionId, branch: plan.branch, baseSha: receipt.result.worktree.head},
              receipt,
            },
          };
        } catch (error) {
          return pendingIssueWorkspace(error, {recover});
        }
      };
      const activities = {
        async planIssueWorkspace(input) {
          metrics.planCalls++;
          frozenPlan = await planIssueWorktree({
            repository: input.repository, issue: input.issue, baseBranch: input.baseBranch,
            workflowId: input.workflowId, allowedPaths: ['sum.mjs'], issueTitle: 'Pre-create recovery ' + issue,
            enableDisplayName: false,
          }, {run: runCmd});
          if (faults.mutateRepoPathAfterPlan) repoPathOverride = '/moved/nonexistent-source-' + issue;
          if (faults.createConflictingBranchAfterPlan) {
            await gitExec(['branch', frozenPlan.branch, frozenPlan.baseSha], fixture.source);
          }
          return frozenPlan;
        },
        async launchIssueWorkspace(plan) {
          metrics.launchCalls++;
          metrics.launchOpIds.push(plan.operationId);
          if (faults.throwActivityLost) {
            faults.throwActivityLost = false;
            // Simulate activity crash/lost receipt after creating worktree+session or mid-activity.
            await prepareIssueWorktree(plan, {run: runCmd, recover: false});
            throw new Error('simulated activity worker lost before returning receipt');
          }
          return observeWorktree(plan, {recover: false});
        },
        async recoverIssueWorkspace(plan, nativeOperationId) {
          metrics.recoverCalls++;
          metrics.recoveredOperationId = nativeOperationId;
          return observeWorktree(plan, {recover: true, nativeOperationId});
        },
        bindDeliveryCore: async () => ({sessionId}),
        watchDeliveryTarget: async () => { await delay(100); return null; },
      };
      return {metrics, activities, getFrozenPlan: () => frozenPlan, clearRepoListFaults: () => { repoListFaults = 0; }};
    };

    const runScenario = async (issue, faults, verify) => {
      const fixture = await createRepoFixture(issue);
      const env = makeWorkspaceActivities({issue, fixture, faults});
      const manifest = parseGateManifest([entries[0]]);
      const threadId = issueTaskId(repository, issue);
      const workflowId = threadId + '-intake';
      const taskQueue = 'xieshu-v2-' + workflowId;
      const started = await client.workflow.start('deliveryCoreV2', {
        workflowId, taskQueue,
        args: [{engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest}],
      });
      const runId = started.firstExecutionRunId;
      const handle = client.workflow.getHandle(workflowId, runId);
      const baseActivities = deliveryCoreActivities({
        filename, workflowId, runId, threadId, repository, manifest,
        providers: [{...entries[0], evaluate: evidence}],
      });
      const worker = await Worker.create({
        connection: native, taskQueue, workflowBundle, maxHeartbeatThrottleInterval: '1 second',
        activities: {...baseActivities, ...env.activities},
      });
      try {
        await worker.runUntil(() => verify({handle, workflowId, threadId, runId, ...env}), {promiseCompletionTimeout: '5s'});
      } finally {
        await handle.terminate('pre-create test cleanup').catch(() => {});
      }
    };

    try {
      await Promise.all([
        // AC1: Frozen plan -> first repo list transient failure -> automatic backoff recovery without human intervention.
        runScenario(70, {failRepoListBeforeCreate: 1}, async ({handle, workflowId, metrics, getFrozenPlan}) => {
          const waiting = await until('issue 70 pre-create read-unavailable', async () => {
            const state = await handle.query('state');
            return state.phase === 'launching' && state.verdict === 'read-unavailable' && state;
          });
          assert.match(waiting.reason, /transient pre-create orca repo list failure/);
          // No recheckIssueWorktree signal: workflow recovers automatically on its backoff timer.
          await until('issue 70 automatic recovery to discovering-candidate', async () =>
            (await handle.query('state')).phase === 'discovering-candidate');
          assert.equal(metrics.planCalls, 1);
          assert.equal(metrics.launchCalls, 2);
          assert.equal(metrics.recoverCalls, 0);
          assert.equal(metrics.creates, 1);
          assert.equal(metrics.agentLaunches, 1);
          assert.deepEqual(metrics.launchOpIds, [getFrozenPlan().operationId, getFrozenPlan().operationId]);
          await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        }),

        // AC1: Pre-create git branch --list transient failure -> automatic backoff recovery with 1 create + 1 launch.
        runScenario(71, {failGitBranchBeforeCreate: 1}, async ({handle, workflowId, metrics, getFrozenPlan}) => {
          await until('issue 71 pre-create git failure', async () => {
            const state = await handle.query('state');
            return state.phase === 'launching' && state.verdict === 'read-unavailable';
          });
          await until('issue 71 automatic recovery after git query clears', async () =>
            (await handle.query('state')).phase === 'discovering-candidate');
          assert.equal(metrics.planCalls, 1);
          assert.equal(metrics.launchCalls, 2);
          assert.equal(metrics.recoverCalls, 0);
          assert.equal(metrics.creates, 1);
          assert.equal(metrics.agentLaunches, 1);
          assert.deepEqual(metrics.launchOpIds, [getFrozenPlan().operationId, getFrozenPlan().operationId]);
          await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        }),

        // AC3: Worker restart during pre-create backoff resumes same Run with frozen plan and operationId.
        (async () => {
          const issue = 72;
          const fixture = await createRepoFixture(issue);
          const env = makeWorkspaceActivities({issue, fixture, faults: {failRepoListBeforeCreate: 10}});
          const manifest = parseGateManifest([entries[0]]);
          const threadId = issueTaskId(repository, issue);
          const workflowId = threadId + '-intake';
          const taskQueue = 'xieshu-v2-' + workflowId;
          const started = await client.workflow.start('deliveryCoreV2', {
            workflowId, taskQueue,
            args: [{engineVersion: 'v2', workflowId: threadId, issue, repository, baseBranch: 'main', gateManifest: manifest}],
          });
          const runId = started.firstExecutionRunId;
          const handle = client.workflow.getHandle(workflowId, runId);
          const baseActivities = deliveryCoreActivities({
            filename, workflowId, runId, threadId, repository, manifest,
            providers: [{...entries[0], evaluate: evidence}],
          });
          const startWorker = async () => Worker.create({
            connection: native, taskQueue, workflowBundle, maxHeartbeatThrottleInterval: '1 second',
            activities: {...baseActivities, ...env.activities},
          });
          try {
            const worker1 = await startWorker();
            await worker1.runUntil(async () => {
              await until('issue 72 timer started on worker 1', async () => {
                const state = await handle.query('state');
                if (state.phase !== 'launching' || state.verdict !== 'read-unavailable') return false;
                const {events} = await handle.fetchHistory();
                return events.some(event => event.timerStartedEventAttributes);
              });
            }, {promiseCompletionTimeout: '5s'});
            assert.equal(env.metrics.planCalls, 1);
            assert.equal(env.metrics.launchCalls, 1);
            assert.equal(env.metrics.creates, 0);

            // Clear the transient Orca fault and start a fresh Worker on the same Run / taskQueue.
            env.clearRepoListFaults();
            const worker2 = await startWorker();
            await worker2.runUntil(async () => {
              await until('issue 72 recovered after worker restart', async () =>
                (await handle.query('state')).phase === 'discovering-candidate');
            }, {promiseCompletionTimeout: '5s'});
            assert.equal(env.metrics.planCalls, 1);
            assert.equal(env.metrics.launchCalls, 2);
            assert.equal(env.metrics.recoverCalls, 0);
            assert.equal(env.metrics.creates, 1);
            assert.equal(env.metrics.agentLaunches, 1);
            assert.deepEqual(env.metrics.launchOpIds, [env.getFrozenPlan().operationId, env.getFrozenPlan().operationId]);
            assert.equal((await handle.describe()).runId, runId);
            await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
          } finally {
            await handle.terminate('worker restart test cleanup').catch(() => {});
          }
        })(),

        // AC2: Activity lost (throws) stays single-attempt and reconciles through recoverIssueWorkspace even across a recovery read error.
        runScenario(73, {throwActivityLost: true, failRepoListInRecover: 1}, async ({handle, workflowId, metrics}) => {
          await until('issue 73 enters reconciliation after lost launch activity', async () => {
            const state = await handle.query('state');
            return state.phase === 'awaiting-worktree-reconciliation' && metrics.recoverCalls >= 1;
          });
          // Wake the 30s reconciliation timer to exercise the second recovery read immediately.
          await handle.signal('recheckIssueWorktree');
          await until('issue 73 recovers via recoverIssueWorkspace', async () =>
            (await handle.query('state')).phase === 'discovering-candidate');
          assert.equal(metrics.planCalls, 1);
          assert.equal(metrics.launchCalls, 1, 'writes.launchIssueWorkspace must remain maximumAttempts: 1 and never re-launch');
          assert.ok(metrics.recoverCalls >= 2);
          assert.equal(metrics.creates, 1);
          assert.equal(metrics.agentLaunches, 1);
          await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        }),

        // AC2: Created worktree with lost launch receipt returns plain pending (no preCreateReadUnavailable) -> reconcile only, never creates twice.
        runScenario(74, {loseLaunchReceipt: true}, async ({handle, workflowId, metrics}) => {
          await until('issue 74 reconciles lost launch receipt', async () =>
            (await handle.query('state')).phase === 'discovering-candidate');
          assert.equal(metrics.planCalls, 1);
          assert.equal(metrics.launchCalls, 1);
          assert.equal(metrics.recoverCalls, 1);
          assert.equal(metrics.creates, 1);
          assert.equal(metrics.agentLaunches, 1);
          await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        }),

        // AC2: Repo identity change after plan freeze refuses creation and does NOT retry launchIssueWorkspace.
        runScenario(75, {mutateRepoPathAfterPlan: true}, async ({handle, metrics}) => {
          await until('issue 75 enters reconciliation on identity change', async () => {
            const state = await handle.query('state');
            return state.phase === 'awaiting-worktree-reconciliation' && metrics.recoverCalls >= 1;
          });
          assert.equal(metrics.launchCalls, 1);
          assert.equal(metrics.creates, 0);
          assert.equal(metrics.agentLaunches, 0);
        }),

        // AC2: Same-name branch conflict refuses creation and does NOT retry launchIssueWorkspace.
        runScenario(76, {createConflictingBranchAfterPlan: true}, async ({handle, metrics}) => {
          await until('issue 76 enters reconciliation on branch conflict', async () => {
            const state = await handle.query('state');
            return state.phase === 'awaiting-worktree-reconciliation' && metrics.recoverCalls >= 1;
          });
          assert.equal(metrics.launchCalls, 1);
          assert.equal(metrics.creates, 0);
          assert.equal(metrics.agentLaunches, 0);
        }),

        runScenario(77, {createUnsent: true}, async ({handle, workflowId, threadId, runId, metrics, getFrozenPlan}) => {
          const state = await phase(handle, 'discovering-candidate');
          assert.equal(state.verdict, undefined);
          const retry = store.transitionEvents(threadId, runId).filter(row => row.kind === 'workspace.create-unsent');
          assert.equal(retry.length, 1);
          assert.equal(retry[0].payload.state.phase, 'launching');
          assert.equal(retry[0].payload.state.verdict, 'read-unavailable');
          assert.match(retry[0].payload.state.reason, /建树请求未发出/);
          assert.deepEqual([metrics.planCalls, metrics.launchCalls, metrics.recoverCalls], [1, 2, 0]);
          assert.deepEqual(metrics.launchOpIds, [getFrozenPlan().operationId, getFrozenPlan().operationId]);
          assert.deepEqual([metrics.createAttempts, metrics.creates, metrics.agentLaunches], [2, 1, 1]);
          const history = await handle.fetchHistory();
          assert.ok(history.events.some(event => event.timerFiredEventAttributes));
          await Worker.runReplayHistory({workflowBundle}, history, workflowId);
        }),

        runScenario(78, {conflictingCreateReceipt: true}, async ({handle, workflowId, threadId, runId, metrics}) => {
          await phase(handle, 'discovering-candidate');
          const reconciliation = store.transitionEvents(threadId, runId).filter(row => row.kind === 'workspace.reconciling');
          assert.equal(reconciliation.length, 1);
          assert.equal(reconciliation[0].payload.state.verdict, 'reconcile-required');
          assert.equal(metrics.recoveredOperationId, 'native-create-78');
          assert.deepEqual([metrics.planCalls, metrics.launchCalls, metrics.recoverCalls], [1, 1, 1]);
          assert.deepEqual([metrics.createAttempts, metrics.creates, metrics.agentLaunches], [1, 1, 1]);
          await Worker.runReplayHistory({workflowBundle}, await handle.fetchHistory(), workflowId);
        }),
      ]);
    } finally {
      await rm(tempRoot, {recursive: true, force: true});
    }
  };

  // #478 AC3: Real counterexamples (malformed side: "advisory" worker_done & silent worker exit without worker_done)
  // break awaiting-review via bounded 1x deterministic retry and escalate to block-for-human + continuation wake on repeat.
  const runReviewResilienceIntegration = async () => {
    function makeReviewResilienceHarness(issue, {attempt0Mode, attempt1Mode}) {
      const threadId = issueTaskId(repository, issue);
      const dispatches = [];
      const mailboxes = new Map();
      const lifecycles = new Map();
      const mergeReviewOps = [];
      const reviewerSession = index => `33333333-3333-4333-8333-${String(issue * 10 + index).padStart(12, '0')}`;

      const buildConclusion = (record, findings = []) => ({
        delegationId: record.operationId,
        sessionId: record.assignee.sessionId,
        sha: target.sha,
        checks: [{criterion: 'AC3', result: 'checked', evidence: 'fixed commit'}],
        findings,
        dismissed: [],
      });

      const makeBadSideFinding = () => ({
        path: 'src/domain/issue-review.mjs',
        line: 112,
        side: 'advisory',
        severity: 'advisory',
        trigger: 'Reviewer confused severity and side',
        impact: 'Malformed worker_done previously stalled awaiting-review',
        evidence: 'src/domain/issue-review.mjs:112',
        counterevidence: 'Verified schema',
      });

      const runFakeOrcaForDelegation = record => async (_program, args) => {
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          const messages = mailboxes.get(record.operationId) ?? [];
          return JSON.stringify({ok: true, result: {messages, count: messages.length}});
        }
        if (args[0] === 'orchestration' && args[1] === 'worker-show') {
          const state = lifecycles.get(record.assignee.dispatchId);
          return JSON.stringify({ok: true, result: state});
        }
        throw new Error('Unexpected fake Orca call: ' + args.join(' '));
      };

      const evaluateReviewOp = async (context, operationId) => {
        const record = store.issueDelegations(threadId).find(item => item.operationId === operationId);
        assert.ok(record, 'delegation must be persisted before candidate-review/merge-review');
        const thread = store.communicationThread(threadId);
        let conclusion;
        const alerts = [];
        const fakeRun = runFakeOrcaForDelegation(record);
        const receipt = await collectIssueWorkerMail(store, thread, {}, (_delegation, observed) => {
          conclusion ??= observed;
          return {duplicate: false};
        }, {
          run: fakeRun,
          operationId,
          recordAlert: (_delegation, alert) => {
            alerts.push(alert);
            return {duplicate: false};
          },
        });
        if (conclusion) {
          return {...evidence(context, 'pass'), receipt: {kind: 'review', delegationId: operationId, sha: target.sha}};
        }
        const lifecycle = await inspectOrcaWorkerLifecycle(record.assignee.dispatchId, undefined, fakeRun);
        const anomaly = classifyDeliveryReviewFailure({
          delegationId: operationId,
          sha: target.sha,
          rejected: receipt.rejected,
          alerts,
          lifecycle,
        });
        if (anomaly) {
          return {...evidence(context, 'block-for-human'), reason: anomaly.reason, receipt: anomaly.receipt};
        }
        return {...evidence(context, 'wait'), reason: 'review-pending'};
      };

      return {
        dispatches,
        mergeReviewOps,
        effects: {
          'review-dispatch': {
            async dispatch(key, context) {
              const attempt = context.reviewRecovery?.attempt ?? 0;
              const mode = attempt === 0 ? attempt0Mode : attempt1Mode;
              const operationId = `del-478-${issue}-attempt-${attempt}`;
              const sessionId = reviewerSession(attempt);
              const runNative = `run_review_${issue}_${attempt}`;
              const taskNative = `task_review_${issue}_${attempt}`;
              const dispatchNative = `ctx_review_${issue}_${attempt}`;
              const sender = {
                handle: `orca_session_id:${sessionId}`,
                paneKey: `structured-agent-session-${sessionId}:pane-${attempt}`,
              };
              const thread = store.communicationThread(threadId);
              const record = {
                threadId,
                repository,
                issue,
                operationId,
                deliveryReview: true,
                reviewRequired: true,
                deliveryGateKey: key,
                status: 'assigned',
                owner: {mainSessionId: thread.sessionId, runId: context.instanceId},
                target: {id: `repo::review-${issue}-${attempt}`},
                scope: {
                  kind: 'review',
                  baseSha: target.sha,
                  review: {
                    mode: 'full',
                    diffBaseSha: target.baseSha,
                    ...(context.reviewRecovery?.priorFailureSummary && {
                      retrySummary: context.reviewRecovery.priorFailureSummary,
                    }),
                  },
                },
                assignee: {runId: runNative, taskId: taskNative, dispatchId: dispatchNative, sessionId, worktreeId: `repo::review-${issue}-${attempt}`, sender},
              };
              record.brief = reviewerBrief(record, {retryNotice: context.reviewRecovery?.priorFailureSummary}).join('\n');
              store.putIssueDelegation(record);
              dispatches.push({attempt, key, operationId, brief: record.brief, recovery: context.reviewRecovery});

              if (mode === 'malformed-side') {
                mailboxes.set(operationId, [{
                  id: `msg-${issue}-malformed-${attempt}`,
                  sequence: 1,
                  run_id: runNative,
                  to_handle: 'run:' + runNative,
                  from_handle: sender.handle,
                  sender_pane_key: sender.paneKey,
                  type: 'worker_done',
                  subject: REVIEW_REPORT_SUBJECT,
                  created_at: '2026-12-15T16:10:00Z',
                  payload: JSON.stringify({taskId: taskNative, dispatchId: dispatchNative, outcome: 'succeeded'}),
                  body: JSON.stringify(buildConclusion(record, [makeBadSideFinding()])),
                }]);
                lifecycles.set(dispatchNative, {
                  dispatchId: dispatchNative, state: 'completed', stage: 'settled', liveness: 'exited', terminalState: 'released',
                });
              } else if (mode === 'silent-exit') {
                mailboxes.set(operationId, []);
                lifecycles.set(dispatchNative, {
                  dispatchId: dispatchNative, state: 'failed', stage: 'turn_failed', liveness: 'exited', terminalState: 'released',
                });
              } else if (mode === 'valid-pass') {
                mailboxes.set(operationId, [{
                  id: `msg-${issue}-valid-${attempt}`,
                  sequence: 1,
                  run_id: runNative,
                  to_handle: 'run:' + runNative,
                  from_handle: sender.handle,
                  sender_pane_key: sender.paneKey,
                  type: 'worker_done',
                  subject: REVIEW_REPORT_SUBJECT,
                  created_at: '2026-12-15T16:12:00Z',
                  payload: JSON.stringify({taskId: taskNative, dispatchId: dispatchNative, outcome: 'succeeded'}),
                  body: JSON.stringify(buildConclusion(record, [])),
                }]);
                lifecycles.set(dispatchNative, {
                  dispatchId: dispatchNative, state: 'completed', stage: 'settled', liveness: 'exited', terminalState: 'released',
                });
              }
              return applied({operationId});
            },
            reconcile: assert.fail,
          },
        },
        reads: {
          'candidate-review': context => evaluateReviewOp(context, context.stageOutcomes['review-dispatch']?.receipt?.operationId),
          'merge-review': context => {
            mergeReviewOps.push(context.review?.operationId);
            return evaluateReviewOp(context, context.review?.operationId);
          },
        },
      };
    }

    await Promise.all([
      // ①a: Malformed side: "advisory" worker_done -> auto retry 1x -> valid conclusion -> publishes and merges.
      (async () => {
        const harness = makeReviewResilienceHarness(91, {attempt0Mode: 'malformed-side', attempt1Mode: 'valid-pass'});
        const history = await runIssue(91, async ({handle, runId, threadId}) => {
          await phase(handle, 'awaiting-approval');
          await handle.executeUpdate('approve', {args: [approval]});
          const end = await handle.result();
          assert.equal(end.phase, 'merged');
          assert.equal(end.mergeSha, mergeSha);
          assert.equal(harness.dispatches.length, 2);
          assert.notEqual(harness.dispatches[0].key, harness.dispatches[1].key);
          assert.equal(harness.dispatches[1].attempt, 1);
          assert.match(harness.dispatches[1].brief, /自动补派重审提醒.*invalid-review-side.*findings\[0\]\.side/);
          assert.deepEqual(harness.mergeReviewOps, [harness.dispatches[1].operationId]);
          const intents = store.gateIntents({instanceId: runId, stage: 'pre-publish', targetSha: target.sha})
            .filter(intent => intent.gateId === 'review-dispatch');
          assert.deepEqual(intents.map(intent => intent.provider).sort(), ['review-dispatch', 'review-dispatch:retry-1']);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'review.retrying').length, 1);
        }, {effects: harness.effects, reads: harness.reads});
        await Worker.runReplayHistory({workflowBundle}, history, history.events[0].workflowExecutionStartedEventAttributes.workflowId);
      })(),

      // ①b: Malformed worker_done twice -> stops at 1 retry and transitions to block-for-human with continuation wake.
      (async () => {
        const harness = makeReviewResilienceHarness(92, {attempt0Mode: 'malformed-side', attempt1Mode: 'malformed-side'});
        const history = await runIssue(92, async ({handle, runId, threadId}) => {
          const blocked = await until('issue 92 escalates repeated malformed review to block-for-human', async () => {
            const current = await handle.query('state');
            return current.phase === 'awaiting-review' && current.verdict === 'block-for-human' && current;
          });
          assert.match(blocked.reason, /invalid-review-side/);
          assert.match(blocked.reason, /findings\[0\]\.side/);
          assert.match(blocked.reason, /msg-92-malformed-1/);
          assert.equal(harness.dispatches.length, 2);
          const {items} = await handle.query('continuationState');
          assert.equal(items.length, 1);
          assert.equal(items[0].ready, true);
          assert.match(items[0].next, /invalid-review-side/);
          consumeDeliveryTransitions(store);
          const wakes = store.pendingWakeOutbox(threadId);
          assert.equal(wakes.length, 1);
          assert.deepEqual(wakes[0].pendingItemIds, [items[0].id]);
          assert.equal(store.threadDriveSnapshot(threadId).delivery.verdict, 'block-for-human');
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'review.retrying').length, 1);
          await handle.cancel();
          await assert.rejects(handle.result());
        }, {effects: harness.effects, reads: harness.reads, terminal: 'CANCELED'});
        await Worker.runReplayHistory({workflowBundle}, history, history.events[0].workflowExecutionStartedEventAttributes.workflowId);
      })(),

      // ②a: Silent exit (liveness: exited, terminalState: released) -> auto retry 1x -> valid conclusion -> merges.
      (async () => {
        const harness = makeReviewResilienceHarness(93, {attempt0Mode: 'silent-exit', attempt1Mode: 'valid-pass'});
        const history = await runIssue(93, async ({handle, runId, threadId}) => {
          await phase(handle, 'awaiting-approval');
          await handle.executeUpdate('approve', {args: [approval]});
          const end = await handle.result();
          assert.equal(end.phase, 'merged');
          assert.equal(end.mergeSha, mergeSha);
          assert.equal(harness.dispatches.length, 2);
          assert.notEqual(harness.dispatches[0].key, harness.dispatches[1].key);
          assert.match(harness.dispatches[1].brief, /自动补派重审提醒.*review-worker-exited.*liveness=exited/);
          assert.deepEqual(harness.mergeReviewOps, [harness.dispatches[1].operationId]);
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'review.retrying').length, 1);
        }, {effects: harness.effects, reads: harness.reads});
        await Worker.runReplayHistory({workflowBundle}, history, history.events[0].workflowExecutionStartedEventAttributes.workflowId);
      })(),

      // ②b: Silent exit twice -> stops at 1 retry and transitions to block-for-human with workerState + continuation wake.
      (async () => {
        const harness = makeReviewResilienceHarness(94, {attempt0Mode: 'silent-exit', attempt1Mode: 'silent-exit'});
        const history = await runIssue(94, async ({handle, runId, threadId}) => {
          const blocked = await until('issue 94 escalates repeated exited reviewer to block-for-human', async () => {
            const current = await handle.query('state');
            return current.phase === 'awaiting-review' && current.verdict === 'block-for-human' && current;
          });
          assert.match(blocked.reason, /review-worker-exited/);
          assert.match(blocked.reason, /liveness=exited/);
          assert.match(blocked.reason, /terminalState=released/);
          assert.equal(harness.dispatches.length, 2);
          const {items} = await handle.query('continuationState');
          assert.equal(items.length, 1);
          assert.equal(items[0].ready, true);
          assert.match(items[0].next, /review-worker-exited/);
          consumeDeliveryTransitions(store);
          const wakes = store.pendingWakeOutbox(threadId);
          assert.equal(wakes.length, 1);
          assert.deepEqual(wakes[0].pendingItemIds, [items[0].id]);
          assert.equal(store.threadDriveSnapshot(threadId).delivery.verdict, 'block-for-human');
          assert.equal(store.transitionEvents(threadId, runId).filter(row => row.kind === 'review.retrying').length, 1);
          await handle.cancel();
          await assert.rejects(handle.result());
        }, {effects: harness.effects, reads: harness.reads, terminal: 'CANCELED'});
        await Worker.runReplayHistory({workflowBundle}, history, history.events[0].workflowExecutionStartedEventAttributes.workflowId);
      })(),
    ]);
  };

  const approvalResults = await Promise.allSettled([
    runMergeApprovalIntegration(),
    runReviewRiskIntegration(),
    runPreCreateWorkspaceRecoveryIntegration(),
  ]);
  const approvalFailed = approvalResults.find(result => result.status === 'rejected');
  if (approvalFailed) throw approvalFailed.reason;

  await runReviewResilienceIntegration();

  console.log('deliveryCoreV2 #328+: 48 scenarios passed (report recovery, publication binding, ordered gates, merge receipts, reconciliation timers, feedback drift escape, review circuit breaker, risk acceptance, legacy v3 cold-start, TD-02 compaction/backoff/history-budget/slice-repair/T1+T2 timing convergence, #420 4330 merge-approval, #421 4330 review-risk-acceptance, #447 pre-create workspace recovery/restart/refusal/replay & #478 review malformed/exited auto-retry + block-for-human wake)');
}
