import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  evaluateClarificationHook,
  parseGitHubRemote,
  parseHookPayload,
  parseLastTranscriptMarker,
  SUPPORTED_HOOK_AGENTS,
} from '../domain/clarification-hook.mjs';
import { isRequirementClarificationEnabled } from './flow-plugins.mjs';
import { openProjectStore } from './project-store.mjs';

const DEFAULT_CONTROL_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOOK_TAG = 'xieshu-clarification-hook';
const TRANSCRIPT_TAIL_BYTES = 262_144;

function runGit(args, cwd) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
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

function resolveReadOnlyStorePath({ filename, env, controlRoot, workspaceGitCommonDir }) {
  if (filename) return filename;
  if (env?.XIESHU_PROJECT_STATE) {
    return path.isAbsolute(env.XIESHU_PROJECT_STATE) ? env.XIESHU_PROJECT_STATE : null;
  }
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

function readTranscriptTail(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath || !existsSync(transcriptPath)) return '';
  let fd;
  try {
    fd = openSync(transcriptPath, 'r');
    const { size } = fstatSync(fd);
    if (size <= 0) return '';
    const length = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    const bytesRead = readSync(fd, buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

function inspectStoreFacts(storePath, repository, gitFacts, sessionId) {
  if (!storePath || !existsSync(storePath)) {
    return {
      projectRegistered: false,
      pluginEnabled: false,
      isInvestigationTarget: false,
      currentTopic: null,
      openTopics: [],
    };
  }
  const store = openProjectStore(storePath, { readOnly: true });
  try {
    const project = store.get(repository);
    const projectRegistered = Boolean(project && project.state !== 'removed');
    const pluginEnabled = projectRegistered && isRequirementClarificationEnabled(store, repository);

    const decisions = store.investigationDecisions();
    const isInvestigationTarget = decisions.some(decision => {
      if (decision?.binding?.repository?.toLowerCase() !== repository) return false;
      const target = decision.binding?.targetTree;
      if (target?.path && safeRealpath(target.path) === gitFacts.top) return true;
      if (target?.gitDir && safeRealpath(target.gitDir) === gitFacts.gitDir) return true;
      if (sessionId && decision.delivery?.sessionId === sessionId) return true;
      return false;
    });

    const topics = projectRegistered ? store.clarificationTopics(repository) : [];
    const openRecords = topics.filter(record => record && !record.closure);
    const matchedCurrent = openRecords.find(record => (
      (record.tree?.path && safeRealpath(record.tree.path) === gitFacts.top)
      || (record.tree?.gitDir && safeRealpath(record.tree.gitDir) === gitFacts.gitDir)
      || gitFacts.branch === `xieshu/clarification/${record.topic}`
    ));
    return {
      projectRegistered,
      pluginEnabled,
      isInvestigationTarget,
      currentTopic: matchedCurrent ? {
        topic: matchedCurrent.topic,
        title: matchedCurrent.draft?.title ?? '',
        needsClarification: Boolean(matchedCurrent.needsClarification),
      } : null,
      openTopics: openRecords.map(record => ({
        topic: record.topic,
        title: record.draft?.title ?? '',
        needsClarification: Boolean(record.needsClarification),
      })),
    };
  } finally {
    store.close();
  }
}

export function runClarificationHook({
  stdinText = '',
  agent,
  env = process.env,
  cwd = process.cwd(),
  filename,
  controlRoot = DEFAULT_CONTROL_ROOT,
} = {}) {
  const resolvedControlRoot = safeRealpath(controlRoot);
  const parsed = parseHookPayload({ stdinText, agentFlag: agent, env, cwd });
  if (parsed.malformed) {
    const decision = evaluateClarificationHook({ parsed });
    return { decision, output: decision.output };
  }

  const gitFacts = readGitFacts(parsed.workspaceCwd);
  const repository = gitFacts ? parseGitHubRemote(gitFacts.remoteUrl) : null;
  const hasActiveWriterClaim = gitFacts
    ? hasActiveDeliveryWriterClaim(gitFacts.gitCommonDir, gitFacts.gitDir)
    : false;
  const storePath = gitFacts && repository
    ? resolveReadOnlyStorePath({
      filename,
      env,
      controlRoot: resolvedControlRoot,
      workspaceGitCommonDir: gitFacts.gitCommonDir,
    })
    : null;
  const storeFacts = gitFacts && repository
    ? inspectStoreFacts(storePath, repository, gitFacts, parsed.sessionId)
    : {
      projectRegistered: false,
      pluginEnabled: false,
      isInvestigationTarget: false,
      currentTopic: null,
      openTopics: [],
    };
  const lastTranscriptMarker = parseLastTranscriptMarker(readTranscriptTail(parsed.transcriptPath));

  const sameRepoAsControl = gitFacts?.top && gitFacts.top === resolvedControlRoot;
  const decision = evaluateClarificationHook({
    parsed,
    env,
    repository,
    branch: gitFacts?.branch ?? '',
    hasActiveWriterClaim,
    isInvestigationTarget: storeFacts.isInvestigationTarget,
    projectRegistered: storeFacts.projectRegistered,
    pluginEnabled: storeFacts.pluginEnabled,
    currentTopic: storeFacts.currentTopic,
    openTopics: storeFacts.openTopics,
    lastTranscriptMarker,
    controlRoot: sameRepoAsControl ? '' : resolvedControlRoot,
  });
  return { decision, output: decision.output };
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function hookCommandFor(agent, { portable, controlRoot, statePath }) {
  if (!SUPPORTED_HOOK_AGENTS.includes(agent)) {
    throw new Error(`不支持的 Hook Agent：${agent}`);
  }
  if (portable) {
    if (agent === 'claude') {
      return `: ${HOOK_TAG}; if [ -n "\${CLAUDE_PROJECT_DIR-}" ] && [ -f "\${CLAUDE_PROJECT_DIR}/bin/clarification-hook.mjs" ]; then node "\${CLAUDE_PROJECT_DIR}/bin/clarification-hook.mjs" --agent claude; elif [ -f ./bin/clarification-hook.mjs ]; then node ./bin/clarification-hook.mjs --agent claude; elif [ -f ../bin/clarification-hook.mjs ]; then node ../bin/clarification-hook.mjs --agent claude; else printf '{}\\n'; fi`;
    }
    return `: ${HOOK_TAG}; if [ -f ./bin/clarification-hook.mjs ]; then node ./bin/clarification-hook.mjs --agent ${agent}; elif [ -f ../bin/clarification-hook.mjs ]; then node ../bin/clarification-hook.mjs --agent ${agent}; else printf '{}\\n'; fi`;
  }
  const scriptPath = path.join(controlRoot, 'bin', 'clarification-hook.mjs');
  const envPrefix = statePath ? `XIESHU_PROJECT_STATE=${shellQuote(statePath)} ` : '';
  return `: ${HOOK_TAG}; if [ -f ${shellQuote(scriptPath)} ]; then ${envPrefix}node ${shellQuote(scriptPath)} --agent ${agent}; else printf '{}\\n'; fi`;
}

function readJsonObject(filePath) {
  if (!existsSync(filePath)) return {};
  const text = readFileSync(filePath, 'utf8');
  if (!text.trim()) return {};
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Hook 配置文件根元素须为 JSON 对象：${filePath}`);
  }
  return parsed;
}

function writeOrCleanJson(filePath, value) {
  if (Object.keys(value).length === 0) {
    if (existsSync(filePath)) rmSync(filePath);
    const parent = path.dirname(filePath);
    try {
      if (existsSync(parent) && readdirSync(parent).length === 0) rmSync(parent, { recursive: true });
    } catch {}
    return false;
  }
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n');
  return true;
}

function isManagedHandler(handler) {
  return Boolean(handler && typeof handler.command === 'string' && handler.command.includes(HOOK_TAG));
}

function updateGroupedConfig(config, eventName, command, install) {
  const next = { ...config };
  const hooks = next.hooks && typeof next.hooks === 'object' && !Array.isArray(next.hooks)
    ? { ...next.hooks }
    : {};
  const groups = Array.isArray(hooks[eventName]) ? hooks[eventName] : [];
  const cleanedGroups = groups
    .map(group => {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) return group;
      const remaining = group.hooks.filter(item => !isManagedHandler(item));
      return remaining.length ? { ...group, hooks: remaining } : null;
    })
    .filter(Boolean);

  if (install) {
    cleanedGroups.push({
      hooks: [{ type: 'command', command, timeout: 10 }],
    });
  }
  if (cleanedGroups.length) hooks[eventName] = cleanedGroups;
  else delete hooks[eventName];

  if (Object.keys(hooks).length) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

function hasGroupedManagedHook(config, eventName) {
  const groups = config?.hooks?.[eventName];
  if (!Array.isArray(groups)) return false;
  return groups.some(group => Array.isArray(group?.hooks) && group.hooks.some(isManagedHandler));
}

function updateAntigravityConfig(config, command, install) {
  const next = { ...config };
  const existing = next['xieshu-clarification'];
  if (install) {
    const otherEvents = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? Object.fromEntries(Object.entries(existing).filter(([key]) => key !== 'PreInvocation'))
      : {};
    const previousHandlers = Array.isArray(existing?.PreInvocation)
      ? existing.PreInvocation.filter(item => !isManagedHandler(item))
      : [];
    next['xieshu-clarification'] = {
      ...otherEvents,
      PreInvocation: [...previousHandlers, { type: 'command', command, timeout: 10 }],
    };
  } else if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    const remaining = Array.isArray(existing.PreInvocation)
      ? existing.PreInvocation.filter(item => !isManagedHandler(item))
      : [];
    const updated = { ...existing };
    if (remaining.length) updated.PreInvocation = remaining;
    else delete updated.PreInvocation;
    if (Object.keys(updated).length) next['xieshu-clarification'] = updated;
    else delete next['xieshu-clarification'];
  }
  return next;
}

function hasAntigravityManagedHook(config) {
  const handlers = config?.['xieshu-clarification']?.PreInvocation;
  return Array.isArray(handlers) && handlers.some(isManagedHandler);
}

export function manageClarificationHooks(action, targetDir, {
  controlRoot = DEFAULT_CONTROL_ROOT,
  statePath,
} = {}) {
  if (!['status', 'install', 'uninstall'].includes(action)) {
    throw new Error('Hook 操作须为 status、install 或 uninstall');
  }
  if (typeof targetDir !== 'string' || !targetDir.trim() || !existsSync(targetDir) || !statSync(targetDir).isDirectory()) {
    throw new Error('需要有效的工作树根目录路径');
  }
  const resolvedTarget = safeRealpath(targetDir);
  const resolvedControl = safeRealpath(controlRoot);
  if (statePath !== undefined && (!path.isAbsolute(statePath))) {
    throw new Error('statePath 须为绝对路径');
  }
  const portable = existsSync(path.join(resolvedTarget, 'bin', 'clarification-hook.mjs')) && !statePath;

  const files = {
    claude: path.join(resolvedTarget, '.claude', 'settings.json'),
    codex: path.join(resolvedTarget, '.codex', 'hooks.json'),
    antigravity: path.join(resolvedTarget, '.agents', 'hooks.json'),
  };

  if (action !== 'status') {
    const install = action === 'install';
    const claudeNext = updateGroupedConfig(
      readJsonObject(files.claude),
      'UserPromptSubmit',
      hookCommandFor('claude', { portable, controlRoot: resolvedControl, statePath }),
      install,
    );
    writeOrCleanJson(files.claude, claudeNext);

    const codexNext = updateGroupedConfig(
      readJsonObject(files.codex),
      'UserPromptSubmit',
      hookCommandFor('codex', { portable, controlRoot: resolvedControl, statePath }),
      install,
    );
    writeOrCleanJson(files.codex, codexNext);

    const antigravityNext = updateAntigravityConfig(
      readJsonObject(files.antigravity),
      hookCommandFor('antigravity', { portable, controlRoot: resolvedControl, statePath }),
      install,
    );
    writeOrCleanJson(files.antigravity, antigravityNext);
  }

  const statuses = {
    claude: {
      event: 'UserPromptSubmit',
      configPath: files.claude,
      installed: hasGroupedManagedHook(readJsonObject(files.claude), 'UserPromptSubmit'),
    },
    codex: {
      event: 'UserPromptSubmit',
      configPath: files.codex,
      installed: hasGroupedManagedHook(readJsonObject(files.codex), 'UserPromptSubmit'),
    },
    antigravity: {
      event: 'PreInvocation',
      configPath: files.antigravity,
      installed: hasAntigravityManagedHook(readJsonObject(files.antigravity)),
    },
  };

  return {
    target: resolvedTarget,
    mode: portable ? 'portable-repo-local' : 'bound-control-root',
    installed: Object.values(statuses).every(entry => entry.installed),
    agents: statuses,
  };
}
