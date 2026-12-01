import {createHash} from 'node:crypto';
import {realpathSync, statSync} from 'node:fs';
import path from 'node:path';
import {investigationQuestions} from '../domain/clarification-draft.mjs';
import {readTopicFile, textVersion, topicGit, writeTopicFile} from './clarification-files.mjs';

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SAFE_ID = /^[a-z0-9][a-z0-9._:-]{0,127}$/i;
const SAFE_FINDING_ID = /^[a-z0-9][a-z0-9._-]{0,47}$/i;

function requiredText(value, field) {
  if (typeof value !== 'string' || value.trim() === '') throw new TypeError(`${field} 必须是非空字符串`);
  return value.trim();
}

function safeSegment(value, field) {
  const text = requiredText(value, field);
  if (!SAFE_SEGMENT.test(text) || text === '.' || text === '..') throw new TypeError(`${field} 格式无效`);
  return text;
}

function safeId(value, field) {
  const text = requiredText(value, field);
  if (!SAFE_ID.test(text)) throw new TypeError(`${field} 格式无效`);
  return text;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function json(value) {
  return JSON.stringify(canonical(value), null, 2);
}

function validatedAffectedItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw new TypeError('input.affectedItems 必须是非空数组');
  return items.map((item, index) => {
    if (typeof item === 'string' && item.trim()) return item;
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new TypeError(`input.affectedItems[${index}] 格式无效`);
    const allowed = ['id', 'path', 'title', 'reason'];
    if (Object.keys(item).some(key => !allowed.includes(key)) || Object.keys(item).length === 0) {
      throw new TypeError(`input.affectedItems[${index}] 含不支持的字段`);
    }
    for (const [key, value] of Object.entries(item)) requiredText(value, `input.affectedItems[${index}].${key}`);
    return Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b)));
  });
}

function validatedAnsweredQuestions(ids, scope) {
  if (ids === undefined) return [];
  const questions = new Map(investigationQuestions(scope).map(question => [question.id, question]));
  if (!Array.isArray(ids) || new Set(ids).size !== ids.length || ids.some(id => !questions.has(id))) {
    throw new TypeError('answeredQuestions 必须列出原调查中不重复的问题编号，例如 I1');
  }
  return ids.map(id => questions.get(id));
}

function validateEvidenceInput(decision, dispatch, input) {
  if (!decision || typeof decision !== 'object' || !decision.binding || typeof decision.binding !== 'object') {
    throw new TypeError('decision 及其 binding 必须提供');
  }
  if (!dispatch || typeof dispatch !== 'object') throw new TypeError('dispatch 必须提供');
  const decisionId = safeId(decision.decisionId, 'decision.decisionId');
  const runId = safeId(dispatch.runId, 'dispatch.runId');
  const taskId = safeId(dispatch.taskId, 'dispatch.taskId');
  const dispatchId = safeId(dispatch.dispatchId, 'dispatch.dispatchId');
  requiredText(decision.binding.repository, 'decision.binding.repository');
  requiredText(decision.binding.topic, 'decision.binding.topic');
  requiredText(decision.binding.codeBase, 'decision.binding.codeBase');
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('input 必须提供');

  const baseline = input.baseline;
  if (!baseline || typeof baseline !== 'object' || Array.isArray(baseline)) throw new TypeError('input.baseline 必须提供原决定/回报基准');
  for (const key of ['decisionId', 'dispatchId', 'reportedSha']) requiredText(baseline[key], `input.baseline.${key}`);
  if (baseline.decisionId !== decisionId || baseline.dispatchId !== dispatchId) {
    throw new Error('input.baseline 与原决定或派工 ID 不匹配');
  }
  if (baseline.reportedSha !== decision.binding.codeBase) throw new Error('input.baseline.reportedSha 必须匹配 decision.binding.codeBase');
  const affectedItems = validatedAffectedItems(input.affectedItems);
  const answeredQuestions = validatedAnsweredQuestions(input.answeredQuestions, decision.binding.scope);
  requiredText(input.conclusion, 'input.conclusion');
  const impact = input.boundaryImpact;
  if (impact !== 'same-scope' && impact !== 'boundary-changed') throw new TypeError("input.boundaryImpact 必须是 'same-scope' 或 'boundary-changed'");
  const evidence = input.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new TypeError('input.evidence 必须提供原始证据');
  requiredText(evidence.text, 'input.evidence.text');
  requiredText(evidence.location, 'input.evidence.location');
  const findingId = input.findingId === undefined ? 'initial' : requiredText(input.findingId, 'input.findingId');
  if (!SAFE_FINDING_ID.test(findingId)) throw new TypeError('input.findingId 格式无效');
  return {decisionId, runId, taskId, dispatchId, findingId, affectedItems, answeredQuestions, returnToA: impact === 'boundary-changed'};
}

