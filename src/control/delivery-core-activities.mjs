import { ApplicationFailure, Context } from '@temporalio/activity';
import { evaluateGateAdmission, normalizeGateOutcome } from '../domain/delivery-core.mjs';
import { dispatchOnce, effectBinding, ensureIntent, gateIntentOutcome, matchesProvider, readGate,
  reconcileByOriginalKey, watchSeparatedGate } from './separated-gate-executor.mjs';
import { openProjectStore } from './project-store.mjs';

export function deliveryCoreActivities({filename, workflowId, threadId, repository, runId, manifest, providers}) {
  const pinKey = ({id, implementationVersion, paramsDigest}) => JSON.stringify([id, implementationVersion, paramsDigest]);
  const implementations = new Map(providers.map(provider => [pinKey(provider), provider]));

  function checkRun() {
    const owner = Context.current().info.workflowExecution;
    if (owner.workflowId !== workflowId || owner.runId !== runId) {
      throw ApplicationFailure.nonRetryable('Activity 与交付 Workflow 原 Run 不符', 'DeliveryRunMismatch');
    }
  }

  function withStore(action) {
    const store = openProjectStore(filename);
    try { return action(store); }
    finally { store.close(); }
  }

  // Only the original Run can call these adapters using the manifest it started with.
  function providerFor(context, kind) {
    checkRun();
    const pin = manifest.entries.find(entry => entry.id === context.gate.id);
    const provider = pin && implementations.get(pinKey(pin));
    const admission = evaluateGateAdmission(manifest, context.target, context.manifestDigest);
    if (context.instanceId !== runId || context.target.repository !== repository || admission.verdict !== 'pass' ||
        !pin || !Object.keys(pin).every(key => context.gate[key] === pin[key]) || pin.timing !== context.stage ||
        pin.kind !== kind || !matchesProvider(pin, provider)) {
      throw ApplicationFailure.nonRetryable('门禁实现或目标与原清单不符', 'DeliveryGateBindingMismatch');
    }
    return provider;
  }

  function validateGateStage(context) {
    checkRun();
    const effectProviders = new Set();
    for (const gate of manifest.entries.filter(gate => gate.timing === context.stage)) {
      const provider = providerFor({...context, gate}, gate.kind);
      if (gate.kind === 'side-effect') {
        if (effectProviders.has(provider.provider)) {
          throw ApplicationFailure.nonRetryable('同阶段副作用门禁重复使用 provider', 'DeliveryGateBindingMismatch');
        }
        effectProviders.add(provider.provider);
      }
    }
  }

  function continuationEvidence(store, sessionId, claim, sequence) {
    const thread = store.communicationThread(threadId);
    const event = store.communicationEvent(threadId, sequence);
    if (thread?.repository !== repository.toLowerCase() || thread.sessionId !== sessionId || thread.continuation?.intakeRunId !== runId ||
        event?.sequence !== sequence || event.threadId !== threadId || event.actor?.role !== 'agent' || event.actor.session !== sessionId ||
        event.operationKey !== claim.operationKey || !['message.recorded', 'draft.submitted'].includes(event.type)) return null;
    if (claim.answerSequence && ((event.message ?? event.draft)?.replyTo !== claim.answerSequence ||
        thread.readSequence < claim.answerSequence)) return null;
    return {sequence, eventId: event.eventId, at: event.at, operationKey: event.operationKey, sessionId};
  }

  function acknowledgeFinish(store, {updateId, commandKey, response}) {
    store.finishContinuationCommand({threadId, runId, action: 'finish', operationKey: commandKey}, updateId, 'applied', response);
  }

  return {
    validateGateStage,
    async evaluateGate(context) {
      const provider = providerFor(context, 'readonly');
      return normalizeGateOutcome(context.gate, await readGate(provider, 'evaluate', context), context.target, Date.now());
    },
    async watchGate(context, prior) {
      const provider = providerFor(context, 'readonly');
      const activity = Context.current();
      activity.heartbeat();
      const pulse = setInterval(() => activity.heartbeat(), 1000);
      try {
        return await watchSeparatedGate({...context, prior, cancellationSignal: activity.cancellationSignal}, provider);
      } finally { clearInterval(pulse); }
    },
    ensureGateIntent(context) {
      const provider = providerFor(context, 'side-effect');
      return withStore(store => gateIntentOutcome(ensureIntent(store, effectBinding(context, provider), {retryReadUnavailable: true})));
    },
    async dispatchGateOnce(context, operationKey) {
      const provider = providerFor(context, 'side-effect');
      const store = openProjectStore(filename);
      try { return await dispatchOnce(store, operationKey, provider, context); }
      finally { store.close(); }
    },
    async reconcileGateByOriginalKey(context, operationKey) {
      const provider = providerFor(context, 'side-effect');
      const store = openProjectStore(filename);
      try { return await reconcileByOriginalKey(store, operationKey, provider, context); }
      finally { store.close(); }
    },
    publishTransitionEvent(event, journal) {
      checkRun();
      if (event.stream !== threadId || event.epoch !== runId) {
        throw ApplicationFailure.nonRetryable('跃迁事件与原流或 Run 不符', 'DeliveryTransitionBindingMismatch');
      }
      try {
        return withStore(store => {
          const envelope = {...event, workflowId, runId, threadId, repository, engineVersion: 'v2'};
          if (!journal) return store.appendTransitionEvent(envelope);
          return store.transaction(() => {
            const receipt = store.appendTransitionEvent(envelope);
            acknowledgeFinish(store, journal);
            return receipt;
          });
        });
      } catch (error) {
        if (error.status === 409) throw ApplicationFailure.nonRetryable(error.message, 'DeliveryTransitionConflict');
        throw error;
      }
    },
    acknowledgeContinuationFinish(journal) {
      checkRun();
      withStore(store => acknowledgeFinish(store, journal));
    },
    readContinuationResult(sessionId, claim, sequence) {
      checkRun();
      return withStore(store => continuationEvidence(store, sessionId, claim, sequence));
    },
    sealContinuationFinishes(sessionId, items) {
      checkRun();
      const claims = new Map(items.map(item => [item.id, item.claim]));
      return withStore(store => store.sealContinuationFinishes(threadId, runId, command => {
        const claim = claims.get(command.id);
        if (!claim || command.sessionId !== sessionId || command.operationKey !== claim.operationKey ||
            !Number.isSafeInteger(command.sequence) || command.sequence < 1 ||
            !['completed', 'blocked'].includes(command.outcome)) return null;
        return continuationEvidence(store, sessionId, claim, command.sequence);
      }));
    },
  };
}
