import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditProject } from '@xieshu-v2/quality-center/governance';
import { compareInterfaces, normalizeObservation } from '@xieshu-v2/quality-center/interfaces';

const catalog = JSON.parse(readFileSync(new URL('../scripts/quality/pilots/xieshu.json', import.meta.url)));
const id = 'orca orchestration run-create';
const snapshot = (override = {}) => ({
  schemaVersion: 1, repository: catalog.repository, observedAt: '2026-11-30T00:00:00.000Z',
  interfaces: [{id, componentIds: ['orcaRun'], version: '1.0.0', available: true, flags: ['--json', '--from'],
    required: ['--from'], usage: 'Usage: ' + id + ' [--json] --from <handle>', helpDigest: 'a'.repeat(64),
    ...override}],
});

test('component interface lookup deduplicates consumers and traces explicit behaviors to cases', () => {
  const rows = compareInterfaces(catalog, null, snapshot());
  const run = rows.find(row => row.id === id);
  assert.equal(run.status, 'first');
  assert.equal(run.dependency, null);
  assert.deepEqual(run.componentIds, ['orcaRun']);
  assert.deepEqual(run.behaviorIds, ['run.request-id']);
  assert.deepEqual(run.caseIds, ['orca.run-create.receipt']);
  const health = rows.find(row => row.id === 'senderHealth');
  assert.deepEqual(health.componentIds, ['bus4330', 'wakegw']);
  assert.equal(health.caseIds.length, 3);
  assert.equal(health.status, 'unknown');
  const other = snapshot({id: 'local service', componentIds: ['wakegw']});
  assert.deepEqual(compareInterfaces(catalog, null, other).find(row => row.id === 'local service').caseIds, []);
});

test('version, metadata, missing dependencies, failed and absent observations remain distinct', () => {
  const compare = next => compareInterfaces(catalog, snapshot(), next).find(row => row.id === id);
  assert.equal(compare(snapshot({flags: ['--from', '--json']})).status, 'unchanged');
  assert.equal(compare(snapshot({version: '2.0.0'})).status, 'version-only');
  const docs = compare(snapshot({helpDigest: 'b'.repeat(64)}));
  assert.equal(docs.helpChanged, true);
  assert.equal(docs.status, 'changed');
  const flags = compare(snapshot({flags: ['--other', '--from']}));
  assert.equal(flags.status, 'changed');
  assert.deepEqual(flags.added, ['--other']);
  assert.deepEqual(flags.removed, ['--json']);
  const loss = compare(snapshot({version: '2.0.0', flags: ['--json']}));
  assert.equal(loss.status, 'missing');
  assert.deepEqual(loss.missing, ['--from']);
  const failed = compare(snapshot({available: false, flags: [], usage: '', helpDigest: null}));
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.removed, []);
  assert.deepEqual(failed.missing, []);
  const absent = compare(null);
  assert.equal(absent.status, 'unknown');
  assert.equal(absent.previousAt, snapshot().observedAt);
  assert.equal(absent.observedAt, null);
});

test('observation boundaries reject ambiguous or cross-project input and omit unrelated data', () => {
  const raw = {...snapshot({environment: 'private'}), stderr: 'private'};
  assert.ok(!JSON.stringify(normalizeObservation(raw, catalog.repository)).includes('private'));
  for (const invalid of [
    {...raw, repository: 'another/project'}, {...raw, schemaVersion: 2}, {...raw, observedAt: 'yesterday'},
    {...raw, interfaces: [...raw.interfaces, ...raw.interfaces]}, snapshot({flags: [false]}),
    snapshot({componentIds: []}), snapshot({dependency: ['Orca CLI']}), snapshot({version: ['1.0.0']}), snapshot({helpDigest: 'short'}),
    snapshot({available: false}), snapshot({available: 'false'}),
  ]) {
    assert.throws(() => compareInterfaces(catalog, null, invalid));
    assert.throws(() => compareInterfaces(catalog, invalid, raw));
  }
});

test('Orca adapter only requests version and six help pages, isolates errors and never returns raw streams', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'quality-interfaces-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const fake = path.join(root, 'orca.mjs');
  writeFileSync(fake, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(process.env.LOG, args.join(' ') + '\\n');
if (args[0] === '--version') console.log('1.2.3');
else if (args[1] === 'models') { console.error('private failure'); process.exitCode = 1; }
else {
  const options = ['  --from <handle>', '  --json', '  --environment <id>', '  --objective <text>', '  --full'];
  if (args[1] === 'send') options.push('  --type <type> status, handoff');
  const executable = args[1] === 'show' ? 'orca-ide' : args[1] === 'send' ? 'orca-dev' : 'orca';
  console.log('Usage: ' + executable + ' ' + args.slice(0, 2).join(' ') + ' [--json] --from <handle> [--item <n> [--file <path>]...]');
  console.log('Unrelated private example /home/user');
  console.log('Options:');
  console.log(options.join('\\n'));
}
`, {mode: 0o755});
  const log = path.join(root, 'args');
  const cli = fileURLToPath(new URL('../scripts/quality/observe-interfaces.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli], {
    env: {...process.env, ORCA_CLI_COMMAND: fake, LOG: log}, encoding: 'utf8',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    '--version', 'agent models --help', 'terminal show --help', 'orchestration run-create --help',
    'orchestration request-show --help', 'orchestration inbox --help', 'orchestration send --help',
  ]);
  assert.doesNotMatch(result.stderr + result.stdout, /private|\/home\/user/);
  const report = JSON.parse(result.stdout);
  const prior = {catalog,observation:report,runId:'failed'};
  const gap = findings=>findings.find(f=>f.id==='interface.observation');
  assert.ok(gap(auditProject(prior).findings));
  assert.equal(gap(auditProject({catalog,runId:'omitted'},prior).findings).state,'open');
  const rows = compareInterfaces(catalog, null, report);
  assert.equal(rows.find(row => row.id === id).status, 'first');
  assert.equal(rows.find(row => row.id === id).dependency, 'Orca CLI');
  assert.ok(rows.find(row => row.id === id).usage.includes('[--item <n> [--file <path>]...]'));
  assert.ok(rows.find(row => row.id === 'orca terminal show').usage.startsWith('Usage: orca terminal show '));
  assert.equal(rows.find(row => row.id === 'orca agent models').status, 'failed');
  assert.ok(rows.find(row => row.id === 'orca orchestration send').flags.includes('--type=handoff'));
});
