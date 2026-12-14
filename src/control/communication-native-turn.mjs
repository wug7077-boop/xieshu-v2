import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { credentialPath, digest } from './communication-access.mjs';
import { promptBoundary } from './communication-transcript.mjs';
import { workerPromptExclusion } from '../domain/clarification-hook.mjs';
import { STOP_BLOCK_LIMIT } from '../domain/stop-guard-hook.mjs';

const SHELL_COMMS = new Set(['sh', 'dash', 'bash', 'zsh', 'ksh']);
// 仅匹配 Codex 已知的完整模板。Stop 没有原文，沿用提交时写入的原文摘要。
const codexPredictionSignature = digest(
  'Do not call any tools and do not continue the task. Write the message the user is most likely to send you next, ' +
  'worded the way they write to you: a short, direct request of at most 20 words. Prefer a concrete next step that follows from your last reply. ' +
  'Reply with only that message, no quotes or preamble. Reply NO_PREDICTION only if the user has said they are done.');

function procStat(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const open = text.indexOf('(');
    const close = text.lastIndexOf(')');
    if (open < 0 || close <= open) return null;
    const comm = text.slice(open + 1, close);
    const fields = text.slice(close + 2).trim().split(/\s+/);
    const ppid = Number(fields[1]);
    const starttime = fields[19];
    if (!Number.isSafeInteger(ppid) || !starttime) return null;
    return {pid, comm, ppid, starttime};
  } catch {
    return null;
  }
}

export function launchInstanceId(env = process.env) {
  // 仅使用单次启动级令牌；不得回退到跨多次 agy -r 保持不变的终端句柄（ORCA_TERMINAL_HANDLE / TERM_SESSION_ID）。
  for (const [key, value] of [
    ['ORCA_AGENT_LAUNCH_TOKEN', env?.ORCA_AGENT_LAUNCH_TOKEN],
    ['ORCA_AGENT_SESSION_SPAWN_TOKEN', env?.ORCA_AGENT_SESSION_SPAWN_TOKEN],
  ]) {
    if (typeof value === 'string' && value.trim()) return `${key}:${value.trim()}`;
  }
  let current = procStat(process.ppid);
  for (let depth = 0; depth < 4 && current && SHELL_COMMS.has(current.comm); depth++) {
    const parent = procStat(current.ppid);
    if (!parent) break;
    current = parent;
  }
  if (current) return `host:${current.pid}:${current.starttime}`;
  return `ppid:${process.ppid}`;
}

