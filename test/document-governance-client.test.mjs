import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

test('派工回执先展示进度，候选返回后再显示实际改动路径', async () => {
  function element() {
    return {
      children: [],
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
    };
  }
  const nodes = new Map();
  function select(selector) {
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  }
  const page = {
    document: { createElement: element, querySelector: select },
    fetch: async () => ({ ok: true, json: async () => [] }),
  };
  const source = new URL('../packages/document-governance/client/governance.js', import.meta.url);
  runInNewContext(await readFile(source, 'utf8'), page);
  const receipt = select('#governance-dispatch-receipt');
  const pathRow = () => receipt.children.find(row => row.children[0].textContent === '实际改动路径');
  const started = { phase: 'registered', events: [{ phase: 'registered' }] };
  page.showGovernanceProgress(started);
  assert.equal(select('#governance-dispatch-state').textContent, '已登记');
  assert.equal(select('#governance-dispatch-events').children.length, 1);
  assert.equal(pathRow(), undefined);

  const paths = ['docs/document-governance.md', 'AGENTS.md'];
  page.showGovernanceProgress({ ...started, phase: 'ready', candidate: { paths, unplanned: [] } });
  assert.equal(pathRow().children[1].textContent, paths.join('\n'));
  assert.equal(select('#governance-unplanned').hidden, false);
});

test('上下文体检卡片展示体积告警、失效链接并生成只读四分类提示词', async () => {
  function element() {
    return {
      children: [],
      append(child) { this.children.push(child); },
      replaceChildren() { this.children = []; },
    };
  }
  const nodes = new Map();
  function select(selector) {
    if (!nodes.has(selector)) nodes.set(selector, element());
    return nodes.get(selector);
  }
  let copied = '';
  const page = {
    document: { createElement: element, querySelector: select },
    navigator: { clipboard: { writeText: async (text) => { copied = text; } } },
    fetch: async () => ({ ok: true, json: async () => [] }),
  };
  const source = new URL('../packages/document-governance/client/governance.js', import.meta.url);
  runInNewContext(await readFile(source, 'utf8'), page);

  page.showGovernanceAudit({
    repository: 'example/delivery',
    baseSha: 'a'.repeat(40),
    audit: {
      summary: { liveDocCount: 2, totalLiveBytes: 120_000, sizeWarningCount: 1, brokenLinkCount: 1, unreadLargeCount: 1 },
      inventory: [
        { path: 'docs/reference/huge.md', bytes: 110_000, lines: null, unreadOverLimit: true, overBudget: true },
        { path: 'README.md', bytes: 10_000, lines: 120, unreadOverLimit: false, overBudget: false },
      ],
      sizeWarnings: [
        { path: 'docs/reference/huge.md', detail: '体积 110000 B 超过文档治理单文件读取上限（100000 B）' },
      ],
      brokenLinks: [
        { source: 'README.md', target: 'docs/missing.md', detail: '目标不存在：docs/missing.md' },
      ],
    },
  });

  assert.equal(select('#governance-audit').hidden, false);
  assert.match(select('#governance-audit-status').textContent, /活文档 2 份.*体积告警 1 项.*失效链接 1 项/);
  assert.ok(select('#governance-audit-body').children.length >= 4);

  await select('#copy-audit-prompt').onclick();
  assert.match(copied, /example\/delivery/);
  assert.match(copied, /确认前不得修改任何文件或配置/);
  assert.match(copied, /docs\/reference\/huge\.md/);
  assert.match(copied, /docs\/missing\.md/);
  assert.equal(select('#governance-audit-copy-status').textContent, '已复制只读体检提示词。');
});
