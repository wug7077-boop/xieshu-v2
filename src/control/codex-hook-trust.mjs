import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { accessSync, closeSync, constants, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import path from 'node:path';
import { parse } from 'smol-toml';
import { pathSelectsRunningNode, shebangCommand } from './node-runtime.mjs';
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
// System defaults, managed configuration and requirements all participate in
// Codex startup. Let the client resolve their precedence and validity.
function hasSystemConfig() {
  try {
    const entries = readdirSync('/etc/codex');
    return ['config.toml', 'managed_config.toml', 'requirements.toml'].some(file => entries.includes(file));
  } catch (error) {
    return error.code !== 'ENOENT';
  }
}

// PATH selects which client the diagnostic describes. It cannot establish trust
// in a client, its shebang interpreter, or any tools the client might launch.
function installedCodexEntry(searchPath, workspace) {
  if (!searchPath) return null;
  const prefixes = ['/usr/local', '/usr'];
  try { prefixes.push(path.join(userInfo().homedir, '.local')); } catch { /* no local account entry */ }
  const entries = new Set();
  const target = {x64: 'x86_64', arm64: 'aarch64'}[process.arch];
  for (const prefix of prefixes) {
    const pkg = path.join(prefix, 'lib/node_modules/@openai/codex');
    entries.add(path.join(pkg, 'bin/codex.js'));
    if (target) {
      const vendor = `vendor/${target}-unknown-linux-musl/bin/codex`;
      entries.add(path.join(pkg, vendor));
      entries.add(path.join(pkg, `node_modules/@openai/codex-linux-${process.arch}`, vendor));
    }
  }
  for (const directory of searchPath.split(path.delimiter)) {
    // Let the kernel resolve ".." after symlinks, as executable lookup does.
    const base = path.isAbsolute(directory) ? directory : (workspace ?? '/') + '/' + directory;
    const file = base + '/codex';
    try {
      accessSync(file, constants.X_OK);
      if (!statSync(file).isFile()) continue;
      const entry = realpathSync.native(file);
      if (!entries.has(entry)) return null;
      if (workspace && path.relative(realpathSync.native(workspace), entry).split(path.sep)[0] !== '..') return null;
      return entry;
    } catch (error) {
      if (!['EACCES', 'ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return null;
}

function npmUsesSessionNode(entry, cwd, searchPath) {
  const fd = openSync(entry, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    return /^#![ \t]*\/usr\/bin\/env[ \t]+node[ \t]*$/.test(shebangCommand(fd)) &&
      pathSelectsRunningNode(cwd, searchPath, '/usr/bin/env');
  } finally {
    closeSync(fd);
  }
}

// A simple config has a local projection even when no installed client was
// identified. For a known installation, verify the session entry before using it.
function sessionHooksFeature(configPath, workspace, home, env, projected) {
  if (process.platform !== 'linux') return projected ?? null;
  let executable;
  try {
    const entry = installedCodexEntry(env.PATH, workspace);
    if (!entry) return projected ?? null;
    const npmScript = entry.endsWith('/bin/codex.js');
    if (npmScript && !npmUsesSessionNode(entry, workspace ?? '/', env.PATH)) return null;
    // Pin the already-verified image for the sandbox, even after an on-disk upgrade.
    executable = openSync(npmScript ? '/proc/self/exe' : entry, 'r');
    if (!npmScript) {
      const magic = Buffer.alloc(4);
      readSync(executable, magic, 0, magic.length, 0);
      if (!magic.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) return null;
    }
    if (projected !== undefined) return projected;
    const output = execFileSync('/usr/bin/bwrap', [
      '--unshare-net', '--unshare-pid', '--die-with-parent', '--ro-bind', '/', '/',
      '--dev', '/dev', '--proc', '/proc', '--chdir', workspace ?? '/', '--',
      // HOME belongs to the inspected profile. Exclude its Node package search paths.
      '/proc/self/fd/3', ...(npmScript ? ['--no-global-search-paths', entry] : []), 'features', 'list',
    ], {
      cwd: '/', env: {PATH: '/usr/bin:/bin', HOME: home, CODEX_HOME: path.dirname(configPath)},
      encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore', executable],
    });
    const match = /^hooks[ \t]+\S+[ \t]+(true|false)[ \t]*$/m.exec(output);
    return match ? match[1] === 'true' : null;
  } catch {
    return null;
  } finally {
    if (executable !== undefined) closeSync(executable);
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
  const needsNative = hasSystemConfig() || Object.keys(config).some(key => !projectedSettings.has(key));
  const hookFeature = (project = {}, workspace) => {
    // Only the two boolean Hook switches are locally projected. Other feature
    // settings can have positional forms and constraints across multiple fields.
    const features = isTable(config.features) && isTable(project.features)
      ? {...config.features, ...project.features} : project.features ?? config.features ?? {};
    if (needsNative || Object.keys(project).some(key => !projectedSettings.has(key)) ||
        (isTable(features) && Object.keys(features).some(key => key !== 'hooks' && key !== 'codex_hooks'))) {
      return sessionHooksFeature(configPath, workspace, home, env);
    }
    const model = project.model ?? config.model;
    if (model !== undefined && typeof model !== 'string') return null;
    if (!isTable(features) || Object.values(features).some(value => typeof value !== 'boolean')) return null;
    return sessionHooksFeature(configPath, workspace, home, env, features.hooks ?? features.codex_hooks ?? true);
  };
  // 0.172 rejects the removed user-level profile selector during bootstrap.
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
