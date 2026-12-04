import { readFileSync } from 'node:fs';
import { cruise } from 'dependency-cruiser';
import ts from 'typescript';
import config from '../.dependency-cruiser.cjs';
import hookBaseline from './hook-closure-baseline.json' with { type: 'json' };

async function inspect(roots, options, forbidden) {
  const { output } = await cruise(roots, {
    ...options,
    validate: true,
    ruleSet: { forbidden },
    outputType: 'json',
  });
  return JSON.parse(output);
}

const { modules, summary } = await inspect(['src', 'bin', 'packages'], config.options, config.forbidden);
const bySource = new Map(modules.map(mod => [mod.source, mod]));
const inspected = new Map(bySource);
const getRule = name => config.forbidden.find(rule => rule.name === name);

function reachesUninspectedPackage(entries, stop) {
  const reachable = new Set(entries);
  for (const source of reachable) {
    if (stop.test(source)) continue;
    const mod = bySource.get(source);
    if (mod.matchesDoNotFollow) return true;
    for (const dep of mod.dependencies) reachable.add(dep.resolved);
  }
  return false;
}

// Reuse the main graph unless the rule's roots reach an opaque npm dependency.
// The extra cruise stops at a forbidden target; reaching the target suffices.
async function followPackages(rule, { trusted = [], additional = [] } = {}) {
  const from = new RegExp([rule.from.path].flat().join('|'));
  const entries = modules.map(mod => mod.source).filter(source => from.test(source));
  const stop = [rule.to.path, ...trusted].flat();
  if (!reachesUninspectedPackage(entries, new RegExp(stop.join('|')))) return;

  const result = await inspect(entries, { ...config.options, doNotFollow: { path: stop } }, [rule, ...additional]);
  for (const mod of result.modules) {
    if (!mod.matchesDoNotFollow || !inspected.has(mod.source)) inspected.set(mod.source, mod);
  }
  for (const violation of result.summary.violations) {
    const reported = summary.violations.some(previous => previous.rule.name === violation.rule.name &&
      previous.from === violation.from && previous.to === violation.to);
    if (!reported) summary.violations.push(violation);
  }
}

await followPackages({ ...getRule('domain-explicit-input'), from: { path: '^src/platform/contracts/' } });
await followPackages(getRule('workflow-activity-boundary'), {
  trusted: ['(^|/)node_modules/@temporalio/workflow/'],
});
await followPackages(getRule('backend-no-workbench'), {
  additional: config.forbidden.filter(rule => rule.name.startsWith('business-isolation-')),
});
await followPackages(getRule('browser-client-boundary'), { additional: [getRule('no-unresolved-imports')] });

// dependency-cruiser resolves the edge. TypeScript locates its literal in the original JS/TS.
function importLocation(from, target, unresolvedTo) {
  const source = readFileSync(from, 'utf8');
  const dependencies = inspected.get(from)?.dependencies ?? [];
  const candidates = unresolvedTo
    ? [unresolvedTo, ...dependencies.filter(dep => dep.resolved === target).map(dep => dep.module)]
    : dependencies.filter(dep => dep.resolved === target).map(dep => dep.module);
  const imports = ts.preProcessFile(source, true, true).importedFiles;
  const match = candidates.reduce(
    (found, specifier) => found ?? imports.find(ref =>
      ref.fileName === specifier || ref.fileName.replace(/^node:/, '') === specifier,
    ),
    undefined,
  );
  return match ? from + ':' + source.slice(0, match.pos).split('\n').length : from;
}

for (const violation of summary.violations) {
  const chain = violation.via?.map(step => step.name) ?? [violation.to];
  const location = importLocation(violation.from, chain[0], violation.via ? undefined : violation.unresolvedTo);
  const rule = config.forbidden.find(entry => entry.name === violation.rule.name);
  const ruleName = rule?.name ?? violation.rule.name;
  const comment = rule?.comment ?? '';
  console.error(`${location} [${ruleName}] → ${chain.join(' → ')}\n  ${comment}`);
}

// The ceiling is the reviewed graph at 671e688. Removing imports needs no exception.
function auditHook(entry, baseline) {
  const allowed = new Set([
    entry, ...baseline.local, ...baseline.builtins,
    ...baseline.packages.flatMap(pkg => hookBaseline.packages[pkg]),
  ]);
  const visited = new Set([entry]);
  const paths = [[entry]];
  let violations = 0;
  for (const path of paths) {
    const from = path.at(-1);
    for (const dep of bySource.get(from)?.dependencies ?? []) {
      if (visited.has(dep.resolved)) continue;
      visited.add(dep.resolved);
      const chain = [...path, dep.resolved];
      if (allowed.has(dep.resolved)) {
        paths.push(chain);
      } else {
        const location = importLocation(from, dep.resolved, dep.module);
        console.error(`${location} [hook-reviewed-closure] → ${chain.join(' → ')}\n  此 Hook 的传递闭包包含基线未审模块。`);
        violations++;
      }
    }
  }
  return violations;
}

let violations = summary.violations.length;
for (const [entry, baseline] of Object.entries(hookBaseline.hooks)) {
  violations += auditHook(entry, baseline);
}
if (violations) {
  process.exitCode = 1;
} else {
  const dependencies = [...inspected.values()].reduce((total, mod) => total + mod.dependencies.length, 0);
  console.log(`架构检查通过。已检查 ${inspected.size} 个模块、${dependencies} 条依赖。`);
}
