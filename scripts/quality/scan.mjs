import { execFileSync } from 'node:child_process';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devNull } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { relativeFile } from '@xieshu-v2/quality-center/catalog';

const require = createRequire(import.meta.url);
const identifier = /^[a-zA-Z0-9][\w.-]{0,179}$/;
const packageName = /^(?:@[\w.-]+\/)?[\w.-]+(?:\/[\w.-]+)*$/;
const pluginHint = /\b(inject|provide|Service)\b|export\s+(?:async\s+)?function\s+apply\b/;
const isTest = /(?:^|\/)(?:tests?|__tests__)\/|(?:\.test|\.spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]+\.py$|_test\.py$/;

// Only the inventory may supply paths. A source import can look up an existing
// string in memory, never resolve a package or open another file on disk.
function plugins(sources) {
  const ts = require('typescript');
  const modules = new Map();
  function moduleOf(file) {
    if (!modules.has(file)) {
      const ast = ts.createSourceFile(file, sources.get(file), ts.ScriptTarget.Latest);
      const symbols = new Map(), exported = new Map();
      for (const statement of ast.statements) {
        if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
          const isExport = statement.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword);
          for (const {name, initializer} of statement.declarationList.declarations) {
            if (!ts.isIdentifier(name) || !initializer) continue;
            const value = ts.isAsExpression(initializer) ? initializer.expression : initializer;
            symbols.set(name.text, value);
            if (isExport) exported.set(name.text, value);
          }
        }
      }
      modules.set(file, {ast, symbols, exported});
    }
    return modules.get(file);
  }
  const result = [];
  for (const [file, body] of sources) {
    if (!pluginHint.test(body)) continue;
    const {ast, symbols, exported} = moduleOf(file);
    const serviceTypes = new Set();
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const spec = statement.moduleSpecifier.text;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      if (['@deepseek-ai/cordis', 'cordis'].includes(spec)) {
        for (const {name, propertyName} of bindings.elements) {
          if ((propertyName ?? name).text === 'Service') serviceTypes.add(name.text);
        }
      }
      if (!/^\.{1,2}\//.test(spec)) continue;
      const ref = path.posix.join(path.posix.dirname(file), spec);
      const target = [ref, ref.replace(/\.([cm]?)js$/, '.$1ts'), ref + '.ts', ref + '.js'].find(p => sources.has(p));
      if (!target) continue;
      for (const {name, propertyName} of bindings.elements) {
        const value = moduleOf(target).exported.get((propertyName ?? name).text);
        if (value) symbols.set(name.text, value);
      }
    }
    const provides = new Set(), consumes = new Set();
    function literal(expr) {
      const value = expr && ts.isIdentifier(expr) ? symbols.get(expr.text) : expr;
      if (value && ts.isStringLiteralLike(value) && identifier.test(value.text)) return value.text;
    }
    function inject(expr) {
      if (expr && ts.isArrayLiteralExpression(expr)) {
        for (const element of expr.elements) {
          const service = literal(element);
          if (service) consumes.add(service);
        }
      }
    }
    inject(exported.get('inject'));
    function visit(node, serviceClass = false) {
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        serviceClass = node.heritageClauses?.some(clause => clause.token === ts.SyntaxKind.ExtendsKeyword &&
          clause.types.some(base => ts.isIdentifier(base.expression) && serviceTypes.has(base.expression.text)));
      }
      if (serviceClass && ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.SuperKeyword) {
        const service = literal(node.arguments[1]);
        if (service) provides.add(service);
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const key = node.expression.name.text;
        if (key === 'inject') inject(node.arguments[0]);
        if (key === 'provide') {
          const service = literal(node.arguments[0]);
          if (service) provides.add(service);
        }
      }
      ts.forEachChild(node, child => visit(child, serviceClass));
    }
    visit(ast);
    const entry = exported.has('name') && ast.statements.some(node => ts.isFunctionDeclaration(node) &&
      node.name?.text === 'apply' && node.modifiers?.some(item => item.kind === ts.SyntaxKind.ExportKeyword));
    if (!provides.size && !consumes.size && !exported.has('inject') && !entry) continue;
    const id = literal(exported.get('name')) ?? 'module-' + file.replace(/[^\w.-]/g, '-');
    result.push({id, path: file, provides: [...provides].sort(), consumes: [...consumes].sort()});
  }
  return result;
}

