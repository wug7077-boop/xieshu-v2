import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseGitHubRemote, SUPPORTED_HOOK_AGENTS } from '../domain/clarification-hook.mjs';
import {
  evaluateStopGuard, extractAssistantTextFromTranscript, formatStopOutput, isStopGuardId, parseStopPayload,
  stopGuardExpectedId, stopGuardLastLine, STOP_BLOCK_LIMIT,
} from '../domain/stop-guard-hook.mjs';
import { isFlowPluginEnabled } from './flow-plugins.mjs';

const controlRoot = fileURLToPath(new URL('../../', import.meta.url));
const tag = 'xieshu-stop-guard-hook';
const antigravityKey = 'xieshu-stop-guard';
const repoConfigPaths = {
  claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.agents/hooks.json',
};
const allow = { action: 'allow' };
const digest = value => createHash('sha256').update(value).digest('hex');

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

function readBinding({ gitDir, commonDir, top }) {
  const worktreeConfig = git(top, ['config', '--local', '--bool', '--get', 'extensions.worktreeConfig'], { missing: true });
  const file = path.join(gitDir, 'config.worktree');
  if (worktreeConfig.trim() === 'true' && existsSync(file)) {
    const entries = git(top, ['config', '--file', file, '--no-includes', '--null', '--get-regexp',
      '^xieshu\\.(role|workflowid|sliceid|basesha)$'], { missing: true }).split('\0').filter(Boolean);
    const config = Object.fromEntries(entries.map(entry => {
      const separator = entry.indexOf('\n');
      return [entry.slice(0, separator), entry.slice(separator + 1)];
    }));
    const workflowId = config['xieshu.workflowid'];
    if (isStopGuardId(workflowId)) {
      return { role: config['xieshu.role'], workflowId,
        sliceId: config['xieshu.sliceid'], baseSha: config['xieshu.basesha'] };
    }
  }

  const filename = path.join(commonDir, 'xieshu-v2', 'writer-claims.sqlite');
  if (!existsSync(filename)) return null;
  const db = new DatabaseSync(filename, { readOnly: true, timeout: 100 });
  try {
    const claim = db.prepare(`SELECT repository, workflow_id AS workflowId, slice_id AS sliceId, operation_id AS operationId
      FROM writer_operations WHERE git_dir_key=? AND phase='confirmed'`).get(digest(gitDir));
    if (claim) {
      // A parallel slice can itself be named delivery or governance.
      const role = !claim.operationId.startsWith('slice-') && ['delivery', 'governance'].includes(claim.sliceId)
        ? claim.sliceId : 'slice';
      return { ...claim, role };
    }
    return null;
  } finally {
    db.close();
  }
}

