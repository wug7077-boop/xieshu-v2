import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Client, Connection } from '@temporalio/client';
import { communicationError } from '../domain/communication.mjs';
import {
  buildMergeApprovalRecord,
  matchesMergeApprovalRecord,
  mergeApprovalSource,
  normalizeMergeApprovalInput,
} from '../domain/merge-approval.mjs';
import { digest } from './communication-access.mjs';
import { readClosedContinuationUpdate } from './delivery-continuation-client.mjs';
import { consumeDeliveryTransitions } from './delivery-transition-consumer.mjs';
import { issueTaskLocation } from './issue-task-entry.mjs';

const DEFAULT_STALE_FILE_WRITE_MS = 60_000;
const inFlightByStore = new WeakMap();

function inFlightFor(store) {
  let map = inFlightByStore.get(store);
  if (!map) {
    map = new Map();
    inFlightByStore.set(store, map);
  }
  return map;
}

function mergeApprovalUpdateId(threadId, runId, pr, sha, decisionId) {
  return 'merge-approval-' + digest(JSON.stringify([threadId, runId, pr, sha, decisionId]));
}

function isInvalidApprovalError(error) {
  return error?.cause?.type === 'InvalidApproval' ||
    error?.type === 'InvalidApproval' ||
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
    pr: outcome?.pr ?? row.pr,
    sha: outcome?.sha ?? row.sha,
    decisionId: row.decisionId,
    source: row.payload.source,
    updateId: row.updateId,
  };
}

function rejectFromRow(row) {
  throw communicationError(409, row.result?.code ?? 'merge-approval-rejected',
    row.result?.error ?? '该合并批准已被原交付 Run 拒绝');
}

function confirmOriginalReservation(store, thread) {
  if (!thread.issue || thread.instanceId) {
    throw communicationError(409, 'merge-approval-unsupported', '合并批准仅适用于受管单 PR 工单');
  }
  if (thread.releasedAt) {
    throw communicationError(409, 'thread-released', '本事项已释放主会话，不能再办理合并批准');
  }
  const project = store.get(thread.repository);
  const workflowId = thread.threadId + '-intake';
  let location;
  try {
    location = issueTaskLocation(store, thread.repository, thread.issue);
  } catch {
    throw communicationError(409, 'merge-approval-not-registered', '本工单的交付登记与当前事项不符');
  }
  const {reservation, approvalFile} = location;
  if (!project || project.state === 'removed' ||
      reservation?.type !== 'issueTaskIntake' ||
      reservation.engineVersion !== 'v2' ||
      reservation.workflowId !== workflowId ||
      reservation.state !== 'reserved' ||
      reservation.onboardPlan !== project.onboardPlan ||
      !reservation.address ||
      !reservation.runId ||
      (thread.continuation && thread.continuation.intakeRunId !== reservation.runId)) {
    throw communicationError(409, 'merge-approval-not-registered', '本工单缺少有效的 v2 交付预留或原 Run 绑定');
  }
  if (!approvalFile) {
    throw communicationError(409, 'merge-approval-path-unavailable', '本工单缺少有效的批准原件路径');
  }
  return {reservation, approvalFile};
}

function validateAwaitingState(state, threadRepository, pr, sha) {
  if (state?.phase !== 'awaiting-approval') {
    throw communicationError(409, 'merge-approval-not-awaiting', '原交付 Run 当前未处于待合并批准阶段');
  }
  if (state.targetChanged) {
    throw communicationError(409, 'merge-approval-candidate-changed', '原交付 Run 的候选已变化，请刷新后核对最新候选');
  }
  const target = state.target;
  if (!target || typeof target.repository !== 'string' ||
      target.repository.toLowerCase() !== threadRepository.toLowerCase() ||
      target.pr !== pr || target.sha !== sha) {
    throw communicationError(409, 'merge-approval-candidate-mismatch', '提交的 PR 或完整候选 SHA 与原交付 Run 当前候选不符');
  }
  return target;
}

