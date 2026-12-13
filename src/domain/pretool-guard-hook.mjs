// 受管工作树工具执行前护栏：零 I/O 的载荷解析、Shell 词法切分与 R1–R4 判定。
// 外部事实（工作树路径、受保护路径、系统临时目录）由控制端传入，本模块只做纯计算。
import path from 'node:path';

// 赋值词：name=value、name+=value，以及带数组下标的 name[下标]=value。
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[.*\])?[+-]?=/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'timeout', 'time']);
// 各包装器带一个值的选项：env 的 -u/-C，exec 的 -a，timeout 的 -k/-s，外部 time 命令的 -f/-o；其余选项不带值。
const WRAPPER_VALUE_OPTIONS = {
  env: new Set(['-u', '--unset', '-C', '--chdir']),
  exec: new Set(['-a']),
  timeout: new Set(['-k', '--kill-after', '-s', '--signal']),
  time: new Set(['-f', '-o', '--format', '--output']),
};
const WRITE_COMMANDS = new Set(['cp', 'mv', 'rm', 'rmdir', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'install', 'truncate', 'shred']);
const READONLY_DENIED_PKG_SUBCOMMANDS = {
  npm: new Set(['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'uninstall', 'remove', 'rm', 'un', 'link', 'unlink', 'rebuild', 'dedupe', 'prune']),
  pnpm: new Set(['install', 'i', 'add', 'update', 'up', 'remove', 'rm', 'uninstall', 'link', 'unlink', 'rebuild', 'prune', 'dlx']),
  yarn: new Set(['install', 'add', 'remove', 'upgrade', 'up', 'link', 'unlink', 'dlx']),
  bun: new Set(['install', 'i', 'add', 'remove', 'rm', 'update', 'link', 'unlink', 'pm']),
  pip: new Set(['install', 'uninstall']),
  pip3: new Set(['install', 'uninstall']),
  uv: new Set(['add', 'remove', 'sync', 'lock']),
};
const MAX_TRACKED_VARS = 64;
const MAX_VAR_EXPANSION = 8192;
const MAX_BRACE_EXPANSIONS = 32;
const SIMPLE_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const VAR_DECLARATIONS = new Set(['export', 'local', 'readonly', 'declare', 'typeset']);

const deny = (rule, reason) => ({action: 'deny', rule, reason});
const pass = () => ({action: 'pass'});

/** 解析 Claude Code / Codex CLI / Antigravity 的 PreToolUse 载荷。畸形输入与无关事件返回 null，由入口静默透传。 */
export function parsePreToolPayload(stdinText, agent) {
  if (typeof stdinText !== 'string' || !stdinText.trim()) return null;
  let payload;
  try { payload = JSON.parse(stdinText); }
  catch { return {malformed: true}; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {malformed: true};
  const event = payload.hook_event_name ?? payload.hookEventName;
  if (typeof event !== 'string' || event.toLowerCase() !== 'pretooluse') return null;
  const antigravity = agent === 'antigravity';
  const cwd = antigravity
    ? (typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : undefined)
    : payload.cwd;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return null;
  const toolCall = antigravity && payload.toolCall && typeof payload.toolCall === 'object' && !Array.isArray(payload.toolCall)
    ? payload.toolCall : null;
  const toolName = antigravity ? toolCall?.name : (payload.tool_name ?? payload.toolName);
  if (typeof toolName !== 'string' || (antigravity && !toolName)) return null;
  const rawInput = antigravity ? (toolCall?.args ?? {}) : (payload.tool_input ?? payload.toolInput ?? {});
  const toolInput = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const normalizedAgent = antigravity ? 'antigravity' : agent === 'codex' ? 'codex' : 'claude';
  return {agent: normalizedAgent, event: 'PreToolUse', cwd, toolName, toolInput};
}

const METACHARACTERS = new Set([';', '&', '|', '(', ')', '<', '>']);
const REDIRECT = /^(&>>|&>|<<<|<<-|<<|<>|<&|>>|>|<)([|&])?/;
// 会写文件的输出重定向；< 只读，<<< 的目标是输入数据，<& 只复制或关闭描述符。
const OUTPUT_REDIRECTS = new Set(['>', '>>', '>|', '<>', '&>', '&>>', '>&']);
const ANSI_ESCAPES = {n: '\n', t: '\t', r: '\r'};
const ANSI_CODE = /^(?:x([0-9a-fA-F]{1,2})|([0-7]{1,3})|u([0-9a-fA-F]{1,4})|U([0-9a-fA-F]{1,8}))/;
// 命令替换的嵌套层数上限：超过后无法在有限的调用栈内静态判定，抛出 RangeError，由判定入口按拒绝处理。
const MAX_NESTING = 32;
// Shell 保留字后面才是命令：{ git push …; }、then git push …、! git push …、coproc git push … 都要判到 git push。
const RESERVED = new Set(['{', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'coproc']);
// 这些关键字之后仍是赋值位置，name[下标] 整体是一个词；env 这类外部包装器之后不是，Shell 会把其中的 << 读作 here-doc。
const KEYWORDS = new Set([...RESERVED, 'time']);

/**
 * 按 Shell 语法把命令文本切成片段：尊重单双引号、ANSI-C 引号、反斜杠转义、命令替换、注释和 here-doc。
 * 换行与 `;`、`&&`、`|` 一样结束当前片段，多行脚本的每一行分别判定。
 * 每片保留词元（含是否被引号包裹）和重定向；重定向目标单独记录，不进入词元。here-doc 正文到结束行为止，其后仍是待判定的命令。
 * 命令替换里的命令交给递归的切分，与本层命令同等判定；嵌套超过 MAX_NESTING 层时抛出 RangeError。
 */
export function splitShellCommands(text, depth = 0, vars = null) {
  if (typeof text !== 'string' || !text) return [];
  if (depth > MAX_NESTING) throw new RangeError('命令替换嵌套超过 ' + MAX_NESTING + ' 层');
  const segments = [];
  let words = [];
  let redirects = [];
  const heredocs = [];
  let index = 0;
  // 当前片段是否还在命令名之前（只有关键字与赋值词）：决定 name[下标] 是否整体算一个词。
  let assignment = true;

  const trackAssignments = () => {
    if (!vars || !words.length) return;
    let cursor = 0;
    while (cursor < words.length && RESERVED.has(words[cursor].value)) cursor++;
    if (cursor >= words.length) return;
    if (words[cursor].value === 'unset') {
      for (let i = cursor + 1; i < words.length; i++) {
        const name = words[i].value;
        if (!name.startsWith('-') && IDENTIFIER.test(name)) vars.delete(name);
      }
      return;
    }
    let declaration = false;
    if (VAR_DECLARATIONS.has(words[cursor].value)) {
      declaration = true;
      cursor++;
      while (cursor < words.length && words[cursor].value.startsWith('-')) cursor++;
    }
    const candidates = words.slice(cursor);
    if (!candidates.length) return;
    // 只在纯赋值语句或显式变量声明语句中记录字面量常量，避免把“临时环境变量前缀 FOO=1 cmd”泄露给后续语句。
    if (!declaration && !candidates.every(word => SIMPLE_ASSIGNMENT.test(word.value))) return;
    for (const word of candidates) {
      const match = SIMPLE_ASSIGNMENT.exec(word.value);
      if (!match) continue;
      if (vars.size >= MAX_TRACKED_VARS && !vars.has(match[1])) continue;
      if (match[2].length <= MAX_VAR_EXPANSION) vars.set(match[1], match[2]);
    }
  };
  const flush = () => {
    if (words.length || redirects.length) {
      trackAssignments();
      segments.push({words, redirects});
    }
    words = [];
    redirects = [];
    assignment = true;
  };
  const substitutionAt = at => text[at] === '`' || (text[at] === '$' && text[at + 1] === '(');
  /**
   * 处理 start 处的命令替换：定位结束符，内层文本交给递归的切分；返回结束符之后的位置。
   * 反引号里的 \$、\`、\\ 去掉一层反斜杠后交给内层 Shell，其余反斜杠保留字面含义。
   */
  const enter = start => {
    const backtick = text[start] === '`';
    const open = start + (backtick ? 1 : 2);
    const close = scan(open, [backtick ? '`' : ')'], false);
    const inner = text.slice(open, close);
    // 逐个追加而不用 push(...segments)：实参展开有数量上限，超出会抛 RangeError 并落入入口的放行分支。
    const innerVars = vars ? new Map(vars) : null;
    for (const segment of splitShellCommands(backtick ? inner.replace(/\\([\\`$])/g, '$1') : inner, depth + 1, innerVars)) {
      segments.push(segment);
    }
    return Math.min(close + 1, text.length);
  };
  /**
   * 从 start 起扫到与 closers 配对的结束符，只定位、不递归；返回结束符的下标，文本用完仍未闭合时返回结尾。
   * closers 是自外向内尚未闭合的上下文：) 括号（含命令替换）、] 数组下标、} 参数展开，以及单双引号与反引号。
   * 途中的命令替换在 collect 为真时交给 enter 处理并跳到其后，否则只把结束符压栈、继续扫描。
   */
  const scan = (start, closers, collect) => {
    let cursor = start;
    while (cursor < text.length && closers.length) {
      const character = text[cursor];
      const top = closers.at(-1);
      const quoted = top === "'" || top === '"' || top === '`';
      const substitution = !quoted || top === '"' ? substitutionAt(cursor) : false;
      if (substitution) {
        if (collect) cursor = enter(cursor);
        else {
          closers.push(text[cursor] === '`' ? '`' : ')');
          cursor += text[cursor] === '`' ? 1 : 2;
        }
      } else if (character === '\\' && top !== "'") cursor += 2;
      else if (character === top) { closers.pop(); cursor++; }
      else if (quoted) cursor++;
      else {
        if (character === '(') closers.push(')');
        else if (character === '{' && (top === '}' || text[cursor - 1] === '$')) closers.push('}');
        else if (character === "'" || character === '"') closers.push(character);
        cursor++;
      }
    }
    // 结束符出栈时已越过一位，这里退回结束符本身的位置。
    return closers.length ? text.length : cursor - 1;
  };
  /** 扫过 start 处的成对结构（参数展开、算术命令、数组下标），其中的命令替换照常判定；返回结构之后的位置。 */
  const region = (start, closers) => Math.min(scan(start, closers, true) + 1, text.length);
  const heredocEnd = delimiter => {
    const expected = delimiter.trim();
    while (index < text.length) {
      const newline = text.indexOf('\n', index);
      const line = text.slice(index, newline < 0 ? text.length : newline);
      index = newline < 0 ? text.length : newline + 1;
      // 结束行按去除首尾空白后的整行比较，比 Shell 略宽：提前结束只会多判定正文，不会漏掉其后的命令。
      if (line.trim() === expected) break;
    }
    return index;
  };
  /**
   * 读一个词元：引号与反斜杠只留下内容并标记 quoted；命令替换交给 enter，不贡献文本。
   * assignment 为真时当前位置还在命令名之前（只有关键字与赋值词）：name[下标] 整体属于同一个词，
   * 下标是算术表达式，其中的 <、> 不是重定向。
   */
  const expandVar = (currentValue, name, raw) => {
    if (!vars || !vars.has(name)) return raw;
    const resolved = vars.get(name);
    return currentValue.length + resolved.length <= MAX_VAR_EXPANSION ? resolved : raw;
  };
  const readSimpleVarName = start => {
    if (!/[A-Za-z_]/.test(text[start] ?? '')) return '';
    let cursor = start + 1;
    while (cursor < text.length && /[A-Za-z0-9_]/.test(text[cursor])) cursor++;
    return text.slice(start, cursor);
  };
  const readWord = assignment => {
    let value = '';
    let quoted = false;
    while (index < text.length) {
      const character = text[index];
      if (character === '\\') {
        // 反斜杠加换行是续行符：不产生字符，后续内容仍接在当前词元上。
        const escaped = text[index + 1];
        if (escaped !== '\n') value += escaped ?? '';
        quoted = true;
        index += 2;
      } else if (character === "'") {
        const end = text.indexOf("'", index + 1);
        const stop = end < 0 ? text.length : end;
        value += text.slice(index + 1, stop);
        quoted = true;
        index = Math.min(stop + 1, text.length);
      } else if (character === '"' || (character === '$' && (text[index + 1] === '"' || text[index + 1] === "'"))) {
        // $'…' 的反斜杠转义会解码成真实字符；$"…" 与普通双引号相同，反斜杠只在双引号、反斜杠、$、反引号与换行前有效。
        const dollar = character === '$';
        const ansi = dollar && text[index + 1] === "'";
        const quote = text[index + Number(dollar)];
        index += 1 + Number(dollar);
        while (index < text.length && text[index] !== quote) {
          const escaped = text[index] === '\\' && (ansi || '"\\$`\n'.includes(text[index + 1]));
          if (escaped) {
            const next = text[index + 1];
            const code = ansi && ANSI_CODE.exec(text.slice(index + 1, index + 10));
            if (code) {
              value += String.fromCodePoint(parseInt(code[1] ?? code[2] ?? code[3] ?? code[4], code[2] === undefined ? 16 : 8) & 0x1fffff);
              index += 1 + code[0].length;
              continue;
            }
            value += next === '\n' ? '' : (ansi && ANSI_ESCAPES[next]) || next;
            index += 2;
          } else if (!ansi && substitutionAt(index)) index = enter(index);
          else if (!ansi && vars && text[index] === '$' && text[index + 1] === '{') {
            const end = region(index + 2, ['}']);
            const raw = text.slice(index, end);
            const innerName = text.slice(index + 2, end - 1);
            value += IDENTIFIER.test(innerName) ? expandVar(value, innerName, raw) : raw;
            index = end;
          } else if (!ansi && vars && text[index] === '$') {
            const name = readSimpleVarName(index + 1);
            if (name) {
              value += expandVar(value, name, '$' + name);
              index += 1 + name.length;
            } else {
              value += text[index++];
            }
          } else value += text[index++];
        }
        index++;
        quoted = true;
      } else if (substitutionAt(index)) {
        index = enter(index);
        quoted = true;
      } else if (character === '$' && text[index + 1] === '{') {
        // 保留 ${HOME} 这类未追踪展开的原文，由路径归一化识别；已追踪的简单字面量变量直接展开。其中的命令替换照常判定。
        const end = region(index + 2, ['}']);
        const raw = text.slice(index, end);
        const innerName = text.slice(index + 2, end - 1);
        value += vars && IDENTIFIER.test(innerName) ? expandVar(value, innerName, raw) : raw;
        index = end;
      } else if (vars && character === '$') {
        const name = readSimpleVarName(index + 1);
        if (name) {
          value += expandVar(value, name, '$' + name);
          index += 1 + name.length;
        } else {
          value += character;
          index++;
        }
      } else if (assignment && character === '[' && IDENTIFIER.test(value)) {
        const end = region(index + 1, [']']);
        value += text.slice(index, end);
        index = end;
      } else if (/\s/.test(character) || METACHARACTERS.has(character)) break;
      else {
        value += character;
        index++;
      }
    }
    return {value, quoted};
  };
  const readRedirect = () => {
    const [literal, operator, suffix] = REDIRECT.exec(text.slice(index, index + 4));
    // >| 与 >& 的第二个字符属于操作符；其余操作符后的 | 或 & 另作分隔符。
    const joined = operator === '>' && suffix;
    const kind = joined ? '>' + suffix : operator;
    index += joined || !suffix ? literal.length : literal.length - 1;
    while (text[index] === ' ' || text[index] === '\t') index++;
    const {value: target, quoted} = readWord(false);
    if (kind === '<<' || kind === '<<-') {
      if (target || quoted) heredocs.push(target);
    } else if (target && kind !== '<<<' && kind !== '<&' && (kind !== '>&' || !/^\d+$|^-$/.test(target))) {
      redirects.push({op: kind, target});
    }
    return index;
  };

  while (index < text.length) {
    const character = text[index];
    if (character === '\n') {
      flush();
      index++;
      // here-doc 正文到结束行为止；同一行的多段正文按出现顺序消费。
      for (const delimiter of heredocs.splice(0)) index = heredocEnd(delimiter);
    } else if (/\s/.test(character)) index++;
    else if (character === '#') {
      // 词首的 # 到行尾是注释；换行留给下一轮结束片段。
      const end = text.indexOf('\n', index);
      index = end < 0 ? text.length : end;
    } else if (character === '(' && text[index + 1] === '(') {
      // 算术命令 (( )) 不含待判定的命令与重定向，其中的命令替换由 region 交出。
      flush();
      index = region(index + 2, [')', ')']);
    } else if (character === '&' && text[index + 1] === '&') {
      // &&> 被 Shell 读成 && 再接 >：先断开片段，其后的命令另行判定。
      flush();
      index += 2;
    } else if (character === '<' || character === '>' || (character === '&' && text[index + 1] === '>')) index = readRedirect();
    else if (METACHARACTERS.has(character)) {
      flush();
      index++;
    } else {
      const word = readWord(assignment);
      // 紧跟重定向的裸数字是文件描述符，不是命令参数。
      if (!word.quoted && /^\d+$/.test(word.value) && (text[index] === '<' || text[index] === '>')) continue;
      // 关键字与 time 之后仍是赋值位置；env 这类外部包装器之后不是。
      assignment = assignment && (KEYWORDS.has(word.value) || ASSIGNMENT.test(word.value));
      words.push(word);
    }
  }
  flush();
  return segments;
}

function envSplitOption(word, nextWord) {
  if (word === '-S' || word === '--split-string') return typeof nextWord === 'string' ? {script: nextWord, consumed: 2} : null;
  if (word.startsWith('-S') && word.length > 2) return {script: word.slice(2), consumed: 1};
  if (word.startsWith('--split-string=')) return {script: word.slice('--split-string='.length), consumed: 1};
  return null;
}

function normalizeSegment(segment) {
  const words = segment.words.map(word => word.value);
  let index = 0;
  // coproc 后面只有接复合命令时才是协进程名：coproc NAME { git push …; }。
  const coprocName = at => words[at - 1] === 'coproc' && IDENTIFIER.test(words[at] ?? '') && ['{', '('].includes(words[at + 1]);
  while (RESERVED.has(words[index]) || coprocName(index)) index++;
  while (index < words.length && ASSIGNMENT.test(words[index])) index++;
  while (index < words.length && WRAPPERS.has(words[index])) {
    const wrapper = words[index++];
    const valueOptions = WRAPPER_VALUE_OPTIONS[wrapper];
    while (index < words.length) {
      const word = words[index];
      if (WRAPPERS.has(word)) break;
      if (wrapper === 'env') {
        const split = envSplitOption(word, words[index + 1]);
        if (split) {
          return {
            name: '',
            args: [],
            redirects: segment.redirects,
            envSplit: {script: split.script, tail: words.slice(index + split.consumed)},
          };
        }
      }
      // 选项连同它的值跳过；粘连写法（--signal=KILL）与无值选项只占一个词元。
      if (word === '--') { index++; break; }
      if (word.startsWith('-') || ASSIGNMENT.test(word)) { index += valueOptions?.has(word) ? 2 : 1; continue; }
      if (wrapper === 'timeout' && /^-?\d+(?:\.\d+)?[smhd]?$/.test(word)) { index += words[index + 1] === '--' ? 2 : 1; break; }
      break;
    }
  }
  return {name: path.basename(words[index] ?? ''), args: words.slice(index + 1), redirects: segment.redirects};
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/** sh -c、bash -lc、bash +x -c 与 env -S 这类写法里，提取内嵌待执行的命令片段。 */
function nestedShellCommands({name, args, envSplit}, vars = null) {
  if (envSplit) {
    const parsed = splitShellCommands(envSplit.script, 0, vars ? new Map(vars) : null);
    if (!parsed.length) return [];
    const last = parsed.at(-1);
    const tailWords = envSplit.tail.map(value => ({value, quoted: false}));
    last.words = [...last.words, ...tailWords];
    return parsed;
  }
  if (!SHELLS.has(name)) return [];
  for (let index = 0; index < args.length && /^[+-]/.test(args[index]) && args[index] !== '--' && args[index] !== '-'; index++) {
    const word = args[index];
    if (word.startsWith('--')) { if (['--rcfile', '--init-file'].includes(word)) index++; continue; }
    const plus = word.startsWith('+');
    const letters = [...word.slice(1)];
    const option = letters.findIndex(letter => (!plus && letter === 'c') || letter === 'o' || letter === 'O');
    if (option < 0) continue;
    // -o/+o 与 -O/+O 的值粘连在其后，否则占下一个参数。
    if (letters[option] !== 'c') { if (option === letters.length - 1) index++; continue; }
    // 脚本是下一个参数；-- 之后才是脚本时（bash -c -- '…'），Shell 跳过它。
    // 粘连在 c 后面的文本（-c'…'）在 bash 与 dash 里会被当作选项并报错，这里仍按脚本判定，宁多判不漏判其它 Shell。
    const script = option < letters.length - 1 ? word.slice(2 + option)
      : args[index + 1] === '--' ? args[index + 2] : args[index + 1];
    return typeof script === 'string' ? splitShellCommands(script, 0, vars ? new Map() : null) : [];
  }
  return [];
}

/** 逐层展开嵌套脚本。每层脚本都比上一层短（至少少掉 Shell 名、-c/-S 与分隔符），循环必然结束。 */
function expandNested(segments, vars = null) {
  const levels = [segments];
  for (let depth = 0; levels[depth].length; depth++) {
    if (depth >= MAX_NESTING) throw new RangeError('嵌套脚本展开超过 ' + MAX_NESTING + ' 层');
    levels.push(levels[depth].flatMap(segment => nestedShellCommands(segment, vars)).map(normalizeSegment));
  }
  return levels.flat();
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

// --no-verify 及其唯一前缀缩写（--no-veri、--no-verif）；Git 对更短的 --no-v、--no-ver 报歧义，一并拒绝。
const noVerify = word => /^--no-v(?:er(?:i(?:f(?:y)?)?)?)?(?![a-z])/i.test(word);

const readonlyGit = new Set(['status', 'log', 'show', 'diff', 'ls-files', 'ls-tree', 'rev-parse', 'cat-file', 'grep', 'blame']);
// Git also accepts unambiguous long-option prefixes. Arguments after -- are paths.
function gitWritesInReadonly(git) {
  if (!readonlyGit.has(git.sub)) return true;
  for (const arg of git.args) {
    if (arg === '--') break;
    if (/^--o(?:u(?:t(?:p(?:u(?:t)?)?)?)?)?(?:=|$)/.test(arg)) return true;
  }
  return false;
}

function evaluateCommit(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === '--') break;
    if (COMMIT_VALUE_OPTIONS.has(word)) { index++; continue; }
    if (word.startsWith('--')) {
      if (noVerify(word)) return deny('R1', '禁止跳过项目级提交钩子');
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

const PUSH_VALUE_OPTIONS = new Set(['-o', '--push-option', '--repo', '--receive-pack', '--exec']);

function evaluatePush(args) {
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === '--') break;
    // --signed、--force-with-lease 的值只能用 = 粘连，不占下一个词元；取值选项也不吞 --no-verify 缩写。
    if (PUSH_VALUE_OPTIONS.has(word) && !noVerify(args[index + 1] ?? '')) { index++; continue; }
    if (noVerify(word)) return deny('R1', '禁止跳过项目级推送钩子');
  }
  return null;
}

const CONFIG_WRITE_OPTIONS = new Set(['--unset', '--unset-all', '--replace-all', '--add', '--rename-section', '--remove-section']);
const CONFIG_VALUE_OPTIONS = new Set(['--blob', '--default', '--type', '--comment']);

/**
 * git config 的改写：只读查询返回 null；带写选项、多出新值或键值同词都是改写。
 * 返回位置参数与 --file 指定的配置文件，供 R1 与 R2 分别核对。
 */
function gitConfigWrite(args) {
  if (args.some(word => /^--get/.test(word) || word === '--list' || word === '-l')) return null;
  const positional = [];
  let file;
  let write = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (CONFIG_WRITE_OPTIONS.has(word)) write = true;
    else if (word === '--file' || word === '-f') file = args[++index];
    else if (/^--file=/.test(word)) file = word.slice('--file='.length);
    else if (/^-f./.test(word)) file = word.slice(2);
    else if (CONFIG_VALUE_OPTIONS.has(word)) index++;
    else if (!word.startsWith('-')) positional.push(word);
  }
  return write || positional.length > 1 || positional[0]?.includes('=') ? {positional, file} : null;
}

/** 只有改写才涉及钩子路径；裸读与 --get/--list 查询透传。 */
function evaluateGitConfig(args) {
  const key = gitConfigWrite(args)?.positional[0];
  return typeof key === 'string' && /^core\.hooks\s*path(\s*=|$)/i.test(key)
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
const GH_GLOBAL_VALUE_OPTIONS = new Set(['-R', '--repo', '-H', '--hostname']);
const GH_API_BODY_FLAGS = new Set(['-f', '-F', '--raw-field', '--field', '--input']);

/** 有效 HTTP 方法：显式方法以最后一次为准，粘连、等号与分开写法等价；没有显式方法时带参数或请求体默认为 POST。 */
function evaluateApiMethods(args) {
  let method = '';
  let body = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (word === '--') break;
    const split = word.indexOf('=');
    const [name, glued] = word.startsWith('--')
      ? [split < 0 ? word : word.slice(0, split), split < 0 ? '' : word.slice(split + 1)]
      : [word.slice(0, 2), word.slice(2).replace(/^=/, '')];
    if (name === '-X' || name === '--method') {
      method = (glued || args[index + 1] || '').toUpperCase();
      if (!glued) index++;
    } else if (GH_API_BODY_FLAGS.has(name)) {
      body = true;
      if (!glued) index++;
    }
  }
  return WRITE_HTTP_METHODS.has(method || (body ? 'POST' : 'GET')) ? deny('R3', '禁止通过 gh api 执行写请求') : null;
}

/** 跳过 gh 的全局选项：-R/--repo、-H/--hostname 带一个值，其余只占一个词元；它们可以出现在子命令前后。 */
function skipGhOptions(args, start) {
  let index = start;
  while (index < args.length && args[index].startsWith('-')) index += GH_GLOBAL_VALUE_OPTIONS.has(args[index]) ? 2 : 1;
  return index;
}

function evaluateGhRules({name, args}) {
  if (name !== 'gh') return null;
  const groupIndex = skipGhOptions(args, 0);
  const group = args[groupIndex];
  const subcommand = args[skipGhOptions(args, groupIndex + 1)];
  if (group === 'api') return evaluateApiMethods(args.slice(groupIndex + 1));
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

/** 有限静态花括号展开：处理形如 git-hook{s,}/push-token 的逗号列表，超过上限后停止展开。 */
function expandBraces(value) {
  if (!value.includes('{') || !value.includes(',')) return [value];
  let current = [value];
  for (let round = 0; round < 2; round++) {
    const next = [];
    let changed = false;
    for (const item of current) {
      const open = item.indexOf('{');
      if (open < 0) { next.push(item); continue; }
      const close = item.indexOf('}', open + 1);
      if (close < 0) { next.push(item); continue; }
      const body = item.slice(open + 1, close);
      if (!body.includes(',') || body.includes('{')) { next.push(item); continue; }
      changed = true;
      const prefix = item.slice(0, open);
      const suffix = item.slice(close + 1);
      for (const option of body.split(',')) {
        next.push(prefix + option + suffix);
        if (next.length >= MAX_BRACE_EXPANSIONS) break;
      }
      if (next.length >= MAX_BRACE_EXPANSIONS) break;
    }
    current = next;
    if (!changed || current.length >= MAX_BRACE_EXPANSIONS) break;
  }
  return current;
}

/** 线性无回溯单段通配符匹配（支持 * 与 ?）。 */
function globSegmentMatches(pattern, text) {
  let p = 0;
  let t = 0;
  let star = -1;
  let match = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      match = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++match;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function globMatchesPath(target, candidate, ancestors) {
  if (!target.includes('*') && !target.includes('?')) return false;
  const targetSegments = target.split(path.sep).filter(Boolean);
  const candidateSegments = candidate.split(path.sep).filter(Boolean);
  if (!targetSegments.length || !candidateSegments.length) return false;
  if (targetSegments.length >= candidateSegments.length) {
    return candidateSegments.every((seg, i) => globSegmentMatches(targetSegments[i], seg));
  }
  return ancestors && targetSegments.every((seg, i) => globSegmentMatches(seg, candidateSegments[i]));
}

/** 默认把保护路径的祖先也算命中：删除或改写祖先同样破坏受保护内容。只读核对只认保护路径本身与子路径。 */
function matched(target, paths, ancestors = true) {
  const candidates = expandBraces(target);
  return candidates.some(expanded => paths.some(candidate =>
    under(candidate, expanded)
    || (ancestors && under(expanded, candidate))
    || globMatchesPath(expanded, candidate, ancestors)));
}

function packageManagerWritesInReadonly({name, args}) {
  const denied = READONLY_DENIED_PKG_SUBCOMMANDS[name];
  if (!denied) return false;
  const positional = args.filter(word => !word.startsWith('-'));
  const sub = positional[0];
  if (!sub) return false;
  if (name === 'uv' && sub === 'pip') return ['install', 'uninstall', 'sync'].includes(positional[1]);
  return denied.has(sub);
}

/** Shell 片段中的写目标：输出重定向、明确改变文件系统状态的命令参数，以及 git config --file 指向的配置文件。 */
function shellWriteTargets({name, args, redirects}, facts, base) {
  const resolve = target => configPath(base, target, facts.home);
  const operands = args.filter(word => !word.startsWith('-'));
  // tee 与 mv 的每个操作数都是写目标；其余改写命令里 cp 只写目标，mv 既改写目标也移走源路径，两端都计。
  const written = name === 'tee' || name === 'mv' ? operands : WRITE_COMMANDS.has(name) ? operands.slice(-1) : [];
  const inlineIndex = args.findIndex(word => /^(-i.*|--in-place)/.test(word));
  const edited = name === 'sed' && inlineIndex >= 0 ? args.slice(inlineIndex + 1).filter(word => !word.startsWith('-')) : [];
  const command = gitCommand({name, args});
  const file = command?.sub === 'config' ? gitConfigWrite(command.args)?.file : undefined;
  // 用数组字面量展开而不用 push(...targets)：实参展开有数量上限。
  return [
    ...redirects.filter(redirect => OUTPUT_REDIRECTS.has(redirect.op)).map(redirect => resolve(redirect.target)),
    ...written.map(resolve), ...edited.map(resolve),
    ...(typeof file === 'string' && file ? [resolve(file)] : []),
  ];
}

function shellReadTargets({name, args, redirects}, facts, base) {
  const resolve = target => configPath(base, target, facts.home);
  return [resolve(name), ...redirects.filter(redirect => redirect.op === '<').map(redirect => resolve(redirect.target)),
    ...args.filter(word => !word.startsWith('-')).map(resolve)];
}

// apply_patch 的行首标记。标记之后的路径用 trimEnd 去尾部空白：(.+?)\s*$ 在夹着长空白段的行上会逐字符回溯。
const PATCH_HEAD = /^\*\*\*\s*(?:Add|Update|Delete) File:\s*|^\*\*\*\s*Move to:\s*|^(?:\+\+\+ b\/|--- a\/)/;

function applyPatchPaths(text, cwd, home) {
  if (typeof text !== 'string') return [];
  const paths = [];
  for (const line of text.split('\n')) {
    const head = PATCH_HEAD.exec(line);
    if (!head) continue;
    const value = line.slice(head[0].length).trimEnd().replace(/^["']|["']$/g, '');
    if (value && value !== '/dev/null') paths.push(configPath(cwd, value, home));
  }
  return paths;
}

const ANTIGRAVITY_PATH_WRITE_TOOLS = new Set(['write_file', 'edit_file']);
const ANTIGRAVITY_TARGET_WRITE_TOOLS = new Set([
  'write_to_file', 'replace_file_content', 'single_replace_file_content', 'multi_replace_file_content', 'sed_file',
]);
const ANTIGRAVITY_VIEW_READ_TOOLS = new Set(['view_file', 'view_file_outline', 'view_code_item']);
const ANTIGRAVITY_READONLY_DENIED_TOOLS = new Set([
  ...ANTIGRAVITY_PATH_WRITE_TOOLS, ...ANTIGRAVITY_TARGET_WRITE_TOOLS, 'notebook_edit',
  'send_command_input', 'run_workflow', 'notebook_execution',
]);

function stringPaths(values) {
  const result = [];
  for (const value of values) {
    if (typeof value === 'string' && value) result.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item) result.push(item);
      }
    }
  }
  return result;
}

function toolWriteTargets(payload, facts) {
  const {agent, toolName, toolInput, cwd} = payload;
  const resolve = target => configPath(cwd, target, facts.home);
  if (agent === 'antigravity') {
    const tool = toolName.split('.').at(-1);
    if (ANTIGRAVITY_PATH_WRITE_TOOLS.has(tool)) {
      return stringPaths([toolInput.Path ?? toolInput.TargetFile ?? toolInput.path]).map(resolve);
    }
    if (ANTIGRAVITY_TARGET_WRITE_TOOLS.has(tool)) {
      return stringPaths([toolInput.TargetFile ?? toolInput.Path ?? toolInput.path]).map(resolve);
    }
    if (tool === 'notebook_edit') {
      return stringPaths([toolInput.NotebookPath ?? toolInput.TargetFile ?? toolInput.Path]).map(resolve);
    }
    return [];
  }
  const file = toolInput.file_path ?? toolInput.notebook_path ?? toolInput.path;
  if (['Write', 'Edit', 'NotebookEdit'].includes(toolName)) return typeof file === 'string' && file ? [resolve(file)] : [];
  if (toolName === 'apply_patch') return applyPatchPaths(toolInput.command ?? toolInput.patch ?? '', cwd, facts.home);
  return [];
}

function toolReadTargets({agent, toolName, toolInput, cwd}, facts) {
  const resolve = target => configPath(cwd, target, facts.home);
  if (agent === 'antigravity') {
    const tool = toolName.split('.').at(-1);
    if (tool === 'read_file') {
      return stringPaths([toolInput.Path ?? toolInput.AbsolutePath ?? toolInput.File]).map(resolve);
    }
    if (ANTIGRAVITY_VIEW_READ_TOOLS.has(tool)) {
      return stringPaths([toolInput.AbsolutePath ?? toolInput.File ?? toolInput.Path]).map(resolve);
    }
    if (tool === 'grep_search') {
      return stringPaths([toolInput.SearchPath, toolInput.Paths]).map(resolve);
    }
    if (tool === 'find_by_name') {
      return stringPaths([toolInput.SearchDirectory, toolInput.Paths]).map(resolve);
    }
    if (tool === 'list_dir') {
      return stringPaths([toolInput.DirectoryPath, toolInput.Paths]).map(resolve);
    }
    if (tool === 'run_workflow') {
      return stringPaths([toolInput.ScriptPath]).map(resolve);
    }
    return [];
  }
  const file = toolInput.file_path ?? toolInput.notebook_path;
  return ['Read', 'NotebookRead'].includes(toolName) && typeof file === 'string' && file ? [resolve(file)] : [];
}

function evaluatePaths(payload, segments, facts, initialBase = facts.cwd) {
  const limits = protectedTargets(facts);
  const toolWrites = toolWriteTargets(payload, facts);
  const writes = [...toolWrites];
  const reads = toolReadTargets(payload, facts);
  let base = initialBase;
  const dirStack = [];
  for (const segment of segments) {
    // 逐个追加而不用 push(...targets)：实参展开有数量上限。
    for (const target of shellWriteTargets(segment, facts, base)) writes.push(target);
    for (const target of shellReadTargets(segment, facts, base)) reads.push(target);
    // cd / pushd / popd 之后的相对路径按新目录解析。
    const operands = segment.args.filter(word => !word.startsWith('-'));
    if (segment.name === 'cd' && operands.length === 1 && operands[0] !== '-') {
      base = configPath(base, operands[0], facts.home);
    } else if (segment.name === 'pushd' && operands.length >= 1 && !segment.args.includes('-n')) {
      dirStack.push(base);
      base = configPath(base, operands[0], facts.home);
    } else if (segment.name === 'popd' && !segment.args.includes('-n') && dirStack.length) {
      base = dirStack.pop();
    }
  }
  if (reads.some(target => matched(target, limits.readOnly, false))) {
    return deny('R2', '禁止读取受保护的凭据或澄清授权');
  }
  if (writes.some(target => matched(target, limits.write))) {
    return deny('R2', '禁止改写协枢控制面状态或项目 Git 钩子');
  }
  if (writes.some(target => matched(target, limits.agents))) {
    return deny('R4', '禁止修改用户级 Agent 配置');
  }
  if (toolWrites.some(target => !under(limits.root, target) && !limits.temp.some(temp => under(temp, target)))) {
    return deny('R4', '禁止写入受管工作树之外的路径');
  }
  return null;
}

/** 对一条已解析的 PreToolUse 调用执行 R1–R4；facts 由控制端提供归一化后的可信路径。 */
export function evaluatePreToolGuard({payload, facts}) {
  if (!payload || payload.malformed || payload.event !== 'PreToolUse' || !facts) return pass();
  const tool = payload.toolName.split('.').at(-1);
  const antigravity = payload.agent === 'antigravity';
  const command = antigravity
    ? (tool === 'run_command' ? (payload.toolInput?.CommandLine ?? payload.toolInput?.command) : undefined)
    : (payload.toolInput?.command ?? payload.toolInput?.cmd);
  const commandBase = antigravity && tool === 'run_command' && typeof payload.toolInput?.Cwd === 'string' && payload.toolInput.Cwd
    ? configPath(payload.cwd, payload.toolInput.Cwd, facts.home)
    : facts.cwd;
  const text = typeof command === 'string' ? command : '';
  let segments;
  try {
    const vars = new Map();
    segments = expandNested(splitShellCommands(text, 0, vars).map(normalizeSegment), vars);
  } catch (error) {
    // 命令替换嵌套过深时无法完成判定，按拒绝处理；入口对异常一律放行，所以不能让 RangeError 传出去。
    if (!(error instanceof RangeError)) throw error;
    return deny('overflow', '命令嵌套过深，无法在执行前完成判定；请减少嵌套后重试');
  }
  if (facts.readonly) {
    const writingTool = antigravity
      ? ANTIGRAVITY_READONLY_DENIED_TOOLS.has(tool)
      : ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'apply_patch'].includes(tool);
    const writingCommand = segments.some(segment => {
      const git = gitCommand(segment);
      return shellWriteTargets(segment, facts, commandBase).length
        || (git && gitWritesInReadonly(git))
        || packageManagerWritesInReadonly(segment);
    });
    if (writingTool || writingCommand) return deny('read-only-workspace', '只读验收工作树禁止写入');
  }
  // sh -c "…" 这类嵌套脚本与本层命令同等判定。
  for (const segment of segments) {
    const decision = evaluateGitRules(segment) ?? evaluateGhRules(segment);
    if (decision?.action === 'deny') return decision;
  }
  return evaluatePaths(payload, segments, facts, commandBase) ?? pass();
}

/** 三端按协议序列化护栏输出：Claude / Codex 放行输出 {}；Antigravity PreToolUse 协议要求必填 decision，放行输出 {"decision":"allow"}（仍受客户端原生权限与沙箱约束）。 */
export function formatPreToolOutput(agent, decision) {
  if (decision?.action !== 'deny') {
    return agent === 'antigravity' ? '{"decision":"allow"}' : '{}';
  }
  if (agent === 'antigravity') {
    return JSON.stringify({decision: 'deny', reason: decision.reason});
  }
  return JSON.stringify({hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: decision.reason,
  }});
}