function registryPath(location, filename) {
  if (filename) return path.isAbsolute(filename) ? filename : null;
  const relative = path.join('xieshu-v2', 'projects', 'registry.sqlite');
  const common = git(controlRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { missing: true }).trimEnd();
  const primary = common && path.join(common, relative);
  return primary && existsSync(primary) ? primary : path.join(location.commonDir, relative);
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
  stdinText, agent, scope = 'directory', filename = process.env.XIESHU_PROJECT_STATE, warn = console.warn,
}) {
  try {
    const payload = parseStopPayload(stdinText, agent);
    if (!payload || !path.isAbsolute(payload.cwd)) return allow;
    const location = gitLocation(payload.cwd);
    if (!location) return allow;
    if (scope === 'user' && hasActiveRepoStopGuard(location.top, agent)) return allow;
    const binding = readBinding(location);
    const expectedId = binding && stopGuardExpectedId(binding);
    if (!expectedId) return allow;

    const repository = binding.repository ?? parseGitHubRemote(git(location.top, ['remote', 'get-url', 'origin']));
    if (!repository) return allow;
    const registry = registryPath(location, filename);
    if (!registry || !existsSync(registry) ||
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

function hookCommand(agent, portable, statePath, user) {
  const result = shellQuote(JSON.stringify(formatStopOutput(agent)));
  const fallback = `printf '%s\\n' ${result}`;
  const scope = user ? ' --scope user' : '';
  const invoke = script => `node ${script} --agent ${agent}${scope} || ${fallback}`;
  const prefix = `: ${tag}; `;
  if (!portable) {
    const env = statePath ? `XIESHU_PROJECT_STATE=${shellQuote(statePath)} ` : '';
    const script = shellQuote(path.join(controlRoot, 'bin', 'stop-guard-hook.mjs'));
    return `${prefix}if [ -f ${script} ]; then ${env}${invoke(script)}; else ${fallback}; fi`;
  }
  const script = 'bin/stop-guard-hook.mjs';
  const projectDir = agent === 'claude' ? '"${CLAUDE_PROJECT_DIR-}"' : "''";
  return `${prefix}root=${projectDir}; if [ -z "$root" ]; then root=$(git --no-optional-locks rev-parse --show-toplevel 2>/dev/null); fi; if [ -n "$root" ] && [ -f "$root/${script}" ]; then ${invoke('"$root/' + script + '"')}; else ${fallback}; fi`;
}

const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const isManaged = handler => typeof handler?.command === 'string' && handler.command.startsWith(`: ${tag}; `);

function hasManagedStop(stop, antigravity) {
  return antigravity ? stop.some(isManaged)
    : stop.some(group => Array.isArray(group?.hooks) && group.hooks.some(isManaged));
}

function hasActiveRepoStopGuard(top, agent) {
  try {
    const config = JSON.parse(readFileSync(path.join(top, repoConfigPaths[agent]), 'utf8'));
    const antigravity = agent === 'antigravity';
    const events = config?.[antigravity ? antigravityKey : 'hooks'];
    return isObject(events) && (!antigravity || events.enabled !== false) &&
      Array.isArray(events.Stop) && hasManagedStop(events.Stop, antigravity);
  } catch {
    return false;
  }
}

function updateConfig(config, agent, handler, action) {
  const antigravity = agent === 'antigravity';
  const key = antigravity ? antigravityKey : 'hooks';
  const events = config[key] ?? {};
  const stop = events.Stop ?? [];
  if (!isObject(events) || !Array.isArray(stop)) throw new Error('Stop Hook 配置格式不符');
  const managed = hasManagedStop(stop, antigravity);
  if (action === 'status' || (action === 'uninstall' && !managed)) return { config, installed: managed };

  const remaining = antigravity ? stop.filter(item => !isManaged(item)) : stop.flatMap(group => {
    if (!Array.isArray(group?.hooks) || !group.hooks.some(isManaged)) return [group];
    const hooks = group.hooks.filter(item => !isManaged(item));
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  const next = { ...config };
  const nextEvents = { ...events };
  if (action === 'install') remaining.push(antigravity ? handler : { hooks: [handler] });
  if (remaining.length) nextEvents.Stop = remaining;
  else delete nextEvents.Stop;
  if (Object.keys(nextEvents).length) next[key] = nextEvents;
  else delete next[key];
  return { config: next, installed: action === 'install' };
}

export function manageStopGuardHooks(action, targetDir, { user = false, statePath } = {}) {
  if (!['status', 'install', 'uninstall'].includes(action)) throw new Error('Hook 操作须为 status、install 或 uninstall');
  const target = realpathSync(user ? homedir() : targetDir);
  if (!statSync(target).isDirectory()) throw new Error('需要有效的工作树根目录路径');
  if (statePath && !path.isAbsolute(statePath)) throw new Error('XIESHU_PROJECT_STATE 须为绝对路径');
  const portable = !user && !statePath && existsSync(path.join(target, 'bin', 'stop-guard-hook.mjs'));
  const updates = SUPPORTED_HOOK_AGENTS.map(agent => {
    const relative = user && agent === 'antigravity' ? '.gemini/config/hooks.json' : repoConfigPaths[agent];
    const configPath = path.join(target, relative);
    const present = existsSync(configPath);
    const text = present ? readFileSync(configPath, 'utf8') : '';
    const config = text.trim() ? JSON.parse(text) : {};
    if (!isObject(config)) throw new Error('Hook 配置文件根元素须为 JSON 对象：' + configPath);
    const handler = { type: 'command', command: hookCommand(agent, portable, statePath, user), timeout: 10 };
    const result = updateConfig(config, agent, handler, action);
    return { agent, configPath, present, config, result };
  });
  const agents = {};
  for (const { agent, configPath, present, config, result } of updates) {
    if (JSON.stringify(config) !== JSON.stringify(result.config)) {
      if (Object.keys(result.config).length) {
        const mode = present ? statSync(configPath).mode & 0o777 : 0o600;
        mkdirSync(path.dirname(configPath), { recursive: true });
        replaceJson(configPath, result.config, mode);
      } else {
        rmSync(configPath);
      }
    }
    agents[agent] = { event: 'Stop', configPath, installed: result.installed };
  }
  return { target, scope: user ? 'user' : 'directory', installed: Object.values(agents).every(row => row.installed), agents };
}
