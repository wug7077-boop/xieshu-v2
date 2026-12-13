import { Client, Connection } from '@temporalio/client';
import { communicationError } from '../domain/communication.mjs';
import {
  normalizeReviewRiskAcceptanceInput,
  reviewRiskAcceptanceSource,
  validateReviewRiskAcceptance,
} from '../domain/review-risk-acceptance.mjs';
import { digest } from './communication-access.mjs';
import { readClosedContinuationUpdate } from './delivery-continuation-client.mjs';
import { consumeDeliveryTransitions } from './delivery-transition-consumer.mjs';
import { issueTaskLocation } from './issue-task-entry.mjs';

const inFlightByStore = new WeakMap();

function inFlightFor(store) {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map();
    inFlightByStore.set(store, map);
  }
  return map;
}

export function reviewRiskAcceptanceUpdateId(threadId, runId, sha, decisionId) {
  return 'review-risk-acceptance-' + digest(JSON.stringify([threadId, runId, sha, decisionId]));
}

function isInvalidReviewRiskError(error) {
  return error?.cause?.type === 'InvalidReviewRiskAcceptance' ||
    error?.type === 'InvalidReviewRiskAcceptance' ||
    (error?.name === 'WorkflowUpdateFailedError' && error?.cause?.name === 'ApplicationFailure');
}

function isUpdateNotFoundError(error) {
  return error?.name === 'WorkflowNotFoundError' || error?.code === 5 || error?.cause?.code === 5;
}

function formatReceipt(row, reservation, outcome) {
  return {
    status: outcome?.status ?? 'accepted',
    threadId: row.threadId,
    workflowId: reservation.workflowId,
    runId: reservation.runId,
    repository: row.payload.repository,
    sha: outcome?.sha ?? row.sha,
    decisionId: outcome?.decisionId ?? row.decisionId,
    reason: row.payload.reason,
    source: row.payload.source,
    updateId: row.updateId,
  };
}

function rejectFromRow(row) {
  throw communicationError(409, row.result?.code ?? 'review-risk-acceptance-rejected',
    row.result?.error ?? '该审查停损风险放行已被原交付 Run 拒绝');
}

function confirmOriginalReservation(store, thread) {
  if (!thread.issue || thread.instanceId) {
    throw communicationError(409, 'review-risk-acceptance-unsupported', '审查停损风险放行仅适用于受管单 PR 工单');
  }
  if (thread.releasedAt) {
    throw communicationError(409, 'thread-released', '本事项已释放主会话，不能再办理审查停损风险放行');
  }
  const project = store.get(thread.repository);
  const workflowId = thread.threadId + '-intake';
  let location;
  try {
    location = issueTaskLocation(store, thread.repository, thread.issue);
  } catch {
    throw communicationError(409, 'review-risk-acceptance-not-registered', '本工单的交付登记与当前事项不符');
  }
  const {reservation} = location;
  if (reservation?.intakeRequest?.acceptance || reservation?.intakeRequest?.coordinationOnly) {
    throw communicationError(409, 'review-risk-acceptance-unsupported', '审查停损风险放行仅适用于受管单 PR 工单');
  }
  if (!project || project.state === 'removed' ||
      reservation?.type !== 'issueTaskIntake' ||
      reservation.engineVersion !== 'v2' ||
      reservation.workflowId !== workflowId ||
      reservation.state !== 'reserved' ||
      reservation.onboardPlan !== project.onboardPlan ||
      !reservation.address ||
      !reservation.runId ||
      (thread.continuation && thread.continuation.intakeRunId !== reservation.runId)) {
    throw communicationError(409, 'review-risk-acceptance-not-registered', '本工单缺少有效的 v2 交付预留或原 Run 绑定');
  }
  return {reservation};
}