function assembly(body) {
  const rows = parse(body, {maxAliasCount: 0, logLevel: 'error'});
  if (!Array.isArray(rows)) throw new Error('未知 Cordis 配置格式');
  const names = new Set();
  let incomplete = false;
  for (const {insert} of rows) {
    if (!Array.isArray(insert)) continue;
    for (const {name} of insert) {
      if (relativeFile(name) && name.length <= 180 && packageName.test(name)) names.add(name);
      else incomplete = true;
    }
  }
  return {plugins: [...names], incomplete};
}

export function scanProject(root, adapter) {
  const cwd = realpathSync(root);
  const inventory = execFileSync('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-sz'], {cwd, encoding: 'utf8', maxBuffer: 16 * 2 ** 20,
    env: {PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_NO_LAZY_FETCH: '1'}});
  const sources = [], tests = [], assemblies = [], bodies = new Map();
  let truncated = false, remaining = 16 * 2 ** 20;
  for (const entry of inventory.split('\0')) {
    const match = /^100(?:644|755) [\da-f]+ 0\t(.+)$/.exec(entry);
    if (!match) continue;
    const file = match[1];
    if (/(?:^|\/)(?:dist|build|node_modules|venv|__pycache__)\//.test(file)) continue;
    const patch = /(?:^|\/)cordis\.patch\.ya?ml$/.test(file);
    if (!patch && !/\.(?:[cm]?[jt]sx?|py)$/.test(file)) continue;
    if (!relativeFile(file) || sources.length + tests.length + assemblies.length >= 2048) {
      truncated = true;
      continue;
    }
    const absolute = path.join(cwd, file);
    try {
      if (realpathSync(absolute) !== absolute) throw new Error('不跟随符号链接');
      const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile()) throw new Error('需要常规文件');
        if (!patch) {
          if (isTest.test(file)) { tests.push(file); continue; }
          sources.push(file);
          if (file.endsWith('.py')) continue;
        }
        if (stat.size > Math.min(512 * 1024, remaining)) throw new Error('超过静态分析上限');
        remaining -= stat.size;
        const bytes = Buffer.alloc(stat.size);
        if (readSync(fd, bytes) !== stat.size) throw new Error('读取不完整');
        if (patch) {
          const {plugins, incomplete} = assembly(bytes.toString());
          assemblies.push({path: file, plugins});
          truncated ||= incomplete;
        } else bodies.set(file, bytes.toString());
      } finally {
        closeSync(fd);
      }
    } catch {
      truncated = true;
    }
  }
  let components = [];
  if ([...bodies.values()].some(body => pluginHint.test(body))) {
    try {
      components = plugins(bodies);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      truncated = true;
    }
  }
  const templates = [adapter, 'module'];
  if (components.length || assemblies.length) templates.push('plugin');
  if (sources.some(file => /(?:^|\/)(?:bin\/|cli[./])/.test(file))) templates.push('cli');
  if (sources.some(file => /(?:^|\/)(?:web|client|frontend)\//.test(file))) templates.push('web');
  if (sources.some(file => /(?:^|\/)api[./]/.test(file))) templates.push('api');
  if (sources.some(file => /(?:^|[./])workflows?[./]/.test(file)) ||
      [...bodies.values()].some(body => /from\s*['"]@temporalio\/workflow['"]/.test(body))) templates.push('workflow');
  if (sources.some(file => /(?:^|\/)(?:device-driver|drivers\/)/.test(file))) templates.push('driver');
  return {templates, sources, tests, components, assemblies, truncated};
}
