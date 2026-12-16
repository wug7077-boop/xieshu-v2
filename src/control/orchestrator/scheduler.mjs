import { randomUUID } from 'node:crypto';
import {
  TERMINAL_RUN_STATUSES,
  validateFlowDefinition,
} from '../../platform/contracts/orchestration.mjs';
import {
  computeRetryDelayMs,
  evaluateJoin,
  planCompensation,
  readySteps,
} from '../../domain/orchestrator-kernel.mjs';

/** Simple async semaphore limiting concurrency per external resource pool. */
function createPool(limit) {
  let active = 0;
  const queue = [];
  return async function withSlot(task) {
    if (active >= limit) {
      await new Promise(resolve => queue.push(resolve));
    }
    active++;
    try {
      return await task();
    } finally {
      active--;
      const next = queue.shift();
      if (next) next();
    }
  };
}

/**
 * Unified async concurrent micro-orchestrator scheduler running inside xieshu-daemon.
 * - Single-writer short SQLite transactions (no multi-process lock contention).
 * - External I/O runs asynchronously inside bounded resource pools, isolated per run.
 * - Crash-safe recovery on boot: resets interrupted `running` steps back to `pending`
 *   while preserving `pendingOpKey`, and reconciles orphaned resource_lock / children_join waits.
 */
