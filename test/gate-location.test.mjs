// 门禁管理页的地址读写：刷新、后退、深链接只恢复地址里确实存在的对象，不猜测。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locationOf, readLocation } from '../packages/precommit-workbench/client/gate-location.js';

const pathname = '/xieshu/precommit/';
const deep = {
  repository: 'example/intake-trial',
  view: 'project',
  workflowId: 'issue-17-00991b7f496b1733b7c072a0',
  runId: '01a212c1-1ea1-7217-885d-0e341158345e',
  identity: 'wt2:local:56e7a341-5cc8-40d9-9934-447307b532a0',
};

test('缺省地址回到交付检查，不选任何对象', () => {
  assert.deepEqual(readLocation(''), {repository: null, view: 'delivery', workflowId: null, runId: null, identity: null});
  assert.deepEqual(readLocation('?view=delivery'), {repository: null, view: 'delivery', workflowId: null, runId: null, identity: null});
});

test('深链接一次恢复项目、视图、Run 与工作树', () => {
  const search = locationOf(deep, pathname);
  assert.equal(search, '?repository=example%2Fintake-trial&view=project&workflowId=issue-17-00991b7f496b1733b7c072a0' +
    '&runId=01a212c1-1ea1-7217-885d-0e341158345e&identity=wt2%3Alocal%3A56e7a341-5cc8-40d9-9934-447307b532a0');
  assert.deepEqual(readLocation(search), deep);
  for (const view of ['delivery', 'project', 'hook']) {
    assert.deepEqual(readLocation(locationOf({...deep, view}, pathname)), {...deep, view});
  }
});

test('默认视图不写进地址，没有选择时地址只保留路径', () => {
  assert.equal(locationOf({...deep, view: 'delivery'}, pathname),
    '?repository=example%2Fintake-trial&workflowId=issue-17-00991b7f496b1733b7c072a0' +
    '&runId=01a212c1-1ea1-7217-885d-0e341158345e&identity=wt2%3Alocal%3A56e7a341-5cc8-40d9-9934-447307b532a0');
  assert.equal(locationOf({repository: null, view: 'delivery', workflowId: null, runId: null, identity: null}, pathname), pathname);
  assert.equal(locationOf({repository: 'example/intake-trial', view: 'hook'}, pathname), '?repository=example%2Fintake-trial&view=hook');
});

test('地址里的非法值一律视为未选择，不替换成别的对象', () => {
  const invalid = readLocation('?repository=not-a-repository&view=hook&workflowId=-bad&runId=abc&identity=other');
  assert.deepEqual(invalid, {repository: null, view: 'hook', workflowId: null, runId: null, identity: null});
  assert.deepEqual(readLocation('?view=unknown'), {repository: null, view: 'delivery', workflowId: null, runId: null, identity: null});
  // Run 必须挂在明确的任务下，避免把一条 Run 恢复到别的任务上下文里。
  assert.deepEqual(readLocation('?workflowId=issue-17&runId=01a212c1-1ea1-7217-885d-0e341158345e'),
    {repository: null, view: 'delivery', workflowId: 'issue-17', runId: '01a212c1-1ea1-7217-885d-0e341158345e', identity: null});
  assert.deepEqual(readLocation('?runId=01a212c1-1ea1-7217-885d-0e341158345e'),
    {repository: null, view: 'delivery', workflowId: null, runId: null, identity: null});
  assert.deepEqual(readLocation('?workflowId=issue-17&runId=01a212c1-1ea1-7217-885d'),
    {repository: null, view: 'delivery', workflowId: 'issue-17', runId: null, identity: null});
  assert.equal(readLocation('?identity=wt2:' + 'a'.repeat(201)).identity, null);
  assert.equal(readLocation('?identity=wt2:local:ok_1-2').identity, 'wt2:local:ok_1-2');
});

test('切换项目时写出的地址只带新项目，旧 Run 与工作树不留在链接里', () => {
  const switched = locationOf({repository: 'example/other', view: 'delivery', workflowId: null, runId: null, identity: null}, pathname);
  assert.equal(switched, '?repository=example%2Fother');
  assert.deepEqual(readLocation(switched), {repository: 'example/other', view: 'delivery', workflowId: null, runId: null, identity: null});
});