async function inspectExistingApprovalFile(approvalFile, expectedRecord) {
  let raw;
  try {
    raw = await readFile(approvalFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    throw communicationError(409, 'merge-approval-file-conflict', '批准原件已存在且无法解析，未做修改');
  }
  if (!record || typeof record !== 'object' || record.action !== 'merge' || record.workflowId !== expectedRecord.workflowId) {
    throw communicationError(409, 'merge-approval-file-conflict', '批准原件与当前交付任务不符，未做修改');
  }
  const sameCandidate = record.repository === expectedRecord.repository &&
    record.pr === expectedRecord.pr && record.sha === expectedRecord.sha;
  if (!sameCandidate) return 'stale';
  if (record.decisionId !== expectedRecord.decisionId || record.source !== expectedRecord.source) {
    throw communicationError(409, 'merge-approval-conflict', '当前候选已有其他合并批准原件，原件内容保持不变');
  }
  return 'matched';
}

async function inspectRecoveryApprovalFile(approvalFile, workflowId, payload) {
  if (!approvalFile) return 'absent';
  let raw;
  try {
    raw = await readFile(approvalFile, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent';
    throw error;
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return 'mismatch';
  }
  return matchesMergeApprovalRecord(record, workflowId, payload) ? 'matched' : 'mismatch';
}

async function writeApprovalFileAtomically(filePath, record) {
  const dir = path.dirname(filePath);
  await mkdir(dir, {recursive: true, mode: 0o700});
  const temp = path.join(dir, `.approval.${process.pid}.${randomUUID()}.tmp`);
  const content = JSON.stringify(record, null, 2) + '\n';
  try {
    await writeFile(temp, content, {encoding: 'utf8', mode: 0o600, flag: 'wx'});
    await rename(temp, filePath);
  } catch (error) {
    await rm(temp, {force: true}).catch(() => {});
    throw error;
  }
}

async function onOriginalRun(reservation, action, {approval, updateId} = {}) {
  const connection = await Connection.connect({address: reservation.address, connectTimeout: '3s'});
  try {
    const client = new Client({connection});
    return await connection.withDeadline(Date.now() + (action === 'inspect' ? 10_000 : 45_000), async () => {
      const handle = client.workflow.getHandle(reservation.workflowId, reservation.runId);
      const info = await handle.describe();
      if (info.type !== 'deliveryCoreV2' || info.runId !== reservation.runId ||
          info.taskQueue !== 'xieshu-v2-' + reservation.workflowId) {
        throw communicationError(409, 'merge-approval-owner-changed', '原 v2 交付 Run 无法确认');
      }
      if (action === 'inspect') {
        if (info.status.name !== 'RUNNING') {
          throw communicationError(409, 'merge-approval-run-closed', '原交付 Run 已结束');
        }
        return handle.query('state');
      }
      if (info.status.name !== 'RUNNING') {
        const prior = await connection.withDeadline(Date.now() + 2000, () => readClosedContinuationUpdate(handle, updateId));
        if (prior) return prior;
        throw communicationError(409, 'merge-approval-run-closed', '原交付 Run 已结束，未能确认合并批准回执');
      }
      if (action === 'recover') {
        try {
          return await handle.getUpdateHandle(updateId).result();
        } catch (error) {
          if (isInvalidApprovalError(error)) {
            throw communicationError(409, 'merge-approval-rejected', error.cause?.message ?? '原交付 Run 拒绝了本次合并批准');
          }
          if (!isUpdateNotFoundError(error)) throw error;
        }
        const state = await handle.query('state');
        validateAwaitingState(state, approval.repository, approval.pr, approval.sha);
        if (state.target.repository !== approval.repository) {
          throw communicationError(409, 'merge-approval-candidate-mismatch', '原交付 Run 仓库与原决定不符');
        }
      }
      try {
        return await handle.executeUpdate('approve', {updateId, args: [approval]});
      } catch (error) {
        if (isInvalidApprovalError(error)) {
          throw communicationError(409, 'merge-approval-rejected', error.cause?.message ?? '原交付 Run 拒绝了本次合并批准');
        }
        throw error;
      }
    });
  } finally {
    await connection.close();
  }
}

async function settlePendingRow(store, reservation, row, action, open) {
  const approval = {
    repository: row.payload.repository,
    pr: row.pr,
    sha: row.sha,
    decisionId: row.decisionId,
    source: row.payload.source,
  };
  let outcome;
  try {
    outcome = await open(reservation, action, {approval, updateId: row.updateId});
  } catch (error) {
    if (error?.status === 409) {
      const saved = store.finishMergeApprovalCommand(row.updateId, 'rejected', {
        code: error.code ?? 'merge-approval-rejected',
        error: error.message,
      });
      if (saved.status === 'applied') return saved.result;
      throw error;
    }
    throw communicationError(503, 'merge-approval-run-unavailable', '原交付 Run 暂不可达或回执不明，请沿同一决定重试');
  }
  const saved = store.finishMergeApprovalCommand(row.updateId, 'applied', formatReceipt(row, reservation, outcome));
  try { consumeDeliveryTransitions(store); } catch { /* 跃迁消费可由后台轮询兜底 */ }
  return saved.result;
}

export function mergeApprovalClient(store, {
  open = onOriginalRun,
  writeApproval = writeApprovalFileAtomically,
} = {}) {
  return async (binding, body, actor) => {
    const input = normalizeMergeApprovalInput(body);
    const source = mergeApprovalSource(actor);

    // 0. 即使原 Run 随后已合入并释放线程，已受理的同键或同 decisionId 重试仍可直接重放原回执。
    const intake = store.operation(binding.repository, binding.threadId + '-intake');
    const project = store.get(binding.repository);
    const knownRunId = (intake?.type === 'issueTaskIntake' && intake.engineVersion === 'v2' &&
      intake.workflowId === binding.threadId + '-intake' &&
      intake.onboardPlan === project?.onboardPlan ? intake.runId : null) ??
      binding.continuation?.intakeRunId;
    if (knownRunId) {
      const existing = store.lookupMergeApproval({
        threadId: binding.threadId,
        runId: knownRunId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        pr: input.pr,
        sha: input.sha,
      });
      if (existing?.row.status === 'applied') return existing.row.result;
      if (existing?.row.status === 'rejected') rejectFromRow(existing.row);
    }

    const {reservation, approvalFile} = confirmOriginalReservation(store, binding);
    const updateId = mergeApprovalUpdateId(binding.threadId, reservation.runId, input.pr, input.sha, input.decisionId);
    const inFlight = inFlightFor(store);

    // 若同进程内同一 updateId 正在执行请求或后台恢复，先校验操作键不冲突，再复用或等待其在途结果，避免并发双写与竞态删除。
    while (inFlight.has(updateId)) {
      const active = inFlight.get(updateId);
      const checked = store.lookupMergeApproval({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        pr: input.pr,
        sha: input.sha,
      });
      if (checked?.row.status === 'applied') return checked.row.result;
      if (checked?.row.status === 'rejected') rejectFromRow(checked.row);
      if (active.kind === 'request' && active.source === source) return active.promise;
      await active.promise.catch(() => {});
    }

    const execute = async () => {
      // 1. 若本地已有同键或同 decisionId 的已落盘记录，直接重放或沿原 updateId 恢复。
      const prior = store.lookupMergeApproval({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        pr: input.pr,
        sha: input.sha,
      });
      if (prior) {
        if (prior.row.status === 'applied') return prior.row.result;
        if (prior.row.status === 'rejected') rejectFromRow(prior.row);
        if (prior.row.fileWritten) {
          return settlePendingRow(store, reservation, prior.row, 'recover', open);
        }
      }

      // 2. 回读原 Run 实况，核对 phase、PR 与完整候选 SHA。
      let state;
      try {
        state = await open(reservation, 'inspect');
      } catch (error) {
        if (error?.status !== undefined) throw error;
        throw communicationError(503, 'merge-approval-run-unavailable', '原交付 Run 暂不可达，未能核对当前候选');
      }
      const target = validateAwaitingState(state, binding.repository, input.pr, input.sha);

      const record = buildMergeApprovalRecord({
        workflowId: reservation.workflowId,
        repository: target.repository,
        pr: input.pr,
        sha: input.sha,
        decisionId: input.decisionId,
        source,
      });

      // 3. 检查磁盘上是否已有本候选的其他批准原件（含先经 CLI 批准）。
      const fileState = await inspectExistingApprovalFile(approvalFile, record);

      // 4. 在事务内预留确定性 updateId，防止并发双写。
      const reserved = store.reserveMergeApprovalCommand({
        threadId: binding.threadId,
        runId: reservation.runId,
        operationKey: input.operationKey,
        decisionId: input.decisionId,
        pr: input.pr,
        sha: input.sha,
        updateId,
        payload: {
          repository: target.repository,
          pr: input.pr,
          sha: input.sha,
          decisionId: input.decisionId,
          source,
        },
      });
      if (reserved.row.status === 'applied') return reserved.row.result;
      if (reserved.row.status === 'rejected') rejectFromRow(reserved.row);
      if (reserved.row.fileWritten) {
        return settlePendingRow(store, reservation, reserved.row, 'recover', open);
      }

      // 5. 原子写入批准原件并标记已落盘。
      let row = reserved.row;
      if (fileState !== 'matched') {
        try {
          const currentFileState = await inspectExistingApprovalFile(approvalFile, record);
          if (currentFileState !== 'matched') await writeApproval(approvalFile, record);
        } catch (error) {
          store.cancelPendingMergeApproval(row.updateId);
          if (error?.status !== undefined) throw error;
          throw communicationError(503, 'merge-approval-file-write-failed', '写入批准原件失败，尚未发送合并批准');
        }
      }
      const marked = store.markMergeApprovalFileWritten(row.updateId);
      if (!marked) {
        const reread = store.lookupMergeApproval({
          threadId: binding.threadId,
          runId: reservation.runId,
          operationKey: input.operationKey,
          decisionId: input.decisionId,
          pr: input.pr,
          sha: input.sha,
        });
        if (reread?.row.status === 'applied') return reread.row.result;
        if (reread?.row.status === 'rejected') rejectFromRow(reread.row);
        throw communicationError(503, 'merge-approval-state-lost', '合并批准状态在落盘期间变化，请沿同一决定重试');
      }
      row = marked;

      // 6. 以确定性 updateId 向原 Run 发送 approve Update 并落本地回执；若原件此前已落盘则先按原 updateId 核对。
      return settlePendingRow(store, reservation, row, fileState === 'matched' ? 'recover' : 'approve', open);
    };

    let promise;
    promise = (async () => {
      try {
        return await execute();
      } finally {
        if (inFlight.get(updateId)?.promise === promise) inFlight.delete(updateId);
      }
    })();
    inFlight.set(updateId, {kind: 'request', source, promise});
    return promise;
  };
}

/** 启动与轮询恢复：对 Update 发出后、回执落库前中断的合并批准，按原 updateId 取得同一回执。 */
export async function recoverMergeApprovalCommands(store, {
  open = onOriginalRun,
  startup = false,
  staleFileWriteMs = DEFAULT_STALE_FILE_WRITE_MS,
  now = () => Date.now(),
} = {}) {
  const inFlight = inFlightFor(store);
  await Promise.all(store.pendingMergeApprovalCommands().map(row => {
    if (inFlight.has(row.updateId)) return undefined;
    if (!row.fileWritten && !startup) {
      const updatedAtMs = Date.parse(row.updatedAt);
      if (Number.isFinite(updatedAtMs) && now() - updatedAtMs < staleFileWriteMs) return undefined;
    }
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
            (thread.continuation && thread.continuation.intakeRunId !== row.runId)) {
          store.finishMergeApprovalCommand(row.updateId, 'rejected', {
            code: 'merge-approval-owner-changed',
            error: '原 v2 交付 Run 归属已变化',
          });
          return;
        }
        if (!row.fileWritten) {
          let approvalFile = null;
          try {
            approvalFile = thread.issue ? issueTaskLocation(store, thread.repository, thread.issue).approvalFile : null;
          } catch {
            approvalFile = null;
          }
          let diskState;
          try {
            diskState = await inspectRecoveryApprovalFile(approvalFile, workflowId, row.payload);
          } catch {
            store.deferMergeApprovalCommand(row.updateId);
            return;
          }
          if (diskState !== 'matched') {
            store.cancelPendingMergeApproval(row.updateId);
            return;
          }
          // 原进程在 rename 落盘后、写 file_written=1 前中断：补记已落盘并沿原 updateId 恢复。
          if (!store.markMergeApprovalFileWritten(row.updateId)) return;
        }
        const approval = {
          repository: row.payload.repository,
          pr: row.pr,
          sha: row.sha,
          decisionId: row.decisionId,
          source: row.payload.source,
        };
        try {
          const outcome = await open(reservation, 'recover', {approval, updateId: row.updateId});
          store.finishMergeApprovalCommand(row.updateId, 'applied', formatReceipt(row, reservation, outcome));
          try { consumeDeliveryTransitions(store); } catch { /* 跃迁消费可由后台轮询兜底 */ }
        } catch (error) {
          if (error?.status === 409) {
            store.finishMergeApprovalCommand(row.updateId, 'rejected', {
              code: error.code ?? 'merge-approval-rejected',
              error: error.message,
            });
            return;
          }
          store.deferMergeApprovalCommand(row.updateId);
        }
      } finally {
        if (inFlight.get(row.updateId)?.promise === task) inFlight.delete(row.updateId);
      }
    })();
    inFlight.set(row.updateId, {kind: 'recover', promise: task});
    return task;
  }));
}
