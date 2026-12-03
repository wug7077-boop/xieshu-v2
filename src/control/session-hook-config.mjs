import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { SUPPORTED_HOOK_AGENTS } from '../domain/clarification-hook.mjs';
import { codexHookEventFields, codexHookFileFields, codexHookGroupFields, inspectCodexHookFile, validCodexHookFile } from './codex-hook-file.mjs';
import { applyGlobalTrigger, hookLauncherPath } from './global-trigger.mjs';
import { timeoutChildIndex } from './timeout-command.mjs';
import {
  codexHookState, codexHookTrust, codexRepoHookRoot, codexRepoHookSource,
  codexTrustConfigPath, codexWorkspaceTrust, readCodexHookTrust, readCodexToml,
} from './codex-hook-trust.mjs';

const repoConfigPaths = {
  claude: '.claude/settings.json', codex: '.codex/hooks.json', antigravity: '.agents/hooks.json',
};
const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";

function isFile(filename) {
  return Boolean(statSync(filename, { throwIfNoEntry: false })?.isFile());
}

function hookCommand(agent, { definition, portable, controlRoot, boundScript, statePath, user, homeDir }) {
  const fallback = `printf '%s\\n' ${shellQuote(JSON.stringify(definition.formatFallback?.(agent) ?? {}))}`;
  const prefix = `: ${definition.tag}; `;
  if (user) {
    return `${prefix}${shellQuote(hookLauncherPath(homeDir))} ${definition.key} --agent ${agent} --scope user || ${fallback}`;
  }
  const invoke = script => `node ${script} --agent ${agent} || ${fallback}`;
  if (!portable) {
    const env = statePath ? `XIESHU_PROJECT_STATE=${shellQuote(statePath)} ` : '';
    const script = shellQuote(boundScript ?? path.join(controlRoot, definition.script));
    return `${prefix}if [ -f ${script} ]; then ${env}${invoke(script)}; else ${fallback}; fi`;
  }
  const resolveTop = 'git --no-optional-locks rev-parse --show-toplevel 2>/dev/null';
  const claudeFallback = agent === 'claude'
    ? 'if [ -z "$root" ] && [ -n "${CLAUDE_PROJECT_DIR-}" ]; then root=$(git --no-optional-locks -C "$CLAUDE_PROJECT_DIR" rev-parse --show-toplevel 2>/dev/null); fi; '
    : '';
  const script = '"$root/' + definition.script + '"';
  return `${prefix}root=$(${resolveTop}); ${claudeFallback}if [ -n "$root" ] && [ -f ${script} ]; then ${invoke(script)}; else ${fallback}; fi`;
}

function owned(definition, handler) {
  return typeof handler?.command === 'string' && handler.command.startsWith(`: ${definition.tag}; `);
}

function readConfig(target, filename, agent, preserveNumbers = false) {
  let checked = target;
  const parts = path.relative(target, filename).split(path.sep);
  for (const [index, part] of parts.entries()) {
    checked = path.join(checked, part);
    const entry = lstatSync(checked, { throwIfNoEntry: false });
    if (!entry) return { config: {}, mode: 0o600 };
    if (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile() || entry.nlink !== 1) {
      throw new TypeError('Hook 配置路径包含软链或其他文件类型：' + checked);
    }
  }
  const contents = readFileSync(filename);
  const text = contents.toString('utf8');
  let config;
  try {
    config = text.trim() ? JSON.parse(text, (key, value, {source}) => {
      if (typeof value !== 'number') return value;
      // Codex fingerprints use the exact u64. Other JSON numbers also retain their
      // original spelling when rewriting a configuration owned by multiple tools.
      const count = agent === 'codex' && (key === 'timeout' || key === 'additionalContextLimit');
      return preserveNumbers || (count && (!Number.isSafeInteger(value) || source !== String(value)))
        ? JSON.rawJSON(source) : value;
    }) : {};
  } catch {
    throw new TypeError('Hook 配置不是有效的 JSON');
  }
  if (JSON.isRawJSON(config) || (!isObject(config) && !(agent === 'codex' && Array.isArray(config)))) {
    throw new TypeError('Hook 配置文件根元素须为 JSON 对象');
  }
  return { config, mode: statSync(filename).mode & 0o777, contents };
}

function hookEntries(config, agent, definition) {
  const antigravity = agent === 'antigravity';
  const key = antigravity ? definition.antigravityKey : 'hooks';
  const event = antigravity ? definition.antigravityEvent ?? definition.event : definition.event;
  const codex = agent === 'codex';
  const file = codex ? codexHookFileFields(config) : config;
  if (!isObject(file)) throw new TypeError('Hook 文件格式无效');
  const container = Object.hasOwn(file, key) ? file[key] : {};
  const events = codex ? codexHookEventFields(container) : container;
  if (!isObject(events)) throw new TypeError('Hook 事件容器须为 JSON 对象');
  const groups = Object.hasOwn(events, event) ? events[event] : [];
  if (!Array.isArray(groups)) throw new TypeError('Hook 事件列表须为 JSON 数组');
  const matcher = typeof definition.matchers?.[agent] === 'string' ? definition.matchers[agent] : null;
  const flat = antigravity && !matcher;
  const groupFields = group => codex ? codexHookGroupFields(group) : group;
  const positions = flat ? [] : groups.flatMap((raw, groupIndex) => {
    const group = groupFields(raw);
    return Array.isArray(group?.hooks) ? group.hooks.flatMap((handler, handlerIndex) =>
      owned(definition, handler) ? [{group, groupIndex, handler, handlerIndex}] : []) : [];
  });
  const managed = flat ? groups.filter(handler => owned(definition, handler)) : positions.map(p => p.handler);
  const disabled = file.disableAllHooks === true || events.enabled === false;
  return { flat, file, key, event, events, groups, groupFields, managed, positions, disabled, matcher };
}

function nextConfig(entries, definition, handler) {
  const { flat, matcher, key, event, events, groups } = entries;
  let replacement = handler;
  const replaceOwned = items => items.flatMap(item => {
    if (!owned(definition, item)) return [item];
    if (!replacement) return [];
    const next = {...replacement};
    replacement = undefined;
    return [next];
  });
  const remaining = flat ? replaceOwned(groups) : groups.flatMap(raw => {
    const group = entries.groupFields(raw);
    if (!Array.isArray(group?.hooks) || !group.hooks.some(item => owned(definition, item))) return [raw];
    // matcher 与目标不一致：不论是否混合组，都只剔除协枢处理器，原组 matcher 与其他处理器保留；
    // 新处理器另建带目标 matcher 的受管组，原组变空则删除。
    if (matcher && group.matcher !== matcher) {
      const hooks = group.hooks.filter(item => !owned(definition, item));
      return hooks.length ? [{ ...group, hooks }] : [];
    }
    const hooks = replaceOwned(group.hooks);
    return hooks.length ? [{ ...group, hooks }] : [];
  });
  if (replacement) remaining.push(flat ? replacement : {
    ...(matcher && {matcher: matcher}), hooks: [replacement],
  });
  const updated = { ...entries.file };
  const nextEvents = { ...events };
  if (remaining.length) nextEvents[event] = remaining;
  else delete nextEvents[event];
  if (Object.keys(nextEvents).length) updated[key] = nextEvents;
  else delete updated[key];
  return updated;
}

