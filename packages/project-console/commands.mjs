import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtimeKeys = new Set([
  'PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'SHELL', 'TEMPORAL_ADDRESS',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  'ORCA_CLI_COMMAND',
  'XIESHU_PROJECT_STATE', 'XIESHU_STATE_DIR', 'XIESHU_GATE_PROVIDER_DIRS',
  'XIESHU_ORCA_AGENT', 'XIESHU_COMMUNICATION_API', 'XIESHU_DELIVERY_ENGINE',
  'XIESHU_ISSUE_CONTROLLER_STARTER', 'XIESHU_MANUAL_CONTINUATION',
  'XIESHU_BASE_SELECTION',
  // Git 配置与身份变量（仅保留明确用途，行内 GIT_CONFIG_* 另经安全成对重编号筛选，拒绝任意 GIT_* 令牌变量）
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_CONFIG_SYSTEM',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_AUTHOR_DATE',
  'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'GIT_COMMITTER_DATE',
  'GIT_SSH', 'GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT', 'GIT_ASKPASS',
  'GIT_ALLOW_PROTOCOL', 'GIT_EXEC_PATH', 'GIT_SSL_CAINFO', 'GIT_SSL_CAPATH',
  // Node 运行时变量（仅保留证书/代理/选项，拒绝 NODE_AUTH_TOKEN 等凭据或无关 NODE_* 变量）
  'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_NO_WARNINGS', 'NODE_ENV', 'NODE_OPTIONS',
]);
const runtimePrefixes = ['LC_'];
const safeGitInlineConfigKeys = new Set([
  'safe.directory',
  'core.quotepath',
  'core.autocrlf',
  'core.longpaths',
  'user.name',
  'user.email',
  'init.defaultbranch',
  'protocol.file.allow',
]);
const operatorCredentialKeys = new Set(['XIESHU_OPERATOR_CREDENTIAL', 'XIESHU_COMMUNICATION_HOME']);
const githubKeys = new Set([
  'GITHUB_TOKEN', 'GH_TOKEN', 'GH_ENTERPRISE_TOKEN',
  'GH_HOST', 'GH_CONFIG_DIR', 'GH_REPO', 'GH_FORCE_TTY', 'GH_PAGER', 'GH_PROMPT_DISABLED',
]);
const githubCommands = new Set([
  'doctor', 'plan', 'apply', 'verify',
  'governance', 'governance-progress', 'governance-dispatch',
  'issue-preview', 'issue-diff',
]);
const noOrcaCommands = new Set([
  'issue-preview', 'issue-diff', 'issue-readback',
]);
const operatorCredentialCommands = new Set(['doctor', 'apply']);

