#!/usr/bin/env node
/**
 * 静态 JS / TS 语法解析与 workspace exports 契约检查：
 * 1. 使用 TypeScript 解析器校验全部 JS/MJS/CJS/TS 源码零语法错误；
 * 2. 校验所有 workspace package.json#exports 声明目标文件真实存在。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SOURCE_ROOTS = ['src', 'bin', 'scripts', 'packages', 'test'];
const SKIP_DIRS = new Set(['.git', 'node_modules']);
const EXT_TO_SCRIPT_KIND = Object.freeze({
  '.js': ts.ScriptKind.JS,
  '.mjs': ts.ScriptKind.JS,
  '.cjs': ts.ScriptKind.JS,
  '.ts': ts.ScriptKind.TS,
  '.mts': ts.ScriptKind.TS,
  '.cts': ts.ScriptKind.TS,
});

function walkSourceFiles(rootDir, roots) {
  const files = [];
  const walk = (absPath) => {
    let stat;
    try {
      stat = statSync(absPath);
    } catch {
      return;
    }
    if (stat.isFile()) {
      const ext = path.extname(absPath).toLowerCase();
      if (Object.hasOwn(EXT_TO_SCRIPT_KIND, ext)) files.push(absPath);
      return;
    }
    if (!stat.isDirectory()) return;
    for (const entry of readdirSync(absPath, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path.join(absPath, entry.name));
    }
  };
  for (const rel of roots) {
    walk(path.join(rootDir, rel));
  }
  return [...new Set(files)].sort();
}

function collectExportTargets(value, out = []) {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectExportTargets(item, out);
  } else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectExportTargets(entry, out);
  }
  return out;
}

function expandWorkspaces(rootDir, patterns) {
  const dirs = [];
  for (const pat of patterns ?? []) {
    if (typeof pat !== 'string' || !pat.trim()) continue;
    if (pat.endsWith('/*')) {
      const parent = pat.slice(0, -2);
      const absParent = path.join(rootDir, parent);
      if (!existsSync(absParent)) continue;
      for (const entry of readdirSync(absParent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const rel = `${parent}/${entry.name}`;
        if (existsSync(path.join(rootDir, rel, 'package.json'))) dirs.push(rel);
      }
    } else if (existsSync(path.join(rootDir, pat, 'package.json'))) {
      dirs.push(pat);
    }
  }
  return [...new Set(dirs)].sort();
}

export function checkStaticJsTs({ rootDir = process.cwd(), roots = SOURCE_ROOTS } = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const violations = [];
  const files = walkSourceFiles(resolvedRoot, roots);

  for (const absFile of files) {
    const rel = path.relative(resolvedRoot, absFile).split(path.sep).join('/');
    const ext = path.extname(absFile).toLowerCase();
    const text = readFileSync(absFile, 'utf8');
    const sourceFile = ts.createSourceFile(
      rel,
      text,
      ts.ScriptTarget.Latest,
      false,
      EXT_TO_SCRIPT_KIND[ext],
    );
    const parseDiagnostics = sourceFile.parseDiagnostics ?? [];
    for (const diag of parseDiagnostics) {
      const pos = diag.start !== undefined ? sourceFile.getLineAndCharacterOfPosition(diag.start) : { line: 0, character: 0 };
      const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ');
      violations.push({
        file: rel,
        line: pos.line + 1,
        column: pos.character + 1,
        message: `${rel}:${pos.line + 1}:${pos.character + 1} [static-js-ts] ${msg}`,
      });
    }
  }

  let checkedExports = 0;
  const rootPkgPath = path.join(resolvedRoot, 'package.json');
  if (existsSync(rootPkgPath)) {
    const rootPkg = JSON.parse(readFileSync(rootPkgPath, 'utf8'));
    const workspaces = expandWorkspaces(resolvedRoot, rootPkg.workspaces);
    for (const wsRel of workspaces) {
      const pkgFile = path.join(resolvedRoot, wsRel, 'package.json');
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
      for (const target of collectExportTargets(pkg.exports)) {
        if (!target.startsWith('./') || target.includes('*')) continue;
        checkedExports += 1;
        const absTarget = path.resolve(resolvedRoot, wsRel, target);
        if (!existsSync(absTarget)) {
          violations.push({
            file: `${wsRel}/package.json`,
            message: `${wsRel}/package.json [static-js-ts] exports 目标 "${target}" 不存在`,
          });
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    checkedFiles: files.length,
    checkedExports,
    violations,
  };
}

function main() {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const positional = args.filter(a => a !== '--json');
  const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
  const rootDir = positional[0] ? path.resolve(positional[0]) : defaultRoot;
  const result = checkStaticJsTs({ rootDir });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    console.log(`静态 JS/TS 语法与导出契约检查通过（已扫描 ${result.checkedFiles} 个源码文件、核验 ${result.checkedExports} 条 workspace exports）。`);
  } else {
    for (const item of result.violations) {
      console.error(item.message);
    }
    console.error(`静态 JS/TS 检查失败：共 ${result.violations.length} 处问题。`);
  }
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