function validateAwaitingReviewRiskState(state, threadRepository, input) {
  const target = state?.target;
  const breaker = state?.reviewCircuitBreaker;
  if (breaker?.acceptedDecision && breaker.sha === input.sha) {
    if (breaker.acceptedDecision.decisionId !== input.decisionId) {
      throw communicationError(409, 'review-risk-acceptance-conflict', '当前候选已有原始风险接受决定');
    }
    if (breaker.acceptedDecision.reason !== input.reason) {
      throw communicationError(409, 'review-risk-acceptance-conflict', '同一决定 ID 已用于不同的风险接受理由');
    }
  }
  if (state?.phase !== 'awaiting-review-risk-decision') {
    throw communicationError(409, 'review-risk-acceptance-not-awaiting', '风险接受决定须对应当前处于审查停损待人工裁决状态的候选');
  }
  if (state.targetChanged) {
    throw communicationError(409, 'review-risk-acceptance-candidate-changed', '原交付 Run 的候选已变化，请刷新后核对最新候选');
  }
  if (!breaker || !target || typeof target.repository !== 'string' ||
      target.repository.toLowerCase() !== threadRepository.toLowerCase() ||
      breaker.sha !== target.sha) {
    throw communicationError(409, 'review-risk-acceptance-not-awaiting', '风险接受决定须对应当前处于审查停损待人工裁决状态的候选');
  }
  const validated = validateReviewRiskAcceptance(
    {
      repository: target.repository,
      sha: input.sha,
      decisionId: input.decisionId,
      reason: input.reason,
    },
    {repository: target.repository, sha: breaker.sha},
  );
  if (!validated.valid || !validated.decision) {
    throw communicationError(409, 'review-risk-acceptance-candidate-mismatch', validated.reason ?? '风险接受决定无效');
  }
  return {target, decision: validated.decision};
}

async function onOriginalRun(reservation, action, {decision, updateId} = {}) {
  const connection = await Connection.connect({address: reservation.address, connectTimeout: '3s'});
  try {
    const client = new Client({connection});
    return await connection.withDeadline(Date.now() + (action === 'inspect' ? 10_000 : 45_000), async () => {
      const handle = client.workflow.getHandle(reservation.workflowId, reservation.runId);
      const info = await handle.describe();
      if (info.type !== 'deliveryCoreV2' || info.runId !== reservation.runId ||
          info.taskQueue !== 'xieshu-v2-' + reservation.workflowId) {
        throw communicationError(409, 'review-risk-acceptance-owner-changed', '原 v2 交付 Run 无法确认');
      }
      if (action === 'inspect') {
        if (info.status.name !== 'RUNNING') {
          throw communicationError(409, 'review-risk-acceptance-run-closed', '原交付 Run 已结束');
        }
        return handle.query('state');
      }
      if (info.status.name !== 'RUNNING') {
        const prior = await connection.withDeadline(Date.now() + 2000, () => readClosedContinuationUpdate(handle, updateId));
        if (prior) return prior;
        throw communicationError(409, 'review-risk-acceptance-run-closed', '原交付 Run 已结束，未能确认风险放行回执');
      }
      if (action === 'recover') {
        try {
          return await handle.getUpdateHandle(updateId).result();
        } catch (error) {
          if (isInvalidReviewRiskError(error)) {
            throw communicationError(409, 'review-risk-acceptance-rejected', error.cause?.message ?? '原交付 Run 拒绝了本次风险放行');
          }
          if (!isUpdateNotFoundError(error)) throw error;
        }
        const state = await handle.query('state');
        const checked = validateAwaitingReviewRiskState(state, decision.repository, decision);
        if (checked.target.repository !== decision.repository) {
          throw communicationError(409, 'review-risk-acceptance-candidate-mismatch', '风险接受决定须匹配原仓库');
        }
      }
      try {
        return await handle.executeUpdate('acceptReviewRisk', {updateId, args: [decision]});
      } catch (error) {
        if (isInvalidReviewRiskError(error)) {
          throw communicationError(409, 'review-risk-acceptance-rejected', error.cause?.message ?? '原交付 Run 拒绝了本次风险放行');
        }
        throw error;
      }
    });
  } finally {
    await connection.close();
  }
}

