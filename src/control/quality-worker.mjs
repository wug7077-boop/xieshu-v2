import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';

// Git reads may need the operator's SSH agent. Do not forward daemon secrets,
// Node preload flags, command overrides, or the writable control environment.
export function workerEnvironment() {
  const env={};
  for (const key of ['PATH','HOME','LANG','LC_ALL','TMPDIR','TEMP','TMP','SystemRoot','SSH_AUTH_SOCK']) {
    if (process.env[key]!==undefined) env[key]=process.env[key];
  }
  return env;
}

export async function verifyDispatch(registry,runId) {
  const script=fileURLToPath(new URL('../../scripts/quality/verify-dispatch.mjs',import.meta.url));
  const {stdout}=await promisify(execFile)(process.execPath,[script,registry,runId],{
    timeout:90000,env:workerEnvironment(),maxBuffer:4096,
  });
  return stdout;
}
