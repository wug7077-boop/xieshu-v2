import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

const SHA = /^[a-f0-9]{40}$/;

export const DEFAULT_REVIEW_FINDING_LIMITS = Object.freeze({
  maxFindings: 10,
  maxFieldChars: 400,
  maxTotalChars: 6000,
});

export const DEFAULT_REVIEW_SUMMARY_LIMIT = 1000;
export const DEFAULT_REPAIR_MEMORY_LIMIT = 5;
const MAX_REPAIR_HIGHLIGHTS = 3;
const MAX_REPAIR_HIGHLIGHT_CHARS = 160;
const MAX_REPAIR_REASON_CHARS = 160;
const MAX_REPAIR_LABEL_CHARS = 64;

export const DEFAULT_PATH_GATE_LIMITS = Object.freeze({
  maxViolations: 50,
  maxFieldChars: 400,
});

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

function formatLabeledField(label, value, { wellFormed = true } = {}) {
  const raw = String(value ?? '');
  const normalized = (wellFormed ? raw.toWellFormed() : raw).replace(/\r\n?/g, '\n');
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
    const pathText = toWellFormedString(item?.path);
    const location = Number.isSafeInteger(item?.line) && item.line > 0 ? `${pathText}:${item.line}` : pathText;
    const impactText = toWellFormedString(item?.impact);
    return `${location} ${impactText}`.trim();
  });
  if (omittedFindings > 0) lines.push(`另有 ${omittedFindings} 项审查发现已按预算省略`);
  return normalizeText(lines.join('\n'), limit);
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

/** Safely trim and bound arbitrary text without splitting UTF-16 surrogate pairs. */
export function boundFeedbackText(value, limit = DEFAULT_REVIEW_SUMMARY_LIMIT) {
  return normalizeText(value, boundedInt(limit, DEFAULT_REVIEW_SUMMARY_LIMIT, 1));
}

function shortDigest(payload) {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(payload)))).slice(0, 16);
}

function firstLines(text, maxLines, maxChars) {
  const wellFormed = toWellFormedString(text);
  if (!wellFormed.trim()) return [];
  const lines = [];
  for (const raw of wellFormed.replace(/\r\n?/g, '\n').split('\n')) {
    const clean = normalizeText(raw, maxChars);
    if (!clean) continue;
    lines.push(clean);
    if (lines.length >= maxLines) break;
  }
  return lines;
}

function findingLocation(item) {
  const pathText = toWellFormedString(item?.path).trim();
  return Number.isSafeInteger(item?.line) && item.line > 0 ? `${pathText}:${item.line}` : pathText;
}

/** Extract a deterministic, compact repair-memory entry from a gate rejection outcome. */
export function buildRepairMemoryEntry({round, sha, stage, gateId, outcome} = {}) {
  const safeRound = Number.isSafeInteger(round) && round > 0 ? round : 0;
  const safeSha = typeof sha === 'string' ? normalizeText(sha, 64).toLowerCase() : '';
  const safeStage = normalizeText(stage, MAX_REPAIR_LABEL_CHARS);
  const safeGateId = normalizeText(gateId, MAX_REPAIR_LABEL_CHARS);
  const safeReason = normalizeText(outcome?.reason, MAX_REPAIR_REASON_CHARS) || 'rejected';
  const receipt = outcome?.receipt && typeof outcome.receipt === 'object' ? outcome.receipt : null;

  let highlights = [];
  let signatureKind = 'generic';
  let signatureKeys = [];

  if (receipt?.kind === 'review' && Array.isArray(receipt.findings) && receipt.findings.length > 0) {
    signatureKind = 'review';
    const top = receipt.findings.slice(0, MAX_REPAIR_HIGHLIGHTS);
    highlights = top
      .map(item => {
        const loc = findingLocation(item);
        const detail = normalizeText(item?.impact || item?.trigger, MAX_REPAIR_HIGHLIGHT_CHARS);
        return normalizeText([loc, detail].filter(Boolean).join(' '), MAX_REPAIR_HIGHLIGHT_CHARS);
      })
      .filter(Boolean);
    signatureKeys = top
      .map(item => `${normalizeText(item?.path, 120)}|${normalizeText(item?.impact || item?.trigger, 120)}`)
      .sort();
  } else if (receipt?.kind === 'path-gate' && Array.isArray(receipt.pathGate?.violations) && receipt.pathGate.violations.length > 0) {
    signatureKind = 'path-gate';
    const top = receipt.pathGate.violations.slice(0, MAX_REPAIR_HIGHLIGHTS);
    highlights = top
      .map(item => normalizeText([item?.rule, item?.path].filter(Boolean).join(': '), MAX_REPAIR_HIGHLIGHT_CHARS))
      .filter(Boolean);
    signatureKeys = top
      .map(item => `${normalizeText(item?.rule, 80)}|${normalizeText(item?.path, 120)}`)
      .sort();
  } else if (receipt?.kind === 'verification') {
    signatureKind = 'verification';
    highlights = firstLines(outcome?.summary, MAX_REPAIR_HIGHLIGHTS, MAX_REPAIR_HIGHLIGHT_CHARS);
    if (!highlights.length) highlights = [normalizeText(safeReason, MAX_REPAIR_HIGHLIGHT_CHARS)];
    // Exclude volatile checkUrl so repeated CI failures on the same reason produce the same fingerprint.
    signatureKeys = [safeReason];
  } else {
    highlights = firstLines(outcome?.summary, MAX_REPAIR_HIGHLIGHTS, MAX_REPAIR_HIGHLIGHT_CHARS);
    if (!highlights.length) highlights = [normalizeText(safeReason, MAX_REPAIR_HIGHLIGHT_CHARS)];
    signatureKeys = highlights;
  }

  const fingerprint = shortDigest([signatureKind, safeStage, safeGateId, safeReason, signatureKeys]);
  return {
    round: safeRound,
    sha: safeSha,
    stage: safeStage,
    gateId: safeGateId,
    reason: safeReason,
    fingerprint,
    highlights,
  };
}

/** Purely append a repair-memory entry while keeping at most maxEntries recent items. */
export function appendRepairHistory(history, entry, maxEntries = DEFAULT_REPAIR_MEMORY_LIMIT) {
  const limit = boundedInt(maxEntries, DEFAULT_REPAIR_MEMORY_LIMIT, 0);
  const list = Array.isArray(history) ? history.filter(item => item && typeof item === 'object') : [];
  const next = entry && typeof entry === 'object' ? [...list, entry] : list;
  return limit === 0 ? [] : next.slice(-limit);
}

/** Detect prior occurrences and consecutive repeats of the current failure fingerprint. */
export function analyzeRepairRepeat(history, currentEntry) {
  const list = Array.isArray(history) ? history.filter(item => item && typeof item === 'object') : [];
  const fingerprint = typeof currentEntry?.fingerprint === 'string' && currentEntry.fingerprint
    ? currentEntry.fingerprint
    : '';
  if (!fingerprint || list.length === 0) {
    return {repeatCount: 0, consecutiveSame: false, priorRounds: []};
  }
  const priorRounds = [];
  for (const item of list) {
    if (item.fingerprint === fingerprint) {
      priorRounds.push(Number.isSafeInteger(item.round) ? item.round : 0);
    }
  }
  const consecutiveSame = list.at(-1)?.fingerprint === fingerprint;
  return {
    repeatCount: priorRounds.length,
    consecutiveSame,
    priorRounds,
  };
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
