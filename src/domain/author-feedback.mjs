const SHA = /^[a-f0-9]{40}$/;

export const DEFAULT_REVIEW_FINDING_LIMITS = Object.freeze({
  maxFindings: 10,
  maxFieldChars: 400,
  maxTotalChars: 6000,
});

export const DEFAULT_REVIEW_SUMMARY_LIMIT = 1000;

export const DEFAULT_PATH_GATE_LIMITS = Object.freeze({
  maxViolations: 50,
  maxFieldChars: 400,
});

function boundedInt(value, fallback, min) {
  return Number.isSafeInteger(value) && value >= min ? value : fallback;
}

function sliceWithoutBrokenSurrogate(text, length) {
  if (length <= 0) return '';
  if (text.length <= length) return text;
  const cut = text.slice(0, length);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function truncateRaw(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= 3) return sliceWithoutBrokenSurrogate(text, limit);
  return sliceWithoutBrokenSurrogate(text, limit - 3) + '...';
}

function normalizeText(value, limit) {
  const normalized = typeof value === 'string' ? value.replace(/\r\n?/g, '\n').trim() : '';
  if (normalized.length <= limit) return normalized;
  if (limit <= 3) return sliceWithoutBrokenSurrogate(normalized, limit);
  return sliceWithoutBrokenSurrogate(normalized, limit - 3).trimEnd() + '...';
}

function findingTextChars(entry) {
  return entry.path.length + entry.trigger.length + entry.impact.length +
    entry.evidence.length + entry.counterevidence.length;
}

/** Deterministically bound reviewer findings for author-feedback receipts. */
export function compactReviewFindings(findings, limits = {}) {
  const source = Array.isArray(findings) ? findings : [];
  const totalFindings = source.length;
  const maxFindings = boundedInt(limits?.maxFindings, DEFAULT_REVIEW_FINDING_LIMITS.maxFindings, 0);
  const maxFieldChars = boundedInt(limits?.maxFieldChars, DEFAULT_REVIEW_FINDING_LIMITS.maxFieldChars, 1);
  const maxTotalChars = boundedInt(limits?.maxTotalChars, DEFAULT_REVIEW_FINDING_LIMITS.maxTotalChars, 0);

  const compacted = [];
  let usedChars = 0;
  for (const item of source) {
    if (compacted.length >= maxFindings) break;
    const entry = {
      path: normalizeText(item?.path, maxFieldChars),
      line: Number.isSafeInteger(item?.line) && item.line > 0 ? item.line : null,
      side: item?.side === 'base' ? 'base' : 'candidate',
      ...(item?.severity === 'blocking' || item?.severity === 'advisory' ? {severity: item.severity} : {}),
      trigger: normalizeText(item?.trigger, maxFieldChars),
      impact: normalizeText(item?.impact, maxFieldChars),
      evidence: normalizeText(item?.evidence, maxFieldChars),
      counterevidence: normalizeText(item?.counterevidence, maxFieldChars),
    };
    const chars = findingTextChars(entry);
    if (usedChars + chars > maxTotalChars) break;
    usedChars += chars;
    compacted.push(entry);
  }
  return {
    findings: compacted,
    totalFindings,
    omittedFindings: totalFindings - compacted.length,
  };
}

function formatLabeledField(label, value) {
  const normalized = String(value ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length === 1) return `  ${label}: ${lines[0]}`;
  return [`  ${label}: ${lines[0]}`, ...lines.slice(1).map(line => `    ${line}`)].join('\n');
}