function matchesHookDefinition(entries, matchesCommand, {user, definition}) {
  const [handler] = entries.managed;
  return entries.managed.length === 1 && handler.type === 'command' && matchesCommand(handler.command) &&
    (!user || handler.timeout === (definition.timeout ?? 10)) &&
    (!entries.matcher || entries.positions[0]?.group.matcher === entries.matcher);
}

function readHookScript(root, relative) {
  try {
    const candidate = path.join(root, relative);
    if (!isFile(candidate)) return null;
    const filename = realpathSync(candidate);
    accessSync(filename, constants.R_OK);
    const suffix = path.join(path.sep, relative);
    const directory = filename.endsWith(suffix) ? filename.slice(0, -suffix.length) || path.sep : null;
    return {filename, directory};
  } catch {
    return null;
  }
}

function resolvesTo(candidate, filename) {
  if (!candidate || !path.isAbsolute(candidate)) return false;
  try { return realpathSync(candidate) === filename; } catch { return false; }
}

function repositoryCodexSupport(target, {definition, controlRoot, runtimeStatePath, usesDefaultRegistry, cwd = target, env, portableRoot = target}) {
  const portableAt = directory => {
    const script = directory && readHookScript(directory, definition.script);
    return Boolean(script?.directory && usesDefaultRegistry(script.directory));
  };
  const portableAvailable = portableAt(portableRoot);
  const bound = readHookScript(controlRoot, definition.script);
  const boundUsesDefaultRegistry = Boolean(bound?.directory && usesDefaultRegistry(bound.directory));
  const portable = hookCommand('codex', {definition, portable: true});
  const legacy = definition.legacyCommands?.('codex', {
    portable: portableAvailable, portableAt, bound: Boolean(bound), allowImplicitBound: boundUsesDefaultRegistry,
    controlRoot, statePath: runtimeStatePath, cwd, top: target, env,
  }) ?? [];
  const registry = realpathSync(runtimeStatePath);
  const prefix = `: ${definition.tag}; if [ -f `;
  const matchesCommand = command => {
    if ((portableAvailable && command === portable) || legacy.includes(command)) return true;
    if (!bound) return false;
    if (!command.startsWith(prefix)) return false;
    const script = /^'((?:[^']|'\\'')*)' \]; then /.exec(command.slice(prefix.length));
    const boundScript = script?.[1].replaceAll("'\\''", "'");
    if (!resolvesTo(boundScript, bound.filename)) return false;
    const remainder = command.slice(prefix.length + script[0].length);
    const statePrefix = 'XIESHU_PROJECT_STATE=';
    if (!remainder.startsWith(statePrefix)) {
      return boundUsesDefaultRegistry && command === hookCommand('codex', {definition, boundScript});
    }
    const quoted = /^'((?:[^']|'\\'')*)' /.exec(remainder.slice(statePrefix.length));
    const statePath = quoted?.[1].replaceAll("'\\''", "'");
    return resolvesTo(statePath, registry) && command === hookCommand('codex', {definition, boundScript, statePath});
  };
  return {portableAvailable, boundAvailable: Boolean(bound), boundUsesDefaultRegistry, matchesCommand};
}

function codexTrustRecords(entries, filename, trustConfig) {
  return entries.positions.map(position => ({
    groupIndex: position.groupIndex, handlerIndex: position.handlerIndex,
    status: codexHookTrust(trustConfig, {filename, event: entries.event, ...position}),
  }));
}

function effectiveCodexTrust(records) {
  if (records.length && records.every(record => record.status === 'disabled')) return 'disabled';
  return records.length === 1 ? records[0].status : 'unknown';
}

function codexPositionBlocker(entries, next, filename, trustConfig, definition, uninstall) {
  const groups = next[entries.key]?.[entries.event] ?? [];
  // A declaration can be opened through several directory aliases. Each spelling has
  // its own approval key, but editing the file changes the coordinates for all of them.
  const filenames = new Set([filename]);
  for (const key of Object.keys(trustConfig?.state ?? {})) {
    const source = /^(.*):[^:]+:\d+:\d+$/s.exec(key)?.[1];
    if (source && !filenames.has(source) && path.isAbsolute(source) && resolvesTo(source, filename)) filenames.add(source);
  }
  for (let groupIndex = 0; groupIndex < Math.max(entries.groups.length, groups.length); groupIndex += 1) {
    const before = entries.groupFields(entries.groups[groupIndex])?.hooks;
    const after = entries.groupFields(groups[groupIndex])?.hooks;
    const oldHandlers = Array.isArray(before) ? before : [];
    const nextHandlers = Array.isArray(after) ? after : [];
    for (let handlerIndex = 0; handlerIndex < Math.max(oldHandlers.length, nextHandlers.length); handlerIndex += 1) {
      const current = oldHandlers[handlerIndex];
      const replacement = nextHandlers[handlerIndex];
      if (current === replacement || (uninstall && !replacement && owned(definition, current))) continue;
      if (trustConfig === null) return 'Codex 授权文件无法读取，无法核对处理器位置';
      const states = [...filenames].map(source => codexHookState(trustConfig, {filename: source, event: entries.event, groupIndex, handlerIndex}));
      if (current?.enabled === false || states.some(state => state?.enabled === false)) return '此变更会替换或移动 Codex 已停用的处理器';
      // Preserve both the previous occupant and the destination of unrelated position-based approvals.
      if (states.some(state => state !== undefined) && [current, replacement].some(handler => handler && !owned(definition, handler))) {
        return '此变更会影响其他 Codex 处理器的授权位置';
      }
    }
  }
}

// Leave '..' in place for the filesystem to resolve after any preceding symlink.
function shellPathEntry(directory, name, cwd) {
  const entry = directory ? directory + path.sep + name : name;
  return path.isAbsolute(entry) ? entry : cwd + path.sep + entry;
}

// A separate installation can contain an identical Node binary. Only pay for
// this comparison when size matches; ordinary symlinks and hardlinks use the inode.
function matchesRunningNode(fd, candidate, runtimeFile, runtime) {
  if (candidate.dev === runtime.dev && candidate.ino === runtime.ino) return true;
  if (candidate.size !== runtime.size) return false;
  const known = openSync(runtimeFile, 'r');
  try {
    const left = Buffer.allocUnsafe(256 * 1024);
    const right = Buffer.allocUnsafe(left.length);
    for (let offset = 0; ; ) {
      const length = readSync(fd, left, 0, left.length, offset);
      if (readSync(known, right, 0, right.length, offset) !== length) return false;
      if (!length) return BigInt(offset) === runtime.size && fstatSync(fd, {bigint: true}).ctimeNs === candidate.ctimeNs;
      if (!left.subarray(0, length).equals(right.subarray(0, length))) return false;
      offset += length;
    }
  } finally {
    closeSync(known);
  }
}

function shebangInterpreter(fd) {
  const header = Buffer.alloc(256);
  const bytes = header.subarray(0, readSync(fd, header, 0, header.length, 0));
  if (bytes[0] !== 35 || bytes[1] !== 33) return null;
  const newline = bytes.indexOf(10);
  if (newline < 0 && bytes.length === header.length) return null;
  const line = new TextDecoder('utf-8', {fatal: true}).decode(bytes.subarray(0, newline < 0 ? bytes.length : newline));
  const interpreter = /^#![ \t]*([^ \t\0]+)/.exec(line)?.[1];
  return line.includes('\0') ? null : interpreter;
}

