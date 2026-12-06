import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import '../packages/experiment-workbench/client/layer-comparison.js';

const compare = globalThis.compareExperimentLayer;
const trace = (rows, extra = {}) => ({ coverage: 'history', verdict: 'passed', phase: 'merged', rows, ...extra });

test('compares stable behavior while ignoring run, event, retry, time, URL, and repository noise', () => {
  const left = trace([{ layer: 'domain', stage: 'ci-check', outcome: 'passed', evidence: 'history',
    input: { candidateSha: 'a'.repeat(40), pr: 23, attempt: 1, scheduledEventId: '8', repositoryPath: '/tmp/run-a', timerSeconds: 60 },
    output: { verdict: 'passed', checkUrl: 'https://github.com/acme/runs/1', elapsedMs: 1200, workflowId: 'run-a' },
  }]);
  const right = trace([{ layer: 'domain', stage: 'ci-check', outcome: 'passed', evidence: 'history',
    input: { candidateSha: 'a'.repeat(40), pr: 23, attempt: 7, scheduledEventId: '800', repositoryPath: '/tmp/run-b', timerSeconds: 60 },
    output: { verdict: 'passed', checkUrl: 'https://github.com/acme/runs/2', elapsedMs: 9800, workflowId: 'run-b' },
  }]);
  assert.equal(compare(left, right, 'domain').status, 'same');
  right.rows[0].input.candidateSha = 'b'.repeat(40);
  assert.equal(compare(left, right, 'domain').status, 'changed', 'candidate SHA is semantic evidence');
});

test('reports a child gate difference and returns original rows for navigation', () => {
  const leftRow = { layer: 'pattern', stage: 'candidate-validation', title: '候选校验', outcome: '检查完成', evidence: 'adapter',
    children: [{ stage: 'approval-gate', outcome: 'passed', verdict: 'passed', decision: '规则匹配', output: { approved: true } }] };
  const rightRow = { ...leftRow, children: [{ ...leftRow.children[0], outcome: 'failed', verdict: 'failed', output: { approved: false } }] };
  const result = compare(trace([leftRow]), trace([rightRow]), 'pattern');
  assert.equal(result.status, 'changed');
  assert.equal(result.index, 0);
  assert.equal(result.detailIndex, 0);
  assert.equal(result.left, leftRow);
  assert.equal(result.right, rightRow);
  assert.equal(result.left.title, '候选校验');
});

test('compares gate semantics across Runs and keeps original keys for drill-down', () => {
  const effect = key => ({layer: 'pattern', stage: 'initial-push', outcome: 'pass', evidence: 'history',
    input: {operationKey: key, round: 1, candidateSha: 'a'.repeat(40)}});
  const status = {layer: 'engine', stage: 'delivery-transition', outcome: 'recorded', evidence: 'history', technical: true};
  const left = trace([status, effect('delivery-gate:' + '1'.repeat(64)),
    {layer: 'engine', stage: 'issue-intake', outcome: 'registered', evidence: 'intake'},
    {layer: 'domain', stage: 'ci-check', outcome: 'pass', evidence: 'history'}]);
  const right = structuredClone(left);
  right.rows[1].input.operationKey = 'delivery-gate:' + '2'.repeat(64);
  right.rows[2].evidence = 'history';
  right.rows.shift();
  for (const layer of ['all', 'workflow', 'business', 'pattern']) assert.equal(compare(left, right, layer).status, 'same');
  assert.equal(compare(left, right, 'all', true).status, 'changed');
  right.rows[0].input.round = 2;
  const changed = compare(left, right, 'pattern');
  assert.equal(changed.status, 'changed');
  assert.equal(changed.left.input.operationKey, 'delivery-gate:' + '1'.repeat(64));
  assert.equal(changed.right.input.operationKey, 'delivery-gate:' + '2'.repeat(64));
});

