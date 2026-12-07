import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { clarificationTree } from '../agents/clarification-worktree.mjs';
import { createClarificationDraft, DEFAULT_GRILLING_GUIDE, extractOpenQuestions, formatClarificationDraft } from '../domain/clarification-draft.mjs';
import { commitTopicFile, draftPath, readTopicFile, textVersion, writeTopicFile } from './clarification-files.mjs';
import { isRequirementClarificationEnabled, isWorktreeDisplayNameEnabled } from './flow-plugins.mjs';
import { clarificationTreeNaming, recordTreeNaming } from './worktree-naming.mjs';

export function requireFields(input, fields) {
  if (!input || Array.isArray(input) || typeof input !== 'object' ||
      Object.keys(input).some(key => !fields.includes(key)) || fields.some(key => !Object.hasOwn(input, key))) {
    throw new Error('本操作需要这些字段：' + fields.join('、'));
  }
}

export function registeredProject({store, repository}) {
  const project = store.get(repository);
  if (!project || project.state === 'removed' || !isRequirementClarificationEnabled(store, repository)) {
    throw new Error('请先登记此仓库并显式启用 requirement-clarification');
  }
  return project.profile;
}

export function transaction(ctx, action) {
  return ctx.store.transaction(() => {
    registeredProject(ctx);
    return action();
  });
}

export const currentTopic = ctx => ctx.store.clarificationTopic(ctx.repository, ctx.topic);

export async function resolveTopic(ctx, record, {create = false, title = null, readOnly = false} = {}) {
  if (!record) throw new Error('尚无主题草稿，请先从 A 保存并回读');
  if (readOnly && !record.tree?.identity) throw new Error('主题树尚未绑定，请在 A 核对原树');
  let tree, naming;
  try {
    const claimCreate = () => transaction(ctx, () => {
      const latest = currentTopic(ctx);
      if (latest.operationKey !== record.operationKey || latest.creationAttempted || latest.tree) return false;
      ctx.store.putClarificationTopic({...latest, creationAttempted: true});
      return true;
    });
    ({binding: tree, naming} = await clarificationTree(registeredProject(ctx), record, create && !readOnly ? claimCreate : null, ctx.run,
      {enableDisplayName: isWorktreeDisplayNameEnabled(ctx.store), title}));
  } catch (cause) {
    throw new Error(`主题树待核对（${record.operationKey}）。请找回原树后重新 open：${cause.message}`, {cause});
  }
  const verifyBinding = () => {
    const latest = currentTopic(ctx);
    if (!latest || latest.operationKey !== record.operationKey ||
        (latest.tree && !isDeepStrictEqual(latest.tree, tree)) || (readOnly && !latest.tree)) {
      throw new Error('主题树身份已变化，请找回原树后重新 open');
    }
    return latest;
  };
  // 调查回读只核验已有绑定，不补登记或更新命名回执。
  if (readOnly) return verifyBinding();
  const attached = transaction(ctx, () => {
    const latest = verifyBinding();
    if (latest.tree) return latest;
    const saved = {...latest, tree};
    ctx.store.putClarificationTopic(saved);
    return saved;
  });
  // 主题树的命名结果按原身份和操作键落库：新建时是写入结果，续办时只是现值；记录失败不影响保存。
  if (naming) await recordTreeNaming(ctx.store, clarificationTreeNaming(record, tree, naming), naming.result);
  return attached;
}

export function closureHistory(topic) {
  return [...(topic.closureHistory ?? []), ...(topic.closure ? [topic.closure] : [])];
}

export function sessionView(ctx, record) {
  const relative = draftPath(ctx.topic);
  const markdown = record?.tree ? readTopicFile(record.tree.path, relative) : null;
  const version = textVersion(markdown);
  const draft = record?.draft ?? createClarificationDraft({title: ctx.topic});
  const edited = version !== (record?.version ?? null);
  const findings = record?.findings ?? [];
  const answered = new Set(edited ? [] : findings.filter(finding => finding.answeredDraftVersion === version)
    .flatMap(finding => finding.answeredQuestions ?? []));
  const openQuestions = extractOpenQuestions(draft).filter(question => question.source !== 'investigation' || !answered.has(question.id));
  return {
    repository: ctx.repository, topic: ctx.topic, tree: record?.tree ?? null, path: relative,
    guide: DEFAULT_GRILLING_GUIDE, draft, markdown, version, openQuestions,
    needsReview: edited, ...(edited && {recovery: '原树 spec.md 有独立修改。请按 markdown 合并到 draft，带当前 version 保存并整版回读。'}),
    activeDecisionId: record?.activeDecisionId ?? null, pendingDecisionId: record?.pendingDecisionId ?? null,
    needsClarification: record?.needsClarification ?? false,
    findings, closure: record?.closure ?? null,
  };
}

export async function saveClarification(ctx, input) {
  requireFields(input, ['expectedVersion', 'draft']);
  if (input.expectedVersion !== null && !/^[a-f0-9]{64}$/.test(input.expectedVersion)) {
    throw new Error('请使用 open 返回的 version');
  }
  const draft = createClarificationDraft(input.draft);
  const markdown = formatClarificationDraft(draft);
  const version = textVersion(markdown);
  const record = transaction(ctx, () => {
    const existing = currentTopic(ctx);
    if (existing) return existing;
    if (input.expectedVersion !== null) throw new Error('主题不存在，请重新 open');
    const record = {repository: ctx.repository, topic: ctx.topic, operationKey: randomUUID(), tree: null,
      epoch: 0, version: null, activeDecisionId: null, findings: []};
    ctx.store.putClarificationTopic(record);
    return record;
  });
  await resolveTopic(ctx, record, {create: true, title: draft.title});
  return transaction(ctx, () => {
    const current = currentTopic(ctx);
    const relative = draftPath(ctx.topic);
    const diskVersion = textVersion(readTopicFile(current.tree.path, relative));
    if (diskVersion !== input.expectedVersion && diskVersion !== version) {
      throw new Error('草稿已变化，请重新 open 并合并改动');
    }
    if (diskVersion !== version) writeTopicFile(current.tree.path, relative, markdown);
    // 写盘后单独提交这一份草稿；磁盘内容与 HEAD 相同（含重入）时不再提交。
    commitTopicFile(current.tree.path, ctx.topic, relative, '保存澄清草稿 ' + relative);
    // A failed acknowledgement can leave the exact intended file on disk before the DB commit.
    if (current.version !== version || diskVersion !== version || !isDeepStrictEqual(current.draft, draft)) {
      ctx.store.putClarificationTopic({...current, draft, version, epoch: current.epoch + 1,
        activeDecisionId: null, needsClarification: false, closureHistory: closureHistory(current), closure: null, lastClose: null});
    }
    return sessionView(ctx, currentTopic(ctx));
  });
}

export function reviewedDraft(ctx) {
  const record = currentTopic(ctx);
  const markdown = record?.tree && readTopicFile(record.tree.path, draftPath(ctx.topic));
  if (record?.needsClarification) throw new Error('调查推翻了边界，请回 A 结合研究记录修订并保存新草稿');
  if (record?.closure || !markdown || !record.draft || textVersion(markdown) !== record.version ||
      markdown !== formatClarificationDraft(record.draft)) {
    throw new Error('请恢复原主题，在 A 合并并保存最新草稿后重新回读');
  }
  return {record, markdown};
}
