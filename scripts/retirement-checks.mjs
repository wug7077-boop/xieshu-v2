import { parse } from 'acorn';
import { existsSync, globSync, readFileSync } from 'node:fs';
import path from 'node:path';
// Existing recovery APIs and regression-only exports. New entries require a call-site review.
const retainedExports = new Set([
  'src/agents/agent-catalog.mjs#clearAgentModelCache',
  'src/agents/worker-dispatch.mjs#createOrcaRun',
  'src/agents/worker-dispatch.mjs#inspectOrcaWorkerLifecycle',
  'src/agents/worker-dispatch.mjs#recoverOrcaRun',
  'src/agents/workspace-writer.mjs#readWorkspaceLaunch',
  'src/control/codex-hook-file.mjs#validCodexHookFile',
  'src/control/communication-drive.mjs#recordDriveTerminal',
  'src/control/lifecycle-drain.mjs#drainContainer',
  'src/control/lifecycle-drain.mjs#drainInstance',
  'src/control/project-admission.mjs#reserveIssueIntake',
  'src/control/project-store.mjs#backfillProjectIdentity',
  'src/control/quality-policy.mjs#initialPolicy',
  'src/control/store/orchestrator-store.mjs#openOrchestratorStore',
  'src/domain/issue-review.mjs#normalizeMaxReviewRounds',
  'src/domain/issue-review.mjs#normalizeReviewOptions',
]);

function checkExports(modules, findings) {
  const used = new Set();
  const candidates = [];
  const symbols = [];
  const occurrences = new Map();
  function members(source, node) {
    if (!node || typeof node !== 'object') return;
    if (!node.computed && node.key?.name && (node.type === 'MethodDefinition' ||
        node.type === 'Property' && (node.method || node.value.type === 'ArrowFunctionExpression'))) {
      symbols.push([source, node.key.name, 'unused-member']);
    }
    for (const child of Object.values(node)) members(source, child);
  }
  for (const {source, dependencies} of modules) {
    if (!/^(src|packages|bin)\/.*\.mjs$/.test(source) || !existsSync(source)) continue;
    const tokens = [];
    const {body} = parse(readFileSync(source, 'utf8'), {
      sourceType: 'module', ecmaVersion: 'latest', onToken: tokens,
    });
    const counts = new Map();
    for (const {value} of tokens) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
      if (typeof value === 'string') occurrences.set(value, (occurrences.get(value) ?? 0) + 1);
    }
    if (source.startsWith('src/')) members(source, body);
    for (const dep of dependencies) {
      if (dep.resolved?.startsWith('test/fixtures/legacy/')) findings.push(source + ' [legacy-import] ' + dep.resolved);
      if (dep.dynamic) used.add(dep.resolved);
    }
    for (const node of body) {
      if (node.source) {
        const target = dependencies.find(d => d.module === node.source.value)?.resolved;
        if (node.type === 'ExportAllDeclaration') used.add(target);
        for (const item of node.specifiers ?? []) {
          const name = item.imported?.name ?? item.local?.name;
          used.add(item.type === 'ImportNamespaceSpecifier' ? target : target + '#' + name);
        }
      }
      if (node.type !== 'ExportNamedDeclaration' || !node.declaration) continue;
      if (node.declaration.type !== 'FunctionDeclaration') {
        if (source.startsWith('src/')) {
          for (const item of node.declaration.declarations ?? [node.declaration]) {
            if (item.id?.name) symbols.push([source, item.id.name, 'unused-export']);
          }
        }
        continue;
      }
      const name = node.declaration.id.name;
      if (/^src\/(agents|control|domain)\//.test(source) && counts.get(name) === 1)
        candidates.push([source, name]);
    }
  }
  // A property name alone cannot identify its receiver. Flag only unique declarations
  // with no other lexical reference, including scripts, browser clients and recovery tests.
  const unique = new Set(symbols.map(([,name]) => name).filter(name => occurrences.get(name) === 1));
  for (const file of globSync(['{test,scripts}/**/*.{js,mjs}', 'packages/**/client/**/*.js'])) {
    for (const word of readFileSync(file, 'utf8').match(/[a-zA-Z_$][\w$]*/g) ?? []) unique.delete(word);
  }
  for (const [source, name, rule] of symbols) {
    const key = source + '#' + name;
    if (unique.has(name) && !used.has(source) && !used.has(key) && !retainedExports.has(key))
      findings.push(key + ' [' + rule + '] 未发现其他引用');
  }
  for (const [source, name] of candidates) {
    const key = source + '#' + name;
    if (!retainedExports.has(key) && !used.has(source) && !used.has(key)) findings.push(key + ' [unused-function] 缺少生产调用方');
  }
}


// DSH entrypoints, public exports and providers can be loaded without import edges.
export function retirementViolations(modules) {
  const findings = [];
  checkExports(modules, findings);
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
  const cli = 'src/control/communication-cli.mjs';
  if (existsSync(cli)) {
    const verbs = new Set(Array.from(read(cli).matchAll(/(?:case\s+|action\s*===\s*)['"]([a-z-]+)['"]/g), m => m[1]));
    for (const file of globSync([cli, 'src/control/communication-hook-runtime.mjs', 'README.md', 'docs/{how-to,reference}/**/*.md'])) {
      for (const [i, line] of read(file).split('\n').entries()) {
        for (const [, verb] of line.matchAll(/(?:npm run project -- communication\s+|\bcommunication\(['"])([a-z][a-z-]*)/g)) {
          if (!verbs.has(verb)) findings.push(file + ':' + (i+1) + ' [unknown-command] communication ' + verb);
        }
      }
    }
  }
  const stale = /issue-policy\s+\S+\s+off\b|--accept\s+read-only\b|governance-(?:worker|dispatch|progress)\b|--(?:publish-slices|slices|coordinate)\b|communication serve\b|TEMPORAL_CLI|Temporal CLI/;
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
  for (const file of globSync(['packages/communication/{client,src}/**/*.{js,mjs}'])) {
    if (/\b(?:merge-approvals|review-risk-acceptances)\b/.test(read(file)))
      findings.push(file + ' [retired-route] 任务对话不得代理旧交付裁决');
  }
  for (const file of globSync(['bin/*.mjs','src/control/**/*.mjs','packages/**/{client,src}/**/*.{js,mjs}'])) {
    for (const [i,line] of read(file).split('\n').entries()) {
      if (!line.trimStart().startsWith('//') && /['"`].*(?:TEMPORAL_CLI|Temporal CLI|无法读取 Temporal|communication serve\b)/.test(line))
        findings.push(file + ':' + (i+1) + ' [retired-runtime] 运行提示引用退役入口');
    }
  }
  return findings;
}
