// 受管工作树 PreToolUse 护栏控制端：只读识别受管身份、归一化可信路径并执行领域判定。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasTable, hookDatabaseMissing, readHookDatabase, readHookRegistry } from './hook-registry-read.mjs';
import { validStoredPathFloor } from '../domain/project.mjs';
import { parseGitHubRemote } from '../domain/clarification-hook.mjs';
import {
  evaluatePreToolGuard, formatPreToolOutput, parsePreToolPayload,
} from '../domain/pretool-guard-hook.mjs';

export const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const digest = value => createHash('sha256').update(value).digest('hex');
const pass = () => ({action: 'pass'});

function git(cwd, args, {missing = false, missingOrigin = false} = {}) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', timeout: 400, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
    if (missingOrigin && error.status === 2) return '';
    if (missing && error.status === 1 && !error.stderr) return '';
    throw error;
  }
}

/** 仅接受受管任务树：linked worktree，且不是 main 主检出或澄清树。 */
function gitLocation(cwd) {
  const [gitDir, common, top, ref] = git(cwd, [
    'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel',
    '--symbolic-full-name', 'HEAD',
  ]).trimEnd().split('\n');
  const privateDir = realpathSync.native(gitDir);
  const commonDir = realpathSync.native(common);
  if (path.dirname(privateDir) !== path.join(commonDir, 'worktrees')) return null;
  if (ref?.startsWith('refs/heads/xieshu/clarification/')) return null;
  return {gitDir: privateDir, commonDir, top};
}

/** 活跃期 reserved / attempted / confirmed 且有 writer_bindings 的任务才受管。 */
function readBinding({gitDir, commonDir}, timeout) {
  const filename = path.join(commonDir, 'xieshu-v2', 'writer-claims.sqlite');
  return readHookDatabase(filename, {timeout}, db => {
    const key = digest(gitDir);
    if (hasTable(db, 'readonly_workspaces') && db.prepare('SELECT 1 FROM readonly_workspaces WHERE git_dir_key=?').get(key)) {
      return {readonly: true};
    }
    if (!hasTable(db, 'writer_operations')) return null;
    const claim = db.prepare(`SELECT repository, workflow_id AS workflowId, slice_id AS sliceId, operation_id AS operationId, session_id AS sessionId, phase
      FROM writer_operations WHERE git_dir_key=? AND phase IN ('reserved','attempted','confirmed')`).get(key);
    if (!claim) return null;
    if (!hasTable(db, 'writer_bindings')) return {claim, binding: null};
    const binding = db.prepare('SELECT role, base_sha AS baseSha, path_policy AS policy FROM writer_bindings WHERE operation_id=?').get(claim.operationId);
    return {claim, binding};
  });
}

function registryPath(location, filename) {
  if (filename) return path.isAbsolute(filename) ? filename : null;
  const relative = path.join('xieshu-v2', 'projects', 'registry.sqlite');
  const controlCommon = git(controlRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {missing: true}).trimEnd();
  const controlRegistry = controlCommon && path.join(controlCommon, relative);
  return controlRegistry && !hookDatabaseMissing(controlRegistry) ? controlRegistry : path.join(location.commonDir, relative);
}

function agentConfigDirs(home) {
  return ['.claude', '.codex', '.gemini', '.orca'].map(name => path.join(home, name));
}

/** 控制端按可信控制路径给出归一化保护目标；领域层只接收这些已解析的绝对路径。 */
function guardFacts(location, registry, {home, env}) {
  const source = path.join(location.commonDir, 'xieshu-v2');
  const registryDir = path.dirname(registry);
  const protectedRead = [path.join(source, 'git-hooks'), path.join(registryDir, 'clarification-authorities')];
  const stateRoots = [path.resolve(registryDir, '..', 'tasks'), path.resolve(controlRoot, env.XIESHU_STATE_DIR ?? '.xieshu/tasks')];
  const protectedWrite = [
    source,
    path.join(location.gitDir, 'xieshu-stop-guard'),
    path.join(location.commonDir, 'config'),
    path.join(location.commonDir, 'config.worktree'),
    ...[registry, registry + '-wal', registry + '-shm', registry + '-journal'],
    path.join(registryDir, 'clarification-authorities'),
    ...stateRoots,
  ];
  const tempRoots = [tmpdir(), '/tmp'];
  if (typeof env.TMPDIR === 'string' && path.isAbsolute(env.TMPDIR)) tempRoots.push(env.TMPDIR);
  return {
    cwd: location.top,
    treeRoot: location.top,
    home,
    tempRoots: [...new Set(tempRoots.map(root => path.resolve(root)))],
    protectedRead,
    protectedWrite,
    governanceManifestPaths: [path.join(location.top, 'docs', 'code-governance.json')],
    gitConfigPaths: protectedWrite.filter(target => target.includes(path.sep + 'config')),
    agentConfigDirs: agentConfigDirs(home),
  };
}

