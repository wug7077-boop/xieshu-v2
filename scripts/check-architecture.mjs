import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { cruise } from 'dependency-cruiser';
import ts from 'typescript';
import config from '../.dependency-cruiser.cjs';
import { auditHookClosure } from './hook-closure.mjs';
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

// The ceiling is the reviewed Hook closure baseline. Removing imports remains allowed and reports trimmable entries.
let violations = summary.violations.length;

// 观察者的唯一 DSH 例外不仅要按实际 exports 解析到 ./live-delivery-source 物理文件，
// 原始模块名也必须严格为 @xieshu-v2/experiment-records/live-delivery-source，禁止物理路径或同文件别名绕过。
function auditObserverExportSpecifier() {
  const observerSource = 'src/control/issue-observer.mjs';
  const observerMod = bySource.get(observerSource);
  if (!observerMod) return 0;
  const observerRule = getRule('observer-dsh-export-only');
  const dshRegex = new RegExp([observerRule?.to?.path ?? []].flat().join('|'));
  const allowedSpecifier = '@xieshu-v2/experiment-records/live-delivery-source';
  const dshDirNames = new Set(
    [observerRule?.to?.path ?? []].flat()
      .map(pattern => /^\^packages\/([^/]+)\/$/.exec(pattern)?.[1]?.replace(/\\(.)/g, '$1'))
      .filter(Boolean),
  );
  const reportedLines = new Set();
  let extra = 0;

  // 1) 检查 dependency-cruiser 解析出的每条命中 DSH 包的直接边
  for (const dep of observerMod.dependencies ?? []) {
    if (!dshRegex.test(dep.resolved)) continue;
    if (dep.module === allowedSpecifier) continue;
    const alreadyReported = summary.violations.some(v =>
      v.rule.name === 'observer-dsh-export-only' && v.from === observerSource && v.to === dep.resolved);
    if (alreadyReported) continue;
    const location = importLocation(observerSource, dep.resolved, dep.module);
    reportedLines.add(location);
    console.error(`${location} [observer-dsh-export-only] → ${dep.resolved}\n  控制端观察者仅允许通过公开子入口 ${allowedSpecifier} 引用，禁止使用 ${dep.module}。`);
    extra++;
  }

  // 2) 检查同文件多条 import/re-export（防止 dependency-cruiser 按 resolved 去重后漏掉同目标别名）
  const text = readFileSync(observerSource, 'utf8');
  const imports = ts.preProcessFile(text, true, true).importedFiles;
  for (const ref of imports) {
    const spec = ref.fileName;
    if (spec === allowedSpecifier) continue;
    let hitsDsh = false;
    const pkgMatch = /^@xieshu-v2\/([^/]+)(?:\/|$)/.exec(spec);
    if (pkgMatch && dshDirNames.has(pkgMatch[1])) {
      hitsDsh = true;
    } else if (spec.startsWith('.')) {
      const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(observerSource), spec));
      if (dshRegex.test(normalized)) hitsDsh = true;
    }
    if (!hitsDsh) continue;
    const line = text.slice(0, ref.pos).split('\n').length;
    const location = `${observerSource}:${line}`;
    const alreadyInDepViolation = summary.violations.some(v => {
      if (v.rule.name !== 'observer-dsh-export-only' || v.from !== observerSource) return false;
      return importLocation(observerSource, v.via?.[0]?.name ?? v.to, v.via ? undefined : v.unresolvedTo) === location;
    });
    if (reportedLines.has(location) || alreadyInDepViolation) continue;
    reportedLines.add(location);
    console.error(`${location} [observer-dsh-export-only] → ${spec}\n  控制端观察者仅允许通过公开子入口 ${allowedSpecifier} 引用，禁止使用 ${spec}。`);
    extra++;
  }
  return extra;
}

violations += auditObserverExportSpecifier();

const cwdBaselinePath = path.resolve('scripts/hook-closure-baseline.json');
const enforceBaselinePresence = existsSync(cwdBaselinePath);
const activeHookBaseline = enforceBaselinePresence
  ? JSON.parse(readFileSync(cwdBaselinePath, 'utf8'))
  : hookBaseline;

const cleanupHints = [];
for (const [entry, baseline] of Object.entries(activeHookBaseline.hooks)) {
  const report = auditHookClosure(bySource, entry, baseline, activeHookBaseline.packages);
  if (enforceBaselinePresence && !report.entryPresent) {
    console.error(`${entry} [hook-reviewed-closure] → 基线入口不在依赖图中\n  此 Hook 入口缺失或已重命名，无法执行传递闭包审计。`);
    violations++;
  }
  for (const item of report.violations) {
    const location = importLocation(item.from, item.resolved, item.module);
    console.error(`${location} [hook-reviewed-closure] → ${item.chain.join(' → ')}\n  此 Hook 的传递闭包包含基线未审模块。`);
    violations++;
  }
  const unused = [
    ...report.unusedLocal.map(item => `local:${item}`),
    ...report.unusedBuiltins.map(item => `builtin:${item}`),
    ...report.unusedPackages.map(item => `package:${item}`),
  ];
  if (unused.length > 0) {
    cleanupHints.push(`${entry}（${unused.length} 项可清理：${unused.join(', ')}）`);
  }
}
if (violations) {
  process.exitCode = 1;
} else {
  const dependencies = [...inspected.values()].reduce((total, mod) => total + mod.dependencies.length, 0);
  console.log(`架构检查通过。已检查 ${inspected.size} 个模块、${dependencies} 条依赖。`);
  if (cleanupHints.length > 0) {
    console.log(`可清理的 Hook 闭包基线许可：${cleanupHints.join('；')}`);
  }
}
