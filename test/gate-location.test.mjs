// 门禁管理页的地址读写：刷新、后退、深链接只恢复地址里确实存在的对象，不猜测。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locationOf, readLocation } from '../packages/precommit-workbench/client/gate-location.js';

const pathname = '/xieshu/precommit/';
const plain = {repository: null, view: 'delivery', workflowId: null, runId: null};
const deep = {
  repository: 'example/intake-trial',
  view: 'project',
  workflowId: 'issue-17-00991b7f496b1733b7c072a0',
  runId: '01a212c1-1ea1-7217-885d-0e341158345e',
};

test('缺省地址回到交付检查，不选任何对象', () => {
  assert.deepEqual(readLocation(''), plain);
  assert.deepEqual(readLocation('?view=delivery'), plain);
});

test('深链接一次恢复项目、视图与 Run', () => {
  const search = locationOf(deep, pathname);
  assert.equal(search, '?repository=example%2Fintake-trial&view=project&workflowId=issue-17-00991b7f496b1733b7c072a0' +
    '&runId=01a212c1-1ea1-7217-885d-0e341158345e');
  assert.deepEqual(readLocation(search), deep);
  for (const view of ['delivery', 'project']) {
    assert.deepEqual(readLocation(locationOf({...deep, view}, pathname)), {...deep, view});
  }
});

test('默认视图不写进地址，没有选择时地址只保留路径', () => {
  assert.equal(locationOf({...deep, view: 'delivery'}, pathname),
    '?repository=example%2Fintake-trial&workflowId=issue-17-00991b7f496b1733b7c072a0' +
    '&runId=01a212c1-1ea1-7217-885d-0e341158345e');
  assert.equal(locationOf(plain, pathname), pathname);
  assert.equal(locationOf({repository: 'example/intake-trial', view: 'project'}, pathname),
    '?repository=example%2Fintake-trial&view=project');
});

test('地址里的非法值一律视为未选择，不替换成别的对象', () => {
  assert.deepEqual(readLocation('?repository=not-a-repository&view=project&workflowId=-bad&runId=abc'), {...plain, view: 'project'});
  assert.deepEqual(readLocation('?view=unknown'), plain);
  // 已下线的「工作树 Hook」视图与工作树选择不再恢复：回到交付检查，不猜测对象，也不写回地址。
  assert.deepEqual(readLocation('?view=hook&identity=wt2:local:56e7a341'), plain);
  assert.equal(locationOf({...deep, view: 'hook', identity: 'wt2:local:56e7a341'}, pathname),
    '?repository=example%2Fintake-trial&workflowId=issue-17-00991b7f496b1733b7c072a0' +
    '&runId=01a212c1-1ea1-7217-885d-0e341158345e');
  // Run 必须挂在明确的任务下，避免把一条 Run 恢复到别的任务上下文里。
  assert.deepEqual(readLocation('?workflowId=issue-17&runId=01a212c1-1ea1-7217-885d-0e341158345e'),
    {...plain, workflowId: 'issue-17', runId: '01a212c1-1ea1-7217-885d-0e341158345e'});
  assert.deepEqual(readLocation('?runId=01a212c1-1ea1-7217-885d-0e341158345e'), plain);
  assert.deepEqual(readLocation('?workflowId=issue-17&runId=01a212c1-1ea1-7217-885d'),
    {...plain, workflowId: 'issue-17'});
});

test('切换项目时写出的地址只带新项目，旧 Run 不留在链接里', () => {
  const switched = locationOf({repository: 'example/other', view: 'delivery', workflowId: null, runId: null}, pathname);
  assert.equal(switched, '?repository=example%2Fother');
  assert.deepEqual(readLocation(switched), {...plain, repository: 'example/other'});
});
