import { fileURLToPath } from 'node:url';
import { HOST_PERMISSIONS_MODE } from '../domain/clarification-draft.mjs';
import { investigationStatus } from './investigation-dispatch.mjs';
import { registeredProject } from './clarification-session.mjs';

const cli = fileURLToPath(new URL('../../bin/project.mjs', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function investigationWakeMail(decision, filename) {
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
export function investigationWakeHold(store, decision) {
  const {binding: {repository, topic}, threadId, wake} = decision;
  try { registeredProject({store, repository}); } catch (error) { return error.message; }
  const thread = store.communicationThread(threadId);
  if (thread?.repository !== repository || thread.sessionId !== wake.sessionId) return '原任务会话绑定已变化';
  if (thread.releasedAt) return '原任务会话已释放';
  if (store.clarificationTopic(repository, topic)?.activeDecisionId !== decision.decisionId) return '原主题的当前调查决定已变化';
  return null;
}

// Reconciliation reads the original native dispatch receipt without starting another Worker.
export async function reconcileInvestigation(store, decision, run, now) {
  if (!decision.intent || now - Date.parse(decision.wake.claimedAt) < 30_000) return;
  const {repository, topic} = decision.binding;
  await investigationStatus({store, repository, topic, run}, decision.decisionId);
}
