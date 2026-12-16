import { randomUUID } from 'node:crypto';
import {
  TERMINAL_RUN_STATUSES,
  childrenWithinRepository,
  validateFlowDefinition,
} from '../../platform/contracts/orchestration.mjs';
import {
  computeRetryDelayMs,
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
  const reservations = new Set();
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

  /**
   * Evaluate open `children_join` waits for `parentRunId` inside the current transaction.
   * Returns any non-terminal sibling child run IDs that should be cascade-cancelled due to
   * early join settlement (`any` / `failFast`).
   */
  function evaluateParentJoinsInTx(parentRunId) {
    const parent = store.getRun(parentRunId);
    if (!parent || parent.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(parent.status)) return [];
    const openJoins = store.listOpenWaits({ runId: parentRunId, kind: 'children_join' });
    return openJoins.flatMap(wait => store.reconcileKernelWait(wait.waitId));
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
        store.updateRun(run.runId, { nextTickAt: 0 });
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
      store.reconcileKernelWait(wait.waitId);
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
    if (flowType === 'parent-multi-agent' && Array.isArray(input.children) &&
        !childrenWithinRepository(repository, input.children)) {
      throw Object.assign(new Error('子任务超出父任务仓库范围'), { status: 403, code: 'scope-denied' });
    }
    const plan = flow.initialPlan(input, configSnapshot, parentRunId ? store.getRun(parentRunId) : null);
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
    const { result, siblingsToCancel } = store.transaction(() => {
      const target = store.getRun(runId);
      const result = store.cancelRunTree(runId, { ...opts, inFlight });
      const siblingsToCancel = target?.parentRunId ? evaluateParentJoinsInTx(target.parentRunId) : [];
      return { result, siblingsToCancel };
    });
    for (const id of result.cancellingRunIds) {
      inFlight.get(id)?.controller.abort(new Error(opts.reason ?? 'cancelled'));
    }
    cancelEarlySettledSiblings(siblingsToCancel);
    nudge();
    return result;
  }

  function finalizeRun(run, status, { error = null, summary } = {}) {
    const { updated, siblingsToCancel } = store.transaction(() => {
      store.cancelOpenWaits(run.runId);
      if (store.pendingSessionLaunch(run) || store.liveSessions(run.runId).length) {
        const pendingTerminal = { status, error, summary };
        return {
          updated: store.updateRun(run.runId, { status: 'cancelling', error: { pendingTerminal }, nextTickAt: 0 }),
          siblingsToCancel: [],
        };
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
      return { updated: next, siblingsToCancel: siblings };
    });
    if (updated.status === 'cancelling') return updated;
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
        if (!childrenWithinRepository(current.repository, children)) {
          return finalizeRun(current, 'failed', { error: { code: 'scope-denied', message: '子任务超出父任务仓库范围' } });
        }
        const childRunIds = [];
        for (const spec of children) {
          const child = startRun({
            flowType: spec.flowType,
            repository: current.repository,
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

  // Host I/O happens outside the transaction. A restart resumes cleanup, never the business step.
  async function settleSessions(runId) {
    try {
      const step = store.pendingSessionLaunch(store.getRun(runId));
      if (step) await withPool('orca', () => adapters.orca.reconcileLaunch({ store, step }));
      for (const session of store.liveSessions(runId)) {
        await withPool('orca', () => adapters.orca.release({ store, session, releaseLock: false }));
      }
    } catch (error) {
      const run = store.getRun(runId);
      const attempt = (run.error?.attempt ?? 0) + 1;
      const detail = { code: 'session-release-unconfirmed', message: error.message, attempt };
      store.updateRun(runId, {
        error: { ...run.error, ...detail }, nextTickAt: now() + computeRetryDelayMs(attempt),
      });
      if (attempt === 1) {
        store.appendEvent({ runId, rootRunId: run.rootRunId, eventType: 'session.release-pending',
          summary: '会话停止尚未确认，保留资源锁', data: detail });
        onError(error);
      }
      return;
    }
    const run = store.getRun(runId);
    const terminal = run.error?.pendingTerminal;
    if (terminal) {
      finalizeRun(run, terminal.status, terminal);
      return;
    }
    const siblings = store.transaction(() => {
      if (store.finishCancellation(runId) === null) {
        store.updateRun(runId, { nextTickAt: now() + pollIntervalMs });
        return [];
      }
      if (!run.parentRunId) return [];
      const parent = store.getRun(run.parentRunId);
      if (parent.status === 'cancelling') store.updateRun(parent.runId, { nextTickAt: 0 });
      return evaluateParentJoinsInTx(parent.runId);
    });
    cancelEarlySettledSiblings(siblings);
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
        if (!run || run.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(run.status)) return;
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
          if (run.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(run.status)) return;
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
          if (!run || run.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(run.status)) return;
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
        // Reserve synchronously before the first pool or host await. Existing owners
        // must remain runnable to reconcile their launch or finish their observation.
        if (step.kind === 'agent') {
          const owners = store.agentSlotOwners();
          for (const id of reservations) if (!owners.includes(id)) owners.push(id);
          if (!owners.includes(runId) && owners.length >= maxConcurrentAgents) {
            store.updateRun(runId, { status: 'queued', nextTickAt: now() + 2_000 });
            return;
          }
          reservations.add(runId);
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

        if (controller.signal.aborted) return;
        const freshRun = store.getRun(runId);
        if (!freshRun || freshRun.status === 'cancelling' || TERMINAL_RUN_STATUSES.has(freshRun.status)) return;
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
                escalateToParent: result.escalateToParent,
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
            applyDirectives(store.getRun(runId), {
              escalateToParent: result.escalateToParent, ...onFailure(directives, error),
            });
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
        // The failed transition has rolled back. Close it in a fresh transaction without
        // invoking the same failing flow again or losing a previously persisted operation key.
        const run = store.getRun(runId);
        if (!controller.signal.aborted && run && run.status !== 'cancelling' && !TERMINAL_RUN_STATUSES.has(run.status)) {
          store.transaction(() => {
            const failure = { code: error?.code ?? 'transition-failed', message: error?.message ?? String(error) };
            const step = run.currentStep && store.getStep(runId, run.currentStep);
            if (step && ['running', 'waiting'].includes(step.status)) {
              store.upsertStep({ ...step, status: 'failed', error: failure, finishedAt: new Date(now()).toISOString() });
            }
            finalizeRun(run, 'failed', { error: failure });
          });
        }
        onError(error);
      } finally {
        try {
          if (store.getRun(runId)?.status === 'cancelling') await settleSessions(runId);
        } catch (error) {
          onError(error);
        } finally {
          reservations.delete(runId);
          inFlight.delete(runId);
        }
      }
    });

    inFlight.set(runId, { controller, promise });
    return promise;
  }

  // Selection and registration are synchronous. Each caller waits only for its
  // own batch, so slow I/O in an older batch cannot block the remaining slots.
  async function tick() {
    const capacity = maxConcurrentRuns - inFlight.size;
    if (capacity <= 0) return;
    const candidates = store.claimRunnableRuns(now(), maxConcurrentRuns)
      .filter(run => !inFlight.has(run.runId)).slice(0, capacity);
    await Promise.all(candidates.map(run => processRun(run.runId)));
  }

  function nudge() {
    if (!running || pendingNudge) return;
    pendingNudge = true;
    queueMicrotask(() => {
      pendingNudge = false;
      if (running) tick().catch(onError);
    });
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
