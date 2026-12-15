import { posix } from 'node:path';

export const GOVERNANCE_READ_LIMIT = 100_000;

export const DEFAULT_FORBIDDEN_LINKS = Object.freeze([
  'docs/other/progress.md',
  'docs/progress.md',
]);

export const DOC_BUDGETS = [
  {
    id: 'agents-entry',
    label: 'Agent 入口',
    match: (filePath) => filePath === 'AGENTS.md' || filePath === 'CLAUDE.md',
    maxBytes: 8_192,
    maxLines: 100,
  },
  {
    id: 'readme',
    label: '项目 README',
    match: (filePath) => filePath === 'README.md',
    maxBytes: 16_384,
    maxLines: null,
  },
  {
    id: 'governance',
    label: '文档治理总图',
    match: (filePath) => filePath === 'docs/document-governance.md',
    maxBytes: 16_384,
    maxLines: null,
  },
  {
    id: 'handoff',
    label: '交接摘要',
    match: (filePath) => filePath === 'HANDOFF.md',
    maxBytes: 16_384,
    maxLines: null,
  },
  {
    id: 'agent-rules',
    label: 'Agent 专题规则',
    match: (filePath) => filePath.startsWith('docs/agents/') && filePath.endsWith('.md'),
    maxBytes: 12_288,
    maxLines: null,
  },
  {
    id: 'reference-howto',
    label: '参考与操作指南',
    match: (filePath) =>
      (filePath.startsWith('docs/reference/') || filePath.startsWith('docs/how-to/')) &&
      filePath.endsWith('.md'),
    maxBytes: 46_080,
    maxLines: null,
  },
  {
    id: 'explanation',
    label: '设计与解释说明',
    match: (filePath) => filePath.startsWith('docs/explanation/') && filePath.endsWith('.md'),
    maxBytes: 46_080,
    maxLines: null,
  },
];

const LIVE_ROOT_FILES = new Set([
  'AGENTS.md',
  'CLAUDE.md',
  'HANDOFF.md',
  'README.md',
  'docs/document-governance.md',
]);

const LIVE_PREFIXES = [
  'docs/agents/',
  'docs/reference/',
  'docs/how-to/',
  'docs/adr/',
  'docs/explanation/',
  'docs/tutorials/',
];

const encoder = new TextEncoder();

export function isLiveDocPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.endsWith('.md')) return false;
  if (LIVE_ROOT_FILES.has(filePath)) return true;
  return LIVE_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

export function budgetForLiveDoc(filePath) {
  return DOC_BUDGETS.find((rule) => rule.match(filePath)) ?? null;
}

export function stripFencedCode(markdown) {
  return markdown.replace(/\r\n/g, '\n').replace(/^```[\s\S]*?^```[ \t]*$/gm, '');
}

