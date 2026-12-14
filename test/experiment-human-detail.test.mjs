import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';

async function humanDetail() {
  const script = await readFile(new URL('../packages/experiment-workbench/client/experiment-human-detail.js', import.meta.url), 'utf8');
  const labels = [];
  const buttons = [];
  function el(tag, _className, value) {
    if (value !== undefined) labels.push(value);
    const element = {
      append() {},
      setAttribute(name, value) { this[name] = value; },
      addEventListener(name, listener) { this[name] = listener; },
    };
    if (tag === 'button') buttons.push(element);
    return element;
  }
  const window = {};
  runInNewContext(script, { window, el, layerNames: { engine: '引擎层' }, eventStatus: () => el('span') });
  return { window, labels, buttons };
}

test('阅读视图能展开嵌套字段并点回原合并批准', async () => {
  const { window, labels, buttons } = await humanDetail();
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

test('首次找到原 PR 仅确认候选身份，CI 和批准仍在后续步骤', async () => {
  const { window, labels } = await humanDetail();
  for (const remoteHead of [undefined, 'a'.repeat(40)]) {
    window.renderExperimentHumanDetail({
      row: { layer: 'domain', stage: 'activity-reconcileInitialPublication-completed', eventId: '36',
        input: { candidateSha: 'a'.repeat(40) }, output: { status: 'confirmed', pr: 51, head: 'a'.repeat(40), remoteHead, readNumber: 2 } },
      eventLabel: '#36', display: {}, canOpenRelated: () => false,
    });
    const ref = remoteHead ? '，远端分支也指向同一 SHA' : '';
    assert.ok(labels.includes('第 2 次回读确认唯一的 PR #51 指向原任务的候选 aaaaaaaa' + ref + '，可以继续检查 CI。'));
  }
});

test('mode 字典同时翻译发布方式与试验适配器', async () => {
  const { window, labels } = await humanDetail();
  window.renderExperimentHumanDetail({
    row: { layer: 'engine', stage: 'slice-pr-delivery', eventId: '7',
      input: { mode: 'split' }, output: { mode: 'local-temporal-fixture-adapters' } },
    eventLabel: '#7', display: {}, canOpenRelated: () => false,
  });
  assert.ok(labels.includes('分开发布'));
  assert.ok(labels.includes('本地 Temporal 与试验适配器'));
});

test('首次推送的阅读视图把恢复当时的零次建 PR 与后续创建分开', async () => {
  const { window, labels, buttons } = await humanDetail();
  const candidateSha = 'a'.repeat(40);
  let opened;
  const render = (eventId, stage, output, relatedEventIds) => window.renderExperimentHumanDetail({
    row: { layer: 'engine', stage, eventId, relatedEventIds, input: { candidateSha }, output },
    eventLabel: '#' + eventId, display: {}, canOpenRelated: () => true, openRelated: id => { opened = id; },
  });
  render('21', 'initial-push-worker-replay', { workerRestarted: true, sameRun: true, pushCount: 1, createPostCount: 0 }, ['15']);
  assert.ok(labels.some(value => typeof value === 'string' && value.includes('同一 Run') && value.includes('推送 1 次，创建 PR 请求 0 次')));
  buttons[0].click();
  assert.equal(opened, '15');
  render('48', 'activity-publishCandidate-completed', {
    pr: 51, returnedSha: candidateSha, creationApplied: true, acknowledgement: 'received', pushCount: 1, createPostCount: 1,
  }, ['46']);
  assert.ok(labels.some(value => typeof value === 'string' && value.includes('创建 PR #51') && value.includes('推送 1 次，创建 PR 请求 1 次')));
});

test('已知 PR 详情用读回轮次和请求目标分别展示次数与编号', async () => {
  const { window, labels } = await humanDetail();
  const candidateSha = 'a'.repeat(40);
  window.renderExperimentHumanDetail({
    row: { stage: 'activity-confirmCreatedPublication-completed', eventId: '55', input: { candidateSha, pr: 51 },
      output: { status: 'confirmed', pr: 51, head: candidateSha, remoteHead: candidateSha,
        prReadNumber: 51, readNumber: 3, createPostCount: 1 } },
    eventLabel: '#55', display: {}, canOpenRelated: () => false,
  });
  assert.ok(labels.some(text => typeof text === 'string' && text.includes('第 3 次按编号回读确认 PR #51')));
});

test('S03 重复候选详情明确说明回到原反馈并可点回对应事件', async () => {
  const { window, labels, buttons } = await humanDetail();
  let opened;
  window.renderExperimentHumanDetail({
    row: { layer: 'pattern', stage: 'activity-readCandidate-completed', eventId: '41',
      relatedEventIds: ['39', '40', '35', '33', '34'],
      input: { previousSha: 'd'.repeat(40) },
      output: { candidatePresent: false, repeatedCandidateSha: 'd'.repeat(40), priorFeedbackSendCount: 1, priorFeedbackEventId: '35' } },
    eventLabel: '#41', display: {}, canOpenRelated: id => id === '35', openRelated: id => { opened = id; },
  });
  assert.ok(labels.some(text => typeof text === 'string' && text.includes('同一 SHA') && text.includes('发送一次并取得回执')));
  assert.ok(labels.includes('原失败反馈事件'));
  const eventButton = buttons.find(button => button['aria-label'] === '查看关联事件 #35');
  assert.ok(eventButton, JSON.stringify({ buttons: buttons.map(button => button['aria-label']), labels }));
  eventButton.click();
  assert.equal(opened, '35');
});
