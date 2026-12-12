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

function nativeFailure(envelope, args) {
  const detail = envelope?.error;
  const error = new Error(detail?.message || 'Orca 未返回有效回执');
  if (/^[a-z][a-z0-9_]*$/.test(detail?.code ?? '')) error.nativeCode = detail.code;
  const data = detail?.data;
  if (data?.effectsApplied === false) error.effectsApplied = false;
  if (data?.requestSent === false) error.requestSent = false;
  const operationId = data?.operationId;
  if (typeof operationId === 'string' && operationId) error.operationId = operationId;
  const recovery = [data, data?.receipt, data?.result, data?.result?.receipt];
  if (args[0] === 'orchestration' && args[1] === 'run-create') {
    // The CLI envelope id identifies the transport, not the persisted mutation.
    recovery.unshift({requestId: data?.orchestrationRequestId}, {requestId: data?.recovery?.orchestrationRequestId},
      envelope?.result?.mutation, data?.result?.mutation);
  }
  if (args[0] === 'orchestration' && args[1] === 'worker-start') {
    // Transport errors and failed launches expose their original lookup keys in different envelopes.
    const result = envelope?.result;
    recovery.push({requestId: data?.orchestrationRequestId}, result, result?.receipt, result?.mutation);
  }
  if (args[0] === 'orchestration' && args[1] === 'send') {
    recovery.push({requestId: data?.orchestrationRequestId}, envelope?.result?.mutation);
  }
  const receipt = {...data?.result?.receipt, ...data?.receipt};
  for (const key of ['requestId', 'messageId', 'runId', 'taskId', 'dispatchId', 'turnStart']) {
    for (const source of recovery) {
      if (typeof source?.[key] === 'string' && source[key]) {
        receipt[key] = source[key];
        break;
      }
    }
  }
  if (args[0] === 'orchestration' && args[1] === 'send' && !receipt.messageId) {
    const messageId = receipt.message?.id;
    if (typeof messageId === 'string' && messageId.startsWith('msg_')) receipt.messageId = messageId;
  }
  if (Object.keys(receipt).length) error.receipt = receipt;
  return error;
}

export async function orca(run, args, cwd) {
  let text;
  try {
    text = await run(cli(), [...args, '--json', '--environment', 'local'], cwd);
  } catch (error) {
    // The CLI returns recovery details even when the command exits nonzero.
    for (const output of [error.stdout, error.stderr]) {
      let reply;
      try { reply = JSON.parse(output); } catch { continue; }
      if (reply.ok === false) throw nativeFailure(reply, args);
    }
    throw error;
  }
  const result = JSON.parse(text);
  if (result.ok !== true || !result.result) throw nativeFailure(result, args);
  return result;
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
  const { result: { agents, truncated } } = await orca(run, ['agent', 'list', '--worktree', identity], repoPath);
  const [agent] = agents;
  check(!truncated && agents.length === 1 && agent.kind === 'chat' && agent.agent === expectedAgent &&
    sessionIdFormat.test(agent.orcaSessionId) && agent.worktreeId === tree.id,
    '原工作树的执行会话尚不能唯一确认');
  const session = 'orca_session_id:' + agent.orcaSessionId;
  const [location, journal] = await Promise.all([
    orca(run, ['agent', 'show', session], repoPath),
    orca(run, ['agent', 'read', session, '--limit', '100'], repoPath),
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
