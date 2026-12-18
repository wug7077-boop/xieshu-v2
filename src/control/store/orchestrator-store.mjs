import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  ARTIFACT_KINDS,
  RUN_STATUSES,
  STEP_KINDS,
  TERMINAL_RUN_STATUSES,
  WAIT_KINDS,
  isReviewProtocolError,
  reviewProtocolWait,
  validateArtifactPayload,
  validateWaitResolution,
} from '../../platform/contracts/orchestration.mjs';
import { evaluateJoin, planCascadeCancel } from '../../domain/orchestrator-kernel.mjs';
import { COMMUNICATION_SCHEMA_VERSION, communicationThreadId } from '../../domain/communication.mjs';
import { threadJournal } from './threads.mjs';
import { atomicWrite, readSnapshot, repositoryKey } from './db.mjs';

const waitSchema = `CREATE TABLE IF NOT EXISTS run_waits (
  wait_id          TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id          TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN (
                     'approval','review_risk','review_protocol_error','user_input','children_join','agent_reply','resource_lock','timer','external_signal'
                   )),
  status           TEXT NOT NULL CHECK (status IN ('open','resolved','cancelled','expired')),
  binding_json     TEXT NOT NULL DEFAULT '{}',
  card_json        TEXT,
  resolution_json  TEXT,
  resolved_by      TEXT,
  expires_at       INTEGER,
  created_at       TEXT NOT NULL,
  resolved_at      TEXT
);
CREATE INDEX IF NOT EXISTS run_waits_open_idx ON run_waits(status, kind, run_id);`;

export const ORCHESTRATOR_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS runs (
  run_id           TEXT PRIMARY KEY,
  parent_run_id    TEXT REFERENCES runs(run_id) ON DELETE RESTRICT,
  root_run_id      TEXT NOT NULL,
  flow_type        TEXT NOT NULL,
  flow_version     INTEGER NOT NULL DEFAULT 1,
  repository       TEXT NOT NULL,
  external_ref     TEXT,
  thread_id        TEXT,
  status           TEXT NOT NULL CHECK (status IN (
                     'queued','running','waiting','cancelling','completed','failed','cancelled'
                   )),
  current_step     TEXT,
  priority         INTEGER NOT NULL DEFAULT 0,
  config_snapshot  TEXT NOT NULL DEFAULT '{}',
  context_json     TEXT NOT NULL DEFAULT '{}',
  error_json       TEXT,
  next_tick_at     INTEGER,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  finished_at      TEXT
);
CREATE INDEX IF NOT EXISTS runs_active_tick_idx
  ON runs(status, next_tick_at) WHERE status IN ('queued','running','waiting','cancelling');
CREATE INDEX IF NOT EXISTS runs_parent_idx ON runs(parent_run_id);
CREATE INDEX IF NOT EXISTS runs_root_idx ON runs(root_run_id);
CREATE INDEX IF NOT EXISTS runs_repo_ref_idx ON runs(repository, external_ref);

CREATE TABLE IF NOT EXISTS run_steps (
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  step_id          TEXT NOT NULL,
  label            TEXT NOT NULL,
  stage_group      TEXT,
  kind             TEXT NOT NULL CHECK (kind IN ('action','wait','fork','join','agent','compensate')),
  depends_on_json  TEXT NOT NULL DEFAULT '[]',
  compensate_step  TEXT,
  status           TEXT NOT NULL CHECK (status IN (
                     'pending','running','waiting','completed','failed','skipped','compensated'
                   )),
  attempt          INTEGER NOT NULL DEFAULT 0,
  max_attempts     INTEGER,
  pending_op_key   TEXT,
  pending_op_meta  TEXT,
  output_json      TEXT,
  error_json       TEXT,
  next_retry_at    INTEGER,
  started_at       TEXT,
  finished_at      TEXT,
  PRIMARY KEY (run_id, step_id)
);
CREATE INDEX IF NOT EXISTS run_steps_pending_idx ON run_steps(run_id, status);

${waitSchema}

CREATE TABLE IF NOT EXISTS run_artifacts (
  artifact_id      TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  root_run_id      TEXT NOT NULL,
  step_id          TEXT,
  name             TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN (
                     'checklist','pr','review','deploy','media','log','decision_card','data'
                   )),
  version          INTEGER NOT NULL DEFAULT 1,
  payload_json     TEXT NOT NULL,
  created_by       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  UNIQUE (run_id, name, version)
);
CREATE INDEX IF NOT EXISTS run_artifacts_root_idx ON run_artifacts(root_run_id, kind, created_at);

