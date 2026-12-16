import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readDeliveryCodeGovernanceSummary } from './code-governance-evidence.mjs';

const SAFE_ID = /^[a-zA-Z0-9][\w.:-]{0,127}$/;

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

function mapRunRow(row) {
  const ctx = JSON.parse(row.context_json ?? '{}');
  return {
    id: row.run_id,
    workflowId: row.run_id,
    runId: row.run_id,
    flowType: row.flow_type,
    repository: row.repository,
    externalRef: row.external_ref,
    threadId: row.thread_id,
    state: ['completed', 'failed', 'cancelled'].includes(row.status) ? 'ended' : 'active',
    status: row.status,
    phase: row.current_step ?? row.status,
    issue: ctx.issue ?? null,
    pr: ctx.pr ?? null,
    sha: ctx.sha ?? null,
    mergeSha: ctx.mergeSha ?? null,
    baseBranch: ctx.baseBranch ?? null,
    branch: ctx.branch ?? null,
    startedAt: row.created_at,
    updatedAt: row.updated_at,
    source: 'live-orchestrator',
  };
}

/**
 * Live delivery source backed directly by the unified SQLite `runs` kernel tables.
 * Replaces 609 lines of Temporal gRPC + protobuf history decoding with zero Temporal dependencies,
 * while surfacing read-only code-governance evidence summary (`codeGovernanceSummary`).
 */
export function createLiveDeliverySource({
  repository: repoDir,
  signoffRoot,
  statePath = process.env.XIESHU_PROJECT_STATE,
} = {}) {
  let db = null;

  function openDb() {
    if (db) return db;
    if (!statePath || !existsSync(statePath)) return null;
    try {
      db = new DatabaseSync(statePath, { readOnly: true, timeout: 2_000 });
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'").get();
      if (!exists) {
        db.close();
        db = null;
        return null;
      }
      return db;
    } catch {
      return null;
    }
  }

  return {
    async list() {
      const conn = openDb();
      if (!conn) return [];
      const rows = conn.prepare('SELECT * FROM runs ORDER BY updated_at DESC LIMIT 100').all();
      return rows.map(mapRunRow);
    },

    async read(id) {
      if (typeof id !== 'string' || !SAFE_ID.test(id)) throw problem(404, '没有此交付');
      const conn = openDb();
      if (!conn) throw problem(404, '没有此交付');
      const row = conn.prepare(
        'SELECT * FROM runs WHERE run_id=? OR thread_id=? ORDER BY updated_at DESC LIMIT 1',
      ).get(id, id);
      if (!row) throw problem(404, '没有此交付');
      const ctx = JSON.parse(row.context_json ?? '{}');
      const steps = conn.prepare('SELECT * FROM run_steps WHERE run_id=? ORDER BY rowid').all(row.run_id);
      const events = conn.prepare('SELECT * FROM run_events WHERE run_id=? ORDER BY event_seq LIMIT 500').all(row.run_id);
      const artifacts = conn.prepare('SELECT * FROM run_artifacts WHERE run_id=? ORDER BY created_at').all(row.run_id);
      const summary = mapRunRow(row);
      const codeGovernanceSummary = readDeliveryCodeGovernanceSummary({
        repository: summary.repository,
        candidateSha: summary.sha,
        repoDir,
        signoffDir: signoffRoot ? path.join(signoffRoot, row.run_id) : undefined,
        worktreePath: ctx.worktreePath ?? null,
        statePath,
      });
      return {
        ...summary,
        ...(codeGovernanceSummary && { codeGovernanceSummary }),
        steps: steps.map(s => ({
          stepId: s.step_id,
          label: s.label,
          stageGroup: s.stage_group,
          status: s.status,
          attempt: s.attempt,
          startedAt: s.started_at,
          finishedAt: s.finished_at,
        })),
        artifacts: artifacts.map(a => ({
          artifactId: a.artifact_id,
          name: a.name,
          kind: a.kind,
          version: a.version,
          payload: JSON.parse(a.payload_json),
          createdAt: a.created_at,
        })),
        timeline: events.map(e => ({
          eventId: String(e.event_seq),
          type: e.event_type,
          summary: e.summary,
          at: e.created_at,
          data: JSON.parse(e.data_json),
        })),
      };
    },

    async event(id, eventKey) {
      if (typeof id !== 'string' || !SAFE_ID.test(id)) throw problem(404, '没有此交付');
      const conn = openDb();
      if (!conn) throw problem(404, '没有此事件');
      const seq = Number(eventKey);
      if (!Number.isSafeInteger(seq) || seq <= 0) throw problem(404, '没有此事件');
      const row = conn.prepare(
        `SELECT e.* FROM run_events e JOIN runs r ON r.run_id = e.run_id
         WHERE (r.run_id=? OR r.thread_id=?) AND e.event_seq=? LIMIT 1`,
      ).get(id, id, seq);
      if (!row) throw problem(404, '没有此事件');
      return {
        eventId: row.event_seq,
        eventType: row.event_type,
        summary: row.summary,
        fields: JSON.parse(row.data_json),
        source: 'live-orchestrator',
      };
    },

    async close() {
      if (db) {
        db.close();
        db = null;
      }
    },
  };
}
