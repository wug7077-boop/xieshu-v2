import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import featureSchema from './codex-feature-schema.json' with {type: 'json'};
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

export function readCodexToml(filename) {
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
  // Workspace trust uses the physical checkout, while the Hook position key retains
  // the invocation path for ordinary repositories (including directory symlinks).
  let root = path.resolve(top);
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

function mergeFeatureLayers(user, project) {
  if (project === undefined) return user;
  if (!isTable(user) || !isTable(project)) return project;
  const merged = Object.assign(Object.create(null), user);
  for (const [key, value] of Object.entries(project)) merged[key] = mergeFeatureLayers(merged[key], value);
  return merged;
}

const integerMax = {uint8: 255n, uint32: 4294967295n, uint64: (1n << 64n) - 1n, uint: (1n << 64n) - 1n};

// Interpret only the schema keywords used by the release's structured features. The TOML
// reader retains integer/float identity, so an integral float cannot stand in for a u64.
function validFeatureValue(value, schema) {
  if (schema.$ref) return validFeatureValue(value, featureSchema.definitions[schema.$ref.split('/').at(-1)]);
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants) return variants.some(variant => validFeatureValue(value, variant));
  if (schema.allOf) return schema.allOf.every(part => validFeatureValue(value, part));
  if (schema.enum) return schema.enum.includes(value);
  switch (schema.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'string': {
      if (typeof value !== 'string') return false;
      const length = Array.from(value).length;
      return !(length < schema.minLength || length > schema.maxLength) &&
        (!schema.pattern || new RegExp(schema.pattern).test(value));
    }
    case 'integer':
    case 'number': {
      if (schema.type === 'integer') {
        if (typeof value !== 'bigint' || value > integerMax[schema.format]) return false;
      } else if (typeof value !== 'bigint' && !Number.isFinite(value)) return false;
      return !(value < schema.minimum || value > schema.maximum || value <= schema.exclusiveMinimum);
    }
    case 'array':
      return Array.isArray(value) && value.every(entry => validFeatureValue(entry, schema.items));
    case 'object':
      if (!isTable(value) || schema.required?.some(key => !Object.hasOwn(value, key))) return false;
      return Object.entries(value).every(([key, entry]) => {
        const field = schema.properties && Object.hasOwn(schema.properties, key)
          ? schema.properties[key] : schema.additionalProperties;
        return field && validFeatureValue(entry, field);
      });
    default:
      return false;
  }
}

