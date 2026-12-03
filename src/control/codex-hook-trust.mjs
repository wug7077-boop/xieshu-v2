import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';

const eventKeys = {
  SessionStart: 'session_start', UserPromptSubmit: 'user_prompt_submit', Stop: 'stop',
  SessionEnd: 'session_end', Interrupt: 'interrupt', PreToolUse: 'pre_tool_use',
};
const isTable = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function codexTrustConfigPath(home = homedir(), env = process.env) {
  const directory = path.isAbsolute(env.CODEX_HOME ?? '') ? env.CODEX_HOME : path.join(home, '.codex');
  return path.resolve(directory, 'config.toml');
}

// Codex 0.172 loads a trusted worktree's project layer from the main checkout.
// The configured portable command still runs with the invoking worktree as cwd.
export function codexRepoHookRoot(top) {
  if (!statSync(path.join(top, '.codex'), {throwIfNoEntry: false})?.isDirectory()) return null;
  let root = top;
  if (statSync(path.join(top, '.git'), {throwIfNoEntry: false})?.isFile()) {
    const worktrees = execFileSync('git', ['--no-optional-locks', 'worktree', 'list', '--porcelain', '-z'], {
      cwd: top, encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const first = worktrees.split('\0', 1)[0];
    if (!first.startsWith('worktree ')) return null;
    root = first.slice('worktree '.length);
  }
  return root;
}

export function codexWorkspaceTrust(config, top, root) {
  return config?.projects[top]?.trust_level ?? config?.projects[root]?.trust_level;
}

export function codexRepoHookSource(top, env) {
  const root = codexRepoHookRoot(top);
  if (!root) return null;
  const config = readCodexHookTrust(codexTrustConfigPath(env.HOME, env));
  return codexWorkspaceTrust(config, top, root) === 'trusted' ? {root, config} : null;
}

function hookFeature(config, fallback) {
  const features = config.features;
  if (features === undefined) return fallback;
  if (!isTable(features) || features instanceof Date) return null;
  const flag = features.hooks;
  if (flag === undefined) return fallback;
  return typeof flag === 'boolean' ? flag : null;
}

/** Effective hooks feature for a default Codex invocation in this checkout. */
export function codexHooksEnabled(config, workspace) {
  const userSetting = config?.hooksEnabled ?? null;
  if (userSetting === null || !workspace) return userSetting;
  try {
    const root = codexRepoHookRoot(workspace);
    if (!root || codexWorkspaceTrust(config, workspace, root) !== 'trusted') return userSetting;
    // In a linked worktree, this config layer comes from the invoking checkout even
    // though the repository's hooks.json declarations come from the main checkout.
    const filename = path.join(workspace, '.codex/config.toml');
    if (!statSync(filename).isFile()) return null;
    return hookFeature(parse(readFileSync(filename, 'utf8')), userSetting);
  } catch (error) {
    return error.code === 'ENOENT' ? userSetting : null;
  }
}

/** Only inspect the user's Codex state; expose neither unrelated configuration nor parser excerpts. */
export function readCodexHookTrust(configPath) {
  try {
    if (!statSync(configPath).isFile()) return null;
    const config = parse(readFileSync(configPath, 'utf8'));
    const { hooks = {}, projects = {} } = config;
    const { state = {} } = hooks;
    if (![hooks, state, projects].every(isTable)) return null;
    // 0.172 rejects the removed user-level profile selector during bootstrap.
    // Named profiles now require an explicit --profile argument at launch.
    const hooksEnabled = config.profile === undefined ? hookFeature(config, true) : null;
    return { state, projects, hooksEnabled };
  } catch (error) {
    return error.code === 'ENOENT' ? { state: {}, projects: {}, hooksEnabled: true } : null;
  }
}

export function codexHookState(config, {filename, event, groupIndex, handlerIndex}) {
  if (!config || !Object.hasOwn(eventKeys, event)) return;
  const eventKey = eventKeys[event];
  return config.state[`${filename}:${eventKey}:${groupIndex}:${handlerIndex}`];
}

/** Compare the declaration of one installed POSIX command with its recorded Codex approval. */
export function codexHookTrust(config, { filename, event, group, handler, groupIndex, handlerIndex }) {
  if (!config || !Object.hasOwn(eventKeys, event) || handler?.type !== 'command') return 'unknown';
  const eventKey = eventKeys[event];
  const state = codexHookState(config, {filename, event, groupIndex, handlerIndex});
  if (state === undefined) return 'untrusted';
  if (!isTable(state) || (state.enabled !== undefined && typeof state.enabled !== 'boolean')) return 'unknown';
  if (state.enabled === false) return 'disabled';
  if (state.trusted_hash === undefined) return 'untrusted';
  if (typeof state.trusted_hash !== 'string') return 'unknown';

  // Codex 0.172.0 hooks/engine/discovery.rs::hook_hash and config/fingerprint.rs::version_for_toml.
  // The identity is a single normalized handler. Both levels below use sorted JSON field names.
  const ending = event === 'SessionEnd' || event === 'Interrupt';
  const timeout = handler.timeout ?? (ending ? 1 : 600);
  const limit = handler.additionalContextLimit;
  if (typeof handler.command !== 'string' || !Number.isSafeInteger(timeout) || timeout < 0 ||
      (handler.async !== undefined && typeof handler.async !== 'boolean') ||
      (handler.statusMessage != null && typeof handler.statusMessage !== 'string') ||
      (limit != null && (!Number.isSafeInteger(limit) || limit < 0)) ||
      (group.matcher != null && typeof group.matcher !== 'string')) return 'unknown';
  const command = {
    ...(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(event) && limit != null && limit !== 2500 && { additionalContextLimit: limit }),
    async: handler.async ?? false,
    command: handler.command,
    ...(handler.statusMessage != null && { statusMessage: handler.statusMessage }),
    timeout: ending ? Math.min(3, Math.max(1, timeout)) : Math.max(1, timeout),
    type: 'command',
  };
  const identity = { event_name: eventKey, hooks: [command] };
  if (['PreToolUse', 'SessionStart', 'SessionEnd'].includes(event) && group.matcher != null) identity.matcher = group.matcher;
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return state.trusted_hash === 'sha256:' + digest ? 'trusted' : 'modified';
}
