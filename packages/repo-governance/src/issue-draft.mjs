/**
 * 入口 ② 纯函数：按勾选的治理欠账生成标准工单预览与 GitHub 原生 /issues/new?... 预填链接。
 * 严格约束：零网络、零文件系统、零 GitHub 写凭据。
 */
import { badRequest, validateRepository } from '@xieshu-v2/project-console';

const MAX_URL_LENGTH = 7200;

function sanitizeLine(value) {
  // A finding can quote a comment from a document. Keep it visible to the Issue parser.
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replaceAll('<!--', '&lt;!--').trim();
}

export function buildGovernanceIssueDraft({ repository, items, binding = null, commitSha = null } = {}) {
  const repo = validateRepository(repository);
  if (!Array.isArray(items) || items.length === 0) {
    badRequest('请至少勾选一条治理欠账后再生成工单');
  }
  const normalizedItems = items.map(item => {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id.trim()) {
      badRequest('欠账条目缺少有效 ID');
    }
    return {
      id: sanitizeLine(item.id),
      pillar: sanitizeLine(item.pillar || 'ci'),
      title: sanitizeLine(item.title || item.id),
      status: sanitizeLine(item.status || 'missing'),
      detail: sanitizeLine(item.detail || ''),
      anchor: item.anchor ? sanitizeLine(item.anchor) : null,
    };
  });

  const isDoc = item => item.pillar === 'docs' || item.id.startsWith('docs:');
  const isDocsOnly = normalizedItems.every(isDoc);
  const [owner, repoName] = repo.split('/');
  const title = isDocsOnly
    ? (normalizedItems.length === 1
      ? `docs(governance): 办理文档治理待治项 — ${normalizedItems[0].title}`
      : `docs(governance): 办理 ${normalizedItems.length} 项文档治理待治项`)
    : (normalizedItems.length === 1
      ? `chore(governance): 补齐治理欠账 — ${normalizedItems[0].title}`
      : `chore(governance): 补齐 ${normalizedItems.length} 项治理欠账`);

  const metaLines = [
    `- 受管仓库：\`${repo}\``,
    ...(binding?.template ? [`- 绑定策略：\`${sanitizeLine(binding.template)}\` / 档位 \`${sanitizeLine(binding.tier ?? 'standard')}\`${binding.traits?.length ? ` / 特征 \`${sanitizeLine(binding.traits.join(', '))}\`` : ''}`] : []),
    ...(commitSha ? [`- 核验提交：\`${sanitizeLine(commitSha)}\``] : []),
  ];

  const itemLines = normalizedItems.map(item =>
    `- [${item.pillar}] **${item.title}**（\`${item.id}\`，${item.status}${item.anchor ? `，\`${item.anchor}\`` : ''}）${item.detail ? ' ' + item.detail : ''}`,
  );
  const acceptance = normalizedItems.map((item, index) => {
    const criterion = isDoc(item)
      ? '该项文档治理问题已解决，相关活文档符合预算和共用规则，链接及仓内测试通过。'
      : item.id === 'ci:gate-report-receipt'
        ? '本地证据可核实报告生成、上传配置与受测提交的对应关系。'
        : '该项治理缺口已补齐，相关门禁和测试在本地通过。';
    return `- AC${index + 1}: \`${item.id}\` ${criterion}附受测版本、实际结果和可复核的证据。`;
  });
  const body = [
    '## 目标', '',
    isDocsOnly ? '解决治理中心选中的文档问题，保持活文档与规则一致。' : '解决治理中心选中的问题，保留可复核的治理证据。',
    '', '## 范围', '',
    ...metaLines, '',
    ...itemLines,
    ...(!isDocsOnly ? [
      '', '受保护的 `docs/code-governance.json` 只能经 `xieshu governance` 校验写入。',
      '发布后由平台核对 PR CI 结果及与受测提交一致的 `gate-report.json`。',
    ] : []),
    '', '## 排除', '',
    '不扩大到未勾选项，不改写 `docs/history/` 和 `.scratch/` 冻结快照。',
    ...(!isDocsOnly ? ['不得降低治理档位、缩窄保护范围或使用未经双签批准的豁免。'] : []),
    '', '## 验收条件', '',
    ...acceptance,
  ].join('\n');

  const labels = isDocsOnly ? ['governance', 'documentation'] : ['governance'];
  const baseUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues/new`;
  const buildUrl = (bodyText, issueTitle = title) => {
    const params = new URLSearchParams();
    params.set('title', issueTitle);
    params.set('body', bodyText);
    params.set('labels', labels.join(','));
    return `${baseUrl}?${params.toString()}`;
  };

  let url = buildUrl(body);
  let truncated = false;
  if (url.length > MAX_URL_LENGTH) {
    truncated = true;
    // Never prefill a partial set of criteria that could pass Issue admission.
    const notice = '正文超出链接长度限制，请在多仓治理中心点击「复制完整正文」并粘贴到这里。';
    url = buildUrl(notice);
    if (url.length > MAX_URL_LENGTH) url = buildUrl(notice, [...title].slice(0, 150).join('') + '…');
  }

  return {
    repository: repo,
    title,
    body,
    labels,
    url,
    truncated,
    credentialsUsed: false,
  };
}
