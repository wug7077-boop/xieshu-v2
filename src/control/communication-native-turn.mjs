import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { credentialPath, digest } from './communication-access.mjs';
import { workerPromptExclusion } from '../domain/clarification-hook.mjs';

// A private lifecycle receipt associates Stop with its actual prompt across hook processes.
// Store only identity, provenance and the accepted event position, never native prompt contents.
export function nativeTurnStore(session, env, payload) {
  const db = new DatabaseSync(credentialPath('agent',session,env) + '.turns.sqlite',{timeout:2000});
  db.exec(`CREATE TABLE IF NOT EXISTS native_turns (
    position INTEGER PRIMARY KEY, native TEXT NOT NULL, native_turn TEXT, turn TEXT NOT NULL UNIQUE,
    signature TEXT NOT NULL, human INTEGER NOT NULL, received INTEGER, stopped INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS native_stop_wakes(native TEXT, event TEXT, PRIMARY KEY(native,event))`);
  const native = typeof payload.session_id === 'string' ? payload.session_id : '';
  const nativeTurn = payload.turn_id || null;
  const latest = () => db.prepare('SELECT * FROM native_turns WHERE native=? ORDER BY position DESC LIMIT 1').get(native);
  function submitted(prompt) {
    const signature = digest(prompt);
    db.exec('BEGIN IMMEDIATE');
    try {
      const previous = latest();
      const supplied = payload.prompt_id || nativeTurn;
      const external = supplied && digest(JSON.stringify([native,supplied,signature]));
      let row = external ? db.prepare('SELECT * FROM native_turns WHERE turn=?').get(external)
        : previous?.signature === signature && !previous.stopped ? previous : null;
      if (!row) {
        const turn = external || randomUUID();
        const human = prompt.trim() && !workerPromptExclusion(prompt);
        db.prepare('INSERT INTO native_turns(native,native_turn,turn,signature,human) VALUES(?,?,?,?,?)')
          .run(native,nativeTurn,turn,signature,human ? 1 : 0);
        row = latest();
      }
      db.exec('COMMIT');
      return row;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }
  return {
    submitted,
    claimWake(eventId) {
      return db.prepare('INSERT OR IGNORE INTO native_stop_wakes VALUES(?,?)').run(native,eventId).changes === 1;
    },
    current() {
      const row = latest();
      return !nativeTurn || row?.native_turn === nativeTurn ? row : null;
    },
    recorded(turn,sequence) {
      db.prepare('UPDATE native_turns SET received=? WHERE turn=?').run(sequence,turn);
    },
    stopped(turn) {
      db.prepare('UPDATE native_turns SET stopped=1 WHERE turn=?').run(turn);
    },
    close: () => db.close(),
  };
}
