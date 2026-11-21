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