async function settlePendingRow(store, reservation, row, action, open) {
  const decision = {
    repository: row.payload.repository,
    sha: row.sha,
    decisionId: row.decisionId,
    reason: row.payload.reason,
  };
  let outcome;
  try {
    outcome = await open(reservation, action, {decision, updateId: row.updateId});
  } catch (error) {
    if (error?.status === 409) {
      const saved = store.finishReviewRiskAcceptanceCommand(row.updateId, 'rejected', {
        code: error.code ?? 'review-risk-acceptance-rejected',
        error: error.message,
      });
      if (saved.status === 'applied') return saved.result;
      throw error;
    }
    throw communicationError(503, 'review-risk-acceptance-run-unavailable', '原交付 Run 暂不可达或回执不明，请沿同一决定重试');
  }
  const saved = store.finishReviewRiskAcceptanceCommand(row.updateId, 'applied', formatReceipt(row, reservation, outcome));
  try { consumeDeliveryTransitions(store); } catch { /* 跃迁消费可由后台轮询兜底 */ }
  return saved.result;
}

export function reviewRiskAcceptanceClient(store, {
  open = onOriginalRun,
} = {}) {
  return async (binding, body, actor) => {
    const input = normalizeReviewRiskAcceptanceInput(body);
    const source = reviewRiskAcceptanceSource(actor);

    // 0. 即使原 Run 随后已进入后续阶段或释放线程，已受理的同键或同 decisionId 重试仍可直接重放原回执。
    const intake = store.operation(binding.repository, binding.threadId + '-intake');
    const project = store.get(binding.repository);
    const knownRunId = (intake?.type === 'issueTaskIntake' && intake.engineVersion === 'v2' &&
      intake.workflowId === binding.threadId + '-intake' &&
      intake.onboardPlan === project?.onboardPlan ? intake.runId : null) ??
      binding.continuation?.intakeRunId;
    if (knownRunId) {
      const existing = store.lookupReviewRiskAcceptance({
        threadId: binding.threadId,
        runId: knownRunId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        sha: input.sha,
        reason: input.reason,
      });
      if (existing?.row.status === 'applied') return existing.row.result;
      if (existing?.row.status === 'rejected') rejectFromRow(existing.row);
    }

    const {reservation} = confirmOriginalReservation(store, binding);
    const updateId = reviewRiskAcceptanceUpdateId(binding.threadId, reservation.runId, input.sha, input.decisionId);
    const inFlight = inFlightFor(store);

    // 若同进程内同一 updateId 正在执行请求或后台恢复，先校验操作键不冲突，再复用或等待其在途结果。
    while (inFlight.has(updateId)) {
      const active = inFlight.get(updateId);
      const checked = store.lookupReviewRiskAcceptance({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        sha: input.sha,
        reason: input.reason,
      });
      if (checked?.row.status === 'applied') return checked.row.result;
      if (checked?.row.status === 'rejected') rejectFromRow(checked.row);
      if (active.kind === 'request' && active.reason !== input.reason) {
        if (active.operationKey === input.operationKey) {
          throw communicationError(409, 'idempotency-payload-mismatch', '操作键已用于不同的审查停损风险放行载荷');
        }
        throw communicationError(409, 'review-risk-acceptance-conflict', '同一决定 ID 已用于不同的风险接受理由');
      }
      if (active.kind === 'request' && active.source === source) return active.promise;
      await active.promise.catch(() => {});
    }

    const execute = async () => {
      // 1. 若本地已有同键或同 decisionId 的已落盘记录，直接重放或沿原 updateId 恢复。
      const prior = store.lookupReviewRiskAcceptance({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        sha: input.sha,
        reason: input.reason,
      });
      if (prior) {
        if (prior.row.status === 'applied') return prior.row.result;
        if (prior.row.status === 'rejected') rejectFromRow(prior.row);
        return settlePendingRow(store, reservation, prior.row, 'recover', open);
      }

      // 2. 回读原 Run 实况，核对 phase 为 awaiting-review-risk-decision 且 SHA 与熔断候选一致。
      let state;
      try {
        state = await open(reservation, 'inspect');
      } catch (error) {
        if (error?.status !== undefined) throw error;
        throw communicationError(503, 'review-risk-acceptance-run-unavailable', '原交付 Run 暂不可达，未能核对当前熔断候选');
      }
      const {target, decision} = validateAwaitingReviewRiskState(state, binding.repository, input);

      // 3. 在事务内预留确定性 updateId，防止并发双写。
      const reserved = store.reserveReviewRiskAcceptanceCommand({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: decision.decisionId,
        sha: decision.sha,
        updateId,
        payload: {
          repository: target.repository,
          sha: decision.sha,
          decisionId: decision.decisionId,
          reason: decision.reason,
          source,
        },
      });
      if (reserved.row.status === 'applied') return reserved.row.result;
      if (reserved.row.status === 'rejected') rejectFromRow(reserved.row);
      if (reserved.matchedBy !== 'created') {
        return settlePendingRow(store, reservation, reserved.row, 'recover', open);
      }

      // 4. 以确定性 updateId 向原 Run 发送 acceptReviewRisk Update 并落本地回执。
      return settlePendingRow(store, reservation, reserved.row, 'accept', open);
    };

    let promise;
    promise = (async () => {
      try {
        return await execute();
      } finally {
        if (inFlight.get(updateId)?.promise === promise) inFlight.delete(updateId);
      }
    })();
    inFlight.set(updateId, {kind: 'request', source, operationKey: input.operationKey, reason: input.reason, promise});
    return promise;
  };
}

