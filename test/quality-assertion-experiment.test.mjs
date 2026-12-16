import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAssertionTrials } from '../scripts/quality/assertion-experiment.mjs';

// A small program exercises the experiment itself without another checkout.
// Only the CLI run against the pinned Git archive can claim tunnel evidence.
const selector = {file:'test/fixture.test.mjs', name:'concurrent update'};
function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'assertion-test-'));
  t.after(() => rmSync(dir, {force:true, recursive:true}));
  for (const folder of ['test','dist']) mkdirSync(path.join(dir, folder));
  writeFileSync(path.join(dir, 'dist/environment-store.js'), `
    class HttpDomainError extends Error { constructor(status){super(); this.status = status} }
    let saved = false;
    export async function store() {
      if (saved) throw new HttpDomainError(409, '预设修订已更新，请刷新后重试。');
      saved = true;
    }
  `);
  writeFileSync(path.join(dir, 'dist/scene-environment-plugin.js'), `
    import {store} from './environment-store.js';
    class HttpDomainError extends Error { constructor(status){super(); this.status = status} }
    let changed = false;
    export async function update() {
      if (changed) throw new HttpDomainError(409, '预设修订已更新。草稿未保存，请核对最新修订。');
      await store();
      changed = true;
    }
  `);
  writeFileSync(path.join(dir, selector.file), `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    import {update} from '../dist/scene-environment-plugin.js';
    test('concurrent update', async () => {
      const simultaneous = await Promise.allSettled([update(), update()]);
      assert.equal(simultaneous[1].reason.status, 409)
    });
  `);
  return dir;
}

test('同一变异分辨精确断言、命中后放过、未触达和补断言后恢复', t => {
  const dir = fixture(t);
  const original = readFileSync(path.join(dir, selector.file), 'utf8');
  const rows = runAssertionTrials(dir, selector);
  assert.deepEqual(rows.map(row => [row.id,row.status,row.hits]), [
    ['control','passed',0], ['store-exact','detected',1], ['store-weak','survived',1],
    ['service-existing','not-reached',0], ['service-late','detected',1], ['service-restored','passed',0],
  ]);
  assert.deepEqual(rows[1].difference, {actual:400,expected:409});
  assert.equal(rows[1].implementationDigest, rows[2].implementationDigest);
  assert.equal(rows[3].implementationDigest, rows[4].implementationDigest);
  assert.equal(rows[4].testDigest, rows[5].testDigest);
  assert.equal(rows[5].implementationDigest, rows[0].implementationDigest);
  assert.equal(readFileSync(path.join(dir, selector.file), 'utf8'), original);
});

test('未命中的断言和不唯一的故障注入位置均不能证明检出变异', t => {
  const dir = fixture(t);
  const source = path.join(dir, 'dist/environment-store.js');
  const input = readFileSync(source, 'utf8');
  writeFileSync(source, input + "\n// new HttpDomainError(409, '预设修订已更新，请刷新后重试。')\n");
  assert.throws(() => runAssertionTrials(dir, selector), /mutation-site-mismatch/);
  writeFileSync(source, input);
  const rows = runAssertionTrials(dir, {...selector, name:'not registered'});
  assert.ok(rows.every(row => row.status === 'unavailable'));
});
