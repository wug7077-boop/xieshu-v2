import { activityStore } from './activity.mjs';
import { payloadDigest, readSnapshot, repositoryKey } from './db.mjs';
import { streamSources } from './schema.mjs';

export function commandStore(db, atomic) {
  function commandReceipt({scopeKey, actorScope, operationKey}) {
    const row = db.prepare(`SELECT command_type AS commandType, payload_digest AS payloadDigest, status,
      receipt_json, created_at AS createdAt FROM command_receipts
      WHERE scope_key=? AND actor_scope=? AND operation_key=?`).get(scopeKey, actorScope, operationKey);
    if (!row) return null;
    const {receipt_json, ...record} = row;
    return {...record, receipt: JSON.parse(receipt_json)};
  }

  function matchingCommandReceipt(command, digest = payloadDigest(command.payload, command.expectedVersion)) {
    const previous = commandReceipt(command);
    if (previous && (previous.commandType !== command.commandType || previous.payloadDigest !== digest)) {
      throw Object.assign(new Error('操作键已用于不同的命令或载荷'), {status: 409, code: 'idempotency-payload-mismatch'});
    }
    return previous;
  }

  function executeCommand(command, apply, {beforeMatch, replay = receipt => receipt} = {}) {
    return atomic(() => {
      const {scopeKey, actorScope, operationKey, commandType, payload, expectedVersion, currentVersion, shouldRecord} = command;
      if (expectedVersion !== undefined && typeof currentVersion !== 'function') {
        throw new TypeError('校验版本需要同步读取当前版本');
      }
      const digest = payloadDigest(payload, expectedVersion);
      if (typeof beforeMatch?.()?.then === 'function') throw new TypeError('命令授权必须同步完成');
      const previous = matchingCommandReceipt(command, digest);
      if (previous) return replay(previous.receipt);
      if (expectedVersion !== undefined) {
        const version = currentVersion();
        if (typeof version?.then === 'function') throw new TypeError('校验版本需要同步读取当前版本');
        if (version !== expectedVersion) {
          throw Object.assign(new Error('目标版本已变化'), {status: 409, code: 'version-conflict'});
        }
      }
      const receipt = apply();
      if (typeof receipt?.then === 'function') throw new TypeError('命令必须同步完成');
      if (!shouldRecord || shouldRecord(receipt)) {
        db.prepare(`INSERT INTO command_receipts
          (scope_key,actor_scope,operation_key,command_type,payload_digest,status,receipt_json,created_at)
          VALUES(?,?,?,?,?,?,?,?)`).run(scopeKey, actorScope, operationKey, commandType, digest, receipt?.status ?? 200,
          JSON.stringify(receipt), new Date().toISOString());
      }
      return receipt;
    });
  }
  return {commandReceipt, matchingCommandReceipt, executeCommand};
}

export function changeStore(db, atomic, hasTable) {
  const highWater = () => db.prepare("SELECT seq FROM sqlite_sequence WHERE name='change_stream'").get()?.seq ?? 0;

  function pruneChanges(keepLast) {
    if (!Number.isSafeInteger(keepLast) || keepLast < 0) throw new TypeError('保留条数须为非负整数');
    return atomic(() => db.prepare('DELETE FROM change_stream WHERE change_seq<=?').run(highWater() - keepLast).changes);
  }

  function snapshot(repository, threadId, permits) {
    const state = {};
    for (const source of streamSources) {
      const items = state[source.list] = [];
      if ((threadId && !source.thread) || !hasTable(source.table)) continue;
      const where = [];
      const args = [];
      if (repository) { where.push(source.repository + '=?'); args.push(repository); }
      if (threadId) { where.push(source.thread + '=?'); args.push(threadId); }
      const query = `SELECT ${source.repository} AS repository, ${source.thread ?? 'NULL'} AS threadId,
        ${source.snapshotData ?? source.data} AS data FROM ${source.table} src` + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
        (source.table === 'communication_events' ? ' ORDER BY src.thread_id,src.sequence' : '');
      for (const row of db.prepare(query).iterate(...args)) {
        if (row.repository && permits(row.repository, row.threadId, source.kind)) items.push(JSON.parse(row.data));
      }
    }
    return state;
  }

  function readChanges({afterSeq = 0, repository, threadId, permits = () => true, authorize = () => permits,
    limit = 100, projectPage = page => page} = {}) {
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError('变更游标或页长无效');
    }
    if (repository) repository = repositoryKey(repository);
    return readSnapshot(db, () => {
      const latest = highWater();
      const permitsRow = authorize();
      const first = db.prepare('SELECT MIN(change_seq) AS seq FROM change_stream').get().seq;
      const trimmedThrough = first === null ? latest : first - 1;
      if (afterSeq < trimmedThrough) {
        return projectPage({kind: 'snapshot', watermark: latest, snapshot: snapshot(repository, threadId, permitsRow)});
      }
      const where = ['change_seq>?'];
      const args = [afterSeq];
      if (repository) { where.push('repository=?'); args.push(repository); }
      if (threadId) { where.push('thread_id=?'); args.push(threadId); }
      const rows = db.prepare(`SELECT change_seq AS changeSeq,repository,thread_id AS threadId,project_id AS projectId,
        container_id AS containerId,instance_id AS instanceId,entity_kind AS entityKind,event_type AS eventType,data,
        created_at AS createdAt FROM change_stream WHERE ${where.join(' AND ')} ORDER BY change_seq LIMIT ?`).all(...args, limit);
      return projectPage({kind: 'delta', watermark: rows.length === limit ? rows.at(-1).changeSeq : Math.max(afterSeq, latest),
        events: rows.filter(row => permitsRow(row.repository, row.threadId, row.entityKind))
          .map(row => ({...row, data: JSON.parse(row.data)}))});
    });
  }

  return {readChanges, pruneChanges, ...activityStore(db)};
}
