import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { includeExecutionSets, reconcileProtection } from '../scripts/quality/baseline-coverage.mjs';

const cli = fileURLToPath(new URL('../scripts/quality/baseline.mjs', import.meta.url));
const repository = 'example/quality';
const file = 'test/protected.test.mjs';
const manifest = {
  schemaVersion: 1, repository, sourceSha: 'b'.repeat(40), components: [{id: 'sender', title: 'Sender'}],
  behaviors: ['brief', 'disconnect'].map(id => ({
    id, feature: 'status', expect: id, version: 1, variant: 'normal', componentIds: ['sender'], interfaces: [],
  })),
  cases: ['brief', 'disconnect'].map(id => ({id, behaviorIds: [id], level: 'L1', file, name: id})),
};
const code = "import test from 'node:test';\ntest('brief', () => {});\ntest('disconnect', () => {});\n";

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'baseline-fixture-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const source = path.join(dir, 'source');
  const candidate = path.join(dir, 'candidate');
  const env = {HOME: dir, PATH: process.env.PATH, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1'};
  const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding: 'utf8', env}).trim();
  const commit = root => {
    git(root, 'add', '.');
    git(root, '-c', 'user.name=Trial', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
    return git(root, 'rev-parse', 'HEAD');
  };
  const write = (root, catalog, text) => {
    writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(catalog));
    writeFileSync(path.join(root, file), text);
    return commit(root);
  };
  mkdirSync(path.join(source, 'test'), {recursive: true});
  git(source, 'init', '-q');
  const origin = 'https://github.com/' + repository + '.git';
  git(source, 'remote', 'add', 'origin', origin);
  writeFileSync(path.join(source, 'fixture.txt'), 'pinned');
  const base = write(source, manifest, code);
  git(dir, 'clone', '-q', '--no-hardlinks', source, candidate);
  git(candidate, 'remote', 'set-url', 'origin', origin);
  const digest = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');
  const run = (verdict, overrides = {}, wholeFiles = false) => {
    const args = {repository, source, base, digest, candidate, catalog: 'manifest.json',
      head: git(candidate, 'rev-parse', 'HEAD'), ...overrides};
    const result = spawnSync(process.execPath,
      [cli, ...(wholeFiles ? ['--whole-files'] : []), ...Object.entries(args).flatMap(([k, v]) => [v].flat().flatMap(value => ['--' + k, value]))], {env, encoding: 'utf8'});
    assert.ok(result.stdout, result.stderr);
    const data = JSON.parse(result.stdout);
    assert.equal(data.verdict, verdict, result.stdout);
    assert.equal(result.status, {unavailable: 2, observed: 0, review: 1, gap: 1}[verdict]);
    return data;
  };
  return {run, write, candidate, source, base, git};
}

test('a candidate cannot shrink its own expected set even when the source branch has advanced', t => {
  const {run, write, candidate, source, base} = fixture(t);
  const filtered = run('observed');
  assert.deepEqual(filtered.passed, ['brief', 'disconnect']);
  assert.equal(filtered.discovered, null);
  const reduced = {...manifest, cases: manifest.cases.slice(1), behaviors: manifest.behaviors.slice(1)};
  for (const root of [source, candidate]) write(root, reduced, code.replace("test('brief', () => {});", ''));
  const gap = run('gap');
  assert.equal(gap.baselineSha, base);
  assert.deepEqual(gap.expected, ['brief', 'disconnect']);
  assert.deepEqual(gap.passed, ['disconnect']);
  assert.ok(gap.findings.some(item => item.code === 'cases-removed' && item.id === 'brief'));
});

test('moving a protected test or changing its body needs review even when every result is green', t => {
  const {run, write, candidate} = fixture(t);
  write(candidate, manifest, code.replace('() => {}', '() => true'));
  assert.equal(run('review').findings[0].code, 'source-changed');
  const moved = structuredClone(manifest);
  moved.cases[0].name = 'renamed';
  write(candidate, moved, code.replace('brief', 'renamed'));
  assert.deepEqual(run('review').passed, ['brief', 'disconnect']);
  moved.cases[0].behaviorIds = ['disconnect'];
  write(candidate, moved, code.replace('brief', 'renamed'));
  assert.ok(run('gap').findings.some(item => item.code === 'case-remapped'));
});

test('missing events and files stay visible even if the other case passes', t => {
  const {run, write, candidate, git} = fixture(t);
  write(candidate, manifest, code.replace('brief', 'other'));
  const missing = run('gap');
  assert.ok(missing.findings.some(item => item.code === 'result-unobserved' && item.id === 'brief'));
  git(candidate, 'rm', '-q', file);
  git(candidate, '-c', 'user.name=Trial', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'remove');
  assert.ok(run('gap').findings.some(item => item.code === 'source-missing'));
});