/** Format and safely bound a concise review summary without splitting UTF-16 surrogate pairs. */
export function formatReviewSummary(compacted, maxChars = DEFAULT_REVIEW_SUMMARY_LIMIT) {
  const findings = Array.isArray(compacted?.findings) ? compacted.findings : [];
  const totalFindings = Number.isSafeInteger(compacted?.totalFindings) && compacted.totalFindings >= findings.length
    ? compacted.totalFindings
    : findings.length;
  const omittedFindings = Number.isSafeInteger(compacted?.omittedFindings) && compacted.omittedFindings >= 0
    ? compacted.omittedFindings
    : Math.max(0, totalFindings - findings.length);
  const limit = boundedInt(maxChars, DEFAULT_REVIEW_SUMMARY_LIMIT, 1);
  if (!findings.length) return normalizeText(`审查发现 ${totalFindings} 项缺陷`, limit);
  const lines = findings.map(item => {
    const pathText = typeof item?.path === 'string' ? item.path : '';
    const location = Number.isSafeInteger(item?.line) && item.line > 0 ? `${pathText}:${item.line}` : pathText;
    const impactText = typeof item?.impact === 'string' ? item.impact : '';
    return `${location} ${impactText}`.trim();
  });
  if (omittedFindings > 0) lines.push(`另有 ${omittedFindings} 项审查发现已按预算省略`);
  return normalizeText(lines.join('\n'), limit);
}

/** Deterministically render a structured review-findings block for Orca feedback messages. */
export function formatReviewFeedbackBlock(reviewFeedback) {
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
  const delegationId = typeof reviewFeedback.delegationId === 'string' ? reviewFeedback.delegationId.trim() : '';
  if (!delegationId && findings.length === 0 && omittedFindings === 0 && advisoryFindings === 0) return '';

  const lines = [
    'reviewFeedback:',
    ...(delegationId ? [`delegationId: ${delegationId}`] : []),
    `findings (${findings.length}/${totalFindings}):`,
  ];
  for (let index = 0; index < findings.length; index++) {
    const item = findings[index] ?? {};
    const pathText = typeof item.path === 'string' ? item.path : '';
    const location = Number.isSafeInteger(item.line) && item.line > 0 ? `${pathText}:${item.line}` : pathText;
    const side = item.side === 'base' ? 'base' : 'candidate';
    lines.push(`${index + 1}. ${location} (${side})`);
    lines.push(formatLabeledField('trigger', item.trigger));
    lines.push(formatLabeledField('impact', item.impact));
    lines.push(formatLabeledField('evidence', item.evidence));
    lines.push(formatLabeledField('counterevidence', item.counterevidence));
  }
  if (omittedFindings > 0) {
    lines.push(`omittedFindings: ${omittedFindings}（共 ${totalFindings} 项，已展示 ${findings.length} 项，其余 ${omittedFindings} 项按预算省略）`);
  }
  if (advisoryFindings > 0) {
    lines.push(`advisoryFindings: ${advisoryFindings}（另有 ${advisoryFindings} 项非阻塞 advisory 保留在原审查委托结论中，无需为此返修。）`);
  }
  return lines.join('\n');
}

/** Validate and bound sensitive-path rejection details for durable gate intents and feedback. */
export function normalizePathGateDetail(detail, limits = {}) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const {sha, baseSha, version, violations} = detail;
  if (typeof sha !== 'string' || !SHA.test(sha) ||
      typeof baseSha !== 'string' || !SHA.test(baseSha) ||
      typeof version !== 'string' || !version.trim() || version !== version.trim() ||
      !Array.isArray(violations) || violations.length === 0) {
    return null;
  }
  const maxViolations = boundedInt(limits?.maxViolations, DEFAULT_PATH_GATE_LIMITS.maxViolations, 0);
  const maxFieldChars = boundedInt(limits?.maxFieldChars, DEFAULT_PATH_GATE_LIMITS.maxFieldChars, 1);
  const kept = [];
  for (const entry of violations) {
    if (!entry || typeof entry !== 'object' ||
        typeof entry.path !== 'string' || !entry.path.length ||
        typeof entry.rule !== 'string' || !entry.rule.length) {
      return null;
    }
    if (kept.length < maxViolations) {
      kept.push({
        path: truncateRaw(entry.path, maxFieldChars),
        rule: truncateRaw(entry.rule, maxFieldChars),
      });
    }
  }
  const totalViolations = violations.length;
  const omittedViolations = totalViolations - kept.length;
  return {
    sha,
    baseSha,
    version: truncateRaw(version, maxFieldChars),
    violations: kept,
    ...(omittedViolations > 0 && {totalViolations, omittedViolations}),
  };
}
