import { SUPPORTED_HOOK_AGENTS } from './clarification-hook.mjs';

const shaPattern = /^[a-f0-9]{40}$/;
const idPattern = /^\S+$/;
const candidatePattern = /^XIESHU_CANDIDATE (\S+) ([a-f0-9]{40})$/;
const blockedPattern = /^XIESHU_BLOCKED (\S+) (.+)$/;
export const STOP_BLOCK_LIMIT = 2;

function decodeJson(text) {
  try { return JSON.parse(text); }
  catch { return null; }
}

export function parseStopPayload(stdinText, agent) {
  if (!SUPPORTED_HOOK_AGENTS.includes(agent)) return null;
  const payload = decodeJson(stdinText);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  const antigravity = agent === 'antigravity';
  if (antigravity && payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return null;
  const cwd = antigravity
    ? (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0])
    : payload.cwd;
  const sessionId = antigravity ? payload.conversationId : payload.session_id;
  const transcriptPath = antigravity ? payload.transcriptPath : payload.transcript_path;
  const assistantText = antigravity ? undefined : payload.last_assistant_message;
  const continuation = antigravity ? payload.continuationActive : payload.stop_hook_active;
  if (typeof cwd !== 'string' || !cwd || typeof sessionId !== 'string' || !sessionId.trim() ||
      (transcriptPath != null && typeof transcriptPath !== 'string') ||
      (assistantText != null && typeof assistantText !== 'string') ||
      (continuation != null && typeof continuation !== 'boolean')) return null;
  return { cwd, sessionId, transcriptPath, assistantText, continuation: continuation === true };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const blocks = content.filter(block => ['text', 'output_text'].includes(block?.type) && typeof block.text === 'string');
  return blocks.length ? blocks.map(block => block.text).join('\n') : undefined;
}

function assistantText(record, agent) {
  if (agent === 'antigravity') {
    const step = record?.step ?? record;
    if ((step?.type ?? step?.stepType) !== 'PLANNER_RESPONSE') return undefined;
    const response = step.plannerResponse ?? step;
    if (response.tool_calls?.length || step.tool_calls?.length) return undefined;
    return contentText(response.content);
  }
  if (agent === 'claude' && record?.type === 'assistant') return contentText(record.message?.content);
  if (agent === 'codex' && record?.type === 'response_item' && record.payload?.type === 'message' &&
      record.payload.role === 'assistant') return contentText(record.payload.content);
  if (agent === 'codex' && record?.type === 'event_msg' && record.payload?.type === 'agent_message') {
    return contentText(record.payload.message);
  }
  return undefined;
}

export function extractAssistantTextFromTranscript(text, agent) {
  const whole = decodeJson(text);
  const records = Array.isArray(whole) ? whole : Array.isArray(whole?.steps) ? whole.steps
    : whole ? [whole] : text.split('\n').map(decodeJson);
  for (let index = records.length - 1; index >= 0; index--) {
    const content = assistantText(records[index], agent);
    if (content !== undefined) return content;
  }
  return undefined;
}

export function isStopGuardId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

export function stopGuardExpectedId({ role, workflowId, sliceId }) {
  if (!isStopGuardId(workflowId)) return null;
  if (role === 'delivery' || role === 'governance') return workflowId;
  if (role === 'slice' && isStopGuardId(sliceId)) return workflowId + '/' + sliceId;
  return null;
}

export function stopGuardLastLine(text) {
  return text.trimEnd().split('\n').at(-1);
}

export function evaluateStopGuard({
  expectedId, head, baseSha, status, text = '', continuation = false, blockedCount = 0, sameBlockedState = false,
}) {
  const allow = { action: 'allow' };
  if (!expectedId || !shaPattern.test(head) || typeof status !== 'string') return allow;
  const lastLine = stopGuardLastLine(text);
  if (blockedPattern.exec(lastLine)?.[1] === expectedId) return allow;

  const issues = [];
  if (status) {
    issues.push('工作树有未提交或未跟踪改动。检查 git status --short，提交本任务应交付的改动并处理剩余路径：\n'
      + status.trimEnd().split('\n').slice(0, 10).join('\n'));
  }
  if (head === baseSha) issues.push('HEAD 仍是建树基准。先完成并提交本任务的改动。');
  const candidate = candidatePattern.exec(lastLine);
  if (!candidate) issues.push('交卷末行须是裸文本候选标记，去掉反引号、代码围栏及尾随文字。');
  else {
    if (candidate[1] !== expectedId) issues.push(`任务 ID 应为 ${expectedId}，实际为 ${candidate[1]}。`);
    if (candidate[2] !== head) issues.push(`候选 SHA 应为当前 HEAD ${head}，实际为 ${candidate[2]}。`);
  }
  if (!issues.length) return allow;
  if (blockedCount >= STOP_BLOCK_LIMIT && !sameBlockedState) return { action: 'allow', limitReached: true };
  // 其他 Stop hook 也会开启 continuation。此时没有本钩子的计数，避免开启另一轮阻断。
  if (continuation && blockedCount === 0) return allow;
  return {
    action: 'block',
    reason: [...issues,
      `完成修复后，用 git rev-parse HEAD 核对最新 SHA，并把以下标记作为最终答复末行（提交后更新 SHA）：\nXIESHU_CANDIDATE ${expectedId} ${head}`,
      `若执行前提已失效，末行写 XIESHU_BLOCKED ${expectedId} <具体原因>。`,
    ].join('\n'),
  };
}

export function formatStopOutput(agent, { action, reason } = {}) {
  const antigravity = agent === 'antigravity';
  if (action === 'block') return { decision: antigravity ? 'continue' : 'block', reason };
  return antigravity ? { decision: '' } : {};
}
