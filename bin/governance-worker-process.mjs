import { spawn } from 'node:child_process';
import path from 'node:path';

// The launcher owns this process so route disposal and HTTP reads do not affect queue polling.
export function startGovernanceWorker(repository, temporalAddress) {
  let child;
  let closed;
  let retry;
  let stopping = false;
  function start() {
    child = spawn(process.execPath, [path.join(repository, 'bin/project.mjs'), 'governance-worker'], {
      cwd: repository,
      env: { ...process.env, ...(temporalAddress && { TEMPORAL_ADDRESS: temporalAddress }) },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.on('error', error => console.error('治理 Worker 启动失败', error.message));
    closed = new Promise(resolve => child.once('close', () => {
      child = undefined;
      if (!stopping) retry = setTimeout(start, 10_000);
      resolve();
    }));
  }
  start();
  return async () => {
    stopping = true;
    clearTimeout(retry);
    child?.kill('SIGTERM');
    await closed;
  };
}
