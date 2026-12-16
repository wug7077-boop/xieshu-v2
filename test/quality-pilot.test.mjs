import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeBusinessBaseline } from '@xieshu-v2/quality-center/records';
import { compareCatalogs, validateCatalog } from '../scripts/quality/catalog.mjs';

const read = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
const xieshu = read('../scripts/quality/pilots/xieshu.json');
const tunnel = read('../scripts/quality/pilots/tunnel.json');

test('both pilot catalogs resolve stable IDs and keep the missing sequential check visible', () => {
  const nodes = read('../docs/explanation/design/architecture-model.json').nodes;
  for (const component of xieshu.components) assert.ok(nodes.some(node => node.id === component.id));
  assert.deepEqual(compareCatalogs(xieshu, xieshu), {changes: [], unmapped: []});
  assert.deepEqual(compareCatalogs(tunnel, tunnel), {changes: [], unmapped: ['preset.late-update']});
  assert.throws(() => compareCatalogs(xieshu, tunnel), /Repository mismatch/);
});

test('changing a locator preserves identity, deleting one case cannot be offset by adding another', () => {
  const next = structuredClone(xieshu);
  next.cases[0].name = 'renamed';
  next.cases[1].id = 'replacement';
  next.cases[2].behaviorIds = ['sender.pending'];
  next.behaviors[0].version++;
  const {changes, unmapped} = compareCatalogs(xieshu, next);
  assert.deepEqual(changes.map(row => [row.change, row.id]), [
    ['modified', 'sender.pending'], ['modified', 'wake.brief'], ['removed', 'wake.overdue'],
    ['modified', 'wake.disconnect'], ['added', 'replacement'],
  ]);
  assert.deepEqual(unmapped, ['sender.reconnect']);
  const empty = {...next, cases: []};
  assert.equal(compareCatalogs(xieshu, empty).changes.filter(row => row.change === 'removed').length, 4);
  assert.throws(() => compareCatalogs(empty, empty), /Empty baseline/);
});

test('invalid revisions, duplicate IDs, ambiguous selectors and dangling references fail before execution', () => {
  for (const mutate of [
    c => c.schemaVersion++, c => c.sourceSha = 'abc', c => c.behaviors[0].version = 0,
    c => c.components.push(c.components[0]), c => c.cases.push({...c.cases[0], id: 'alias'}),
    c => c.cases[0].file = 'test/../outside.test.js', c => c.cases[0].behaviorIds = [],
    c => c.cases[0].behaviorIds.push('unknown'), c => c.behaviors[0].componentIds = ['unknown'],
  ]) {
    const catalog = structuredClone(xieshu);
    mutate(catalog);
    assert.throws(() => validateCatalog(catalog));
  }
});

