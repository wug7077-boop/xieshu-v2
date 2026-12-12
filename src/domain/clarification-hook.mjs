import { createHash } from 'node:crypto';
import path from 'node:path';
import { ARRAY_RANGE, projectTranscriptItems, projectTranscriptObject } from './clarification-json-stream.mjs';
import { DEFAULT_GRILLING_GUIDE } from './clarification-draft.mjs';
import { isValidRepository } from './project.mjs';

export const SUPPORTED_HOOK_AGENTS = Object.freeze(['claude', 'codex', 'antigravity']);
export const CLARIFICATION_MARKER_PREFIX = 'xieshu:requirement-clarification';
// A 的会话角色：显式启动后由会话 Hook 注入，主 Agent 开场时向用户显示这一行和当前主题。
export const CLARIFICATION_ROLE = '协枢主 Agent · 需求澄清';

const GITHUB_REMOTE_RE = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/?#\s]+\/[^/?#\s]+?)(?:\.git)?\/?$/i;
const MARKER_RE = /^\[xieshu:requirement-clarification:(active|inactive)\s+repo=([^\s\]]+)(?:\s+sig=([a-f0-9]{12}))?\]/;

export function parseGitHubRemote(remoteUrl) {
  if (typeof remoteUrl !== 'string' || !remoteUrl.trim()) return null;
  const match = GITHUB_REMOTE_RE.exec(remoteUrl.trim());
  if (!match) return null;
  return isValidRepository(match[1]) ? match[1].toLowerCase() : null;
}

function markerFromText(text) {
  if (typeof text !== 'string') return null;
  const match = MARKER_RE.exec(text);
  return match && {
    active: match[1] === 'active',
    repository: match[2].toLowerCase(),
    signature: match[3] ?? null,
  };
}

// A client may persist several hook outputs together. Match the header of
// each context separately so quoted markers in its body do not supersede it.
function lastContextMarker(contexts, getText) {
  let marker = null;
  for (const context of contexts) marker = markerFromText(getText(context)) ?? marker;
  return marker;
}

function isCompactionBoundary(agent, { type, subtype, source }) {
  return (agent === 'codex' && type === 'compacted')
    || (agent === 'claude' && type === 'system' && subtype === 'compact_boundary')
    || (agent === 'antigravity' && type === 'CHECKPOINT' && source === 'SYSTEM');
}

const codexMetadataShape = {
  content_item_kinds: ARRAY_RANGE,
  content_item_metadata: ARRAY_RANGE,
};
const transcriptShapes = {
  claude: { type: true, subtype: true, attachment: { type: true, content: ARRAY_RANGE } },
  codex: { type: true, payload: {
    type: true, role: true, content: ARRAY_RANGE, ...codexMetadataShape,
    internal_chat_message_metadata_passthrough: codexMetadataShape,
  } },
  antigravity: { type: true, source: true, content: 512, step: { injectSteps: ARRAY_RANGE } },
};

function codexContextText(block, kindAllowed, metadata) {
  if (!kindAllowed || block?.type !== 'input_text') return null;
  if (metadata?.provenance !== undefined && metadata.provenance?.hook !== true) return null;
  return block.text;
}