test('reject unpinned sources, same checkout, foreign origin, stale head and dirty inputs before collection', t => {
  const {run, source, base, candidate, git} = fixture(t);
  for (const invalid of [{base: 'HEAD'}, {base: base.slice(0, 8)}, {digest: '0'.repeat(64)},
    {catalog: '../manifest.json'}, {candidate: source}, {head: '0'.repeat(40)}, {repository: 'other/quality'}]) {
    assert.equal(run('unavailable', invalid).pilotRunId, undefined);
  }
  writeFileSync(path.join(candidate, file), code + '// uncommitted');
  assert.equal(run('unavailable').findings[0].code, 'invalid-candidate');
  writeFileSync(path.join(candidate, file), code);
  git(candidate, 'remote', 'set-url', 'origin', 'https://github.com/other/quality.git');
  assert.equal(run('unavailable').findings[0].code, 'invalid-candidate');
});

test('whole-file discovery retains an omitted test without crediting the reduced candidate selection', t => {
  const {run, write, candidate} = fixture(t);
  const control = run('observed', {}, true);
  for (const field of ['expected', 'discovered', 'selected', 'executed', 'passed']) {
    assert.deepEqual(control[field], ['brief', 'disconnect']);
  }
  assert.deepEqual(control.retestIds, []);
  const reduced = {...manifest, cases: manifest.cases.slice(1)};
  write(candidate, reduced, code);
  const gap = run('gap', {}, true);
  assert.deepEqual(gap.discovered, ['brief', 'disconnect']);
  for (const field of ['selected', 'executed', 'passed']) assert.deepEqual(gap[field], ['disconnect']);
  assert.deepEqual(gap.retestIds, ['brief']);
  assert.ok(gap.findings.some(item => item.code === 'not-selected' && item.id === 'brief'));
  write(candidate, reduced, code.replace("test('brief', () => {});", ''));
  const deleted = run('gap', {}, true);
  assert.deepEqual(deleted.discovered, ['disconnect']);
  assert.ok(deleted.findings.some(item => item.code === 'not-discovered' && item.id === 'brief'));
  assert.deepEqual(deleted.retestIds, ['brief', 'disconnect']);
});

test('discovery, skipped, incomplete, failing and passing events remain distinct under the same selector', t => {
  const {run, write, candidate} = fixture(t);
  for (const [expected, replacement] of [
    ['skip', "test.skip('brief', () => {});"],
    ['todo', "test.todo('brief', () => {});"],
    ['fail', "test('brief', () => { throw new Error('regression'); });"],
    ['incomplete', "test('brief', async t => { await t.test('sub', {skip: true}, () => {}); });"],
    ['ambiguous', "test('brief', () => {}); test('brief', () => {});"],
  ]) {
    write(candidate, manifest, code.replace("test('brief', () => {});", replacement));
    const data = run('gap', {}, true);
    assert.equal(data.discovered.includes('brief'), expected !== 'ambiguous');
    assert.equal(data.executed.includes('brief'), ['fail', 'incomplete'].includes(expected));
    assert.deepEqual(data.passed, expected === 'fail' ? [] : ['disconnect']);
    assert.ok(data.findings.some(item => item.code === 'result-' + expected && item.id === 'brief'));
  }
});

test('a changed expectation or level keeps all passing events but schedules only its affected IDs for review', t => {
  const {run, write, candidate} = fixture(t);
  const current = structuredClone(manifest);
  current.behaviors[1].expect = 'less strict';
  write(candidate, current, code);
  const modified = run('review', {}, true);
  assert.deepEqual(modified.passed, ['brief', 'disconnect']);
  assert.deepEqual(modified.retestIds, ['disconnect']);
  const lowered = structuredClone(manifest);
  lowered.cases[0].level = 'L0';
  write(candidate, lowered, code);
  assert.deepEqual(run('review', {}, true).retestIds, ['brief']);
});

