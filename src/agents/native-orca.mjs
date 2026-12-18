import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export const sessionIdFormat = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
export const terminalHandleFormat = /^term_[A-Za-z0-9_-]+$/;
const cli = () => process.env.ORCA_CLI_COMMAND || (process.platform === 'linux' ? 'orca-ide' : 'orca');
const supportedAgents = /^(?:claude|antigravity|codex)$/;

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function configuredAgent() {
  const value = process.env.XIESHU_ORCA_AGENT?.trim() || 'claude';
  check(supportedAgents.test(value), '不支持的 Orca 执行 Agent：' + value);
  return value;
}

export function orcaModelArgs({ model, effort }) {
  check(!effort || model, '设置 Orca 思维强度时必须指定模型');
  return [...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])];
}

export function orcaTerminalEnvironment() {
  const environment = {...process.env};
  for (const key of ['ORCA_AGENT_SESSION_ID', 'ORCA_AGENT_SESSION_SPAWN_TOKEN', 'ORCA_STRUCTURED_SESSION']) {
    delete environment[key];
  }
  return environment;
}

export async function command(program, args, cwd, { timeout = 90_000, environment = process.env } = {}) {
  const env = {...environment};
  if (program === 'git') {
    delete env.GIT_DIR;
    delete env.GIT_COMMON_DIR;
    delete env.GIT_WORK_TREE;
    delete env.GIT_INDEX_FILE;
    delete env.GIT_NAMESPACE;
  }
  return (await exec(program, args, { cwd, env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout })).stdout;
}

// The CLI envelope id tracks transport. Only mutation/receipt identities can recover a write.
export function orchestrationIds(result) {
  return {runId: result?.run?.id, taskId: result?.task?.id, dispatchId: result?.dispatch?.id};
}

const nonEmpty = value => typeof value === 'string' && value.length > 0;
const hasReceipt = value => value != null && (typeof value !== 'object' || Object.keys(value).length > 0);

