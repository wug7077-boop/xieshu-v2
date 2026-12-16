import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { localSelectorFiles as files } from '@xieshu-v2/quality-center/governance';
import { declaration, kinds, lockedVersion, packageName } from '../dependencies.mjs';
import { observeFile } from './node.mjs';

const method = /^[\p{ID_Start}_][\p{ID_Continue}]*\.test[\p{ID_Continue}]*$/u;

export function validateAdapter(adapter) {
  if (typeof adapter !== 'string' || !Object.hasOwn(files, adapter)) throw new Error('不支持的采集适配器 ' + adapter);
}

export function validateSelectors(adapter, catalog) {
  validateAdapter(adapter);
  const selected = new Set();
  for (const {file, name, level} of catalog.cases) {
    const key = JSON.stringify([file, name]);
    if (!['L0', 'L1'].includes(level) || typeof file !== 'string' || !files[adapter].test(file) ||
        typeof name !== 'string' || !name.trim() || selected.has(key) || (adapter === 'python' && !method.test(name))) {
      throw new Error('无效、重复或不受支持的 ' + adapter + ' 选择器 ' + file + ' / ' + name + ' / ' + level);
    }
    selected.add(key);
  }
}

function python(root, operation, request) {
  const runner = fileURLToPath(new URL('python_runner.py', import.meta.url));
  const flags = operation === 'discover' ? ['-I', '-B', '-S'] : ['-I', '-B'];
  const result = spawnSync('python3', [...flags, runner, operation], {
    cwd: root, stdio: ['pipe', 'ignore', 'ignore', 'pipe'], encoding: 'utf8',
    input: JSON.stringify(request), timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 4 * 2 ** 20,
  });
  if (result.error?.code === 'ENOENT') throw new Error('Python 采集需要 PATH 中可用的 python3');
  if (result.status !== 0 || !result.output?.[3]) throw new Error('Python 采集未取得完整回执');
  return JSON.parse(result.output[3]);
}

export async function collect({root, adapter, catalog, jobs = 1, wholeFiles = false}) {
  if (typeof wholeFiles !== 'boolean') throw new Error('须显式指定整文件采集');
  validateSelectors(adapter, catalog);
  const cwd = realpathSync(root);
  const results = [];
  let runtime = adapter === 'node' ? 'Node.js ' + process.version : 'Python';
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw new Error('无效并行数');
  const groups = [...Map.groupBy(catalog.cases, item => item.file)];
  async function observe([file,cases]) {
    try {
      const absolute = path.join(cwd, file);
      if (realpathSync(absolute) !== absolute || !lstatSync(absolute).isFile()) throw new Error('非法测试文件');
      if (adapter === 'node') {
        return await observeFile(cwd, file, cases, {wholeFiles});
      } else {
        const response = python(cwd, 'collect', {file, wholeFiles, cases: cases.map(({id, name}) => ({id, name}))});
        runtime = response.runtime;
        return response.receipt;
      }
    } catch {
      return {file, success: false, results: cases.map(({id}) => ({id, status: 'unobserved'}))};
    }
  }
  let next = 0;
  // Preserve manifest order regardless of worker completion order.
  async function worker() {
    while (next < groups.length) {
      const index = next++;
      results[index] = await observe(groups[index]);
    }
  }
  await Promise.all(Array.from({length:jobs},worker));
  return {files: results, runtime};
}

function* entries(root, dir = '') {
  const directory = path.join(root, dir);
  if (realpathSync(directory) !== directory) return;
  for (const entry of readdirSync(directory, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!/^[\w-][\w.-]*$/.test(entry.name) || ['node_modules', '__pycache__', 'venv'].includes(entry.name)) continue;
    const file = dir ? dir + '/' + entry.name : entry.name;
    if (entry.isFile()) yield file;
    if (entry.isDirectory() && (/^tests?(?:\/|$)/.test(file) ||
        /^(src|packages|packages\/[\w-]+)$/.test(file))) yield* entries(root, file);
  }
}

const digest = input => createHash('sha256').update(input).digest('hex');

async function nodeTests(root, paths, skipped, digests, dynamic) {
  const {default: ts} = await import('typescript');
  const tests = [];
  for (const file of paths) {
    const bytes = readFileSync(path.join(root,file));
    const source = ts.createSourceFile(file, bytes.toString('utf8'), ts.ScriptTarget.Latest);
    digests?.set(file,digest(bytes));
    if (skipped && source.parseDiagnostics.length) {
      skipped.add(file);
      continue;
    }
    function registration(call) {
      if (!call || !ts.isCallExpression(call)) return false;
      return /^(?:test|it|describe)(?:\.(?:skip|todo|only))?$/.test(call.expression.getText(source));
    }
    function containsRegistration(node) {
      return registration(node) || ts.forEachChild(node,containsRegistration);
    }
    function inspect(statement, suite = '') {
      if (ts.isBlock(statement)) {
        for (const child of statement.statements) inspect(child,suite);
        return;
      }
      const expr = ts.isExpressionStatement(statement) && statement.expression;
      const call = expr && ts.isAwaitExpression(expr) ? expr.expression : expr;
      if (!registration(call)) {
        // Include loops, callbacks and helper definitions, but never run them.
        if (dynamic && containsRegistration(statement)) dynamic.add(file);
        return;
      }
      const target = call.expression.getText(source);
      const name = call.arguments[0];
      if (!name || !ts.isStringLiteralLike(name) || !name.text.trim()) return dynamic?.add(file);
      if (!target.startsWith('describe')) {
        tests.push({file,name:suite + name.text});
        return;
      }
      const body = call.arguments.at(-1)?.body;
      if (suite || !body || !ts.isBlock(body)) return dynamic?.add(file);
      inspect(body,name.text + ' ');
    }
    for (const statement of source.statements) inspect(statement);
  }
  return tests;
}