test('compares validated slice checkpoints in semantic order while preserving source events', () => {
  const left = trace(['A', 'B'].map((sliceId, index) => ({eventId: String(index + 1), layer: 'pattern',
    stage: 'slice-dispatched', outcome: 'confirmed', evidence: 'slice-collection', input: {branch: 'trial/slice-' + sliceId}})),
  {comparisonEventIds: ['1', '2']});
  const right = trace(left.rows.toReversed(), {comparisonEventIds: ['1', '2']});
  assert.equal(compare(left, right, 'pattern').status, 'same');
  assert.equal(compare(left, right, 'pattern', true).status, 'changed');
  assert.equal(compare(left, {...right, comparisonEventIds: ['1', 'missing']}, 'pattern').status, 'incomparable');
});

test('comparison jump buttons open the original events on both sides after reordering', async () => {
  const dir = new URL('../packages/experiment-workbench/client/', import.meta.url);
  const [source, scenarioList] = await Promise.all(['app.js', 'scenario-list.js'].map(file =>
    readFile(new URL(file, dir), 'utf8')));
  const slice = (slot, eventId, outcome = 'confirmed') => ({eventId, layer: 'pattern', stage: 'slice-dispatched',
    evidence: 'slice-collection', outcome, input: {branch: 'trial/slice-' + slot}});
  const base = trace([slice('B', '8'), slice('A', '14')], {comparisonEventIds: ['14', '8']});
  const candidate = trace([slice('A', '8', 'rejected'), slice('B', '14')], {comparisonEventIds: ['8', '14']});
  const selections = [];
  const container = {};
  const context = {
    window: {}, compareExperimentLayer: compare,
    state: {layerFilter: 'pattern', layers: {base: {data: base}, candidate: {data: candidate}}},
    $: () => container, missingSide: () => false, layerNames: {pattern: '模式层'}, name: value => value,
    replace: (node, ...children) => { node.children = children; },
    el: (tag, className, text) => ({tag, className, text, addEventListener(type, callback) { this[type] = callback; }}),
    selectStep: (side, index) => selections.push([side, (side === 'base' ? base : candidate).rows[index].eventId]),
  };
  runInNewContext(scenarioList + '\n' +
    source.slice(source.indexOf('function renderLayerComparison()'), source.indexOf('const detailFields =')) +
    '\nrenderLayerComparison();', context);
  const buttons = container.children.filter(node => node.tag === 'button');
  assert.deepEqual(buttons.map(button => button.text), ['查看左侧事件', '查看右侧事件']);
  for (const button of buttons) button.click();
  assert.deepEqual(selections, [['base', '14'], ['candidate', '8']]);
});

test('keeps the combined source SHAs semantic while accepting a verified per-Run output SHA', () => {
  const row = generated => ({layer: 'domain', stage: 'slice-pr-integrated', outcome: 'prepared', evidence: 'slice-pr-delivery',
    input: {acceptedSliceASha: 'a'.repeat(40)}, output: {candidateSha: generated},
    stableOutput: {candidateSha: 'combined-candidate'}});
  const left = trace([row('b'.repeat(40))]);
  const right = trace([row('c'.repeat(40))]);
  assert.equal(compare(left, right, 'business').status, 'same');
  right.rows[0].input.acceptedSliceASha = 'd'.repeat(40);
  assert.equal(compare(left, right, 'business').status, 'changed');
});

test('makes cross-generation and adapter/simulation evidence incomparable', () => {
  const row = { layer: 'domain', stage: 'publish', outcome: 'published', input: {}, output: {} };
  const history = trace([row], { coverage: 'history' });
  const summary = trace([row], { coverage: 'summary' });
  assert.deepEqual(compare(history, summary, 'domain'), {
    status: 'incomparable', index: null, left: null, right: null,
    coverageChanged: { left: 'history', right: 'summary' },
  });
  const adapter = trace([{ ...row, evidence: 'adapter' }]);
  const simulation = trace([{ ...row, evidence: 'simulation' }]);
  const result = compare(adapter, simulation, 'domain');
  assert.equal(result.status, 'incomparable');
  assert.deepEqual(result.coverageChanged, { left: 'adapter', right: 'simulation', index: 0 });
  assert.equal(compare(adapter, null).status, 'incomparable');
  const recovery = trace([{ ...row, evidence: 'scenario', output: { sendCount: 1 } }]);
  assert.equal(compare(recovery, recovery).status, 'same');
  assert.equal(compare(recovery, trace([{ ...recovery.rows[0], output: { sendCount: 2 } }])).status, 'changed');
});