export function githubHeadingSlug(heading) {
  return heading
    .trim()
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

export function extractHeadingSlugs(markdown) {
  const counts = new Map();
  const slugs = new Set();
  for (const line of stripFencedCode(markdown).split('\n')) {
    const match = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const base = githubHeadingSlug(match[1]);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

export function extractRelativeLinks(markdown) {
  const links = [];
  const body = stripFencedCode(markdown);
  const inlinePattern = /(?<![`!])\[[^\]\n]+\]\(<?([^\s)>\n]+)>?\)/g;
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

function countLines(text) {
  if (!text) return 0;
  return text.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').length;
}

function formatSizeWarning(item) {
  const parts = [];
  if (item.unreadOverLimit) {
    parts.push(`体积 ${item.bytes} B 超过文档治理单文件读取上限（${GOVERNANCE_READ_LIMIT} B）`);
  } else if (item.maxBytes !== null && item.bytes > item.maxBytes) {
    parts.push(`体积 ${item.bytes} B 超过预算上限 ${item.maxBytes} B`);
  }
  if (item.maxLines !== null && item.lines !== null && item.lines > item.maxLines) {
    parts.push(`行数 ${item.lines} 行超过预算上限 ${item.maxLines} 行`);
  }
  return parts.join('；');
}

function resolveTreeType(treePaths, normalized) {
  if (!treePaths) return null;
  if (treePaths instanceof Map) {
    if (treePaths.has(normalized)) return treePaths.get(normalized);
    const prefix = normalized + '/';
    for (const key of treePaths.keys()) {
      if (key.startsWith(prefix)) return 'tree';
    }
    return null;
  }
  if (treePaths.has(normalized)) return 'blob';
  const prefix = normalized + '/';
  for (const key of treePaths) {
    if (key.startsWith(prefix)) return 'tree';
  }
  return null;
}

export function auditLiveDocuments({
  files = new Map(),
  treePaths = new Map(),
  fileSizes = new Map(),
  forbiddenLinks = [],
} = {}) {
  const candidatePaths = new Set();
  for (const filePath of files.keys()) {
    if (isLiveDocPath(filePath)) candidatePaths.add(filePath);
  }
  for (const filePath of fileSizes.keys()) {
    if (isLiveDocPath(filePath)) candidatePaths.add(filePath);
  }
  if (treePaths instanceof Map) {
    for (const [filePath, type] of treePaths.entries()) {
      if (type === 'blob' && isLiveDocPath(filePath)) candidatePaths.add(filePath);
    }
  }

  const forbiddenSet = new Set(forbiddenLinks);
  const slugCache = new Map();
  const getSlugs = (filePath) => {
    if (!slugCache.has(filePath)) {
      const text = files.get(filePath);
      slugCache.set(filePath, typeof text === 'string' ? extractHeadingSlugs(text) : null);
    }
    return slugCache.get(filePath);
  };

  const inventory = [];
  const sizeWarnings = [];
  const brokenLinks = [];

  const sortedPaths = [...candidatePaths].sort();
  for (const filePath of sortedPaths) {
    const text = files.get(filePath);
    const hasText = typeof text === 'string';
    const bytes = fileSizes.has(filePath)
      ? fileSizes.get(filePath)
      : hasText
        ? encoder.encode(text).byteLength
        : 0;
    const lines = hasText ? countLines(text) : null;
    const budget = budgetForLiveDoc(filePath);
    const unreadOverLimit = bytes > GOVERNANCE_READ_LIMIT;
    const overBytes = budget !== null && bytes > budget.maxBytes;
    const overLines = budget?.maxLines != null && lines !== null && lines > budget.maxLines;
    const overBudget = unreadOverLimit || overBytes || overLines;

    const item = {
      path: filePath,
      bytes,
      lines,
      budgetId: budget?.id ?? null,
      maxBytes: budget?.maxBytes ?? null,
      maxLines: budget?.maxLines ?? null,
      unreadOverLimit,
      overBudget,
    };
    inventory.push(item);

    if (overBudget) {
      sizeWarnings.push({
        path: filePath,
        bytes,
        lines,
        maxBytes: item.maxBytes,
        maxLines: item.maxLines,
        unreadOverLimit,
        detail: formatSizeWarning(item),
      });
    }

    if (!hasText) continue;

    for (const target of extractRelativeLinks(text)) {
      const [rawPathWithQuery, rawFragment = ''] = target.split('#');
      const rawPath = rawPathWithQuery.split('?')[0];
      if (!rawPath) {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          fragment = rawFragment;
        }
        const slugs = getSlugs(filePath);
        if (fragment && slugs && !slugs.has(fragment)) {
          brokenLinks.push({
            source: filePath,
            target,
            resolved: filePath,
            reason: 'missing-anchor',
            detail: `本文件缺少锚点 #${fragment}`,
          });
        }
        continue;
      }

      let decodedPath;
      try {
        decodedPath = decodeURIComponent(rawPath);
      } catch {
        brokenLinks.push({
          source: filePath,
          target,
          resolved: null,
          reason: 'invalid-encoding',
          detail: '路径编码无效',
        });
        continue;
      }

      const dir = posix.dirname(filePath);
      const joined = dir === '.' ? decodedPath : posix.join(dir, decodedPath);
      const normalized = posix.normalize(joined).replace(/\/$/, '');
      if (normalized === '..' || normalized.startsWith('../')) {
        brokenLinks.push({
          source: filePath,
          target,
          resolved: normalized,
          reason: 'missing-target',
          detail: `目标超出仓库根目录：${normalized}`,
        });
        continue;
      }

      if (normalized === '.' || normalized === '') continue;

      if (forbiddenSet.has(normalized)) {
        brokenLinks.push({
          source: filePath,
          target,
          resolved: normalized,
          reason: 'forbidden-target',
          detail: `引用了已停用的 ${normalized}`,
        });
        continue;
      }

      const targetType = resolveTreeType(treePaths, normalized);
      if (!targetType) {
        brokenLinks.push({
          source: filePath,
          target,
          resolved: normalized,
          reason: 'missing-target',
          detail: `目标不存在：${normalized}`,
        });
        continue;
      }

      if (rawFragment && normalized.endsWith('.md') && targetType !== 'tree') {
        let fragment;
        try {
          fragment = decodeURIComponent(rawFragment);
        } catch {
          fragment = rawFragment;
        }
        const slugs = getSlugs(normalized);
        if (fragment && slugs && !slugs.has(fragment)) {
          brokenLinks.push({
            source: filePath,
            target,
            resolved: normalized,
            reason: 'missing-anchor',
            detail: `目标文件缺少锚点 #${fragment}`,
          });
        }
      }
    }
  }

  inventory.sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  sizeWarnings.sort((a, b) => b.bytes - a.bytes || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const totalLiveBytes = inventory.reduce((sum, item) => sum + item.bytes, 0);
  const unreadLargeCount = inventory.filter((item) => item.unreadOverLimit).length;

  const explanationDocs = inventory.filter((item) => item.budgetId === 'explanation');
  const explanationDocCount = explanationDocs.length;
  const explanationBytes = explanationDocs.reduce((sum, item) => sum + item.bytes, 0);
  const explanationOverBudgetCount = explanationDocs.filter((item) => item.overBudget).length;

  const otherPaths = new Set();
  const collectOtherPath = (filePath) => {
    if (
      typeof filePath === 'string' &&
      filePath.startsWith('docs/other/') &&
      posix.basename(filePath) !== '.gitkeep'
    ) {
      otherPaths.add(filePath);
    }
  };
  for (const filePath of files.keys()) collectOtherPath(filePath);
  for (const filePath of fileSizes.keys()) collectOtherPath(filePath);
  if (treePaths instanceof Map) {
    for (const [filePath, type] of treePaths.entries()) {
      if (type === 'blob') collectOtherPath(filePath);
    }
  } else if (treePaths) {
    for (const filePath of treePaths) collectOtherPath(filePath);
  }
  const otherBacklog = [...otherPaths]
    .sort()
    .map((filePath) => {
      const text = files.get(filePath);
      const bytes = fileSizes.has(filePath)
        ? fileSizes.get(filePath)
        : typeof text === 'string'
          ? encoder.encode(text).byteLength
          : 0;
      return { path: filePath, bytes };
    });
  const otherBacklogBytes = otherBacklog.reduce((sum, item) => sum + item.bytes, 0);

  return {
    summary: {
      liveDocCount: inventory.length,
      totalLiveBytes,
      sizeWarningCount: sizeWarnings.length,
      brokenLinkCount: brokenLinks.length,
      unreadLargeCount,
      explanationDocCount,
      explanationBytes,
      explanationOverBudgetCount,
      otherBacklogCount: otherBacklog.length,
      otherBacklogBytes,
    },
    inventory,
    sizeWarnings,
    brokenLinks,
    otherBacklog,
  };
}
