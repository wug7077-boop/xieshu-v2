import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cruise } from 'dependency-cruiser';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const networkBuiltins = new Set(['http', 'https', 'http2', 'net', 'tls']);

export function readHookClosureBaseline(rootDir = defaultRoot) {
  return JSON.parse(readFileSync(path.join(rootDir, 'scripts/hook-closure-baseline.json'), 'utf8'));
}

export function auditHookClosure(bySource, entry, baseline, packageCatalog = {}) {
  const pkgFilesByName = new Map(
    baseline.packages.map(pkg => [pkg, new Set(packageCatalog[pkg] ?? [])]),
  );
  const allowedPackageFiles = new Set(
    baseline.packages.flatMap(pkg => packageCatalog[pkg] ?? []),
  );
  const allowed = new Set([entry, ...baseline.local, ...baseline.builtins, ...allowedPackageFiles]);
  const entryPresent = bySource.has(entry);

  // 1) 无截断真实静态可达遍历（防环）：独立于允许清单，真实反映入口可达的所有本地模块、内置模块、第三方包与网络能力。
  const reachableVisited = new Set([entry]);
  const reachableQueue = [entry];
  const actualLocal = new Set();
  const actualBuiltins = new Set();
  const actualPackageFiles = new Set();
  const actualExternalPackages = new Set();

  for (const from of reachableQueue) {
    for (const dep of bySource.get(from)?.dependencies ?? []) {
      if (reachableVisited.has(dep.resolved)) continue;
      reachableVisited.add(dep.resolved);
      const isBuiltin = Boolean(dep.coreModule) || baseline.builtins.includes(dep.resolved);
      if (isBuiltin) {
        actualBuiltins.add(dep.resolved);
      } else if (dep.resolved.startsWith('node_modules/') || allowedPackageFiles.has(dep.resolved)) {
        actualPackageFiles.add(dep.resolved);
        const match = /(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)\//.exec(dep.resolved);
        if (match) actualExternalPackages.add(match[1]);
        reachableQueue.push(dep.resolved);
      } else {
        actualLocal.add(dep.resolved);
        reachableQueue.push(dep.resolved);
      }
    }
  }

  // 2) 许可基线越界审计：仅沿允许集合继续展开，对首次越界边报告精确的入口到未审模块的链路。
  const auditVisited = new Set([entry]);
  const auditPaths = [[entry]];
  const violations = [];

  for (const chain of auditPaths) {
    const from = chain.at(-1);
    for (const dep of bySource.get(from)?.dependencies ?? []) {
      if (auditVisited.has(dep.resolved)) continue;
      auditVisited.add(dep.resolved);
      const nextChain = [...chain, dep.resolved];
      if (allowed.has(dep.resolved)) {
        const isBuiltin = Boolean(dep.coreModule) || baseline.builtins.includes(dep.resolved);
        if (!isBuiltin) auditPaths.push(nextChain);
      } else {
        violations.push({ from, resolved: dep.resolved, module: dep.module, chain: nextChain });
      }
    }
  }

  const reviewedActualPackages = baseline.packages.filter(pkg => {
    const files = pkgFilesByName.get(pkg);
    return files && [...files].some(file => actualPackageFiles.has(file));
  });
  const actualPackages = [...new Set([...reviewedActualPackages, ...actualExternalPackages])].sort();
  const sortedActualLocal = [...actualLocal].sort();
  const sortedActualBuiltins = [...actualBuiltins].sort();
  const unusedLocal = entryPresent ? baseline.local.filter(item => !actualLocal.has(item)) : [];
  const unusedBuiltins = entryPresent ? baseline.builtins.filter(item => !actualBuiltins.has(item)) : [];
  const unusedPackages = entryPresent ? baseline.packages.filter(pkg => !reviewedActualPackages.includes(pkg)) : [];

  return {
    entry,
    entryPresent,
    actualLocal: sortedActualLocal,
    actualLocalCount: entryPresent ? sortedActualLocal.length + 1 : 0,
    allowedLocal: [...baseline.local],
    allowedLocalCount: baseline.local.length + 1,
    actualBuiltins: sortedActualBuiltins,
    allowedBuiltins: [...baseline.builtins],
    actualPackages,
    allowedPackages: [...baseline.packages],
    unusedLocal,
    unusedBuiltins,
    unusedPackages,
    usesNetwork: sortedActualBuiltins.some(mod => networkBuiltins.has(mod)),
    allowedUsesNetwork: baseline.builtins.some(mod => networkBuiltins.has(mod)),
    violations,
  };
}

export async function inspectHookClosures(rootDir = defaultRoot, { bySource, baseline } = {}) {
  const effectiveBaseline = baseline ?? readHookClosureBaseline(rootDir);
  let moduleMap = bySource;
  if (!moduleMap) {
    const require = createRequire(import.meta.url);
    const configPath = path.join(rootDir, '.dependency-cruiser.cjs');
    delete require.cache[configPath];
    const config = require(configPath);
    const { output } = await cruise(['src', 'bin', 'packages'], {
      ...config.options,
      baseDir: rootDir,
      outputType: 'json',
    });
    const { modules } = JSON.parse(output);
    moduleMap = new Map(modules.map(mod => [mod.source, mod]));
  }
  return Object.entries(effectiveBaseline.hooks).map(([entry, spec]) =>
    auditHookClosure(moduleMap, entry, spec, effectiveBaseline.packages),
  );
}

export async function checkHookClosures(rootDir = defaultRoot) {
  const effectiveBaseline = readHookClosureBaseline(rootDir);
  const entries = Object.keys(effectiveBaseline.hooks);
  const require = createRequire(import.meta.url);
  const configPath = path.join(rootDir, '.dependency-cruiser.cjs');
  delete require.cache[configPath];
  const config = require(configPath);
  const { output } = await cruise(entries, {
    ...config.options,
    baseDir: rootDir,
    outputType: 'json',
  });
  const { modules } = JSON.parse(output);
  const bySource = new Map(modules.map(mod => [mod.source, mod]));
  const reports = entries.map(entry =>
    auditHookClosure(bySource, entry, effectiveBaseline.hooks[entry], effectiveBaseline.packages),
  );
  const violations = reports.flatMap(report =>
    report.violations.map(item => ({ entry: report.entry, ...item })),
  );
  return { ok: violations.length === 0, reports, violations };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const rootDir = process.argv.find(arg => !arg.startsWith('-') && arg !== process.argv[0] && arg !== process.argv[1])
    ? path.resolve(process.argv.slice(2).find(arg => !arg.startsWith('-')))
    : defaultRoot;
  const result = await checkHookClosures(rootDir);
  if (!result.ok) {
    for (const item of result.violations) {
      console.error(`${item.from} [hook-reviewed-closure] → ${item.chain.join(' → ')}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`Hook 闭包基线检查通过（已核验 ${result.reports.length} 个 Hook 入口，0 越界依赖）。`);
  }
}
