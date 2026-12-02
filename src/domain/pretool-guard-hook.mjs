// 受管工作树工具执行前护栏：零 I/O 的载荷解析、Shell 词法切分与 R1–R4 判定。
// 外部事实（工作树路径、受保护路径、系统临时目录）由控制端传入，本模块只做纯计算。
import path from 'node:path';

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'timeout']);
const VALUE_WRAPPER_OPTIONS = new Set(['-u', '--unset', '-k', '--kill-after', '-s', '--signal', '-i', '--ignore-environment']);
const WRITE_COMMANDS = new Set(['cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'install', 'truncate', 'shred']);

const deny = (rule, reason) => ({action: 'deny', rule, reason});
const pass = () => ({action: 'pass'});

/** 解析 Claude Code / Codex CLI 的 PreToolUse 载荷。畸形输入与无关事件返回 null，由入口静默透传。 */
export function parsePreToolPayload(stdinText, agent) {
  if (typeof stdinText !== 'string' || !stdinText.trim()) return null;
  let payload;
  try { payload = JSON.parse(stdinText); }
  catch { return {malformed: true}; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {malformed: true};
  const event = payload.hook_event_name ?? payload.hookEventName;
  if (typeof event !== 'string' || event.toLowerCase() !== 'pretooluse') return null;
  const cwd = payload.cwd;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const toolName = payload.tool_name ?? payload.toolName;
  if (typeof toolName !== 'string') return null;
  const rawInput = payload.tool_input ?? payload.toolInput ?? {};
  const toolInput = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  return {agent: agent === 'codex' ? 'codex' : 'claude', event: 'PreToolUse', cwd, toolName, toolInput};
}

function isMetaCharacter(character) {
  return ';&|<>()\n\r\t'.includes(character);
}

/**
 * 按 Shell 语法把命令文本切成片段：尊重单双引号、反斜杠转义、子命令与 here-doc。
 * 换行与 `;`、`&&`、`|` 一样结束当前片段，多行脚本的每一行分别判定。
 * 每片保留词元（含是否被引号包裹）、重定向目标；here-doc 正文到分隔符为止，其后仍是待判定的命令。
 */
export function splitShellCommands(text) {
  if (typeof text !== 'string' || !text) return [];
  const segments = [];
  let words = [];
  let redirects = [];
  let current = '';
  let quoted = false;
  let started = false;
  let index = 0;
  const heredocs = [];

  const pushWord = () => {
    if (!started) return;
    words.push({value: current, quoted});
    current = '';
    quoted = false;
    started = false;
  };
  const flush = () => {
    pushWord();
    if (words.length || redirects.length) segments.push({words, redirects});
    words = [];
    redirects = [];
  };
  const skipHeredoc = delimiter => {
    while (index < text.length) {
      const newline = text.indexOf('\n', index);
      if (newline < 0) { index = text.length; return; }
      const line = text.slice(index, newline).replace(/^\t+/, '');
      index = newline + 1;
      if (line.trim() === delimiter) return;
    }
  };
  const readQuotedWord = () => {
    let value = '';
    while (index < text.length && !/\s/.test(text[index])) value += text[index++];
    return value;
  };
  const matchOperator = () => {
    const rest = text.slice(index);
    const redirect = /^(?:(\d+))?(>>|>|<<<|<<-|<<|<)/.exec(rest);
    if (redirect) return {operator: (redirect[1] ?? '') + redirect[2], length: redirect[0].length, kind: 'redirect'};
    const separator = /^(&&|\|\||\|\&|\||;|&|\(|\))/.exec(rest);
    if (separator) return {operator: separator[1], length: separator[0].length, kind: 'separator'};
    return null;
  };

  while (index < text.length) {
    const character = text[index];
    if (character === '\\') {
      // 反斜杠加换行是续行符：不产生字符，后续内容仍接在当前词元上。
      if (text[index + 1] === '\n') { index += 2; continue; }
      started = true;
      quoted = true;
      current += text[index + 1] ?? '';
      index += 2;
      continue;
    }
    if (character === "'") {
      started = true;
      quoted = true;
      index++;
      const end = text.indexOf("'", index);
      const stop = end < 0 ? text.length : end;
      current += text.slice(index, stop);
      index = Math.min(stop + 1, text.length);
      continue;
    }
    if (character === '"') {
      started = true;
      quoted = true;
      index++;
      while (index < text.length && text[index] !== '"') {
        if (text[index] === '\\') { current += text[index + 1] ?? ''; index += 2; }
        else current += text[index++];
      }
      index++;
      continue;
    }
    if (character === '`' || (character === '$' && text[index + 1] === '(')) {
      const close = character === '`' ? '`' : ')';
      let depth = 1;
      let cursor = index + (character === '`' ? 1 : 2);
      while (cursor < text.length && depth) {
        if (text[cursor] === '\\') { cursor += 2; continue; }
        if (text[cursor] === close) depth--;
        else if (character !== '`' && text[cursor] === '(') depth++;
        cursor++;
      }
      const inner = text.slice(index + (character === '`' ? 1 : 2), Math.max(index + 1, cursor - 1));
      segments.push(...splitShellCommands(inner));
      index = cursor;
      started = true;
      quoted = true;
      continue;
    }
    if (character === '$' && text[index + 1] === '{') {
      const close = text.indexOf('}', index + 2);
      const end = close < 0 ? text.length : close + 1;
      // 保留 ${HOME} 这类展开的原文，由路径归一化识别；丢弃会让保护路径落到别处。
      started = true;
      current += text.slice(index, end);
      index = end;
      continue;
    }
    if (/\s/.test(character)) {
      if (character !== '\n') pushWord();
      else {
        pushWord();
        flush();
        // here-doc 正文到分隔符为止；skipHeredoc 自己推进到正文之后的下一行。
        index++;
        for (const delimiter of heredocs.splice(0)) skipHeredoc(delimiter);
        continue;
      }
      index++;
      continue;
    }
    const operator = matchOperator();
    if (operator) {
      if (operator.kind === 'redirect') {
        pushWord();
        if (/^\d+$/.test(current) && !started) { /* fd already consumed by the regex */ }
        const targetStart = index + operator.length;
        let cursor = targetStart;
        while (cursor < text.length && /\s/.test(text[cursor])) cursor++;
        let target = '';
        if (text[cursor] === "'" || text[cursor] === '"') {
          const quote = text[cursor++];
          while (cursor < text.length && text[cursor] !== quote) {
            if (text[cursor] === '\\') cursor++;
            target += text[cursor++];
          }
          cursor++;
        } else target = readQuotedWordAt(cursor);
        redirects.push({op: operator.operator, target, value: target});
        // 只有 << 与 <<- 是 here-doc；<<< 是 here-string，没有正文可跳过。
        if (/^(?:\d+)?<<-?$/.test(operator.operator)) heredocs.push(target);
        index = cursor;
        continue;
      }
      flush();
      index += operator.length;
      continue;
    }
    started = true;
    current += character;
    index++;
  }
  flush();
  return segments;

  function readQuotedWordAt(cursor) {
    let value = '';
    let at = cursor;
    while (at < text.length && !/\s/.test(text[at]) && !isMetaCharacter(text[at])) value += text[at++];
    return value;
  }
}

// Shell 保留字后面才是命令：{ git push …; }、then git push …、! git push … 都要判到 git push。
const RESERVED = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'time']);

function normalizeSegment(segment) {
  const words = segment.words.map(word => word.value);
  let index = 0;
  while (RESERVED.has(words[index])) index++;
  while (index < words.length && ASSIGNMENT.test(words[index])) index++;
  while (index < words.length && WRAPPERS.has(words[index])) {
    const wrapper = words[index++];
    while (index < words.length) {
      const word = words[index];
      if (WRAPPERS.has(word)) break;
      if (ASSIGNMENT.test(word)) { index++; continue; }
      if (VALUE_WRAPPER_OPTIONS.has(word)) { index += (word === '-i' || word === '--ignore-environment') ? 1 : 2; continue; }
      if (/^--\w+=/.test(word)) { index++; continue; }
      if (word.startsWith('-') && word.length <= 2) { index++; continue; }
      if (wrapper === 'timeout' && /^-?\d+(?:\.\d+)?[smhd]?$/.test(word)) { index++; break; }
      break;
    }
  }
  return {name: path.basename(words[index] ?? ''), args: words.slice(index + 1), words: words.slice(index), assigns: words.slice(0, index), redirects: segment.redirects, quoted: segment.words.slice(index).some(word => word.quoted)};
}

function nestedShellCommands(segment) {
  if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(segment.name)) {
    for (let index = 0; index < segment.args.length - 1; index++) {
      if (segment.args[index] === '-c') return splitShellCommands(segment.args[index + 1]);
    }
  }
  return [];
}

