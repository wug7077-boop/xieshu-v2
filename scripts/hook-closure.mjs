import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

  const visited = new Set([entry]);
  const paths = [[entry]];
  const actualLocal = new Set();
  const actualBuiltins = new Set();
  const actualPackageFiles = new Set();
  const violations = [];

  for (const chain of paths) {
    const from = chain.at(-1);
    for (const dep of bySource.get(from)?.dependencies ?? []) {
      if (visited.has(dep.resolved)) continue;
      visited.add(dep.resolved);
      const nextChain = [...chain, dep.resolved];
      if (allowed.has(dep.resolved)) {
        if (dep.coreModule || baseline.builtins.includes(dep.resolved)) {
          actualBuiltins.add(dep.resolved);
        } else if (dep.resolved.startsWith('node_modules/') || allowedPackageFiles.has(dep.resolved)) {
          actualPackageFiles.add(dep.resolved);
          paths.push(nextChain);
        } else {
          actualLocal.add(dep.resolved);
          paths.push(nextChain);
        }
      } else {
        violations.push({ from, resolved: dep.resolved, module: dep.module, chain: nextChain });
      }
    }
  }

  const actualPackages = baseline.packages.filter(pkg => {
    const files = pkgFilesByName.get(pkg);
    return files && [...files].some(file => actualPackageFiles.has(file));
  });
  const sortedActualLocal = [...actualLocal].sort();
  const sortedActualBuiltins = [...actualBuiltins].sort();
  const unusedLocal = entryPresent ? baseline.local.filter(item => !actualLocal.has(item)) : [];
  const unusedBuiltins = entryPresent ? baseline.builtins.filter(item => !actualBuiltins.has(item)) : [];
  const unusedPackages = entryPresent ? baseline.packages.filter(pkg => !actualPackages.includes(pkg)) : [];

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
