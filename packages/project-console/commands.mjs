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
]);
const runtimePrefixes = ['GIT_', 'NODE_', 'LC_'];
const operatorCredentialKeys = new Set(['XIESHU_OPERATOR_CREDENTIAL', 'XIESHU_COMMUNICATION_HOME']);
const githubKeys = new Set(['GITHUB_TOKEN']);
const githubPrefixes = ['GH_'];
const githubCommands = new Set([
  'doctor', 'plan', 'apply', 'verify',
  'governance', 'governance-progress', 'governance-dispatch',
]);
const operatorCredentialCommands = new Set(['doctor', 'apply']);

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
} = {}) {
  return {
    ...Object.fromEntries(Object.entries(sourceEnv).filter(([key]) =>
      runtimeKeys.has(key)
      || runtimePrefixes.some(prefix => key.startsWith(prefix))
      || (allowOperatorCredential && operatorCredentialKeys.has(key))
      || (allowGitHub && (githubKeys.has(key) || githubPrefixes.some(prefix => key.startsWith(prefix)))),
    )),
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
export function validateRepository(repo) {
  if (
    typeof repo !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,37}\/[a-z0-9._-]{1,100}$/i.test(repo)
  ) {
    badRequest('请填写 owner/repo');
  }
  return repo;
}
