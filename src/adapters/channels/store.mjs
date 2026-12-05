import { randomUUID } from 'node:crypto';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { channelError, isSequence, isText, sha256, SNAPSHOT_BATCH_SIZE } from './protocol.mjs';

const inboxSchema = `
  CREATE TABLE IF NOT EXISTS channel_inbox (
    source TEXT NOT NULL, tenant TEXT NOT NULL, external_message_id TEXT NOT NULL,
    operation_key TEXT NOT NULL UNIQUE, payload_digest TEXT NOT NULL, action TEXT NOT NULL,
    repository TEXT NOT NULL, thread_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','dispatching','uncertain','applied','rejected')),
    http_status INTEGER, response_json TEXT, received_at TEXT NOT NULL, updated_at TEXT NOT NULL, lease_until INTEGER,
    credential_fingerprint TEXT,
    PRIMARY KEY (source, tenant, external_message_id)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS channel_read_nonces (
    source TEXT NOT NULL, tenant TEXT NOT NULL, nonce TEXT NOT NULL, expires_at INTEGER NOT NULL,
    PRIMARY KEY (source, tenant, nonce)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS channel_nonce_expiry ON channel_read_nonces(expires_at);
`;

const schema = inboxSchema + `
  CREATE TABLE IF NOT EXISTS channel_cursors (
    channel TEXT NOT NULL, tenant TEXT NOT NULL, last_change_seq INTEGER NOT NULL,
    snapshot_watermark INTEGER NOT NULL, updated_at TEXT NOT NULL, staging_id TEXT,
    PRIMARY KEY (channel, tenant)
  ) STRICT;

  CREATE TABLE IF NOT EXISTS channel_snapshot_publications (id TEXT PRIMARY KEY) STRICT;

  CREATE TABLE IF NOT EXISTS channel_outbox (
    channel TEXT NOT NULL, tenant TEXT NOT NULL, target TEXT NOT NULL, event_key TEXT NOT NULL,
    render_version TEXT NOT NULL, operation_key TEXT PRIMARY KEY, change_seq INTEGER NOT NULL,
    thread_id TEXT NOT NULL, repository TEXT NOT NULL, payload_json TEXT NOT NULL, payload_digest TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending','dispatching','delivered','uncertain','manual-required','rejected')),
    provider_message_key TEXT, delivered_at TEXT, read_at TEXT, reconcile_attempts INTEGER NOT NULL DEFAULT 0,
    lease_until INTEGER, error_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, snapshot_id TEXT,
    UNIQUE (channel, tenant, target, event_key, render_version),
    FOREIGN KEY (channel, tenant) REFERENCES channel_cursors(channel, tenant) ON DELETE RESTRICT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS channel_outbox_ready ON channel_outbox(status, created_at, operation_key);
`;

export const inboxOperationKey = (source, tenant, externalMessageId, credentialFingerprint) =>
  'im:' + sha256(JSON.stringify([source, tenant, externalMessageId, credentialFingerprint]));

function intentFor(channel, tenant, item) {
  const {target, eventKey, renderVersion, payload} = item;
  const operationKey = 'im-out:' + sha256(JSON.stringify([channel, tenant, target, eventKey, renderVersion]));
  const payloadJson = JSON.stringify(payload);
  return {...item, operationKey, payloadJson, payloadDigest: sha256(payloadJson)};
}

function receipt(row) {
  return {status: row.status, operationKey: row.operation_key,
    credentialFingerprint: row.credential_fingerprint, leaseUntil: row.lease_until, httpStatus: row.http_status, response: JSON.parse(row.response_json)};
}