/** 启动与轮询恢复：对 Update 发出后、回执落库前中断的风险放行，按原 updateId 取得同一回执且不重复发送。 */
export async function recoverReviewRiskAcceptanceCommands(store, {
  open = onOriginalRun,
} = {}) {
  const inFlight = inFlightFor(store);
  await Promise.all(store.pendingReviewRiskAcceptanceCommands().map(row => {
    if (inFlight.has(row.updateId)) return undefined;
    let task;
    task = (async () => {
      try {
        const thread = store.communicationThread(row.threadId);
        const workflowId = row.threadId + '-intake';
        const reservation = thread && store.operation(thread.repository, workflowId);
        const project = thread && store.get(thread.repository);
        if (!thread || !project || project.state === 'removed' ||
            reservation?.type !== 'issueTaskIntake' || reservation.engineVersion !== 'v2' ||
            reservation.workflowId !== workflowId || reservation.state !== 'reserved' ||
            reservation.onboardPlan !== project.onboardPlan || !reservation.address ||
            reservation.runId !== row.runId ||
            reservation.intakeRequest?.acceptance || reservation.intakeRequest?.coordinationOnly ||
            (thread.continuation && thread.continuation.intakeRunId !== row.runId)) {
          store.finishReviewRiskAcceptanceCommand(row.updateId, 'rejected', {
            code: 'review-risk-acceptance-owner-changed',
            error: '原 v2 交付 Run 归属已变化',
          });
          return;
        }
        const decision = {
          repository: row.payload.repository,
          sha: row.sha,
          decisionId: row.decisionId,
          reason: row.payload.reason,
        };
        try {
          const outcome = await open(reservation, 'recover', {decision, updateId: row.updateId});
          store.finishReviewRiskAcceptanceCommand(row.updateId, 'applied', formatReceipt(row, reservation, outcome));
          try { consumeDeliveryTransitions(store); } catch { /* 跃迁消费可由后台轮询兜底 */ }
        } catch (error) {
          if (error?.status === 409) {
            store.finishReviewRiskAcceptanceCommand(row.updateId, 'rejected', {
              code: error.code ?? 'review-risk-acceptance-rejected',
              error: error.message,
            });
            return;
          }
          store.deferReviewRiskAcceptanceCommand(row.updateId);
        }
      } finally {
        if (inFlight.get(row.updateId)?.promise === task) inFlight.delete(row.updateId);
      }
    })();
    inFlight.set(row.updateId, {kind: 'recover', promise: task});
    return task;
  }));
}
