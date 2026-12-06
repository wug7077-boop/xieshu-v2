import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { check, command, orca } from './native-orca.mjs';
import { observerPrompt, observerResultSchema } from '../domain/issue-observer.mjs';
import { isAgentEffortAllowedForRole, isAgentModelId } from '../platform/contracts/agent-profiles.mjs';
import { readInstalledOrcaAgents } from './agent-catalog.mjs';

export async function observerWorktree(thread, run = command) {
  const read = (program, args, cwd) => run(program, args, cwd, {timeout: 2500});
  const owner = 'orca_session_id:' + thread.sessionId;
  const {result: session} = await orca(read, ['agent', 'show', owner]);
  check(session.orcaSessionId === thread.sessionId && session.places?.length === 1 && session.places[0].worktreeId,
    '原主会话的工作树无法唯一确认');
  const id = session.places[0].worktreeId;
  const {result: {worktree}} = await orca(read, ['worktree', 'show', '--worktree', 'id:' + id]);
  const identity = worktree?.identity;
  // The issue draft can bind its original discussion session on the repository's main tree.
  check(worktree?.id === id && identity?.key && worktree.projectId?.toLowerCase() === 'github:' + thread.repository &&
    (worktree.linkedIssue === thread.issue ||
      (worktree.linkedIssue == null && (worktree.isMainWorktree === true ||
        worktree.branch === 'refs/heads/xieshu/' + thread.threadId))), '原主会话的工作树与本工单不符');
  return {identity: identity.key, local: identity.executionHostId === 'local'};
}

export async function observerAgents(target, run = command) {
  const {status, agents} = await readInstalledOrcaAgents({worktreeIdentity: target.identity, run});
  check(status === 'available', 'Orca 已安装 Agent 列表读取失败');
  return agents.map(({id, name}) => ({id, name}));
}

function codexResult(stdout) {
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  const sessionId = events.find(event => event.type === 'thread.started')?.thread_id;
  const message = events.findLast(event => event.type === 'item.completed' && event.item?.type === 'agent_message');
  check(sessionId && message && events.at(-1)?.type === 'turn.completed', 'Codex 未返回完成回执');
  return {sessionId, result: JSON.parse(message.item.text)};
}

function claudeResult(stdout) {
  const receipt = JSON.parse(stdout);
  check(receipt.type === 'result' && receipt.subtype === 'success' && !receipt.is_error && receipt.session_id,
    'Claude 未返回完成回执');
  return {sessionId: receipt.session_id, result: receipt.structured_output ?? JSON.parse(receipt.result)};
}

// Orca 的通用交互启动会把工作树和执行工具交给 Agent。观察者使用同类型的一次性只读运行，
// 工作目录为空，入参只有本单投影；不传 Orca 主会话、沟通凭据、登记库或工作树路径。
const runners = {
  codex: {
    executable: 'codex',
    args: (schema, model, effort) => ['-a', 'never', 'exec', '--sandbox', 'read-only', '--ephemeral', '--skip-git-repo-check',
      '--ignore-user-config', '--ignore-rules', '--disable', 'shell_tool', '--disable', 'unified_exec',
      '--disable', 'hooks', '--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin',
      '--disable', 'multi_agent', '--disable', 'multi_agent_v2', '--disable', 'memories',
      '--enable', 'skip_host_skill_discovery', '--enable', 'omit_skill_descriptions', '-c', 'web_search="disabled"',
      ...(model ? ['-m', model] : []), ...(effort ? ['-c', `model_reasoning_effort="${effort}"`] : []),
      '--output-schema', schema, '--json', '-'],
    result: codexResult,
  },
  claude: {
    executable: 'claude',
    args: (schema, model, effort) => ['-p', '--safe-mode', '--tools', '', '--permission-mode', 'dontAsk', '--setting-sources', 'user',
      '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--no-session-persistence', '--output-format', 'json', '--json-schema', schema,
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])],
    result: claudeResult,
  },
};

export const canRunObserver = (target, id) => target.local && Object.hasOwn(runners, id);

function runOnce(program, args, cwd, prompt, signal) {
  const env = {...process.env};
  for (const name of Object.keys(env)) {
    if (/^(ORCA_|XIESHU_|GIT_|CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS$|CODEX_THREAD_ID$)/.test(name)) delete env[name];
  }
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {cwd, env, signal, timeout: 90_000, maxBuffer: 1_000_000},
      (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

export async function runObserver(target, agentId, input, {signal, run = runOnce, model, effort} = {}) {
  check(canRunObserver(target, agentId), '所选类型暂无只读观察者执行方式');
  check(model == null || isAgentModelId(model), '观察者模型 ID 无效');
  check(effort == null || (model && isAgentEffortAllowedForRole('observer', effort, agentId)), '观察者思维强度无效或缺少模型');
  const runner = runners[agentId];
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-observer-'));
  try {
    const schema = JSON.stringify(observerResultSchema);
    const schemaPath = path.join(directory, 'result-schema.json');
    if (agentId === 'codex') await writeFile(schemaPath, schema, {mode: 0o600});
    const stdout = await run(runner.executable, runner.args(agentId === 'codex' ? schemaPath : schema, model, effort),
      directory, observerPrompt(input), signal);
    return {agentId, ...runner.result(stdout)};
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
}