// readChunks(start?, end?) is a replayable UTF-8 chunk source. Parallel arrays
// can occur in any field order. Keep their ranges and zip forward-only cursors,
// so even a million candidate markers need only one retained match.
export function createOversizedClarificationScanner(agent) {
  return function scan(readChunks) {
    let record;
    try {
      record = projectTranscriptObject(readChunks(), transcriptShapes[agent]);
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
    return classifyProjectedRecord(agent, record,
      (range, shape) => projectTranscriptItems(readChunks, range, shape),
      range => Boolean(range?.[ARRAY_RANGE]));
  };
}

export function classifyClarificationRecord(agent, record) {
  return classifyProjectedRecord(agent, record, value => Array.isArray(value) ? value : [], Array.isArray);
}

function classifyProjectedRecord(agent, record, items, isArray) {
  if (!record || typeof record !== 'object') return null;
  if (isCompactionBoundary(agent, record)) return 'boundary';
  if (agent === 'claude') {
    if (record.type !== 'attachment' || record.attachment?.type !== 'hook_additional_context') return null;
    const { content } = record.attachment;
    return typeof content === 'string' ? markerFromText(content)
      : lastContextMarker(items(content, { text: true }), block => typeof block === 'string' ? block : block?.text);
  }
  if (agent === 'codex') {
    const message = record.payload;
    if (record.type === 'response_item' && message?.type === 'message' && message.role === 'developer') {
      const meta = message.internal_chat_message_metadata_passthrough ?? message;
      const hasKinds = isArray(meta.content_item_kinds);
      const kinds = items(meta.content_item_kinds, true)[Symbol.iterator]();
      const metadata = items(meta.content_item_metadata, { provenance: { hook: true } })[Symbol.iterator]();
      return lastContextMarker(items(message.content, { type: true, text: true }), block => {
        const allowed = !hasKinds || kinds.next().value === 'hooks.additional_context';
        return codexContextText(block, allowed, metadata.next().value);
      });
    }
  }
  if (agent === 'antigravity') {
    if (record.type === 'SYSTEM_MESSAGE' && record.source === 'SYSTEM_SDK' && typeof record.content === 'string') {
      // The SDK prefixes the injected content with a PreInvocation announcement.
      const header = /^The following system message was injected by a (?:PreInvocation|SessionStart) hook:\s*/;
      const match = header.exec(record.content);
      return markerFromText(match ? record.content.slice(match[0].length) : record.content);
    }
    if (!record.type) {
      return lastContextMarker(items(record.step?.injectSteps, { systemMessage: { systemMessage: true } }), step => step?.systemMessage?.systemMessage);
    }
  }
  return null;
}

export function hookWorkspaceCandidates(payload) {
  return [payload.cwd, ...(Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [])];
}

export function parseHookPayload({ stdinText = '', agentFlag, env = {}, cwd = '' } = {}) {
  let payload = {};
  if (typeof stdinText === 'string' && stdinText.trim()) {
    try {
      const parsed = JSON.parse(stdinText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { malformed: true };
      }
      payload = parsed;
    } catch {
      return { malformed: true };
    }
  }

  let agent = typeof agentFlag === 'string' && SUPPORTED_HOOK_AGENTS.includes(agentFlag) ? agentFlag : '';
  if (!agent) {
    if (
      payload.hookEventName === 'PreInvocation'
      || payload.hookEventName === 'PostInvocation'
      || Array.isArray(payload.workspacePaths)
      || typeof payload.invocationNum === 'number'
      || Boolean(env.ORCA_ANTIGRAVITY_EVENT)
    ) {
      agent = 'antigravity';
    } else if (env.CODEX_THREAD_ID || env.CODEX_CI) {
      agent = 'codex';
    } else {
      agent = 'claude';
    }
  }

  const eventName = typeof payload.hookEventName === 'string' && payload.hookEventName
    ? payload.hookEventName
    : typeof payload.hook_event_name === 'string' && payload.hook_event_name
      ? payload.hook_event_name
      : env.ORCA_ANTIGRAVITY_EVENT || 'SessionStart';

  const workspaceFromArray = Array.isArray(payload.workspacePaths) && typeof payload.workspacePaths[0] === 'string'
    ? payload.workspacePaths[0]
    : '';
  const workspaceCwd = (typeof payload.cwd === 'string' && payload.cwd)
    || workspaceFromArray
    || env.CLAUDE_PROJECT_DIR
    || cwd;

  const promptText = typeof payload.prompt === 'string'
    ? payload.prompt
    : typeof payload.lastUserInput === 'string'
      ? payload.lastUserInput
      : '';

  const transcriptPath = typeof payload.transcript_path === 'string'
    ? payload.transcript_path
    : typeof payload.transcriptPath === 'string'
      ? payload.transcriptPath
      : '';

  const sessionId = typeof payload.session_id === 'string'
    ? payload.session_id
    : typeof payload.conversationId === 'string'
      ? payload.conversationId
      : env.ORCA_AGENT_SESSION_ID || '';

  return {
    malformed: false,
    agent,
    eventName,
    workspaceCwd,
    workspaceCandidates: hookWorkspaceCandidates(payload),
    promptText,
    transcriptPath,
    sessionId,
  };
}

export function workerPromptExclusion(promptText) {
  if (/^──── From: .+ ────/m.test(promptText) ||
      /^\s*You have \d+ orchestration message(?:s|\(s\))?\.\s+Run\b/i.test(promptText)) {
    return 'inter-agent-mail';
  }
  if (/(?:^|\n)=== TASK ===(?:\r?\n|$)/.test(promptText) || /\bXIESHU_CANDIDATE\s+\S+\s+(?:<完整SHA>|[a-f0-9]{40})/.test(promptText)) {
    return 'dispatched-worker-prompt';
  }
  return null;
}

export function classifyWorkerExclusion({
  env = {},
  promptText = '',
  branch = '',
  worktreeComment = '',
  hasActiveWriterClaim = false,
  isInvestigationTarget = false,
} = {}) {
  if (env.ORCA_DISPATCH_ID || env.ORCA_TASK_ID || env.CLAUDE_CODE_SUBAGENT || env.CODEX_SUBAGENT) {
    return 'dispatched-worker-env';
  }
  const source = workerPromptExclusion(promptText);
  if (source) return source;
  if (typeof worktreeComment === 'string' && worktreeComment.startsWith('xieshu-issue-intake ')) {
    return 'delivery-intake-comment';
  }
  if (!branch) {
    return 'detached-worktree';
  }
  if (/^xieshu\/(?!clarification\/)/.test(branch)) {
    return 'delivery-worker-branch';
  }
  if (/(?:^|\/)smoke\//.test(branch) || /-smoke$/.test(branch) || /^investigation\//.test(branch)) {
    return 'investigation-or-smoke-branch';
  }
  if (hasActiveWriterClaim) {
    return 'delivery-writer-worktree';
  }
  if (isInvestigationTarget) {
    return 'investigation-worker-worktree';
  }
  return null;
}

export function isSupportedHookEvent(agent, eventName) {
  if (agent === 'antigravity') {
    return eventName === 'SessionStart' || eventName === 'PreInvocation';
  }
  if (agent === 'claude' || agent === 'codex') {
    return eventName === 'SessionStart' || eventName === 'UserPromptSubmit';
  }
  return false;
}

export function formatHookOutput(agent, eventName, text) {
  if (!text) return {};
  if (agent === 'antigravity') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: text,
          },
        },
      ],
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: eventName,
      additionalContext: text,
    },
  };
}

