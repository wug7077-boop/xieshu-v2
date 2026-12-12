import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

function antigravityEvents(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const events = [];
  for (const line of stdout.trim().split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) events.push(parsed);
    } catch {
      // agy stdout 可能混入非 JSON 告警文本（如 warning: ...），跳过并继续查找完成态 result。
    }
  }
  return events;
}

function antigravityConversationId(stdout) {
  let found = null;
  for (const item of antigravityEvents(stdout)) {
    if (typeof item?.conversation_id === 'string' && item.conversation_id.trim()) {
      found = item.conversation_id.trim();
    }
  }
  return found;
}

function antigravityResult(stdout) {
  const events = antigravityEvents(stdout);
  const receipt = events.findLast(item => (item.event ?? item.type) === 'result');
  const sessionId = typeof receipt?.conversation_id === 'string' ? receipt.conversation_id.trim() : '';
  const output = receipt?.structured_output;
  check(receipt?.status === 'SUCCESS' && sessionId && output && typeof output === 'object' && !Array.isArray(output),
    'Antigravity 未返回完成回执');
  return {sessionId, result: output};
}

const shellQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const antigravityObserverSettings = JSON.stringify({
  agentMode: 'plan',
  allowNonWorkspaceAccess: false,
  toolPermission: 'strict',
});
const OBSERVER_TIMEOUT_MS = 90_000;
const CLEANUP_TIMEOUT_MS = 10_000;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
// 剥离主会话/钩子/工作区上下文污染变量，同时保留系统必需变量（HOME/PATH/代理）及账号/API 认证变量。
const ISOLATED_ENV_PATTERN = /^(?:ORCA_|XIESHU_|GIT_|CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS$|CLAUDE_PROJECT_DIR$|CODEX_THREAD_ID$|(?:AGY|GEMINI|ANTIGRAVITY)_(?:SESSION|CONVERSATION|HOOK|HOOKS|PROJECT|WORKSPACE|TURN|INVOCATION|TRANSCRIPT|THREAD|PARENT|CLI_SESSION|TOOL|AGENT_SESSION|LAUNCH|CWD|DIR)(?:_|$))/;

function antigravityReadonlyHooksConfig() {
  const allow = JSON.stringify({decision: 'allow'});
  const deny = JSON.stringify({decision: 'deny', reason: '观察者只读模式禁止调用工具'});
  const script = `const fs=require("node:fs");let ok=false;try{ok=JSON.parse(fs.readFileSync(0,"utf8"))?.toolCall?.name==="finish";}catch{}process.stdout.write(ok?${JSON.stringify(allow)}:${JSON.stringify(deny)});`;
  return {
    'xieshu-observer-readonly': {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `${shellQuote(process.execPath)} -e ${shellQuote(script)}`,
              timeout: 10,
            },
          ],
        },
      ],
    },
  };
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
  antigravity: {
    executable: 'agy',
    args: (schema, model, effort) => [
      '--disable-slash-commands',
      '--settings', antigravityObserverSettings,
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--json-schema', schema,
      '-p=',
      ...(model ? ['--model', model] : []),
      ...(effort ? ['--effort', effort] : []),
    ],
    stdin: prompt => JSON.stringify({event: 'user', message: {role: 'user', content: prompt}}) + '\n',
    result: antigravityResult,
  },
};

export const canRunObserver = (target, id) => target.local && Object.hasOwn(runners, id);

function runOnce(program, args, cwd, prompt, signal, {timeout = OBSERVER_TIMEOUT_MS} = {}) {
  const env = {...process.env};
  for (const name of Object.keys(env)) {
    if (ISOLATED_ENV_PATTERN.test(name)) delete env[name];
  }
  return new Promise((resolve, reject) => {
    const child = execFile(program, args, {cwd, env, signal, timeout, maxBuffer: 1_000_000},
      (error, stdout) => error ? reject(Object.assign(error, {stdout})) : resolve(stdout));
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
  let conversationId = null;
  try {
    const schema = JSON.stringify(observerResultSchema);
    const schemaPath = path.join(directory, 'result-schema.json');
    if (agentId === 'codex') await writeFile(schemaPath, schema, {mode: 0o600});
    if (agentId === 'antigravity') {
      const hooksDir = path.join(directory, '.agents');
      await mkdir(hooksDir, {recursive: true, mode: 0o700});
      await writeFile(path.join(hooksDir, 'hooks.json'), JSON.stringify(antigravityReadonlyHooksConfig(), null, 2) + '\n', {mode: 0o600});
    }
    const prompt = observerPrompt(input);
    const stdin = runner.stdin ? runner.stdin(prompt) : prompt;
    let stdout;
    try {
      stdout = await run(runner.executable, runner.args(agentId === 'codex' ? schemaPath : schema, model, effort),
        directory, stdin, signal);
    } catch (error) {
      if (agentId === 'antigravity') conversationId = antigravityConversationId(error?.stdout);
      throw error;
    }
    if (agentId === 'antigravity') conversationId = antigravityConversationId(stdout);
    const parsed = runner.result(stdout);
    if (agentId === 'antigravity') conversationId = parsed.sessionId;
    return {agentId, ...parsed};
  } finally {
    if (agentId === 'antigravity' && conversationId && SAFE_CONVERSATION_ID.test(conversationId)) {
      try {
        await run(runner.executable, ['conversations', 'clean', '-y', '--', conversationId], directory, '', undefined, {
          timeout: CLEANUP_TIMEOUT_MS,
        });
      } catch {
        // 清理失败不覆盖观察者结论或原始错误。
      }
    }
    await rm(directory, {recursive: true, force: true});
  }
}
