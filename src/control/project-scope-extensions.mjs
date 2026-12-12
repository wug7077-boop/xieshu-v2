import { closeSync, mkdirSync, openSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { hasScopeExtensionTable, inspectScopeExtensionLedger, readScopeExtensions } from '../agents/path-scope-extensions.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { matchesPathPolicyBinding, parsePathPolicy, parseScopeExtensions, validateScopeExtension } from '../domain/path-policy.mjs';
import { singlePrPathFloor } from './project-store.mjs';
import { isProjectGitHooksEnabled } from './config-read.mjs';
import { requireCurrentPathScopeHooks } from './project-git-hooks.mjs';

const gitCommon = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
const registered = project => project && ['active', 'paused'].includes(project.state);
const defaultPolicy = repository => parsePathPolicy(repository, {rules: []});

async function scopeAuthority(repository, run) {
  const source = await sourceRepo(repository, run);
  const common = await realpath((await run('git', gitCommon, source.path)).replace(/\n$/, ''));
  return {source, common};
}

function append(common, records) {
  mkdirSync(path.join(common, 'xieshu-v2'), {mode: 0o700, recursive: true});
  const {filename, exists} = inspectScopeExtensionLedger(common);
  if (!exists) {
    try { closeSync(openSync(filename, 'wx', 0o600)); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      inspectScopeExtensionLedger(common);
    }
  }
  const db = new DatabaseSync(filename, {timeout: 5_000});
  try {
    db.exec('BEGIN IMMEDIATE');
    // A blank 0600 file is recoverable. The schema and first grants become visible together.
    if (!hasScopeExtensionTable(db)) db.exec(`CREATE TABLE scope_extensions(
      repository TEXT NOT NULL, task_id TEXT NOT NULL, version TEXT NOT NULL, path TEXT NOT NULL,
      policy_digest TEXT NOT NULL, authorized_at TEXT NOT NULL, authorized_by TEXT NOT NULL,
      UNIQUE(repository, task_id, version, path)) STRICT`);
    const insert = db.prepare('INSERT INTO scope_extensions VALUES(?, ?, ?, ?, ?, ?, ?)');
    for (const row of records) {
      try { insert.run(row.repository, row.taskId, row.version, row.path, row.policyDigest, row.authorizedAt, row.authorizedBy); }
      catch (error) {
        if (error.errcode === 2067) throw new Error('扩窗条目已授权，不能重复追加：' + row.path);
        throw error;
      }
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

/** Only the operator CLI calls this entry. Registration is held stable across the atomic append. */
export async function authorizeProjectScopeExtensions(store, repository, value, {filename, cwd, run = command}) {
  const project = store.get(repository);
  if (!registered(project)) throw new Error('项目接入验收后才可办理扩窗');
  const canonical = project.profile.repository;
  // Validate the document before resolving the source, and recheck the version under the registration lock.
  const entries = parseScopeExtensions(canonical, (project.pathPolicy ?? defaultPolicy(canonical)).version, value);
  const {source, common} = await scopeAuthority(canonical, run);
  const [operatorFile, caller, primary] = await Promise.all([filename, cwd, source.path].map(file => realpath(file)));
  const worktrees = (await run('git', ['worktree', 'list', '--porcelain', '-z'], primary)).split('\0')
    .filter(field => field.startsWith('worktree ')).map(field => field.slice('worktree '.length));
  const within = (tree, target) => {
    const relative = path.relative(tree, target);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  };
  if (worktrees.some(tree => tree !== primary && (within(tree, operatorFile) || within(tree, caller)))) {
    throw new Error('扩窗须由可信控制树办理，配置文件与调用位置须在目标仓库的任务工作树之外');
  }
  await requireCurrentPathScopeHooks(canonical, {scopeExtensions: entries}, {run, source, common,
    installationRequested: () => isProjectGitHooksEnabled(store, canonical, 'single-pr-default')});
  return store.transaction(() => {
    const current = store.get(repository);
    if (!registered(current) || current.profile.repository !== canonical || current.onboardPlan !== project.onboardPlan) {
      throw new Error('项目登记已变化');
    }
    const policy = current.pathPolicy ?? defaultPolicy(canonical);
    const entries = parseScopeExtensions(canonical, policy.version, value);
    const currentFloor = singlePrPathFloor(store, current);
    const authorizedAt = new Date().toISOString();
    const authorizedBy = userInfo().username;
    const scopeExtensions = entries.map(entry => {
      const id = entry.taskId + '-intake';
      const reservation = store.operation(canonical, id);
      const pin = reservation?.managed?.pathPolicy;
      const request = reservation?.intakeRequest;
      if (reservation?.type !== 'issueTaskIntake' || reservation.state !== 'reserved' ||
          reservation.workflowId !== id || reservation.onboardPlan !== current.onboardPlan || !reservation.runId ||
          !request || request.acceptance || request.coordinationOnly || request.workflowId !== entry.taskId ||
          request.repository !== canonical || !Number.isSafeInteger(request.issue) || request.issue <= 0 ||
          issueTaskId(canonical, request.issue) !== entry.taskId ||
          request.pathMode !== 'strict' || !matchesPathPolicyBinding(pin, canonical, entry.taskId, request.pathPolicyDigest)) {
        throw new Error('扩窗只能追加到已登记且在途的 strict 普通工单：' + entry.taskId);
      }
      validateScopeExtension(pin, entry, currentFloor);
      return {...entry, policyDigest: pin.digest, authorizedAt, authorizedBy};
    });
    append(common, scopeExtensions);
    return {...policy, scopeExtensions};
  });
}

export async function readProjectScopeExtensions(repository, run = command) {
  try {
    const {common} = await scopeAuthority(repository, run);
    return {scopeExtensions: readScopeExtensions(common, repository)};
  } catch {
    return {scopeExtensionsUnavailable: true};
  }
}

export async function readPathPolicyWithExtensions(repository, configured, run = command) {
  const observed = await readProjectScopeExtensions(repository, run);
  return {...(configured ?? defaultPolicy(repository)), ...observed};
}
