import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

test('阅读视图能展开嵌套字段并点回原合并批准', async () => {
  const script = await readFile(new URL('../packages/experiment-workbench/client/experiment-human-detail.js', import.meta.url), 'utf8');
  const labels = [];
  const buttons = [];
  function el(tag, _className, value) {
    if (value !== undefined) labels.push(value);
    const element = {
      append() {},
      setAttribute() {},
      addEventListener(name, listener) { this[name] = listener; },
    };
    if (tag === 'button') buttons.push(element);
    return element;
  }
  const window = {};
  runInNewContext(script, { window, el, layerNames: { engine: '引擎层' }, eventStatus: () => el('span') });
  let opened;
  window.renderExperimentHumanDetail({
    row: { layer: 'engine', stage: 'recovery-reconciliation', eventId: '43', relatedEventIds: ['26'],
      input: { approval: { decisionId: 'original-decision' } }, output: { mergeWriteCount: 1 } },
    eventLabel: '#43', display: {}, canOpenRelated: id => id === '26', openRelated: id => { opened = id; },
  });
  for (const text of ['决定编号', 'original-decision', '#26']) assert.ok(labels.includes(text), text);
  buttons[0].click();
  assert.equal(opened, '26');
});

test('阅读视图描述建 PR 回执丢失、重启找回与冲突', async () => {
  const script = await readFile(new URL('../packages/experiment-workbench/client/experiment-human-detail.js', import.meta.url), 'utf8');
  const labels = [];
  function el(tag, _className, value) {
    if (value !== undefined) labels.push(value);
    return { append() {}, setAttribute() {}, addEventListener() {} };
  }
  const window = {};
  runInNewContext(script, { window, el, layerNames: { domain: '领域层', engine: '引擎层' }, eventStatus: () => el('span') });
  const candidateSha = 'a'.repeat(40);
  const cases = [
    [{ layer: 'domain', stage: 'activity-publishCandidate-failed', output: { acknowledgement: 'lost', createPostCount: 1, pushCount: 1 } },
      'Worker 不知道 PR 编号'],
    [{ layer: 'engine', stage: 'create-worker-replay', output: { createPostCount: 1, pushCount: 1 } },
      '等待只读找回'],
    [{ layer: 'domain', stage: 'create-reconciliation', output: { status: 'pending', reason: 'pull-request-not-visible', createPostCount: 1 } },
      '列表中尚未出现原 PR'],
    [{ layer: 'domain', stage: 'activity-reconcileCreatePublication-completed', input: { candidateSha }, output: { status: 'confirmed', pr: 42, createPostCount: 1 } },
      ['唯一原 PR #42', '夹具累计建 PR 请求数']],    [{ layer: 'domain', stage: 'create-reconciliation', output: { status: 'conflict', reason: 'multiple-matching-pull-requests' } },
      '需人工核对'],
  ];
  for (const [row, expectations] of cases) {
    labels.length = 0;
    window.renderExperimentHumanDetail({ row, eventLabel: '#1', display: {} });
    for (const expected of [].concat(expectations)) {
      assert.ok(labels.some(text => typeof text === 'string' && text.includes(expected)), expected);
    }
  }
});
