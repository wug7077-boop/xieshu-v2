import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { communicationSession } from '../agents/communication-session.mjs';
import {
  classifyClarificationRecord,
  createOversizedClarificationScanner,
  classifyWorkerExclusion,
  evaluateClarificationHook,
  isSupportedHookEvent,
  parseGitHubRemote,
  parseHookPayload,
} from '../domain/clarification-hook.mjs';
import { isRequirementClarificationEnabled, operatorInteractionChannel } from './flow-plugins.mjs';
import { openProjectStore } from './project-store.mjs';
import { hasActiveRepoSessionHook, manageSessionHooks, planSessionHooks } from './session-hook-config.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const TRANSCRIPT_CHUNK_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_LINE_BYTES = 1024 * 1024;
const definition = {
  key: 'clarification',
  tag: 'xieshu-clarification-hook',
  event: 'UserPromptSubmit',
  antigravityEvent: 'PreInvocation',
  antigravityKey: 'xieshu-clarification',
  script: 'bin/clarification-hook.mjs',
  legacyCommands: legacyClarificationCommands,
};

function runGit(args, cwd) {
  try {
    return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function safeRealpath(target) {
  if (typeof target !== 'string' || !target) return '';
  try {
    return realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function readGitFacts(workspaceCwd) {
  if (typeof workspaceCwd !== 'string' || !workspaceCwd || !existsSync(workspaceCwd)) {
    return null;
  }
  const top = runGit(['rev-parse', '--show-toplevel'], workspaceCwd);
  if (!top) return null;
  const gitDir = runGit(['rev-parse', '--path-format=absolute', '--absolute-git-dir'], top);
  const gitCommonDir = runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], top);
  const branch = runGit(['symbolic-ref', '--quiet', '--short', 'HEAD'], top);
  const remoteUrl = runGit(['remote', 'get-url', 'origin'], top);
  return {
    top: safeRealpath(top),
    gitDir: safeRealpath(gitDir),
    gitCommonDir: safeRealpath(gitCommonDir),
    branch,
    remoteUrl,
  };
}

export function clarificationHookRegistry({ filename, env, controlRoot, workspaceGitCommonDir }) {
  if (filename) return path.isAbsolute(filename) ? filename : null;
  if (env?.XIESHU_PROJECT_STATE) {
    return path.isAbsolute(env.XIESHU_PROJECT_STATE) ? env.XIESHU_PROJECT_STATE : null;
  }
  return defaultClarificationHookRegistry(controlRoot, workspaceGitCommonDir);
}

export function defaultClarificationHookRegistry(controlRoot, workspaceGitCommonDir) {
  const controlCommon = runGit(['rev-parse', '--path-format=absolute', '--git-common-dir'], controlRoot);
  if (controlCommon) {
    const candidate = path.join(safeRealpath(controlCommon), 'xieshu-v2', 'projects', 'registry.sqlite');
    if (existsSync(candidate)) return candidate;
  }
  if (workspaceGitCommonDir) {
    const fallback = path.join(workspaceGitCommonDir, 'xieshu-v2', 'projects', 'registry.sqlite');
    if (existsSync(fallback)) return fallback;
  }
  return null;
}

function hasActiveDeliveryWriterClaim(gitCommonDir, gitDir) {
  if (!gitCommonDir || !gitDir) return false;
  const claimsFile = path.join(gitCommonDir, 'xieshu-v2', 'writer-claims.sqlite');
  if (!existsSync(claimsFile)) return false;
  const gitDirKey = createHash('sha256').update(gitDir).digest('hex');
  const db = new DatabaseSync(claimsFile, { readOnly: true, timeout: 2000 });
  try {
    const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='writer_operations'").get();
    if (!table) return false;
    const row = db.prepare(
      "SELECT 1 FROM writer_operations WHERE git_dir_key=? AND phase IN ('reserved','attempted','confirmed') LIMIT 1",
    ).get(gitDirKey);
    return Boolean(row);
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function readTranscriptRange(fd, start, length) {
  const bytes = Buffer.allocUnsafe(length);
  if (readSync(fd, bytes, 0, length, start) !== length) throw new Error('Incomplete transcript read');
  return bytes;
}

function* transcriptChunks(fd, start, end) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const buffer = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
  for (let pos = start; pos < end;) {
    const length = Math.min(end - pos, buffer.length);
    if (readSync(fd, buffer, 0, length, pos) !== length) throw new Error('Incomplete transcript read');
    yield decoder.decode(buffer.subarray(0, length), { stream: true });
    pos += length;
  }
  yield decoder.decode();
}

// Keep offsets for split records so an oversized line never accumulates in memory.
function* reverseTranscriptLines(fd, size) {
  const chunk = Buffer.allocUnsafe(TRANSCRIPT_CHUNK_BYTES);
  let lineEnd = size;
  for (let end = size; end > 0;) {
    const length = Math.min(end, chunk.length);
    end -= length;
    if (readSync(fd, chunk, 0, length, end) !== length) return;
    let right = length;
    while (right > 0) {
      const newline = chunk.lastIndexOf(10, right - 1);
      if (newline < 0 && end > 0) break;
      const start = end + newline + 1;
      const bytes = lineEnd - start;
      if (bytes > MAX_TRANSCRIPT_LINE_BYTES) {
        yield { start, end: lineEnd };
      } else if (bytes > 0) {
        yield lineEnd <= end + length
          ? chunk.subarray(newline + 1, right)
          : readTranscriptRange(fd, start, bytes);
      }
      lineEnd = start - 1;
      right = newline;
    }
  }
}

function readLastTranscriptMarker(parsed, pluginEnabled) {
  if (!parsed.transcriptPath) return null;
  let fd;
  try {
    fd = openSync(parsed.transcriptPath, constants.O_RDONLY | constants.O_NONBLOCK);
    const file = fstatSync(fd);
    if (!file.isFile()) return null;
    for (const line of reverseTranscriptLines(fd, file.size)) {
      let event;
      if (!Buffer.isBuffer(line)) {
        const readChunks = (start = 0, end = line.end - line.start) =>
          transcriptChunks(fd, line.start + start, line.start + end);
        try {
          event = createOversizedClarificationScanner(parsed.agent)(readChunks);
        } catch (error) {
          if (error instanceof SyntaxError || error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA') continue;
          throw error;
        }
      } else {
        let record;
        try { record = JSON.parse(line.toString('utf8')); } catch { continue; }
        event = classifyClarificationRecord(parsed.agent, record);
      }
      if (event === 'boundary') {
        // Compaction renews active guidance. Deactivation still depends on
        // the last notice actually sent, even across a checkpoint.
        if (pluginEnabled) return null;
      } else if (event) {
        return event;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

// 主题与调查派发按会话 ID 关联：结构化会话取运行时的 Orca 会话，载荷里的会话兜底。
function sessionCandidates(...values) {
  return new Set(values.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim().toLowerCase()));
}

// 主题目录下是否有未提交或未跟踪的资料。含被忽略的文件：忽略 .scratch 的仓库只看未跟踪项会漏掉手工补充的资料。
// 只读；主题树不存在、不可读或 Git 失败时按没有未提交资料处理。
function hasDirtyTopicFiles(treePath, topic) {
  if (typeof treePath !== 'string' || !treePath || !existsSync(treePath)) return false;
  return runGit(['status', '--porcelain=v1', '--untracked-files=all', '--ignored=traditional', '--',
    '.scratch/' + topic], treePath) !== '';
}

async function inspectStoreFacts(storePath, repository, gitFacts, sessions, env) {
  if (!storePath || !existsSync(storePath)) return {};
  const store = openProjectStore(storePath, { readOnly: true });
  try {
    const project = store.get(repository);
    if (!project || project.state === 'removed') return {};
    const pluginEnabled = isRequirementClarificationEnabled(store, repository);

    const topics = store.clarificationTopics(repository);
    const openRecords = topics.filter(record => record && !record.closure);
    // 原生终端会话的载荷不带 Orca 会话 ID：仓库里有已启动而尚未对上的主题时，沿 Orca 核对当前会话，与 clarification start 同源。
    if (openRecords.some(record => record.sessionId && !sessions.has(record.sessionId))) {
      const native = await communicationSession(env).catch(() => undefined);
      if (native) sessions.add(native);
    }

    const decisions = store.investigationDecisions();
    const isInvestigationTarget = decisions.some(decision => {
      if (decision?.binding?.repository?.toLowerCase() !== repository) return false;
      const target = decision.binding?.targetTree;
      if (target?.path && safeRealpath(target.path) === gitFacts.top) return true;
      if (target?.gitDir && safeRealpath(target.gitDir) === gitFacts.gitDir) return true;
      if (decision.delivery?.sessionId && sessions.has(decision.delivery.sessionId)) return true;
      return false;
    });

    // 显式启动：本会话已启动的主题视作当前主题；主题工作树仍然按树和分支匹配。
    const treeMatched = openRecords.find(record => (
      (record.tree?.path && safeRealpath(record.tree.path) === gitFacts.top)
      || (record.tree?.gitDir && safeRealpath(record.tree.gitDir) === gitFacts.gitDir)
      || gitFacts.branch === `xieshu/clarification/${record.topic}`
    ));
    const sessionMatched = openRecords.find(record => record.sessionId && sessions.has(record.sessionId));
    const matchedCurrent = treeMatched ?? sessionMatched;
    return {
      projectRegistered: true,
      pluginEnabled,
      interactionChannel: operatorInteractionChannel(store),
      isInvestigationTarget,
      currentTopic: matchedCurrent ? {
        topic: matchedCurrent.topic,
        title: matchedCurrent.draft?.title ?? '',
        needsClarification: Boolean(matchedCurrent.needsClarification),
        bySession: matchedCurrent === sessionMatched,
        hasDraft: Boolean(matchedCurrent.version),
        hasDirtyTopicFiles: hasDirtyTopicFiles(matchedCurrent.tree?.path, matchedCurrent.topic),
      } : null,
      openTopics: openRecords.filter(record => !record.sessionId || sessions.has(record.sessionId)).map(record => ({
        topic: record.topic,
        title: record.draft?.title ?? '',
        needsClarification: Boolean(record.needsClarification),
      })),
    };
  } finally {
    store.close();
  }
}

export async function runClarificationHook({
  stdinText = '',
  agent,
  scope = 'directory',
  env = process.env,
  cwd = process.cwd(),
  filename,
  controlRoot = DEFAULT_CONTROL_ROOT,
} = {}) {
  const resolvedControlRoot = safeRealpath(controlRoot);
  const parsed = parseHookPayload({ stdinText, agentFlag: agent, env, cwd });
  if (parsed.malformed || !isSupportedHookEvent(parsed.agent, parsed.eventName)) {
    const decision = evaluateClarificationHook({ parsed });
    return { decision, output: decision.output };
  }

  const gitFacts = readGitFacts(parsed.workspaceCwd);
  const repository = gitFacts ? parseGitHubRemote(gitFacts.remoteUrl) : null;
  const storePath = gitFacts && repository
    ? clarificationHookRegistry({
      filename,
      env,
      controlRoot: resolvedControlRoot,
      workspaceGitCommonDir: scope === 'directory' ? gitFacts.gitCommonDir : null,
    })
    : null;
  if (repository && scope === 'user' && hasActiveRepoSessionHook(gitFacts.top, parsed.agent, definition, {
    controlRoot: resolvedControlRoot, statePath: filename ?? env.XIESHU_PROJECT_STATE, cwd, workspaceCwd: parsed.workspaceCwd, env,
    codexRegistry: storePath && {runtimeStatePath: storePath, usesDefaultRegistry: root => {
      // Older bound launchers overwrote the caller's registry without recording it.
      // Only an explicit repository binding can establish a match in that case.
      const inherited = env.XIESHU_HOOK_PARENT_PROJECT_STATE ?? (filename ? env.XIESHU_PROJECT_STATE : undefined);
      if (inherited === undefined && env.XIESHU_PROJECT_STATE) return false;
      const repositoryStore = clarificationHookRegistry({filename: inherited,
        controlRoot: root, workspaceGitCommonDir: gitFacts.gitCommonDir});
      return repositoryStore && safeRealpath(repositoryStore) === safeRealpath(storePath);
    }},
  })) {
    const output = {};
    return { decision: { action: 'skip', reason: 'active-repository-hook', output }, output };
  }
  const storeFacts = gitFacts && repository
    ? await inspectStoreFacts(storePath, repository, gitFacts, sessionCandidates(parsed.sessionId, env.ORCA_AGENT_SESSION_ID), env)
    : {};
  const hasActiveWriterClaim = storeFacts.projectRegistered
    ? hasActiveDeliveryWriterClaim(gitFacts.gitCommonDir, gitFacts.gitDir)
    : false;
  const facts = {
    parsed,
    env,
    repository,
    branch: gitFacts?.branch ?? '',
    hasActiveWriterClaim,
    ...storeFacts,
    controlRoot: resolvedControlRoot,
  };
  const needsMarker = facts.projectRegistered && (!facts.pluginEnabled ||
    (facts.currentTopic && parsed.eventName !== 'SessionStart'));
  const lastTranscriptMarker = needsMarker && !classifyWorkerExclusion({ ...facts, promptText: parsed.promptText })
    ? readLastTranscriptMarker(parsed, facts.pluginEnabled)
    : null;
  const decision = evaluateClarificationHook({ ...facts, lastTranscriptMarker });
  return { decision, output: decision.output };
}

function legacyClarificationCommands(agent, { portable, bound, allowImplicitBound, controlRoot, statePath, cwd, top, env }) {
  const commands = [];
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const prefix = `: ${definition.tag}; `;
  const script = definition.script;
  const fallback = "else printf '{}\\n'; fi";
  if (bound) {
    const boundScript = quote(path.join(controlRoot, script));
    const prefixes = allowImplicitBound ? [''] : [];
    if (statePath) prefixes.push(`XIESHU_PROJECT_STATE=${quote(statePath)} `);
    for (const envPrefix of prefixes) {
      commands.push(`${prefix}if [ -f ${boundScript} ]; then ${envPrefix}node ${boundScript} --agent ${agent}; ${fallback}`);
    }
  }
  if (portable) {
    const candidates = [path.resolve(cwd, script), path.resolve(cwd, '..', script)];
    const claudeProjectDir = agent === 'claude' && env?.CLAUDE_PROJECT_DIR;
    if (claudeProjectDir) candidates.unshift(path.resolve(claudeProjectDir, script));
    const selected = candidates.find(candidate => statSync(candidate, { throwIfNoEntry: false })?.isFile());
    if (selected && safeRealpath(selected) === safeRealpath(path.join(top, script))) {
      const claudePrefix = agent === 'claude'
        ? 'if [ -n "${CLAUDE_PROJECT_DIR-}" ] && [ -f "${CLAUDE_PROJECT_DIR}/bin/clarification-hook.mjs" ]; then node "${CLAUDE_PROJECT_DIR}/bin/clarification-hook.mjs" --agent claude; el'
        : '';
      commands.push(`${prefix}${claudePrefix}if [ -f ./${script} ]; then node ./${script} --agent ${agent}; elif [ -f ../${script} ]; then node ../${script} --agent ${agent}; ${fallback}`);
    }
  }
  return commands;
}

export function planClarificationHooks(action, targetDir, options = {}) {
  return planSessionHooks(action, targetDir, { controlRoot: DEFAULT_CONTROL_ROOT, ...options, definition });
}

export function manageClarificationHooks(action, targetDir, options = {}) {
  return manageSessionHooks(action, targetDir, { controlRoot: DEFAULT_CONTROL_ROOT, ...options, definition });
}
