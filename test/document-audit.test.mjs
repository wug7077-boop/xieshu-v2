import assert from 'node:assert/strict';
import test from 'node:test';
import {
  auditLiveDocuments,
  DEFAULT_FORBIDDEN_LINKS,
  GOVERNANCE_READ_LIMIT,
  isLiveDocPath,
} from '../src/domain/document-audit.mjs';

test('isLiveDocPath 识别活文档并排除历史快照与草稿目录', () => {
  assert.equal(isLiveDocPath('AGENTS.md'), true);
  assert.equal(isLiveDocPath('CLAUDE.md'), true);
  assert.equal(isLiveDocPath('README.md'), true);
  assert.equal(isLiveDocPath('docs/document-governance.md'), true);
  assert.equal(isLiveDocPath('docs/agents/task-card.md'), true);
  assert.equal(isLiveDocPath('docs/reference/architecture.md'), true);
  assert.equal(isLiveDocPath('docs/how-to/delivery-cli.md'), true);
  assert.equal(isLiveDocPath('docs/adr/0001-delivery-engine.md'), true);
  assert.equal(isLiveDocPath('docs/explanation/design/foo.md'), true);

  assert.equal(isLiveDocPath('docs/history/old.md'), false);
  assert.equal(isLiveDocPath('.scratch/topic/spec.md'), false);
  assert.equal(isLiveDocPath('.out-of-scope/idea.md'), false);
  assert.equal(isLiveDocPath('docs/other/notes.md'), false);
  assert.equal(isLiveDocPath('docs/reference/product-flows.json'), false);
});

test('auditLiveDocuments 检测预算超限、行数超限与超过 100KB 读取上限的文档', () => {
  const longAgents = Array.from({ length: 105 }, (_, i) => `- 规则 ${i + 1}`).join('\n') + '\n';
  const bigRef = '# 大参考\n' + 'x'.repeat(50_000);
  const files = new Map([
    ['AGENTS.md', longAgents],
    ['README.md', '# 项目\n'],
    ['docs/reference/big.md', bigRef],
    ['docs/how-to/huge.md', null],
    ['docs/history/archive.md', '# 历史\n' + 'z'.repeat(120_000)],
  ]);
  const treePaths = new Map([
    ['AGENTS.md', 'blob'],
    ['README.md', 'blob'],
    ['CLAUDE.md', 'blob'],
    ['docs/reference/big.md', 'blob'],
    ['docs/how-to/huge.md', 'blob'],
    ['docs/history/archive.md', 'blob'],
  ]);
  const fileSizes = new Map([
    ['AGENTS.md', Buffer.byteLength(longAgents)],
    ['README.md', 9],
    ['CLAUDE.md', 9_000],
    ['docs/reference/big.md', Buffer.byteLength(bigRef)],
    ['docs/how-to/huge.md', GOVERNANCE_READ_LIMIT + 512],
    ['docs/history/archive.md', 120_007],
  ]);

  const report = auditLiveDocuments({ files, treePaths, fileSizes });
  assert.equal(report.summary.liveDocCount, 5);
  assert.equal(report.summary.unreadLargeCount, 1);
  assert.equal(report.summary.sizeWarningCount, 4);
  assert.equal(report.inventory[0].path, 'docs/how-to/huge.md');
  assert.equal(report.inventory[0].unreadOverLimit, true);
  assert.ok(!report.inventory.some((item) => item.path === 'docs/history/archive.md'));

  const byPath = new Map(report.sizeWarnings.map((item) => [item.path, item]));
  assert.match(byPath.get('AGENTS.md').detail, /行数 105 行超过预算上限 100 行/);
  assert.match(byPath.get('CLAUDE.md').detail, /体积 9000 B 超过预算上限 8192 B/);
  assert.match(byPath.get('docs/reference/big.md').detail, /超过预算上限 46080 B/);
  assert.match(byPath.get('docs/how-to/huge.md').detail, /超过文档治理单文件读取上限/);
});

