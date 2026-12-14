import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { matchesPathPolicyBinding } from '../domain/path-policy.mjs';
import { assertWorkspaceWritable, projectStorePath } from './project-registry.mjs';
import { command } from './native-orca.mjs';

const active = "('reserved','attempted','confirmed')";
const columns = `operation_id AS operationId, repository, workspace_identity AS workspaceIdentity, git_dir_key AS gitDirKey,
  workflow_id AS workflowId, slice_id AS sliceId, scope_digest AS scopeDigest, phase AS launchState,
  native_operation_id AS nativeOperationId, session_id AS sessionId`;

function identifier(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError('无效的写入权字段 ' + field);
  }
  return value;
}

function resourceOf(claim, common) {
  const repository = identifier(claim?.repository, 'repository');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new TypeError('无效的 GitHub 仓库');
  if (typeof claim.gitDir !== 'string' || !path.isAbsolute(claim.gitDir)) throw new TypeError('需要实际工作树的 Git 管理目录');
  const gitDir = realpathSync.native(claim.gitDir);
  if (gitDir !== common && path.dirname(gitDir) !== path.join(common, 'worktrees')) {
    throw new TypeError('工作树 Git 管理目录与共享仓库不符');
  }
  return { repository: repository.toLowerCase(), workspaceIdentity: identifier(claim.workspaceIdentity, 'workspaceIdentity'),
    gitDirKey: createHash('sha256').update(gitDir).digest('hex') };
}

function ownerOf(claim) {
  return {
    workflowId: identifier(claim.workflowId, 'workflowId'),
    sliceId: identifier(claim.sliceId, 'sliceId'),
    operationId: identifier(claim.operationId, 'operationId'),
  };
}

/** 任务绑定只在首次登记 claim 时随行写入：明确角色、建树基准与该任务的路径策略。 */
function bindingOf(claim, owner) {
  if (claim.binding === undefined) return undefined;
  const { role, baseSha, pathPolicy } = claim.binding ?? {};
  if (!['delivery', 'slice', 'governance'].includes(role) || typeof baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(baseSha) ||
      !matchesPathPolicyBinding(pathPolicy, pathPolicy?.repository,
        role === 'slice' ? owner.workflowId + '/' + owner.sliceId : owner.workflowId, pathPolicy?.digest)) {
    throw new TypeError('任务绑定须为 delivery、slice 或 governance，并提供建树基准与该任务的路径策略');
  }
  return { role, baseSha, pathPolicy: JSON.stringify(pathPolicy) };
}

function receipt(holder) {
  if (!holder) return null;
  return { ...holder };
}

async function gitPath(repoPath, option) {
  const output = await command('git', ['rev-parse', '--path-format=absolute', option], repoPath);
  return realpath(output.replace(/\n$/, ''));
}

function databasePath(common) {
  return path.join(common, 'xieshu-v2', 'writer-claims.sqlite');
}

const hasTable = (db, table) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
function assertSourceWritable(db, gitDirKey) {
  if (hasTable(db, 'readonly_workspaces') && db.prepare('SELECT 1 FROM readonly_workspaces WHERE git_dir_key=?').get(gitDirKey)) {
    throw Object.assign(new Error('只读验收工作树不能获取 writer claim'), {status: 422, code: 'guard-floor-violation'});
  }
}

/** Look up the most recent ownership state without creating a database for an unmanaged checkout. */
export async function readWorktreeWriter(worktreePath, binding, {requireWritable = false, includeBinding = false} = {}) {
  const [common, gitDir] = await Promise.all([
    gitPath(worktreePath, '--git-common-dir'), gitPath(worktreePath, '--absolute-git-dir'),
  ]);
  const file = databasePath(common);
  const resource = resourceOf({ ...binding, gitDir }, common);
  if (requireWritable) assertWorkspaceWritable(await projectStorePath({required: false}), resource.workspaceIdentity, gitDir);
  try {
    await stat(file);
  } catch (error) {
    if (error.code === 'ENOENT') return { resource, operation: null };
    throw error;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=10000');
    if (requireWritable) assertSourceWritable(db, resource.gitDirKey);
    if (!hasTable(db, 'writer_operations') && hasTable(db, 'readonly_workspaces')) return {resource, operation: null};
    // A released row fences old sessions even if their receipt predates writer metadata.
    const operation = db.prepare(`SELECT ${columns}, EXISTS (
        SELECT 1 FROM writer_operations retired WHERE retired.phase='released'
          AND retired.workflow_id=writer.workflow_id AND retired.session_id=writer.session_id
          AND (retired.workspace_identity=writer.workspace_identity OR retired.git_dir_key=writer.git_dir_key)
      ) AS hasRetiredSession
      FROM writer_operations writer WHERE (workspace_identity=? OR git_dir_key=?) AND phase!='waiting'
      ORDER BY phase='released', rowid DESC LIMIT 1`).get(resource.workspaceIdentity, resource.gitDirKey);
    const pin = includeBinding && operation && hasTable(db, 'writer_bindings') && db.prepare(
      'SELECT role, base_sha AS baseSha, path_policy AS pathPolicy FROM writer_bindings WHERE operation_id=?',
    ).get(operation.operationId);
    return { resource, operation: receipt(operation),
      ...(pin && {binding: {...pin, pathPolicy: JSON.parse(pin.pathPolicy)}}) };
  } finally {
    db.close();
  }
}