function buildClarificationContext({ repository, signature, controlRoot, interactionChannel, currentTopic, openTopics = [] }) {
  const prefix = controlRoot ? `npm --prefix '${controlRoot.replaceAll("'", "'\\''")}' run --silent project --` : 'npm run --silent project --';
  const guidePath = path.join(controlRoot, 'docs/how-to/requirement-clarification.md');
  const topicLines = [];
  if (currentTopic) {
    topicLines.push(`- ${currentTopic.bySession ? '本会话已显式启动' : '当前工作树已绑定'}未结项主题 \`${currentTopic.topic}\`（标题：${currentTopic.title || currentTopic.topic}${currentTopic.needsClarification ? ' · 调查推翻边界，待回 A 修订' : ''}）。`);
    // 提醒随主题状态变化：尚未保存草稿、主题目录有未提交资料；两者都没有时给出收口指引。
    const hints = [];
    if (!currentTopic.hasDraft) {
      hints.push(`- 主题尚未落盘：已确认的内容请及时用 \`clarification save\` 保存草稿，写盘后自动在主题树提交，不要只停留在口头讨论。`);
    }
    if (currentTopic.hasDirtyTopicFiles) {
      hints.push(`- 主题树 \`.scratch/${currentTopic.topic}/\` 下有未提交的资料：手工补充的 \`design.md\`、\`research/*.md\` 等请在主题树单独提交，草稿改动用 \`clarification save\` 保存（自动提交）。`);
    }
    if (!hints.length) {
      hints.push(`- 草稿已保存并提交，主题目录没有未提交资料。收口时按资料类型归档：定稿内容同步进仓库活文档（\`docs/\` 等），过程草稿和调查记录留在 \`.scratch/${currentTopic.topic}/\` 作为冻结的过程快照，经 \`inventory\`、\`agree\`、\`close\` 登记去向并结项。`);
    }
    topicLines.push(...hints);
  }
  const others = openTopics.filter(item => item.topic !== currentTopic?.topic).slice(0, 5);
  for (const item of others) {
    topicLines.push(`- 在途未结项主题 \`${item.topic}\`：${item.title || item.topic}${item.needsClarification ? '（待回 A 修订）' : ''}`);
  }

  return [
    `[${CLARIFICATION_MARKER_PREFIX}:active repo=${repository} sig=${signature}]`,
    `仓库 \`${repository}\` 已启用协枢「需求澄清与调查放行（requirement-clarification）」流程插件（由会话 Hook 自动注入，无需手动查询开关）。`,
    '',
    '### 触发与边界约定',
    `- 本会话的角色：${CLARIFICATION_ROLE}。开场时先向用户显示「${CLARIFICATION_ROLE} · 主题 ${currentTopic.topic}」并说明当前主题，再从目标、范围、例子和验收条件开始引导。`,
    `- 在本主题内提出新的功能需求、方案设想，或在草稿保存后、调查返回后、会话恢复后继续讨论时，使用下方 \`grilling\` 指引澄清目标与边界，并通过受管命令读写主题草稿（首次保存自动创建或复用独立主题树，不污染主树；单条确认或保存不触发受管 B 派工）。`,
    '- 普通代码问答、已知缺陷定位或无需立项的只读讨论直接回答，不另开主题；恢复时沿原主题继续。',
    `- 打开/恢复主题草稿：\`${prefix} clarification open ${repository} <主题slug>\``,
    `- 保存主题草稿：\`${prefix} clarification save ${repository} <主题slug> <save.json|->\``,
    interactionChannel === 'workbench'
      ? `- 工作台管控已开启。调查批准入口按该调查自己的对话绑定选择：生成 \`preview\` 后按返回的 approvalChannel 办理。已关联任务对话的调查（本会话已绑定任务对话）审批卡进入该对话，请用户在工作台「任务对话」的审批卡点「批准调查」，控制端随即沿原决定派发并记录回执；尚未关联对话的调查在当前会话向用户回读相同的固定版本和范围，明确同意后用 \`${prefix} clarification approve ${repository} <主题slug> <决定ID> <预览版本>\` 记录批准，再用原决定 ID 派发。派发待核对时沿原决定运行 \`clarification status\`，不要重复批准或派发。`
      : `- 工作台管控已关闭。在当前会话向用户回读整版 \`preview\`，收到对这一版的明确同意后，用 \`${prefix} clarification approve ${repository} <主题slug> <决定ID> <预览版本>\` 记录批准，再用原决定 ID 派发。调查结果与待用户决定的问题直接在当前会话回复。`,
    `- 说明见 \`${guidePath}\`。`,
    ...(topicLines.length ? ['', '### 当前仓库在途主题', ...topicLines] : []),
    '',
    DEFAULT_GRILLING_GUIDE,
  ].join('\n');
}