test('uses filtered row order when technical rows differ and hides them unless requested', () => {
  const business = { layer: 'pattern', stage: 'candidate-read', outcome: 'found', evidence: 'adapter', output: { candidatePresent: true } };
  const left = trace([
    { layer: 'pattern', stage: 'workflow-task-completed', outcome: 'done', evidence: 'history', technical: true, eventId: '4' },
    business,
  ]);
  const right = trace([
    { layer: 'pattern', stage: 'workflow-task-started', outcome: 'started', evidence: 'unknown', technical: true, eventId: '900' },
    { layer: 'pattern', stage: 'workflow-task-completed', outcome: 'done', evidence: 'history', technical: true, eventId: '901' },
    { ...business },
  ]);
  assert.equal(compare(left, right, 'pattern').status, 'same');
  assert.equal(compare(left, right, 'pattern', true).status, 'changed');
});

test('does not attribute global phase changes to a non-terminal layer', () => {
  const rows = [{ layer: 'pattern', stage: 'activity-readCandidate-completed', outcome: '读取完成', evidence: 'history' }];
  const before = trace(rows, { phase: 'awaiting-approval' });
  const after = trace([{ ...rows[0] }], { phase: 'repair-budget-exhausted' });
  assert.equal(compare(before, after, 'pattern').status, 'same');
  assert.equal(compare(trace([{ ...rows[0], layer: 'domain' }], { phase: 'awaiting-approval' }),
    trace([{ ...rows[0], layer: 'domain' }], { phase: 'repair-budget-exhausted' }), 'domain').status, 'same');
  assert.equal(compare(before, after, 'all').status, 'changed');
  const engineBefore = trace([{ layer: 'engine', stage: 'workflow-completed', outcome: '完成', evidence: 'history' }], { phase: 'awaiting-approval' });
  const engineAfter = trace([{ ...engineBefore.rows[0] }], { phase: 'repair-budget-exhausted' });
  assert.equal(compare(engineBefore, engineAfter, 'engine').status, 'changed');
});

test('includes technical rows when requested and compares row verdicts', () => {
  const technical = { layer: 'engine', stage: 'workflow-task', outcome: 'done', evidence: 'history', technical: true };
  const empty = trace([{ layer: 'engine', stage: 'workflow-completed', outcome: 'done', verdict: 'passed', evidence: 'history' }]);
  const withTechnical = trace([technical, ...empty.rows]);
  assert.equal(compare(empty, withTechnical, 'engine').status, 'same');
  assert.equal(compare(empty, withTechnical, 'engine', true).status, 'changed');
  const failed = trace([{ ...empty.rows[0], verdict: 'failed' }]);
  assert.equal(compare(empty, failed, 'engine').status, 'changed');
});

test('compares the observed writer outcome even when concurrent slices swap identities', () => {
  const row = {layer:'domain', stage:'writer-race-denied', outcome:'writer-busy', evidence:'writer-ledger',
    output:{requesterHoldsResource:false, holderWorkflowId:'left', holderSliceId:'A', reason:'worktree-held'}};
  const left = trace([row], {coverage:'writer'});
  const right = trace([{...row, output:{...row.output, holderWorkflowId:'right', holderSliceId:'B'}}], {coverage:'writer'});
  assert.equal(compare(left, right).status, 'same');
  right.rows[0].output.requesterHoldsResource = true;
  assert.equal(compare(left, right).status, 'changed');
  const refused = trace([{...row, stage:'writer-independent', outcome:'writer-unsupported', evidence:'writer-cli'}], {coverage:'writer'});
  assert.equal(compare(refused, trace([{...row, stage:'writer-independent', outcome:'both-held'}], {coverage:'writer'})).index, 0);
});
