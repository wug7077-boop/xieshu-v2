import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  collectArchitectureFacts,
  generateArchitectureHtml,
  verifyArchitectureModel,
} from '../scripts/generate-architecture-html.mjs';

const rootDir = fileURLToPath(new URL('../', import.meta.url));
const model = JSON.parse(readFileSync(path.join(rootDir, 'docs/explanation/design/architecture-model.json'), 'utf8'));

test('collectArchitectureFacts extracts exact real counts from current codebase', async () => {
  const facts = await collectArchitectureFacts(rootDir);

  assert.equal(facts.storage.registry.count, 42);
  assert.equal(facts.storage.writerClaims.count, 4);
  assert.ok(facts.storage.writerClaims.tables.includes('readonly_workspaces'));
  assert.equal(facts.storage.imConnector.count, 5);
  assert.equal(facts.storage.nativeTurns.count, 6);
  assert.ok(facts.storage.nativeTurns.tables.includes('native_launch_instances'));

  assert.equal(facts.packages.total, 18);
  assert.equal(facts.packages.dshBundles.length, 14);
  assert.equal(facts.packages.sharedLibraries.length, 4);
  assert.equal(facts.routes.length, 13);
  assert.equal(facts.workbenchCommands.length, 6);

  assert.equal(facts.workflows.topLevel.length, 6);
  assert.equal(facts.workflows.helpers.length, 1);

  assert.deepEqual(
    facts.agents.managed.map(item => [item.id, item.supportsPreToolGuard, item.supportsObserverCli]),
    [
      ['claude', true, true],
      ['codex', true, true],
      ['antigravity', true, true],
    ],
  );

  const byEntry = new Map(facts.hooks.entries.map(item => [item.entry, item]));
  assert.equal(byEntry.get('bin/communication-hook.mjs')?.usesNetwork, true);
  for (const entry of [
    'bin/clarification-hook.mjs',
    'bin/pretool-guard-hook.mjs',
    'bin/stop-guard-hook.mjs',
    'src/agents/git-hook-check.mjs',
  ]) {
    assert.equal(byEntry.get(entry)?.usesNetwork, false, `${entry} must remain network-free`);
  }
  assert.equal(facts.hooks.gitHookZeroNpm, true);
});

test('verifyArchitectureModel catches dead paths, false edge claims, and unmapped engine files', async () => {
  const facts = await collectArchitectureFacts(rootDir);
  const clean = verifyArchitectureModel(model, facts, rootDir);
  assert.equal(clean.ok, true, clean.errors.join('\n'));
  assert.equal(Object.keys(clean.edgeEvidence).length, model.edges.length);

  const deadPathModel = structuredClone(model);
  deadPathModel.nodes[0].codePaths.push('src/does-not-exist.mjs');
  const deadResult = verifyArchitectureModel(deadPathModel, facts, rootDir);
  assert.equal(deadResult.ok, false);
  assert.match(deadResult.errors[0], /does-not-exist\.mjs/);

  const badEdgeModel = structuredClone(model);
  badEdgeModel.edges[0].evidence = { file: 'bin/xieshu.mjs', pattern: 'NON_EXISTENT_SYMBOL_XYZ' };
  const badEdgeResult = verifyArchitectureModel(badEdgeModel, facts, rootDir);
  assert.equal(badEdgeResult.ok, false);
  assert.match(badEdgeResult.errors[0], /证据模式未在/);

  const driftedFacts = structuredClone(facts);
  driftedFacts.workflows.files.push('src/engine/unregistered-workflow.ts');
  const unmappedResult = verifyArchitectureModel(model, driftedFacts, rootDir);
  assert.equal(unmappedResult.ok, false);
  assert.match(unmappedResult.errors[0], /unregistered-workflow\.ts/);
});

test('generated 协枢组件架构.html stays byte-identical to model + live code facts', async () => {
  const result = await generateArchitectureHtml({ rootDir, check: true });
  assert.equal(result.upToDate, true);
  assert.ok(!/\{\{[a-zA-Z0-9_]+\}\}/.test(result.html), 'must not contain unresolved placeholders');
  assert.match(result.html, /AUTO-GENERATED FILE - DO NOT EDIT DIRECTLY/);
  assert.match(result.html, /4330 直拉空目录一次性只读 CLI/);
});
