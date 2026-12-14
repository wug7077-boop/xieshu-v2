import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { communicationEntry, normalizeSessionId, workbenchThreadUrl } from '../domain/communication.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { previewIssue } from './issue-admission.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

function validIssue(repository, number) {
  if (!isValidRepository(repository) || !Number.isSafeInteger(number) || number <= 0) {
    throw Object.assign(new Error('需要有效仓库和工单编号'), {status: 400, code: 'invalid-issue'});
  }
}

function normalizeApprovalSource(source) {
  if (source === undefined) return {type: 'project-cli', command: 'issue-approve'};
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw Object.assign(new Error('无效的定稿批准来源'), {status: 400, code: 'invalid-approval-source'});
  }
  if (source.type === 'project-cli') {
    return {type: 'project-cli', command: source.command ?? 'issue-approve'};
  }
  if (source.type === 'workbench') {
    const actorScope = typeof source.actorScope === 'string' ? source.actorScope.trim() : '';
    if (!actorScope) {
      throw Object.assign(new Error('工作台定稿批准需要记录批准人'), {status: 400, code: 'invalid-approval-source'});
    }
    return {type: 'workbench', actorScope};
  }
  throw Object.assign(new Error('不支持的定稿批准来源：' + String(source.type)), {status: 400, code: 'invalid-approval-source'});
}

function sameContext(record, repository, issue, revision) {
  return record.repository.toLowerCase() === repository.toLowerCase() && record.issue === issue && record.revision === revision;
}

// 只向原绑定会话返回任务对话直达链接。
function conversationOf(store, decision, session) {
  if (!session) return null;
  const thread = store.communicationThread(issueTaskId(decision.repository, decision.issue));
  if (!thread || thread.issue !== decision.issue || thread.sessionId !== session) return null;
  return { threadId: thread.threadId, entry: communicationEntry(), workbench: workbenchThreadUrl(thread.repository, thread.threadId) };
}

// 定稿确认保留原回执，和任务对话的受理入口无关。
function pendingThreadFinalization(store, decision, {session, finalizeThread = false} = {}) {
  if (!finalizeThread && !session) return null;
  const thread = store.communicationThread(issueTaskId(decision.repository, decision.issue));
  const active = store.issueApproval(decision.repository, decision.issue);
  // 回执须是本事项当前生效的决定，仓库、工单号和审阅版本一致；同一决定的重试保留首次确认的时间。
  if (!thread || thread.repository?.toLowerCase() !== decision.repository || thread.issue !== decision.issue ||
      (!finalizeThread && thread.sessionId !== session) ||
      active?.decisionId !== decision.decisionId || active.repository !== decision.repository ||
      active.issue !== decision.issue || active.revision !== decision.revision ||
      thread.finalization?.decisionId === decision.decisionId) return null;
  return thread;
}

function confirmConversationInTx(store, decision, options, now) {
  const thread = pendingThreadFinalization(store, decision, options);
  if (!thread) return;
  store.putCommunicationThread({...thread, finalization: {decisionId: decision.decisionId, revision: decision.revision, at: now()}});
}

export async function approveIssue(repository, number, revision, decisionId, {
  request, filename, store: providedStore, commit, source, finalizeThread = false,
  now = () => new Date().toISOString(), session,
} = {}) {
  validIssue(repository, number);
  if (!/^[a-f0-9]{64}$/.test(revision ?? '') || typeof decisionId !== 'string' || !decisionId.trim()) {
    throw Object.assign(new Error('批准需要预览版本和非空决定 ID'), {status: 400, code: 'invalid-issue-approval'});
  }
  const approvalSource = normalizeApprovalSource(source);
  decisionId = decisionId.trim();
  if (session) session = normalizeSessionId(session);
  const storePath = providedStore ? null : (filename ?? await projectStorePath());
  const runWithStore = action => {
    if (providedStore) return action(providedStore);
    const opened = openProjectStore(storePath);
    try { return action(opened); } finally { opened.close(); }
  };

  let expectedDecisionId;
  let receipt;
  let verifyLivePreview = false;
  runWithStore(store => {
    const previous = store.issueApprovalDecision(decisionId);
    if (previous) {
      if (!sameContext(previous, repository, number, revision)) {
        throw Object.assign(new Error('决定 ID 已用于不同的仓库、工单或版本'), {status: 409, code: 'decision-id-conflict'});
      }
      if (approvalSource.type === 'workbench' && !isDeepStrictEqual(previous.source, approvalSource)) {
        throw Object.assign(new Error('决定 ID 已被其他批准来源或批准人使用'), {status: 409, code: 'decision-id-conflict'});
      }
      receipt = previous;
      if (approvalSource.type === 'workbench' && (commit || pendingThreadFinalization(store, previous, {session, finalizeThread}))) {
        verifyLivePreview = true;
      }
    } else {
      expectedDecisionId = store.issueApproval(repository, number)?.decisionId ?? null;
      verifyLivePreview = true;
    }
  });

  if (receipt && !verifyLivePreview && !session && !finalizeThread && !commit) return receipt;
  let decision;
  if (verifyLivePreview) {
    let preview;
    try {
      preview = await previewIssue(repository, number, {request});
    } catch (error) {
      if (error?.status) throw error;
      if (error?.conflictReason === 'binding-or-scope') {
        throw Object.assign(error, {status: 422, code: 'invalid-issue-target'});
      }
      const detail = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
      if (/\bHTTP\s+404\b/.test(detail)) {
        throw Object.assign(error, {status: 404, code: 'issue-not-found'});
      }
      throw Object.assign(error, {status: 502, code: 'github-read-failed'});
    }
    if (preview.status !== 'ready') {
      throw Object.assign(new Error('当前工单无法生成定稿卡：' + preview.reason), {status: 422, code: 'issue-not-ready'});
    }
    if (preview.card.revision !== revision) {
      throw Object.assign(new Error('工单版本已变化，请重新预览并定稿'), {status: 409, code: 'revision-mismatch'});
    }
    if (!receipt) {
      decision = {decisionId, repository: repository.toLowerCase(), issue: number, revision, card: preview.card,
        source: approvalSource, decidedAt: now()};
    }
  }
  return runWithStore(store => {
    const write = () => {
      if (decision) {
        try {
          receipt = store.putIssueApprovalDecision(decision, expectedDecisionId);
        } catch (error) {
          if (error?.message === '决定 ID 已用于不同的仓库、工单或版本') {
            throw Object.assign(error, {status: 409, code: 'decision-id-conflict'});
          }
          if (error?.message === '读取期间已有更新的批准决定，请重新预览') {
            throw Object.assign(error, {status: 409, code: 'approval-conflict'});
          }
          throw error;
        }
      }
      confirmConversationInTx(store, receipt, {session, finalizeThread}, now);
      const conversation = conversationOf(store, receipt, session);
      return conversation ? {...receipt, conversation} : receipt;
    };
    return commit ? commit(write) : store.transaction(write);
  });
}

