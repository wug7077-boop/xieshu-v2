import { fileURLToPath } from 'node:url';
import { issueContinuationOrca } from '../agents/issue-continuation-orca.mjs';
import { HOST_PERMISSIONS_MODE } from '../domain/clarification-draft.mjs';
import { investigationStatus } from './investigation-dispatch.mjs';
import { registeredProject } from './clarification-session.mjs';

const cli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

function wakeMail(decision, filename) {
  const {decisionId, revision, binding: {repository, topic, runId, scope}, wake} = decision;
  const approval = scope?.executionMode === HOST_PERMISSIONS_MODE
    ? `已批准调查 ${decisionId} 使用宿主权限实跑`
    : `已批准只读调查 ${decisionId}`;
  const command = 'XIESHU_PROJECT_STATE=' + quote(filename) + ' ' + [process.execPath, cli, 'clarification'].map(quote).join(' ');
  const subject = [repository, topic].map(quote).join(' ');
  return {
    subject: '办理已批准调查 ' + wake.operationKey,
    body: [
      `协枢任务对话 ${decision.threadId} 的用户${approval}，预览版本 ${revision}，原 Orca Run ${runId}。`,
      '请立即在你当前的原生 Orca 会话中运行下面这一条可信控制端命令。它会核对绑定、原 Run、批准和工作树后领取派工：',
      `${command} dispatch ${subject} ${quote(decisionId)}`,
      `待核对时用 ${command} status ${subject} ${quote(decisionId)} 读取原回执。请在本 Run 接收 Worker 的真实报告。`,
      `回传证据用 ${command} record ${subject} - 从标准输入读取 JSON，包含 baseline（decisionId、dispatchId、reportedSha）、` +
        'findingId、affectedItems、conclusion、boundaryImpact 和 evidence（location、text）。后续问题也在原任务对话办理。',
    ].join('\n'),
  };
}

// Called inside the same SQLite transaction as the wake attempt reservation.
function hold(store, decision) {
  const {binding: {repository, topic}, threadId, wake} = decision;
  try { registeredProject({store, repository}); } catch (error) { return error.message; }
  const thread = store.communicationThread(threadId);
  if (thread?.repository !== repository || thread.sessionId !== wake.sessionId) return '原任务会话绑定已变化';
  if (store.clarificationTopic(repository, topic)?.activeDecisionId !== decision.decisionId) return '原主题的当前调查决定已变化';
  return null;
}

// The controller sends mail only. The separate native session claims the already approved worker-start.
export function investigationWakes(store, filename, {transport = issueContinuationOrca(), run} = {}) {
  function update(id, edit, {recordReceipt = false} = {}) {
    return store.transaction(() => {
      const current = store.investigationDecision(id);
      if (!current?.wake || (!recordReceipt && (current.intent || current.delivery))) return;
      const next = edit(current);
      if (next) store.putInvestigationDecision({...current, wake: next});
      return next;
    });
  }

  async function visit(decision) {
    const {decisionId: id, binding: {repository, topic}, wake} = decision;
    if (decision.intent) {
      // An in-flight native call may still be recording its receipt. Reconciliation never starts a Worker.
      if (Date.now() - Date.parse(wake.claimedAt) < 30_000) return;
      await investigationStatus({store, repository, topic, run}, id);
      return;
    }
    const reason = hold(store, decision);
    if (reason) {
      update(id, d => d.wake.reason !== reason && {...d.wake, reason});
      return;
    }
    if (wake.attempt?.messageId) return;
    const target = await transport.locate(repository, wake.sessionId, wake.workspaceIdentity, {history: Boolean(wake.attempt)});
    if (wake.attempt) {
      const receipt = await transport.receipt(wake.sessionId, wake.attempt.mail, wake.attempt, target.transcript);
      if (receipt.messageId) update(id, d => ({...d.wake, reason: null, attempt: {...d.wake.attempt, ...receipt}}), {recordReceipt: true});
      return;
    }
    if (target.state !== 'idle') {
      update(id, d => !d.wake.attempt && (d.wake.reason !== target.reason || (!d.wake.workspaceIdentity && target.workspaceIdentity)) &&
        {...d.wake, reason: target.reason, ...(target.workspaceIdentity && {workspaceIdentity: target.workspaceIdentity})});
      return;
    }
    const mail = wakeMail(decision, filename);
    const reserved = update(id, d => !d.wake.attempt && !hold(store, d) && {...d.wake, workspaceIdentity: target.workspaceIdentity,
      reason: '正在向绑定会话投递办理通知', attempt: {mail, at: new Date().toISOString()}});
    if (!reserved) return;
    let receipt;
    try {
      receipt = await transport.send(wake.sessionId, mail);
    } catch (error) {
      receipt = {requestId: error.receipt?.requestId, error: error.message};
    }
    update(id, d => ({...d.wake, attempt: {...d.wake.attempt, ...receipt},
      reason: receipt.messageId || d.intent ? null : '唤醒通知回执待核对，保留原投递记录'}), {recordReceipt: true});
  }

  let active;
  function poll() {
    if (!active) active = (async () => {
      for (const decision of store.pendingInvestigationWakes()) {
        try { await visit(decision); }
        catch (error) { update(decision.decisionId, d => d.wake.reason !== error.message && {...d.wake, reason: error.message}); }
      }
    })().finally(() => { active = undefined; });
    return active;
  }
  return {poll};
}
