import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { command, orca, sessionIdFormat } from './native-orca.mjs';

const failure = () => new Error('无法从原生 Orca 回执唯一识别当前终端主会话');
const idPart = value => (typeof value === 'string' && value.trim() === value && value.length > 0) ||
  (Number.isSafeInteger(value) && value >= 0);
const readSessionCommand = run => (program, args, cwd) => run(program, args, cwd, {timeout: 2200});

async function gitRoot(read, cwd) {
  const top = (await read('git', ['rev-parse', '--show-toplevel'], cwd)).replace(/\r?\n$/, '');
  if (!path.isAbsolute(top)) throw new Error('Git 未返回工作树的绝对路径');
  return realpathSync(top);
}

function hasGitMarker(directory) {
  return lstatSync(path.join(directory, '.git'), {throwIfNoEntry: false}) !== undefined;
}

function reachesGitBoundary(cwd, boundary) {
  for (let directory = realpathSync(cwd); directory !== boundary;) {
    if (hasGitMarker(directory)) return false;
    const parent = path.dirname(directory);
    if (parent === directory) return boundary === undefined;
    directory = parent;
  }
  return true;
}

function isOutsideGitCheckout(error, cwd) {
  if (error.code !== 128) return false;
  const message = error.stderr?.trimEnd();
  if (message === 'fatal: this operation must be run in a work tree') return true;
  const mount = /^fatal: not a git repository \(or any parent up to mount point (.+)\)\r?\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.exec(message);
  if (!mount && message !== 'fatal: not a git repository (or any of the parent directories): .git') return false;

  // Git can emit the same diagnostic when an existing .git marker is unreadable.
  try {
    const boundary = mount?.[1];
    return reachesGitBoundary(cwd, boundary) && (!boundary || !hasGitMarker(boundary));
  } catch {
    return false;
  }
}

async function hookGitCheckout(cwd, timeout) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) return undefined;
  if (timeout <= 0) return {failure: 'workspace-unavailable'};
  try {
    const top = await gitRoot((program, args, directory) => command(program, args, directory, {
      timeout, environment: {...process.env, LC_ALL: 'C'},
    }), cwd);
    // Git can skip an incomplete nested checkout and report the parent repository.
    return reachesGitBoundary(cwd, top) ? {cwd, top} : {failure: 'workspace-unavailable'};
  } catch (error) {
    return isOutsideGitCheckout(error, cwd) ? undefined : {failure: 'workspace-unavailable'};
  }
}

export async function findHookWorktree([cwd, ...workspacePaths], {timeout = Infinity} = {}) {
  const deadline = performance.now() + timeout;
  const probe = directory => hookGitCheckout(directory, Math.min(2200, Math.ceil(deadline - performance.now())));
  const explicit = await probe(cwd);
  if (explicit) return explicit;

  let match;
  for (const candidate of new Set(workspacePaths)) {
    const checkout = await probe(candidate);
    if (!checkout) continue;
    if (checkout.failure) return checkout;
    if (match && match.top !== checkout.top) return {failure: 'ambiguous-workspace'};
    match ??= checkout;
  }
  return match;
}

async function structuredChatSession(env, read, cwd, agent) {
  if (typeof cwd !== 'string' || !cwd) return undefined;
  try {
    const top = await gitRoot(read, cwd);
    const {result} = await orca(read, ['agent', 'list'], cwd);
    if (result.truncated || !Array.isArray(result.agents)) return undefined;
    const provider = (typeof env.ORCA_SHARED_TOOL_PROCESS_PROVIDER === 'string' && env.ORCA_SHARED_TOOL_PROCESS_PROVIDER.trim())
      || (typeof agent === 'string' && agent.trim()) || undefined;
    const matches = result.agents.filter(row => {
      if (row?.kind !== 'chat' || row.state !== 'working' ||
          (row.hostId !== undefined && row.hostId !== 'local') || (provider && row.agent !== provider) ||
          typeof row.worktreeId !== 'string') return false;
      const separator = row.worktreeId.indexOf('::');
      if (separator === -1) return false;
      const root = row.worktreeId.slice(separator + 2);
      if (!path.isAbsolute(root)) return false;
      try { return realpathSync(root) === top; }
      catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
        throw error;
      }
    });
    const session = matches[0]?.orcaSessionId;
    if (matches.length === 1 && typeof session === 'string' && sessionIdFormat.test(session)) return session.toLowerCase();
  } catch {
    return undefined;
  }
}

// The provider conversation ID and a terminal handle are not Orca session IDs.
// Resolve anew on each invocation: a terminal pane can acquire a new agent or session after /clear.
export async function communicationSession(env = process.env, run = command, {cwd = process.cwd(), agent} = {}) {
  const structured = env.ORCA_AGENT_SESSION_ID;
  if (structured) {
    if (!sessionIdFormat.test(structured)) throw failure();
    return structured.toLowerCase();
  }
  const handle = env.ORCA_TERMINAL_HANDLE;
  const worktree = env.ORCA_WORKTREE_ID;
  const read = readSessionCommand(run);
  if (!handle && env.ORCA_STRUCTURED_SESSION === '1') return structuredChatSession(env, read, cwd, agent);
  if (!handle && !worktree) return undefined;
  if (!handle || !worktree) throw failure();
  const {result} = await orca(read,['terminal','show','--terminal',handle]);
  const terminal = typeof result.terminal === 'object' && result.terminal !== null ? result.terminal : result;
  if (terminal.worktreeId !== worktree || !idPart(terminal.tabId) || !idPart(terminal.leafId) ||
      (terminal.handle !== undefined && terminal.handle !== handle)) throw failure();
  const paneKey = terminal.tabId + ':' + terminal.leafId;
  const {result:list} = await orca(read,['agent','list','--worktree','id:' + worktree]);
  if (list.truncated || !Array.isArray(list.agents)) throw failure();
  const matches = list.agents.filter(a => a.kind === 'terminal' && a.worktreeId === worktree && a.paneKey === paneKey);
  if (matches.length !== 1 || !sessionIdFormat.test(matches[0].orcaSessionId)) throw failure();
  return matches[0].orcaSessionId.toLowerCase();
}
