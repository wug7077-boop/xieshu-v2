import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);

const VALUE_READ_ONLY_FLAGS = new Set(['-H', '--header', '-q', '--jq', '--cache']);
const BOOLEAN_READ_ONLY_FLAGS = new Set(['--paginate', '--slurp', '-i', '--include', '--silent', '--verbose']);
const TRANSIENT_ERROR_PATTERNS = [
  /TLS handshake timeout/i,
  /i\/o timeout/i,
  /context deadline exceeded/i,
  /connection reset by peer/i,
  /unexpected EOF/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ECONNREFUSED)\b/i,
  /temporary failure in name resolution/i,
  /no such host/i,
  /\bHTTP\s+(?:502|503|504)\b/i,
];

export function isReadOnlyApiArgs(args = []) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') return false;
    if (BOOLEAN_READ_ONLY_FLAGS.has(arg)) continue;
    if (arg === '-X' || arg === '--method') {
      const method = args[i + 1];
      if (typeof method !== 'string' || method.toUpperCase() !== 'GET') return false;
      i++;
      continue;
    }
    if (arg.startsWith('--method=')) {
      if (arg.slice('--method='.length).toUpperCase() !== 'GET') return false;
      continue;
    }
    if (arg.startsWith('-X') && arg.length > 2) {
      if (arg.slice(2).toUpperCase() !== 'GET') return false;
      continue;
    }
    if (VALUE_READ_ONLY_FLAGS.has(arg)) {
      if (typeof args[i + 1] !== 'string') return false;
      i++;
      continue;
    }
    if (arg.startsWith('--header=') || arg.startsWith('--jq=') || arg.startsWith('--cache=')) continue;
    return false;
  }
  return true;
}

export function isTransientReadError(error) {
  if (!error || typeof error !== 'object') return false;
  if (error.killed === true && error.signal === 'SIGTERM') return true;
  if (error.code === 'ETIMEDOUT' || error.code === 'ECONNRESET' || error.code === 'EAI_AGAIN') return true;
  const text = `${error.stderr ?? ''} ${error.message ?? ''}`;
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(text));
}

export async function withReadOnlyRetry(execute, args = [], {
  maxRetries = 2,
  delaysMs = [500, 1500],
  maxElapsedMs = 60_000,
  sleep = delay,
  now = Date.now,
} = {}) {
  const retryable = isReadOnlyApiArgs(args);
  const startedAt = now();
  let attempt = 0;
  for (;;) {
    try {
      return await execute();
    } catch (error) {
      if (!retryable || attempt >= maxRetries || !isTransientReadError(error) || now() - startedAt >= maxElapsedMs) {
        throw error;
      }
      const waitMs = delaysMs[Math.min(attempt, delaysMs.length - 1)] ?? 0;
      attempt++;
      if (waitMs > 0) await sleep(waitMs);
    }
  }
}

export async function run(program, args, cwd, { env } = {}) {
  const { stdout } = await exec(program, args, { cwd, ...(env && { env }), timeout: 45_000, maxBuffer: 2_000_000 });
  return stdout.trim();
}

export function api(repository, endpoint, ...args) {
  const ghArgs = ['api', '--hostname', 'github.com', `repos/${repository}${endpoint ? '/' + endpoint : ''}`, ...args];
  return withReadOnlyRetry(() => run('gh', ghArgs), args).then(JSON.parse);
}

export async function observeIssue(repository, issue, {verifyRepository = false, includeClosed = false, request = api} = {}) {
  const observed = await request(repository, 'issues/' + issue);
  const isIssue = observed?.number === issue && (observed.state === 'open' || includeClosed && observed.state === 'closed') && !observed.pull_request &&
    typeof observed.title === 'string' && observed.title.trim().length > 0;
  const url = `https://github.com/${repository}/issues/${issue}`;
  const sameRepository = !verifyRepository || observed?.html_url?.toLowerCase() === url.toLowerCase();
  if (!isIssue || !sameRepository) {
    throw Object.assign(new Error(!isIssue ? (includeClosed ? '关联目标不是 Issue' : '关联目标不是 open issue') : '工单所属仓库与项目清单不符'),
      {conflictReason: 'binding-or-scope'});
  }
  return {title: observed.title, body: observed.body ?? null, state: observed.state};
}

export async function openIssue(repository, issue, options) {
  const {title, body} = await observeIssue(repository, issue, {...options, includeClosed: false});
  return {title, body};
}

export async function openIssueTitle(repository, issue, options) {
  return (await openIssue(repository, issue, options)).title;
}
