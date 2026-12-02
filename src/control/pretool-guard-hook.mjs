// 受管工作树 PreToolUse 护栏控制端：只读识别受管身份、归一化可信路径并执行领域判定。
// 热路径只使用 node 内置模块与零 I/O 领域层；登记库与装配模块在管理函数内按需加载。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseGitHubRemote } from '../domain/clarification-hook.mjs';
import {
  evaluatePreToolGuard, formatPreToolOutput, parsePreToolPayload,
} from '../domain/pretool-guard-hook.mjs';

export const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
export const pretoolHookDefinition = Object.freeze({
  key: 'pretool-guard',
  tag: 'xieshu-pretool-guard-hook',
  event: 'PreToolUse',
  script: 'bin/pretool-guard-hook.mjs',
  matchers: Object.freeze({claude: 'Bash|Read|Write|Edit|NotebookEdit', codex: 'Bash|apply_patch'}),
  agents: Object.freeze(['claude', 'codex']),
  formatFallback: () => ({}),
});

const digest = value => createHash('sha256').update(value).digest('hex');
const empty = () => ({});
const pass = () => ({action: 'pass'});

function git(cwd, args, {missing = false} = {}) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', timeout: 400, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch (error) {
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
function readBinding({gitDir, commonDir}) {
  const filename = path.join(commonDir, 'xieshu-v2', 'writer-claims.sqlite');
  if (!existsSync(filename)) return null;
  const db = new DatabaseSync(filename, {readOnly: true, timeout: 200});
  try {
    const claim = db.prepare(`SELECT repository, workflow_id AS workflowId, slice_id AS sliceId, operation_id AS operationId, session_id AS sessionId
      FROM writer_operations WHERE git_dir_key=? AND phase IN ('reserved','attempted','confirmed')`).get(digest(gitDir));
    if (!claim) return null;
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_bindings'").get();
    if (!table) return {claim, binding: null};
    const binding = db.prepare('SELECT role, base_sha AS baseSha FROM writer_bindings WHERE operation_id=?').get(claim.operationId);
    return binding ? {claim, binding} : {claim, binding: null};
  } finally {
    db.close();
  }
}

function registryPath(location, filename) {
  if (filename) return path.isAbsolute(filename) ? filename : null;
  const relative = path.join('xieshu-v2', 'projects', 'registry.sqlite');
  const controlCommon = git(controlRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], {missing: true}).trimEnd();
  const controlRegistry = controlCommon && path.join(controlCommon, relative);
  return controlRegistry && existsSync(controlRegistry) ? controlRegistry : path.join(location.commonDir, relative);
}

function projectEnabled(registry, repository) {
  if (!existsSync(registry)) return false;
  const db = new DatabaseSync(registry, {readOnly: true, timeout: 200});
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'").get()) return false;
    const row = db.prepare('SELECT data FROM projects WHERE repository=?').get(repository.toLowerCase());
    if (!row) return false;
    return JSON.parse(row.data).state !== 'removed';
  } finally {
    db.close();
  }
}

function guardEnabled(registry, repository) {
  const db = new DatabaseSync(registry, {readOnly: true, timeout: 200});
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='flow_plugins'").get();
    if (!table) return true;
    const row = db.prepare('SELECT data FROM flow_plugins WHERE id=? AND scope=?')
      .get('agent-pretool-guard', 'repository:' + repository.toLowerCase());
    return row ? Boolean(JSON.parse(row.data).enabled) : true;
  } finally {
    db.close();
  }
}

function agentConfigDirs(home) {
  return ['.claude', '.codex', '.gemini', '.orca'].map(name => path.join(home, name));
}

/** 控制端按可信控制路径给出归一化保护目标；领域层只接收这些已解析的绝对路径。 */
function guardFacts(location, {home, env}) {
  const common = path.join(location.commonDir, 'xieshu-v2');
  const registry = path.join(common, 'projects', 'registry.sqlite');
  const registryDir = path.dirname(registry);
  const protectedRead = [path.join(common, 'git-hooks', 'push-token'), path.join(registryDir, 'clarification-authorities')];
  const protectedWrite = [
    common,
    path.join(location.gitDir, 'xieshu-stop-guard'),
    path.join(location.commonDir, 'config'),
    path.join(location.commonDir, 'config.worktree'),
    registry, registry + '-wal', registry + '-shm', registry + '-journal',
    path.join(registryDir, 'clarification-authorities'),
    path.join(registryDir, '..', 'tasks'),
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
    gitConfigPaths: protectedWrite.filter(target => target.includes(path.sep + 'config')),
    agentConfigDirs: agentConfigDirs(home),
  };
}

/**
 * 一次受管身份核对与规则判定。任何异常一律静默透传，输出绝不携带强制 allow。
 * scope=user 时仓内已有 Hook 不重复判定，由仓级入口执行。
 */
export function runPreToolGuardHook({
  stdinText, agent, scope = 'user', filename = process.env.XIESHU_PROJECT_STATE,
  env = process.env, home = homedir(), cwd = process.cwd(),
} = {}) {
  try {
    const payload = parsePreToolPayload(stdinText, agent);
    if (!payload || payload.malformed) return pass();
    const location = gitLocation(payload.cwd || cwd);
    if (!location) return pass();
    const binding = readBinding(location);
    if (!binding?.binding || !['delivery', 'slice', 'governance'].includes(binding.binding.role)) return pass();
    const repository = parseGitHubRemote(git(location.top, ['remote', 'get-url', 'origin']));
    if (!repository || binding.claim.repository && binding.claim.repository.toLowerCase() !== repository) return pass();
    const registry = registryPath(location, filename);
    if (!registry || !projectEnabled(registry, repository) || !guardEnabled(registry, repository)) return pass();
    const facts = guardFacts(location, {home, env});
    return evaluatePreToolGuard({payload, facts});
  } catch {
    return pass();
  }
}

/** 入口把领域决策序列化成两端共同的 JSON；不可判定一律输出 {}。 */
export function pretoolHookOutput(agent, stdinText, options) {
  return formatPreToolOutput(agent, runPreToolGuardHook({stdinText, agent, ...options}));
}

export function planPretoolGuardHooks(action, targetDir, options = {}) {
  return import('./session-hook-config.mjs').then(({planSessionHooks}) => Promise.resolve(planSessionHooks(action, targetDir, {
    ...options,
    agents: options.agents ?? pretoolHookDefinition.agents,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: pretoolHookDefinition,
  })));
}

export function managePretoolGuardHooks(action, targetDir, options = {}) {
  return import('./session-hook-config.mjs').then(({manageSessionHooks}) => Promise.resolve(manageSessionHooks(action, targetDir, {
    ...options,
    agents: options.agents ?? pretoolHookDefinition.agents,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: pretoolHookDefinition,
  })));
}

export async function hasActiveRepoPretoolGuard(top, agent, statePath) {
  const {hasActiveRepoSessionHook} = await import('./session-hook-config.mjs');
  return hasActiveRepoSessionHook(
    top, agent, pretoolHookDefinition, {controlRoot, statePath},
  );
}
