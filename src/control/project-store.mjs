import { mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { command } from '../agents/native-orca.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const repositoryKey = repository => repository.toLowerCase();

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
  `);
  const decode = result => result ? JSON.parse(result.data) : null;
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
    putOperation(repo, operation) {
      db.prepare('INSERT OR REPLACE INTO operations VALUES(?,?,?)').run(repositoryKey(repo), operation.id, JSON.stringify(operation));
    },
  };
}
