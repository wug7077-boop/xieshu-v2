import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

function createFakeDom() {
  const byId = new Map();
  const listeners = new Map();

  function makeElement(tag, id = null) {
    const node = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      textContent: '',
      value: '',
      href: '',
      hidden: false,
      disabled: false,
      checked: false,
      dataset: {},
      style: {},
      attributes: new Map(),
      children: [],
      classList: {
        toggle(cls, force) {
          const set = new Set((node.className || '').split(/\s+/).filter(Boolean));
          if (force) set.add(cls);
          else set.delete(cls);
          node.className = [...set].join(' ');
        },
      },
      setAttribute(name, value) {
        this.attributes.set(name, String(value));
      },
      removeAttribute(name) {
        this.attributes.delete(name);
      },
      addEventListener(type, fn) {
        const list = listeners.get(node) ?? [];
        list.push({ type, fn });
        listeners.set(node, list);
      },
      dispatch(type, event = {}) {
        for (const entry of listeners.get(node) ?? []) {
          if (entry.type === type) entry.fn({ target: node, preventDefault() {}, ...event });
        }
      },
      append(...items) {
        for (const item of items) this.children.push(item);
      },
      replaceChildren(...items) {
        this.children = [...items];
      },
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    };
    if (id) byId.set(id, node);
    return node;
  }

  function collectText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (node.nodeType === 3) return node.textContent;
    return [node.textContent, ...(node.children ?? []).map(collectText)].filter(Boolean).join(' ');
  }

  function findAll(root, predicate, acc = []) {
    if (!root || typeof root === 'string') return acc;
    if (predicate(root)) acc.push(root);
    for (const child of root.children ?? []) findAll(child, predicate, acc);
    return acc;
  }

  return { byId, makeElement, collectText, findAll };
}