// 仅保留白名单内的本机安全行内 Git 配置（如 safe.directory），剔除 extraheader 授权头与非规范残留项并连续重编号。
function filterGitInlineConfig(sourceEnv) {
  const rawCount = sourceEnv?.GIT_CONFIG_COUNT;
  if (typeof rawCount !== 'string' || !/^\d+$/.test(rawCount)) return {};
  const count = Number(rawCount);
  if (!Number.isSafeInteger(count) || count <= 0 || count > 128) return {};
  const kept = [];
  for (let i = 0; i < count; i += 1) {
    const key = sourceEnv[`GIT_CONFIG_KEY_${i}`];
    const value = sourceEnv[`GIT_CONFIG_VALUE_${i}`];
    if (typeof key !== 'string' || typeof value !== 'string') continue;
    if (!safeGitInlineConfigKeys.has(key.toLowerCase())) continue;
    kept.push([key, value]);
  }
  if (!kept.length) return {};
  const result = { GIT_CONFIG_COUNT: String(kept.length) };
  kept.forEach(([key, value], index) => {
    result[`GIT_CONFIG_KEY_${index}`] = key;
    result[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return result;
}

function isProjectInjection(args) {
  return args[0] === 'injection' && !args.includes('--user');
}

function commandNeedsGitHub(args) {
  return githubCommands.has(args[0]) || isProjectInjection(args);
}

function commandNeedsOperatorCredential(args) {
  return operatorCredentialCommands.has(args[0]) || isProjectInjection(args);
}

function isStructuredFailure(args, error) {
  return args[0] === 'doctor' ||
    (args[0] === 'injection' && args[1] === 'apply' && error.code === 1);
}

export function projectCommandEnv({
  statePath,
  temporalAddress,
  sourceEnv = process.env,
  allowGitHub = false,
  allowOperatorCredential = false,
  allowOrca = true,
} = {}) {
  return {
    ...Object.fromEntries(Object.entries(sourceEnv).filter(([key]) =>
      (allowOrca || !key.startsWith('ORCA_'))
      && (
        runtimeKeys.has(key)
        || runtimePrefixes.some(prefix => key.startsWith(prefix))
        || (allowOperatorCredential && operatorCredentialKeys.has(key))
        || (allowGitHub && githubKeys.has(key))
      ),
    )),
    ...filterGitInlineConfig(sourceEnv),
    ...(statePath && { XIESHU_PROJECT_STATE: statePath }),
    ...(temporalAddress && { TEMPORAL_ADDRESS: temporalAddress }),
  };
}

export function projectCommands(config, options = {}) {
  const { repository, statePath, temporalAddress } = config ?? {};
  const {
    timeout = 60_000,
    maxBuffer = 2 * 1024 * 1024,
    allowGitHub,
    allowOperatorCredential,
    closeStdin = false,
    wrapError = true,
    configError = '项目管理需要可信的绝对路径',
    stoppingMessage = '项目管理正在停止',
    errorMessage = '项目管理暂不可用',
    structuredFailure = isStructuredFailure,
  } = options;
  if (
    typeof repository !== 'string' ||
    !path.isAbsolute(repository) ||
    (statePath !== undefined && (typeof statePath !== 'string' || !path.isAbsolute(statePath)))
  ) {
    throw new Error(configError);
  }
  const active = new Set();
  let accepting = true;
  const envFor = args => projectCommandEnv({
    statePath,
    temporalAddress,
    allowGitHub: typeof allowGitHub === 'function'
      ? allowGitHub(args)
      : allowGitHub ?? commandNeedsGitHub(args),
    allowOperatorCredential: typeof allowOperatorCredential === 'function'
      ? allowOperatorCredential(args)
      : allowOperatorCredential ?? commandNeedsOperatorCredential(args),
    allowOrca: !noOrcaCommands.has(args[0]),
  });

  async function invoke(args, input) {
    try {
      const execution = exec(
        process.execPath,
        [path.join(repository, 'bin/project.mjs'), ...args],
        {
          cwd: repository,
          timeout,
          maxBuffer,
          env: envFor(args),
        },
      );
      if (input !== undefined) {
        // A command may reject its arguments before consuming stdin.
        execution.child.stdin.on('error', () => {});
        execution.child.stdin.end(JSON.stringify(input));
      } else if (closeStdin) {
        execution.child.stdin.on('error', () => {});
        execution.child.stdin.end();
      }
      const { stdout } = await execution;
      return JSON.parse(stdout);
    } catch (error) {
      // Keep the structured checks or receipt even when the CLI reports a failed operation.
      if (structuredFailure?.(args, error) && error.stdout) {
        try {
          return JSON.parse(error.stdout);
        } catch {
          /* fall back to the error handling below */
        }
      }
      if (!wrapError) throw error;
      const message =
        (typeof error.stderr === 'string' && error.stderr.trim()) ||
        errorMessage;
      throw Object.assign(new Error(message), { status: 422 });
    }
  }
  function run(args, input) {
    if (!accepting)
      throw Object.assign(new Error(stoppingMessage), { status: 503 });
    const operation = invoke(args, input);
    active.add(operation);
    return operation.finally(() => active.delete(operation));
  }

  async function dispose() {
    accepting = false;
    await Promise.allSettled(active);
  }

  return { run, dispose };
}

export function badRequest(message) {
  throw Object.assign(new Error(message), { status: 400 });
}
const ownerPattern = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const repositoryNamePattern = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

export function validateRepository(repo) {
  if (typeof repo !== 'string') badRequest('请填写 owner/repo');
  const parts = repo.split('/');
  if (
    parts.length !== 2
    || !ownerPattern.test(parts[0])
    || !repositoryNamePattern.test(parts[1])
    || parts[1].includes('..')
  ) {
    badRequest('请填写 owner/repo');
  }
  return repo;
}
