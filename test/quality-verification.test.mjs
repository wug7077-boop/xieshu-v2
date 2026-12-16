import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { normalizeVerification } from '../packages/quality-center/src/verification.mjs';

const root = new URL('../', import.meta.url);
const fixture = JSON.parse(execFileSync(process.execPath, ['scripts/quality/verify-response.mjs',
  '--catalog','scripts/quality/pilots/xieshu-protected.json',
  '--contract','examples/quality/responses/orca-terminal.json',
  '--digest','a5fb3ffddf30c2d1c3ac0ccee2bb57cf7eb1ab032bff820c1854b90026bf27b1',
  '--receipt','examples/quality/responses/terminal-fixture.json'], {cwd:root}));

test('响应结构可重复导入，回读仅保留约定字段、类型、来源与复测定位', () => {
  const data = structuredClone(fixture);
  data.response = {secret:'sensitive'};
  data.checks[1].body = 'sensitive';
  const stored = normalizeVerification(data);
  assert.deepEqual(stored, fixture);
  assert.deepEqual(normalizeVerification(JSON.parse(JSON.stringify(stored))), stored);
  assert.ok(!JSON.stringify(stored).includes('sensitive'));
});

test('拒绝假匹配、伪造来源、非法键、缺少项或重复项，偏差仍能回读', () => {
  const changed = structuredClone(fixture);
  changed.checks[0] = {field:'ok', expected:'boolean', status:'missing'};
  changed.checks[1].actual = 'array';
  changed.checks[1].status = 'type-changed';
  changed.verdict = 'mismatch';
  assert.deepEqual(normalizeVerification(changed), changed);
  for (const patch of [
    {source:'production'}, {schemaVersion:2}, {repository:'../other'}, {headSha:'1234'},
    {runId:'bad/uuid'}, {startedAt:'now'}, {observedAt:'invalid'}, {contractDigest:'bad'},
    {componentIds:['orphan','orphan']}, {retestIds:['../item']}, {mode:'other'},
    {checks:[]}, {checks:[fixture.checks[0],fixture.checks[0]]}, {verdict:'mismatch'},
    {checks:changed.checks}, {checks:[{...fixture.checks[0],actual:'raw value'}]},
    {checks:[{...fixture.checks[0],field:'result.__proto__.id'}]},
    {checks:[{...fixture.checks[0],field:'foo/bar'}]},
    {checks:[{...fixture.checks[0],status:'type-changed'}],verdict:'mismatch'},
    {checks:[{...fixture.checks[0],actual:'string'}]},
  ]) assert.throws(() => normalizeVerification({...fixture,...patch}));
});

// The archive is fixed. These checks exercise the six evidence relationships
// without requiring the external project's Git database or compiler in CI.
const store = 'dist/environment-store.js', service = 'dist/scene-environment-plugin.js';
const original = 'caf8e53cca0d0fb7231590a706d5505a98f184abcd2a8b15d7db2e396ffc5862';
const late = '38aa5f4341d7152ecf019d6bbead58869a5dcdabecd260259c32e266fa9207d6';
const weak = '7c52d0bdcbf1cd1d99441ab13b7782f6d4d4f7f47a9a33ef041a1e3b20e2c396';
function assertions() {
  const startedAt = '2026-12-06T00:00:00.000Z';
  const check = (id, target, expected, hits, testDigest, impl) => ({
    id, target, startedAt, runId:'run-' + id, expected, hits, testDigest, implementationDigest:impl.repeat(64),
    status:expected, exitCode:expected === 'detected' ? 1 : 0,
    ...(expected === 'detected' ? {difference:{actual:400, expected:409}} : {}),
  });
  return {schemaVersion:1, mode:'assertion-experiment', node:'v24.19.0', compiler:'5.9.3',
    repository:'wug7077-boop/dsh-tunnel-view', headSha:'fac7ad459803293836efb859b9d10aae13e57f3e',
    source:'local-git-archive', startedAt, runId:'trial', interfaceId:'saveOriginal',
    catalogDigest:'0f877817bc2dc4641a60e69d64240ee1749672c6636b8f83adc38aa8080f4de0',
    testDigest:original, lockDigest:'1'.repeat(64), installedLockDigest:'2'.repeat(64),
    componentIds:['environment'], behaviorIds:['preset.concurrent','preset.late-update'],
    retestIds:['preset.concurrent-save'], mutation:{from:409,to:400}, verdict:'reproduced',
    checks:[
      check('control',null,'passed',0,original,'a'),
      check('store-exact',store,'detected',1,original,'b'),
      check('store-weak',store,'survived',1,weak,'b'),
      check('service-existing',service,'not-reached',0,original,'c'),
      check('service-late',service,'detected',1,late,'c'),
      check('service-restored',null,'passed',0,late,'a'),
    ]};
}

test('故障注入回读保留对照和来源，清除未审核字段，变异和断言必须成对一致', () => {
  const source = assertions();
  const input = structuredClone(source);
  input.selector = {name:'raw output'};
  input.checks[1].difference.stack = 'stack trace';
  input.checks[2].stdout = 'payload';
  assert.deepEqual(normalizeVerification(normalizeVerification(input)), source);
  for (const mutate of [
    data => data.checks.pop(),
    data => { data.source = 'fixture'; },
    data => { data.repository = 'local/other'; },
    data => { data.checks[0].id = 'unexpected'; },
    data => { data.checks[1].hits = 0; },
    data => { data.checks[2].testDigest = original; },
    data => { data.checks[2].implementationDigest = 'e'.repeat(64); },
    data => { data.checks[3].hits = 1; },
    data => { data.checks[4].difference.actual = 500; },
    data => { data.checks[5].runId = 'run-control'; },
    data => { data.checks[5].exitCode = 1; },
    data => { data.mutation.from = 403; },
    data => { data.verdict = 'mismatch'; },
  ]) {
    const data = assertions();
    mutate(data);
    assert.throws(() => normalizeVerification(data));
  }
  const mismatch = assertions();
  Object.assign(mismatch.checks[3], {status:'survived', hits:1});
  assert.throws(() => normalizeVerification(mismatch));
  mismatch.verdict = 'mismatch';
  assert.deepEqual(normalizeVerification(mismatch), mismatch);
});