// Only the inventory belongs in a report. Candidate names and file hashes
// remain in the local registration tool, independent of any test execution.
export async function selectorInventory(input) {
  return (await registrationInventory(input)).inventory;
}

export async function registrationInventory({root,adapter,catalog,tests}) {
  validateAdapter(adapter);
  const paths = [], skipped = new Set(), digests = new Map(), dynamic = new Set();
  let remaining = 16 * 2 ** 20;
  for (const file of new Set(tests)) {
    if (!files[adapter].test(file)) continue;
    const full = path.join(root,file);
    try {
      const stat = lstatSync(full);
      if (!stat.isFile() || realpathSync(full) !== full || stat.size > Math.min(512 * 1024,remaining)) {
        skipped.add(file);
        continue;
      }
      remaining -= stat.size;
      paths.push(file);
    } catch {
      skipped.add(file);
    }
  }
  let discovered = [];
  if (paths.length) {
    try {
      if (adapter === 'node') discovered = await nodeTests(root,paths,skipped,digests,dynamic);
      else {
        const response = python(root,'discover',{files:paths,inventory:true});
        discovered = response.tests;
        for (const [file,hash] of Object.entries(response.digests)) digests.set(file,hash);
        for (const file of response.skipped) skipped.add(file);
      }
    } catch {
      return {inventory:{files:[],truncated:true},candidates:[]};
    }
  }
  const byFile = Map.groupBy(discovered,row => row.file);
  const selected = Map.groupBy(catalog.cases,item => item.file);
  const rows = [], candidates = [];
  for (const file of paths) {
    if (skipped.has(file)) continue;
    // Use JS code-unit order on both adapters. Reordering does not count as a
    // selector change, but replacing a name or adding a duplicate does.
    const names = (byFile.get(file) ?? []).map(row => row.name).sort();
    const occurrences = new Map();
    for (const name of names) occurrences.set(name,(occurrences.get(name) ?? 0) + 1);
    const count = occurrences.size;
    const matched = [], ambiguous = [];
    for (const {id,name} of selected.get(file) ?? []) {
      const hits = occurrences.get(name);
      if (hits) (hits === 1 ? matched : ambiguous).push(id);
      occurrences.delete(name);
    }
    rows.push({file,count,matched,ambiguous,selectorDigest:digest(JSON.stringify(names)),
      ...(dynamic.has(file) && {dynamicDigest:digests.get(file)})});
    for (const [name,hits] of occurrences) candidates.push({file,name,occurrences:hits,fileDigest:digests.get(file)});
  }
  return {inventory:{files:rows,truncated:skipped.size > 0},candidates};
}

function dependencies(adapter, paths, read) {
  if (adapter === 'python') {
    // Only simple declarations. Never expose private index URLs or local file references.
    const rows = [];
    for (const line of (read('requirements.txt') ?? '').split(/\r?\n/)) {
      const match = /^([a-z0-9](?:[\w.-]*[a-z0-9])?)\s*((?:[~=!<>]=|[<>])\s*[\w.*+-]+)?$/i.exec(line.split(/\s+#/)[0].trim());
      if (!match) continue;
      rows.push({ecosystem: 'pypi', name: match[1].toLowerCase().replace(/[-_.]+/g, '-'),
        version: null, declared: match[2] ?? null, source: 'requirements.txt', kind: 'dependencies', componentIds: []});
    }
    return rows;
  }
  const pkg = JSON.parse(read('package.json') ?? '{}');
  const local = new Set(paths.filter(file => /^packages\/[^/]+\/package\.json$/.test(file))
    .map(file => JSON.parse(read(file)).name));
  const lock = JSON.parse(read('package-lock.json') ?? '{}');
  return kinds.flatMap(kind => Object.entries(pkg[kind] ?? {})
    .filter(([name]) => packageName.test(name) && !local.has(name))
    .map(([name, value]) => ({name, version: lockedVersion(lock, '', name), declared: declaration(value),
      source: 'package.json', kind, componentIds: []})));
}

// Suggestions have no business links. The project owns component IDs, relationships and test registration.
export async function discover({root, adapter, dependenciesOnly = false}) {
  validateAdapter(adapter);
  const cwd = realpathSync(root);
  const paths = [...entries(cwd)];
  const read = file => paths.includes(file) ? readFileSync(path.join(cwd, file), 'utf8') : null;
  const declarations = dependencies(adapter,paths,read);
  if (dependenciesOnly) return {dependencies:declarations};
  const candidates = paths.filter(file => files[adapter].test(file));
  const tests = adapter === 'node' ? await nodeTests(cwd, candidates) : python(cwd, 'discover', {files: candidates}).tests;
  const components = [];
  for (const file of paths) {
    if (adapter === 'node' && /^(?:packages\/[\w-]+\/)?package\.json$/.test(file)) {
      const title = JSON.parse(read(file)).name;
      components.push({id: file === 'package.json' ? 'root' : 'pkg-' + file.split('/')[1],
        title: typeof title === 'string' && packageName.test(title) ? title : file, type: 'npm-package', paths: [file]});
    }
    if (adapter === 'python' && /^(?:src\/)?[a-zA-Z_][\w]*\.py$/.test(file) && !/(?:^|\/)__init__\.py$/.test(file)) {
      const title = file.slice(0, -3);
      components.push({id: 'module-' + title.replace('/', '-'), title, type: 'python-module', paths: [file]});
    }
  }
  return {components, tests, dependencies:declarations};
}