function hooksPathOverride(value) {
  return typeof value === 'string' && /^core\.hooks\s*path\s*=/i.test(value);
}

function gitCommand({name, args}) {
  if (name !== 'git') return null;
  let index = 0;
  while (index < args.length) {
    const word = args[index];
    if (word === '--') break;
    if (['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--exec-path'].includes(word)) { index += 2; continue; }
    if (word === '-c' || word === '--config-env') {
      if (hooksPathOverride(args[index + 1])) return deny('R1', '禁止临时覆盖项目级 Git 钩子目录');
      index += 2;
      continue;
    }
    if (word.startsWith('-c') && word.length > 2 && hooksPathOverride(word.slice(2))) {
      return deny('R1', '禁止临时覆盖项目级 Git 钩子目录');
    }
    if (word.startsWith('--config-env=') && hooksPathOverride(word.slice('--config-env='.length))) {
      return deny('R1', '禁止临时覆盖项目级 Git 钩子目录');
    }
    if (word.startsWith('-')) { index++; continue; }
    break;
  }
  return {sub: args[index] ?? '', args: args.slice(index + 1)};
}

const COMMIT_VALUE_OPTIONS = new Set(['-m', '--message', '-c', '--reuse-message', '-C', '--reedit-message',
  '--fixup', '--squash', '-t', '--template', '-F', '--file', '--author', '--date', '--env', '--cleanup', '--gpg-key']);

