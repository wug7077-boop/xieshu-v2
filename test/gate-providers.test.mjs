import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { defineGate, gateCatalogEntry, loadGateProviders, overallStatus, providerDirectories, timings, vocabulary, worstStatus } from '../src/control/gate-providers/index.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('provider 声明校验时机、双语名称与探针能力', () => {
  const gate = defineGate({id: 'unit', name: 'Unit gate · 单测门禁', purpose: '验证声明',
    timings: [{at: 'commit', effect: '拒绝提交', records: '事件'}], health() {}, smoke() {}});
  const entry = gateCatalogEntry(gate);
  assert.equal(entry.timings[0].label, timings.commit);
  assert.deepEqual(entry.capabilities, {health: true, smoke: true});
  assert.equal(entry.health, undefined);
  assert.throws(() => defineGate({id: 'bad', name: 'no chinese', purpose: 'x', timings: [{at: 'commit', effect: 'x', records: 'x'}]}),
    /英文 · 中文/);
  assert.throws(() => defineGate({id: 'bad', name: 'Bad · 名称', purpose: 'x', timings: [{at: 'deploy', effect: 'x', records: 'x'}]}),
    /执行时机/);
});

test('总状态不让已验证生效盖住不确定的结果', () => {
  assert.equal(worstStatus('healthy', 'pending'), 'pending');
  assert.equal(worstStatus('healthy', 'unknown', 'disabled'), 'unknown');
  assert.equal(worstStatus('healthy', 'invalid'), 'invalid');
  assert.equal(vocabulary.status.healthy, 'Verified · 已验证生效');
  // 按本单配置关闭的门禁以 inactive 标明，不拉低总状态；没有可计入的门禁时总状态不可用。
  const closed = {status: 'disabled', inactive: true};
  assert.equal(overallStatus({'staged-diff': {status: 'pending'}, 'allowed-paths': closed}), 'pending');
  assert.equal(overallStatus({'allowed-paths': closed, 'block-direct-push': {status: 'invalid'}}), 'invalid');
  assert.equal(overallStatus({'allowed-paths': closed}), 'unavailable');
});

test('内置与追加目录中的 provider 都能被发现，无需改动路由', async () => {
  const directory = path.join(root, 'test/fixtures/gate-provider');
  assert.deepEqual(providerDirectories('/one' + path.delimiter + '/two'), ['/one', '/two']);
  const gates = await loadGateProviders([directory]);
  const ids = gates.map(gate => gate.id);
  assert.deepEqual(ids.toSorted(), ['agent-stop-guard', 'allowed-paths', 'block-direct-push', 'failing-gate', 'fixture-gate', 'sensitive-path', 'staged-diff']);
  // 内置门禁都能诊断：一般路径模式由 allowed-paths 的探针自行报告关闭。
  assert.deepEqual((await loadGateProviders([])).map(gate => [gate.id, gate.status,
    gateCatalogEntry(gate).timings.map(use => use.at)]), [
    ['agent-stop-guard', 'ready', ['submit']], ['allowed-paths', 'ready', ['commit', 'publish']], ['block-direct-push', 'ready', ['publish']],
    ['sensitive-path', 'ready', ['commit', 'publish']], ['staged-diff', 'ready', ['commit']]]);
  const fixture = gates.find(gate => gate.id === 'fixture-gate');
  assert.equal(fixture.status, 'ready');
  assert.equal(gateCatalogEntry(fixture).source, undefined, '目录项不外露本地路径');
  assert.equal((await fixture.smoke()).verdict, 'passed');
  const failing = gates.find(gate => gate.id === 'failing-gate');
  await assert.rejects(() => failing.health(), /fixture health unavailable/);
  await assert.rejects(() => failing.smoke(), /fixture smoke failed/);
  const missing = await loadGateProviders([path.join(directory, 'absent')]);
  assert.equal(missing.at(-1).status, 'unavailable');
});
