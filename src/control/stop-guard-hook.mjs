import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { issueTaskId } from '../domain/issue-task.mjs';
import { REVIEW_WORKSPACE_ROLE } from '../domain/issue-review.mjs';
import { parseGitHubRemote } from '../domain/clarification-hook.mjs';
import {
  evaluateStopGuard, extractAssistantTextFromTranscript, formatStopOutput, parseStopPayload,
  stopGuardExpectedId, stopGuardLastLine, STOP_BLOCK_LIMIT,
} from '../domain/stop-guard-hook.mjs';
import { isFlowPluginEnabled } from './flow-plugins.mjs';
import { openProjectStore } from './project-store.mjs';
import { hasActiveRepoSessionHook, manageSessionHooks, planSessionHooks, userHookCodexRegistry } from './session-hook-config.mjs';

const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const tag = 'xieshu-stop-guard-hook';
const antigravityKey = 'xieshu-stop-guard';
const allow = { action: 'allow' };
const digest = value => createHash('sha256').update(value).digest('hex');
const stopHookDefinition = {
  key: 'stop-guard',
  tag,
  event: 'Stop',
  antigravityKey,
  script: 'bin/stop-guard-hook.mjs',
  formatFallback: agent => formatStopOutput(agent),
  legacyCommands: (agent, {portable}) => portable ? [legacyPortableStopCommand(agent)] : [],
};

function git(cwd, args, { missing = false } = {}) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd, encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    if (missing && error.status === 1 && !error.stderr) return '';
    throw error;
  }
}

function gitLocation(cwd) {
  const [gitDir, common, top, ref] = git(cwd, [
    'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--show-toplevel',
    '--symbolic-full-name', 'HEAD',
  ]).trimEnd().split('\n');
  const privateDir = realpathSync.native(gitDir);
  const commonDir = realpathSync.native(common);
  if (path.dirname(privateDir) !== path.join(commonDir, 'worktrees') ||
      ref?.startsWith('refs/heads/xieshu/clarification/')) return null;
  return { gitDir: privateDir, commonDir, top };
}

/** 交卷自检的任务绑定只读 confirmed 的 writer claim：有任务绑定时角色与建树基准取自绑定，没有绑定的 claim 沿用原推断。 */
function readBinding({ gitDir, commonDir }) {
  const filename = path.join(commonDir, 'xieshu-v2', 'writer-claims.sqlite');
  if (!existsSync(filename)) return null;
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 100 });
  try {
    const claim = db.prepare(`SELECT repository, workflow_id AS workflowId, slice_id AS sliceId, operation_id AS operationId, session_id AS sessionId
      FROM writer_operations WHERE git_dir_key=? AND phase='confirmed'`).get(digest(gitDir));
    if (!claim) return null;
    // 尚未被新版本打开过的 claims 库没有绑定表：其中的 claim 不带任务绑定。
    const bound = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_bindings'").get();
    const binding = bound && db.prepare('SELECT role, base_sha AS baseSha FROM writer_bindings WHERE operation_id=?')
      .get(claim.operationId);
    if (binding) return { ...claim, role: binding.role, baseSha: binding.baseSha };
    // A parallel slice can itself use one of these names.
    const role = !claim.operationId.startsWith('slice-') && ['delivery', 'governance', REVIEW_WORKSPACE_ROLE].includes(claim.sliceId)
      ? claim.sliceId : 'slice';
    return { ...claim, role };
  } finally {
    db.close();
  }
}

export function isConfirmedDeliveryWorker(cwd, sessionId) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return false;
  try {
    const location = gitLocation(cwd);
    const binding = location && readBinding(location);
    return binding?.role === 'delivery' && binding.sessionId?.toLowerCase() === sessionId;
  } catch {
    return false;
  }
}