const COMMIT_SEPARATED_VALUES = new Set(['m', 'c', 'C', 'F', 't']);
const COMMIT_GLUED_VALUES = new Set(['u', 'S']);

function evaluateCommit(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === '--') break;
    if (COMMIT_VALUE_OPTIONS.has(word)) { index++; continue; }
    if (word.startsWith('--')) {
      if (/^--no-verify\b/i.test(word)) return deny('R1', '禁止跳过项目级提交钩子');
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      const letters = [...word.slice(1)];
      for (const [position, letter] of letters.entries()) {
        if (letter === 'n') return deny('R1', '禁止跳过项目级提交钩子');
        // 取值选项后面的字符是它自己的值（如 -m"x"、-uno），不再按选项扫描。
        if (!COMMIT_SEPARATED_VALUES.has(letter) && !COMMIT_GLUED_VALUES.has(letter)) continue;
        if (position === letters.length - 1 && COMMIT_SEPARATED_VALUES.has(letter)) index++;
        break;
      }
    }
  }
  return null;
}

function evaluatePush(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === '--') break;
    if (['-o', '--repo', '--receive-pack', '--exec', '--push-option', '--signed', '--force-with-lease'].includes(word)) {
      index++;
      continue;
    }
    if (/^--no-verify\b/i.test(word)) return deny('R1', '禁止跳过项目级推送钩子');
  }
  return null;
}

const CONFIG_WRITE_OPTIONS = new Set(['--unset', '--unset-all', '--replace-all', '--add', '--rename-section', '--remove-section']);
const CONFIG_VALUE_OPTIONS = new Set(['-f', '--file', '--blob', '--default', '--type']);

/** 只有不带新值的单键才是裸读；键值同词、后跟值或带写选项都按改写拒绝。 */
function evaluateGitConfig(args) {
  if (args.some(word => /^--get/.test(word) || word === '--list' || word === '-l')) return null;
  const positional = [];
  let write = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (CONFIG_WRITE_OPTIONS.has(word)) write = true;
    else if (CONFIG_VALUE_OPTIONS.has(word)) index++;
    else if (!word.startsWith('-')) positional.push(word);
  }
  const key = positional.findIndex(word => /^core\.hooks\s*path(\s*=|$)/i.test(word));
  return key >= 0 && (write || key < positional.length - 1 || /=/.test(positional[key]))
    ? deny('R1', '禁止改写项目级 Git 钩子路径') : null;
}

