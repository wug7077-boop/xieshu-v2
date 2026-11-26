import { readFileSync } from 'node:fs';
import { cruise } from 'dependency-cruiser';
import ts from 'typescript';
import config from '../.dependency-cruiser.cjs';

const { output } = await cruise(['src', 'bin', 'packages'], {
  ...config.options,
  validate: true,
  ruleSet: { forbidden: config.forbidden },
  outputType: 'json',
});
const { modules, summary } = JSON.parse(output);

// dependency-cruiser resolves the edge. TypeScript locates its literal in the original JS/TS.
function importLocation(from, target, unresolvedTo) {
  const source = readFileSync(from, 'utf8');
  const dependencies = modules.find(mod => mod.source === from)?.dependencies ?? [];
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
if (summary.violations.length) {
  process.exitCode = 1;
} else {
  console.log(`架构检查通过。已检查 ${summary.totalCruised} 个模块、${summary.totalDependenciesCruised} 条依赖。`);
}
