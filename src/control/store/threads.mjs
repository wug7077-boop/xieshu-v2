import { wakeForEvent } from '../wake-outbox.mjs';
import { repositoryKey } from './db.mjs';
import {
  assertScopeOpen, defaultContainerId, lifecycleConflict, taskContainerId,
} from './identity.mjs';
import { backfillLegacyInstances, legacyAssignments } from './identity-backfill.mjs';
import { terminalDeliveryEvent, threadReleaseTime } from './schema.mjs';

const SHA_PATTERN = /^[0-9a-f]{40}$/u;

export function communicationThreadsHaveReleaseColumn(db) {
  return Boolean(db.prepare("SELECT 1 FROM pragma_table_xinfo('communication_threads') WHERE name='released_at'").get());
}

// The kernel and communication API share the same sequence, event insert and wake writer.
export function threadJournal(db, { readOnly, hasTable, decode, releaseThread }) {
  function latestCommunicationSequence(threadId) {
    if (readOnly && !hasTable('communication_events')) return 0;
    return db.prepare('SELECT COALESCE(MAX(sequence), 0) AS sequence FROM communication_events WHERE thread_id=?')
      .get(threadId).sequence;
  }
  return {
    communicationThread(id) {
      if (readOnly && !hasTable('communication_threads')) return null;
      return decode(db.prepare('SELECT data FROM communication_threads WHERE thread_id=?').get(id));
    },
    communicationLastSequence: latestCommunicationSequence,
    latestCommunicationSequence,
    appendCommunicationEvent(event) {
      const write = () => {
        db.prepare('INSERT INTO communication_events VALUES(?,?,?,?)')
          .run(event.threadId, event.sequence, event.actor.principal ? event.actor.principal + "/" + event.operationKey : event.operationKey, JSON.stringify(event));
        const thread = this.communicationThread(event.threadId);
        wakeForEvent(this, thread, event);
        if (releaseThread && ['delivery.changed', 'input.resolved', 'input.closed'].includes(event.type)) {
          releaseThread(this, thread, new Date().toISOString());
        }
      };
      if (db.isTransaction) write();
      else this.transaction(write);
    },
    wakeOutbox(threadId, operationKey) {
      if (readOnly && !hasTable('wake_outbox')) return null;
      return decode(db.prepare('SELECT data FROM wake_outbox WHERE thread_id=? AND operation_key=?').get(threadId, operationKey));
    },
    putWakeOutbox(row) {
      db.prepare(`INSERT INTO wake_outbox VALUES(?,?,?,?) ON CONFLICT(thread_id,operation_key)
        DO UPDATE SET status=excluded.status,data=excluded.data`).run(row.threadId, row.operationKey, row.status, JSON.stringify(row));
    },
  };
}

