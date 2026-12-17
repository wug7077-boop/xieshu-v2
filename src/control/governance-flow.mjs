// 单仓工作树的只读投影。仅返回相对路径、入口和关联，不传递脚本、工作流或钩子正文。
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { parse } from 'acorn';
import { parse as parseYaml } from 'yaml';

const jsFile = /^[\w./-]+\.[cm]?js$/;
const checkFile = /(?:^|\/)check-[^/]+\.[cm]?js$/;
const npmCommand = name => name === 'test' ? 'npm test' : 'npm run ' + name;

function gitHooks(cwd) {
  try {
    const dir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'hooks'], {
      cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd();
    return ['pre-commit', 'pre-push'].filter(name => {
      try {
        const file = path.join(dir, name);
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) return false;
        throw error;
      }
    });
  } catch {
    return null;
  }
}

function workflowTriggers(workflows, warnings) {
  const result = [];
  for (const [file, { raw }] of Object.entries(workflows)) {
    try {
      if (!raw || raw.length > 256_000) throw new Error();
      const workflow = parseYaml(raw, { maxAliasCount: 0, logLevel: 'error' });
      const on = workflow?.on;
      const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
      const pr = events.includes('pull_request');
      const queue = events.includes('merge_group');
      if (!pr && !queue) continue;
      const jobs = [];
      for (const [id, job] of Object.entries(workflow.jobs ?? {})) {
        if (!/^[\w-]+$/.test(id)) continue;
        const commands = new Set();
        const steps = Array.isArray(job?.steps) ? job.steps : [];
        const minio = steps.some(step => typeof step?.name === 'string' && /\bminio\b/i.test(step.name));
        for (const step of steps) {
          if (typeof step?.run !== 'string') continue;
          for (const line of step.run.split(/\n|&&/)) {
            const match = /^\s*npm\s+(test|run\s+[\w:.-]+)(?=\s|$)/.exec(line);
            if (match) commands.add('npm ' + match[1]);
            if (/^\s*node\s+.*\s--verify-pack\b/.test(line)) commands.add('打包校验');
          }
        }
        jobs.push({ id, commands: [...commands], minio });
      }
      result.push({ file, pr, queue, jobs });
    } catch {
      warnings.add(file + ' 未能解析，触发范围待核对');
    }
  }
  return result;
}

// 只解析快照内的常规 JS 文件。限制数量、大小和深度，绝不加载受管仓模块。
function sourceReader(root, files, warnings) {
  const cache = new Map();
  return file => {
    if (cache.has(file)) return cache.get(file);
    const imports = new Set();
    const tasks = new Set();
    const result = { imports, tasks };
    if (!jsFile.test(file)) return result;
    if (!files.has(file)) {
      warnings.add(file + ' 不在本机快照中，导入关系待核对');
      return result;
    }
    try {
      const abs = path.resolve(root, file);
      if (cache.size >= 64 || !abs.startsWith(root + path.sep) || realpathSync(abs) !== abs) throw new Error();
      const stat = statSync(abs);
      if (!stat.isFile() || stat.size > 256_000) throw new Error();
      cache.set(file, result);
      const tree = parse(readFileSync(abs, 'utf8'), {
        ecmaVersion: 'latest', sourceType: 'module',
        onToken(token) {
          if (token.type.label !== 'string') return;
          if (token.value === '--test') tasks.add('Node 单测');
          if (token.value === 'tsc' || token.value.startsWith('tsc:')) tasks.add('TypeScript 类型检查');
          if (token.value.startsWith('build:')) tasks.add('构建');
        },
      });
      for (const node of tree.body) {
        if (node.type !== 'ImportDeclaration') continue;
        const specifier = node.source.value;
        if (!/^\.\.?\//.test(specifier) || !jsFile.test(specifier)) continue;
        const target = path.posix.join(path.posix.dirname(file), specifier);
        if (files.has(target)) imports.add(target);
      }
    } catch {
      tasks.clear();
      warnings.add(file + ' 未能解析，导入关系可能不完整');
    }
    return result;
  };
}

export function governanceFlow(cwd, snapshot, manifest) {
  if (!snapshot) return null;
  const warnings = new Set();
  const files = new Set(snapshot.files);
  let root;
  try { root = realpathSync(cwd); } catch { return null; }
  const read = sourceReader(root, files, warnings);
  const gates = [...(manifest?.gates ?? []), ...(manifest?.extraGates ?? [])];
  const scripts = new Map(Object.entries(snapshot.packageScripts)
    .filter(([name]) => /^(?:test|check(?::[\w:.-]+)?)$/.test(name)));
  const routes = [];
  const names = [...scripts.keys()].sort((a, b) => Number(b === 'test') - Number(a === 'test'));
  const declared = manifest?.orchestrators ?? [];
  const entries = [...declared, ...names
    .filter(name => !declared.some(entry => entry.script === name))
    .map(script => ({ script }))];

  if (entries.length > 48) warnings.add('仅展示前 48 个入口');
  for (const entry of entries.slice(0, 48)) {
    const script = scripts.get(entry.script);
    const command = entry.command ?? (entry.script ? npmCommand(entry.script) : entry.id);
    const direct = (script ?? '').split('&&').map(part =>
      /^\s*node\s+(?:\.\/)?([\w./-]+\.[cm]?js)(?=\s|$)/.exec(part)?.[1])
      .filter(file => file && files.has(file));
    const runner = entry.anchor ?? (direct.length === 1 && !checkFile.test(direct[0]) ? direct[0] : null);
    const checks = new Map();
    function addCheck(gate, file, id) {
      const name = gate?.script ?? (file && [...scripts].find(([, cmd]) =>
        cmd.trim().replace(/^node\s+(?:\.\/)?/, '') === file)?.[0]);
      const key = gate?.id ?? id ?? file;
      checks.set(key, { id: key, file, command: name ? npmCommand(name) : gate?.command });
    }
    for (const id of entry.gates ?? []) {
      const gate = gates.find(g => g.id === id);
      addCheck(gate, gate?.anchor, id);
    }
    const tasks = new Set();
    if (/^\s*node\s+--test\b/.test(script)) tasks.add('Node 单测');
    if (/^\s*tsc\b/.test(script)) tasks.add('TypeScript 类型检查');
    if (runner && jsFile.test(runner)) {
      const source = read(runner);
      for (const task of source.tasks) tasks.add(task);
      for (const file of source.imports) {
        if (checkFile.test(file)) addCheck(gates.find(g => g.anchor === file), file);
      }
    }
    for (const file of direct) {
      if (file !== runner) addCheck(gates.find(g => g.anchor === file), file);
    }
    const modules = new Map();
    for (const check of checks.values()) {
      if (!check.file || check.file === runner || !jsFile.test(check.file)) continue;
      for (const file of read(check.file).imports) {
        if (checkFile.test(file) || path.posix.dirname(file) !== path.posix.dirname(check.file)) continue;
        if (!modules.has(file)) modules.set(file, []);
        modules.get(file).push(check.id);
      }
    }
    routes.push({
      command, runner, workflow: entry.workflow, description: entry.description,
      declared: Boolean(entry.id), tasks: [...tasks], checks: [...checks.values()],
      modules: [...modules].map(([file, users]) => ({ file, users })),
    });
  }
  return {
    hooks: gitHooks(cwd), workflows: workflowTriggers(snapshot.workflows, warnings),
    routes, warnings: [...warnings],
  };
}