function effectiveHookFeature(user, project) {
  const flags = mergeFeatureLayers(user, project) ?? {};
  if (!isTable(flags)) return null;
  for (const [key, value] of Object.entries(flags)) {
    if (!Object.hasOwn(featureSchema.properties, key)) {
      // Codex accepts an unknown flag if its value is a boolean.
      if (typeof value !== 'boolean') return null;
    } else if (key === 'tool_registry' && Array.isArray(value)) {
      // Serde accepts both fields of ToolRegistryConfigToml in declaration order.
      if (value.length !== 2 || value.some(field => typeof field !== 'boolean')) return null;
    } else if (!validFeatureValue(value, featureSchema.properties[key])) return null;
  }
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

// Settings outside the Hook projection can still stop Codex from loading its config.
// Ask the installed client from the same checkout, without starting a session or letting
// the diagnostic write to the real config, workspace, or Codex helper directories.
const projectedSettings = new Set(['features', 'hooks', 'projects', 'model']);
function nativeHooksFeature(configPath, workspace, home, env) {
  const searchPath = (env.PATH ?? '').split(path.delimiter).filter(directory =>
    path.isAbsolute(directory) && !directory.split(path.sep).includes('node_modules') &&
    (!workspace || (directory !== workspace && !directory.startsWith(workspace + path.sep)))).join(path.delimiter);
  if (process.platform !== 'linux' || !searchPath) return null;
  try {
    const output = execFileSync('/usr/bin/bwrap', [
      '--unshare-net', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/',
      '--dev', '/dev', '--proc', '/proc', '--chdir', workspace ?? '/', '--', 'codex', 'features', 'list',
    ], {
      cwd: '/', env: {PATH: searchPath, HOME: home, CODEX_HOME: path.dirname(configPath)},
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const match = /^hooks[ \t]+\S+[ \t]+(true|false)[ \t]*$/m.exec(output);
    return match ? match[1] === 'true' : null;
  } catch {
    return null;
  }
}

/** Effective hooks feature for a default Codex invocation in this checkout. */
export function codexHooksEnabled(config, workspace) {
  if (!config?.hookFeature) return null;
  if (!workspace) return config.hookFeature();
  try {
    const root = codexRepoHookRoot(workspace);
    if (!root || codexWorkspaceTrust(config, workspace, root) !== 'trusted') return config.hookFeature({}, workspace);
    // In a linked worktree, this config layer comes from the invoking checkout even
    // though the repository's hooks.json declarations come from the main checkout.
    const filename = path.join(workspace, '.codex/config.toml');
    if (!statSync(filename).isFile()) return null;
    const local = readCodexToml(filename);
    if (!hookStates(local.hooks) || !projectSettings(local.projects) || !validCodexHookEvents(local.hooks ?? {})) return null;
    // Layers override each raw key, then Codex resolves the legacy alias.
    return config.hookFeature(local, workspace);
  } catch (error) {
    return error.code === 'ENOENT' ? config.hookFeature({}, workspace) : null;
  }
}

/** Only inspect the user's Codex state; expose neither unrelated configuration nor parser excerpts. */
export function readCodexHookTrust(configPath, {home = homedir(), env = process.env} = {}) {
  let config = {};
  try {
    if (!statSync(configPath).isFile()) return null;
    config = readCodexToml(configPath);
  } catch (error) {
    if (error.code !== 'ENOENT') return null;
  }
  const projects = projectSettings(config.projects);
  const state = hookStates(config.hooks);
  if (!state || !projects) return null;
  // 0.172 rejects the removed user-level profile selector during bootstrap.
  const userNeedsNative = Object.keys(config).some(key => !projectedSettings.has(key));
  const hookFeature = (project = {}, workspace) => {
    if (userNeedsNative || Object.keys(project).some(key => !projectedSettings.has(key))) {
      return nativeHooksFeature(configPath, workspace, home, env);
    }
    // Codex deserializes the model after merging trusted config layers. An
    // invalid effective model stops bootstrap before it can load either Hook file.
    const model = project.model ?? config.model;
    if (model !== undefined && typeof model !== 'string') return null;
    return effectiveHookFeature(config.features, project.features);
  };
  if (config.profile !== undefined || !validCodexHookEvents(config.hooks ?? {})) {
    return {state, projects, hookFeature: null};
  }
  return {state, projects, hookFeature};
}

export function codexHookState(config, {filename, event, groupIndex, handlerIndex}) {
  if (!config || !Object.hasOwn(eventKeys, event)) return;
  const eventKey = eventKeys[event];
  return config.state[`${filename}:${eventKey}:${groupIndex}:${handlerIndex}`];
}

// The config reader preserves large integers as raw JSON tokens. Never derive a fingerprint
// from a rounded Number, and serialize the original u64 as a JSON number, not a string.
function unsignedCount(value) {
  if (Number.isSafeInteger(value) && value >= 0) return value;
  if (!JSON.isRawJSON(value) || !/^(?:-0|0|[1-9]\d{0,19})$/.test(value.rawJSON)) return null;
  const count = BigInt(value.rawJSON);
  if (count > (1n << 64n) - 1n) return null;
  return count <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(count) : value;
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
  const timeout = unsignedCount(handler.timeout ?? (ending ? 1 : 600));
  const limit = handler.additionalContextLimit == null ? null : unsignedCount(handler.additionalContextLimit);
  if (typeof handler.command !== 'string' || timeout === null ||
      (handler.async !== undefined && typeof handler.async !== 'boolean') ||
      (handler.statusMessage != null && typeof handler.statusMessage !== 'string') ||
      (handler.additionalContextLimit != null && limit === null) ||
      (group.matcher != null && typeof group.matcher !== 'string')) return 'unknown';
  const command = {
    ...(['SessionStart', 'UserPromptSubmit', 'PreToolUse'].includes(event) && limit != null && limit !== 2500 && { additionalContextLimit: limit }),
    async: handler.async ?? false,
    command: handler.command,
    ...(handler.statusMessage != null && { statusMessage: handler.statusMessage }),
    timeout: ending && (JSON.isRawJSON(timeout) || timeout > 3) ? 3 : timeout || 1,
    type: 'command',
  };
  const identity = { event_name: eventKey, hooks: [command] };
  if (['PreToolUse', 'SessionStart', 'SessionEnd'].includes(event) && group.matcher != null) identity.matcher = group.matcher;
  const digest = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
  return state.trusted_hash === 'sha256:' + digest ? 'trusted' : 'modified';
}