/** 诊断与 Stop 使用同一份 confirmed claim 读法。 */
export function inspectStopGuardBinding(tree, repository) {
  try {
    const location = gitLocation(tree.path);
    if (!location) return { status: 'unavailable', detail: '所选工作树不属于交卷自检范围' };
    const binding = readBinding(location);
    if (binding?.role === REVIEW_WORKSPACE_ROLE) return { status: 'unavailable', detail: 'Reviewer 工作树沿原委托提交审查结论' };
    const expectedId = binding && stopGuardExpectedId(binding);
    if (!expectedId) return { status: 'invalid', detail: '缺少有效的工作树任务绑定或已确认的 writer claim' };
    const origin = parseGitHubRemote(git(location.top, ['remote', 'get-url', 'origin']));
    if (origin !== repository.toLowerCase() || binding.repository && binding.repository.toLowerCase() !== origin) {
      return { status: 'invalid', detail: '工作树 origin、任务绑定与登记仓库不一致' };
    }
    const { role, workflowId, sliceId, baseSha } = binding;
    // 候选委托树的角色同为 delivery，但分支与 Issue 由委托记录绑定，不按工单主树核对。
    if (role === 'delivery' && sliceId === 'delivery' && Number.isSafeInteger(tree.linkedIssue) && tree.linkedIssue > 0) {
      const issueId = issueTaskId(repository, tree.linkedIssue);
      if (workflowId !== issueId || tree.branch !== 'refs/heads/xieshu/' + issueId) {
        return { status: 'invalid', expectedId, detail: '任务绑定与所选 Orca 工单或分支不符' };
      }
    }
    if (baseSha && !/^[a-f0-9]{40}$/.test(baseSha)) return { status: 'invalid', detail: '任务绑定的建树基准 SHA 无效' };
    return { status: 'pass', expectedId, role, workflowId, sliceId, baseSha, detail: '已绑定任务 ' + expectedId };
  } catch (error) {
    return { status: 'unknown', detail: '无法读取工作树任务绑定：' + error.message };
  }
}

export function stopHookRegistry({controlRoot, workspaceGitCommonDir, env, filename = env?.XIESHU_PROJECT_STATE}) {
  if (filename) return path.isAbsolute(filename) ? filename : null;
  return defaultStopHookRegistry(controlRoot, workspaceGitCommonDir);
}

export function defaultStopHookRegistry(root, workspaceGitCommonDir) {
  const relative = path.join('xieshu-v2', 'projects', 'registry.sqlite');
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { missing: true }).trimEnd();
  const primary = common && path.join(common, relative);
  return primary && existsSync(primary) ? primary : path.join(workspaceGitCommonDir, relative);
}

export function usesDefaultStopRegistry(cwd, statePath) {
  try {
    const commonDir = git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
    return defaultStopHookRegistry(controlRoot, commonDir) === statePath;
  } catch {
    return false;
  }
}

function hasRegisteredProject(filename, repository) {
  const store = openProjectStore(filename, { readOnly: true });
  try {
    const project = store.get(repository);
    return Boolean(project && project.state !== 'removed');
  } finally {
    store.close();
  }
}

function transcriptText(filename, agent) {
  if (!filename) return '';
  const fd = openSync(filename, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile()) throw new Error('Stop transcript is not a file');
    const { size } = file;
    let length = Math.min(size, 256 * 1024);
    while (true) {
      const data = Buffer.alloc(length);
      const count = readSync(fd, data, 0, length, size - length);
      if (count !== length) throw new Error('Stop transcript changed');
      const text = data.toString('utf8');
      if (length === size) return extractAssistantTextFromTranscript(text, agent) ?? '';
      const firstNewline = text.indexOf('\n');
      const assistant = firstNewline >= 0 ? extractAssistantTextFromTranscript(text.slice(firstNewline + 1), agent) : undefined;
      if (assistant !== undefined) return assistant;
      if (length >= 4 * 1024 * 1024) throw new Error('Stop transcript tail unavailable');
      length = Math.min(size, length * 2);
    }
  } finally {
    closeSync(fd);
  }
}

function replaceJson(filename, value, mode) {
  const temporary = filename + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode, flag: 'wx' });
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function updateCounter(gitDir, key, facts, warn) {
  const directory = path.join(gitDir, 'xieshu-stop-guard');
  const filename = path.join(directory, digest(JSON.stringify(key)) + '.json');
  const initial = evaluateStopGuard(facts);
  if (initial.action === 'allow' && !existsSync(filename)) return initial;

  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!lstatSync(directory).isDirectory()) return allow;
  const lock = filename + '.lock';
  const fd = openSync(lock, 'wx', 0o600);
  try {
    const state = existsSync(filename) ? JSON.parse(readFileSync(filename, 'utf8')) : { count: 0 };
    const { count } = state;
    if (!Number.isInteger(count) || count < 0 || count > STOP_BLOCK_LIMIT) return allow;
    const fingerprint = digest(JSON.stringify([facts.head, facts.status, stopGuardLastLine(facts.text)]));
    const sameBlockedState = fingerprint === state.fingerprint;
    const decision = evaluateStopGuard({ ...facts, blockedCount: count, sameBlockedState });
    if (decision.action === 'block') {
      if (!sameBlockedState) replaceJson(filename, { count: count + 1, fingerprint }, 0o600);
    } else if (decision.limitReached) {
      warn(JSON.stringify({ hook: tag, event: 'consecutive-block-limit', expectedId: facts.expectedId, limit: STOP_BLOCK_LIMIT }));
    } else {
      rmSync(filename, { force: true });
    }
    return decision;
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}