/**
 * 核对受管身份并执行规则。身份库不可读时拒绝本次调用，供恢复后重试。
 * 用户级入口无条件按任务身份执行单次判定；仓内配置文件不改变这一口径，避免双重判定或漏判。
 */
export function runPreToolGuardHook({
  stdinText, agent, filename = process.env.XIESHU_PROJECT_STATE,
  env = process.env, home = homedir(), cwd = process.cwd(), readTimeoutMs,
} = {}) {
  try {
    const payload = parsePreToolPayload(stdinText, agent);
    if (!payload || payload.malformed) return pass();
    const location = gitLocation(payload.cwd || cwd);
    if (!location) return pass();
    const identity = guardIdentity(location, filename, readTimeoutMs);
    if (['claims-unreadable', 'registry-unreadable', 'invalid-pinned-policy'].includes(identity.reason)) {
      return {action: 'deny', rule: 'guard-state-unavailable',
        reason: `guard-state-unavailable (${identity.reason})：无法核对受管工作树状态，请在状态库可读后重试`};
    }
    if (!identity.covered) return pass();
    const facts = guardFacts(location, identity.registry, {home, env});
    return evaluatePreToolGuard({payload, facts: {...facts, readonly: identity.role === 'read-only-acceptance'}});
  } catch {
    return pass();
  }
}

function guardIdentity(location, filename, timeout) {
  const skipped = reason => ({covered: false, reason});
  const result = readBinding(location, timeout);
  const claimsUnreadable = result.status === 'unreadable';
  const binding = result.value;
  if (!claimsUnreadable) {
    if (!binding) return skipped('no-active-claim');
    if (binding.readonly) {
      const registry = filename && path.isAbsolute(filename) ? filename : path.join(location.commonDir, 'xieshu-v2', 'projects', 'registry.sqlite');
      return {covered: true, location: location.top, role: 'read-only-acceptance', registry};
    }
    if (!binding.binding) return skipped('missing-binding');
    if (!['delivery', 'slice', 'governance'].includes(binding.binding.role)) return skipped('invalid-pinned-policy');
    try {
      const {digest: pin, ...policy} = JSON.parse(binding.binding.policy);
      const {workflowId, sliceId, repository} = binding.claim;
      if (pin !== digest(JSON.stringify(policy)) || !validStoredPathFloor(policy) ||
          !Array.isArray(policy.rules) || !Array.isArray(policy.exceptions) ||
          policy.version !== digest(JSON.stringify([1, policy.repository, policy.rules])) ||
          policy.repository.toLowerCase() !== repository ||
          policy.taskId !== (binding.binding.role === 'slice' ? workflowId + '/' + sliceId : workflowId)) {
        return skipped('invalid-pinned-policy');
      }
    } catch { return skipped('invalid-pinned-policy'); }
  }
  let repository, registry;
  try {
    repository = parseGitHubRemote(git(location.top, ['remote', 'get-url', 'origin'], {missingOrigin: true}));
    if (!repository || binding?.claim.repository && binding.claim.repository.toLowerCase() !== repository) return skipped('origin-mismatch');
    registry = registryPath(location, filename);
  } catch {
    return skipped(claimsUnreadable ? 'claims-unreadable' : 'unmanaged-tree');
  }
  const state = readHookRegistry(registry, repository, 'agent-pretool-guard', {timeout});
  if (state.status === 'unreadable') return skipped(claimsUnreadable ? 'claims-unreadable' : 'registry-unreadable');
  if (!state.value?.registered) return skipped('project-not-registered');
  if (!state.value.pluginEnabled) return skipped('guard-disabled');
  if (claimsUnreadable) return skipped('claims-unreadable');
  return {covered: true, location: location.top, repository, registry,
    role: binding.binding.role, phase: binding.claim.phase};
}

/** 只读回读当前工作树是否受护栏覆盖，并把未覆盖的具体原因交给诊断使用。 */
export function readPreToolGuardCoverage({
  filename = process.env.XIESHU_PROJECT_STATE, cwd = process.cwd(), readTimeoutMs,
} = {}) {
  try {
    const location = gitLocation(cwd);
    return location ? guardIdentity(location, filename, readTimeoutMs) : {covered: false, reason: 'unmanaged-tree'};
  } catch {
    return {covered: false, reason: 'unmanaged-tree'};
  }
}

/** 把护栏结果按 Agent 协议序列化为 JSON。 */
export function pretoolHookOutput(agent, stdinText, options) {
  return formatPreToolOutput(agent, runPreToolGuardHook({stdinText, agent, ...options}));
}
