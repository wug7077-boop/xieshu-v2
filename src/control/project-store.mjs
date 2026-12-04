import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../agents/native-orca.mjs';

import { wakeForEvent } from './wake-outbox.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const repositoryKey = repository => repository.toLowerCase();

export function ownerIsDead(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // Permission errors and unknown failures do not prove the owner has exited.
    return error.code === 'ESRCH';
  }
}

export async function projectStorePath({required = true} = {}) {
  if (process.env.XIESHU_PROJECT_STATE) {
    if (!path.isAbsolute(process.env.XIESHU_PROJECT_STATE)) throw new Error('XIESHU_PROJECT_STATE 需为可信控制端的绝对路径');
    return process.env.XIESHU_PROJECT_STATE;
  }
  try {
    const git = await command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], root);
    return path.join(git.trim(), 'xieshu-v2', 'projects', 'registry.sqlite');
  } catch (error) {
    if (required) throw error;
    return null;
  }
}

export function openProjectStore(filename, {readOnly = false} = {}) {
  if (!readOnly) mkdirSync(path.dirname(filename), {recursive: true, mode: 0o700});
  const db = new DatabaseSync(filename, {timeout: 5000, readOnly});
  if (!readOnly) db.exec(`
    CREATE TABLE IF NOT EXISTS projects(repository TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS plans(id TEXT PRIMARY KEY, repository TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS operations(repository TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,id));
    CREATE TABLE IF NOT EXISTS injection_leases(
      lease_key TEXT PRIMARY KEY CHECK(lease_key='registry'), lease_id TEXT NOT NULL UNIQUE,
      intent TEXT NOT NULL CHECK(intent IN ('install','uninstall')), repository TEXT,
      state TEXT NOT NULL CHECK(state IN ('active','recovery-required')), owner_pid INTEGER NOT NULL CHECK(owner_pid>0),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS flow_plugins(id TEXT NOT NULL, scope TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(id,scope));
    CREATE TABLE IF NOT EXISTS issue_approval_decisions(decision_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_approvals(repository TEXT NOT NULL, issue INTEGER NOT NULL,
      decision_id TEXT NOT NULL, PRIMARY KEY(repository,issue));
    CREATE TABLE IF NOT EXISTS clarification_topics(repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,topic));
    CREATE TABLE IF NOT EXISTS clarification_agreements(id TEXT PRIMARY KEY, repository TEXT NOT NULL, topic TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_agreements_topic ON clarification_agreements(repository,topic);
    CREATE TABLE IF NOT EXISTS clarification_checks(id INTEGER PRIMARY KEY, agreement TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS clarification_checks_agreement ON clarification_checks(agreement,id);
    CREATE TABLE IF NOT EXISTS investigation_decisions(decision_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_grants(digest TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_delivery_reservations(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      issue INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_threads(thread_id TEXT PRIMARY KEY, repository TEXT NOT NULL,
      session_id TEXT NOT NULL UNIQUE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS thread_drive_snapshots(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS communication_events(thread_id TEXT NOT NULL, sequence INTEGER NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,sequence),
      UNIQUE(thread_id,operation_key));
    CREATE TABLE IF NOT EXISTS wake_outbox(thread_id TEXT NOT NULL, operation_key TEXT NOT NULL,
      status TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(thread_id,operation_key));
    CREATE INDEX IF NOT EXISTS wake_outbox_pending ON wake_outbox(status,thread_id);
    CREATE TABLE IF NOT EXISTS communication_message_wakes(event_id TEXT PRIMARY KEY, done INTEGER NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS communication_message_wakes_pending ON communication_message_wakes(done);
    CREATE TABLE IF NOT EXISTS issue_continuation_attempts(operation_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_delegations(thread_id TEXT NOT NULL, operation_id TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,operation_id));
    CREATE TABLE IF NOT EXISTS issue_candidate_rounds(thread_id TEXT NOT NULL, round TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(thread_id,round));
    CREATE TABLE IF NOT EXISTS issue_observer_configs(thread_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS issue_observer_checks(thread_id TEXT NOT NULL, trigger TEXT NOT NULL, operation_key TEXT NOT NULL,
      data TEXT NOT NULL, PRIMARY KEY(thread_id,trigger,operation_key));
    CREATE TABLE IF NOT EXISTS worktree_names(repository TEXT NOT NULL, identity TEXT NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(repository,identity));
    CREATE TABLE IF NOT EXISTS worktree_bindings(repository TEXT NOT NULL, identity TEXT NOT NULL, kind TEXT NOT NULL,
      operation_key TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(repository,identity,kind,operation_key));
  `);
  const decode = result => result ? JSON.parse(result.data) : null;
  const hasTable = name => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  const injectionLease = () => db.prepare("SELECT * FROM injection_leases WHERE lease_key='registry'").get();
  const requireRecovery = (id, pid) => db.prepare(`UPDATE injection_leases SET state='recovery-required', updated_at=?
    WHERE lease_id=? AND owner_pid=? AND intent='uninstall'`).run(Date.now(), id, pid);
  // 较早的登记库没有工作树表：只读打开时按空表读取，写入时上面已建表。
  const worktreeRows = (table, repo) => {
    if (readOnly && !hasTable(table)) return [];
    return (repo ? db.prepare(`SELECT data FROM ${table} WHERE repository=? ORDER BY rowid`).all(repositoryKey(repo))
      : db.prepare(`SELECT data FROM ${table} ORDER BY rowid`).all()).map(decode);
  };
  return {
    close: () => db.close(),
    transaction(action) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = action();
        db.exec('COMMIT');
        return result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    get: repo => decode(db.prepare('SELECT data FROM projects WHERE repository=?').get(repositoryKey(repo))),
    projects: () => db.prepare('SELECT data FROM projects ORDER BY repository').all().map(decode),
    put(project) {
      db.prepare('INSERT OR REPLACE INTO projects VALUES(?,?)').run(repositoryKey(project.profile.repository), JSON.stringify(project));
    },
    plan: id => decode(db.prepare('SELECT data FROM plans WHERE id=?').get(id)),
    plans: repo => db.prepare('SELECT data FROM plans WHERE repository=? ORDER BY rowid').all(repositoryKey(repo)).map(decode),
    putPlan(plan) {
      db.prepare('INSERT OR IGNORE INTO plans VALUES(?,?,?)').run(plan.id, repositoryKey(plan.profile.repository), JSON.stringify(plan));
    },
    operation: (repo, id) => decode(db.prepare('SELECT data FROM operations WHERE repository=? AND id=?').get(repositoryKey(repo), id)),
    operations: repo => db.prepare('SELECT data FROM operations WHERE repository=? ORDER BY id').all(repositoryKey(repo)).map(decode),
    // All projects in this registry share user hooks, so every apply takes the same lease key.
    acquireInjectionLease({repository, intent, recoverStaleLease = false}) {
      const repo = repository ? repositoryKey(repository) : null;
      return this.transaction(() => {
        const previous = injectionLease();
        let recovering = false;
        if (previous) {
          const dead = ownerIsDead(previous.owner_pid);
          if (previous.intent === 'uninstall' && (dead || previous.state === 'recovery-required')) {
            if (previous.state !== 'recovery-required') requireRecovery(previous.lease_id, previous.owner_pid);
            if (!dead || !recoverStaleLease || intent !== 'install' || previous.repository !== repo) {
              return {blocked: 'uninstall-recovery-required'};
            }
            recovering = true;
          } else {
            if (!dead) return {blocked: 'injection-busy'};
            if (intent !== 'install' || previous.repository !== repo) return {blocked: 'install-retry-required'};
          }
        }
        if (intent === 'uninstall') {
          const query = "SELECT DISTINCT repository FROM operations WHERE json_extract(data,'$.state') IS NOT 'done'";
          const rows = repo ? db.prepare(query + ' AND repository=?').all(repo) : db.prepare(query).all();
          if (rows.length) return {busyRepositories: rows.map(row => row.repository)};
        }
        const leaseId = randomUUID();
        const now = Date.now();
        db.prepare(`INSERT OR REPLACE INTO injection_leases
          (lease_key,lease_id,intent,repository,state,owner_pid,created_at,updated_at)
          VALUES ('registry',?,?,?,?,?,?,?)`).run(leaseId, recovering ? 'uninstall' : intent, repo,
          recovering ? 'recovery-required' : 'active', process.pid, now, now);
        return {leaseId, recovering};
      });
    },
    // Called in the same transaction as the operation reservation. Return the blocker
    // so that an observed death is committed before admission reports the refusal.
    uninstallAdmissionBlocker(repository) {
      const lease = injectionLease();
      if (lease?.intent !== 'uninstall' || lease.repository && lease.repository !== repositoryKey(repository)) return null;
      if (lease.state === 'recovery-required') return 'uninstall-recovery-required';
      if (!ownerIsDead(lease.owner_pid)) return 'uninstall-active';
      requireRecovery(lease.lease_id, lease.owner_pid);
      return 'uninstall-recovery-required';
    },
    requireInjectionRecovery(leaseId) {
      if (requireRecovery(leaseId, process.pid).changes !== 1) throw new Error('卸载租约已变化');
    },
    releaseInjectionLease(leaseId) {
      if (db.prepare('DELETE FROM injection_leases WHERE lease_id=? AND owner_pid=?').run(leaseId, process.pid).changes !== 1) {
        throw new Error('注入租约已变化');
      }
    },
    putOperation(repo, operation) {
      db.prepare('INSERT OR REPLACE INTO operations VALUES(?,?,?)').run(repositoryKey(repo), operation.id, JSON.stringify(operation));
    },
    flowPlugin(id, scope = 'global') {
      if (readOnly && !hasTable('flow_plugins')) return null;
      return decode(db.prepare('SELECT data FROM flow_plugins WHERE id=? AND scope=?').get(id, scope));
    },
    flowPlugins(scope = 'global') {
      if (readOnly && !hasTable('flow_plugins')) return [];
      const rows = scope === null
        ? db.prepare('SELECT data FROM flow_plugins ORDER BY scope, id').all()
        : db.prepare('SELECT data FROM flow_plugins WHERE scope=? ORDER BY id').all(scope);
      return rows.map(decode);
    },
    putFlowPlugin(record) {
      db.prepare('INSERT OR REPLACE INTO flow_plugins VALUES(?,?,?)')
        .run(record.id, record.scope ?? 'global', JSON.stringify(record));
    },
    clarificationTopic(repo, topic) {
      if (readOnly && !hasTable('clarification_topics')) return null;
      return decode(db.prepare('SELECT data FROM clarification_topics WHERE repository=? AND topic=?').get(repositoryKey(repo), topic));
    },
    clarificationTopics(repo) {
      if (readOnly && !hasTable('clarification_topics')) return [];
      return db.prepare('SELECT data FROM clarification_topics WHERE repository=? ORDER BY topic')
        .all(repositoryKey(repo)).map(decode);
    },
    putClarificationTopic(record) {
      db.prepare('INSERT OR REPLACE INTO clarification_topics VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.topic, JSON.stringify(record));
    },
    putAgreement(agreement) {
      db.prepare('INSERT INTO clarification_agreements VALUES(?,?,?,?)')
        .run(agreement.id, agreement.repository, agreement.topic, JSON.stringify(agreement));
    },
    agreement(id) {
      return decode(db.prepare('SELECT data FROM clarification_agreements WHERE id=?').get(id));
    },
    agreements(repo, topic) {
      return db.prepare('SELECT data FROM clarification_agreements WHERE repository=? AND topic=? ORDER BY rowid')
        .all(repo, topic).map(decode);
    },
    beginDeliveryCheck(id, startedAt) {
      return Number(db.prepare('INSERT INTO clarification_checks(agreement,data) VALUES(?,?)')
        .run(id, JSON.stringify({startedAt})).lastInsertRowid);
    },
    finishDeliveryCheck(id, observation) {
      db.prepare('UPDATE clarification_checks SET data=? WHERE id=?').run(JSON.stringify(observation), id);
    },
    deliveryChecks(agreement) {
      return db.prepare('SELECT id,data FROM clarification_checks WHERE agreement=? ORDER BY id').all(agreement)
        .map(row => ({id: row.id, ...decode(row)}));
    },
    investigationDecision(id) {
      if (readOnly && !hasTable('investigation_decisions')) return null;
      return decode(db.prepare('SELECT data FROM investigation_decisions WHERE decision_id=?').get(id));
    },
    investigationDecisions() {
      if (readOnly && !hasTable('investigation_decisions')) return [];
      return db.prepare('SELECT data FROM investigation_decisions ORDER BY decision_id').all().map(decode);
    },
    pendingInvestigationWakes() {
      return db.prepare(`SELECT data FROM investigation_decisions
        WHERE json_type(data, '$.wake') = 'object' AND json_extract(data, '$.delivery') IS NULL
        ORDER BY decision_id`).all().map(decode);
    },
    putInvestigationDecision(record) {
      db.prepare('INSERT OR REPLACE INTO investigation_decisions VALUES(?,?)').run(record.decisionId, JSON.stringify(record));
    },
    issueApproval(repo, issue) {
      if (readOnly && !hasTable('issue_approvals')) return null;
      const row = db.prepare(`SELECT d.data FROM issue_approvals a JOIN issue_approval_decisions d
        ON d.decision_id=a.decision_id WHERE a.repository=? AND a.issue=?`).get(repositoryKey(repo), issue);
      return row ? JSON.parse(row.data) : null;
    },
    issueApprovalDecision(id) {
      if (readOnly && !hasTable('issue_approval_decisions')) return null;
      return decode(db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(id));
    },
    putIssueApprovalDecision(decision, expectedDecisionId) {
      const repo = repositoryKey(decision.repository);
      const current = db.prepare('SELECT decision_id FROM issue_approvals WHERE repository=? AND issue=?').get(repo, decision.issue)?.decision_id ?? null;
      const previous = db.prepare('SELECT data FROM issue_approval_decisions WHERE decision_id=?').get(decision.decisionId);
      if (previous) {
        const saved = JSON.parse(previous.data);
        const {decidedAt: _savedAt, ...savedPayload} = saved;
        const {decidedAt: _newAt, ...newPayload} = decision;
        if (JSON.stringify(savedPayload) !== JSON.stringify(newPayload)) throw new Error('决定 ID 已用于不同的仓库、工单或版本');
        return saved;
      }
      if (current !== expectedDecisionId) throw new Error('读取期间已有更新的批准决定，请重新预览');
      db.prepare('INSERT INTO issue_approval_decisions VALUES(?,?,?,?)')
        .run(decision.decisionId, repo, decision.issue, JSON.stringify(decision));
      db.prepare('INSERT OR REPLACE INTO issue_approvals VALUES(?,?,?)').run(repo, decision.issue, decision.decisionId);
      return decision;
    },
    communicationThread(id) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE thread_id=?').get(id));
    },
    communicationThreadBySession(sessionId) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE session_id=?').get(sessionId));
    },
    communicationThreads(repo) {
      if (readOnly && !hasTable('communication_threads')) return [];
      return db.prepare('SELECT data FROM communication_threads WHERE repository=? ORDER BY rowid')
        .all(repositoryKey(repo)).map(decode);
    },
    putCommunicationThread(thread) {
      db.prepare('INSERT OR REPLACE INTO communication_threads VALUES(?,?,?,?)')
        .run(thread.threadId, repositoryKey(thread.repository), thread.sessionId, JSON.stringify(thread));
    },
    threadDriveSnapshot(threadId) {
      if (readOnly && !hasTable('thread_drive_snapshots')) return null;
      const row = db.prepare('SELECT data, updated_at FROM thread_drive_snapshots WHERE thread_id=?').get(threadId);
      return row ? {...decode(row), observedAt: row.updated_at} : null;
    },
    putThreadDriveSnapshot(threadId, {observedAt = 0, ...data}) {
      db.prepare(`INSERT INTO thread_drive_snapshots VALUES(?,?,?) ON CONFLICT(thread_id) DO UPDATE SET
        data=excluded.data, updated_at=excluded.updated_at`).run(threadId, JSON.stringify(data), observedAt);
    },
    communicationEvent(threadId, sequence) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence=?').get(threadId, sequence));
    },
    communicationEvents(threadId, after = 0) {
      if (readOnly && !hasTable('communication_events')) return [];
      return db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND sequence>? ORDER BY sequence')
        .all(threadId, after).map(decode);
    },
    communicationLastSequence(threadId) {
      if (readOnly && !hasTable('communication_events')) return 0;
      return Number(db.prepare('SELECT MAX(sequence) AS last FROM communication_events WHERE thread_id=?').get(threadId)?.last ?? 0);
    },
    hasDeliveryReservation(threadId) {
      if (readOnly && !hasTable('communication_delivery_reservations')) return false;
      return Boolean(db.prepare('SELECT 1 FROM communication_delivery_reservations WHERE thread_id=?').get(threadId));
    },
    reserveDeliveryThread({threadId, repository, issue}) {
      db.prepare('INSERT INTO communication_delivery_reservations(thread_id, repository, issue) VALUES(?,?,?)')
        .run(threadId, repository, issue);
    },
    hasOtherAgentScope(session, {repository, threadId}) {
      if (readOnly && !hasTable('communication_grants')) return false;
      return Boolean(db.prepare(`SELECT 1 FROM communication_grants AS g, json_each(g.data, '$.scopes') AS scope
        WHERE json_extract(g.data, '$.role')='agent' AND json_extract(g.data, '$.session')=?
          AND (lower(json_extract(scope.value, '$.repository')) IS NOT ? OR json_extract(scope.value, '$.threadId') IS NOT ?)
        LIMIT 1`).get(session, repositoryKey(repository), threadId));
    },
    communicationGrant(key) {
      return decode(db.prepare('SELECT data FROM communication_grants WHERE digest=?').get(key));
    },
    putCommunicationGrant(key, grant) {
      db.prepare('INSERT OR REPLACE INTO communication_grants VALUES(?,?)').run(key, JSON.stringify(grant));
    },
    communicationOperation(threadId, operationKey, principal) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare('SELECT data FROM communication_events WHERE thread_id=? AND operation_key=?')
        .get(threadId, principal ? principal + "/" + operationKey : operationKey));
    },
    appendCommunicationEvent(event) {
      const write = () => {
        db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)')
          .run(event.threadId, event.sequence, event.actor.principal ? event.actor.principal + "/" + event.operationKey : event.operationKey, JSON.stringify(event));
        wakeForEvent(this, this.communicationThread(event.threadId), event);
      };
      if (db.isTransaction) write();
      else this.transaction(write);
    },
    wakeOutbox(threadId, operationKey) {
      if (readOnly && !hasTable('wake_outbox')) return null;
      return decode(db.prepare('SELECT data FROM wake_outbox WHERE thread_id=? AND operation_key=?').get(threadId, operationKey));
    },
    pendingWakeOutbox(threadId) {
      if (readOnly && !hasTable('wake_outbox')) return [];
      const query = "SELECT data FROM wake_outbox WHERE status IN ('deferred','uncertain','delivered','claim-overdue')";
      return (threadId ? db.prepare(query + ' AND thread_id=? ORDER BY rowid').all(threadId)
        : db.prepare(query + ' ORDER BY rowid').all()).map(decode);
    },
    acknowledgedReplyWakes(threadId, replyIds) {
      if (!replyIds.length || (readOnly && !hasTable('wake_outbox'))) return [];
      const thread = this.communicationThread(threadId);
      return db.prepare(`SELECT data FROM wake_outbox WHERE thread_id=?
        AND json_extract(data,'$.kind')='input.resolved'
        AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.sequence')<=?
        AND json_extract(data,'$.attempt.messageId') IS NOT NULL
        AND EXISTS (SELECT 1 FROM json_each(data,'$.itemIds') WHERE value IN (SELECT value FROM json_each(?)))`)
        .all(threadId, thread.sessionId, thread.readSequence, JSON.stringify(replyIds)).map(decode);
    },
    putWakeOutbox(row) {
      db.prepare(`INSERT INTO wake_outbox VALUES(?,?,?,?) ON CONFLICT(thread_id,operation_key)
        DO UPDATE SET status=excluded.status,data=excluded.data`).run(row.threadId, row.operationKey, row.status, JSON.stringify(row));
    },
    communicationMessageWake(id) {
      return decode(db.prepare('SELECT data FROM communication_message_wakes WHERE event_id=?').get(id));
    },
    putCommunicationMessageWake(record) {
      db.prepare('INSERT INTO communication_message_wakes VALUES(?,?,?) ON CONFLICT(event_id) DO UPDATE SET done=excluded.done, data=excluded.data')
        .run(record.eventId, record.done ? 1 : 0, JSON.stringify(record));
    },
    pendingCommunicationMessageWakes() {
      if (readOnly && !hasTable('communication_message_wakes')) return [];
      if (readOnly && !hasTable('wake_outbox')) return db.prepare('SELECT data FROM communication_message_wakes WHERE done=0 ORDER BY rowid').all().map(decode);
      return db.prepare(`SELECT w.data FROM communication_message_wakes w WHERE w.done=0 AND NOT EXISTS (
        SELECT 1 FROM wake_outbox o WHERE o.thread_id=json_extract(w.data,'$.threadId') AND o.operation_key='event-'||w.event_id
      ) ORDER BY w.rowid`).all().map(decode);
    },
    issueContinuationAttempt(id) {
      return decode(db.prepare('SELECT data FROM issue_continuation_attempts WHERE operation_id=?').get(id));
    },
    putIssueContinuationAttempt(id, attempt) {
      db.prepare('INSERT INTO issue_continuation_attempts VALUES(?,?) ON CONFLICT(operation_id) DO UPDATE SET data=excluded.data')
        .run(id, JSON.stringify(attempt));
    },
    issueDelegations(threadId) {
      if (readOnly && !hasTable('issue_delegations')) return [];
      return db.prepare('SELECT data FROM issue_delegations WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    putIssueDelegation(record) {
      db.prepare(`INSERT INTO issue_delegations VALUES(?,?,?)
        ON CONFLICT(thread_id,operation_id) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.operationId, JSON.stringify(record));
    },
    issueCandidateRounds(threadId) {
      if (readOnly && !hasTable('issue_candidate_rounds')) return [];
      return db.prepare('SELECT data FROM issue_candidate_rounds WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    putIssueCandidateRound(record) {
      db.prepare(`INSERT INTO issue_candidate_rounds VALUES(?,?,?)
        ON CONFLICT(thread_id,round) DO UPDATE SET data=excluded.data`)
        .run(record.threadId, record.round, JSON.stringify(record));
    },
    observerConfig(threadId) {
      if (readOnly && !hasTable('issue_observer_configs')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_configs WHERE thread_id=?').get(threadId));
    },
    putObserverConfig(threadId, config) {
      db.prepare('INSERT OR REPLACE INTO issue_observer_configs VALUES(?,?)').run(threadId, JSON.stringify(config));
    },
    observerCheck(threadId, trigger, operationKey) {
      if (readOnly && !hasTable('issue_observer_checks')) return null;
      return decode(db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? AND trigger=? AND operation_key=?')
        .get(threadId, trigger, operationKey));
    },
    observerChecks(threadId) {
      if (readOnly && !hasTable('issue_observer_checks')) return [];
      return db.prepare('SELECT data FROM issue_observer_checks WHERE thread_id=? ORDER BY rowid DESC LIMIT 20')
        .all(threadId).map(decode);
    },
    putObserverCheck(check) {
      db.prepare(`INSERT INTO issue_observer_checks VALUES(?,?,?,?)
        ON CONFLICT(thread_id,trigger,operation_key) DO UPDATE SET data=excluded.data`)
        .run(check.threadId, check.trigger, check.operationKey, JSON.stringify(check));
    },
    worktreeName: (repo, identity) => {
      if (readOnly && !hasTable('worktree_names')) return null;
      return decode(db.prepare('SELECT data FROM worktree_names WHERE repository=? AND identity=?').get(repositoryKey(repo), identity));
    },
    worktreeNames: repo => worktreeRows('worktree_names', repo),
    putWorktreeName(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_names VALUES(?,?,?)')
        .run(repositoryKey(record.repository), record.identity, JSON.stringify(record));
    },
    worktreeBindings: repo => worktreeRows('worktree_bindings', repo),
    putWorktreeBinding(record) {
      db.prepare('INSERT OR REPLACE INTO worktree_bindings VALUES(?,?,?,?,?)').run(repositoryKey(record.repository), record.identity,
        record.kind, record.operationKey, JSON.stringify(record));
    },
  };
}