export async function runStopGuardHook({
  stdinText, agent, scope = 'directory', filename, env = process.env, cwd = process.cwd(), warn = console.warn,
}) {
  try {
    const payload = parseStopPayload(stdinText, agent);
    if (!payload || !path.isAbsolute(payload.cwd)) return allow;
    const location = gitLocation(payload.cwd);
    if (!location) return allow;
    if (scope === 'user' && hasActiveRepoStopGuard(location.top, agent, filename, {
      env, cwd, workspaceCwd: payload.cwd, workspaceGitCommonDir: location.commonDir,
    })) return allow;
    const binding = readBinding(location);
    const expectedId = binding && stopGuardExpectedId(binding);
    if (!expectedId) return allow;

    const repository = parseGitHubRemote(git(location.top, ['remote', 'get-url', 'origin']));
    if (!repository || binding.repository && binding.repository.toLowerCase() !== repository) return allow;
    const registry = stopHookRegistry({controlRoot, workspaceGitCommonDir: location.commonDir, env, filename});
    if (!registry || !existsSync(registry) || !hasRegisteredProject(registry, repository) ||
        !await isFlowPluginEnabled('agent-stop-guard', { filename: registry, repository })) return allow;

    const text = payload.assistantText ?? transcriptText(payload.transcriptPath, agent);
    const head = git(location.top, ['rev-parse', '--verify', 'HEAD']).trimEnd();
    const status = git(location.top, ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none']);
    return updateCounter(location.gitDir, [agent, payload.sessionId, expectedId], {
      expectedId, head, baseSha: binding.baseSha, status, text, continuation: payload.continuation,
    }, warn);
  } catch {
    return allow;
  }
}

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

function legacyPortableStopCommand(agent) {
  const result = shellQuote(JSON.stringify(formatStopOutput(agent)));
  const fallback = `printf '%s\\n' ${result}`;
  const invoke = script => `node ${script} --agent ${agent} || ${fallback}`;
  const prefix = `: ${tag}; `;
  const script = 'bin/stop-guard-hook.mjs';
  const projectDir = agent === 'claude' ? '"${CLAUDE_PROJECT_DIR-}"' : "''";
  return `${prefix}root=${projectDir}; if [ -z "$root" ]; then root=$(git --no-optional-locks rev-parse --show-toplevel 2>/dev/null); fi; if [ -n "$root" ] && [ -f "$root/${script}" ]; then ${invoke('"$root/' + script + '"')}; else ${fallback}; fi`;
}

export function planStopGuardHooks(action, targetDir, options = {}) {
  return planSessionHooks(action, targetDir, {
    ...options,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: stopHookDefinition,
  });
}

export function manageStopGuardHooks(action, targetDir, options = {}) {
  return manageSessionHooks(action, targetDir, {
    ...options,
    controlRoot: options.controlRoot ?? controlRoot,
    definition: stopHookDefinition,
  });
}

export function hasActiveRepoStopGuard(top, agent, filename, {
  env = process.env, cwd = top, workspaceCwd = cwd, workspaceGitCommonDir,
} = {}) {
  const options = {controlRoot, statePath: filename ?? env.XIESHU_PROJECT_STATE, cwd, workspaceCwd, env};
  if (agent === 'codex') {
    try {
      const commonDir = workspaceGitCommonDir ?? git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trimEnd();
      const store = stopHookRegistry({controlRoot, workspaceGitCommonDir: commonDir, filename, env});
      if (!store) return false;
      options.codexRegistry = userHookCodexRegistry({runtimeStatePath: store, filename, env,
        workspaceGitCommonDir: commonDir, resolveRegistry: stopHookRegistry});
      // Portable Stop resolves its script from the shell's checkout; its input can name another tree.
      try { options.codexRegistry.portableRoot = git(cwd, ['rev-parse', '--show-toplevel']).trimEnd(); }
      catch { options.codexRegistry.portableRoot = null; }
    } catch {
      return false;
    }
  }
  return hasActiveRepoSessionHook(top, agent, stopHookDefinition, options);
}
