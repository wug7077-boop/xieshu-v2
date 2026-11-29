import { existsSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { communicationEntry, normalizeSessionId, workbenchThreadUrl } from '../domain/communication.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { previewIssue } from './issue-admission.mjs';
import { operatorInteractionChannel } from './flow-plugins.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

function validIssue(repository, number) {
  if (!isValidRepository(repository) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error('需要有效仓库和工单编号');
  }
}

function sameContext(record, repository, issue, revision) {
  return record.repository.toLowerCase() === repository.toLowerCase() && record.issue === issue && record.revision === revision;
}

// 该工单的任务对话只有绑定到调用会话时才随定稿回执切换；其他会话、维护者命令行和没有对话的工单不涉及对话。
function conversationOf(store, decision, session) {
  if (!session) return null;
  const thread = store.communicationThread(issueTaskId(decision.repository, decision.issue));
  if (!thread || thread.issue !== decision.issue || thread.sessionId !== session) return null;
  const entry = communicationEntry(thread, operatorInteractionChannel(store), store.communicationEvents(thread.threadId));
  return { threadId: thread.threadId, entry, workbench: entry === 'workbench' ? workbenchThreadUrl(thread.repository, thread.threadId) : null };
}

// E 成功的依据是本事项当前生效、且与审阅版本一致的定稿回执。原会话确认后该事项的普通沟通切换到全局入口；
// 回执未确认、已被取代或版本不符时不切换，重试沿同一决定 ID 回到这里核对。
function confirmConversation(storePath, decision, session, now) {
  if (!session) return null;
  const store = openProjectStore(storePath);
  try {
    store.transaction(() => {
      const thread = store.communicationThread(issueTaskId(decision.repository, decision.issue));
      const active = store.issueApproval(decision.repository, decision.issue);
      // 回执须是本事项当前生效的决定，仓库、工单号和审阅版本一致；同一决定的重试保留首次确认的时间。
      if (!thread || thread.issue !== decision.issue || thread.sessionId !== session ||
          active?.decisionId !== decision.decisionId || active.repository !== decision.repository ||
          active.issue !== decision.issue || active.revision !== decision.revision ||
          thread.finalization?.decisionId === decision.decisionId) return;
      store.putCommunicationThread({...thread, finalization: {decisionId: decision.decisionId, revision: decision.revision, at: now()}});
    });
    return conversationOf(store, decision, session);
  } finally { store.close(); }
}

export async function approveIssue(repository, number, revision, decisionId, {
  request, filename, now = () => new Date().toISOString(), session,
} = {}) {
  validIssue(repository, number);
  if (!/^[a-f0-9]{64}$/.test(revision ?? '') || typeof decisionId !== 'string' || !decisionId.trim()) {
    throw new Error('批准需要预览版本和非空决定 ID');
  }
  decisionId = decisionId.trim();
  if (session) session = normalizeSessionId(session);
  const storePath = filename ?? await projectStorePath();
  let store = openProjectStore(storePath);
  let expectedDecisionId;
  let receipt;
  try {
    const previous = store.issueApprovalDecision(decisionId);
    if (previous) {
      if (!sameContext(previous, repository, number, revision)) throw new Error('决定 ID 已用于不同的仓库、工单或版本');
      receipt = previous;
    } else expectedDecisionId = store.issueApproval(repository, number)?.decisionId ?? null;
  } finally { store.close(); }

  if (!receipt) {
    const preview = await previewIssue(repository, number, {request});
    if (preview.status !== 'ready') throw new Error('当前工单无法生成定稿卡：' + preview.reason);
    if (preview.card.revision !== revision) throw new Error('工单版本已变化，请重新预览并定稿');
    const decision = {decisionId, repository: repository.toLowerCase(), issue: number, revision, card: preview.card,
      source: {type: 'project-cli', command: 'issue-approve'}, decidedAt: now()};

    store = openProjectStore(storePath);
    try {
      receipt = store.transaction(() => store.putIssueApprovalDecision(decision, expectedDecisionId));
    } finally { store.close(); }
  }
  const conversation = confirmConversation(storePath, receipt, session, now);
  return conversation ? {...receipt, conversation} : receipt;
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