function nodeFileKind(file, cwd, runtimeFile, runtime) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const candidate = fstatSync(fd, {bigint: true});
    if (!candidate.isFile()) return 'unknown';
    if (matchesRunningNode(fd, candidate, runtimeFile, runtime)) return 'native';
    const interpreter = shebangInterpreter(fd);
    if (!interpreter) return 'unknown';
    try { statSync(path.isAbsolute(interpreter) ? interpreter : shellPathEntry('', interpreter, cwd)); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return 'missing-interpreter'; }
    return 'unknown'; // A runnable script does not necessarily forward its arguments to Node.
  } finally {
    closeSync(fd);
  }
}

function dashRetriesMissingInterpreter(shell) {
  try {
    return process.platform === 'linux' && path.isAbsolute(shell) &&
      realpathSync.native(shell) === realpathSync.native('/bin/dash');
  } catch { return false; }
}

// All supported repository commands invoke node by name. The user launcher uses
// process.execPath directly. An unrecognized executable may shadow a later working one.
function repositoryNodeAvailable(cwd, searchPath, shell = '/bin/sh') {
  searchPath ??= execFileSync('/bin/sh', ['-c', 'printf %s "$PATH"'], {env: {}, encoding: 'utf8', timeout: 1000});
  // procfs names the executable actually running, even after an on-disk upgrade.
  const runtimeFile = process.platform === 'linux' && statSync('/proc/self/exe', {throwIfNoEntry: false})
    ? '/proc/self/exe' : process.execPath;
  const runtime = statSync(runtimeFile, {bigint: true});
  for (const directory of searchPath.split(path.delimiter)) {
    const file = shellPathEntry(directory, 'node', cwd);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
    } catch { continue; }
    try {
      const kind = nodeFileKind(file, cwd, runtimeFile, runtime);
      if (kind === 'native') return true;
      if (kind !== 'missing-interpreter' || !dashRetriesMissingInterpreter(shell)) return false;
    } catch { return false; }
  }
  return false;
}

function repositoryCodexTrust(target, localFile, matchesCommand, options) {
  const {definition, trustConfig} = options;
  let filename;
  try {
    const root = codexRepoHookRoot(options.workspace);
    if (!root) return {status: 'unknown', reason: '项目配置来源未核实'};
    filename = path.join(root, repoConfigPaths.codex);
    const file = localFile && realpathSync(root) === target ? localFile : readConfig(root, filename, 'codex');
    if (!validCodexHookFile(file.contents ?? '{}')) return {filename, status: 'unknown', reason: 'Hook 文件格式与 Codex 不兼容'};
    const loaded = hookEntries(file.config, 'codex', definition);
    const status = effectiveCodexTrust(codexTrustRecords(loaded, filename, trustConfig));
    if (status === 'disabled') {
      return {filename, status: 'disabled', reason: '实际加载的 Hook 已禁用'};
    }
    if (!matchesHookDefinition(loaded, matchesCommand, options)) {
      return {filename, status: 'unknown', reason: '实际加载的配置缺少匹配的协枢 Hook'};
    }
    if (status !== 'trusted') return {filename, status};
    const trust = codexWorkspaceTrust(trustConfig, options.workspace, root);
    if (trust === 'trusted') {
      // Project status accepts partial environment overrides. Actual Hook invocations supply the entire environment.
      if (!repositoryNodeAvailable(target, options.env.PATH ?? process.env.PATH, options.env.SHELL ?? process.env.SHELL)) {
        return {filename, status: 'unknown', reason: '仓级命令无法确认会话 PATH 中有可运行的 node'};
      }
      return {filename, status};
    }
    if (trust === 'untrusted') return {filename, status: 'untrusted', reason: '工作区未获信任'};
    return {filename, status: 'unknown', reason: '工作区信任未核实'};
  } catch {
    return {filename, status: 'unknown', reason: '项目配置来源或内容未核实'};
  }
}