export function evaluateClarificationHook({
  parsed,
  env = {},
  repository = null,
  branch = '',
  worktreeComment = '',
  hasActiveWriterClaim = false,
  isInvestigationTarget = false,
  projectRegistered = false,
  pluginEnabled = false,
  interactionChannel = 'workbench',
  currentTopic = null,
  openTopics = [],
  lastTranscriptMarker = null,
  controlRoot = '',
}) {
  if (!parsed || parsed.malformed) {
    return { action: 'skip', reason: 'malformed-input', output: {} };
  }
  const { agent, eventName, promptText } = parsed;
  if (!isSupportedHookEvent(agent, eventName)) {
    return { action: 'skip', reason: 'unsupported-event', output: {} };
  }
  if (!repository) {
    return { action: 'skip', reason: 'unmanaged-git-repository', output: {} };
  }
  if (!projectRegistered) {
    return { action: 'skip', reason: 'unregistered-repository', output: {} };
  }

  const workerReason = classifyWorkerExclusion({
    env,
    promptText,
    branch,
    worktreeComment,
    hasActiveWriterClaim,
    isInvestigationTarget,
  });
  if (workerReason) {
    return { action: 'skip', reason: workerReason, output: {} };
  }

  const normalizedRepo = repository.toLowerCase();
  if (!pluginEnabled) {
    if (lastTranscriptMarker?.active && lastTranscriptMarker.repository === normalizedRepo) {
      const text = `[${CLARIFICATION_MARKER_PREFIX}:inactive repo=${normalizedRepo}] 仓库 \`${normalizedRepo}\` 已停用「需求澄清与调查放行」插件，后续对话不再自动注入受管 A 草稿流程。`;
      return {
        action: 'deactivate',
        reason: 'plugin-disabled-after-active',
        output: formatHookOutput(agent, eventName, text),
      };
    }
    return { action: 'skip', reason: 'plugin-disabled', output: {} };
  }

  // 显式启动：只为有当前主题的会话注入引导（本会话启动的主题或主题工作树）；普通聊天不另开主题。
  if (!currentTopic) {
    return { action: 'skip', reason: 'not-started', output: {} };
  }
  const normalizedTopics = openTopics.map(item => ({
    topic: item.topic,
    title: item.title ?? '',
    needsClarification: Boolean(item.needsClarification),
  }));
  const signature = createHash('sha256')
    .update(JSON.stringify([
      normalizedRepo,
      interactionChannel,
      { topic: currentTopic.topic, needsClarification: Boolean(currentTopic.needsClarification), bySession: Boolean(currentTopic.bySession),
        hasDraft: Boolean(currentTopic.hasDraft), hasDirtyTopicFiles: Boolean(currentTopic.hasDirtyTopicFiles) },
      normalizedTopics,
    ]))
    .digest('hex')
    .slice(0, 12);

  if (
    eventName !== 'SessionStart'
    && lastTranscriptMarker?.active
    && lastTranscriptMarker.repository === normalizedRepo
    && lastTranscriptMarker.signature === signature
  ) {
    return { action: 'skip', reason: 'already-injected', output: {} };
  }

  const contextText = buildClarificationContext({
    repository: normalizedRepo,
    signature,
    controlRoot,
    interactionChannel,
    currentTopic,
    openTopics: normalizedTopics,
  });
  return {
    action: 'inject',
    reason: 'plugin-enabled',
    signature,
    output: formatHookOutput(agent, eventName, contextText),
  };
}
