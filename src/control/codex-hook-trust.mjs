import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { validCodexHookEvents } from './codex-hook-file.mjs';

const eventKeys = {
  SessionStart: 'session_start', UserPromptSubmit: 'user_prompt_submit', Stop: 'stop',
  SessionEnd: 'session_end', Interrupt: 'interrupt', PreToolUse: 'pre_tool_use',
};
const isTable = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const utf8 = new TextDecoder('utf-8', {fatal: true});

// Codex's TOML layer stores signed 64-bit integers and passes dates to Serde as strings.
function codexTomlValue(value) {
  if (typeof value === 'bigint' && BigInt.asIntN(64, value) !== value) throw new RangeError('TOML integer exceeds i64');
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) value[key] = codexTomlValue(value[key]);
  }
  return value;
}

function readToml(filename) {
  return codexTomlValue(parse(utf8.decode(readFileSync(filename)), {integersAsBigInt: true}));
}

export function codexTrustConfigPath(home = homedir(), env = process.env) {
  const directory = path.isAbsolute(env.CODEX_HOME ?? '') ? env.CODEX_HOME : path.join(home, '.codex');
  return path.resolve(directory, 'config.toml');
}

// Codex 0.172 loads a trusted worktree's project layer from the main checkout.
// The configured portable command still runs with the invoking worktree as cwd.
export function codexRepoHookRoot(top) {
  if (!statSync(path.join(top, '.codex'), {throwIfNoEntry: false})?.isDirectory()) return null;
  let root = realpathSync(top);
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
  return config?.projects[realpathSync(top)]?.trust_level ??
    config?.projects[top]?.trust_level ?? config?.projects[root]?.trust_level;
}

export function codexRepoHookSource(top, env) {
  const root = codexRepoHookRoot(top);
  if (!root) return null;
  const config = readCodexHookTrust(codexTrustConfigPath(env.HOME, env));
  return codexWorkspaceTrust(config, top, root) === 'trusted' ? {root, config} : null;
}

function hookFeatures(features = {}) {
  if (!isTable(features)) return null;
  const flags = {};
  for (const key of ['hooks', 'codex_hooks']) {
    if (Object.hasOwn(features, key)) flags[key] = typeof features[key] === 'boolean' ? features[key] : null;
  }
  return flags;
}

function effectiveHookFeature(flags) {
  if (!flags || Object.values(flags).includes(null)) return null;
  return flags.hooks ?? flags.codex_hooks ?? true;
}

function projectSettings(projects = {}) {
  if (!isTable(projects)) return null;
  const settings = Object.create(null);
  for (const [directory, project] of Object.entries(projects)) {
    const slot = Array.isArray(project) && project.length <= 1 ? {trust_level: project[0]} : project;
    if (!isTable(slot)) return null;
    let level = slot.trust_level;
    if (isTable(level)) {
      const variants = Object.entries(level);
      if (variants.length !== 1) return null;
      const [tag, payload] = variants[0];
      if ((!isTable(payload) && !Array.isArray(payload)) || Object.keys(payload).length) return null;
      level = tag;
    }
    if (![undefined, 'trusted', 'untrusted'].includes(level)) return null;
    settings[directory] = {trust_level: level};
  }
  return settings;
}

function hookStates(hooks = {}) {
  if (!isTable(hooks) || !isTable(hooks.state ?? {})) return null;
  const states = Object.create(null);
  for (const [key, value] of Object.entries(hooks.state ?? {})) {
    // Codex's HookStateToml also accepts a sequence in struct field order.
    let slot = value;
    if (Array.isArray(value) && value.length <= 3) {
      const [enabled, trusted_hash, trusted_content_hash] = value;
      slot = {enabled, trusted_hash, trusted_content_hash};
    }
    if (!isTable(slot) || (slot.enabled !== undefined && typeof slot.enabled !== 'boolean')) return null;
    const record = {enabled: slot.enabled};
    for (const field of ['trusted_hash', 'trusted_content_hash']) {
      const hash = slot[field];
      if (hash !== undefined && typeof hash !== 'string') return null;
      record[field] = hash;
    }
    states[key] = record;
  }
  return states;
}

/** Effective hooks feature for a default Codex invocation in this checkout. */
export function codexHooksEnabled(config, workspace) {
  const userFlags = config?.hookFeatures;
  const userSetting = effectiveHookFeature(userFlags);
  if (!userFlags || !workspace) return userSetting;
  try {
    const root = codexRepoHookRoot(workspace);
    if (!root || codexWorkspaceTrust(config, workspace, root) !== 'trusted') return userSetting;
    // In a linked worktree, this config layer comes from the invoking checkout even
    // though the repository's hooks.json declarations come from the main checkout.
    const filename = path.join(workspace, '.codex/config.toml');
    if (!statSync(filename).isFile()) return null;
    const local = readToml(filename);
    const flags = hookFeatures(local.features);
    if (!flags || !hookStates(local.hooks) || !projectSettings(local.projects) || !validCodexHookEvents(local.hooks ?? {})) return null;
    // Layers override each raw key, then Codex resolves the legacy alias.
    return effectiveHookFeature({...userFlags, ...flags});
  } catch (error) {
    return error.code === 'ENOENT' ? userSetting : null;
  }
}

/** Only inspect the user's Codex state; expose neither unrelated configuration nor parser excerpts. */
export function readCodexHookTrust(configPath) {
  let config = {};
  try {
    if (!statSync(configPath).isFile()) return null;
    config = readToml(configPath);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  const projects = projectSettings(config.projects);
  const state = hookStates(config.hooks);
  if (!state || !projects) return null;
  // 0.172 rejects the removed user-level profile selector during bootstrap.
  const flags = config.profile === undefined && validCodexHookEvents(config.hooks ?? {}) ? hookFeatures(config.features) : null;
  return {state, projects, hookFeatures: flags};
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
