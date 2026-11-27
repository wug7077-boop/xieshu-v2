import assert from 'node:assert/strict';
import test from 'node:test';
import { smokeStopGuard } from '../src/control/stop-guard-smoke.mjs';

test('Stop diagnostics run the production entry against registered and unregistered worktrees', async () => {
  const result = await smokeStopGuard();
  assert.equal(result.verdict, 'passed', JSON.stringify(result.cases));
  assert.deepEqual(result.cases.map(row => [row.case, row.actual]), [
    ['脏工作树阻断', 'hit'],
    ['XIESHU_BLOCKED 在脏树放行', 'miss'],
    ['候选末行格式错误阻断', 'hit'],
    ['候选 SHA 漂移阻断', 'hit'],
    ['合规候选放行', 'miss'],
    ['未登记项目的绑定树放行', 'miss'],
  ]);
});
