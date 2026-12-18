const MAX_REPAIR_HIGHLIGHTS = 3;
const MAX_REPAIR_HIGHLIGHT_CHARS = 160;
const MAX_REPAIR_REASON_CHARS = 160;
function boundedInt(value, fallback, min) {
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}

function toWellFormedString(value) {
  return typeof value === 'string' ? value.toWellFormed() : '';
}

function sliceWithoutBrokenSurrogate(text, length) {
  if (length <= 0) return '';
  if (text.length <= length) return text;
  const cut = text.slice(0, length);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function truncateRaw(text, limit) {
  const wellFormed = toWellFormedString(text);
  if (wellFormed.length <= limit) return wellFormed;
  if (limit <= 3) return sliceWithoutBrokenSurrogate(wellFormed, limit);
  return sliceWithoutBrokenSurrogate(wellFormed, limit - 3) + '...';
}

function normalizeText(value, limit) {
  const normalized = toWellFormedString(value).replace(/\r\n?/g, '\n').trim();
  if (normalized.length <= limit) return normalized;
  if (limit <= 3) return sliceWithoutBrokenSurrogate(normalized, limit);
  return sliceWithoutBrokenSurrogate(normalized, limit - 3).trimEnd() + '...';
}

function formatLabeledField(label, value, { wellFormed = true } = {}) {
  const raw = String(value ?? '');
  const normalized = (wellFormed ? raw.toWellFormed() : raw).replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 1) return `  ${label}: ${lines[0]}`;
  return [`  ${label}: ${lines[0]}`, ...lines.slice(1).map(line => `    ${line}`)].join('\n');
}

/** Deterministically render a structured review-findings block for Orca feedback messages. */
export function formatReviewFeedbackBlock(reviewFeedback, { wellFormed = true } = {}) {
  if (!reviewFeedback || typeof reviewFeedback !== 'object') return '';
  const findings = Array.isArray(reviewFeedback.findings) ? reviewFeedback.findings : [];
  const totalFindings = Number.isSafeInteger(reviewFeedback.totalFindings) && reviewFeedback.totalFindings >= findings.length
    ? reviewFeedback.totalFindings
    : findings.length;
  const omittedFindings = Number.isSafeInteger(reviewFeedback.omittedFindings) && reviewFeedback.omittedFindings >= 0
    ? reviewFeedback.omittedFindings
    : Math.max(0, totalFindings - findings.length);
  const advisoryFindings = Number.isSafeInteger(reviewFeedback.advisoryFindings) && reviewFeedback.advisoryFindings > 0
    ? reviewFeedback.advisoryFindings
    : 0;
  const rawDelegationId = typeof reviewFeedback.delegationId === 'string' ? reviewFeedback.delegationId : '';
  const delegationId = (wellFormed ? rawDelegationId.toWellFormed() : rawDelegationId).trim();
  if (!delegationId && findings.length === 0 && omittedFindings === 0 && advisoryFindings === 0) return '';

  const lines = [
    'reviewFeedback:',
    ...(delegationId ? [`delegationId: ${delegationId}`] : []),
    `findings (${findings.length}/${totalFindings}):`,
  ];
  for (let index = 0; index < findings.length; index++) {
    const item = findings[index] ?? {};
    const rawPath = typeof item.path === 'string' ? item.path : '';
    const pathText = wellFormed ? rawPath.toWellFormed() : rawPath;
    const location = Number.isSafeInteger(item.line) && item.line > 0 ? `${pathText}:${item.line}` : pathText;
    const side = item.side === 'base' ? 'base' : 'candidate';
    lines.push(`${index + 1}. ${location} (${side})`);
    lines.push(formatLabeledField('trigger', item.trigger, { wellFormed }));
    lines.push(formatLabeledField('impact', item.impact, { wellFormed }));
    lines.push(formatLabeledField('evidence', item.evidence, { wellFormed }));
    lines.push(formatLabeledField('counterevidence', item.counterevidence, { wellFormed }));
  }
  if (omittedFindings > 0) {
    lines.push(`omittedFindings: ${omittedFindings}（共 ${totalFindings} 项，已展示 ${findings.length} 项，其余 ${omittedFindings} 项按预算省略）`);
  }
  if (advisoryFindings > 0) {
    lines.push(`advisoryFindings: ${advisoryFindings}（另有 ${advisoryFindings} 项非阻塞 advisory 保留在原审查委托结论中，无需为此返修。）`);
  }
  return lines.join('\n');
}

/** Deterministically render compact prior-round failure history and soft-stop guidance for author feedback. */
export function formatRepairHistoryBlock(repairHistory, repeat) {
  if (!Array.isArray(repairHistory) || repairHistory.length === 0) return '';
  const entries = repairHistory.filter(item => item && typeof item === 'object');
  if (entries.length === 0) return '';
  const lines = [`repairHistory (${entries.length}):`];
  for (const entry of entries) {
    const roundLabel = Number.isSafeInteger(entry.round) && entry.round > 0 ? `round ${entry.round}` : 'round ?';
    const gateLabel = [toWellFormedString(entry.stage).trim(), toWellFormedString(entry.gateId).trim()].filter(Boolean).join('/');
    const shortSha = toWellFormedString(entry.sha).slice(0, 12);
    const reasonText = typeof entry.reason === 'string' && entry.reason ? normalizeText(entry.reason, MAX_REPAIR_REASON_CHARS) : '';
    lines.push([`- ${roundLabel}`, gateLabel && `[${gateLabel}]`, shortSha, reasonText].filter(Boolean).join(' '));
    const highlights = Array.isArray(entry.highlights) ? entry.highlights.slice(0, MAX_REPAIR_HIGHLIGHTS) : [];
    for (const item of highlights) {
      const clean = normalizeText(item, MAX_REPAIR_HIGHLIGHT_CHARS);
      if (clean) lines.push(`  * ${clean}`);
    }
  }
  const repeated = Boolean(repeat?.consecutiveSame) ||
    (Number.isSafeInteger(repeat?.repeatCount) && repeat.repeatCount >= 2);
  if (repeated) {
    const prior = Array.isArray(repeat?.priorRounds) && repeat.priorRounds.length > 0
      ? `（先前轮次：${repeat.priorRounds.join('、')}）`
      : '';
    lines.push(
      `repeatWarning: 检测到相似失败重复出现${prior}。请先检查定稿前提与验收条件是否存在冲突，避免在同一错误假设上继续局部返修；如确有前提冲突或无法在不突破约束下修复，请按任务卡输出 XIESHU_BLOCKED 退回重审。`,
    );
  }
  return lines.join('\n');
}