/** Inspect all active claims in the source repository, including Workflow-owned writers. */
export async function listActiveWriters(repoPath, repository, {requireDatabase = false, settleAcquisitions = false} = {}) {
  const file = databasePath(await gitPath(repoPath, '--git-common-dir'));
  try { await stat(file); }
  catch (error) {
    if (!requireDatabase && error.code === 'ENOENT') return [];
    throw error;
  }
  const db = new DatabaseSync(file, {readOnly: !settleAcquisitions, timeout: 5000});
  try {
    // The filesystem fence excludes later acquisitions. Wait for any transaction that already passed it.
    if (settleAcquisitions) db.exec('BEGIN IMMEDIATE');
    const key = repository?.toLowerCase() ?? null;
    if (!hasTable(db, 'writer_operations') && hasTable(db, 'readonly_workspaces')) return [];
    return db.prepare(`SELECT ${columns} FROM writer_operations
      WHERE (? IS NULL OR repository=?) AND phase IN ${active} ORDER BY operation_id`).all(key, key);
  } finally { db.close(); }
}

/** 用于归属核对的写者声明，含已释放的会话；数据库不存在时返回空，不创建。 */
export async function listWriterDeclarations(repoPath, repository) {
  const file = databasePath(await gitPath(repoPath, '--git-common-dir'));
  try { await stat(file); }
  catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const db = new DatabaseSync(file, {readOnly: true, timeout: 5000});
  try {
    if (!hasTable(db, 'writer_operations') && hasTable(db, 'readonly_workspaces')) return [];
    return db.prepare(`SELECT ${columns} FROM writer_operations
      WHERE repository=? AND phase!='waiting' ORDER BY rowid`).all(repository.toLowerCase());
  } finally { db.close(); }
}