export async function readIssueApproval(repository, number, {filename, session} = {}) {
  validIssue(repository, number);
  if (session) session = normalizeSessionId(session);
  const storePath = filename ?? await projectStorePath({required: false});
  if (!storePath || !existsSync(storePath)) return null;
  const store = openProjectStore(storePath, {readOnly: true});
  try {
    const approval = store.issueApproval(repository, number);
    const conversation = approval && conversationOf(store, approval, session);
    return conversation ? {...approval, conversation} : approval;
  }
  finally { store.close(); }
}

/** Verify and return the pinned card while the caller holds the project reservation lock. */
export function assertApprovedIssueCard(store, repository, issue, card) {
  validIssue(repository, issue);
  const approval = store.issueApproval(repository, issue);
  if (!approval || approval.revision !== card?.revision || !isDeepStrictEqual(approval.card, card)) {
    const currentRevision = card?.revision ?? '(未提供)';
    const approvedRevision = approval?.revision ?? '(缺少批准)';
    const differences = approval && card ? diffIssueCards(approval.card, card) : [];
    const detail = differences.length
      ? '\n差异：\n' + differences.map(row => `- ${row.field}: ${JSON.stringify(row.approved)} -> ${JSON.stringify(row.current)}`).join('\n')
      : '';
    const preview = `npm run project -- issue-preview ${repository} ${issue}`;
    const approve = `npm run project -- issue-approve ${repository} ${issue} ${currentRevision} <新决定 ID>`;
    throw new Error(`工单定稿核对失败：预留 revision=${currentRevision}，已批准 revision=${approvedRevision}${detail}\n重新预览：${preview}\n重新批准：${approve}`);
  }
  return approval.card;
}

function leafValues(value, prefix = '', result = {}) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of Object.keys(value).sort()) leafValues(value[key], prefix ? `${prefix}.${key}` : key, result);
  } else result[prefix] = value;
  return result;
}

export function diffIssueCards(approved, current) {
  const before = leafValues(approved);
  const after = leafValues(current);
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    .filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]))
    .map(key => ({field: key, approved: before[key] ?? null, current: after[key] ?? null}));
}

function incompleteIssueReport(approval, current) {
  const {repository, issue, fields} = current;
  const before = {};
  if (approval) {
    for (const key of Object.keys(fields)) before[key] = approval.card[key] ?? null;
    // A pinned plan link can be parsed even when its blob could not be read.
    if (before.document && fields.document && !fields.document.blob) {
      const {blob, ...link} = before.document;
      before.document = link;
    }
  }
  const differences = approval ? [{field: 'status', approved: 'ready', current: current.status, reason: current.reason},
    ...diffIssueCards(before, fields)] : [];
  const guidance = `请修复工单正文或方案引用，再重新预览：npm run project -- issue-preview ${repository} ${issue}\n` +
    `预览 ready 后，审阅可解析的新版本并重新定稿：npm run project -- issue-approve ${repository} ${issue} "$reviewed_revision" "$decision_id"`;
  return {repository, issue, status: 'needs-attention', approval, current, differences, guidance};
}

export function incompleteIssueMessage(approval, current) {
  const {differences, guidance} = incompleteIssueReport(approval, current);
  const changes = differences.map(row => `${row.field}: ${JSON.stringify(row.approved)} -> ${JSON.stringify(row.current)}`);
  return [`工单定稿核对失败：当前 revision=${current.revision}，已批准 revision=${approval?.revision ?? '(缺少批准)'}`,
    current.reason, ...changes, guidance].join('\n');
}

export async function diagnoseIssueApproval(repository, number, {request, filename} = {}) {
  const approval = await readIssueApproval(repository, number, {filename});
  const current = await previewIssue(repository, number, {request});
  if (current.status !== 'ready') return incompleteIssueReport(approval, current);
  if (!approval) return {repository, issue: number, status: 'unapproved', current};
  const differences = diffIssueCards(approval.card, current.card);
  return {repository, issue: number, status: differences.length ? 'changed' : 'matches', approval,
    current, differences};
}