test('real Node events distinguish pass, missing, duplicate, skipped, todo and failing tests', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'quality-pilot-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const root = path.join(dir, 'repo');
  mkdirSync(path.join(root, 'test'), {recursive: true});
  const env = {...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull};
  for (const key of ['NODE_TEST_CONTEXT', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete env[key];
  const git = (...args) => execFileSync('git', args, {cwd: root, env, encoding: 'utf8'}).trim();
  git('init', '-q');
  git('remote', 'add', 'origin', 'https://github.com/' + xieshu.repository + '.git');
  const file = 'test/literal.test.mjs';
  writeFileSync(path.join(root, file), [
    "import test from 'node:test';",
    "test('a+b (v1)', () => {});",
    "test('aaab v1', () => { throw new Error('unescaped pattern'); });",
    "test('twice', () => {}); test('twice', () => {});",
    "test.skip('skipped'); test.todo('pending');",
    "test('parent A', async t => { await t.test('child', {skip: true}, () => {}); });",
    "test('parent B', async t => { await t.test('child', {todo: true}, () => {}); });",
    "test('parent C', async t => { await t.test('child', () => {}); });",
    "test('broken', () => { throw new Error('expected failure'); });",
  ].join('\n'));
  git('add', 'test');
  git('-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid', 'commit', '-qm', 'fixture');
  const headSha = git('rev-parse', 'HEAD');
  const run = (names, change = () => {}) => {
    const catalog = {...xieshu, sourceSha: headSha, cases: names.map((name, i) => ({
      id: 'case-' + i, file, name, level: 'L1', behaviorIds: xieshu.behaviors.map(b => b.id),
    }))};
    const baseline = path.join(dir, 'baseline.json');
    const current = path.join(dir, 'catalog.json');
    writeFileSync(baseline, JSON.stringify(catalog));
    change(catalog);
    writeFileSync(current, JSON.stringify(catalog));
    const cli = fileURLToPath(new URL('../scripts/quality/pilot.mjs', import.meta.url));
    const result = spawnSync(process.execPath, [cli, '--root', root, '--baseline', baseline, '--catalog', current],
      {env, encoding: 'utf8'});
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.headSha, headSha);
    assert.equal(result.status, report.summary.needsReview ? 1 : 0);
    return report;
  };
  const good = run(['a+b (v1)']);
  assert.deepEqual(good.summary, {baseline: 1, requested: 1, passed: 1, needsReview: false});
  const missing = run(['removed from source']);
  assert.equal(missing.files[0].success, true);
  assert.equal(missing.files[0].results[0].status, 'unobserved');
  assert.equal(missing.summary.needsReview, true);
  const mixed = run(['a+b (v1)', 'twice', 'skipped', 'pending', 'broken']);
  assert.deepEqual(mixed.files[0].results.map(result => result.status), ['pass', 'ambiguous', 'skip', 'todo', 'fail']);
  assert.equal(mixed.summary.passed, 1);
  const nested = run(['parent A', 'parent B', 'parent C']);
  assert.deepEqual(nested.files[0].results.map(r => r.status), ['incomplete', 'incomplete', 'pass']);
  assert.deepEqual(nested.files[0].results.slice(0, 2).map(r => r.children[0].status), ['skip', 'todo']);
  assert.equal(nested.summary.passed, 1);
  assert.equal(nested.summary.needsReview, true);
  const deleted = run(['a+b (v1)', 'removed'], catalog => catalog.cases.pop());
  assert.equal(deleted.changes[0].id, 'case-1');
  assert.equal(deleted.summary.needsReview, true);
  const absent = run(['a+b (v1)'], catalog => catalog.cases[0].file = 'test/not-found.test.js');
  assert.equal(absent.files[0].error, 'ENOENT');
  assert.equal(absent.files[0].results[0].status, 'unobserved');
});

test('试点业务基线固定合入后的五项功能、二十二个行为和七十三条原始测试定位', () => {
  const catalog = read('../scripts/quality/pilots/v2-pilot.json');
  validateCatalog(catalog);
  const baseline = normalizeBusinessBaseline(read('../scripts/quality/pilots/v2-pilot-business-v1.json'));
  assert.equal(baseline.repository, catalog.repository);
  assert.equal(baseline.sourceSha, '59fabf9fecd4209f4e9d9975061d118a43b0f18e');
  assert.equal(baseline.features.length, 5);
  assert.equal(baseline.cases.length, 73);
  assert.deepEqual(baseline.cases, catalog.cases.map(({id,file,name,level})=>({id,file,name,level})));
  const requirements = baseline.features.flatMap(f=>f.requirements);
  assert.equal(requirements.length, 22);
  assert.equal(catalog.behaviors.length, requirements.length);
  for (const b of catalog.behaviors) {
    const row = requirements.find(item=>item.behaviorId===b.id);
    assert.equal(row.expect,b.expect);
    assert.equal(row.version,b.version);
    assert.deepEqual(row.interfaces,b.interfaces);
    assert.deepEqual(row.componentIds,b.componentIds);
    assert.deepEqual(row.caseIds,catalog.cases.filter(c=>c.behaviorIds.includes(b.id)).map(c=>c.id));
  }
  const average = baseline.features.find(f=>f.id==='average');
  assert.equal(average.priority,'critical');
  assert.deepEqual(average.requirements.find(r=>r.behaviorId==='average.close').caseIds,['pilot.average.close']);
});