export function createOrchestrator({
  store,
  adapters = {},
  flows = [],
  now = () => Date.now(),
  pollIntervalMs = 2_000,
  maxConcurrentRuns = 16,
  maxConcurrentAgents = 4,
  poolLimits = { github: 8, orca: 5, deploy: 2 },
  onError = error => console.error('[xieshu-orchestrator]', error?.message ?? error),
  onNotify = null,
} = {}) {
  const registry = new Map();
  for (const flow of flows) registerFlow(flow);

  const pools = new Map(Object.entries(poolLimits).map(([name, limit]) => [name, createPool(limit)]));
  const inFlight = new Map(); // runId -> { controller, promise }
  let timer = null;
  let running = false;
  let ticking = false;
  let pendingNudge = false;

  function registerFlow(flow) {
    validateFlowDefinition(flow);
    registry.set(flow.type, flow);
  }

  function getFlow(flowType) {
    const flow = registry.get(flowType);
    if (!flow) throw Object.assign(new Error(`未注册的编排类型：${flowType}`), { status: 400, code: 'unknown-flow-type' });
    return flow;
  }

  function withPool(name, fn) {
    const pool = pools.get(name);
    return pool ? pool(fn) : fn();
  }

  function stopLiveSessionsBestEffort(sessions) {
    if (!adapters.orca?.stopSession || !Array.isArray(sessions) || sessions.length === 0) return;
    for (const session of sessions) {
      Promise.resolve(adapters.orca.stopSession(session)).catch(() => {});
    }
  }

  /**
   * Evaluate open `children_join` waits for `parentRunId` inside the current transaction.
   * Returns any non-terminal sibling child run IDs that should be cascade-cancelled due to
   * early join settlement (`any` / `failFast`).
   */
  function evaluateParentJoinsInTx(parentRunId) {
    const parent = store.getRun(parentRunId);
    if (!parent || TERMINAL_RUN_STATUSES.has(parent.status)) return [];
    const openJoins = store.listOpenWaits({ runId: parentRunId, kind: 'children_join' });
    const siblingsToCancel = [];
    for (const wait of openJoins) {
      const childIds = Array.isArray(wait.binding?.childRunIds) ? wait.binding.childRunIds : [];
      const children = childIds.map(id => store.getRun(id)).filter(Boolean);
      const outcome = evaluateJoin(wait.binding?.policy ?? 'all', children, { failFast: wait.binding?.failFast ?? true });
      if (!outcome.settled) continue;
      store.resolveWait(wait.waitId, outcome, 'kernel');
      for (const child of children) {
        if (!TERMINAL_RUN_STATUSES.has(child.status)) siblingsToCancel.push(child.runId);
      }
    }
    return siblingsToCancel;
  }

  function cancelEarlySettledSiblings(siblingIds) {
    for (const siblingId of siblingIds) {
      const sibling = store.getRun(siblingId);
      if (sibling && !TERMINAL_RUN_STATUSES.has(sibling.status)) {
        cancelRun(siblingId, { actor: 'kernel', reason: 'parent-join-settled-early' });
      }
    }
  }

  /** On daemon boot, recover interrupted steps and reconcile orphaned lock/join waits. */
  function recoverInterruptedRuns() {
    const active = store.listRuns({ status: ['running', 'queued', 'waiting', 'cancelling'], limit: 500 });
    for (const run of active) {
      if (run.status === 'cancelling') {
        cancelRun(run.runId, { actor: 'kernel', reason: 'recovered-cancel' });
        continue;
      }
      const steps = store.getSteps(run.runId);
      let recovered = false;
      for (const step of steps) {
        if (step.status !== 'running') continue;
        store.upsertStep({ ...step, status: 'pending', nextRetryAt: 0 });
        recovered = true;
      }
      if (recovered) {
        store.updateRun(run.runId, { status: 'running', nextTickAt: 0 });
        store.appendEvent({
          runId: run.runId, rootRunId: run.rootRunId, eventType: 'run.recovered',
          summary: '守护进程重启后恢复中断步骤（保留原幂等键对账）',
        });
      }
    }

    // Reconcile orphaned `resource_lock` waits whose lock is already free or owned by this run.
    for (const wait of store.listOpenWaits({ kind: 'resource_lock' })) {
      const resourceKey = wait.binding?.resourceKey;
      const holder = resourceKey ? store.getLock(resourceKey) : null;
      if (!holder || holder.ownerRunId === wait.runId) {
        store.resolveWait(wait.waitId, { resourceKey, released: true, recovered: true }, 'kernel');
      }
    }

    // Reconcile open `children_join` waits in case a child terminated right before crash.
    const parentIds = new Set(store.listOpenWaits({ kind: 'children_join' }).map(w => w.runId));
    for (const parentRunId of parentIds) {
      const siblings = store.transaction(() => evaluateParentJoinsInTx(parentRunId));
      cancelEarlySettledSiblings(siblings);
    }
  }

  function startRun({
    runId = randomUUID(),
    flowType,
    repository,
    externalRef = null,
    threadId = null,
    parentRunId = null,
    configSnapshot = {},
    input = {},
    priority = 0,
  }) {
    const flow = getFlow(flowType);
    const plan = flow.initialPlan(input, configSnapshot);
    const run = store.transaction(() => {
      const created = store.createRun({
        runId,
        parentRunId,
        flowType: flow.type,
        flowVersion: flow.version,
        repository,
        externalRef,
        threadId,
        priority,
        configSnapshot,
        context: plan.context ?? {},
        steps: plan.steps ?? [],
        status: 'queued',
        nextTickAt: 0,
      });
      if (Array.isArray(plan.artifacts)) {
        for (const art of plan.artifacts) {
          store.appendArtifact({ ...art, runId: created.runId, rootRunId: created.rootRunId });
        }
      }
      return created;
    });
    nudge();
    return run;
  }

  function resolveWait(waitId, resolution, resolvedBy = 'human') {
    const result = store.resolveWait(waitId, resolution, resolvedBy);
    nudge();
    return result;
  }

  function cancelRun(runId, opts = {}) {
    const { result, liveSessions, siblingsToCancel } = store.transaction(() => {
      const target = store.getRun(runId);
      const family = target ? store.listRuns({ rootRunId: target.rootRunId, limit: 1000 }) : [];
      const sessionsBefore = family.flatMap(r => store.listAgentSessions(r.runId))
        .filter(s => !['released', 'stopped'].includes(s.status));
      const cancelResult = store.cancelRunTree(runId, opts);
      const cancelledSet = new Set(cancelResult.cancelledRunIds);
      const cancelledSessions = sessionsBefore.filter(s => cancelledSet.has(s.runId));
      const siblings = target?.parentRunId ? evaluateParentJoinsInTx(target.parentRunId) : [];
      return { result: cancelResult, liveSessions: cancelledSessions, siblingsToCancel: siblings };
    });
    for (const cancelledId of result.cancelledRunIds) {
      inFlight.get(cancelledId)?.controller.abort(new Error(opts.reason ?? 'cancelled'));
    }
    stopLiveSessionsBestEffort(liveSessions);
    cancelEarlySettledSiblings(siblingsToCancel);
    nudge();
    return result;
  }

  function finalizeRun(run, status, { error = null, summary } = {}) {
    const { updated, liveSessions, siblingsToCancel } = store.transaction(() => {
      store.cancelOpenWaits(run.runId);
      const activeSessions = store.listAgentSessions(run.runId)
        .filter(session => !['released', 'stopped'].includes(session.status));
      for (const session of activeSessions) {
        store.upsertAgentSession({ ...session, status: 'released' });
      }
      store.releaseLocksByRun(run.runId);
      const next = store.updateRun(run.runId, { status, error, nextTickAt: null });
      store.appendEvent({
        runId: run.runId, rootRunId: run.rootRunId,
        eventType: status === 'completed' ? 'run.completed' : 'run.failed',
        summary: summary ?? (status === 'completed' ? '流程已完成' : `流程失败：${error?.message ?? error?.reason ?? 'unknown'}`),
        data: { status, ...(error && { error }) },
      });
      const siblings = next.parentRunId ? evaluateParentJoinsInTx(next.parentRunId) : [];
      return { updated: next, liveSessions: activeSessions, siblingsToCancel: siblings };
    });
    stopLiveSessionsBestEffort(liveSessions);
    cancelEarlySettledSiblings(siblingsToCancel);
    onNotify?.({ type: 'run.terminal', run: updated });
    return updated;
  }

  /** Apply pure transition directives returned by a Flow's `onTransition()`. */
  function applyDirectives(run, directives = {}) {
    const notifications = [];
    let siblingsToCancel = [];
    const finalRun = store.transaction(() => {
      let current = run;
      if (directives.setContext) {
        current = store.updateRun(current.runId, {
          context: { ...current.context, ...directives.setContext },
        });
      }
      if (Array.isArray(directives.recordArtifacts)) {
        for (const art of directives.recordArtifacts) {
          store.appendArtifact({ ...art, runId: current.runId, rootRunId: current.rootRunId });
        }
      }
      if (Array.isArray(directives.cancelWaits) && directives.cancelWaits.length > 0) {
        store.cancelOpenWaits(current.runId, directives.cancelWaits);
      }
      if (Array.isArray(directives.releaseLocks)) {
        for (const key of directives.releaseLocks) {
          store.releaseLock(key, current.runId);
        }
      }
      if (Array.isArray(directives.addSteps)) {
        for (const step of directives.addSteps) {
          store.upsertStep({ ...step, runId: current.runId });
        }
      }
      if (directives.forkChildren) {
        const { stepId, children, policy = 'all', failFast = true } = directives.forkChildren;
        const childRunIds = [];
        for (const spec of children) {
          const child = startRun({
            flowType: spec.flowType,
            repository: spec.repository ?? current.repository,
            externalRef: spec.externalRef ?? null,
            threadId: spec.threadId ?? current.threadId,
            parentRunId: current.runId,
            configSnapshot: spec.configSnapshot ?? current.configSnapshot,
            input: spec.input ?? {},
            priority: spec.priority ?? current.priority,
          });
          childRunIds.push(child.runId);
        }
        store.openWait({
          runId: current.runId, stepId, kind: 'children_join',
          binding: { childRunIds, policy, failFast },
        });
        current = store.updateRun(current.runId, { status: 'waiting', currentStep: stepId, nextTickAt: null });
        // Immediately evaluate in case 0 children were forked.
        siblingsToCancel = evaluateParentJoinsInTx(current.runId);
      }
      if (directives.openWait) {
        const wait = store.openWait({ ...directives.openWait, runId: current.runId });
        current = store.updateRun(current.runId, {
          status: 'waiting',
          currentStep: directives.openWait.stepId ?? current.currentStep,
          nextTickAt: directives.openWait.expiresAt ?? null,
        });
        notifications.push({ type: 'wait.opened', run: current, wait });
      }
      if (directives.triggerCompensate) {
        const steps = store.getSteps(current.runId);
        const plan = planCompensation(steps, directives.triggerCompensate.failedStepId ?? null);
        // Resolving a Wait can unlock forward steps in this same transaction.
        // Once compensation starts, only the rollback chain may run.
        for (const step of steps) {
          if (step.kind !== 'compensate' && step.status === 'pending') {
            store.upsertStep({ ...step, status: 'skipped', nextRetryAt: null, finishedAt: new Date(now()).toISOString() });
          }
        }
        let prevId = null;
        for (const entry of plan) {
          const existing = store.getStep(current.runId, entry.compensateStepId);
          store.upsertStep({
            runId: current.runId,
            stepId: entry.compensateStepId,
            label: existing?.label ?? `回滚补偿 ${entry.forStepId}`,
            stageGroup: 'compensate',
            kind: 'compensate',
            dependsOn: prevId ? [prevId] : [],
            status: 'pending',
          });
          prevId = entry.compensateStepId;
        }
        current = store.updateRun(current.runId, { status: 'running', nextTickAt: 0 });
      }
      if (directives.escalateToParent) {
        const payload = directives.escalateToParent;
        store.appendEvent({
          runId: current.runId, rootRunId: current.rootRunId,
          eventType: 'run.escalated',
          summary: payload.summary ?? '任务触发异常上报',
          data: payload,
        });
        if (current.parentRunId) {
          const parent = store.getRun(current.parentRunId);
          if (parent && !TERMINAL_RUN_STATUSES.has(parent.status)) {
            store.appendEvent({
              runId: parent.runId, rootRunId: parent.rootRunId,
              eventType: 'child.escalated',
              summary: `子任务 ${current.runId} 上报阻塞：${payload.reason ?? payload.summary ?? ''}`,
              data: { childRunId: current.runId, ...payload },
            });
            store.updateRun(parent.runId, { nextTickAt: 0 });
          }
        }
        notifications.push({ type: 'run.escalated', run: current, payload });
      }
      if (directives.completeRun) {
        return finalizeRun(current, 'completed', directives.completeRun);
      }
      if (directives.failRun) {
        return finalizeRun(current, 'failed', { error: directives.failRun });
      }
      if (directives.scheduleTickAt !== undefined) {
        current = store.updateRun(current.runId, {
          status: directives.status ?? current.status,
          nextTickAt: directives.scheduleTickAt,
        });
      }
      return current;
    });

    cancelEarlySettledSiblings(siblingsToCancel);
    for (const notice of notifications) onNotify?.(notice);
    return finalRun;
  }

  function releaseTerminalResidue(runId) {
    const liveSessions = store.transaction(() => {
      const current = store.getRun(runId);
      if (!current || !TERMINAL_RUN_STATUSES.has(current.status)) return [];
      const active = store.listAgentSessions(runId).filter(s => !['released', 'stopped'].includes(s.status));
      for (const s of active) store.upsertAgentSession({ ...s, status: 'released' });
      store.releaseLocksByRun(runId);
      return active;
    });
    stopLiveSessionsBestEffort(liveSessions);
  }

  // A flow may replace failure with an explicit recovery (e.g. a deployment rollback).
  // Returning {} or recording diagnostics alone must not leave a failed DAG running.
  function onFailure(directives, error) {
    if (directives?.triggerCompensate || directives?.openWait || directives?.addSteps?.length ||
        directives?.forkChildren || directives?.completeRun || directives?.failRun || directives?.scheduleTickAt != null) {
      return directives;
    }
    return { ...directives, failRun: error ?? { message: 'step-failed' } };
  }

  function processRun(runId) {
    const controller = new AbortController();
    const promise = Promise.resolve().then(async () => {
      try {
        let run = store.getRun(runId);
        if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return;
        const flow = getFlow(run.flowType);

        // 1. Check if any previously open waits have been resolved and hand them to onTransition.
        const allSteps = store.getSteps(runId);
        const openWaits = store.listOpenWaits({ runId });
        const waitingSteps = allSteps.filter(s => s.status === 'waiting');
        for (const step of waitingSteps) {
          const stillOpen = openWaits.some(w => w.stepId === step.stepId);
          if (stillOpen) continue;
          const resolvedWait = store.latestResolvedWait(runId, step.stepId);
          if (!resolvedWait) continue;
          run = store.transaction(() => {
            store.upsertStep({
              ...step, status: 'completed', output: resolvedWait.resolution,
              finishedAt: new Date(now()).toISOString(),
            });
            const directives = flow.onTransition(
              store.getRun(runId),
              store.getSteps(runId),
              store.listArtifacts(run.rootRunId),
              { type: 'wait.resolved', stepId: step.stepId, wait: resolvedWait },
            );
            return applyDirectives(store.getRun(runId), directives ?? {});
          });
          if (TERMINAL_RUN_STATUSES.has(run.status)) return;
        }

        // 2. If still waiting on an open wait, check expiration or park until resolved.
        const remainingWaits = store.listOpenWaits({ runId });
        if (remainingWaits.length > 0) {
          const expired = remainingWaits.find(w => w.expiresAt != null && now() >= w.expiresAt);
          if (!expired) {
            const nextExpiry = remainingWaits
              .map(w => w.expiresAt)
              .filter(v => v != null)
              .sort((a, b) => a - b)[0] ?? null;
            store.updateRun(runId, { status: 'waiting', nextTickAt: nextExpiry });
            return;
          }
          run = store.transaction(() => {
            const expiredWait = store.expireWait(expired.waitId, now());
            if (!expiredWait) return store.getRun(runId);
            const waitStep = store.getStep(runId, expired.stepId);
            if (waitStep && waitStep.status === 'waiting') {
              store.upsertStep({
                ...waitStep,
                status: 'failed',
                error: { code: 'wait-expired', message: `等待 ${expired.kind} 已超时` },
                finishedAt: new Date(now()).toISOString(),
              });
            }
            const directives = flow.onTransition(
              store.getRun(runId),
              store.getSteps(runId),
              store.listArtifacts(run.rootRunId),
              { type: 'wait.expired', stepId: expired.stepId, wait: expiredWait },
            );
            return applyDirectives(store.getRun(runId), directives ?? {});
          });
          if (!run || TERMINAL_RUN_STATUSES.has(run.status)) return;
        }

        // 3. Pick next ready DAG step(s) and execute.
        const steps = store.getSteps(runId);
        const runnable = readySteps(steps, now());
        if (runnable.length === 0) {
          const nextRetry = steps
            .filter(s => s.status === 'pending' && s.nextRetryAt != null)
            .map(s => s.nextRetryAt)
            .sort((a, b) => a - b)[0] ?? null;
          if (nextRetry != null) {
            store.updateRun(runId, { status: 'waiting', nextTickAt: nextRetry });
            return;
          }
          const directives = flow.onTransition(
            store.getRun(runId),
            steps,
            store.listArtifacts(run.rootRunId),
            { type: 'idle' },
          );
          const failed = steps.find(s => s.status === 'failed');
          if (failed || directives) applyDirectives(store.getRun(runId), failed ? onFailure(directives, failed.error) : directives);
          return;
        }

        const step = runnable[0];
        // Enforce global maxConcurrentAgents slot for `agent` steps without blocking non-agent steps.
        if (step.kind === 'agent' && store.countActiveAgentSessions() >= maxConcurrentAgents) {
          const existingSession = store.listAgentSessions(runId).some(s => ['spawning', 'active'].includes(s.status));
          if (!existingSession) {
            store.updateRun(runId, { status: 'queued', nextTickAt: now() + 2_000 });
            return;
          }
        }

        const startedAt = new Date(now()).toISOString();
        const attempt = step.attempt + 1;
        const marked = store.upsertStep({
          ...step, status: 'running', attempt, startedAt: step.startedAt ?? startedAt, nextRetryAt: null,
        });
        run = store.updateRun(runId, { status: 'running', currentStep: step.stepId, nextTickAt: null });

        let result;
        try {
          result = await flow.executeStep(marked, run, {
            ...adapters,
            store,
            withPool,
            now,
          }, controller.signal);
        } catch (error) {
          result = {
            status: error?.retryable === false ? 'failed' : 'retry',
            error: { message: error?.message ?? String(error), code: error?.code },
          };
        }

        if (controller.signal.aborted) {
          releaseTerminalResidue(runId);
          return;
        }
        const freshRun = store.getRun(runId);
        if (!freshRun || TERMINAL_RUN_STATUSES.has(freshRun.status)) {
          releaseTerminalResidue(runId);
          return;
        }
        const latestStep = store.getStep(runId, step.stepId) ?? marked;

        if (result?.status === 'lock-wait') {
          const alreadyFree = store.transaction(() => {
            const holder = store.getLock(result.resourceKey);
            if (!holder || holder.ownerRunId === runId) {
              store.upsertStep({ ...latestStep, status: 'pending', attempt: step.attempt, nextRetryAt: 0 });
              store.updateRun(runId, { status: 'running', currentStep: step.stepId, nextTickAt: 0 });
              return true;
            }
            store.upsertStep({ ...latestStep, status: 'pending', attempt: step.attempt });
            store.openWait({
              runId, stepId: step.stepId, kind: 'resource_lock',
              binding: { resourceKey: result.resourceKey, holderRunId: holder.ownerRunId },
            });
            store.updateRun(runId, { status: 'waiting', currentStep: step.stepId, nextTickAt: null });
            return false;
          });
          if (alreadyFree) nudge();
          return;
        }

        if (result?.status === 'wait') {
          const stepPatch = {
            ...latestStep,
            status: result.wait ? 'waiting' : 'pending',
            attempt: result.keepAttempt ? step.attempt : attempt,
            pendingOpKey: 'pendingOpKey' in result ? result.pendingOpKey : latestStep.pendingOpKey,
            pendingOpMeta: 'pendingOpMeta' in result ? result.pendingOpMeta : latestStep.pendingOpMeta,
            nextRetryAt: result.retryAfterMs != null ? now() + result.retryAfterMs : null,
          };
          store.transaction(() => {
            store.upsertStep(stepPatch);
            if (result.wait) {
              applyDirectives(freshRun, {
                ...(result.setContext && { setContext: result.setContext }),
                ...(result.recordArtifacts && { recordArtifacts: result.recordArtifacts }),
                openWait: { ...result.wait, stepId: step.stepId },
              });
            } else {
              if (result.setContext) store.updateRun(runId, { context: { ...freshRun.context, ...result.setContext } });
              if (result.recordArtifacts) {
                for (const art of result.recordArtifacts) {
                  store.appendArtifact({ ...art, runId, rootRunId: freshRun.rootRunId, stepId: step.stepId });
                }
              }
              store.updateRun(runId, { status: 'waiting', nextTickAt: stepPatch.nextRetryAt ?? now() + 5_000 });
            }
          });
          return;
        }

        if (result?.status === 'retry') {
          const delayMs = result.retryAfterMs ?? computeRetryDelayMs(attempt);
          const exhausted = step.maxAttempts != null && attempt >= step.maxAttempts;
          if (!exhausted) {
            store.upsertStep({
              ...latestStep,
              status: 'pending',
              pendingOpKey: 'pendingOpKey' in result ? result.pendingOpKey : latestStep.pendingOpKey,
              pendingOpMeta: 'pendingOpMeta' in result ? result.pendingOpMeta : latestStep.pendingOpMeta,
              error: result.error ?? { message: result.reason ?? 'transient-failure' },
              nextRetryAt: now() + delayMs,
            });
            store.updateRun(runId, { status: 'waiting', nextTickAt: now() + delayMs });
            return;
          }
          result = { status: 'failed', error: result.error ?? { message: 'retry-exhausted' } };
        }

        if (result?.status !== 'completed') {
          if (result?.status !== 'failed') {
            result = { status: 'failed', error: { code: 'invalid-step-result', message: '步骤未返回有效执行状态' } };
          }
          const error = result.error ?? { message: result.reason ?? 'step-failed' };
          store.transaction(() => {
            store.upsertStep({
              ...latestStep,
              status: 'failed',
              error,
              finishedAt: new Date(now()).toISOString(),
            });
            const directives = flow.onTransition(
              store.getRun(runId),
              store.getSteps(runId),
              store.listArtifacts(freshRun.rootRunId),
              { type: 'step.failed', stepId: step.stepId, error, result },
            );
            applyDirectives(store.getRun(runId), onFailure(directives, error));
          });
          return;
        }

        // status === 'completed': commit step completion + onTransition + directives atomically.
        const after = store.transaction(() => {
          store.upsertStep({
            ...latestStep,
            status: step.kind === 'compensate' ? 'compensated' : 'completed',
            output: result.output ?? null,
            error: null,
            pendingOpKey: null,
            pendingOpMeta: null,
            finishedAt: new Date(now()).toISOString(),
          });
          store.appendEvent({
            runId, rootRunId: freshRun.rootRunId, stepId: step.stepId,
            eventType: 'step.completed',
            summary: `完成步骤 ${step.label}`,
            data: { stepId: step.stepId, output: result.output ?? null },
          });
          const directives = flow.onTransition(
            store.getRun(runId),
            store.getSteps(runId),
            store.listArtifacts(freshRun.rootRunId),
            { type: 'step.completed', stepId: step.stepId, output: result.output ?? null, result },
          );
          return applyDirectives(store.getRun(runId), directives ?? {});
        });
        if (!TERMINAL_RUN_STATUSES.has(after.status) && after.status !== 'waiting') {
          store.updateRun(runId, { nextTickAt: 0 });
          nudge();
        }
      } catch (error) {
        onError(error);
      } finally {
        inFlight.delete(runId);
      }
    });

    inFlight.set(runId, { controller, promise });
    return promise;
  }

  /** Run one full scheduling pass (dispatches runnable runs concurrently up to maxConcurrentRuns). */
  async function tick() {
    if (ticking) {
      pendingNudge = true;
      return;
    }
    ticking = true;
    try {
      const capacity = Math.max(0, maxConcurrentRuns - inFlight.size);
      if (capacity === 0) return;
      const candidates = store.claimRunnableRuns(now(), capacity)
        .filter(run => !inFlight.has(run.runId));
      await Promise.all(candidates.map(run => processRun(run.runId)));
    } finally {
      ticking = false;
      if (pendingNudge && running) {
        pendingNudge = false;
        queueMicrotask(() => { tick().catch(onError); });
      }
    }
  }

  function nudge() {
    if (!running) return;
    if (ticking) {
      pendingNudge = true;
      return;
    }
    queueMicrotask(() => { tick().catch(onError); });
  }

  function start() {
    if (running) return;
    running = true;
    recoverInterruptedRuns();
    timer = setInterval(() => { tick().catch(onError); }, pollIntervalMs);
    timer.unref?.();
    nudge();
  }

  async function stop() {
    running = false;
    if (timer) { clearInterval(timer); timer = null; }
    const entries = [...inFlight.values()];
    for (const entry of entries) entry.controller.abort(new Error('daemon-stopping'));
    await Promise.allSettled(entries.map(entry => entry.promise));
  }

  return {
    registerFlow,
    getFlow,
    listFlows: () => [...registry.values()].map(f => ({ type: f.type, version: f.version })),
    startRun,
    resolveWait,
    cancelRun,
    recoverInterruptedRuns,
    tick,
    nudge,
    start,
    stop,
    stats: () => ({
      running,
      inFlightRuns: inFlight.size,
      maxConcurrentRuns,
      maxConcurrentAgents,
      activeAgents: store.countActiveAgentSessions(),
      activeLocks: store.listLocks().length,
    }),
  };
}