// A private lifecycle receipt associates Stop with its actual prompt across hook processes.
// Store only identity, provenance and the accepted event position, never native prompt contents.
export function nativeTurnStore(session, env, payload, agent) {
  const db = new DatabaseSync(credentialPath('agent',session,env) + '.turns.sqlite',{timeout:2000});
  db.exec(`CREATE TABLE IF NOT EXISTS native_turns (
    position INTEGER PRIMARY KEY, native TEXT NOT NULL, native_turn TEXT, turn TEXT NOT NULL UNIQUE,
    signature TEXT NOT NULL, human INTEGER NOT NULL, received INTEGER, received_thread_id TEXT,
    stopped INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS startup_deliveries (agent TEXT, native TEXT, digest TEXT NOT NULL, PRIMARY KEY(agent,native));
  CREATE TABLE IF NOT EXISTS native_prompt_boundaries(turn TEXT PRIMARY KEY, file TEXT NOT NULL, floor INTEGER NOT NULL, fresh INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS native_overlapping_turns(turn TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS native_drive_blocks (
    native_session TEXT NOT NULL, thread_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(native_session,thread_id)
  );
  CREATE TABLE IF NOT EXISTS native_launch_instances (
    agent TEXT NOT NULL, native TEXT NOT NULL, instance TEXT NOT NULL,
    resume_step INTEGER, resume_key TEXT, PRIMARY KEY(agent,native)
  )`);
  const receivedThreadColumn = db.prepare("SELECT 1 FROM pragma_table_info('native_turns') WHERE name='received_thread_id'");
  if (!receivedThreadColumn.get()) {
    try {
      db.exec('BEGIN IMMEDIATE');
      if (!receivedThreadColumn.get()) db.exec('ALTER TABLE native_turns ADD COLUMN received_thread_id TEXT');
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      db.close();
      throw error;
    }
  }
  const native = typeof payload.session_id === 'string' ? payload.session_id : '';
  const nativeTurn = typeof payload.turn_id === 'string' && payload.turn_id.trim() ? payload.turn_id : null;
  const instance = launchInstanceId(env);
  const isPrediction = signature => agent === 'codex' && signature === codexPredictionSignature;
  // 先固定 {threadId}，首读后补上 requestId（null 表示留言）。合法线程 ID 不以 { 开头。
  // 领取写入资格后只保留裸线程 ID。升级前的裸 ID 也按已尝试处理，缺回执仍不可重发。
  function decodeTurn(row) {
    if (!row) return row;
    row.prediction = isPrediction(row.signature);
    const target = row.received_thread_id;
    row.archivePlan = target?.startsWith('{') ? JSON.parse(target) : null;
    if (row.archivePlan) row.received_thread_id = row.archivePlan.threadId;
    return row;
  }
  const latest = () => decodeTurn(db.prepare(
    'SELECT * FROM native_turns WHERE native=? ORDER BY position DESC LIMIT 1').get(native));
  const byKey = db.prepare('SELECT * FROM native_turns WHERE turn=?');
  const archiveState = turn => decodeTurn(byKey.get(turn));
  function submitted(prompt) {
    const signature = digest(prompt);
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = latest();
      const supplied = payload.prompt_id || nativeTurn;
      let external = supplied && digest(JSON.stringify([native,supplied,signature]));
      let row = external ? archiveState(external)
        : previous?.native_turn === null && previous.signature === signature && !previous.stopped ? previous : null;
      if (row && row.native_turn !== nativeTurn) {
        external = digest(JSON.stringify([native,nativeTurn,supplied,signature]));
        row = archiveState(external);
      }
      if (!row) {
        const turn = external || randomUUID();
        const canArchive = !isPrediction(signature) && prompt.trim() && !workerPromptExclusion(prompt);
        db.prepare('INSERT INTO native_turns(native,native_turn,turn,signature,human) VALUES(?,?,?,?,?)')
          .run(native,nativeTurn,turn,signature,canArchive ? 1 : 0);
        if (!nativeTurn) {
          const boundary = promptBoundary(payload);
          if (boundary) db.prepare('INSERT INTO native_prompt_boundaries VALUES(?,?,?,?)')
            .run(turn,boundary.file,boundary.floor,!previous || previous.stopped ? 1 : 0);
        }
        // 即使具名 Stop 已先行办结，也保留曾交错的事实。
        db.prepare(`INSERT OR IGNORE INTO native_overlapping_turns
          SELECT turn FROM native_turns WHERE native=? AND stopped=0 AND EXISTS
          (SELECT 1 FROM native_turns WHERE native=? AND stopped=0 AND turn<>?)`).run(native,native,turn);
        row = latest();
      }
      db.exec('COMMIT');
      return row;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }

  const clearDrive = threadId => db.prepare('DELETE FROM native_drive_blocks WHERE native_session=? AND thread_id=?').run(native, threadId);
  function stopAttempt(threadId, {driveState, lastSequence, agentStopped}, {reason, turn} = {}) {
    if (driveState.state !== 'RUNNABLE') {
      clearDrive(threadId);
      return {};
    }
    if (agentStopped) return {reported: agentStopped.sequence};
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare('SELECT data FROM native_drive_blocks WHERE native_session=? AND thread_id=?').get(native, threadId);
      let state = row && JSON.parse(row.data);
      const {fingerprint} = driveState;
      const pending = driveState.pending.map(item => item.id);
      const owed = new Set(pending);
      // Keep an unconfirmed write intact until the server answers on its original key.
      if (!state || (!state.report && state.pending.some(id => !owed.has(id)))) {
        state = {key: digest(JSON.stringify([session, native, threadId, fingerprint, lastSequence])),
          count: 0, seen: [], pending};
      }
      const turnKey = nativeTurn ?? turn ?? null;
      const distinct = !state.seen.includes(fingerprint);
      // The runtime flag is shared by all Stop hooks. It counts a repeated state only if this hook
      // previously blocked the same native turn. Duplicate delivery of the original Stop is free.
      const ownContinuation = payload.stop_hook_active === true && state.count > 0 && state.turn === turnKey;
      if (reason || (state.count >= STOP_BLOCK_LIMIT && (state.seen.length >= STOP_BLOCK_LIMIT || distinct || ownContinuation))) {
        state.report ??= {operationKey: 'agent-stop-' + state.key, fingerprint, reason: reason ?? 'block-limit'};
      } else if (distinct || ownContinuation) {
        state.count++;
        if (distinct) state.seen.push(fingerprint);
      }
      state.pending = pending;
      state.turn = turnKey;
      db.prepare(`INSERT INTO native_drive_blocks VALUES(?,?,?) ON CONFLICT(native_session,thread_id)
        DO UPDATE SET data=excluded.data`).run(native, threadId, JSON.stringify(state));
      db.exec('COMMIT');
      return {block: !state.report, report: state.report};
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  function observeLaunchInstance(agent, {eventName, initialNumSteps, explicitResumeKey} = {}) {
    if (!native) return {resumeKey: explicitResumeKey};
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = db.prepare(
        'SELECT instance, resume_step AS resumeStep, resume_key AS resumeKey FROM native_launch_instances WHERE agent=? AND native=?'
      ).get(agent, native);
      if (eventName === 'SessionStart') {
        db.prepare(`INSERT INTO native_launch_instances(agent, native, instance, resume_step, resume_key)
          VALUES(?, ?, ?, NULL, ?)
          ON CONFLICT(agent, native) DO UPDATE SET instance=excluded.instance, resume_step=NULL, resume_key=excluded.resume_key`)
          .run(agent, native, instance, explicitResumeKey ?? null);
        db.exec('COMMIT');
        return {resumeKey: explicitResumeKey};
      }
      if (agent === 'antigravity' && eventName === 'PreInvocation') {
        const resumedSteps = Number.isSafeInteger(initialNumSteps) && initialNumSteps > 1;
        if (!resumedSteps) {
          if (!row || row.instance !== instance) {
            db.prepare(`INSERT INTO native_launch_instances(agent, native, instance, resume_step, resume_key)
              VALUES(?, ?, ?, NULL, NULL)
              ON CONFLICT(agent, native) DO UPDATE SET instance=excluded.instance, resume_step=NULL, resume_key=NULL`)
              .run(agent, native, instance);
          }
          db.exec('COMMIT');
          return {resumeKey: undefined};
        }
        if (!row || row.instance !== instance) {
          const resumeKey = 'resume-' + digest(JSON.stringify(['antigravity', native, instance, initialNumSteps]));
          db.prepare(`INSERT INTO native_launch_instances(agent, native, instance, resume_step, resume_key)
            VALUES(?, ?, ?, ?, ?)
            ON CONFLICT(agent, native) DO UPDATE SET instance=excluded.instance, resume_step=excluded.resume_step, resume_key=excluded.resume_key`)
            .run(agent, native, instance, initialNumSteps, resumeKey);
          db.exec('COMMIT');
          return {resumeKey};
        }
        const sameBoundary = row.resumeStep === initialNumSteps && typeof row.resumeKey === 'string' && row.resumeKey;
        db.exec('COMMIT');
        return {resumeKey: sameBoundary ? row.resumeKey : undefined};
      }
      db.exec('COMMIT');
      return {resumeKey: explicitResumeKey};
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    launchInstance: instance,
    submitted,
    stopAttempt,
    clearDrive,
    observeLaunchInstance,
    takeStartupDigest(agent) {
      if (native) return db.prepare('DELETE FROM startup_deliveries WHERE agent=? AND native=? RETURNING digest')
        .get(agent, native)?.digest;
    },
    rememberStartupDigest(agent, signature) {
      if (native) db.prepare('INSERT OR REPLACE INTO startup_deliveries VALUES(?,?,?)').run(agent, native, signature);
    },
    current() {
      if (!native || (payload.turn_id != null && !nativeTurn)) return null;
      if (nativeTurn) {
        const rows = db.prepare('SELECT * FROM native_turns WHERE native=? AND native_turn=? LIMIT 2').all(native,nativeTurn);
        return rows.length === 1 ? decodeTurn(rows[0]) : null;
      }
      const row = latest();
      if (!row || !this.isIsolated(row)) return null;
      // 原生 Stop 缺少身份时，旧内部 Stop 即使晚到一个完整回合也不能占用新提问。
      const mixed = db.prepare(`SELECT 1 FROM native_turns JOIN native_overlapping_turns USING(turn)
        WHERE native=? AND native_turn IS NULL LIMIT 1`).get(native);
      return mixed ? null : row;
    },
    fromTranscript(proof) {
      const row = latest();
      if (!native || !row || nativeTurn || row.native_turn || row.signature !== proof.signature) return null;
      const boundary = db.prepare('SELECT * FROM native_prompt_boundaries WHERE turn=?').get(row.turn);
      if (boundary?.file !== proof.file || boundary.floor > proof.offset) return null;
      // 相邻轮次仍在运行时，真人回合需要前一条用户事件已有显式回传的证据。
      if (row.human && !boundary.fresh) {
        const previous = db.prepare('SELECT received,human FROM native_turns WHERE native=? AND position<? ORDER BY position DESC LIMIT 1')
          .get(native,row.position);
        if (!previous?.human || !previous.received) return null;
        return {...row,requirePriorReply:previous.received};
      }
      return row;
    },
    isIsolated(row) {
      if (latest()?.turn !== row.turn) return false;
      // 同时核对升级前留下的未办结收据。
      return !db.prepare(`SELECT 1 FROM native_overlapping_turns WHERE turn=?
        UNION ALL SELECT 1 FROM native_turns WHERE native=? AND turn<>?
        AND (stopped=0 OR native_turn=?) LIMIT 1`).get(row.turn,native,row.turn,row.native_turn);
    },
    archiveState,
    prepareArchive(turn, plan) {
      const prior = Object.hasOwn(plan, 'requestId') ? JSON.stringify({threadId: plan.threadId}) : null;
      db.prepare(`UPDATE native_turns SET received_thread_id=? WHERE turn=? AND human=1 AND stopped=0
        AND received IS NULL AND received_thread_id IS ?`).run(JSON.stringify(plan), turn.turn, prior);
      Object.assign(turn, archiveState(turn.turn));
      return turn.received_thread_id === plan.threadId && turn.human && !turn.stopped;
    },
    // 预读未命中后才争抢一次写入机会。其他进程可能已提交、核实回执或终止本轮。
    beginArchive(turn) {
      const plan = turn.archivePlan;
      if (!plan || !Object.hasOwn(plan, 'requestId')) return false;
      return db.prepare(`UPDATE native_turns SET received_thread_id=? WHERE turn=? AND human=1 AND stopped=0
        AND received IS NULL AND received_thread_id=?`).run(plan.threadId, turn.turn, JSON.stringify(plan)).changes === 1;
    },
    recorded(turn, sequence, threadId) {
      const plan = turn.archivePlan;
      return db.prepare(`UPDATE native_turns SET received=?, received_thread_id=? WHERE turn=? AND human=1 AND stopped=0
        AND (received IS NULL OR received=?) AND (received_thread_id IS NULL OR received_thread_id IN (?,?))`)
        .run(sequence, threadId, turn.turn, sequence, threadId, plan?.threadId === threadId ? JSON.stringify(plan) : null).changes === 1;
    },
    exclude(turn) {
      db.prepare('UPDATE native_turns SET human=0 WHERE turn=? AND received IS NULL').run(turn);
    },
    stopped(turn) {
      db.prepare('UPDATE native_turns SET stopped=1 WHERE turn=?').run(turn);
    },
    close: () => db.close(),
  };
}