test('auditLiveDocuments 校验相对链接、跨文件锚点、忽略代码块并识别禁用目标', () => {
  const files = new Map([
    [
      'README.md',
      [
        '# 首页',
        '',
        '查看 [架构](docs/reference/arch.md#核心约束) 与 [本页](#首页)。',
        '代码样例 `[假链接](missing.md)` 不计入；[`源码`](src/index.mjs) 须核对。',
        '```md',
        '[围栏内假链接](not-real.md)',
        '```',
        '坏链接：[缺文件](docs/reference/none.md)、[坏锚点](docs/reference/arch.md#不存在)、[停用](docs/other/progress.md)。',
      ].join('\n'),
    ],
    ['docs/reference/arch.md', '# 架构\n\n## 核心约束\n\n[回首页](#缺少本页锚点)\n'],
  ]);
  const treePaths = new Map([
    ['README.md', 'blob'],
    ['docs/reference/arch.md', 'blob'],
    ['docs/other/progress.md', 'blob'],
    ['src/index.mjs', 'blob'],
  ]);

  const report = auditLiveDocuments({
    files,
    treePaths,
    forbiddenLinks: ['docs/other/progress.md'],
  });
  assert.equal(report.summary.brokenLinkCount, 4);
  assert.deepEqual(
    report.brokenLinks.map((item) => [item.source, item.target, item.reason]),
    [
      ['README.md', 'docs/reference/none.md', 'missing-target'],
      ['README.md', 'docs/reference/arch.md#不存在', 'missing-anchor'],
      ['README.md', 'docs/other/progress.md', 'forbidden-target'],
      ['docs/reference/arch.md', '#缺少本页锚点', 'missing-anchor'],
    ],
  );
});

test('auditLiveDocuments 补齐 docs/explanation/ 体积预算与 docs/other/ 积压统计，并导出默认停用链接清单', () => {
  assert.ok(DEFAULT_FORBIDDEN_LINKS.includes('docs/other/progress.md'));
  const okDesign = '# 正常设计\n' + 'a'.repeat(1024);
  const bigExplanation = '# 超大解释说明\n' + 'b'.repeat(50_000);
  const files = new Map([
    ['docs/explanation/design/ok.md', okDesign],
    ['docs/explanation/research/too-big.md', bigExplanation],
    ['docs/other/legacy-note.md', '# 积压文档\n'],
  ]);
  const treePaths = new Map([
    ['docs/explanation/design/ok.md', 'blob'],
    ['docs/explanation/research/too-big.md', 'blob'],
    ['docs/other/.gitkeep', 'blob'],
    ['docs/other/legacy-note.md', 'blob'],
    ['docs/other/legacy-governance.json', 'blob'],
  ]);
  const fileSizes = new Map([
    ['docs/explanation/design/ok.md', Buffer.byteLength(okDesign)],
    ['docs/explanation/research/too-big.md', Buffer.byteLength(bigExplanation)],
    ['docs/other/.gitkeep', 0],
    ['docs/other/legacy-note.md', 15],
    ['docs/other/legacy-governance.json', 120],
  ]);

  const report = auditLiveDocuments({ files, treePaths, fileSizes });
  assert.equal(report.summary.explanationDocCount, 2);
  assert.equal(report.summary.explanationOverBudgetCount, 1);
  assert.equal(report.summary.otherBacklogCount, 2);
  assert.equal(report.summary.otherBacklogBytes, 135);
  assert.deepEqual(
    report.otherBacklog.map((item) => item.path),
    ['docs/other/legacy-governance.json', 'docs/other/legacy-note.md'],
  );
  const bigItem = report.inventory.find((item) => item.path === 'docs/explanation/research/too-big.md');
  assert.equal(bigItem.budgetId, 'explanation');
  assert.equal(bigItem.maxBytes, 46_080);
  assert.equal(bigItem.overBudget, true);
  assert.ok(report.sizeWarnings.some((w) => w.path === 'docs/explanation/research/too-big.md'));
});