/** All checkouts of one trusted Git repository resolve to the same resource-side database. */
export async function openWriterClaims(repoPath, {registryFilename} = {}) {
  registryFilename ??= await projectStorePath({required: false});
  const common = await gitPath(repoPath, '--git-common-dir');
  const file = databasePath(common);
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=10000');
    if (db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete' &&
        db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode !== 'delete') {
      throw new Error('写者库必须使用 DELETE 日志模式');
    }
    db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS writer_operations (
        operation_id TEXT PRIMARY KEY,
        repository TEXT NOT NULL, workspace_identity TEXT NOT NULL, git_dir_key TEXT NOT NULL,
        workflow_id TEXT NOT NULL, slice_id TEXT NOT NULL, scope_digest TEXT NOT NULL,
        phase TEXT NOT NULL CHECK (phase IN ('waiting','reserved','attempted','confirmed','released')),
        native_operation_id TEXT, session_id TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_worktree_writer ON writer_operations(workspace_identity)
        WHERE phase IN ${active};
      CREATE UNIQUE INDEX IF NOT EXISTS active_git_worktree_writer ON writer_operations(git_dir_key)
        WHERE phase IN ${active};
      CREATE TABLE IF NOT EXISTS writer_events (
        event_id INTEGER PRIMARY KEY, recorded_at TEXT NOT NULL,
        repository TEXT NOT NULL, workspace_identity TEXT NOT NULL, git_dir_key TEXT NOT NULL, action TEXT NOT NULL,
        status TEXT NOT NULL, reason TEXT, requester TEXT NOT NULL, holder TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS writer_bindings (
        operation_id TEXT PRIMARY KEY, role TEXT NOT NULL CHECK (role IN ('delivery','slice','governance')),
        base_sha TEXT NOT NULL, path_policy TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS worktree_writer_history ON writer_events(repository, workspace_identity, event_id);
      CREATE INDEX IF NOT EXISTS git_writer_history ON writer_events(repository, git_dir_key, event_id);
      COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }

  const byId = db.prepare(`SELECT ${columns} FROM writer_operations WHERE operation_id = ?`);
  const activeByIdentity = db.prepare(`SELECT ${columns} FROM writer_operations WHERE workspace_identity = ? AND phase IN ${active}`);
  const activeByGitDir = db.prepare(`SELECT ${columns} FROM writer_operations WHERE git_dir_key = ? AND phase IN ${active}`);
  const current = ({gitDirKey, workspaceIdentity}) => activeByGitDir.get(gitDirKey) ?? activeByIdentity.get(workspaceIdentity);
  const insert = db.prepare(`INSERT INTO writer_operations(operation_id,repository,workspace_identity,git_dir_key,workflow_id,slice_id,scope_digest,phase)
    VALUES (?,?,?,?,?,?,?,'waiting')`);
  const bind = db.prepare('INSERT INTO writer_bindings(operation_id, role, base_sha, path_policy) VALUES (?,?,?,?)');
  const setPhase = db.prepare('UPDATE writer_operations SET phase=? WHERE operation_id=?');
  const setNative = db.prepare('UPDATE writer_operations SET native_operation_id=? WHERE operation_id=?');
  const setSession = db.prepare("UPDATE writer_operations SET session_id=?, phase='confirmed' WHERE operation_id=?");
  const log = db.prepare(`INSERT INTO writer_events(recorded_at,repository,workspace_identity,git_dir_key,action,status,reason,requester,holder)
    VALUES (?,?,?,?,?,?,?,?,?)`);

  function decide(action, resource, owner, value, binding) {
    const { repository, workspaceIdentity, gitDirKey } = resource;
    const { operationId, workflowId, sliceId } = owner;
    const operation = byId.get(operationId);
    if (operation && (operation.repository !== repository || operation.workspaceIdentity !== workspaceIdentity || operation.gitDirKey !== gitDirKey ||
        operation.workflowId !== workflowId || operation.sliceId !== sliceId)) {
      return ['conflict', 'operation-binding-mismatch'];
    }
    if (action === 'acquire' && operation && operation.scopeDigest !== value) return ['conflict', 'scope-mismatch'];
    if (operation?.launchState === 'released') {
      return action === 'release' ? ['already-released', 'operation-released'] : ['stale', 'operation-released'];
    }
    const holder = current(resource);
    if (action === 'acquire' && !holder && lstatSync(path.join(directory, 'git-hooks.lock', 'uninstall'), {throwIfNoEntry: false})) {
      return ['busy', 'git-hooks-uninstall'];
    }
    if (action === 'acquire' && !operation) {
      insert.run(operationId, repository, workspaceIdentity, gitDirKey, workflowId, sliceId, value);
      // 已登记的 claim 不补写绑定：没有绑定的 claim 不受项目级钩子管理。
      if (binding) bind.run(operationId, binding.role, binding.baseSha, binding.pathPolicy);
    }
    if (holder && holder.operationId !== operationId) {
      return ['busy', holder.workspaceIdentity === workspaceIdentity ? 'worktree-held' : 'physical-worktree-held'];
    }
    if (action === 'acquire') {
      if (holder) return ['resumed'];
      setPhase.run('reserved', operationId);
      return ['acquired'];
    }
    if (!holder) return ['stale', 'no-held-claim'];

    switch (action) {
      case 'begin-launch':
        if (holder.launchState === 'confirmed') return ['confirmed'];
        if (holder.launchState === 'attempted') return ['reconcile', 'launch-already-attempted'];
        if (value && !value()) return ['pending', 'launch-preparation-changed'];
        setPhase.run('attempted', operationId);
        return ['launch'];
      case 'while-reserved':
        if (holder.launchState !== 'reserved' || holder.scopeDigest !== value.scopeDigest) {
          return ['conflict', 'launch-reservation-changed'];
        }
        value.update();
        return ['reserved'];
      case 'reset-refused-launch':
        if (holder.launchState !== 'attempted' || holder.scopeDigest !== value.scopeDigest ||
            holder.nativeOperationId || holder.sessionId || (value.canReset && !value.canReset())) {
          return ['conflict', 'launch-attempt-changed'];
        }
        setPhase.run('reserved', operationId);
        return ['launch-refused'];
      case 'remember-native-operation':
        if (holder.launchState === 'reserved') return ['conflict', 'launch-not-attempted'];
        if (holder.nativeOperationId && holder.nativeOperationId !== value) return ['conflict', 'native-operation-mismatch'];
        setNative.run(value, operationId);
        return ['remembered'];
      case 'confirm-launch':
        if (holder.launchState === 'reserved') return ['conflict', 'launch-not-attempted'];
        if (holder.sessionId && holder.sessionId !== value) return ['conflict', 'session-mismatch'];
        setSession.run(value, operationId);
        return ['confirmed'];
      case 'release':
        if (value !== undefined && (holder.launchState !== value?.launchState || holder.sessionId !== value?.sessionId)) {
          return ['pending', 'owner-state-changed'];
        }
        if (holder.launchState === 'attempted') return ['reconcile', 'launch-receipt-unconfirmed'];
        setPhase.run('released', operationId);
        return ['released'];
    }
  }

  function write(action, claim, value, observed, binding) {
    const resource = resourceOf(claim, common);
    const requester = ownerOf(claim);
    db.exec('BEGIN IMMEDIATE');
    try {
      if (action === 'acquire') assertSourceWritable(db, resource.gitDirKey);
      const [status, reason = null] = observed ?? decide(action, resource, requester, value, binding);
      const holder = receipt(current(resource));
      const recordedAt = new Date().toISOString();
      const {lastInsertRowid} = log.run(recordedAt, resource.repository, resource.workspaceIdentity, resource.gitDirKey, action,
        status, reason, JSON.stringify(requester), holder && JSON.stringify(holder));
      db.exec('COMMIT');
      return { eventId: Number(lastInsertRowid), recordedAt, ...resource, action, status, reason, requester, holder };
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const history = db.prepare(`SELECT event_id AS eventId, recorded_at AS recordedAt, repository,
    workspace_identity AS workspaceIdentity, git_dir_key AS gitDirKey, action, status, reason, requester, holder FROM writer_events
    WHERE repository=? AND (workspace_identity=? OR git_dir_key=?) ORDER BY event_id`);
  return {
    acquire(claim) {
      if ([claim?.role, claim?.binding?.role].some(role => ['read-only-acceptance', 'clarification'].includes(role))) {
        throw Object.assign(new Error('只读验收与澄清工作树不能获取 writer claim'), {status: 422, code: 'guard-floor-violation'});
      }
      if (typeof claim?.scopeDigest !== 'string' || !/^[a-f0-9]{64}$/.test(claim.scopeDigest)) {
        throw new TypeError('写入权需要首发简报的完整 SHA-256');
      }
      assertWorkspaceWritable(registryFilename, claim.workspaceIdentity, realpathSync.native(claim.gitDir));
      return write('acquire', claim, claim.scopeDigest, undefined, bindingOf(claim, ownerOf(claim)));
    },
    beginLaunch: (claim, ready) => write('begin-launch', claim, ready),
    whileReserved: (claim, update) => write('while-reserved', claim, {scopeDigest: claim.scopeDigest, update}),
    resetRefusedLaunch: (claim, canReset) => write('reset-refused-launch', claim, {scopeDigest: claim.scopeDigest, canReset}),
    rememberNativeOperation: (claim, nativeOperationId) =>
      write('remember-native-operation', claim, identifier(nativeOperationId, 'nativeOperationId')),
    confirmLaunch: (claim, sessionId) => write('confirm-launch', claim, identifier(sessionId, 'sessionId')),
    release: (claim, expected) => write('release', claim, expected),
    // Record a refusal observed by the Orca adapter without changing the resource owner.
    note(claim, action, status, reason) {
      if (status !== 'busy' && status !== 'pending') throw new TypeError('外部核对只能记录阻断或待确认的结果');
      return write(identifier(action, 'action'), claim, undefined, [status, identifier(reason, 'reason')]);
    },
    inspect(claim) {
      const resource = resourceOf(claim, common);
      const holder = receipt(current(resource));
      return { ...resource, status: holder ? 'held' : 'free', holder };
    },
    events(claim) {
      const { repository, workspaceIdentity, gitDirKey } = resourceOf(claim, common);
      return history.all(repository, workspaceIdentity, gitDirKey).map(row => ({
        ...row, requester: JSON.parse(row.requester), holder: row.holder && JSON.parse(row.holder),
      }));
    },
    close: () => db.close(),
  };
}