export function nativeWriteUnsent(error, {send = false} = {}) {
  if (!error || error.effectsApplied === true || error.operationId || hasReceipt(error.receipt)) return false;
  if (error.recoveryDisposition && !['not_sent', 'unsent'].includes(error.recoveryDisposition)) return false;
  return error.effectsApplied === false || error.requestSent === false ||
    (send && error.nativeCode === 'no_active_sender_terminal') ||
    (['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code) && /^spawn(?: |$)/.test(error.syscall ?? ''));
}

export function nativeFailure(envelope, label = 'Orca 未返回有效回执') {
  const {error: detail, result} = envelope ?? {};
  const error = new Error(detail?.message || envelope?.message || label);
  if (/^[a-z][a-z0-9_]*$/.test(detail?.code ?? '')) error.nativeCode = detail.code;
  const data = detail?.data;
  for (const key of ['effectsApplied', 'requestSent']) {
    if (typeof data?.[key] === 'boolean') error[key] = data[key];
  }
  if (data?.recovery?.disposition) error.recoveryDisposition = data.recovery.disposition;

  const raw = {};
  for (const item of [result?.receipt, data?.result?.receipt, data?.receipt]) {
    if (!hasReceipt(item)) continue;
    if (typeof item === 'object' && !Array.isArray(item)) Object.assign(raw, item);
    else raw.opaque = item;
  }
  // Mutations can carry a different requestId from the failing transport.
  const receipt = {};
  const sources = [
    {requestId: [data?.orchestrationRequestId, data?.recovery?.orchestrationRequestId].find(nonEmpty)},
    result?.mutation, data?.result?.mutation, raw, data, data?.result, result, data?.recovery, result?.launch,
  ].filter(Boolean);
  for (const source of sources) {
    const ids = orchestrationIds(source);
    if (nonEmpty(source.operationId)) error.operationId ??= source.operationId;
    for (const key of ['requestId', 'runId', 'taskId', 'dispatchId', 'worktreeId', 'sessionId', 'messageId']) {
      const id = source[key] ?? ids[key];
      if (nonEmpty(id) && !nonEmpty(receipt[key])) receipt[key] = id;
    }
    if (source.turnStart) receipt.turnStart ??= source.turnStart;
    if (hasReceipt(source.worktree)) receipt.worktree ??= source.worktree;
    if (nonEmpty(source.outcome?.sessionId)) receipt.sessionId ??= source.outcome.sessionId;
    const messageId = source.message?.id ?? source.outcome?.message?.id;
    if (nonEmpty(messageId) && messageId.startsWith('msg_')) receipt.messageId ??= messageId;
  }
  if (hasReceipt(receipt) || hasReceipt(raw)) error.receipt = {...raw, ...receipt};
  return error;
}

// Orca may return the same failure envelope on either stream when the CLI exits nonzero.
export function nativeCommandError(error) {
  for (const output of [error?.stdout, error?.stderr]) {
    if (!output) continue;
    let reply;
    try { reply = JSON.parse(output); } catch { continue; }
    if (reply?.ok === false) return Object.assign(nativeFailure(reply), {cause: error});
  }
  return error;
}

export async function orca(run, args, cwd) {
  let text;
  try {
    text = await run(cli(), [...args, '--json', '--environment', 'local'], cwd);
  } catch (error) {
    throw nativeCommandError(error);
  }
  const result = JSON.parse(text);
  if (result?.ok !== true || !result.result) throw nativeFailure(result);
  return result;
}

// execFile errors include argv and JSON parse errors can quote the private
// journal. Expose only a safe message and the fields needed to reconcile a call.
export async function privateAgentCall(run, args, cwd) {
  try {
    return await orca(run, ['agent', ...args], cwd);
  } catch (cause) {
    const message = args[0] === 'launch' ? '未取得有效的 Orca 会话启动回执' : '未取得有效的 Orca 会话回读结果';
    const error = new Error(message, { cause });
    for (const key of ['code', 'syscall', 'retryable', 'nativeCode', 'operationId', 'receipt',
      'effectsApplied', 'requestSent', 'recoveryDisposition']) {
      if (cause?.[key] !== undefined) error[key] = cause[key];
    }
    throw error;
  }
}

export async function liveOrcaTerminalHandle(handle, run = command, cwd) {
  if (typeof handle !== 'string' || !terminalHandleFormat.test(handle)) return null;
  try {
    const read = (program, args, directory) => run(program, args, directory, {timeout: 5000});
    const {result} = await orca(read, ['terminal', 'show', '--terminal', handle], cwd);
    const terminal = result.terminal ?? result;
    return terminal.handle === handle && terminal.worktreeId && terminal.tabId != null && terminal.leafId != null &&
      terminal.connected === true && terminal.writable === true && terminal.orphaned === false ? handle : null;
  } catch { return null; }
}

export async function sourceRepo(repository, run, expectedId) {
  const { result } = await orca(run, ['repo', 'list']);
  const key = 'github.com/' + repository.toLowerCase();
  const matches = result.repos.filter(repo => (!expectedId || repo.id === expectedId) && repo.kind === 'git' &&
    repo.gitRemoteIdentity?.remoteName === 'origin' &&
    repo.gitRemoteIdentity?.canonicalKey?.toLowerCase() === key);
  check(!result.truncated && matches.length === 1 && matches[0].id && path.isAbsolute(matches[0].path),
    '需要唯一对应此 GitHub 仓库的本地 Orca 源仓库');
  const repo = matches[0];
  const origin = (await run('git', ['remote', 'get-url', 'origin'], repo.path)).trim();
  const match = /^(?:https?:\/\/(?:[^/@]+@)?github\.com\/|ssh:\/\/(?:[^/@]+@)?github\.com\/|(?:git@)?github\.com:)([^/?#]+\/[^/?#]+?)(?:\.git)?$/i.exec(origin);
  check(match?.[1].toLowerCase() === repository.toLowerCase(), 'Orca 登记与源仓库的 Git origin 不一致');
  return repo;
}

export async function journaledSession(tree, repoPath, prompt, run = command, { agent: expectedAgent = configuredAgent() } = {}) {
  const identity = 'identity:' + tree.identity.key;
  const { result: { agents, truncated } } = await privateAgentCall(run, ['list', '--worktree', identity], repoPath);
  const [agent] = agents;
  check(!truncated && agents.length === 1 && agent.kind === 'chat' && agent.agent === expectedAgent &&
    sessionIdFormat.test(agent.orcaSessionId) && agent.worktreeId === tree.id,
    '原工作树的执行会话尚不能唯一确认');
  const session = 'orca_session_id:' + agent.orcaSessionId;
  const [location, journal] = await Promise.all([
    privateAgentCall(run, ['show', session], repoPath),
    privateAgentCall(run, ['read', session, '--limit', '100'], repoPath),
  ]);
  const places = location.result.places;
  const history = journal.result;
  const first = history.entries?.find(entry => entry.kind === 'message' && entry.role === 'user');
  check(location.result.orcaSessionId === agent.orcaSessionId && places?.length === 1 &&
    places[0].worktreeId === tree.id && history.orcaSessionId === agent.orcaSessionId &&
    history.kind === 'chat' && history.agent === expectedAgent && first?.text === prompt,
    '未能从原会话回读本次工单的派发简报');
  return agent.orcaSessionId;
}
