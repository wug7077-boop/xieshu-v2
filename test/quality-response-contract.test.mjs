import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const catalog = 'scripts/quality/pilots/xieshu-protected.json';
const contract = 'examples/quality/responses/orca-terminal.json';
const bytes = file => readFileSync(path.join(root, file));
const reviewed = 'a5fb3ffddf30c2d1c3ac0ccee2bb57cf7eb1ab032bff820c1854b90026bf27b1';

function run(t, edit = () => {}, hash = reviewed) {
  const receipt = JSON.parse(bytes('examples/quality/responses/terminal-fixture.json'));
  edit(receipt);
  const dir = mkdtempSync(path.join(tmpdir(), 'quality-response-'));
  t.after(() => rmSync(dir, {force:true, recursive:true}));
  const input = path.join(dir, 'receipt.json');
  writeFileSync(input, JSON.stringify(receipt));
  const result = spawnSync(process.execPath, ['scripts/quality/verify-response.mjs',
    '--catalog',catalog,'--contract',contract,'--digest',hash,'--receipt',input], {cwd:root, encoding:'utf8'});
  assert.equal(result.stderr, '');
  return {code:result.status, ...JSON.parse(result.stdout)};
}

test('独立约定核对接口返回字段，输出限定到真实清单使用方且不回显响应', t => {
  const report = run(t, receipt => {receipt.response.secret = 'do-not-echo';});
  assert.equal(report.code, 0);
  assert.equal(report.verdict, 'matched');
  assert.equal(report.source, 'fixture');
  assert.deepEqual(report.componentIds, ['orcaWt','wakegw']);
  assert.deepEqual(report.behaviorIds, ['sender.terminal']);
  assert.deepEqual(report.retestIds, ['sender.terminal.contract']);
  assert.equal(report.contractDigest, reviewed);
  assert.ok(!JSON.stringify(report).includes('do-not-echo'));
});

test('同一消费约定下缺字段和字段类型改变分别定位，额外字段不触发偏差', t => {
  const report = run(t, receipt => {
    receipt.source = 'recorded';
    const {terminal} = receipt.response.result;
    delete terminal.worktreeId;
    terminal.connected = 'true';
    terminal.leafId = null;
    terminal.additional = 'not-required';
  });
  assert.equal(report.code, 1);
  assert.equal(report.verdict, 'mismatch');
  assert.equal(report.source, 'recorded');
  assert.deepEqual(report.checks.filter(row => row.status !== 'matched'), [
    {field:'result.terminal.worktreeId', expected:'string', status:'missing'},
    {field:'result.terminal.leafId', expected:'string', actual:'null', status:'type-changed'},
    {field:'result.terminal.connected', expected:'boolean', actual:'string', status:'type-changed'},
  ]);
  assert.deepEqual(report.retestIds, ['sender.terminal.contract']);
});

test('拒绝未固定约定、错仓、错提交、错接口和缺失来源，不向外转发原始回执', t => {
  const wrong = run(t, undefined, '0'.repeat(64));
  assert.equal(wrong.code, 2);
  assert.equal(wrong.reason, 'untrusted-contract');
  for (const patch of [{repository:'local/other'}, {headSha:'a'.repeat(40)}, {interfaceId:'other'},
    {source:null}, {providerVersion:''}, {observedAt:'now'}]) {
    const report = run(t, receipt => Object.assign(receipt, patch));
    assert.equal(report.code, 2);
    assert.equal(report.verdict, 'unavailable');
    assert.equal(report.checks, undefined);
  }
});