CREATE TABLE IF NOT EXISTS agent_sessions (
  handle_id        TEXT PRIMARY KEY,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  role             TEXT NOT NULL,
  session_id       TEXT NOT NULL,
  worktree_path    TEXT,
  workspace_key    TEXT,
  branch           TEXT,
  status           TEXT NOT NULL CHECK (status IN ('spawning','active','idle','stuck','stopped','released')),
  last_report_id   TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_sessions_run_idx ON agent_sessions(run_id, status);

CREATE TABLE IF NOT EXISTS resource_locks (
  resource_key     TEXT PRIMARY KEY,
  owner_run_id     TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  owner_session_id TEXT,
  mode             TEXT NOT NULL DEFAULT 'exclusive' CHECK (mode IN ('exclusive')),
  meta_json        TEXT NOT NULL DEFAULT '{}',
  acquired_at      TEXT NOT NULL,
  heartbeat_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS resource_locks_owner_idx ON resource_locks(owner_run_id);

CREATE TABLE IF NOT EXISTS run_events (
  event_seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id           TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  root_run_id      TEXT NOT NULL,
  step_id          TEXT,
  event_type       TEXT NOT NULL,
  summary          TEXT NOT NULL,
  data_json        TEXT NOT NULL DEFAULT '{}',
  created_at       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run_idx ON run_events(run_id, event_seq);
CREATE INDEX IF NOT EXISTS run_events_root_idx ON run_events(root_run_id, event_seq);
`;

// SQLite cannot extend a CHECK in place. Keep rowid ordering for waits
// resolved in the same millisecond, and leave historical decisions untouched.
export function migrateReviewProtocolWaits(db) {
  const legacy = () => {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='run_waits'").get();
    return row && !row.sql.includes("'review_protocol_error'");
  };
  if (!legacy()) return;
  atomicWrite(db, () => {
    if (!legacy()) return;
    db.exec(`ALTER TABLE run_waits RENAME TO run_waits_previous;
      DROP INDEX IF EXISTS run_waits_open_idx;
      ${waitSchema}
      INSERT INTO run_waits (rowid, wait_id, run_id, step_id, kind, status, binding_json,
        card_json, resolution_json, resolved_by, expires_at, created_at, resolved_at)
        SELECT rowid, wait_id, run_id, step_id, kind, status, binding_json,
          card_json, resolution_json, resolved_by, expires_at, created_at, resolved_at FROM run_waits_previous;
      DROP TABLE run_waits_previous;`);
    const open = db.prepare("SELECT * FROM run_waits WHERE status='open' AND kind='review_risk'").all();
    const update = db.prepare('UPDATE run_waits SET kind=?, binding_json=?, card_json=? WHERE wait_id=?');
    for (const row of open) {
      const wait = decodeWait(row);
      if (wait.kind === 'review_protocol_error') {
        update.run(wait.kind, JSON.stringify(wait.binding), JSON.stringify(wait.card), wait.waitId);
      }
    }
  });
}

const jsonOrNull = value => (value == null ? null : JSON.parse(value));

function decodeRun(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    parentRunId: row.parent_run_id,
    rootRunId: row.root_run_id,
    flowType: row.flow_type,
    flowVersion: row.flow_version,
    repository: row.repository,
    externalRef: row.external_ref,
    threadId: row.thread_id,
    status: row.status,
    currentStep: row.current_step,
    priority: row.priority,
    configSnapshot: JSON.parse(row.config_snapshot),
    context: JSON.parse(row.context_json),
    error: jsonOrNull(row.error_json),
    nextTickAt: row.next_tick_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  };
}

function decodeStep(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    stepId: row.step_id,
    label: row.label,
    stageGroup: row.stage_group,
    kind: row.kind,
    dependsOn: JSON.parse(row.depends_on_json),
    compensateStep: row.compensate_step,
    status: row.status,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    pendingOpKey: row.pending_op_key,
    pendingOpMeta: jsonOrNull(row.pending_op_meta),
    output: jsonOrNull(row.output_json),
    error: jsonOrNull(row.error_json),
    nextRetryAt: row.next_retry_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function decodeWait(row) {
  if (!row) return null;
  const wait = {
    waitId: row.wait_id,
    runId: row.run_id,
    stepId: row.step_id,
    kind: row.kind,
    status: row.status,
    binding: JSON.parse(row.binding_json),
    card: jsonOrNull(row.card_json),
    resolution: jsonOrNull(row.resolution_json),
    resolvedBy: row.resolved_by,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  };
  // Also support read-only views before migration and old daemons still
  // writing during an upgrade. Resolved waits keep their original identity.
  if (wait.status === 'open' && wait.kind === 'review_risk' && isReviewProtocolError(wait)) {
    return {...wait, ...reviewProtocolWait({...wait.binding, code:'legacy-review-error'})};
  }
  return wait;
}

function decodeArtifact(row) {
  if (!row) return null;
  return {
    artifactId: row.artifact_id,
    runId: row.run_id,
    rootRunId: row.root_run_id,
    stepId: row.step_id,
    name: row.name,
    kind: row.kind,
    version: row.version,
    payload: JSON.parse(row.payload_json),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

function decodeSession(row) {
  if (!row) return null;
  return {
    handleId: row.handle_id,
    runId: row.run_id,
    role: row.role,
    sessionId: row.session_id,
    worktreePath: row.worktree_path,
    workspaceKey: row.workspace_key,
    branch: row.branch,
    status: row.status,
    lastReportId: row.last_report_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function decodeLock(row) {
  if (!row) return null;
  return {
    resourceKey: row.resource_key,
    ownerRunId: row.owner_run_id,
    ownerSessionId: row.owner_session_id,
    mode: row.mode,
    meta: JSON.parse(row.meta_json),
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
  };
}

function decodeEvent(row) {
  if (!row) return null;
  return {
    eventSeq: row.event_seq,
    runId: row.run_id,
    rootRunId: row.root_run_id,
    stepId: row.step_id,
    eventType: row.event_type,
    summary: row.summary,
    data: JSON.parse(row.data_json),
    createdAt: row.created_at,
  };
}

/**
 * SQLite RunStore implementation (7 kernel tables).
 * Designed with clean standard SQL so a future PostgresRunStore can drop in with zero caller changes.
 */
export function orchestratorStoreForConnection(db, { readOnly = false, now = () => Date.now() } = {}) {
  const atomic = action => atomicWrite(db, action);
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const iso = () => new Date(now()).toISOString();

  const journal = hasTable('communication_threads') && threadJournal(db, {
    readOnly, hasTable, decode: row => row ? JSON.parse(row.data) : null,
  });

  function notifyThread({ eventSeq, eventType, runId, stepId, data, createdAt }) {
    if (!journal) return;
    let phase;
    if (eventType === 'run.escalated') phase = 'agent-escalated';
    else if (['approval', 'review_risk', 'review_protocol_error', 'user_input'].includes(data.kind)) {
      if (eventType === 'wait.opened') phase = data.kind + '-opened';
      if (eventType === 'wait.resolved') {
        const action = data.resolution.action;
        const result = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : 'resolved';
        phase = data.kind + '-' + result;
      }
    }
    if (!phase) return;
    const run = getRun(runId);
    const thread = run.threadId && journal.communicationThread(run.threadId);
    if (!thread?.sessionId || thread.releasedAt || thread.mergedDelivery || thread.repository !== run.repository) return;
    if (run.flowType === 'single-pr-delivery' && thread.issue !== run.context.issue) return;
    const delivery = { runId, phase, state: 'active' };
    journal.appendCommunicationEvent({
      schemaVersion: COMMUNICATION_SCHEMA_VERSION, eventId: randomUUID(), type: 'delivery.changed',
      threadId: run.threadId, sequence: journal.communicationLastSequence(run.threadId) + 1,
      operationKey: 'orchestration-' + eventSeq, at: createdAt, actor: { role: 'control' },
      content: { eventSeq, stepId, waitId: data.waitId, delivery }, delivery,
    });
  }

  function appendEvent({ runId, rootRunId, stepId = null, eventType, summary, data = {} }) {
    if (!db.isTransaction) return atomic(() => appendEvent({ runId, rootRunId, stepId, eventType, summary, data }));
    const createdAt = iso();
    const root = rootRunId ?? getRun(runId)?.rootRunId ?? runId;
    const { lastInsertRowid } = db.prepare(`
      INSERT INTO run_events (run_id, root_run_id, step_id, event_type, summary, data_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(runId, root, stepId, eventType, summary, JSON.stringify(data), createdAt);
    const event = { eventSeq: Number(lastInsertRowid), runId, rootRunId: root, stepId, eventType, summary, data, createdAt };
    notifyThread(event);
    return event;
  }

  function getRun(runId) {
    if (readOnly && !hasTable('runs')) return null;
    return decodeRun(db.prepare('SELECT * FROM runs WHERE run_id=?').get(runId));
  }

  function listRuns({ repository, threadId, status, rootOnly = false, parentRunId, rootRunId, limit = 100, qualityOnly = false, issueNumber } = {}) {
    if (readOnly && !hasTable('runs')) return [];
    const where = [];
    const args = [];
    if (repository) { where.push('repository=?'); args.push(repositoryKey(repository)); }
    if (status) {
      const list = Array.isArray(status) ? status : [status];
      where.push(`status IN (${list.map(() => '?').join(',')})`);
      args.push(...list);
    }
    if (threadId !== undefined) { where.push('thread_id=?'); args.push(threadId); }
    if (rootOnly) where.push('parent_run_id IS NULL');
    if (qualityOnly) where.push("run_id GLOB 'qc-*' AND json_type(config_snapshot,'$.qualityTask')='object'");
    if (issueNumber !== undefined) {
      where.push("(external_ref=? OR (flow_type='single-pr-delivery' AND json_extract(context_json,'$.issue')=?))");
      args.push('issue:'+issueNumber,issueNumber);
    }
    if (parentRunId !== undefined) { where.push('parent_run_id=?'); args.push(parentRunId); }
    if (rootRunId !== undefined) { where.push('root_run_id=?'); args.push(rootRunId); }
    const sql = `SELECT * FROM runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY ${qualityOnly ? 'updated_at DESC, run_id' : 'priority DESC, created_at DESC'} LIMIT ?`;
    return db.prepare(sql).all(...args, limit).map(decodeRun);
  }

  function createRun({
    runId = randomUUID(),
    parentRunId = null,
    flowType,
    flowVersion = 1,
    repository,
    externalRef = null,
    threadId = null,
    status = 'queued',
    currentStep = null,
    priority = 0,
    configSnapshot = {},
    context = {},
    steps = [],
    nextTickAt = 0,
  }) {
    if (!RUN_STATUSES.includes(status)) throw new TypeError(`无效 Run 状态：${status}`);
    return atomic(() => {
      const parent = parentRunId ? getRun(parentRunId) : null;
      if (parentRunId && !parent) throw new Error(`父 Run 不存在：${parentRunId}`);
      if (parent && parent.repository !== repositoryKey(repository)) {
        throw Object.assign(new Error('子任务必须属于父任务仓库'), { status: 403, code: 'scope-denied' });
      }
      // Only the canonical issue thread can be inferred. Never pick a sibling container by issue number.
      if (journal && !threadId && !parent && flowType === 'single-pr-delivery' &&
          Number.isSafeInteger(context.issue) && context.issue > 0 && externalRef === 'issue:' + context.issue) {
        const id = communicationThreadId(repository, {issue: context.issue}).threadId;
        const thread = journal.communicationThread(id);
        if (thread?.sessionId && thread.issue === context.issue && thread.repository === repositoryKey(repository) &&
            !thread.releasedAt && !thread.mergedDelivery) threadId = id;
      }
      const rootRunId = parent ? parent.rootRunId : runId;
      const createdAt = iso();
      db.prepare(`
        INSERT INTO runs (
          run_id, parent_run_id, root_run_id, flow_type, flow_version, repository,
          external_ref, thread_id, status, current_step, priority, config_snapshot,
          context_json, next_tick_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        runId, parentRunId, rootRunId, flowType, flowVersion, repositoryKey(repository),
        externalRef, threadId, status, currentStep, priority,
        JSON.stringify(configSnapshot), JSON.stringify(context), nextTickAt, createdAt, createdAt,
      );
      for (const step of steps) upsertStep({ ...step, runId });
      appendEvent({
        runId, rootRunId, eventType: 'run.created',
        summary: `创建流程 ${flowType}${externalRef ? ` (${externalRef})` : ''}`,
        data: { flowType, flowVersion, parentRunId, externalRef },
      });
      return getRun(runId);
    });
  }

  function updateRun(runId, patch) {
    return atomic(() => {
      const current = getRun(runId);
      if (!current) throw new Error(`Run 不存在：${runId}`);
      const next = { ...current, ...patch };
      if (!RUN_STATUSES.includes(next.status)) throw new TypeError(`无效 Run 状态：${next.status}`);
      const updatedAt = iso();
      const finishedAt = ['completed', 'failed', 'cancelled'].includes(next.status)
        ? (next.finishedAt ?? updatedAt)
        : next.finishedAt;
      db.prepare(`
        UPDATE runs SET status=?, current_step=?, priority=?, context_json=?, error_json=?,
          next_tick_at=?, updated_at=?, finished_at=?
        WHERE run_id=?
      `).run(
        next.status, next.currentStep, next.priority, JSON.stringify(next.context ?? {}),
        next.error == null ? null : JSON.stringify(next.error),
        next.nextTickAt ?? null, updatedAt, finishedAt ?? null, runId,
      );
      return getRun(runId);
    });
  }

  function recoverInterruptedSteps() {
    // Boot recovery is independent of display pagination and scheduler capacity.
    const candidates = db.prepare(`
      SELECT run_id, root_run_id, status FROM runs
      WHERE status IN ('queued','running','waiting','cancelling')
        AND (status='cancelling' OR EXISTS (
          SELECT 1 FROM run_steps WHERE run_steps.run_id=runs.run_id AND run_steps.status='running'
        ))
    `).all();
    const reset = db.prepare("UPDATE run_steps SET status='pending', next_retry_at=0 WHERE run_id=? AND status='running'");
    const wake = db.prepare('UPDATE runs SET status=?, next_tick_at=0, updated_at=? WHERE run_id=?');
    for (const run of candidates) {
      atomic(() => {
        if (run.status === 'cancelling') {
          wake.run('cancelling', iso(), run.run_id);
          return;
        }
        reset.run(run.run_id);
        wake.run('running', iso(), run.run_id);
        appendEvent({
          runId: run.run_id, rootRunId: run.root_run_id, eventType: 'run.recovered',
          summary: '守护进程重启后恢复中断步骤（保留原幂等键对账）',
        });
      });
    }
  }

  function claimRunnableRuns(nowMs = now(), limit = 20) {
    if (readOnly && !hasTable('runs')) return [];
    return db.prepare(`
      SELECT * FROM runs
      WHERE (status IN ('queued','running','cancelling') AND (next_tick_at IS NULL OR next_tick_at <= ?))
         OR (status = 'waiting' AND next_tick_at IS NOT NULL AND next_tick_at <= ?)
      ORDER BY priority DESC, COALESCE(next_tick_at, 0) ASC, created_at ASC
      LIMIT ?
    `).all(nowMs, nowMs, limit).map(decodeRun);
  }

  function upsertStep({
    runId, stepId, label, stageGroup = null, kind = 'action', dependsOn = [],
    compensateStep = null, status = 'pending', attempt = 0, maxAttempts = null,
    pendingOpKey = null, pendingOpMeta = null, output = null, error = null,
    nextRetryAt = null, startedAt = null, finishedAt = null,
  }) {
    if (!STEP_KINDS.includes(kind)) throw new TypeError(`无效步骤类型：${kind}`);
    db.prepare(`
      INSERT INTO run_steps (
        run_id, step_id, label, stage_group, kind, depends_on_json, compensate_step,
        status, attempt, max_attempts, pending_op_key, pending_op_meta, output_json,
        error_json, next_retry_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, step_id) DO UPDATE SET
        label=excluded.label, stage_group=excluded.stage_group, kind=excluded.kind,
        depends_on_json=excluded.depends_on_json, compensate_step=excluded.compensate_step,
        status=excluded.status, attempt=excluded.attempt, max_attempts=excluded.max_attempts,
        pending_op_key=excluded.pending_op_key, pending_op_meta=excluded.pending_op_meta,
        output_json=excluded.output_json, error_json=excluded.error_json,
        next_retry_at=excluded.next_retry_at, started_at=excluded.started_at, finished_at=excluded.finished_at
    `).run(
      runId, stepId, label, stageGroup, kind, JSON.stringify(dependsOn), compensateStep,
      status, attempt, maxAttempts, pendingOpKey,
      pendingOpMeta == null ? null : JSON.stringify(pendingOpMeta),
      output == null ? null : JSON.stringify(output),
      error == null ? null : JSON.stringify(error),
      nextRetryAt, startedAt, finishedAt,
    );
    return getStep(runId, stepId);
  }

  function getStep(runId, stepId) {
    if (readOnly && !hasTable('run_steps')) return null;
    return decodeStep(db.prepare('SELECT * FROM run_steps WHERE run_id=? AND step_id=?').get(runId, stepId));
  }

  function getSteps(runId) {
    if (readOnly && !hasTable('run_steps')) return [];
    return db.prepare('SELECT * FROM run_steps WHERE run_id=? ORDER BY rowid ASC').all(runId).map(decodeStep);
  }

  function openWait({ waitId = randomUUID(), runId, stepId, kind, binding = {}, card = null, expiresAt = null }) {
    if (!WAIT_KINDS.includes(kind)) throw new TypeError(`无效 Wait 类型：${kind}`);
    return atomic(() => {
      const createdAt = iso();
      db.prepare(`
        INSERT INTO run_waits (wait_id, run_id, step_id, kind, status, binding_json, card_json, expires_at, created_at)
        VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?)
      `).run(waitId, runId, stepId, kind, JSON.stringify(binding), card == null ? null : JSON.stringify(card), expiresAt, createdAt);
      const run = getRun(runId);
      if (card) {
        appendArtifact({
          runId, rootRunId: run.rootRunId, stepId, name: 'decision:' + waitId,
          kind: 'decision_card', payload: { ...card, waitId }, createdBy: 'kernel',
        });
      }
      appendEvent({
        runId, rootRunId: run.rootRunId, stepId, eventType: 'wait.opened',
        summary: `等待 ${kind} (${card?.title ?? stepId})`,
        data: { waitId, kind, binding },
      });
      return getWait(waitId);
    });
  }

  function getWait(waitId) {
    if (readOnly && !hasTable('run_waits')) return null;
    return decodeWait(db.prepare('SELECT * FROM run_waits WHERE wait_id=?').get(waitId));
  }

  function listOpenWaits({ runId, kind } = {}) {
    if (readOnly && !hasTable('run_waits')) return [];
    const where = ["status='open'"];
    const args = [];
    if (runId) { where.push('run_id=?'); args.push(runId); }
    if (kind === 'review_protocol_error') where.push("kind IN ('review_protocol_error','review_risk')");
    else if (kind) { where.push('kind=?'); args.push(kind); }
    return db.prepare(`SELECT * FROM run_waits WHERE ${where.join(' AND ')} ORDER BY created_at ASC`)
      .all(...args).map(decodeWait).filter(wait => !kind || wait.kind === kind);
  }

  function latestResolvedWait(runId, stepId) {
    if (readOnly && !hasTable('run_waits')) return null;
    return decodeWait(db.prepare(
      "SELECT * FROM run_waits WHERE run_id=? AND step_id=? AND status='resolved' ORDER BY resolved_at DESC, rowid DESC LIMIT 1",
    ).get(runId, stepId));
  }

  function expireWait(waitId, at = now()) {
    return atomic(() => {
      const wait = getWait(waitId);
      if (!wait || wait.status !== 'open') return null;
      const resolvedAt = new Date(at).toISOString();
      const { changes } = db.prepare(`
        UPDATE run_waits SET status='expired', resolution_json=?, resolved_by='timer', resolved_at=?
        WHERE wait_id=? AND status='open'
      `).run(JSON.stringify({ expired: true, at }), resolvedAt, waitId);
      if (changes === 0) return null;
      const run = getRun(wait.runId);
      if (run && ['waiting', 'queued', 'running'].includes(run.status)) {
        updateRun(run.runId, { status: 'running', nextTickAt: 0 });
      }
      appendEvent({
        runId: wait.runId, rootRunId: run?.rootRunId ?? wait.runId, stepId: wait.stepId,
        eventType: 'wait.expired',
        summary: `等待已超时 ${wait.kind}`,
        data: { waitId, kind: wait.kind, at },
      });
      return getWait(waitId);
    });
  }

  function resolveWait(waitId, resolution, resolvedBy = 'human') {
    return atomic(() => {
      const wait = getWait(waitId);
      if (!wait) throw Object.assign(new Error(`等待项不存在：${waitId}`), { status: 404, code: 'wait-not-found' });
      const check = validateWaitResolution(wait, resolution);
      if (!check.valid) throw Object.assign(new Error(check.reason), { status: 409, code: 'invalid-wait-resolution' });
      if (isReviewProtocolError(wait) && resolution.action === 'retry') {
        const run = getRun(wait.runId);
        if (run?.status !== 'waiting' || run.currentStep !== 'reviewing' ||
            run.repository !== wait.binding.repository || run.context.sha !== wait.binding.sha) {
          throw Object.assign(new Error('审查任务或候选已变化，请重新核对'), {status:409, code:'invalid-wait-resolution'});
        }
      }
      return recordResolution(wait, resolution, resolvedBy);
    });
  }

  function readJoin(wait) {
    if (wait?.kind !== 'children_join' || !Array.isArray(wait.binding?.childRunIds)) return null;
    const { childRunIds, policy, failFast } = wait.binding;
    const children = childRunIds.map(getRun);
    if (children.some(child => child?.parentRunId !== wait.runId)) return null;
    return { children, outcome: evaluateJoin(policy, children, { failFast }) };
  }

  // There is no caller-provided verdict or actor on this path.
  function reconcileKernelWait(waitId) {
    return atomic(() => {
      const wait = getWait(waitId);
      if (wait?.status !== 'open') return [];
      if (wait.kind === 'resource_lock') {
        const resourceKey = wait.binding?.resourceKey;
        const holder = resourceKey && getLock(resourceKey);
        if (resourceKey && (!holder || holder.ownerRunId === wait.runId)) {
          recordResolution(wait, { resourceKey, released: true, recovered: true }, 'kernel');
        }
        return [];
      }
      const join = readJoin(wait);
      if (!join?.outcome.settled) return [];
      recordResolution(wait, join.outcome, 'kernel');
      return join.children.filter(child => !TERMINAL_RUN_STATUSES.has(child.status)).map(child => child.runId);
    });
  }

  function recordResolution(wait, resolution, resolvedBy) {
    const { waitId } = wait;
    const resolvedAt = iso();
    db.prepare(`
      UPDATE run_waits SET status='resolved', resolution_json=?, resolved_by=?, resolved_at=?
      WHERE wait_id=? AND status='open'
    `).run(JSON.stringify(resolution), resolvedBy, resolvedAt, waitId);
    const run = getRun(wait.runId);
    if (run && ['waiting', 'queued', 'running'].includes(run.status)) {
      updateRun(run.runId, { status: 'running', nextTickAt: 0 });
    }
    appendEvent({
      runId: wait.runId, rootRunId: run.rootRunId, stepId: wait.stepId,
      eventType: 'wait.resolved',
      summary: `已处理 ${wait.kind} (${resolution.action ?? 'resolved'})`,
      data: { waitId, kind: wait.kind, resolvedBy, resolution },
    });
    return { wait: getWait(waitId), run: getRun(wait.runId) };
  }

  function cancelOpenWaits(runId, kinds = null) {
    return atomic(() => {
      const open = listOpenWaits({ runId }).filter(wait => !kinds || kinds.includes(wait.kind));
      const nowIso = iso();
      for (const wait of open) {
        db.prepare("UPDATE run_waits SET status='cancelled', resolved_at=? WHERE wait_id=? AND status='open'")
          .run(nowIso, wait.waitId);
      }
      return open.map(wait => wait.waitId);
    });
  }

  function appendArtifact({ artifactId = randomUUID(), runId, rootRunId, stepId = null, name, kind, payload, createdBy = 'kernel' }) {
    if (!ARTIFACT_KINDS.includes(kind)) throw new TypeError(`无效产物类型：${kind}`);
    validateArtifactPayload(kind, payload);
    return atomic(() => {
      const root = rootRunId ?? getRun(runId)?.rootRunId ?? runId;
      const latest = db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM run_artifacts WHERE run_id=? AND name=?')
        .get(runId, name);
      const version = Number(latest.version) + 1;
      const createdAt = iso();
      db.prepare(`
        INSERT INTO run_artifacts (artifact_id, run_id, root_run_id, step_id, name, kind, version, payload_json, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(artifactId, runId, root, stepId, name, kind, version, JSON.stringify(payload), createdBy, createdAt);
      appendEvent({
        runId, rootRunId: root, stepId, eventType: 'artifact.recorded',
        summary: `记录产物 ${name} (${kind} v${version})`,
        data: { artifactId, name, kind, version },
      });
      return decodeArtifact(db.prepare('SELECT * FROM run_artifacts WHERE artifact_id=?').get(artifactId));
    });
  }

  function listArtifacts(rootRunId, { runId, kind, name } = {}) {
    if (readOnly && !hasTable('run_artifacts')) return [];
    const where = ['root_run_id=?'];
    const args = [rootRunId];
    if (runId) { where.push('run_id=?'); args.push(runId); }
    if (kind) { where.push('kind=?'); args.push(kind); }
    if (name) { where.push('name=?'); args.push(name); }
    return db.prepare(`SELECT * FROM run_artifacts WHERE ${where.join(' AND ')} ORDER BY created_at ASC, version ASC`)
      .all(...args).map(decodeArtifact);
  }

  function latestArtifact(runId, name) {
    if (readOnly && !hasTable('run_artifacts')) return null;
    return decodeArtifact(db.prepare(
      'SELECT * FROM run_artifacts WHERE run_id=? AND name=? ORDER BY version DESC LIMIT 1',
    ).get(runId, name));
  }

  function upsertAgentSession({
    handleId = randomUUID(), runId, role, sessionId, worktreePath = null,
    workspaceKey = null, branch = null, status = 'active', lastReportId = null,
  }) {
    const timestamp = iso();
    db.prepare(`
      INSERT INTO agent_sessions (handle_id, run_id, role, session_id, worktree_path, workspace_key, branch, status, last_report_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(handle_id) DO UPDATE SET
        session_id=excluded.session_id, worktree_path=excluded.worktree_path, workspace_key=excluded.workspace_key,
        branch=excluded.branch, status=excluded.status, last_report_id=excluded.last_report_id, updated_at=excluded.updated_at
    `).run(handleId, runId, role, sessionId, worktreePath, workspaceKey, branch, status, lastReportId, timestamp, timestamp);
    return decodeSession(db.prepare('SELECT * FROM agent_sessions WHERE handle_id=?').get(handleId));
  }

  function listAgentSessions(runId) {
    if (readOnly && !hasTable('agent_sessions')) return [];
    const sql = runId
      ? 'SELECT * FROM agent_sessions WHERE run_id=? ORDER BY created_at ASC'
      : 'SELECT * FROM agent_sessions ORDER BY created_at ASC';
    return (runId ? db.prepare(sql).all(runId) : db.prepare(sql).all()).map(decodeSession);
  }

  // An unacknowledged launch occupies its slot across restarts. Persisting the
  // session clears its launch marker in the same transaction.
  function agentSlotOwners() {
    return db.prepare(`
      SELECT run_id FROM agent_sessions WHERE status IN ('spawning','active')
      UNION ALL
      SELECT r.run_id FROM runs r JOIN run_steps s ON s.run_id=r.run_id AND s.step_id=r.current_step
      WHERE r.status IN ('running','queued','waiting','cancelling') AND s.pending_op_key IS NOT NULL
        AND json_type(s.pending_op_meta, '$.sessionLaunch')='object'
    `).all().map(row => row.run_id);
  }

  function countActiveAgentSessions(repository = null) {
    if (readOnly && !hasTable('agent_sessions')) return 0;
    if (!repository) {
      return db.prepare("SELECT COUNT(*) AS count FROM agent_sessions WHERE status IN ('spawning','active')").get().count;
    }
    return db.prepare(`
      SELECT COUNT(*) AS count FROM agent_sessions s JOIN runs r USING(run_id)
      WHERE r.repository=? AND s.status IN ('spawning','active')
    `).get(repositoryKey(repository)).count;
  }

  function acquireLock(resourceKey, ownerRunId, { ownerSessionId = null, meta = {} } = {}) {
    return atomic(() => {
      const existing = decodeLock(db.prepare('SELECT * FROM resource_locks WHERE resource_key=?').get(resourceKey));
      const timestamp = iso();
      if (existing) {
        if (existing.ownerRunId === ownerRunId) {
          db.prepare('UPDATE resource_locks SET heartbeat_at=?, owner_session_id=COALESCE(?, owner_session_id) WHERE resource_key=?')
            .run(timestamp, ownerSessionId, resourceKey);
          return { acquired: true, lock: decodeLock(db.prepare('SELECT * FROM resource_locks WHERE resource_key=?').get(resourceKey)) };
        }
        return { acquired: false, holder: existing };
      }
      db.prepare(`
        INSERT INTO resource_locks (resource_key, owner_run_id, owner_session_id, mode, meta_json, acquired_at, heartbeat_at)
        VALUES (?, ?, ?, 'exclusive', ?, ?, ?)
      `).run(resourceKey, ownerRunId, ownerSessionId, JSON.stringify(meta), timestamp, timestamp);
      return { acquired: true, lock: decodeLock(db.prepare('SELECT * FROM resource_locks WHERE resource_key=?').get(resourceKey)) };
    });
  }

  function wakeLockWaiters(releasedKeys) {
    if (!releasedKeys.length) return [];
    const woken = [];
    for (const wait of listOpenWaits({ kind: 'resource_lock' })) {
      if (!releasedKeys.includes(wait.binding?.resourceKey)) continue;
      db.prepare("UPDATE run_waits SET status='resolved', resolution_json=?, resolved_by='kernel', resolved_at=? WHERE wait_id=?")
        .run(JSON.stringify({ resourceKey: wait.binding.resourceKey, released: true }), iso(), wait.waitId);
      const run = getRun(wait.runId);
      if (run && ['waiting', 'queued'].includes(run.status)) {
        updateRun(run.runId, { status: 'running', nextTickAt: 0 });
        woken.push(run.runId);
      }
    }
    return woken;
  }

  function getLock(resourceKey) {
    if (readOnly && !hasTable('resource_locks')) return null;
    return decodeLock(db.prepare('SELECT * FROM resource_locks WHERE resource_key=?').get(resourceKey));
  }

  function releaseLock(resourceKey, ownerRunId, { ownerSessionId = null } = {}) {
    return atomic(() => {
      const { changes } = ownerSessionId != null
        ? db.prepare('DELETE FROM resource_locks WHERE resource_key=? AND owner_run_id=? AND owner_session_id=?')
            .run(resourceKey, ownerRunId, ownerSessionId)
        : db.prepare('DELETE FROM resource_locks WHERE resource_key=? AND owner_run_id=?')
            .run(resourceKey, ownerRunId);
      const wokenRunIds = changes > 0 ? wakeLockWaiters([resourceKey]) : [];
      return { released: changes > 0, wokenRunIds };
    });
  }

  function releaseLocksByRun(runId) {
    return atomic(() => {
      const keys = db.prepare('SELECT resource_key FROM resource_locks WHERE owner_run_id=?')
        .all(runId).map(row => row.resource_key);
      if (!keys.length) return { count: 0, keys: [], wokenRunIds: [] };
      db.prepare('DELETE FROM resource_locks WHERE owner_run_id=?').run(runId);
      const wokenRunIds = wakeLockWaiters(keys);
      return { count: keys.length, keys, wokenRunIds };
    });
  }

  function listLocks(prefix = null) {
    if (readOnly && !hasTable('resource_locks')) return [];
    if (!prefix) return db.prepare('SELECT * FROM resource_locks ORDER BY acquired_at ASC').all().map(decodeLock);
    return db.prepare('SELECT * FROM resource_locks WHERE resource_key LIKE ? ORDER BY acquired_at ASC')
      .all(prefix + '%').map(decodeLock);
  }

  function pendingSessionLaunch(run) {
    const step = run.currentStep && getStep(run.runId, run.currentStep);
    return step?.pendingOpKey && step.pendingOpMeta?.sessionLaunch ? step : null;
  }

  function liveSessions(runId) {
    return listAgentSessions(runId).filter(session => !['released', 'stopped'].includes(session.status));
  }

  function finishCancellation(runId) {
    return atomic(() => {
      const run = getRun(runId);
      if (run.status !== 'cancelling' || pendingSessionLaunch(run) || liveSessions(runId).length ||
          listRuns({ parentRunId: runId, status: 'cancelling', limit: 1 }).length) return null;
      const { actor, reason, cascadeFrom } = run.error;
      const { wokenRunIds } = releaseLocksByRun(runId);
      updateRun(runId, { status: 'cancelled', error: { reason, actor }, nextTickAt: null });
      appendEvent({
        runId, rootRunId: run.rootRunId, eventType: 'run.cancelled',
        summary: `流程已取消（${reason}）`, data: { actor, reason, cascadeFrom },
      });
      return wokenRunIds;
    });
  }

  function cancelRunTree(targetRunId, { actor = 'human', reason = 'cancelled-by-operator', inFlight = new Set() } = {}) {
    return atomic(() => {
      const target = getRun(targetRunId);
      if (!target) throw Object.assign(new Error(`Run 不存在：${targetRunId}`), { status: 404, code: 'run-not-found' });
      const family = db.prepare(`
        SELECT run_id AS runId, parent_run_id AS parentRunId, status FROM runs
        WHERE root_run_id=? ORDER BY priority DESC, created_at DESC
      `).all(target.rootRunId);
      const toCancel = planCascadeCancel(family, targetRunId);
      const wokenRunIds = [], cancelledRunIds = [], cancellingRunIds = [];
      const timestamp = iso();
      // Finish leaves first. A parent cannot report cancellation before its live children.
      for (const runId of toCancel.reverse()) {
        cancelOpenWaits(runId);
        db.prepare(`UPDATE run_steps SET status='skipped', finished_at=? WHERE run_id=?
          AND status IN ('pending','running','waiting') AND step_id NOT GLOB 'cleanup:review:*'`)
          .run(timestamp, runId);
        updateRun(runId, { status: 'cancelling', error: { reason, actor, cascadeFrom: targetRunId }, nextTickAt: 0 });
        const woken = inFlight.has(runId) ? null : finishCancellation(runId);
        if (woken === null) cancellingRunIds.push(runId);
        else { cancelledRunIds.push(runId); wokenRunIds.push(...woken); }
      }
      return { cancelledRunIds, cancellingRunIds, wokenRunIds };
    });
  }

  function readEventsAfter(afterSeq = 0, { rootRunId, runId } = {}, limit = 200) {
    if (readOnly && !hasTable('run_events')) return [];
    const where = ['event_seq > ?'];
    const args = [afterSeq];
    if (rootRunId) { where.push('root_run_id=?'); args.push(rootRunId); }
    if (runId) { where.push('run_id=?'); args.push(runId); }
    return db.prepare(`SELECT * FROM run_events WHERE ${where.join(' AND ')} ORDER BY event_seq ASC LIMIT ?`)
      .all(...args, limit).map(decodeEvent);
  }

  function latestEventSeq() {
    if (readOnly && !hasTable('run_events')) return 0;
    return Number(db.prepare('SELECT COALESCE(MAX(event_seq), 0) AS seq FROM run_events').get().seq);
  }

  function runTreeView(runId) {
    return readSnapshot(db, () => {
      const target = getRun(runId);
      if (!target) return null;
      const runs = listRuns({ rootRunId: target.rootRunId, limit: 500 });
      const stepsByRun = Object.fromEntries(runs.map(r => [r.runId, getSteps(r.runId)]));
      const waitsByRun = Object.fromEntries(runs.map(r => [r.runId,
        db.prepare('SELECT * FROM run_waits WHERE run_id=? ORDER BY created_at ASC').all(r.runId).map(decodeWait),
      ]));
      const artifacts = listArtifacts(target.rootRunId);
      const sessions = runs.flatMap(r => listAgentSessions(r.runId));
      const locks = listLocks().filter(lock => runs.some(r => r.runId === lock.ownerRunId));
      const events = readEventsAfter(0, { rootRunId: target.rootRunId }, 500);
      return { rootRunId: target.rootRunId, target, runs, stepsByRun, waitsByRun, artifacts, sessions, locks, events };
    });
  }

  return {
    transaction: atomic,
    readSnapshot: fn => readSnapshot(db, fn),
    createRun, getRun, listRuns, updateRun, recoverInterruptedSteps, claimRunnableRuns,
    upsertStep, getStep, getSteps,
    openWait, getWait, listOpenWaits, latestResolvedWait, expireWait, resolveWait, cancelOpenWaits, readJoin, reconcileKernelWait,
    appendArtifact, listArtifacts, latestArtifact,
    upsertAgentSession, listAgentSessions, countActiveAgentSessions, agentSlotOwners,
    // Cleanup can outlive the business Run. Rotate the unconfirmed entries.
    reviewCleanupQueue(limit = 10) {
      return db.prepare(`SELECT * FROM run_steps WHERE status='waiting' AND step_id GLOB 'cleanup:review:*'
        ORDER BY coalesce(next_retry_at,0),rowid LIMIT ?`).all(limit).map(decodeStep);
    },
    acquireLock, getLock, releaseLock, releaseLocksByRun, listLocks,
    cancelRunTree, finishCancellation, liveSessions, pendingSessionLaunch,
    appendEvent, readEventsAfter, latestEventSeq,
    runTreeView,
  };
}

export function openOrchestratorStore(filename, { readOnly = false, initialize = true, now } = {}) {
  if (!readOnly && initialize && filename !== ':memory:') {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(filename, { timeout: 5000, readOnly });
  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (!readOnly && filename !== ':memory:' && db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' &&
        (!initialize || db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete')) {
      throw new Error('编排库必须使用 DELETE 日志模式');
    }
    if (!readOnly && initialize) {
      db.exec(ORCHESTRATOR_SCHEMA_DDL);
      migrateReviewProtocolWaits(db);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    close: () => db.close(),
    ...orchestratorStoreForConnection(db, { readOnly, now }),
  };
}
