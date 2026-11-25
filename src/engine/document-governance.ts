import { defineQuery, proxyActivities, setHandler, sleep } from '@temporalio/workflow';

type Task = { id: string; repository: string; baseBranch: string; baseSha: string; planId: string };
type Workspace = { identity: string; id: string; path: string; branch: string };
type Candidate = { sha: string; paths: string[]; unplanned?: { path: string; diff: string }[] };
type Result<T> = { status: 'ok' } & T | { status: 'pending' | 'blocked'; reason?: string };
type Activities = {
  createGovernanceWorkspace(task: Task): Promise<Result<{ workspace: Workspace }>>;
  recoverGovernanceWorkspace(task: Task): Promise<Result<{ workspace: Workspace }>>;
  runGovernanceScript(task: Task, workspace: Workspace): Promise<Result<{ count: number }>>;
  launchGovernanceClaude(task: Task, workspace: Workspace): Promise<Result<{ sessionId: string }>>;
  readGovernanceCandidate(task: Task, workspace: Workspace, sessionId: string): Promise<Result<{ candidate: Candidate }>>;
};
type Event = { phase: string; at: string; detail?: string };
type State = {
  phase: string; events: Event[]; workspace?: Workspace; scriptCount?: number; sessionId?: string; candidate?: Candidate;
};

const status = defineQuery<State>('governanceStatus');
const activities = proxyActivities<Activities>({ startToCloseTimeout: '2 minutes', retry: {maximumAttempts: 1} });

export async function documentGovernance(task: Task): Promise<State> {
  const state: State = {phase:'registered', events:[{phase:'registered',at:new Date().toISOString()}]};
  setHandler(status,()=>state);
  function advance(phase: string,detail?: string) {
    const last = state.events.at(-1);
    if (last?.phase !== phase || last.detail !== detail) {
      state.events.push({phase,at:new Date().toISOString(),...(detail && {detail})});
    }
    state.phase = phase;
  }
  const pending = (reason: string) => ({status:'pending',reason} as const);
  function blocked(detail?: string) {
    advance('needs-review',detail);
    return state;
  }

  advance('creating-worktree');
  let tree = await activities.createGovernanceWorkspace(task)
    .catch(()=>pending('创建回执未确认，正在核对原操作。'));
  while (tree.status === 'pending') {
    advance('recovering-worktree',tree.reason);
    await sleep('4 seconds');
    tree = await activities.recoverGovernanceWorkspace(task).catch(()=>pending('暂时无法回读 Orca。'));
  }
  if (tree.status !== 'ok') return blocked(tree.reason);
  state.workspace = tree.workspace;

  advance('applying-script');
  let script = await activities.runGovernanceScript(task,tree.workspace)
    .catch(()=>pending('脚本回执暂不可用，正在核对原工作树。'));
  while (script.status === 'pending') {
    advance('applying-script',script.reason);
    await sleep('4 seconds');
    script = await activities.runGovernanceScript(task,tree.workspace).catch(()=>pending('暂时无法核对脚本结果。'));
  }
  if (script.status !== 'ok') return blocked(script.reason);
  state.scriptCount = script.count;

  advance('starting-claude');
  let launch = await activities.launchGovernanceClaude(task,tree.workspace).catch(()=>pending('启动回执待核对。'));
  while (launch.status === 'pending') {
    advance('recovering-claude',launch.reason);
    await sleep('4 seconds');
    launch = await activities.launchGovernanceClaude(task,tree.workspace).catch(()=>pending('暂时无法回读原会话。'));
  }
  if (launch.status !== 'ok') return blocked(launch.reason);
  state.sessionId = launch.sessionId;

  advance('agent-working');
  for (;;) {
    const result = await activities.readGovernanceCandidate(task,tree.workspace,launch.sessionId)
      .catch(()=>pending('暂时无法读取原会话的候选。'));
    if (result.status === 'ok') {
      state.candidate = result.candidate;
      advance('ready');
      return state;
    }
    if (result.status === 'blocked') return blocked(result.reason);
    advance('agent-working',result.reason);
    await sleep('4 seconds');
  }
}
