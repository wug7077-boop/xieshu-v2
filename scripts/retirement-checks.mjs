import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';

// DSH entrypoints, public exports and providers can be loaded without import edges.
export function retirementViolations(modules) {
  const findings = [];
  const consumers = new Set(modules.flatMap(mod => mod.dependencies.map(dep => dep.resolved)));
  const externalEntries = new Set([
    'src/agents/git-hook-check.mjs', // installed directly in the target repository
    'src/control/gate-publication-probe.mjs', 'src/control/gate-smoke-transport.mjs', // spawned by gate-smoke
    'src/control/lifecycle-drain.mjs', // lifecycle API exercised by the recovery suites
  ]);
  const internal = /^(?:src\/|packages\/[^/]+\/src\/).*\.mjs$/;
  const discovered = /^src\/control\/gate-providers\/|^packages\/[^/]+\/src\/index\.mjs$/;
  const read = file => readFileSync(file, 'utf8');
  for (const {source} of modules) {
    if (!internal.test(source) || discovered.test(source) || consumers.has(source)) continue;
    if (externalEntries.has(source)) continue;
    const dir = source.startsWith('packages/') ? source.split('/').slice(0,2).join('/') : path.dirname(source);
    const manifest = dir + '/package.json';
    if (existsSync(manifest)) {
      const {exports, main} = JSON.parse(read(manifest));
      const targets = value => typeof value === 'string' ? [value] : Object.values(value ?? {}).flatMap(targets);
      if (targets([exports, main]).some(target => path.join(dir, target) === source)) continue;
    }
    findings.push(source + ' [unused-module] 未发现生产导入，请核对测试专用代码和动态入口');
  }
  const stale = /--(?:publish-slices|slices|coordinate)\b|communication serve\b|TEMPORAL_CLI|Temporal CLI/;
  for (const file of globSync(['README.md','docs/{how-to,reference}/**/*.md'])) {
    for (const [index,line] of read(file).split('\n').entries()) {
      if (stale.test(line) && /npm run|node |xieshu |TEMPORAL_CLI/.test(line))
        findings.push(file + ':' + (index+1) + ' [retired-command] 命令已退场');
      if (!/\bnode\s/.test(line)) continue;
      for (const [target] of line.matchAll(/(?<![\w/.-])(?:bin|scripts|test)\/[\w./-]+\.mjs\b/g)) {
        if (!existsSync(target)) findings.push(file + ':' + (index+1) + ' [missing-command] ' + target);
      }
    }
  }
  for (const file of globSync(['bin/*.mjs','src/control/**/*.mjs','packages/**/{client,src}/**/*.{js,mjs}'])) {
    for (const [i,line] of read(file).split('\n').entries()) {
      if (!line.trimStart().startsWith('//') && /['"`].*(?:TEMPORAL_CLI|Temporal CLI|无法读取 Temporal|communication serve\b)/.test(line))
        findings.push(file + ':' + (i+1) + ' [retired-runtime] 运行提示引用退役入口');
    }
  }
  return findings;
}