// A shell removes an active backslash-newline before it recognizes tokens.
// Preserve the original spelling of quotes and escaped characters for expansion.
function joinShellLines(command) {
  if (!command.includes('\\\n')) return command;
  let joined = '';
  let quote = '';
  let wordStart = true;
  let afterDollar = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === '\\' && quote !== "'") {
      const next = command[++i];
      if (next === '\n') continue;
      if (next === undefined) return null;
      joined += char + next;
      wordStart = afterDollar = false;
      continue;
    }
    if (!quote && wordStart && char === '#') {
      // A comment ends at the physical newline, even after a backslash.
      const end = command.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      joined += '\n';
      continue;
    }
    if (afterDollar && char === '{') {
      // In a parameter's default word, blanks and # are part of the word.
      // Nested expansions and quoting inside the parameter need a shell parser.
      const parameter = /\{(?:\\\n|[^{}$`'"\\])*\}/y;
      parameter.lastIndex = i;
      const match = parameter.exec(command);
      if (!match) return null;
      joined += match[0].replaceAll('\\\n', '');
      i = parameter.lastIndex - 1;
      wordStart = afterDollar = false;
      continue;
    }
    if (quote !== "'" && (char === '`' || (afterDollar && (char === '(' || (!quote && /['"]/.test(char)))))) {
      return null; // Substitutions and shell-specific quotes have their own lexical context.
    }
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === "'" || char === '"') quote = char;
    joined += char;
    wordStart = !quote && /[ \t\n;&|()<>]/.test(char);
    afterDollar = quote !== "'" && char === '$';
  }
  return quote ? null : joined;
}

function doubleQuotedPath(value) {
  return value.replace(/\\([$`"\\])/g, '$1');
}

// Only look up executable words, including simple assignments used as commands.
// Quoted arguments and shell separators are consumed without running the declaration.
// Only space and tab delimit words. An unquoted newline separates commands.
const shellTokens = /#[^\n]*|[;&|()\n]+|(?:\\[\s\S]|\$\{[^{}]*\}|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^ \t\n;&|()'"\\])+/g;
const unquoteWord = word => word.replace(/^(['"])([\s\S]*)\1$/, '$2');

const shellParameter = /^\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(?:(:-|-)([\s\S]*))?\})$/;
const singleQuotedWord = /^'[^']*'$/;
const doubleQuotedWord = /^"(?:\\[\s\S]|[^"\\])*"$/;

function literalValue(word) {
  if (singleQuotedWord.test(word)) return unquoteWord(word);
  const quoted = doubleQuotedWord.test(word);
  const value = quoted ? unquoteWord(word) : word;
  const unescaped = value.replace(/\\[\s\S]/g, '');
  if ((quoted ? /[$`]/ : /['"$`]/).test(unescaped)) return null; // Concatenation or another expansion.
  return quoted ? doubleQuotedPath(value) : value.replace(/\\([\s\S])/g, '$1');
}

function commandValue(word, assigned, env) {
  const variable = shellParameter.exec(doubleQuotedWord.test(word) ? unquoteWord(word) : word);
  if (!variable) return literalValue(word);
  const [, simple, braced, operator, fallback] = variable;
  const name = simple ?? braced;
  const current = assigned.has(name) ? assigned.get(name) : env[name];
  if (operator && (current === undefined || (operator === ':-' && current === ''))) {
    // Inside double quotes, the default word has different quoting and escape rules.
    if (doubleQuotedWord.test(word) && /['"\\]/.test(fallback)) return null;
    return literalValue(fallback);
  }
  return current;
}

// Only unquoted, unescaped delimiters participate in Bash brace expansion.
// Keep the spelling of each field until quote removal.
function braceWords(word) {
  const syntax = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[{},]/g;
  let open = -1;
  let close = -1;
  const commas = [];
  for (const match of word.matchAll(syntax)) {
    if (match[0] === '{') {
      if (open >= 0) return null; // Nested and successive lists are unresolved.
      open = match.index;
    } else if (open >= 0 && close < 0) {
      if (match[0] === '}') close = match.index;
      if (match[0] === ',') commas.push(match.index);
    }
  }
  if (close < 0) return [word];
  if (!commas.length) {
    return word.slice(open + 1, close).includes('..') ? null : [word];
  }
  const prefix = word.slice(0, open);
  const suffix = word.slice(close + 1);
  let start = open + 1;
  return [...commas, close].map(end => {
    const field = prefix + word.slice(start, end) + suffix;
    start = end + 1;
    return field;
  });
}

function literalField(word) {
  if (word.startsWith('~')) return null;
  let value = '';
  let length = 0;
  for (const [part] of word.matchAll(shellWordParts)) {
    const literal = literalValue(part);
    if (literal === null) return null;
    if (word !== '[' && !/^['"]/.test(part) && /[*?\[]/.test(part.replace(/\\[\s\S]/g, ''))) return null;
    value += literal;
    length += part.length;
  }
  return length === word.length ? value : null;
}

// Assignment values are scalar. Only unquoted expansions in ordinary command
// and argument words are subject to field splitting and pathname expansion.
function commandFields(word, assigned, env, expandBraces) {
  if (word.includes('{') && !singleQuotedWord.test(word) && !doubleQuotedWord.test(word) && !shellParameter.test(word)) {
    const words = expandBraces ? braceWords(word) : [word];
    if (!words) return null;
    const fields = words.map(literalField);
    return fields.includes(null) ? null : fields;
  }
  const value = commandValue(word, assigned, env);
  if (typeof value !== 'string') return null;
  if (singleQuotedWord.test(word) || doubleQuotedWord.test(word)) return [value];
  if (value !== '[' && /[*?\[]/.test(value)) return null;
  const parameter = shellParameter.exec(word);
  if (!parameter) return [value];

  const ifs = assigned.has('IFS') ? assigned.get('IFS') : env.IFS;
  if ((assigned.has('IFS') || ifs !== undefined) && ifs !== ' \t\n') return null;
  if (/['"\\`$]/.test(parameter[4] ?? '')) return null;
  return value.match(/[^ \t\n]+/g) ?? [];
}

// Analyze lists of simple commands. Compound commands, shell evaluation and other interpreters are opaque.
const shellControlWords = new Set('! { } if then elif else fi for in while until do done case esac function select'.split(' '));
const commandInterpreters = new Set(['sh', 'bash', 'dash', 'ash', 'ksh', 'zsh', 'env']);
// Some builtins can reassign variables or run further commands, e.g. eval or trap.
const simpleBuiltins = new Set(': [ cd echo exit false printf pwd return test true'.split(' '));
const shellBuiltins = new Set((': . [ alias bg break builtin cd command continue declare echo enable eval exit export false fg getopts hash jobs local printf pwd ' +
  'read readonly return set shift test times trap true type typeset ulimit umask unalias unset wait').split(' '));

// A PATH assignment is one scalar shell word. Evaluate adjacent quoted/bare
// literals and ordinary variable references only when every part is understood.
const shellWordParts = /'[^']*'|"(?:\\[\s\S]|[^"\\])*"|(?:\\[\s\S]|[^'"\\])+/gy;
const plainVariableOrEscape = /\\[\s\S]|\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))|[$`]/g;

function assignedPath(word, assigned, env) {
  let length = 0;
  let result = '';
  for (const [part] of word.matchAll(shellWordParts)) {
    length += part.length;
    const literal = literalValue(part);
    if (literal !== null) {
      result += literal;
      continue;
    }
    const quoted = doubleQuotedWord.test(part);
    const text = quoted ? unquoteWord(part) : part;
    let known = true;
    result += text.replace(plainVariableOrEscape, (token, braced, simple) => {
      if (token.startsWith('\\')) return quoted ? doubleQuotedPath(token) : literalValue(token);
      const name = braced ?? simple;
      const value = name && (assigned.has(name) ? assigned.get(name) : env[name]);
      if (typeof value === 'string') return value;
      known = false;
      return '';
    });
    if (!known) return null;
  }
  return length === word.length ? result : null;
}

function mayAssignParameter(word) {
  if (!word.includes('=')) return false;
  // Single quotes and escaped dollar signs suppress parameter expansion.
  for (const [part] of word.matchAll(shellWordParts)) {
    if (!singleQuotedWord.test(part) && /\$\{[A-Za-z_]\w*:?=/.test(part.replace(/\\[\s\S]/g, ''))) return true;
  }
  return false;
}

// Bash maintains these as arrays, counters, process state, or values with special
// setters. In particular, writing BASH_CMDS can change the program a name invokes.
const specialAssignmentTargets = new Set(('_ BASHOPTS BASHPID BASH_ALIASES BASH_ARGC BASH_ARGV BASH_ARGV0 BASH_CMDS ' +
  'BASH_COMMAND BASH_COMPAT BASH_LINENO BASH_MONOSECONDS BASH_REMATCH BASH_SOURCE BASH_SUBSHELL BASH_VERSINFO ' +
  'BASH_XTRACEFD COPROC DIRSTACK EPOCHREALTIME EPOCHSECONDS EUID EXECIGNORE FUNCNAME GROUPS HISTCMD LINENO ' +
  'OPTIND PIPESTATUS PPID RANDOM SECONDS SHELLOPTS SRANDOM UID').split(' '));

// A colon command may initialize a variable with a complete, static parameter
// assignment. Other contexts with a possible assignment are kept opaque.
function colonAssignment(word, assigned, env) {
  const quoted = doubleQuotedWord.test(word);
  const match = /^\$\{([A-Za-z_]\w*)(:?=)([\s\S]*)\}$/.exec(quoted ? unquoteWord(word) : word);
  if (!match) return null;
  const [, name, operator, fallback] = match;
  if (specialAssignmentTargets.has(name)) return null;
  const current = assigned.has(name) ? assigned.get(name) : env[name];
  if (current === null) return null;
  if (current !== undefined && (operator === '=' || current !== '')) return [name, current];
  if (quoted && /['"\\]/.test(fallback)) return null;
  const value = literalValue(fallback);
  return value === null ? null : [name, value];
}

// execvp (including the system timeout child) may continue after ENOENT from
// an executable file's interpreter. The hook cwd and arbitrary loaders are
// unknown. Only a script invoking the host shell proves the search stops here.
function pathCommandKind(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const interpreter = shebangInterpreter(fd);
    if (!interpreter || !path.isAbsolute(interpreter)) return 'uncertain';
    let target;
    try { target = realpathSync.native(interpreter); }
    catch (error) {
      return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing-interpreter' : 'uncertain';
    }
    return target === realpathSync.native('/bin/sh') ? 'shell-script' : 'uncertain';
  } finally {
    closeSync(fd);
  }
}

function physicalPath(name) {
  try { return realpathSync.native(name); }
  catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) && !/[$`*?'"]/.test(name) ? null : undefined;
  }
}

// Yield possible physical targets in exec search order, null for a miss,
// undefined when the hook's cwd or another unresolved lookup is required.
function* executableTargets(name, searchPath) {
  if (typeof name !== 'string' || !name) { yield undefined; return; }
  if (path.isAbsolute(name)) { yield physicalPath(name); return; }
  if (/[\/\0$`\\|;&()<>*?[\]{}'"]/.test(name) || typeof searchPath !== 'string' || /[$`\\]/.test(searchPath)) {
    yield undefined;
    return;
  }
  let found = false;
  for (const dir of searchPath.split(path.delimiter)) {
    if (!path.isAbsolute(dir)) { yield undefined; return; }
    const file = shellPathEntry(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      const resolved = realpathSync.native(file);
      let kind;
      try { kind = pathCommandKind(resolved); }
      catch { kind = 'uncertain'; }
      if (kind === 'missing-interpreter') continue;
      found = true;
      yield resolved;
      if (kind === 'shell-script') return;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) { yield undefined; return; }
    }
  }
  if (!found) yield null;
}

const systemArgumentUse = new Map([
  ['timeout', 'timeout'],
  ['cat', 'files'],
  // POSIX pathname utilities transform their operands as text, without invoking the named files.
  ['basename', 'data'], ['dirname', 'data'],
  ['true', 'data'], ['false', 'data'], ['echo', 'data'], ['printf', 'data'],
]);

function verifiedSystemArgumentUse(name, resolved) {
  if (!resolved) return null;
  // Compare physical files, not merely their invocation names or locations on PATH.
  const program = path.basename(name);
  const candidate = systemArgumentUse.has(program) ? program : path.basename(resolved);
  if (!systemArgumentUse.has(candidate)) return null;
  for (const dir of ['/usr/bin/', '/bin/']) {
    try {
      if (realpathSync.native(dir + candidate) === resolved) return systemArgumentUse.get(candidate);
    } catch { /* This system location may not provide the utility. */ }
  }
  return null;
}

// A file operand is relative to the hook's working directory, which can differ
// from the installer's. Only absolute paths can be resolved here.
function fileOperandNeedsLauncher(operand, launcherFile) {
  if (!operand || !path.isAbsolute(operand)) return true;
  const resolved = physicalPath(operand);
  return resolved === undefined || resolved === launcherFile;
}

function catNeedsLauncher(operands, launcherFile) {
  let options = true;
  for (const operand of operands) {
    if (options && operand.startsWith('-') && operand !== '-') {
      if (operand === '--') options = false;
      continue;
    }
    // POSIX option parsing stops at the first file; '-' reads standard input.
    options = false;
    if (operand !== '-' && fileOperandNeedsLauncher(operand, launcherFile)) return true;
  }
  return false;
}

function fileTestNeedsLauncher(words, launcherFile) {
  // These unary/binary predicates examine a file, unlike string and integer comparisons.
  const file = operand => fileOperandNeedsLauncher(operand, launcherFile);
  return words.some((word, i) => {
    if (/^-[abcdefghkprsuwxGLNOS]$/.test(word)) return file(words[i + 1]);
    if (['-ef', '-nt', '-ot'].includes(word)) return file(words[i - 1]) || file(words[i + 1]);
    return false;
  });
}

function invocationNeedsLauncher(words, launcher, searchPath, external) {
  let launcherFile;
  try { launcherFile = realpathSync.native(launcher); }
  catch (error) { return !['ENOENT', 'ENOTDIR'].includes(error.code); }
  if (!external && (words[0] === 'test' || words[0] === '[')) return fileTestNeedsLauncher(words, launcherFile);

  const referencesLauncher = (file, name) =>
    file === undefined || file === launcherFile || (file === null && name === 'xieshu-hook');
  const operandNeedsLauncher = word => {
    for (const file of executableTargets(word, searchPath)) {
      if (referencesLauncher(file, word)) return true;
    }
    return false;
  };
  for (let index = 0; index < words.length;) {
    const name = words[index];
    if (typeof name !== 'string' || !name || name.startsWith('-') || commandInterpreters.has(path.basename(name))) return true;
    let inspectChild = false;
    for (const file of executableTargets(name, searchPath)) {
      if (referencesLauncher(file, name)) return true;
      const use = verifiedSystemArgumentUse(name, file);
      if (use === 'timeout') inspectChild = true;
      else if (use === 'files') {
        if (catNeedsLauncher(words.slice(index + 1), launcherFile)) return true;
      } else if (use !== 'data' && words.slice(index + 1).some(operandNeedsLauncher)) return true;
    }
    if (!inspectChild) return false;
    index = timeoutChildIndex(words, index + 1);
    if (index < 0) return true;
  }
  return true;
}

// After an AND list finishes, any earlier command may have failed. An assignment
// can describe the following shell environment only when every possible exit agrees.
function mergeShellAssignments(earlier, later, env) {
  const merged = new Map(later);
  for (const [name, value] of later) {
    const previous = earlier.has(name) ? earlier.get(name) : env[name];
    if (previous !== value) merged.set(name, null);
  }
  return merged;
}

// A Bash printf format can itself write a variable with %n. Recognize plain
// output formats and one scalar assignment; leave other side effects unresolved.
function printfEffect(args) {
  let index = 0;
  let name;
  if (args[index] === '-v') {
    name = args[++index];
    if (typeof name !== 'string' || !/^[A-Za-z_]\w*$/.test(name) ||
        specialAssignmentTargets.has(name)) return null;
    index++;
  }
  if (args[index] === '--') index++;
  else if (args[index]?.startsWith('-')) return null;
  const format = args[index];
  if (format === undefined) return name === undefined ? {} : null;
  if (typeof format !== 'string') return null;
  if (name === undefined) {
    const conversions = /%%|%[-+ #0']*(?:\d+|\*)?(?:\.(?:\d+|\*)?)?[bdiouxXeEfFgGaAcqsQ]/g;
    return format.replace(conversions, '').includes('%') ? null : {};
  }
  const values = args.slice(index + 1);
  if (format !== '%s' || values.includes(null)) return null;
  return {name, value: values.join('')};
}

function usesPathLauncher(command, launcher, env, expandBraces, persistSpecialPrefix = true, bashBuiltins = true) {
  // Hooks can start in another cwd. The injector's PWD/OLDPWD cannot identify it.
  // The shell owns its initial $_. The planning process cannot supply this value.
  const readsLastArgument = /\$(?:_|\{_)(?!\w)/.test(command);
  let persistent = new Map([['PWD', null], ['OLDPWD', null], ['_', null]]);
  let lastArgument;
  let assigned = new Map(persistent);
  let conditionalExits;
  let awaitingRightCommand = false;
  let commandPosition = true;
  let external = false;
  let colonInitializer = false;
  let commandBuiltin = false;
  let checkTemporaryPrefix = false;
  let checkOtherShell = readsLastArgument;
  let printfArgs;
  let invocation;
  let invocationPath;
  // The final separator also checks the last invocation.
  for (const [word] of (command + '\n').matchAll(shellTokens)) {
    if (/^[;&|()\n]/.test(word)) {
      if (awaitingRightCommand && /^\n+$/.test(word)) continue;
      const and = /^&&\n*$/.test(word);
      if (!and && !/^[;\n]+$/.test(word)) return true;
      if (invocation && invocationNeedsLauncher(invocation, launcher, invocationPath, external)) return true;
      if (printfArgs && (bashBuiltins || printfArgs[0] !== '-v')) {
        const effect = printfEffect(printfArgs);
        if (!effect) return true;
        if (effect.name !== undefined) {
          persistent = new Map(persistent).set(effect.name, effect.value);
          // Shells without -v still run the next semicolon-separated command.
          checkOtherShell = true;
        }
      }
      if (commandPosition) persistent = assigned;
      if (readsLastArgument && bashBuiltins && lastArgument !== undefined) {
        persistent = new Map(persistent).set('_', lastArgument);
      }
      lastArgument = undefined;
      if (and) {
        conditionalExits = conditionalExits ? mergeShellAssignments(conditionalExits, persistent, env) : persistent;
      } else if (conditionalExits) {
        persistent = mergeShellAssignments(conditionalExits, persistent, env);
        conditionalExits = undefined;
      }
      awaitingRightCommand = and;
      assigned = new Map(persistent);
      commandPosition = true;
      external = false;
      colonInitializer = false;
      commandBuiltin = false;
      invocation = undefined;
      printfArgs = undefined;
      continue;
    }
    if (word.startsWith('#')) continue;
    awaitingRightCommand = false;
    // Substitutions can themselves run commands, even inside an ordinary argument.
    // printf with literal arguments only produces text; its value is still opaque to PATH lookup.
    const dynamic = word.replace(/\$\(printf(?:[ \t]+[\w.%/+:=-]+)+\)/g, '');
    if (!/^'[^']*'$/.test(word) && (dynamic.includes('$(') || dynamic.includes('`'))) return true;
    if (mayAssignParameter(word)) {
      const entry = colonInitializer && colonAssignment(word, persistent, env);
      if (!entry) return true;
      persistent = new Map(persistent).set(...entry);
      assigned.set(...entry);
      lastArgument = entry[1];
      continue;
    }
    if (!commandPosition) {
      const fields = invocation || printfArgs || readsLastArgument
        ? commandFields(word, persistent, env, expandBraces) : [];
      // The shell may expand a leading tilde using another account's home.
      if (!fields || word.startsWith('~')) lastArgument = null;
      else if (fields.length) lastArgument = fields.at(-1);
      if (invocation) {
        if (!fields) return true;
        for (const field of fields) invocation.push(field);
      } else if (printfArgs) {
        printfArgs.push(...(fields && !word.startsWith('~') ? fields : [null]));
      }
      continue;
    }
    const assignment = word.match(/^([A-Za-z_]\w*)(\+?=)([\s\S]*)$/);
    if (assignment) {
      const [, name, operator, value] = assignment;
      if (specialAssignmentTargets.has(name) || operator === '+=') return true;
      lastArgument = ''; // An assignment without a command has no last argument.
      assigned.set(name, name === 'PATH' ? assignedPath(value, assigned, env) : commandValue(value, assigned, env) ?? null);
      continue;
    }
    if (shellControlWords.has(word)) return true;
    if (word === 'exec') { external = true; lastArgument = word; continue; }
    if (word === 'command') { commandBuiltin = true; lastArgument = word; continue; }
    // Command and argument words expand in the original shell environment.
    // Prefix assignments apply to the search path and the invoked process.
    const fields = commandFields(word, persistent, env, expandBraces);
    if (!fields?.length) return true;
    lastArgument = fields.at(-1);
    const [name] = fields;
    if (!name || name.startsWith('-')) return true;
    if (!external && shellBuiltins.has(name)) {
      if (!simpleBuiltins.has(name)) return true;
      if (name === 'printf') printfArgs = fields.slice(1);
      if (name === ':') {
        colonInitializer = isDeepStrictEqual(assigned, persistent);
        // dash retains a special builtin's prefix, except when invoked through
        // 'command'. Check shells with temporary prefix semantics as well.
        if (!colonInitializer && !commandBuiltin && persistSpecialPrefix) {
          persistent = assigned;
          checkTemporaryPrefix = true;
        }
      }
      // File predicates can depend on the launcher even though the shell runs the test itself.
      if (name === 'test' || name === '[') {
        invocation = fields;
        invocationPath = assigned.has('PATH') ? assigned.get('PATH') : env.PATH;
      }
      if (name === 'cd') {
        // cd may update both variables. Keep absolute operands usable without guessing a directory.
        persistent = new Map(persistent).set('PWD', null).set('OLDPWD', null);
      }
    } else {
      invocation = fields;
      invocationPath = assigned.has('PATH') ? assigned.get('PATH') : env.PATH;
    }
    commandPosition = false;
  }
  return (checkTemporaryPrefix && usesPathLauncher(command, launcher, env, expandBraces, false, bashBuiltins)) ||
    (bashBuiltins && checkOtherShell && usesPathLauncher(command, launcher, env, expandBraces, persistSpecialPrefix, false));
}

// Strip simple redirections only after checking that their literal absolute file
// is independent of the launcher. All other redirection syntax stays unresolved.
function withoutIndependentRedirects(command, launcher) {
  if (!/[<>]/.test(command)) return command;
  const quotedOrRedirect = /\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[<>]+/g;
  const targetWord = /[ \t]*('(?:[^']*)'|"(?:\\[\s\S]|[^"\\])*"|(?:\\[\s\S]|[^ \t\n;&|()<>'"\\])+)(?=$|[ \t\n;&|()<>])/y;
  let result = '';
  let copied = 0;
  for (const token of command.matchAll(shellTokens)) {
    const word = token[0];
    if (word.startsWith('#')) continue;
    for (const part of word.matchAll(quotedOrRedirect)) {
      if (!/^[<>]/.test(part[0])) continue;
      const position = token.index + part.index;
      if (position < copied) continue;
      if (!['<', '>', '>>'].includes(part[0])) return null;
      targetWord.lastIndex = position + part[0].length;
      const target = targetWord.exec(command)?.[1];
      if (!target) return null;
      const file = literalValue(target);
      if (!file || !path.isAbsolute(file) || (!/^['"]/.test(target) && /[*?\[]/.test(target))) return null;
      try {
        if (realpathSync.native(file) === realpathSync.native(launcher)) return null;
      } catch { return null; }
      const start = /^\d+$/.test(word.slice(0, part.index)) ? token.index : position;
      result += command.slice(copied, start) + ' ';
      copied = targetWord.lastIndex;
    }
  }
  return result + command.slice(copied);
}

function mayUseLauncher(command, launcher, env) {
  const joined = joinShellLines(command);
  if (joined === null) return true;
  const simple = withoutIndependentRedirects(joined, launcher);
  return simple === null || usesPathLauncher(simple, launcher, env, false) ||
    (simple.includes('{') && usesPathLauncher(simple, launcher, env, true));
}

function countLauncherReferences(value, launcher, env) {
  if (value === null || typeof value !== 'object') return 0;
  let count = 0;
  for (const [key, field] of Object.entries(value)) {
    if (['command', 'commandWindows', 'command_windows'].includes(key) && typeof field === 'string') {
      if (mayUseLauncher(field, launcher, env)) count++;
    } else count += countLauncherReferences(field, launcher, env);
  }
  return count;
}

// Inline TOML hooks are loaded alongside hooks.json and are never removed by injection.
export function codexInlineHooksNeedLauncher(configPath, home, env = process.env) {
  try {
    const stat = statSync(configPath, {throwIfNoEntry: false});
    if (!stat) return false;
    if (!stat.isFile()) return true;
    const events = codexHookEventFields(readCodexToml(configPath).hooks ?? {});
    if (!events) return true;
    const launcher = hookLauncherPath(home);
    return Object.entries(events).some(([event, groups]) => event !== 'state' && countLauncherReferences(groups, launcher, env) > 0);
  } catch {
    // Treat an unreadable declaration source as unresolved until it can be checked.
    return true;
  }
}

function readAgent(action, target, agent, options) {
  const { user, portable, definition, controlRoot, env, runtimeStatePath, trustConfig } = options;
  const event = agent === 'antigravity' ? definition.antigravityEvent ?? definition.event : definition.event;
  const relative = user && agent === 'antigravity' ? '.gemini/config/hooks.json' : repoConfigPaths[agent];
  const override = user ? { claude: env.CLAUDE_CONFIG_DIR, codex: env.CODEX_HOME }[agent] : undefined;
  const configPath = path.isAbsolute(override ?? '')
    ? path.resolve(override, path.basename(relative)) : path.join(target, relative);
  const configRoot = configPath.startsWith(target + path.sep) ? target : path.parse(configPath).root;
  const row = { event, configPath, installed: false, change: 'none' };
  if (user && agent === 'codex') row.runtimeTrust = {status: 'unknown'};
  const repositoryCodex = !user && agent === 'codex' && runtimeStatePath !== undefined;
  let localFile;
  const commands = [];
  let matchesCommand = command => commands.includes(command);
  try {
    const support = repositoryCodex ? repositoryCodexSupport(target, options) : null;
    const binding = support && !portable && !support.boundUsesDefaultRegistry ? {statePath: runtimeStatePath} : {};
    const command = hookCommand(agent, {...options, ...binding});
    const scriptAvailable = support ? (portable ? support.portableAvailable : support.boundAvailable) :
      isFile(path.join(portable ? target : controlRoot, definition.script));
    if (support) {
      matchesCommand = support.matchesCommand;
    } else if (scriptAvailable) {
      commands.push(command);
      if (options.acceptDefaultRegistry && !portable) {
        commands.push(hookCommand(agent, {...options, statePath: undefined}));
      }
    }
    if (!repositoryCodex && !portable && !user && isFile(path.join(target, definition.script))) {
      commands.push(hookCommand(agent, {...options, portable: true}));
    }
    const current = readConfig(configRoot, configPath, agent);
    localFile = current;
    const entries = hookEntries(current.config, agent, definition);
    if (agent === 'codex') {
      const {compatible, validDeclarations, lossless} = inspectCodexHookFile(current.contents ?? '{}');
      const formatReason = 'Hook 文件格式与 Codex 不兼容';
      if (user) {
        row.trust = codexTrustRecords(entries, configPath, trustConfig);
        row.runtimeTrust = compatible ? {status: effectiveCodexTrust(row.trust)} : {status: 'unknown', reason: formatReason};
      }
      // Every writer uses this parsed copy. Duplicate fields or invalid UTF-8 would be lost.
      if (!lossless) throw new TypeError('Codex 配置原文无法无损改写');
      if (action === 'uninstall' && !validDeclarations) throw new TypeError(formatReason);
    }
    if (user && action === 'uninstall' && runtimeStatePath !== undefined) {
      const launcher = hookLauncherPath(options.homeDir);
      row.launcherReferences = {
        total: countLauncherReferences(current.config, launcher, options.env),
        removable: countLauncherReferences(entries.managed, launcher, options.env),
      };
    }
    row.installed = entries.managed.length > 0;
    const handlerDisabled = row.installed && entries.managed[0].enabled === false;
    const codexDisabled = agent === 'codex' && entries.managed.length === 1 && handlerDisabled;
    if (entries.disabled || codexDisabled) {
      Object.assign(row, { status: 'disabled', reason: 'Hook 配置已禁用' });
    } else if (!row.installed) {
      Object.assign(row, { status: 'missing', reason: '缺少协枢 Hook' });
    } else if (!matchesHookDefinition(entries, matchesCommand, options) || handlerDisabled) {
      Object.assign(row, { status: 'drifted', reason: '协枢 Hook 命令、matcher、数量或入口有差异' });
    } else {
      Object.assign(row, { status: 'pass', reason: '协枢 Hook 配置已就绪' });
    }
    if (action === 'uninstall' && row.installed) {
      Object.assign(row, { change: 'remove', reason: '移除协枢 Hook' });
      return { row, current, configRoot, entries, next: nextConfig(entries, definition) };
    }
    if (action === 'install' && ['missing', 'drifted'].includes(row.status)) {
      if (agent === 'codex' && entries.managed.some(handler => handler.enabled === false)) return {row};
      if (!scriptAvailable) {
        row.reason = '协枢 Hook 入口不可用';
      } else {
        Object.assign(row, row.installed
          ? { change: 'update', reason: '修复现有协枢 Hook' }
          : { change: 'install', reason: '安装缺失的协枢 Hook' });
        const next = nextConfig(entries, definition, {type: 'command', command, timeout: definition.timeout ?? 10});
        return { row, current, configRoot, entries, next };
      }
    }
    return { row };
  } catch (error) {
    Object.assign(row, {status: error instanceof TypeError ? 'conflict' : 'unknown', reason: error.message});
    return {row};
  } finally {
    if (repositoryCodex) row.runtimeTrust = repositoryCodexTrust(target, localFile, matchesCommand, options);
  }
}

function applyAgent({ row, current, configRoot, next }, agent, definition) {
  const filename = row.configPath;
  const source = readConfig(configRoot, filename, agent, true);
  if (!isDeepStrictEqual(source.contents, current.contents)) throw new Error('Hook 配置已被修改，请刷新后重试');
  if (!Object.keys(next).length) {
    rmSync(filename);
    return;
  }
  mkdirSync(path.dirname(filename), { recursive: true });
  const temporary = filename + '.' + randomUUID();
  try {
    const replacement = hookEntries(next, agent, definition).managed[0];
    const updated = nextConfig(hookEntries(source.config, agent, definition), definition, replacement);
    writeFileSync(temporary, JSON.stringify(updated, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    chmodSync(temporary, current.mode);
    if (!isDeepStrictEqual(readConfig(configRoot, filename, agent).contents, current.contents)) throw new Error('Hook 配置已被修改，请刷新后重试');
    renameSync(temporary, filename);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function sessionHooks(action, targetDir, {
  user = false, homeDir = homedir(), definition, controlRoot, statePath, acceptDefaultRegistry = false,
  agents: selection = SUPPORTED_HOOK_AGENTS, env = {}, runtimeStatePath, usesDefaultRegistry, trustConfig,
}, apply) {
  if (!['status', 'install', 'uninstall'].includes(action)) throw new Error('Hook 操作须为 status、install 或 uninstall');
  if (!Array.isArray(selection) || !selection.length || selection.some(agent => !SUPPORTED_HOOK_AGENTS.includes(agent))) {
    throw new Error('Hook Agent 范围无效');
  }
  const target = realpathSync(user ? homeDir : targetDir);
  if (!statSync(target).isDirectory()) throw new Error('需要有效的工作树根目录路径');
  if (statePath && !path.isAbsolute(statePath)) throw new Error('XIESHU_PROJECT_STATE 须为绝对路径');
  const portable = !user && !statePath && isFile(path.join(target, definition.script));
  const codexTrust = trustConfig === undefined && selection.includes('codex')
    ? readCodexHookTrust(codexTrustConfigPath(user ? homeDir : env.HOME ?? homeDir, env))
    : trustConfig;
  const options = {
    user, homeDir, portable, definition, controlRoot: path.resolve(controlRoot), statePath, acceptDefaultRegistry,
    env, runtimeStatePath, usesDefaultRegistry, trustConfig: codexTrust, workspace: targetDir,
  };
  // Standalone --user installers share the same launcher as project injection.
  const launcher = apply && user && action === 'install'
    ? applyGlobalTrigger('hook-launcher', 'install', {home: homeDir, controlRoot, filename: statePath, env}) : null;
  const agents = Object.fromEntries(selection.map(agent => {
    const operation = readAgent(action, target, agent, options);
    const { row } = operation;
    if (launcher && launcher.status !== 'pass') {
      return [agent, {...row, change: 'none', status: launcher.status, reason: 'Hook 启动器不可用：' + launcher.reason}];
    }
    if (agent === 'codex' && operation.next) {
      row.positionBlocker = codexPositionBlocker(operation.entries, operation.next, row.configPath, codexTrust, definition,
        action === 'uninstall');
    }
    if (!apply || !operation.next) return [agent, row];
    if (row.positionBlocker) return [agent, {...row, change: 'none', reason: row.positionBlocker}];
    try {
      applyAgent(operation, agent, definition);
      return [agent, { ...readAgent('status', target, agent, options).row, change: row.change }];
    } catch (error) {
      return [agent, { ...row, status: error instanceof TypeError ? 'conflict' : 'unknown', change: 'none', reason: error.message }];
    }
  }));
  return { target, scope: user ? 'user' : 'directory', mode: user ? 'user-launcher' : portable ? 'portable-repo-local' : 'bound-control-root',
    installed: Object.values(agents).every(row => row.installed), agents };
}

export function planSessionHooks(action, targetDir, options) {
  return sessionHooks(action, targetDir, options, false);
}

export function manageSessionHooks(action, targetDir, options) {
  return sessionHooks(action, targetDir, options, true);
}

// A bound directory install may still point to an executable in an earlier release.
// Decode only our quoted file operand, then compare the entire generated command.
function matchesPreviousRelease(command, agent, definition, statePath) {
  const prefix = ': ' + definition.tag + '; if [ -f ';
  if (!command.startsWith(prefix)) return false;
  const quoted = /^'((?:[^']|'\\'')*)' \]; then /.exec(command.slice(prefix.length));
  const script = quoted?.[1].replaceAll("'\\''", "'");
  if (!script || !path.isAbsolute(script) || !script.endsWith('/' + definition.script) || !isFile(script)) return false;
  const controlRoot = script.slice(0, -definition.script.length);
  return [undefined, statePath].some(state => command === hookCommand(agent, {definition, controlRoot, statePath: state}));
}

// Git returns the physical top even when the client supplied a directory alias. Preserve
// the spelling of a confirmed checkout ancestor for Codex's path-based approval key.
function invocationRoot(top, cwd) {
  const checkout = realpathSync(top);
  for (let directory = path.resolve(cwd); ; directory = path.dirname(directory)) {
    if (realpathSync(directory) === checkout) return directory;
    if (directory === path.dirname(directory)) return top;
  }
}

// A user launcher binds its own registry. Use the original session environment to
// decide whether an implicit repository command can serve the same registration.
export function userHookCodexRegistry({runtimeStatePath, filename, env, workspaceGitCommonDir, resolveRegistry}) {
  const inherited = env.XIESHU_HOOK_PARENT_PROJECT_STATE ?? (filename ? env.XIESHU_PROJECT_STATE : undefined);
  return {runtimeStatePath, usesDefaultRegistry: controlRoot => {
    // Older bound launchers did not preserve the original environment.
    if (inherited === undefined && env.XIESHU_PROJECT_STATE) return false;
    try {
      const repositoryStore = resolveRegistry({filename: inherited, controlRoot, workspaceGitCommonDir});
      return resolvesTo(repositoryStore, realpathSync(runtimeStatePath));
    } catch {
      return false;
    }
  }};
}

// Current portable commands use git in their shell cwd. Codex locates authorization
// using the workspace from the payload, which may belong to a different checkout.
function portableCommandRoot(cwd, env) {
  try {
    return execFileSync('git', ['--no-optional-locks', 'rev-parse', '--show-toplevel'], {
      cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000,
    }).trimEnd();
  } catch {
    return null;
  }
}

export function hasActiveRepoSessionHook(top, agent, definition, {
  controlRoot, statePath, cwd = top, workspaceCwd = cwd, env = process.env, acceptPreviousRelease = false, acceptPosition, codexRegistry,
}) {
  try {
    // The user launcher execs Node; on Linux its parent is the shell that ran the
    // declaration. A configured Hook shell can differ from the inherited login SHELL.
    const shell = process.platform === 'linux' ? `/proc/${process.ppid}/exe` : env.SHELL;
    if (!repositoryNodeAvailable(cwd, env.PATH, shell)) return false;
    const source = agent === 'codex' && codexRepoHookSource(invocationRoot(top, workspaceCwd), env);
    if (agent === 'codex' && !source) return false;
    const configTop = source?.root ?? top;
    const filename = path.join(configTop, repoConfigPaths[agent]);
    const { config, contents } = readConfig(configTop, filename, agent);
    if (source && !validCodexHookFile(contents ?? '{}')) return false;
    const { managed, positions, disabled } = hookEntries(config, agent, definition);
    if ((!source && disabled) || !managed.length) return false;

    const support = source && codexRegistry && repositoryCodexSupport(top, {
      definition, controlRoot, cwd, env, ...codexRegistry, portableRoot: portableCommandRoot(cwd, env),
    });
    let matchesCommand = support?.matchesCommand;
    if (!matchesCommand) {
      const portable = isFile(path.join(top, definition.script));
      const bound = isFile(path.join(controlRoot, definition.script));
      const commands = definition.legacyCommands?.(agent, {
        portable, bound, allowImplicitBound: true, controlRoot, statePath, cwd, top, env,
      }) ?? [];
      const options = {definition, controlRoot};
      if (portable) commands.push(hookCommand(agent, {...options, portable: true}));
      if (bound) commands.push(hookCommand(agent, options), hookCommand(agent, {...options, statePath}));
      matchesCommand = command => commands.includes(command) ||
        (acceptPreviousRelease && matchesPreviousRelease(command, agent, definition, statePath));
    }
    // Codex reads enabled from its TOML position, even if hooks.json has enabled:false.
    const runnable = handler => handler.type === 'command' && (source || handler.enabled !== false) && matchesCommand(handler.command);
    if (!source && !acceptPosition) return managed.some(runnable);
    return positions.some(position => runnable(position.handler) &&
      (!source || codexHookTrust(source.config, {filename, event: definition.event, ...position}) === 'trusted') &&
      (!acceptPosition || acceptPosition(position)));
  } catch {
    return false;
  }
}
