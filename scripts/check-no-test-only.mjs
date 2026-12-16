#!/usr/bin/env node
/**
 * 零外部依赖测试卫生检查：禁止测试文件遗留 .only（test.only / it.only / describe.only / { only: true }）。
 * 跳过注释、字符串、正则字面量与模板字符串纯文本段（同时递归扫描模板插值 ${...}），避免夹具源码误报。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CODE_EXT_RE = /\.(?:[cm]?js|[cm]?ts)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'instanceof', 'typeof', 'void', 'delete',
  'new', 'await', 'yield', 'else', 'do', 'of',
]);

/**
 * 将 JS/TS 源码中的注释、字符串字面量、正则字面量与模板纯文本段替换为空格（保留所有换行符以精确保持行列号）。
 * 同时返回在扫描过程中识别到的受禁方括号访问（如 test['only'] / it["only"]）。
 */
function stripNonCodeAndFindBracketOnly(source) {
  const len = source.length;
  const out = [];
  const bracketHits = [];
  // Track nested template `${ ... }` expression brace depths.
  const templateBraceStack = [];
  let i = 0;
  let prevTokenKind = 'start'; // 'start' | 'op' | 'keyword' | 'value' | 'close'

  const pushSpaces = (start, end) => {
    for (let k = start; k < end; k += 1) {
      out.push(source[k] === '\n' ? '\n' : ' ');
    }
  };

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    // Line comment
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      pushSpaces(start, i);
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      pushSpaces(start, i);
      continue;
    }

    // Single or double quoted string
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      let literal = '';
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\' && i + 1 < len) {
          literal += source[i + 1];
          i += 2;
          continue;
        }
        if (source[i] === '\n') break;
        literal += source[i];
        i += 1;
      }
      if (i < len && source[i] === quote) i += 1;
      if (literal === 'only') {
        // Check whether immediately preceded by `test[` / `it[` / `describe[` / `suite[` / `context[`
        const before = out.join('');
        if (/\b(?:test|it|describe|suite|context)\s*\[\s*$/.test(before)) {
          bracketHits.push(start);
        }
      }
      pushSpaces(start, i);
      prevTokenKind = 'value';
      continue;
    }

    // Template literal
    if (ch === '`') {
      const start = i;
      i += 1;
      while (i < len) {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '$' && source[i + 1] === '{') {
          pushSpaces(start, i);
          out.push(' ', ' ');
          i += 2;
          templateBraceStack.push(1);
          prevTokenKind = 'op';
          break;
        }
        if (source[i] === '`') {
          i += 1;
          pushSpaces(start, i);
          prevTokenKind = 'value';
          break;
        }
        i += 1;
      }
      if (i >= len && templateBraceStack.length === 0) {
        pushSpaces(start, len);
      }
      continue;
    }

    // Closing brace that may resume an outer template literal
    if (ch === '}' && templateBraceStack.length > 0) {
      const top = templateBraceStack.length - 1;
      templateBraceStack[top] -= 1;
      if (templateBraceStack[top] === 0) {
        templateBraceStack.pop();
        out.push(' ');
        i += 1;
        const start = i;
        while (i < len) {
          if (source[i] === '\\' && i + 1 < len) {
            i += 2;
            continue;
          }
          if (source[i] === '$' && source[i + 1] === '{') {
            pushSpaces(start, i);
            out.push(' ', ' ');
            i += 2;
            templateBraceStack.push(1);
            prevTokenKind = 'op';
              break;
          }
          if (source[i] === '`') {
            i += 1;
            pushSpaces(start, i);
            prevTokenKind = 'value';
              break;
          }
          i += 1;
        }
        if (i >= len && templateBraceStack.length === 0) {
          pushSpaces(start, len);
        }
        continue;
      }
      out.push(ch);
      i += 1;
      prevTokenKind = 'close';
      continue;
    }

    if (ch === '{' && templateBraceStack.length > 0) {
      templateBraceStack[templateBraceStack.length - 1] += 1;
      out.push(ch);
      i += 1;
      prevTokenKind = 'op';
      continue;
    }

    // Regex literal heuristic: `/` after start, operator, or regex-introducing keyword
    if (ch === '/' && (prevTokenKind === 'start' || prevTokenKind === 'op' || prevTokenKind === 'keyword')) {
      const start = i;
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < len && source[i] !== '\n') {
        if (source[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (source[i] === '[') inClass = true;
        else if (source[i] === ']') inClass = false;
        else if (source[i] === '/' && !inClass) {
          i += 1;
          while (i < len && /[a-z]/i.test(source[i])) i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (closed) {
        pushSpaces(start, i);
        prevTokenKind = 'value';
        continue;
      }
      // Fallback: not a valid regex literal
      i = start;
    }

    // Identifiers
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$]/.test(source[i])) i += 1;
      const ident = source.slice(start, i);
      out.push(ident);
      prevTokenKind = REGEX_PREV_KEYWORDS.has(ident) ? 'keyword' : 'value';
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9a-fA-FxXoObBn._]/.test(source[i])) i += 1;
      out.push(source.slice(start, i));
      prevTokenKind = 'value';
      continue;
    }

    out.push(ch);
    i += 1;
    if (!/\s/.test(ch)) {
      if (ch === ')' || ch === ']' || ch === '}') {
        prevTokenKind = 'close';
      } else {
        prevTokenKind = 'op';
      }
    }
  }

  return { stripped: out.join(''), bracketHits };
}