function evaluateGitRules(segment) {
  const command = gitCommand(segment);
  if (!command) return null;
  if (command.action === 'deny') return command;
  if (!command.sub) return null;
  if (command.sub === 'commit') return evaluateCommit(command.args);
  if (command.sub === 'push') return evaluatePush(command.args);
  if (['config', 'config.local'].includes(command.sub)) return evaluateGitConfig(command.args);
  return null;
}

const GH_WRITE_SUBCOMMANDS = {
  pr: new Set(['create', 'merge', 'close', 'reopen', 'edit', 'review', 'comment', 'ready']),
  issue: new Set(['create', 'close', 'reopen', 'edit', 'comment', 'delete', 'transfer']),
  release: new Set(['create', 'delete', 'edit', 'upload']),
};
const WRITE_HTTP_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const GH_GLOBAL_VALUE_OPTIONS = new Set(['-R', '--repo', '-H', '--hostname', '--hostname', '--paginate']);

function evaluateApiMethods(args) {
  let explicit = null;
  let implicit = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (['-X', '--method'].includes(word)) { explicit = (args[++index] ?? '').toUpperCase(); continue; }
    if (word.startsWith('--method=')) { explicit = word.slice('--method='.length).toUpperCase(); continue; }
    if (['-f', '-F', '--field', '--raw-field', '--input'].includes(word)) implicit = true;
  }
  if (explicit) return WRITE_HTTP_METHODS.has(explicit) ? deny('R3', '禁止通过 gh api 执行写请求') : null;
  return implicit ? deny('R3', '禁止通过 gh api 执行写请求') : null;
}

function evaluateGhRules({name, args}) {
  if (name !== 'gh') return null;
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) {
    if (GH_GLOBAL_VALUE_OPTIONS.has(args[index])) { index += 2; continue; }
    index++;
  }
  const group = args[index];
  const subcommand = args[index + 1];
  if (group === 'api') return evaluateApiMethods(args.slice(index + 1));
  if (GH_WRITE_SUBCOMMANDS[group]?.has(subcommand)) return deny('R3', `禁止直接执行 gh ${group} ${subcommand}`);
  return null;
}

const HOME_FORMS = ['~', '$HOME', '${HOME}'];

// 按可信 home 展开波浪号与 $HOME、${HOME} 三种写法；其余路径按工作树或载荷给出的基路径解析。
const configPath = (base, target, home = base) => {
  const value = String(target ?? '');
  const root = home ?? base ?? '';
  const homeForm = HOME_FORMS.find(form => value === form || value.startsWith(form + '/'));
  if (homeForm) return path.resolve(root, value.slice(homeForm.length + 1));
  return path.resolve(base ?? '', value);
};

const under = (parent, target) => {
  const relative = path.relative(parent, target);
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};

function protectedTargets(facts) {
  const base = facts.cwd;
  const home = facts.home;
  const resolve = target => configPath(base, target, home);
  const readOnly = (facts.protectedRead ?? []).map(resolve);
  const write = [...(facts.protectedWrite ?? []), ...(facts.gitConfigPaths ?? [])].map(resolve);
  const agents = (facts.agentConfigDirs ?? []).map(resolve);
  return {readOnly, write, agents, root: resolve(facts.treeRoot ?? base), temp: (facts.tempRoots ?? []).map(resolve)};
}

function matched(target, paths, exact = false) {
  return paths.some(candidate => exact ? target === candidate : under(candidate, target) || under(target, candidate));
}

/** Shell 片段中的写目标：重定向和明确改变文件系统状态的命令参数。 */
function shellWriteTargets(segment, facts) {
  const targets = segment.redirects.map(redirect => configPath(facts.cwd, redirect.target, facts.home));
  const {name, args} = segment;
  if (name === 'tee') targets.push(...args.filter(word => !word.startsWith('-')).map(word => configPath(facts.cwd, word, facts.home)));
  if (WRITE_COMMANDS.has(name)) {
    const operands = args.filter(word => !word.startsWith('-'));
    if (name === 'cp' || name === 'mv') targets.push(...operands.slice(-1).map(word => configPath(facts.cwd, word, facts.home)));
    else targets.push(...operands.map(word => configPath(facts.cwd, word, facts.home)));
  }
  const inlineIndex = args.findIndex(word => /^-{0,2}i$/.test(word));
  if (name === 'sed' && inlineIndex >= 0) {
    targets.push(...args.slice(inlineIndex + 1).filter(word => !word.startsWith('-')).map(word => configPath(facts.cwd, word, facts.home)));
  }
  if (name === 'git' && args.includes('config')) {
    // git config 写由 R1 规则处理，这里只把配置库伴随文件作为普通路径保护。
  }
  return targets;
}

