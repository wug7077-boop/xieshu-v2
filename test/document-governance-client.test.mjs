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
