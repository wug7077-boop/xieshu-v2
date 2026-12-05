import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runtimeKeys = new Set([
  'PATH', 'HOME', 'TMPDIR', 'USER', 'LANG', 'SHELL', 'TEMPORAL_ADDRESS',
  'SSH_AUTH_SOCK', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME',
  'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GITHUB_TOKEN',
]);
const runtimePrefixes = ['XIESHU_', 'GH_', 'GIT_', 'ORCA_', 'NODE_', 'LC_'];

export function projectCommands(config) {
  const { repository, statePath, temporalAddress } = config ?? {};
  if (
    typeof repository !== 'string' ||
    !path.isAbsolute(repository) ||
    (statePath && !path.isAbsolute(statePath))
  ) {
    throw new Error('项目管理需要可信的绝对路径');
  }
  const active = new Set();
  let accepting = true;
  const env = () => ({
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      runtimeKeys.has(key) || runtimePrefixes.some(prefix => key.startsWith(prefix)),
    )),
    ...(statePath && { XIESHU_PROJECT_STATE: statePath }),
    ...(temporalAddress && { TEMPORAL_ADDRESS: temporalAddress }),
  });

  async function invoke(args, input) {
    try {
      const execution = exec(
        process.execPath,
        [path.join(repository, 'bin/project.mjs'), ...args],
        {
          cwd: repository,
          timeout: 60_000,
          maxBuffer: 2 * 1024 * 1024,
          env: env(),
        },
      );
      if (input !== undefined) {
        // A command may reject its arguments before consuming stdin.
        execution.child.stdin.on('error', () => {});
        execution.child.stdin.end(JSON.stringify(input));
      }
      const { stdout } = await execution;
      return JSON.parse(stdout);
    } catch (error) {
      // Keep the structured checks or receipt even when the CLI reports a failed operation.
      const reportsFailure = args[0] === 'doctor' ||
        (args[0] === 'injection' && args[1] === 'apply' && error.code === 1);
      if (reportsFailure && error.stdout) {
        try {
          return JSON.parse(error.stdout);
        } catch {
          /* fall back to the message below */
        }
      }
      const message =
        (typeof error.stderr === 'string' && error.stderr.trim()) ||
        '项目管理暂不可用';
      throw Object.assign(new Error(message), { status: 422 });
    }
  }
  function run(args, input) {
    if (!accepting)
      throw Object.assign(new Error('项目管理正在停止'), { status: 503 });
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