export function openChannelStore(filename) {
  if (filename !== ':memory:') {
    mkdirSync(dirname(filename), {recursive: true, mode: 0o700});
    closeSync(openSync(filename, 'a', 0o600));
  }
  const db = new DatabaseSync(filename, {timeout: 1000});
  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec('PRAGMA foreign_keys = ON');
    if (filename !== ':memory:' && db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('Channel database requires DELETE journal mode');
    }
    atomic(() => {
      db.exec(schema);
      const hasColumn = (table, name) => db.prepare('PRAGMA table_info(' + table + ')').all().some(column => column.name === name);
      if (!hasColumn('channel_cursors', 'staging_id')) db.exec('ALTER TABLE channel_cursors ADD COLUMN staging_id TEXT');
      if (!hasColumn('channel_outbox', 'snapshot_id')) db.exec('ALTER TABLE channel_outbox ADD COLUMN snapshot_id TEXT');
      if (!hasColumn('channel_inbox', 'lease_until')) {
        db.exec('ALTER TABLE channel_inbox RENAME TO previous_channel_inbox');
        db.exec(inboxSchema);
        // A pending row from the previous protocol may already have reached 4330.
        db.exec(`INSERT INTO channel_inbox (source,tenant,external_message_id,operation_key,payload_digest,action,
          repository,thread_id,status,http_status,response_json,received_at,updated_at,lease_until)
          SELECT source,tenant,external_message_id,operation_key,payload_digest,
          action,repository,thread_id,CASE WHEN status='pending' THEN 'uncertain' ELSE status END,
          http_status,response_json,received_at,updated_at,NULL FROM previous_channel_inbox;
          DROP TABLE previous_channel_inbox;`);
      }
      if (!hasColumn('channel_inbox', 'credential_fingerprint')) {
        db.exec('ALTER TABLE channel_inbox ADD COLUMN credential_fingerprint TEXT');
        db.exec("UPDATE channel_inbox SET status='uncertain',lease_until=NULL WHERE status IN ('pending','dispatching')");
      }
    });
  } catch (error) {
    db.close();
    throw error;
  }

  const getInbox = db.prepare('SELECT * FROM channel_inbox WHERE operation_key=?');
  const findInbox = db.prepare('SELECT * FROM channel_inbox WHERE source=? AND tenant=? AND external_message_id=?');
  const insertInbox = db.prepare(`
    INSERT INTO channel_inbox (source,tenant,external_message_id,operation_key,payload_digest,action,
      repository,thread_id,status,received_at,updated_at,credential_fingerprint) VALUES (?,?,?,?,?,?,?,?,'pending',?,?,?)`);
  const claimInbox = db.prepare(`
    UPDATE channel_inbox SET status='dispatching',lease_until=?,updated_at=?
    WHERE operation_key=? AND status='pending' AND credential_fingerprint IS NOT NULL RETURNING *`);
  const expireInbox = db.prepare(`
    UPDATE channel_inbox SET status='uncertain',lease_until=NULL,updated_at=?
    WHERE operation_key=? AND status='dispatching' AND lease_until<=?`);
  const transitionInbox = db.prepare(`
    UPDATE channel_inbox SET status=?,lease_until=NULL,http_status=?,response_json=?,updated_at=?,credential_fingerprint=?
    WHERE operation_key=? AND status=? AND lease_until IS ? AND credential_fingerprint IS ? RETURNING *`);
  const pruneNonces = db.prepare(`
    DELETE FROM channel_read_nonces WHERE rowid IN (
      SELECT rowid FROM channel_read_nonces WHERE expires_at<? ORDER BY expires_at LIMIT 200
    )`);
  const putNonce = db.prepare(`
    INSERT INTO channel_read_nonces VALUES (?,?,?,?)
    ON CONFLICT(source,tenant,nonce) DO UPDATE SET expires_at=excluded.expires_at WHERE expires_at<?`);
  const getCursor = db.prepare(`
    SELECT last_change_seq AS lastChangeSeq, snapshot_watermark AS snapshotWatermark
    FROM channel_cursors WHERE channel=? AND tenant=?`);
  const putCursor = db.prepare(`
    INSERT INTO channel_cursors (channel,tenant,last_change_seq,snapshot_watermark,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(channel,tenant) DO UPDATE SET
      last_change_seq=max(last_change_seq,excluded.last_change_seq),
      snapshot_watermark=max(snapshot_watermark,excluded.snapshot_watermark), updated_at=excluded.updated_at`);
  const beginSnapshot = db.prepare('UPDATE channel_cursors SET staging_id=? WHERE channel=? AND tenant=?');
  const activeSnapshot = db.prepare('SELECT staging_id FROM channel_cursors WHERE channel=? AND tenant=?');
  const publishSnapshot = db.prepare('INSERT INTO channel_snapshot_publications VALUES (?)');
  const getIntent = db.prepare(`
    SELECT payload_digest,repository,thread_id FROM channel_outbox
    WHERE channel=? AND tenant=? AND target=? AND event_key=? AND render_version=?`);
  const insertIntent = db.prepare(`
    INSERT INTO channel_outbox (channel,tenant,target,event_key,render_version,operation_key,change_seq,
      thread_id,repository,payload_json,payload_digest,status,created_at,updated_at,snapshot_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,'pending',?,?,?) ON CONFLICT(channel,tenant,target,event_key,render_version) DO NOTHING`);
  const adoptStagedIntent = db.prepare(`
    UPDATE channel_outbox SET snapshot_id=? WHERE operation_key=? AND snapshot_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM channel_snapshot_publications WHERE id=snapshot_id)`);
  const recoverDispatches = db.prepare(`
    UPDATE channel_outbox SET status='uncertain',lease_until=NULL,error_json='{"code":"dispatch-interrupted"}',updated_at=?
    WHERE status='dispatching' AND lease_until<=?`);
  const nextPending = db.prepare(`
    SELECT operation_key FROM channel_outbox WHERE status='pending'
    AND (snapshot_id IS NULL OR EXISTS (SELECT 1 FROM channel_snapshot_publications WHERE id=snapshot_id))
    ORDER BY created_at,operation_key LIMIT 1`);
  const claimPending = db.prepare(`
    UPDATE channel_outbox SET status='dispatching',lease_until=?,updated_at=?
    WHERE operation_key=? AND status='pending' RETURNING *`);
  const expireReconciliations = db.prepare(`
    UPDATE channel_outbox SET status='manual-required',lease_until=NULL,
      error_json='{"code":"reconcile-attempts-exhausted"}',updated_at=?
    WHERE status='uncertain' AND reconcile_attempts>=? AND (lease_until IS NULL OR lease_until<=?)`);
  const claimReconciliation = db.prepare(`
    UPDATE channel_outbox SET reconcile_attempts=reconcile_attempts+1,lease_until=?,updated_at=? WHERE operation_key=(
      SELECT operation_key FROM channel_outbox WHERE status='uncertain' AND reconcile_attempts<?
        AND (lease_until IS NULL OR lease_until<=?) ORDER BY created_at,operation_key LIMIT 1
    ) RETURNING *`);
  const finishOutbox = db.prepare(`
    UPDATE channel_outbox SET status=?,provider_message_key=?,delivered_at=?,error_json=?,lease_until=?,updated_at=?
    WHERE operation_key=? AND status=? AND lease_until=?`);
  const recordRead = db.prepare(`
    UPDATE channel_outbox SET read_at=? WHERE operation_key=? AND status='delivered' AND read_at IS NULL`);

  function insertIntents(channel, tenant, intents, now, snapshotId = null) {
    for (const item of intents) {
      const {target, eventKey, renderVersion, operationKey, changeSeq, threadId, repository, payloadJson, payloadDigest} = item;
      const inserted = insertIntent.run(channel, tenant, target, eventKey, renderVersion, operationKey, changeSeq,
        threadId, repository, payloadJson, payloadDigest, now, now, snapshotId);
      if (inserted.changes) continue;
      const prior = getIntent.get(channel, tenant, target, eventKey, renderVersion);
      if (prior.payload_digest !== payloadDigest || prior.thread_id !== threadId || prior.repository !== repository) {
        throw channelError(409, 'outbox-payload-conflict', 'Notification key already owns a different payload or binding');
      }
      adoptStagedIntent.run(snapshotId, operationKey);
    }
  }

  function prepareIntents(channel, tenant, lastChangeSeq, items) {
    if (!isSequence(lastChangeSeq) || items.some(item => !isSequence(item.changeSeq) || item.changeSeq > lastChangeSeq)) {
      throw new TypeError('Invalid channel cursor or intent sequence');
    }
    return items.map(item => intentFor(channel, tenant, item));
  }

  function* snapshotBatches(items) {
    for (let offset = 0; offset < items.length; offset += SNAPSHOT_BATCH_SIZE) {
      yield items.slice(offset, offset + SNAPSHOT_BATCH_SIZE);
    }
  }

  async function stageSnapshot(channel, tenant, {lastChangeSeq, snapshotWatermark, batches, signal}) {
    signal?.throwIfAborted();
    if (!isSequence(lastChangeSeq) || !isSequence(snapshotWatermark) || snapshotWatermark > lastChangeSeq) {
      throw new TypeError('Invalid channel snapshot watermark');
    }
    const id = randomUUID();
    const now = new Date().toISOString();
    atomic(() => {
      if (!getCursor.get(channel, tenant)) putCursor.run(channel, tenant, 0, 0, now);
      beginSnapshot.run(id, channel, tenant);
    });
    function requireActiveSnapshot() {
      if (activeSnapshot.get(channel, tenant)?.staging_id !== id) {
        throw channelError(409, 'snapshot-superseded', 'Another consumer started a newer snapshot');
      }
    }
    for (const batch of batches) {
      if (batch.length > SNAPSHOT_BATCH_SIZE) throw new TypeError('Snapshot batch exceeds its size limit');
      if (batch.length) {
        const intents = prepareIntents(channel, tenant, lastChangeSeq, batch);
        atomic(() => {
          requireActiveSnapshot();
          insertIntents(channel, tenant, intents, now, id);
        });
      }
      await yieldToLoop(undefined, {signal});
    }
    signal?.throwIfAborted();
    // One marker makes the entire generation eligible, regardless of the number of intents.
    atomic(() => {
      requireActiveSnapshot();
      publishSnapshot.run(id);
      putCursor.run(channel, tenant, lastChangeSeq, snapshotWatermark, now);
      beginSnapshot.run(null, channel, tenant);
    });
  }

  return {
    close: () => db.close(),

    reserveInbox({source, tenant, externalMessageId, payloadDigest, action, repository, threadId, credentialFingerprint}) {
      if (typeof credentialFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(credentialFingerprint)) {
        throw new TypeError('Inbox reservations require a source credential fingerprint');
      }
      const operationKey = inboxOperationKey(source, tenant, externalMessageId, credentialFingerprint);
      const now = new Date().toISOString();
      return atomic(() => {
        const row = findInbox.get(source, tenant, externalMessageId);
        if (row) {
          if (row.payload_digest !== payloadDigest || row.action !== action ||
              row.thread_id !== threadId || row.repository !== repository) {
            throw channelError(409, 'inbox-payload-conflict', 'External message ID already belongs to a different payload or binding');
          }
          if (row.credential_fingerprint !== null && row.credential_fingerprint !== credentialFingerprint) {
            throw channelError(409, 'inbox-credential-conflict', 'External message ID is bound to a different source credential');
          }
          return receipt(row);
        }
        insertInbox.run(source, tenant, externalMessageId, operationKey, payloadDigest, action,
          repository, threadId, now, now, credentialFingerprint);
        return {status: 'pending', operationKey, credentialFingerprint};
      });
    },

    claimInbox(operationKey, at, leaseUntil) {
      const timestamp = new Date(at).toISOString();
      return atomic(() => {
        expireInbox.run(timestamp, operationKey, at);
        const row = claimInbox.get(leaseUntil, timestamp, operationKey);
        return {...receipt(row ?? getInbox.get(operationKey)), claimed: Boolean(row)};
      });
    },

    transitionInbox(row, {status, httpStatus = null, response = null, credentialFingerprint = row.credentialFingerprint}) {
      const encoded = JSON.stringify(response);
      const now = new Date().toISOString();
      return atomic(() => receipt(transitionInbox.get(status, httpStatus, encoded, now, credentialFingerprint, row.operationKey,
        row.status, row.leaseUntil, row.credentialFingerprint) ?? getInbox.get(row.operationKey)));
    },

    consumeReadNonce(source, tenant, nonce, expiresAt, at) {
      return atomic(() => {
        pruneNonces.run(at);
        return putNonce.run(source, tenant, nonce, expiresAt, at).changes === 1;
      });
    },

    cursor(channel, tenant) {
      return getCursor.get(channel, tenant) ?? {lastChangeSeq: 0, snapshotWatermark: 0};
    },

    recordConsumedEvents(channel, tenant, {lastChangeSeq, snapshotWatermark, outboxItems}) {
      if (snapshotWatermark !== undefined) {
        return stageSnapshot(channel, tenant, {lastChangeSeq, snapshotWatermark, batches: snapshotBatches(outboxItems)});
      }
      const intents = prepareIntents(channel, tenant, lastChangeSeq, outboxItems);
      const now = new Date().toISOString();
      return atomic(() => {
        putCursor.run(channel, tenant, lastChangeSeq, 0, now);
        insertIntents(channel, tenant, intents, now);
      });
    },

    recordSnapshot(channel, tenant, {watermark, batches, signal}) {
      return stageSnapshot(channel, tenant, {lastChangeSeq: watermark, snapshotWatermark: watermark, batches, signal});
    },

    recoverDispatches(at) {
      atomic(() => recoverDispatches.run(new Date(at).toISOString(), at));
    },

    claimPending(at, leaseUntil) {
      // Skip hidden generations under a read lock. Publication is irreversible, and the update arbitrates competing claimants.
      const pending = nextPending.get();
      if (pending) return atomic(() => claimPending.get(leaseUntil, new Date(at).toISOString(), pending.operation_key));
    },

    claimReconciliation(at, leaseUntil, maxAttempts) {
      const timestamp = new Date(at).toISOString();
      return atomic(() => {
        expireReconciliations.run(timestamp, maxAttempts, at);
        return claimReconciliation.get(leaseUntil, timestamp, maxAttempts, at);
      });
    },

    finishOutbox(row, {status, providerMessageKey = null, error = null, retryAt = null}) {
      const now = new Date().toISOString();
      const encoded = error === null ? null : JSON.stringify(error);
      return atomic(() => finishOutbox.run(status, providerMessageKey, status === 'delivered' ? now : null, encoded, retryAt, now,
        row.operation_key, row.status, row.lease_until).changes === 1);
    },

    recordReadReceipt(operationKey, readAt) {
      if (!isText(readAt) || !Number.isFinite(Date.parse(readAt))) throw new TypeError('Invalid provider read timestamp');
      return atomic(() => recordRead.run(new Date(readAt).toISOString(), operationKey).changes === 1);
    },
  };
}
