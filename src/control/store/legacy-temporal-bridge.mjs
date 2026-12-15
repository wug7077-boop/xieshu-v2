import { payloadDigest } from './db.mjs';
import { lifecycleConflict } from './identity.mjs';

const gateIntentColumns = `operation_key AS operationKey, instance_id AS instanceId, gate_id AS gateId, stage, provider,
  target_sha AS targetSha, base_sha AS baseSha, round, state, receipt_json AS receiptJson, error_json AS errorJson,
  created_at AS createdAt, updated_at AS updatedAt`;
const gateIntentScope = ['instanceId', 'gateId', 'stage', 'provider', 'targetSha', 'baseSha', 'round'];
const gateIntentSources = {
  dispatched: ['intent-recorded'],
  'reconcile-required': ['dispatched'],
  confirmed: ['dispatched', 'reconcile-required'],
  failed: ['dispatched', 'reconcile-required'],
};

function decodeGateIntent({receiptJson, errorJson, ...intent}) {
  return {...intent, receipt: receiptJson === null ? null : JSON.parse(receiptJson),
    error: errorJson === null ? null : JSON.parse(errorJson)};
}

export function gateIntentStore(db, atomic, available) {
  function gateIntent(operationKey) {
    if (!available()) return null;
    const row = db.prepare(`SELECT ${gateIntentColumns} FROM gate_intents WHERE operation_key=?`).get(operationKey);
    return row ? decodeGateIntent(row) : null;
  }

  function gateIntents({instanceId, stage, targetSha}) {
    if (!available()) return [];
    return db.prepare(`SELECT ${gateIntentColumns} FROM gate_intents WHERE instance_id=? AND stage=? AND target_sha=?
      ORDER BY created_at, operation_key`).all(instanceId, stage, targetSha).map(decodeGateIntent);
  }

  function write(action) {
    // A dispatch marker must be durable before an adapter can start external I/O.
    if (db.isTransaction) throw new Error('门禁意图必须在独立的写事务中提交');
    return atomic(action);
  }

  function ensureGateIntent(binding, {retryReadUnavailable = false} = {}) {
    return write(() => {
      const prior = gateIntent(binding.operationKey);
      if (prior) {
        if (gateIntentScope.some(field => prior[field] !== binding[field])) throw new Error('门禁意图操作键绑定不匹配');
        if (!retryReadUnavailable || prior.state !== 'failed' || prior.error?.verdict !== 'read-unavailable') return prior;
        // Only explicit evidence that the previous call stopped before an external write permits a retry.
        db.prepare("UPDATE gate_intents SET state='intent-recorded', error_json=NULL, updated_at=? WHERE operation_key=?")
          .run(new Date().toISOString(), prior.operationKey);
        return gateIntent(prior.operationKey);
      }
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO gate_intents(operation_key, instance_id, gate_id, stage, provider, target_sha, base_sha,
        round, state, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,'intent-recorded',?,?)`)
        .run(binding.operationKey, ...gateIntentScope.map(field => binding[field]), now, now);
      return gateIntent(binding.operationKey);
    });
  }

  function transitionGateIntent(operationKey, state, {receipt = null, error = null} = {}) {
    if (!Object.hasOwn(gateIntentSources, state)) throw new TypeError(`无效的门禁意图目标状态：${state}`);
    const from = gateIntentSources[state];
    const receiptJson = JSON.stringify(receipt) ?? 'null';
    const errorJson = JSON.stringify(error) ?? 'null';
    if (state === 'confirmed' && receiptJson === 'null') throw new TypeError('确认门禁意图需要回执');
    return write(() => {
      const {changes} = db.prepare(`UPDATE gate_intents SET state=?, receipt_json=?, error_json=?, updated_at=?
        WHERE operation_key=? AND state IN (${from.map(() => '?').join(',')})`)
        .run(state, receiptJson === 'null' ? null : receiptJson, errorJson === 'null' ? null : errorJson,
          new Date().toISOString(), operationKey, ...from);
      const intent = gateIntent(operationKey);
      if (!intent) throw new Error('门禁意图不存在');
      return {changed: changes === 1, intent};
    });
  }

  return {gateIntent, gateIntents, ensureGateIntent, transitionGateIntent};
}

const CODE_GOVERNANCE_WAIVER_STATUSES = new Set(['pending', 'approved', 'rejected', 'revoked']);
const CODE_GOVERNANCE_DECISION_ACTIONS = Object.freeze({
  approve: {from: 'pending', to: 'approved'},
  reject: {from: 'pending', to: 'rejected'},
  revoke: {from: 'approved', to: 'revoked'},
});

export const transitionSha = /^[a-f0-9]{40}$/;
export function terminalTransition(event) {
  const {phase, target, mergeSha} = event?.payload?.state ?? {};
  if (phase === 'merged') {
    return Number.isSafeInteger(target?.pr) && target.pr > 0 &&
      transitionSha.test(target.sha ?? '') && transitionSha.test(mergeSha ?? '');
  }
  return ['closed', 'cancelled', 'failed'].includes(phase);
}

export function deliveryTransitionStore(db, atomic, hasTable, releaseThread) {
  const eventColumns = `stream, epoch, sequence, workflow_id AS workflowId, run_id AS runId, thread_id AS threadId,
    repository, engine_version AS engineVersion, event_type AS kind, payload_json AS payloadJson,
    payload_digest AS payloadDigest, recorded_at AS recordedAt`;
  const cursorColumns = `consumer_id AS consumerId, stream, epoch, last_sequence AS lastSequence,
    blocked_reason AS blockedReason, updated_at AS updatedAt`;
  function transitionEvents(stream, epoch, after = 0, limit = 100) {
    if (!hasTable('workflow_transition_events')) return [];
    return db.prepare(`SELECT ${eventColumns} FROM workflow_transition_events
      WHERE stream=? AND epoch=? AND sequence>? ORDER BY sequence LIMIT ?`).all(stream, epoch, after, limit)
      .map(({payloadJson, ...row}) => ({...row, payload: JSON.parse(payloadJson)}));
  }
  function latestTransitionEvent(stream, epoch) {
    if (!hasTable('workflow_transition_events')) return null;
    const row = db.prepare(`SELECT ${eventColumns} FROM workflow_transition_events
      WHERE stream=? AND epoch=? ORDER BY sequence DESC LIMIT 1`).get(stream, epoch);
    if (!row) return null;
    const {payloadJson, ...metadata} = row;
    return {...metadata, payload: JSON.parse(payloadJson)};
  }
  function appendTransitionEvent(event) {
    const {stream, epoch, sequence, workflowId, runId, threadId, repository, engineVersion, kind, payload} = event;
    const json = JSON.stringify(payload);
    const digest = payloadDigest(payload);
    return atomic(() => {
      const prior = transitionEvents(stream, epoch, sequence - 1, 1)[0];
      if (prior?.sequence === sequence) {
        if (prior.payloadDigest !== digest || ['workflowId', 'runId', 'threadId', 'repository', 'engineVersion', 'kind']
          .some(field => prior[field] !== event[field])) {
          throw Object.assign(lifecycleConflict('同一交付跃迁序号已有不同的绑定或载荷'), {code: 'delivery-transition-conflict'});
        }
        return {sequence};
      }
      if (latestTransitionEvent(stream, epoch)?.kind === 'delivery.terminal-observed') {
        throw Object.assign(lifecycleConflict('原交付 Run 已记录终态'), {code: 'delivery-transition-conflict'});
      }
      const recordedAt = new Date().toISOString();
      db.prepare(`INSERT INTO workflow_transition_events(stream,epoch,sequence,workflow_id,run_id,thread_id,
        repository,engine_version,event_type,payload_json,payload_digest,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(stream, epoch, sequence, workflowId, runId, threadId, repository, engineVersion, kind, json, digest, recordedAt);
      if (terminalTransition(event)) releaseThread(this, this.communicationThread(threadId), recordedAt);
      return {sequence};
    });
  }
  function transitionStreams(consumerId) {
    if (!hasTable('workflow_transition_events')) return [];
    return db.prepare(`WITH streams AS (
      SELECT stream, epoch, max(sequence) AS newest FROM workflow_transition_events GROUP BY stream, epoch
    )
    SELECT s.stream, s.epoch FROM streams s LEFT JOIN workflow_transition_cursors c
      ON c.consumer_id=? AND c.stream=s.stream AND c.epoch=s.epoch
    WHERE s.newest > coalesce(c.last_sequence,0)
    ORDER BY s.stream,s.epoch`).all(consumerId);
  }
  function transitionCursor(consumerId, stream, epoch) {
    if (!hasTable('workflow_transition_cursors')) return null;
    return db.prepare(`SELECT ${cursorColumns} FROM workflow_transition_cursors
      WHERE consumer_id=? AND stream=? AND epoch=?`).get(consumerId, stream, epoch) ?? null;
  }
  function putTransitionCursor({consumerId, stream, epoch, lastSequence, blockedReason}) {
    db.prepare(`INSERT INTO workflow_transition_cursors VALUES(?,?,?,?,?,?) ON CONFLICT(consumer_id,stream,epoch)
      DO UPDATE SET last_sequence=excluded.last_sequence, blocked_reason=excluded.blocked_reason, updated_at=excluded.updated_at
      WHERE workflow_transition_cursors.last_sequence <= excluded.last_sequence
        AND (workflow_transition_cursors.last_sequence <> excluded.last_sequence OR
          workflow_transition_cursors.blocked_reason IS NOT excluded.blocked_reason)`)
      .run(consumerId, stream, epoch, lastSequence, blockedReason ?? null, new Date().toISOString());
  }
  function continuationCommand({threadId, runId, action, operationKey}) {
    if (!hasTable('continuation_commands')) return null;
    const row = db.prepare(`SELECT update_id AS updateId, payload_digest AS payloadDigest, status,
      result_json AS resultJson FROM continuation_commands WHERE thread_id=? AND run_id=? AND action=? AND operation_key=?`)
      .get(threadId, runId, action, operationKey);
    return row ? {...row, result: JSON.parse(row.resultJson)} : null;
  }
  function reserveContinuationCommand(key, updateId, payload) {
    const digest = payloadDigest(payload);
    const {threadId, runId, action, operationKey} = key;
    return atomic(() => {
      const prior = continuationCommand(key);
      if (prior) {
        if (prior.payloadDigest !== digest || prior.updateId !== updateId) {
          throw Object.assign(lifecycleConflict('原续办操作键已有不同载荷'), {code: 'continuation-command-conflict'});
        }
      } else db.prepare(`INSERT INTO continuation_commands VALUES(?,?,?,?,?,?,'pending',NULL,?)`)
        .run(threadId, runId, action, operationKey, updateId, digest, new Date().toISOString());
      if (!prior || prior.status === 'pending') {
        db.prepare('INSERT OR IGNORE INTO continuation_command_payloads(update_id,payload_json) VALUES(?,?)')
          .run(updateId, JSON.stringify(payload));
      }
      return continuationCommand(key);
    });
  }
  function pendingContinuationCommands(limit = 8) {
    if (!hasTable('continuation_command_payloads')) return [];
    return db.prepare(`SELECT c.thread_id AS threadId, c.run_id AS runId, c.action, c.operation_key AS operationKey,
      c.update_id AS updateId, c.payload_digest AS payloadDigest, p.payload_json AS payloadJson
      FROM continuation_commands c JOIN continuation_command_payloads p USING(update_id)
      WHERE c.status='pending' ORDER BY c.updated_at,c.update_id LIMIT ?`).all(limit)
      .map(({payloadJson, ...row}) => {
        const command = JSON.parse(payloadJson);
        if (payloadDigest(command) !== row.payloadDigest) throw new Error('续办命令载荷与摘要不符');
        return {...row, command};
      });
  }
  function sealContinuationFinishes(threadId, runId, verify) {
    return atomic(() => {
      const prior = db.prepare('SELECT snapshot_json FROM continuation_finish_cutoffs WHERE thread_id=? AND run_id=?')
        .get(threadId, runId);
      if (prior) return JSON.parse(prior.snapshot_json);
      const rows = db.prepare(`SELECT c.update_id AS updateId, c.payload_digest AS digest, p.payload_json AS payload
        FROM continuation_commands c JOIN continuation_command_payloads p USING(update_id)
        WHERE c.thread_id=? AND c.run_id=? AND c.action='finish' AND c.status='pending' ORDER BY p.rowid`)
        .all(threadId, runId);
      const snapshot = rows.flatMap(row => {
        const command = JSON.parse(row.payload);
        if (payloadDigest(command) !== row.digest) throw new Error('待结续办命令与原载荷摘要不符');
        const evidence = verify(command);
        return evidence ? [{command, evidence, updateId: row.updateId}] : [];
      });
      db.prepare('INSERT INTO continuation_finish_cutoffs VALUES(?,?,?)').run(threadId, runId, JSON.stringify(snapshot));
      return snapshot;
    });
  }
  function deferContinuationCommand(updateId) {
    db.prepare("UPDATE continuation_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  function finishContinuationCommand(key, updateId, status, result) {
    const {threadId, runId, action, operationKey} = key;
    return atomic(() => {
      db.prepare(`UPDATE continuation_commands SET status=?, result_json=?, updated_at=?
        WHERE thread_id=? AND run_id=? AND action=? AND operation_key=? AND update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), threadId, runId, action, operationKey, updateId);
      const saved = continuationCommand(key);
      if (saved?.updateId !== updateId) throw new Error('续办裁决与原 Update 不符');
      return saved.result;
    });
  }
  return {appendTransitionEvent, transitionStreams, transitionEvents, latestTransitionEvent, transitionCursor, putTransitionCursor,
    continuationCommand, reserveContinuationCommand, finishContinuationCommand, pendingContinuationCommands, sealContinuationFinishes, deferContinuationCommand};
}

export function mergeApprovalStore(db, atomic, hasTable) {
  const columns = `thread_id AS threadId, run_id AS runId, operation_key AS operationKey,
    decision_id AS decisionId, pr, sha, update_id AS updateId, payload_digest AS payloadDigest,
    payload_json AS payloadJson, file_written AS fileWritten, status, result_json AS resultJson,
    updated_at AS updatedAt`;
  function decodeRow(row) {
    if (!row) return null;
    const {payloadJson, resultJson, fileWritten, ...rest} = row;
    return {
      ...rest,
      fileWritten: fileWritten === 1,
      payload: JSON.parse(payloadJson),
      result: resultJson === null ? null : JSON.parse(resultJson),
    };
  }
  function mergeApprovalCommand({threadId, runId, operationKey}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND operation_key=?`).get(threadId, runId, operationKey));
  }
  function mergeApprovalByUpdateId(updateId) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands WHERE update_id=?`).get(updateId));
  }
  function mergeApprovalByDecision({threadId, runId, decisionId}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND decision_id=?`).get(threadId, runId, decisionId));
  }
  function mergeApprovalForCandidate({threadId, runId, pr, sha}) {
    if (!hasTable('merge_approval_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE thread_id=? AND run_id=? AND pr=? AND sha=? AND status IN ('pending','applied') LIMIT 1`)
      .get(threadId, runId, pr, sha));
  }
  function lookupMergeApproval({threadId, runId, operationKey, decisionId, pr, sha}) {
    const digest = payloadDigest({decisionId, pr, sha});
    const byKey = mergeApprovalCommand({threadId, runId, operationKey});
    if (byKey) {
      if (byKey.payloadDigest !== digest || byKey.decisionId !== decisionId || byKey.pr !== pr || byKey.sha !== sha) {
        throw Object.assign(lifecycleConflict('操作键已用于不同的合并批准载荷'), {code: 'idempotency-payload-mismatch'});
      }
      return {matchedBy: 'operationKey', row: byKey};
    }
    const byDecision = mergeApprovalByDecision({threadId, runId, decisionId});
    if (byDecision) {
      if (byDecision.pr !== pr || byDecision.sha !== sha) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的候选'), {code: 'merge-approval-conflict'});
      }
      return {matchedBy: 'decisionId', row: byDecision};
    }
    const forCandidate = mergeApprovalForCandidate({threadId, runId, pr, sha});
    if (forCandidate) {
      throw Object.assign(lifecycleConflict('当前候选已有其他合并批准决定'), {code: 'merge-approval-conflict'});
    }
    return null;
  }
  function reserveMergeApprovalCommand({threadId, runId, operationKey, decisionId, pr, sha, updateId, payload}) {
    const digest = payloadDigest({decisionId, pr, sha});
    return atomic(() => {
      const existing = lookupMergeApproval({threadId, runId, operationKey, decisionId, pr, sha});
      if (existing) return existing;
      db.prepare(`INSERT INTO merge_approval_commands(
        thread_id, run_id, operation_key, decision_id, pr, sha, update_id,
        payload_digest, payload_json, file_written, status, result_json, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,?,0,'pending',NULL,?)`)
        .run(threadId, runId, operationKey, decisionId, pr, sha, updateId, digest, JSON.stringify(payload), new Date().toISOString());
      return {matchedBy: 'created', row: mergeApprovalByUpdateId(updateId)};
    });
  }
  function markMergeApprovalFileWritten(updateId) {
    return atomic(() => {
      db.prepare("UPDATE merge_approval_commands SET file_written=1, updated_at=? WHERE update_id=? AND status='pending'")
        .run(new Date().toISOString(), updateId);
      return mergeApprovalByUpdateId(updateId);
    });
  }
  function cancelPendingMergeApproval(updateId) {
    return atomic(() => db.prepare("DELETE FROM merge_approval_commands WHERE update_id=? AND status='pending' AND file_written=0")
      .run(updateId).changes > 0);
  }
  function finishMergeApprovalCommand(updateId, status, result) {
    return atomic(() => {
      db.prepare(`UPDATE merge_approval_commands SET status=?, result_json=?, updated_at=?
        WHERE update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), updateId);
      const saved = mergeApprovalByUpdateId(updateId);
      if (!saved) throw new Error('合并批准裁决与原 Update 不符');
      return saved;
    });
  }
  function pendingMergeApprovalCommands(limit = 8) {
    if (!hasTable('merge_approval_commands')) return [];
    return db.prepare(`SELECT ${columns} FROM merge_approval_commands
      WHERE status='pending' ORDER BY updated_at, update_id LIMIT ?`).all(limit).map(decodeRow);
  }
  function deferMergeApprovalCommand(updateId) {
    db.prepare("UPDATE merge_approval_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  return {
    mergeApprovalCommand, mergeApprovalByDecision, mergeApprovalForCandidate, lookupMergeApproval,
    reserveMergeApprovalCommand, markMergeApprovalFileWritten, cancelPendingMergeApproval,
    finishMergeApprovalCommand, pendingMergeApprovalCommands, deferMergeApprovalCommand,
  };
}

export function reviewRiskAcceptanceStore(db, atomic, hasTable) {
  const columns = `thread_id AS threadId, run_id AS runId, operation_key AS operationKey,
    decision_id AS decisionId, sha, update_id AS updateId, payload_digest AS payloadDigest,
    payload_json AS payloadJson, status, result_json AS resultJson, updated_at AS updatedAt`;
  function decodeRow(row) {
    if (!row) return null;
    const {payloadJson, resultJson, ...rest} = row;
    return {
      ...rest,
      payload: JSON.parse(payloadJson),
      result: resultJson === null ? null : JSON.parse(resultJson),
    };
  }
  function reviewRiskAcceptanceCommand({threadId, runId, operationKey}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND operation_key=?`).get(threadId, runId, operationKey));
  }
  function reviewRiskAcceptanceByUpdateId(updateId) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands WHERE update_id=?`).get(updateId));
  }
  function reviewRiskAcceptanceByDecision({threadId, runId, decisionId}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND decision_id=?`).get(threadId, runId, decisionId));
  }
  function reviewRiskAcceptanceForCandidate({threadId, runId, sha}) {
    if (!hasTable('review_risk_acceptance_commands')) return null;
    return decodeRow(db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE thread_id=? AND run_id=? AND sha=? AND status IN ('pending','applied') LIMIT 1`)
      .get(threadId, runId, sha));
  }
  function lookupReviewRiskAcceptance({threadId, runId, operationKey, decisionId, sha, reason}) {
    const digest = payloadDigest({decisionId, sha, reason});
    const byKey = reviewRiskAcceptanceCommand({threadId, runId, operationKey});
    if (byKey) {
      if (byKey.payloadDigest !== digest || byKey.decisionId !== decisionId ||
          byKey.sha !== sha || byKey.payload.reason !== reason) {
        throw Object.assign(lifecycleConflict('操作键已用于不同的审查停损风险放行载荷'), {code: 'idempotency-payload-mismatch'});
      }
      return {matchedBy: 'operationKey', row: byKey};
    }
    const byDecision = reviewRiskAcceptanceByDecision({threadId, runId, decisionId});
    if (byDecision) {
      if (byDecision.sha !== sha) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的候选'), {code: 'review-risk-acceptance-conflict'});
      }
      if (byDecision.payloadDigest !== digest || byDecision.payload.reason !== reason) {
        throw Object.assign(lifecycleConflict('同一决定 ID 已用于不同的风险接受理由'), {code: 'review-risk-acceptance-conflict'});
      }
      return {matchedBy: 'decisionId', row: byDecision};
    }
    const forCandidate = reviewRiskAcceptanceForCandidate({threadId, runId, sha});
    if (forCandidate) {
      throw Object.assign(lifecycleConflict('当前候选已有原始风险接受决定'), {code: 'review-risk-acceptance-conflict'});
    }
    return null;
  }
  function reserveReviewRiskAcceptanceCommand({threadId, runId, operationKey, decisionId, sha, updateId, payload}) {
    const digest = payloadDigest({decisionId, sha, reason: payload.reason});
    return atomic(() => {
      const existing = lookupReviewRiskAcceptance({threadId, runId, operationKey, decisionId, sha, reason: payload.reason});
      if (existing) return existing;
      db.prepare(`INSERT INTO review_risk_acceptance_commands(
        thread_id, run_id, operation_key, decision_id, sha, update_id,
        payload_digest, payload_json, status, result_json, updated_at
      ) VALUES(?,?,?,?,?,?,?,?,'pending',NULL,?)`)
        .run(threadId, runId, operationKey, decisionId, sha, updateId, digest, JSON.stringify(payload), new Date().toISOString());
      return {matchedBy: 'created', row: reviewRiskAcceptanceByUpdateId(updateId)};
    });
  }
  function finishReviewRiskAcceptanceCommand(updateId, status, result) {
    return atomic(() => {
      db.prepare(`UPDATE review_risk_acceptance_commands SET status=?, result_json=?, updated_at=?
        WHERE update_id=? AND status='pending'`)
        .run(status, JSON.stringify(result), new Date().toISOString(), updateId);
      const saved = reviewRiskAcceptanceByUpdateId(updateId);
      if (!saved) throw new Error('审查停损风险放行裁决与原 Update 不符');
      return saved;
    });
  }
  function pendingReviewRiskAcceptanceCommands(limit = 8) {
    if (!hasTable('review_risk_acceptance_commands')) return [];
    return db.prepare(`SELECT ${columns} FROM review_risk_acceptance_commands
      WHERE status='pending' ORDER BY updated_at, update_id LIMIT ?`).all(limit).map(decodeRow);
  }
  function deferReviewRiskAcceptanceCommand(updateId) {
    db.prepare("UPDATE review_risk_acceptance_commands SET updated_at=? WHERE update_id=? AND status='pending'")
      .run(new Date().toISOString(), updateId);
  }
  return {
    reviewRiskAcceptanceCommand, reviewRiskAcceptanceByDecision, reviewRiskAcceptanceForCandidate,
    lookupReviewRiskAcceptance, reserveReviewRiskAcceptanceCommand, finishReviewRiskAcceptanceCommand,
    pendingReviewRiskAcceptanceCommands, deferReviewRiskAcceptanceCommand,
  };
}
