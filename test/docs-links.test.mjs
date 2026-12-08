import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { auditLiveDocuments, isLiveDocPath } from '../src/domain/document-audit.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const ignoredDirs = new Set(['.git', 'node_modules', '.xieshu']);

function snapshotRepository() {
  const treePaths = new Map();
  const files = new Map();
  const fileSizes = new Map();

  function walk(relativeDir) {
    const absoluteDir = relativeDir ? path.join(repoRoot, relativeDir) : repoRoot;
    for (const entry of readdirSync(absoluteDir, { withFileTypes: true })) {
      if (!relativeDir && ignoredDirs.has(entry.name)) continue;
      const rel = relativeDir ? path.posix.join(relativeDir, entry.name) : entry.name;
      if (entry.isDirectory()) {
        treePaths.set(rel, 'tree');
        walk(rel);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        treePaths.set(rel, 'blob');
        if (rel.endsWith('.md')) {
          const absolute = path.join(repoRoot, rel);
          const stat = statSync(absolute);
          fileSizes.set(rel, stat.size);
          if (isLiveDocPath(rel) || stat.size <= 100_000) {
            files.set(rel, readFileSync(absolute, 'utf8'));
          }
        }
      }
    }
  }

  walk('');
  return { treePaths, files, fileSizes };
}

const snapshot = snapshotRepository();
const audit = auditLiveDocuments({
  ...snapshot,
  forbiddenLinks: ['docs/other/progress.md'],
});

test('活文档中的相对链接均指向存在的文件和锚点，且不再链接已停用的 progress.md', () => {
  assert.ok(audit.summary.liveDocCount > 0);
  const broken = audit.brokenLinks.map(
    (item) => `${item.source} → ${item.target}（${item.detail}）`,
  );
  assert.deepEqual(broken, [], `活文档存在失效链接：\n${broken.join('\n')}`);
});

test('活文档体积与行数均在上下文预算上限内', () => {
  assert.ok(audit.summary.liveDocCount > 0);
  const warnings = audit.sizeWarnings.map((item) => `${item.path}（${item.detail}）`);
  assert.deepEqual(
    warnings,
    [],
    `活文档超出体积或行数预算，请按专题拆分或下沉为测试/检查：\n${warnings.join('\n')}`,
  );
});