function safeTree(treePath) {
  const absolute = path.resolve(requiredText(treePath, 'treePath'));
  const real = realpathSync(absolute);
  if (absolute !== real) throw new TypeError('treePath 不得经过符号链接');
  if (!statSync(real).isDirectory()) throw new TypeError('treePath 必须是目录');
  return real;
}

/** Record a decision-bound finding as an idempotent topic research file. */
export function recordFinding(treePath, topic, decision, dispatch, input) {
  const root = safeTree(treePath);
  const slug = safeSegment(topic, 'topic');
  const ids = validateEvidenceInput(decision, dispatch, input);
  if (decision.binding.topic !== topic) throw new Error('decision.binding.topic 与 topic 不匹配');

  const answered = {};
  if (ids.answeredQuestions.length) {
    const {blob} = decision.binding.draft;
    if (!/^[0-9a-f]{40}$/.test(blob)) throw new TypeError('缺少调查固定草稿的 blob');
    answered.answeredDraftVersion = textVersion(topicGit(root, ['cat-file', 'blob', blob]));
    answered.answeredQuestions = ids.answeredQuestions.map(question => question.id);
  }
  const key = createHash('sha256').update(JSON.stringify([ids.decisionId, ids.dispatchId, ids.findingId])).digest('hex');
  const relative = `.scratch/${slug}/research/finding-${ids.findingId}-${key}.md`;
  const binding = {
    repository: decision.binding.repository,
    topic: decision.binding.topic,
    codeBase: decision.binding.codeBase,
  };
  let fenceLength = 3;
  for (const match of input.evidence.text.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
  const evidenceFence = '`'.repeat(fenceLength);
  const text = [
    `# 调查事实记录：${ids.findingId}`,
    '',
    '## 稳定引用与适用基准',
    '',
    `- 原决定：${ids.decisionId}`,
    `- Run / 任务 / 派工：${ids.runId} / ${ids.taskId} / ${ids.dispatchId}`,
    `- 仓库 / 主题：${json(binding.repository)} / ${json(binding.topic)}`,
    `- 固定草稿：${decision.binding.draft.commit}:${decision.binding.draft.path}（blob ${decision.binding.draft.blob}）`,
    `- 冻结代码基准：${json(binding.codeBase)}`,
    `- 回报基准：${json(input.baseline.reportedSha)}`,
    `- 边界影响：${input.boundaryImpact}`,
    '',
    '## 结论',
    '',
    input.conclusion,
    '',
    '## 受影响条目',
    '',
    ...ids.affectedItems.map(item => `- ${json(item)}`),
    '',
    ...(ids.answeredQuestions.length ? ['## 已回答的调查问题', '',
      ...ids.answeredQuestions.map(({id, text}) => `- ${id} ${json(text)}`), ''] : []),
    '## 原始证据',
    '',
    `来源：${json(input.evidence.location)}`,
    '',
    `${evidenceFence}text`,
    input.evidence.text,
    evidenceFence,
    '',
  ].join('\n');
  const existing = readTopicFile(root, relative);
  if (existing !== null) {
    if (existing !== text) throw new Error('同一决定与派工键已存在不同内容，拒绝覆盖');
    return {path: relative, returnToA: ids.returnToA, idempotent: true, ...answered};
  }
  writeTopicFile(root, relative, text);
  return {path: relative, returnToA: ids.returnToA, idempotent: false, ...answered};
}

function git(tree, args) {
  try {
    return {status: 0, stdout: topicGit(tree, args)};
  } catch (error) {
    if (error.status === undefined) throw error;
    return {status: error.status, stdout: error.stdout?.toString() ?? ''};
  }
}

function safeArchiveRef(tree, value) {
  if (value === undefined || value === null || value === '') return null;
  const ref = requiredText(value, 'archiveRef');
  if (!/^refs\/(?:remotes|tags|heads)\//.test(ref)) throw new TypeError('archiveRef 必须是 refs/remotes、refs/tags 或 refs/heads 下的完整引用');
  if (ref.startsWith('-') || ref.includes('..') || ref.includes('@{') || /[\x00-\x20~^:?*\\[]/.test(ref)) {
    throw new TypeError('archiveRef 格式无效');
  }
  if (git(tree, ['check-ref-format', ref]).status !== 0) throw new TypeError('archiveRef 必须是完整 Git ref');
  return ref;
}

/** Read Git closure evidence; this function never removes or changes a worktree. */
export function inspectClosure(treePath, topic, {owner, destination, archiveRef} = {},
  {archiveCheckId, verifiedArchives = [], archiveUnavailableReason} = {}) {
  const root = safeTree(treePath);
  const slug = safeSegment(topic, 'topic');
  const ownerName = requiredText(owner, 'owner');
  const destinationName = requiredText(destination, 'destination');
  const fixedRef = safeArchiveRef(root, archiveRef);

  const headResult = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']);
  if (headResult.status !== 0) throw new Error('无法读取工作树 HEAD');
  const head = headResult.stdout.trim();
  const status = topicGit(root, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignored=matching']);
  const entries = [];
  parseStatus(status.split('\0'), entries);
  const dirty = entries.filter(entry => entry.code !== '!!');
  const ignoredFiles = entries.filter(entry => entry.code === '!!');
  const hidden = topicGit(root, ['ls-files', '-v', '-z'])
    .split('\0').filter(entry => /^[a-zS] /.test(entry)).map(entry => entry.slice(2));

  let archived = false;
  let archiveSha = null;
  let archiveReason = archiveUnavailableReason ?? '未提供独立固定归档/远端引用';
  let observedRef = null;
  if (fixedRef) {
    const refResult = git(root, ['rev-parse', '--verify', `${fixedRef}^{commit}`]);
    if (refResult.status !== 0) archiveReason = `归档引用不可读：${fixedRef}`;
    else {
      archiveSha = refResult.stdout.trim();
      const currentRef = git(root, ['symbolic-ref', '--quiet', 'HEAD']);
      if (currentRef.status === 0 && currentRef.stdout.trim() === fixedRef) {
        archiveReason = `归档引用与当前工作分支相同，不能证明独立收录：${fixedRef}`;
      } else if (archiveSha === head) {
        archived = true;
        archiveReason = `HEAD 由归档引用直接固定：${fixedRef}`;
      } else {
        const ancestor = git(root, ['merge-base', '--is-ancestor', head, archiveSha]);
        archived = ancestor.status === 0;
        archiveReason = archived ? `HEAD 是归档引用 ${fixedRef} 的祖先` : `归档引用 ${fixedRef} 不包含 HEAD`;
      }
    }
  } else {
    for (const {ref, tip, provenHead} of verifiedArchives) {
      observedRef = ref;
      archiveSha = tip;
      archived = head === tip || head === provenHead;
      if (archived) break;
      archiveReason = `无法证明远端归档引用 ${ref} 包含 HEAD`;
    }
  }

  const reasons = [];
  if (dirty.length) reasons.push(`工作树有 ${dirty.length} 个未提交或未跟踪条目`);
  if (ignoredFiles.length) reasons.push(`工作树有 ${ignoredFiles.length} 个 Git 忽略项，可能是唯一副本`);
  if (hidden.length) reasons.push('索引标志使工作树文件的实际修改不可见，请核对后再归档');
  if (!archived) reasons.push(archiveReason);
  return {
    topic: slug,
    owner: ownerName,
    destination: destinationName,
    head,
    dirty,
    ignored: ignoredFiles,
    hidden,
    archiveRef: fixedRef ?? observedRef,
    archiveSha,
    ...(archiveCheckId == null ? {} : {archiveCheckId}),
    archived,
    mustRetainTree: reasons.length > 0,
    reasons,
  };
}

function parseStatus(fields, entries) {
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (!entry) continue;
    const code = entry.slice(0, 2);
    entries.push({code, path: entry.slice(3)});
    if (code.includes('R') || code.includes('C')) index += 1;
  }
}
