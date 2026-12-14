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
