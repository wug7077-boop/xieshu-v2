import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import ExperimentRecords from '../packages/experiment-records/src/index.mjs';
import { createHandler } from '../packages/experiment-workbench/src/http.mjs';

const projection = (scenario, outcome, extras = {}) => ({
  scenario,
  verdict: 'passed',
  phase: 'awaiting-approval',
  historyStatus: 'available',
  stateStatus: 'available',
  steps: [{ stage: 'candidate-read', outcome, eventId: '12', scheduledEventId: '8', iteration: 1, sha: 'a'.repeat(40) }],
  layerTrace: { coverage: 'history', rows: [{ title: 'large evidence payload' }] },
  ...extras,
});

test('批量跨轮比较每侧只读一次并只返回导航投影', async () => {
  const left = { manifest: { sides: { candidate: { scenarios: {
    alpha: projection('alpha', 'candidate-observed'),
    removed: projection('removed', 'candidate-observed'),
  } } } } };
  const right = { manifest: { sides: { candidate: { scenarios: {
    alpha: projection('alpha', 'candidate-observed', { phase: 'merged' }),
    added: projection('added', 'candidate-observed'),
  } } } } };
  const calls = [];
  const service = {
    async read(key) { calls.push(key); return key === 'left' ? left : right; },
  };
  const result = await ExperimentRecords.prototype.compareAll.call(service, 'left', 'right');

  assert.deepEqual(calls.sort(), ['left', 'right']);
  assert.deepEqual(Object.keys(result.scenarios).sort(), ['added', 'alpha', 'removed']);
  assert.equal(result.scenarios.alpha.comparison.status, 'changed');
  assert.equal(result.scenarios.alpha.comparison.firstDifference.index, 1);
  assert.equal(result.scenarios.removed.current, null);
  assert.equal(result.scenarios.removed.comparison.status, 'incomparable');
  assert.equal(result.scenarios.added.previous, null);
  assert.equal(result.scenarios.added.comparison.status, 'incomparable');
  assert.deepEqual(result.scenarios.alpha.previous.steps, [{
    stage: 'candidate-read', outcome: 'candidate-observed', eventId: '12',
    scheduledEventId: '8', iteration: 1,
  }]);
  assert.equal('layerTrace' in result.scenarios.alpha.previous, false);
});

test('工作台注册场景目录脚本并提供无场景参数的批量比较路由', async (t) => {
  let origin;
  const server = createServer((req, res) => createHandler({
    async compareAll(left, right) { return { scenarios: {}, left, right }; },
    async compare(left, right, scenario) { return { previous: null, current: null, comparison: { status: 'incomparable' }, left, right, scenario }; },
  }, origin)(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  origin = `http://127.0.0.1:${server.address().port}`;
  const url = origin + '/xieshu/experiments/';
  const script = await fetch(url + 'scenario-list.js');
  assert.equal(script.status, 200);
  assert.match(await script.text(), /renderScenarioList/);
  const comparison = await fetch(url + 'api/compare/base-key/candidate-key');
  assert.deepEqual(await comparison.json(), {
    scenarios: {}, left: 'base-key', right: 'candidate-key',
  });
  const single = await fetch(url + 'api/compare/base-key/candidate-key/alpha');
  assert.equal(single.status, 200);
  assert.deepEqual(await single.json(), {
    previous: null, current: null, comparison: { status: 'incomparable' },
    left: 'base-key', right: 'candidate-key', scenario: 'alpha',
  });
});