function shellReadTargets(segment, facts) {
  return [configPath(facts.cwd, segment.name, facts.home), ...segment.args.filter(word => !word.startsWith('-')).map(word => configPath(facts.cwd, word, facts.home))];
}

function applyPatchPaths(text, cwd, home) {
  if (typeof text !== 'string') return [];
  const paths = [];
  for (const line of text.split('\n')) {
    const match = /^\*\*\*\s*(?:Add|Update|Delete) File:\s*(.+?)\s*$/.exec(line)
      ?? /^\*\*\*\s*Move to:\s*(.+?)\s*$/.exec(line)
      ?? /^(?:\+\+\+ b\/|--- a\/)(.+?)\s*$/.exec(line);
    if (!match) continue;
    const value = match[1].replace(/^["']|["']$/g, '');
    if (value && value !== '/dev/null') paths.push(configPath(cwd, value, home));
  }
  return paths;
}

function toolWriteTargets(payload, facts) {
  const {toolName, toolInput, cwd} = payload;
  const file = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (['Write', 'Edit', 'NotebookEdit'].includes(toolName)) return typeof file === 'string' && file ? [configPath(cwd, file, facts.home)] : [];
  if (toolName === 'apply_patch') return applyPatchPaths(toolInput.command ?? toolInput.patch ?? '', cwd, facts.home);
  return [];
}

function evaluatePaths(payload, segments, facts) {
  const limits = protectedTargets(facts);
  const writes = toolWriteTargets(payload, facts).concat(segments.flatMap(segment => shellWriteTargets(segment, facts)));
  const all = writes.concat(segments.flatMap(segment => shellReadTargets(segment, facts)));
  const reads = all.concat(['Read', 'NotebookRead'].includes(payload.toolName) ? toolWriteTargets(payload, facts) : []);
  if ([...reads].some(target => matched(target, limits.readOnly, false))) {
    return deny('R2', '禁止读取受保护的凭据或澄清授权');
  }
  if (writes.some(target => matched(target, limits.write, false))) {
    return deny('R2', '禁止改写协枢控制面状态或项目 Git 钩子');
  }
  if (writes.some(target => matched(target, limits.agents, false))) {
    return deny('R4', '禁止修改用户级 Agent 配置');
  }
  const outside = toolWriteTargets(payload, facts);
  if (outside.length && outside.some(target => !under(limits.root, target) && !limits.temp.some(temp => under(temp, target)))) {
    return deny('R4', '禁止写入受管工作树之外的路径');
  }
  return null;
}

/** 对一条已解析的 PreToolUse 调用执行 R1–R4；facts 由控制端提供归一化后的可信路径。 */
export function evaluatePreToolGuard({payload, facts}) {
  if (!payload || payload.malformed || payload.event !== 'PreToolUse' || !facts) return pass();
  const text = typeof payload.toolInput?.command === 'string' ? payload.toolInput.command : '';
  const segments = splitShellCommands(text);
  const normalized = segments.map(normalizeSegment);
  for (const segment of normalized) {
    const decision = evaluateGitRules(segment) ?? evaluateGhRules(segment);
    if (decision?.action === 'deny') return decision;
  }
  const nested = normalized.flatMap(nestedShellCommands);
  for (const segment of nested) {
    const decision = evaluateGitRules(normalizeSegment(segment)) ?? evaluateGhRules(normalizeSegment(segment));
    if (decision?.action === 'deny') return decision;
  }
  const paths = evaluatePaths(payload, [...normalized, ...nested.map(normalizeSegment)], facts);
  return paths ?? pass();
}

/** 两端统一的静默透传与拒绝输出；绝不返回强制 allow。 */
export function formatPreToolOutput(_agent, decision) {
  if (decision?.action !== 'deny') return '{}';
  return JSON.stringify({hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason,
  }});
}
