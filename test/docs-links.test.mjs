import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const liveRoots = [
  'AGENTS.md',
  'README.md',
  'docs/document-governance.md',
  'docs/agents',
  'docs/reference',
  'docs/how-to',
  'docs/adr',
  'docs/explanation',
];

function collectLiveMarkdown() {
  const files = [];
  function walk(relativePath) {
    const absolute = path.join(repoRoot, relativePath);
    if (!existsSync(absolute)) return;
    const stat = statSync(absolute);
    if (stat.isFile()) {
      if (relativePath.endsWith('.md')) files.push(relativePath);
      return;
    }
    for (const entry of readdirSync(absolute, { withFileTypes: true })) {
      walk(path.posix.join(relativePath, entry.name));
    }
  }
  for (const root of liveRoots) walk(root);
  return files.sort();
}

function stripFencedCode(markdown) {
  return markdown.replace(/^```[\s\S]*?^```[ \t]*$/gm, '');
}

function extractRelativeLinks(markdown) {
  const links = [];
  const body = stripFencedCode(markdown);
  const inlinePattern = /(?<!!)\[[^\]\n]+\]\(<?([^\s)>\n]+)>?\)/g;
  const refPattern = /^[ \t]{0,3}\[[^\]\n]+\]:[ \t]+<?([^\s>\n]+)>?/gm;
  for (const pattern of [inlinePattern, refPattern]) {
    for (const match of body.matchAll(pattern)) {
      const target = match[1];
      if (/^(?:[a-z][\w+.-]*:|[/\?])/i.test(target)) continue;
      links.push(target);
    }
  }
  return links;
}

function githubSlug(heading) {
  return heading
    .trim()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

function headingSlugs(markdown) {
  const counts = new Map();
  const slugs = new Set();
  for (const line of stripFencedCode(markdown).split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = githubSlug(match[1]);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

test('活文档中的相对链接均指向存在的文件和锚点，且不再链接已停用的 progress.md', () => {
  const files = collectLiveMarkdown();
  assert.ok(files.length > 0);
  const slugCache = new Map();
  const getSlugs = (absolute) => {
    if (!slugCache.has(absolute)) {
      slugCache.set(absolute, headingSlugs(readFileSync(absolute, 'utf8')));
    }
    return slugCache.get(absolute);
  };

  const broken = [];
  for (const rel of files) {
    const absolute = path.join(repoRoot, rel);
    const text = readFileSync(absolute, 'utf8');
    for (const target of extractRelativeLinks(text)) {
      const [rawPath, rawFragment = ''] = target.split('#');
      if (!rawPath) {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          fragment = rawFragment;
        }
        if (fragment && !getSlugs(absolute).has(fragment)) {
          broken.push(`${rel} → ${target}（本文件缺少锚点 #${fragment}）`);
        }
        continue;
      }
      let decodedPath;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        broken.push(`${rel} → ${target}（路径编码无效）`);
        continue;
      }
      const resolved = path.resolve(path.dirname(absolute), decodedPath);
      const relTarget = path.relative(repoRoot, resolved).split(path.sep).join('/');
      if (relTarget === 'docs/other/progress.md') {
        broken.push(`${rel} → ${target}（引用了已停用的 docs/other/progress.md）`);
        continue;
      }
      if (!existsSync(resolved)) {
        broken.push(`${rel} → ${target}（目标不存在：${relTarget}）`);
        continue;
      }
      if (rawFragment && resolved.endsWith('.md') && statSync(resolved).isFile()) {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          fragment = rawFragment;
        }
        if (!getSlugs(resolved).has(fragment)) {
          broken.push(`${rel} → ${target}（目标文件缺少锚点 #${fragment}）`);
        }
      }
    }
  }
  assert.deepEqual(broken, [], `活文档存在失效链接：\n${broken.join('\n')}`);
});
