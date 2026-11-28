import { command, orca, sessionIdFormat } from './native-orca.mjs';

const failure = () => new Error('无法从原生 Orca 回执唯一识别当前终端主会话');
const idPart = value => (typeof value === 'string' && value.trim() === value && value.length > 0) ||
  (Number.isSafeInteger(value) && value >= 0);

// The provider conversation ID and a terminal handle are not Orca session IDs.
// Resolve anew on each invocation: a terminal pane can acquire a new agent or session after /clear.
export async function communicationSession(env = process.env, run = command) {
  const structured = env.ORCA_AGENT_SESSION_ID;
  if (structured) {
    if (!sessionIdFormat.test(structured)) throw failure();
    return structured.toLowerCase();
  }
  const handle = env.ORCA_TERMINAL_HANDLE;
  const worktree = env.ORCA_WORKTREE_ID;
  if (!handle && !worktree) return undefined;
  if (!handle || !worktree) throw failure();
  const read = (program,args,cwd) => run(program,args,cwd,{timeout:2200});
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
