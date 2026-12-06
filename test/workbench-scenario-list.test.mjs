import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

async function scenarioList() {
  const script = await readFile(new URL('../packages/experiment-workbench/client/scenario-list.js', import.meta.url), 'utf8');
  const document = {
    createElement(tag) {
      return {
        tag, children: [], attributes: {}, listeners: {},
        append(...children) { this.children.push(...children); },
        replaceChildren(...children) { this.children = children; },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, listener) { this.listeners[name] = listener; },
      };
    },
  };
  const window = {};
  runInNewContext(script, { document, window });
  return { window, document };
}

test('场景目录的固定编号稳定，对未知场景保留原标识', async () => {
  const { window } = await scenarioList();
  const keys = [
    'publish-green', 'publish-repair', 'publish-duplicate', 'publish-ambiguous',
    'publish-repair-readback', 'merge-receipt-lost', 'create-pr-receipt-lost',
    'initial-push-receipt-lost', 'known-pr-readback-unavailable', 'approved-ci-pending', 'issue-worktree-intake', 'writer-contention', 'parallel-slice-collection',
    'slice-pr-split', 'slice-pr-combined', 'slice-pr-split-repair',
  ];
  assert.deepEqual(keys.map(key => window.scenarioInfo(key).id),
    ['S01', 'S02', 'S03', 'S04', 'S05', 'S06', 'S07', 'S08', 'S09', 'S10', 'S11', 'S12', 'S13', 'S14a', 'S14b', 'S15']);
  assert.ok(keys.every(key => window.scenarioInfo(key).description));
  assert.equal(window.scenarioInfo('future-scenario'), null);
  assert.equal(window.scenarioInfo('toString'), null);
});

test('同一 V2 场景按本轮证据显示阶段文案', async () => {
  const {window} = await scenarioList();
  const s04 = behavior => window.scenarioInfo('publish-ambiguous', 'deliveryCoreV2', behavior);
  assert.equal(s04('initial').name, '越界候选被拦截');
  assert.equal(s04('current').name, '作者反馈回执丢失');
  assert.equal(s04('unverified').name, '候选门禁');
  assert.equal(window.scenarioInfo('publish-ambiguous', 'autoSinglePr').name, '反馈回执丢失');
});

test('列表只展示输入场景，选择和首处分叉分别触发操作', async () => {
  const { window, document } = await scenarioList();
  const container = document.createElement('div');
  const calls = [];
  window.renderScenarioList(container, [
    { key: 'known-pr-readback-unavailable', selected: true, resultLabel: '通过',
      resultKind: 'passed', differenceLabel: '第 3 步', differenceKind: 'changed', canJump: true },
    { key: 'future-scenario', selected: false, resultLabel: '暂无结果',
      differenceLabel: '无法比较', canJump: false },
  ], { onSelect: key => calls.push(['select', key]), onJump: key => calls.push(['jump', key]) });

  const rows = container.children[0].children;
  assert.equal(rows.length, 2);
  const [select, result, difference] = rows[0].children;
  assert.equal(select.tag, 'button');
  assert.equal(select.attributes['aria-pressed'], 'true');
  assert.equal(select.children[0].children[0].textContent, 'S09');
  assert.equal(result.children[1].textContent, '通过');
  assert.equal(difference.children[1].tag, 'button');
  assert.equal(difference.children[1].textContent, '第 3 步');
  select.listeners.click();
  difference.children[1].listeners.click();
  assert.deepEqual(calls, [['select', 'known-pr-readback-unavailable'], ['jump', 'known-pr-readback-unavailable']]);
  assert.equal(rows[1].children[0].children[0].children[0].textContent, 'future-scenario');
  assert.equal(rows[1].children[0].children[1].textContent, '暂无场景说明');
  assert.equal(rows[1].children[2].children[1].tag, 'span');
});

test('空轮次有明确提示', async () => {
  const { window, document } = await scenarioList();
  const container = document.createElement('div');
  window.renderScenarioList(container, [], { onSelect() {}, onJump() {} });
  assert.equal(container.children[0].children[0].textContent, '此轮次没有场景记录。');
});

test('业务差异按两侧各自的结果事件定位，缺证和终态差异不借用相邻事件', async () => {
  const { window } = await scenarioList();
  const compare = diff => window.scenarioDifference({status: 'changed', firstDifference: diff});
  const fork = compare({index: 2, previous: {stage: 'merge'}, current: {stage: 'merge'}});
  assert.equal(fork.differenceLabel, '第 3 步分叉');
  assert.equal(fork.index, 2);
  const steps = [{}, {}, {eventId: '21', scheduledEventId: '18'}];
  const index = rows => window.scenarioEventIndex(steps[fork.index], rows);
  assert.equal(index([{eventId: '18'}, {eventId: 21}, {eventId: '23'}]), 1);
  assert.equal(index([{eventId: '18'}]), -1);
  assert.equal(window.scenarioEventIndex({scheduledEventId: '18'}, [{eventId: '18'}]), -1);
  const final = compare({index: 3, previous: {stage: 'final-state'}, current: {stage: 'final-state'}});
  assert.equal(final.index, null);
  assert.equal(final.differenceLabel, '最终状态不同');
  assert.equal(window.scenarioDifference(null).canJump, false);
});
