/**
 * 入口 ② 纯函数：按勾选的治理欠账生成标准工单预览与 GitHub 原生 /issues/new?... 预填链接。
 * 严格约束：零网络、零文件系统、零 GitHub 写凭据。
 */
import { badRequest, validateRepository } from '@xieshu-v2/project-console';

const MAX_URL_LENGTH = 7200;

function sanitizeLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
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
      id: item.id.trim(),
      pillar: sanitizeLine(item.pillar || 'ci'),
      title: sanitizeLine(item.title || item.id),
      status: sanitizeLine(item.status || 'missing'),
      detail: sanitizeLine(item.detail || ''),
      anchor: item.anchor ? sanitizeLine(item.anchor) : null,
    };
  });

  const [owner, repoName] = repo.split('/');
  const title = normalizedItems.length === 1
    ? `chore(governance): 补齐治理欠账 — ${normalizedItems[0].title}`
    : `chore(governance): 补齐 ${normalizedItems.length} 项机械治理欠账`;

  const metaLines = [
    `- 受管仓库：\`${repo}\``,
    ...(binding?.template ? [`- 绑定策略：\`${binding.template}\` / 档位 \`${binding.tier ?? 'standard'}\`${binding.traits?.length ? ` / 特征 \`${binding.traits.join(', ')}\`` : ''}`] : []),
    ...(commitSha ? [`- 核验提交：\`${commitSha}\``] : []),
  ];

  const itemLines = normalizedItems.map((item, idx) =>
    `${idx + 1}. **[${item.pillar}] ${item.title}**（当前状态：\`${item.status}\`${item.anchor ? `，落点：\`${item.anchor}\`` : ''}）\n   - 说明：${item.detail || '待按治理模板补齐并验证'}`,
  );

  const body = [
    '## 目标',
    '',
    '补齐多仓治理中心识别出的机械治理欠账，并完成仓内与 CI `gate-report.json` 实证。',
    '',
    '## 上下文',
    '',
    ...metaLines,
    '',
    '## 待处理欠账清单',
    '',
    ...itemLines,
    '',
    '## 建议办理步骤',
    '',
    '1. 在受管工作树内运行 `xieshu governance inspect` 与 `xieshu governance plan-adapt` 核对当前契约与槽位。',
    '2. 通过 `xieshu governance init` / `apply-manifest` / `gate register` 更新 `docs/code-governance.json`（勿绕过护栏直改清单）。',
    '3. 补齐对应门禁脚本、测试与 CI `gate-report.json` 产物上传配置。',
    '4. 运行 `xieshu governance run-gates` 与 `xieshu governance verify` 确认全部通过。',
    '',
    '## 验收条件',
    '',
    '- 上述全部欠账项在本地与 PR CI 均通过校验，无未经双签批准的豁免或降档。',
    '- 当前提交 SHA 产出有效且一致的 CI `gate-report.json` Artifact。',
  ].join('\n');

  const labels = ['governance'];
  const baseUrl = `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/issues/new`;
  const buildUrl = bodyText => {
    const params = new URLSearchParams();
    params.set('title', title);
    params.set('body', bodyText);
    params.set('labels', labels.join(','));
    return `${baseUrl}?${params.toString()}`;
  };

  let url = buildUrl(body);
  let truncated = false;
  if (url.length > MAX_URL_LENGTH) {
    truncated = true;
    const notice = '\n\n> 正文因 URL 长度限制已截断，请在多仓治理中心弹窗中点击「复制完整正文」粘贴。';
    let limit = Math.max(400, Math.floor(body.length * (MAX_URL_LENGTH / url.length)) - notice.length - 120);
    let candidate = body.slice(0, limit) + notice;
    url = buildUrl(candidate);
    while (url.length > MAX_URL_LENGTH && limit > 200) {
      limit = Math.floor(limit * 0.8);
      candidate = body.slice(0, limit) + notice;
      url = buildUrl(candidate);
    }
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