export function threadStore(db, {
  atomic, readOnly, hasTable, decode,
  hasOpenRequests, releasableThread, releaseThread, otherAgentScope, worktreeRows,
}) {
  return {
    ...threadJournal(db, { readOnly, hasTable, decode, releaseThread }),
    communicationThreadBySession(sessionId) {
      if (readOnly && !hasTable('communication_threads')) return null;
      const releasedAt = !readOnly || communicationThreadsHaveReleaseColumn(db)
        ? 'released_at' : threadReleaseTime;
      return decode(db.prepare(`SELECT data FROM communication_threads WHERE session_id=? AND ${releasedAt} IS NULL`).get(sessionId));
    },
    communicationSessionBlocker(sessionId, subject) {
      const thread = this.communicationThreadBySession(sessionId);
      if (thread && (thread.threadId !== subject.threadId || thread.repository !== repositoryKey(subject.repository)) &&
          !releasableThread(this, thread)) return {threadId: thread.threadId, reason: 'session-bound'};
      const scope = otherAgentScope(this, sessionId, subject);
      return scope && {threadId: scope.threadId, reason: 'agent-scope'};
    },
    releaseCompletedSessionThread(sessionId, releasedAt) {
      return atomic(() => releaseThread(this, this.communicationThreadBySession(sessionId), releasedAt));
    },
    communicationMergeSha(thread) {
      if (SHA_PATTERN.test(thread.mergedDelivery?.mergeSha)) return thread.mergedDelivery.mergeSha;
      const {threadId, repository, continuation} = thread;
      if (!readOnly || hasTable('runs')) {
        const mergedRun = db.prepare(`SELECT context_json FROM runs
          WHERE (thread_id=? OR (repository=? AND external_ref=?)) AND status='completed'
          ORDER BY updated_at DESC LIMIT 1`)
          .get(threadId, repositoryKey(repository), thread.issue ? `issue:${thread.issue}` : '');
        const ctx = mergedRun ? JSON.parse(mergedRun.context_json) : null;
        if (SHA_PATTERN.test(ctx?.mergeSha ?? '')) return ctx.mergeSha;
      }
      const intake = thread.issue && this.operation(repository, threadId + '-intake');
      const observation = this.latestTerminalDeliveryObservation(threadId, continuation?.intakeRunId ?? intake?.runId);
      if (observation?.actor?.role === 'control' && observation.delivery.phase === 'merged' &&
          SHA_PATTERN.test(observation.delivery.mergeSha)) return observation.delivery.mergeSha;
      return null;
    },
    hasPendingContinuationResult() {
      return false;
    },
    communicationThreads(repo) {
      if (readOnly && !hasTable('communication_threads')) return [];
      return db.prepare('SELECT data FROM communication_threads WHERE repository=? ORDER BY rowid')
        .all(repositoryKey(repo)).map(decode);
    },
    putCommunicationThread(thread) {
      return atomic(() => {
        const repository = repositoryKey(thread.repository);
        const prior = db.prepare('SELECT repository, data FROM communication_threads WHERE thread_id=?').get(thread.threadId);
        if (prior && prior.repository !== repository) throw new TypeError('Thread belongs to another repository');
        const previous = decode(prior);
        if (prior) {
          if (['projectId', 'containerId', 'instanceId'].some(key => previous[key] !== thread[key])) {
            throw lifecycleConflict('线程已绑定其他作用域');
          }
          if (previous.sessionId !== thread.sessionId) {
            const identity = this.projectIdentity(repository);
            if (identity) {
              const owner = this.instanceByLegacyThreadId(identity.projectId, thread.threadId);
              const containerId = thread.containerId ?? owner?.containerId ??
                (this.container(identity.projectId, defaultContainerId) ? defaultContainerId : taskContainerId);
              assertScopeOpen(db, {projectId: identity.projectId, containerId, instanceId: thread.instanceId ?? owner?.instanceId});
            }
          }
        }
        const releasedAt = previous?.releasedAt ?? thread.releasedAt ??
          (thread.mergedDelivery && !hasOpenRequests(this, thread.threadId) ? new Date().toISOString() : null);
        db.prepare(`INSERT INTO communication_threads VALUES(?,?,?,?) ON CONFLICT(thread_id) DO UPDATE
          SET session_id=excluded.session_id, data=excluded.data`)
          .run(thread.threadId, repository, thread.sessionId, JSON.stringify(releasedAt ? {...thread, releasedAt} : thread));
        if (prior) return;
        if (thread.instanceId == null) {
          // Resolve the legacy subject exactly as backfill does, including a
          // workflow that already lives in a named (non-default) container.
          const assignment = db.prepare(legacyAssignments + `
            SELECT project_id AS projectId, container_id AS containerId, instance_id AS instanceId FROM assigned
            WHERE thread_id=$threadId`).get({repository, defaultContainerId, taskContainerId, threadId: thread.threadId});
          if (assignment) assertScopeOpen(db, assignment);
          backfillLegacyInstances(db, true, new Date().toISOString(), repository);
          return;
        }
        const now = new Date().toISOString();
        assertScopeOpen(db, thread);
        const ref = thread.issue ? 'issue:' + thread.issue : 'task:' + thread.task;
        const bound = db.prepare(`INSERT INTO instances(project_id,container_id,instance_id,external_ref,legacy_thread_id,created_at,updated_at)
          SELECT project_id,?,?,?,?,?,? FROM project_identities WHERE repository=? AND project_id=?
          ON CONFLICT(project_id,container_id,instance_id) DO UPDATE
          SET external_ref=excluded.external_ref, legacy_thread_id=excluded.legacy_thread_id, updated_at=excluded.updated_at
          WHERE (instances.legacy_thread_id IS NULL OR instances.legacy_thread_id=excluded.legacy_thread_id)
            AND (instances.external_ref IS NULL OR instances.external_ref=excluded.external_ref)`)
          .run(thread.containerId, thread.instanceId, ref, thread.threadId, now, now, repository, thread.projectId);
        if (!bound.changes) throw new TypeError('Thread subject does not match the project or instance');
      });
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
    latestTerminalDeliveryObservation(threadId, intakeRunId = null) {
      if (readOnly && !hasTable('communication_events')) return null;
      return decode(db.prepare(`SELECT data FROM communication_events
        WHERE thread_id=? AND ${terminalDeliveryEvent}
        AND (? IS NULL OR COALESCE(json_extract(data, '$.content.intakeRunId'), ?) = ?)
        ORDER BY sequence DESC LIMIT 1`).get(threadId, intakeRunId, intakeRunId, intakeRunId));
    },
    latestWorkerReportSequence(threadId, runId) {
      return db.prepare(`SELECT MAX(sequence) AS sequence FROM communication_events
        WHERE thread_id=? AND json_extract(data, '$.type') = 'worker.reported'
        AND json_extract(data, '$.report.source.runId')=?`).get(threadId, runId).sequence;
    },
    hasDeliveryReservation(threadId) {
      if (readOnly && !hasTable('communication_delivery_reservations')) return false;
      return Boolean(db.prepare('SELECT 1 FROM communication_delivery_reservations WHERE thread_id=?').get(threadId));
    },
    reserveDeliveryThread({threadId, repository, issue}) {
      db.prepare('INSERT INTO communication_delivery_reservations(thread_id, repository, issue) VALUES(?,?,?)')
        .run(threadId, repository, issue);
    },
    hasOtherAgentScope(session, subject) {
      return Boolean(otherAgentScope(this, session, subject));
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
    pendingWakeOutbox(threadId) {
      if (readOnly && !hasTable('wake_outbox')) return [];
      const query = "SELECT data FROM wake_outbox WHERE status IN ('deferred','uncertain','delivered','claim-overdue')";
      return (threadId ? db.prepare(query + ' AND thread_id=? ORDER BY rowid').all(threadId)
        : db.prepare(query + ' ORDER BY rowid').all()).map(decode);
    },
    renudgedWakeRefs(threadId) {
      if (readOnly && !hasTable('wake_outbox')) return [];
      // A source can be claimed after a retry. Its renudgedBy survives settlement.
      return db.prepare(`SELECT operation_key AS operationKey, json_extract(data,'$.alertKey') AS alertKey,
        json_extract(data,'$.batchKey') AS batchKey FROM wake_outbox WHERE thread_id=?
        AND (status='superseded' OR (status='settled' AND json_extract(data,'$.renudgedBy') IS NOT NULL))`)
        .all(threadId);
    },
    latestWakeOutboxRowId() {
      return db.prepare('SELECT COALESCE(MAX(rowid), 0) AS rowId FROM wake_outbox').get().rowId;
    },
    newWakeOutboxThreads(afterRowId) {
      return db.prepare(`SELECT thread_id AS threadId, MAX(rowid) AS rowId FROM wake_outbox
        WHERE rowid>? GROUP BY thread_id`).all(afterRowId);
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
    issueDelegations(threadId) {
      if (readOnly && !hasTable('issue_delegations')) return [];
      return db.prepare('SELECT data FROM issue_delegations WHERE thread_id=? ORDER BY rowid').all(threadId).map(decode);
    },
    pendingReportThreadIds() {
      if (readOnly && !hasTable('issue_delegations')) return [];
      const completed = readOnly && !hasTable('communication_events') ? '' : `EXCEPT
        SELECT thread_id, json_extract(data, '$.report.delegationId') FROM communication_events
        WHERE json_extract(data, '$.report.state') = 'done'`;
      return db.prepare(`SELECT DISTINCT thread_id AS threadId FROM (
        SELECT thread_id, operation_id FROM issue_delegations
        WHERE json_extract(data,'$.status')='assigned' AND json_extract(data,'$.reviewReceipt') IS NULL
        ${completed})`).all().map(row => row.threadId);
    },
    doneReportDelegationIds(threadId) {
      if (readOnly && !hasTable('communication_events')) return [];
      return db.prepare(`SELECT json_extract(data, '$.report.delegationId') AS operationId
        FROM communication_events WHERE thread_id=? AND json_extract(data, '$.report.state') = 'done'`)
        .all(threadId).map(row => row.operationId);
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
