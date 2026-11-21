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
function importLocation(from, target) {
  const source = readFileSync(from, 'utf8');
  const dependencies = modules.find(mod => mod.source === from).dependencies;
  const specifiers = dependencies.filter(dep => dep.resolved === target).map(dep => dep.module);
  const imports = ts.preProcessFile(source, true, true).importedFiles;
  const match = imports.find(ref => specifiers.includes(ref.fileName.replace(/^node:/, '')));
  return match ? from + ':' + source.slice(0, match.pos).split('\n').length : from;
}

for (const violation of summary.violations) {
  const chain = violation.via?.map(step => step.name) ?? [violation.to];
  const location = importLocation(violation.from, chain[0]);
  const rule = config.forbidden.find(entry => entry.name === violation.rule.name);
  console.error(`${location} [${rule.name}] → ${chain.join(' → ')}\n  ${rule.comment}`);
}
if (summary.violations.length) {
  process.exitCode = 1;
} else {
  console.log(`架构检查通过。已检查 ${summary.totalCruised} 个模块、${summary.totalDependenciesCruised} 条依赖。`);
}