function offsetToLineCol(source, offset) {
  const before = source.slice(0, offset);
  const lines = before.split('\n');
  const line = lines.length;
  const column = lines[lines.length - 1].length + 1;
  const lineText = source.split('\n')[line - 1] ?? '';
  return { line, column, snippet: lineText.trim() };
}

const MEMBER_ONLY_RE = /\b(?:test|it|describe|suite|context)\s*\.\s*only\b/g;
const OPTION_ONLY_RE = /\bonly\s*:\s*(?:true|!0)\b/g;

export function scanSourceForTestOnly(source, file = '<inline>') {
  if (typeof source !== 'string' || !source.length) return [];
  const { stripped, bracketHits } = stripNonCodeAndFindBracketOnly(source);
  const violations = [];
  const seenOffsets = new Set();

  const pushHit = (offset, kind) => {
    if (seenOffsets.has(offset)) return;
    seenOffsets.add(offset);
    const { line, column, snippet } = offsetToLineCol(source, offset);
    violations.push({
      file,
      line,
      column,
      kind,
      snippet,
      message: `${file}:${line}:${column} [no-test-only] 检测到遗留独占测试标记 (${kind}): ${snippet}`,
    });
  };

  for (const match of stripped.matchAll(MEMBER_ONLY_RE)) {
    pushHit(match.index, 'member-only');
  }
  for (const offset of bracketHits) {
    pushHit(offset, 'bracket-only');
  }
  for (const match of stripped.matchAll(OPTION_ONLY_RE)) {
    pushHit(match.index, 'option-only');
  }

  violations.sort((a, b) => a.line - b.line || a.column - b.column);
  return violations;
}

function collectFiles(rootDir, targets) {
  const files = [];
  const walk = (absPath) => {
    let stat;
    try {
      stat = statSync(absPath);
    } catch {
      return;
    }
    if (stat.isFile()) {
      if (CODE_EXT_RE.test(absPath)) files.push(absPath);
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(absPath, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(absPath, entry.name));
    }
  };
  for (const target of targets) {
    walk(path.resolve(rootDir, target));
  }
  return [...new Set(files)].sort();
}

export function checkNoTestOnly({ rootDir = process.cwd(), targets = ['test'] } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const files = collectFiles(resolvedRoot, targets);
  const violations = [];
  for (const absFile of files) {
    const rel = path.relative(resolvedRoot, absFile).split(path.sep).join('/');
    const source = readFileSync(absFile, 'utf8');
    violations.push(...scanSourceForTestOnly(source, rel));
  }
  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    violations,
  };
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const positional = args.filter(a => a !== '--json');
  const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
  const rootDir = positional.length > 0 ? process.cwd() : defaultRoot;
  const targets = positional.length > 0 ? positional : ['test'];
  const result = checkNoTestOnly({ rootDir, targets });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`测试独占标记检查通过（已扫描 ${result.checkedFiles} 个测试文件，0 处遗留 .only / { only: true }）。`);
  } else {
    for (const item of result.violations) {
      console.error(item.message);
    }
    console.error(`测试独占标记检查失败：共发现 ${result.violations.length} 处遗留标记。`);
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