test('AC2: 治理中心 Tab 2 渲染文档类注入状态条、最近治理提交、5 分区台账（含预算进度条与断链定位）并联动入口 ②/③', async () => {
  const { byId, makeElement, collectText, findAll } = createFakeDom();
  const ids = [
    'daemon-badge', 'btn-sync-user-injection', 'btn-reload', 'status-banner', 'notice-banner',
    'overview-section', 'overview-meta', 'overview-summary', 'overview-table-wrap',
    'detail-section', 'btn-back-overview', 'detail-repo-name', 'detail-takeover-badge',
    'detail-sha', 'detail-checked-at', 'detail-ci-cache', 'detail-four-dims',
    'tab-btn-mechanical', 'tab-btn-docs', 'tab-panel-mechanical', 'tab-panel-docs',
    'pillar-cards', 'checklist-container', 'selected-count', 'btn-select-all-gaps',
    'btn-clear-selection', 'btn-entry-local-sync', 'btn-entry-issue', 'btn-entry-orca',
    'policy-form', 'policy-template', 'policy-traits', 'policy-tier', 'policy-protected-paths',
    'binding-revision', 'policy-feedback', 'waiver-list', 'btn-refresh-waivers',
    'prerequisites-list', 'docs-meta', 'docs-injection-strip', 'docs-summary-strip',
    'docs-recent-commits', 'docs-action-bar', 'docs-selected-count', 'btn-docs-select-all',
    'btn-docs-clear-selection', 'btn-docs-entry-issue', 'btn-docs-entry-orca',
    'docs-zones-container', 'issue-modal', 'btn-close-modal', 'btn-copy-issue-body',
    'issue-preview-title', 'issue-preview-body', 'issue-github-link', 'issue-truncated-note',
  ];
  for (const id of ids) makeElement('div', id);
  byId.get('tab-btn-mechanical').dataset.tab = 'mechanical';
  byId.get('tab-btn-docs').dataset.tab = 'docs';

  const calls = [];
  const sampleSha = 'a'.repeat(40);
  const detailPayload = {
    repository: 'acme/docs-demo',
    baseBranch: 'main',
    commitSha: sampleSha,
    checkedAt: '2026-12-16T00:00:00Z',
    ciReceipt: { status: 'miss', verified: false },
    takeover: {
      status: 'needs-attention',
      dimensions: {
        delivery: { status: 'pass', reason: 'ok' },
        injection: { status: 'pass', reason: 'ok' },
        docs: { status: 'needs-attention', reason: '存在断链与超预算' },
        code: { status: 'pass', reason: 'ok' },
      },
    },
    pillars: [],
    pillarCards: [],
    timings: [],
    items: [],
    templates: [],
    waivers: [],
    externalPrerequisites: [],
    documentGovernance: {
      status: 'needs-attention',
      reason: '存在待治文档项',
      reachable: true,
      baseSha: sampleSha,
      tracker: 'github',
      injectionStatus: {
        status: 'drifted',
        items: [
          { id: 'doc-inj:xieshu-flow-skill', label: 'xieshu-flow 三端技能', status: 'pass', detail: 'claude: pass', localFixable: false },
          { id: 'doc-inj:xieshu-governance-skill', label: 'xieshu-governance 三端技能', status: 'missing', detail: 'claude: missing', localFixable: true },
          { id: 'doc-inj:shared-governance-rules', label: '仓内共用治理规则段', status: 'pass', detail: '一致', localFixable: false },
          { id: 'doc-inj:entry-and-agent-rules', label: 'Agent 入口与专题规则', status: 'pass', detail: '已对齐', localFixable: false },
        ],
      },
      recentCommits: [
        { sha: sampleSha, shortSha: 'aaaaaaaa', committedAt: '2026-12-16T00:00:00Z', author: 'Maintainer', subject: 'docs: sync architecture rules' },
      ],
      summary: {
        liveDocCount: 4,
        explanationDocCount: 1,
        sizeWarningCount: 1,
        brokenLinkCount: 1,
        otherBacklogCount: 1,
        frozenHistoryCount: 165,
        actionableCount: 3,
      },
      zones: [
        {
          id: 'resident-entries',
          label: '① 常驻入口',
          description: '根入口',
          status: 'pass',
          count: 1,
          entries: [{ path: 'AGENTS.md', label: 'Agent 入口', exists: true, status: 'pass', bytes: 4096, lines: 50, maxBytes: 8192, maxLines: 100, budgetRatio: 0.5, overBudget: false, brokenLinkCount: 0, detail: '已就绪' }],
        },
        {
          id: 'governance-rules',
          label: '② 治理与规则',
          description: '规则与模板',
          status: 'pass',
          count: 1,
          entries: [{ path: 'docs/document-governance.md', label: '文档治理总图', exists: true, status: 'pass', bytes: 2048, lines: 40, maxBytes: 16384, maxLines: null, budgetRatio: 0.125, overBudget: false, brokenLinkCount: 0, detail: '已就绪' }],
        },
        {
          id: 'live-docs',
          label: '③ 活文档',
          description: '长期活文档',
          status: 'needs-attention',
          count: 1,
          entries: [{ path: 'docs/explanation/design/oversized.md', label: '设计与解释说明', exists: true, status: 'needs-attention', bytes: 50000, lines: 300, maxBytes: 46080, maxLines: null, budgetRatio: 1.085, overBudget: true, brokenLinkCount: 0, detail: '超出文档上下文预算' }],
        },
        {
          id: 'frozen-drafts',
          label: '④ 冻结与草稿',
          description: '只读冻结',
          status: 'pass',
          count: 165,
          entries: [{ path: 'docs/history', label: '历史归档', mode: 'frozen', exists: true, status: 'pass', fileCount: 165, totalBytes: 98000, excludedFromLimit: true, samplePaths: ['docs/history/archive-000.md'], detail: '共 165 份文件' }],
        },
        {
          id: 'actionable-issues',
          label: '⑤ 待治理与异常',
          description: '可勾选待治项',
          status: 'fail',
          count: 3,
          entries: [
            { id: 'docs:budget:docs/explanation/design/oversized.md', kind: 'size-warning', pillar: 'docs', title: '文档超预算：docs/explanation/design/oversized.md', path: 'docs/explanation/design/oversized.md', anchor: 'docs/explanation/design/oversized.md', status: 'needs-attention', detail: '超过 46080 B', selectable: true },
            { id: 'docs:link:README.md::docs/other/progress.md', kind: 'broken-link', pillar: 'docs', title: '引用已停用文档：README.md → docs/other/progress.md', path: 'README.md', source: 'README.md', target: 'docs/other/progress.md', resolved: 'docs/other/progress.md', reason: 'forbidden-target', anchor: 'README.md', status: 'fail', detail: '引用了已停用的 docs/other/progress.md', selectable: true },
            { id: 'docs:other:docs/other/legacy.md', kind: 'other-backlog', pillar: 'docs', title: 'docs/other/ 待归类积压：docs/other/legacy.md', path: 'docs/other/legacy.md', anchor: 'docs/other/legacy.md', status: 'needs-attention', detail: '积压于 docs/other/', selectable: true },
          ],
        },
      ],
      actionableItems: [
        { id: 'docs:budget:docs/explanation/design/oversized.md', kind: 'size-warning', pillar: 'docs', title: '文档超预算：docs/explanation/design/oversized.md', path: 'docs/explanation/design/oversized.md', anchor: 'docs/explanation/design/oversized.md', status: 'needs-attention', detail: '超过 46080 B', selectable: true },
        { id: 'docs:link:README.md::docs/other/progress.md', kind: 'broken-link', pillar: 'docs', title: '引用已停用文档：README.md → docs/other/progress.md', path: 'README.md', source: 'README.md', target: 'docs/other/progress.md', resolved: 'docs/other/progress.md', reason: 'forbidden-target', anchor: 'README.md', status: 'fail', detail: '引用了已停用的 docs/other/progress.md', selectable: true },
        { id: 'docs:other:docs/other/legacy.md', kind: 'other-backlog', pillar: 'docs', title: 'docs/other/ 待归类积压：docs/other/legacy.md', path: 'docs/other/legacy.md', anchor: 'docs/other/legacy.md', status: 'needs-attention', detail: '积压于 docs/other/', selectable: true },
      ],
    },
  };

  const sandbox = {
    URL,
    URLSearchParams,
    confirm(message) {
      assert.match(message, /acme\/docs-demo.*文档待治项 3 项/);
      for (const item of detailPayload.documentGovernance.actionableItems) assert.ok(message.includes(item.id));
      return true;
    },
    location: { href: 'http://127.0.0.1:4328/xieshu/repo-governance/?repository=acme%2Fdocs-demo&tab=docs', search: '?repository=acme%2Fdocs-demo&tab=docs' },
    history: { replaceState() {} },
    document: {
      getElementById: id => byId.get(id) ?? null,
      createElement: tag => makeElement(tag),
      createTextNode: text => ({ nodeType: 3, textContent: String(text) }),
      querySelectorAll: sel => {
        if (sel === '[data-tab]') return [byId.get('tab-btn-mechanical'), byId.get('tab-btn-docs')];
        return [];
      },
    },
    fetch: async (url, options = {}) => {
      calls.push({ url, method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : null });
      if (url === './api/service') return { ok: true, status: 200, json: async () => ({ ok: true }) };
      if (url.startsWith('./api/detail')) return { ok: true, status: 200, json: async () => detailPayload };
      if (url === './api/issue-draft') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            title: 'docs(governance): 办理 3 项文档治理待治项',
            body: '## 目标\n办理文档治理待治项',
            url: 'https://github.com/acme/docs-demo/issues/new?title=docs',
            truncated: false,
          }),
        };
      }
      if (url === './api/orca-launch') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            launched: true,
            selectionDigest: 'deadbeef'.repeat(8),
            sessionId: '11111111-2222-4333-8444-000000000001',
            message: '已为选中欠账唤起本仓原生 Orca 会话',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  };

  const clientSource = await readFile(new URL('../packages/repo-governance/client/repo-governance.js', import.meta.url), 'utf8');
  runInNewContext(clientSource, sandbox);
  await new Promise(resolve => setTimeout(resolve, 20));

  // Tab 2 active via ?tab=docs
  assert.equal(byId.get('tab-panel-docs').hidden, false);
  assert.equal(byId.get('tab-panel-mechanical').hidden, true);

  // Top document-class injection status strip renders all 4 cards
  assert.equal(byId.get('docs-injection-strip').children.length, 4);
  assert.match(collectText(byId.get('docs-injection-strip')), /xieshu-flow 三端技能.*xieshu-governance 三端技能.*仓内共用治理规则段/);

  // Recent merged governance commits summary renders
  assert.match(collectText(byId.get('docs-recent-commits')), /aaaaaaaa.*docs: sync architecture rules/);

  // 5 governance zones + budget progress bars + broken-link direct locator
  const zonesContainer = byId.get('docs-zones-container');
  assert.equal(zonesContainer.children.length, 5);
  assert.deepEqual(
    zonesContainer.children.map(z => z.dataset.docZone),
    ['resident-entries', 'governance-rules', 'live-docs', 'frozen-drafts', 'actionable-issues'],
  );
  const progressBars = findAll(zonesContainer, n => n.attributes?.get('role') === 'progressbar');
  assert.ok(progressBars.length >= 3, '应渲染预算进度条');
  const zonesText = collectText(zonesContainer);
  assert.match(zonesText, /README\.md → docs\/other\/progress\.md/);
  assert.match(zonesText, /引用已停用文档/);
  assert.match(zonesText, /165 份/);

  // Select all actionable doc items -> trigger Entry ② (GitHub issue draft) & Entry ③ (Orca launch)
  byId.get('btn-docs-select-all').dispatch('click');
  assert.equal(byId.get('docs-selected-count').textContent, '已勾选 3 项文档待治项');
  assert.equal(byId.get('btn-docs-entry-issue').disabled, false);
  assert.equal(byId.get('btn-docs-entry-orca').disabled, false);

  byId.get('btn-docs-entry-issue').dispatch('click');
  await new Promise(resolve => setTimeout(resolve, 10));
  const draftCall = calls.find(c => c.url === './api/issue-draft');
  assert.equal(draftCall.body.items.length, 3);
  assert.equal(byId.get('issue-modal').open, true);
  assert.match(byId.get('issue-github-link').href, /^https:\/\/github\.com\/acme\/docs-demo\/issues\/new/);

  byId.get('btn-docs-entry-orca').dispatch('click');
  await new Promise(resolve => setTimeout(resolve, 10));
  const orcaCall = calls.find(c => c.url === './api/orca-launch');
  assert.equal(orcaCall.body.itemIds.length, 3);
  assert.equal(orcaCall.body.commitSha, sampleSha);
  assert.equal(orcaCall.body.confirmed, true);
});

