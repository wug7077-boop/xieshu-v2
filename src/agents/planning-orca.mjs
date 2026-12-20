import {check, command, orca, orcaModelArgs, privateAgentCall, sessionIdFormat, sourceRepo} from './native-orca.mjs';

const handle = session => 'orca_session_id:' + session;
const marker = task => 'xieshu-plan/' + task.id;

export function planningOrca(run = command) {
  async function verify(task) {
    const {result} = await privateAgentCall(run,['show',handle(task.session)]);
    const place = result.places?.[0];
    check(result.orcaSessionId === task.session && result.kind === 'chat' &&
      result.places.length === 1 && place.worktreeId === task.worktree && place.agent === task.agent,
    '会话或工作树身份有变化，请核对原任务');
    return place;
  }
  async function inspect(task, session, worktree) {
    const row = {...task, session, worktree};
    check(sessionIdFormat.test(session), '未找到主会话');
    await verify(row);
    return {session,worktree};
  }
  return {
    async existing(repository, session) {
      const repo = await sourceRepo(repository,run);
      const {result} = await privateAgentCall(run,['show',handle(session)]);
      const place = result.places?.[0];
      check(place?.worktreeId?.startsWith(repo.id + '::'), '会话不在指定仓库');
      return {...await inspect({agent:place.agent}, session, place.worktreeId),agent:place.agent};
    },
    async prepare(task) {
      const repo = await sourceRepo(task.repository,run);
      return {repoId:repo.id,path:repo.path};
    },
    async launch(task) {
      const {result} = await orca(run,['worktree','create','--repo','id:' + task.repoId,
        '--name','plan-' + task.id.slice(-16),'--no-parent','--setup','skip','--comment',marker(task),
        '--agent',task.agent,'--surface','chat',...orcaModelArgs(task)],task.path);
      const {worktree,launch} = result;
      check(worktree?.repoId === task.repoId && !worktree.isMainWorktree &&
        launch?.worktreeId === worktree.id && launch.outcome?.kind === 'structured', '请核对建树回执');
      return inspect(task,launch.outcome.sessionId,worktree.id);
    },
    async recover(task) {
      const {result} = await orca(run,['worktree','list'],task.path);
      const matches = result.worktrees.filter(tree => tree.repoId === task.repoId &&
        tree.comment === marker(task) && !tree.isMainWorktree && !tree.isArchived);
      check(!result.truncated && matches.length === 1, '尚不能确认原工作树');
      const worktree = matches[0].id;
      const list = (await privateAgentCall(run,['list','--worktree','id:' + worktree],task.path)).result;
      const agent = list.agents[0];
      check(!list.truncated && list.agents.length === 1 && agent.kind === 'chat' &&
        agent.agent === task.agent && agent.worktreeId === worktree, '尚不能确认原主会话');
      return inspect(task,agent.orcaSessionId,worktree);
    },
    async title(task) {
      await verify(task);
      return orca(run,['worktree','set','--worktree','id:' + task.worktree,'--display-name',task.title],task.path);
    },
    async send(task,text) {
      await verify(task);
      const {result} = await privateAgentCall(run,['send',handle(task.session),'--text',text],task.path);
      return result;
    },
    async read(task) {
      const place = await verify(task);
      const {result} = await privateAgentCall(run,['read',handle(task.session),'--limit','100'],task.path);
      check(result.orcaSessionId === task.session && result.kind === 'chat' && result.agent === task.agent,
        '会话回读不匹配');
      // Orca 会反复更新正在生成的最后一条回答。只有后续条目或结束状态能证明它已经完成。
      const state = result.state ?? place.state;
      const visible = result.entries.filter(e => e.kind === 'message' && ['user','assistant'].includes(e.role) &&
        typeof e.text === 'string' && e.text.trim() && !e.shortened && e.text !== 'Viewed image\n[image]');
      const tail = visible.at(-1);
      const live = state === 'working' && tail?.role === 'assistant' && tail === result.entries.at(-1)
        ? visible.pop().text : '';
      return {state, live, limited:result.limited, messages:visible.map(({role,text}) => ({role,text}))};
    },
  };
}
