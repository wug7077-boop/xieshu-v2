import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withNavigation } from '../packages/workbench-shell/navigation.mjs';

test('未知页面标识且无可用入口时，品牌链接安全回退到根路径不崩溃', () => {
  const html = '<html><body><!-- workbench-navigation:unknown --></body></html>';
  const rendered = withNavigation(html, []);
  assert.match(rendered, /class="wb-brand" href="\/"/);
  assert.match(rendered, /aria-label="工作台导航"><\/nav>/);
});

test('可用入口包含未知键名时自动忽略，其余已知入口正常渲染', () => {
  const html = '<html><body><!-- workbench-navigation:projects --></body></html>';
  const rendered = withNavigation(html, ['nonexistent', 'projects']);
  assert.match(rendered, /href="\/xieshu\/projects\/" aria-current="page"/);
  assert.ok(!rendered.includes('nonexistent'));
});

test('工作台按仓库隔离任务和待答卡片，资源预留不会成为运行任务', async () => {
  const {projection, resourceSummary, inspection} = await import('../packages/project-admin/client/overview.js');
  const runs = ['a/x','b/x'].map((repository,index) => ({runId:'r'+index,repository,status:'waiting'}));
  const openWaits = ['r0','r1','absent'].map(runId => ({runId,status:'open',kind:'approval'}));
  const result = projection({runs,openWaits},'b/x');
  assert.deepEqual(result.runs,[runs[1]]);
  assert.deepEqual(result.waits.map(row => row.runId),['r1']);
  assert.match(resourceSummary([{type:'writer',state:'reserved'},{type:'issueTaskIntake'}]),/写入预留 1 · 工单启动预留 1/);
  assert.deepEqual(inspection({project:{health:{checks:[{status:'blocked',blocking:false}]}}}),['接入检查通过','pass']);
  assert.deepEqual(inspection({stale:true,project:{health:{checks:[{status:'blocked'}]}}}),['上次异常 · 待复检','warn']);
});

test('巡检待办按有效证据统计，暂停接单仍可巡检，已卸载项目不入列', async () => {
  const {needsInspection} = await import('../packages/project-admin/client/overview.js');
  const row = (state, status, stale = false) => ({
    project: {state, health: status && {checks: [{status}]}}, stale,
  });
  assert.equal(needsInspection(row('active')), true);
  assert.equal(needsInspection(row('active', 'blocked')), true);
  assert.equal(needsInspection(row('active', 'pass', true)), true);
  assert.equal(needsInspection(row('paused', 'pass')), false);
  assert.equal(needsInspection(row('removed')), false);
});