test('reject mixed rounds, conflicting shards and incomplete evidence before crediting any passing ID', () => {
  const binding = {repository, runId: 'local-round', headSha: 'a'.repeat(40), baselineDigest: '1'.repeat(64),
    catalogDigest: '2'.repeat(64), node: process.version, wholeFiles: true};
  const receipt = {...binding, file, success: true, discovered: ['brief', 'disconnect'],
    results: manifest.cases.map(({id}) => ({id, status: 'pass'}))};
  const reconcile = files => reconcileProtection({baseline: manifest, current: manifest, binding, files, differences: []});
  assert.equal(reconcile([receipt]).verdict, 'observed');
  const failedFile = reconcile([{...receipt,success:false}]);
  assert.equal(failedFile.verdict,'gap');
  assert.deepEqual(failedFile.executed,['brief','disconnect']);
  assert.deepEqual(failedFile.passed,[]);
  for (const [reason, files] of [
    ['missing-shard', []],
    ['duplicate-shard', [receipt, receipt]],
    ['unexpected-shard', [{...receipt, file: 'unknown'}]],
    ['stale-run', [{...receipt, runId: 'old-round'}]],
    ['wrong-head', [{...receipt, headSha: 'b'.repeat(40)}]],
    ['wrong-context', [{...receipt, node: 'different'}]],
    ['wrong-context', [{...receipt, repository: 'other/quality'}]],
    ['wrong-context', [{...receipt, catalogDigest: '3'.repeat(64)}]],
    ['wrong-context', [{...receipt, baselineDigest: '4'.repeat(64)}]],
    ['interrupted', [{...receipt, interrupted: true}]],
    ['missing-discovery', [{...receipt, discovered: undefined}]],
    ['invalid-discovery', [{...receipt, discovered: ['brief', 'brief']}]],
    ['invalid-result', [{...receipt, discovered: ['brief']}]],
    ['invalid-result', [{...receipt, results: [receipt.results[0], receipt.results[0]]}]],
    ['invalid-result', [{...receipt, results: [{...receipt.results[0], children: [{status: 'skip'}]}]}]],
    ['missing-result', [{...receipt, results: [receipt.results[1]]}]],
  ]) {
    const result = reconcile(files);
    assert.equal(result.verdict, 'unavailable');
    assert.equal(result.findings[0].code, reason);
    assert.equal(result.discovered, null);
    assert.deepEqual(result.passed, []);
    assert.deepEqual(result.retestIds, ['brief', 'disconnect']);
  }
});

test('trusted watch paths bind fixtures to both commits and flag a changed or deleted input for review', t => {
  const {run, write, candidate, git} = fixture(t);
  const watch = ['fixture.txt', 'manifest.json'];
  const initial = run('observed', {watch});
  assert.deepEqual(initial.watched.map(row => row.file), watch);
  assert.ok(initial.watched.every(row => row.baselineDigest === row.candidateDigest));
  writeFileSync(path.join(candidate, watch[0]), 'different');
  write(candidate, manifest, code);
  assert.equal(run('observed').watched, undefined);
  const modified = run('review', {watch});
  assert.notEqual(modified.watched[0].baselineDigest, modified.watched[0].candidateDigest);
  assert.deepEqual(modified.retestIds, modified.expected);
  assert.deepEqual(modified.findings, []);
  git(candidate, 'rm', '-q', watch[0]);
  write(candidate, manifest, code);
  assert.equal(run('review', {watch}).watched[0].candidateDigest, null);
  symlinkSync('manifest.json', path.join(candidate, watch[0]));
  write(candidate, manifest, code);
  assert.equal(run('unavailable', {watch}).findings[0].code, 'invalid-candidate');
  for (const invalid of ['../fixture.txt', '/fixture.txt', 'test/../fixture.txt', './fixture.txt', 'test', 'unknown']) {
    assert.equal(run('unavailable', {watch: invalid}).findings[0].code, 'invalid-source');
  }
});

test('a summary can recover execution sets only from the matching full round and complete evidence', () => {
  const check = {scenario: 'filtered', runId: 'round', headSha: manifest.sourceSha, verdict: 'gap',
    expected: ['brief', 'disconnect'], passed: ['disconnect'], findings: [{code: 'not-selected', id: 'brief'}]};
  const report = {schemaVersion: 1, mode: 'baseline-shadow', wholeFiles: true, ...check,
    discovered: ['brief', 'disconnect'], selected: ['disconnect'], executed: ['disconnect']};
  const full = includeExecutionSets(check, report);
  assert.deepEqual(full.selected, ['disconnect']);
  assert.deepEqual(full.discovered, ['brief', 'disconnect']);
  assert.deepEqual(includeExecutionSets(full, report), full);
  for (const invalid of [{runId: 'old'}, {headSha: '1'.repeat(40)}, {executed: []}, {selected: []},
    {discovered: null}, {discovered: ['brief']}, {wholeFiles: false}, {findings: []}]) {
    assert.throws(() => includeExecutionSets(check, {...report, ...invalid}));
  }
});