test('AC2: 旧文档治理前端 8 项冗余与路径白名单表单均已彻底移除', async () => {
  const html = await readFile(new URL('../packages/repo-governance/client/index.html', import.meta.url), 'utf8');
  const js = await readFile(new URL('../packages/repo-governance/client/repo-governance.js', import.meta.url), 'utf8');
  const precommitHtml = await readFile(new URL('../packages/precommit-workbench/client/index.html', import.meta.url), 'utf8');
  const precommitJs = await readFile(new URL('../packages/precommit-workbench/client/precommit.js', import.meta.url), 'utf8');

  for (const forbidden of [
    'governance-overview-tree',
    '文档治理全景图',
    'governance-shared-rules',
    'copy-governance-prompt',
    '复制提示词',
    'governance-apply',
    'copy-audit-prompt',
    '复制只读体检提示词',
    'dispatch-governance',
    '派 Agent 改造',
    'governance-dispatch-dialog',
    'governance-dispatch-progress',
    'governance-unplanned',
    'gate-allowlist-editor',
    'gate-allowlist-paths',
    'gate-allowlist-enabled',
    'data-gate-allowlist',
  ]) {
    assert.ok(!html.includes(forbidden), `repo-governance index.html 不得包含旧冗余: ${forbidden}`);
    assert.ok(!js.includes(forbidden), `repo-governance.js 不得包含旧冗余: ${forbidden}`);
    assert.ok(!precommitHtml.includes(forbidden), `precommit index.html 不得包含旧冗余: ${forbidden}`);
    assert.ok(!precommitJs.includes(forbidden), `precommit.js 不得包含旧冗余: ${forbidden}`);
  }

  for (const removed of [
    '../packages/document-governance/client/governance.html',
    '../packages/document-governance/client/governance.js',
    '../packages/document-governance/client/governance.css',
    '../packages/document-governance/client/governance-rules.txt',
    '../packages/document-governance/src/controller.mjs',
  ]) {
    await assert.rejects(access(new URL(removed, import.meta.url)), { code: 'ENOENT' }, `${removed} 应已移除`);
  }
});
