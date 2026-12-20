import {check, command, orca, orcaModelArgs, privateAgentCall, sessionIdFormat, sourceRepo} from './native-orca.mjs';

const handle = session => 'orca_session_id:' + session;
const marker = task => 'xieshu-plan/' + task.id;

export function planningOrca(run = command) {
  async function verify(task, {allowEmpty = false} = {}) {
    const {result} = await privateAgentCall(run,['show',handle(task.session)]);
    const place = result.places?.[0];
    check(result.orcaSessionId === task.session && result.kind === 'chat', '会话身份有变化');
    // Orca 刚创建的空聊天可能还没有活动窗格。只接受本服务持有的原生启动回执，
    // 并再次核对实时工作树实例、任务标记和空历史。禁止按工作树名猜测会话。
    if (allowEmpty && result.places?.length === 0 && task.launchId && task.treeInstance) {
      const {result:{worktree}} = await orca(run,['worktree','show','--worktree','id:' + task.worktree],task.path);
      check(worktree?.id === task.worktree && worktree.repoId === task.repoId && !worktree.isMainWorktree &&
        !worktree.isArchived && worktree.instanceId === task.treeInstance && worktree.comment === marker(task),
      '工作树身份有变化，请核对原任务');
      const {result:history} = await privateAgentCall(run,['read',handle(task.session),'--limit','1'],task.path);
      check(history.orcaSessionId === task.session && history.kind === 'chat' && history.agent === task.agent &&
        history.entries?.length === 0 && !history.limited, '新会话已有记录，请核对原任务');
      return {state:'idle'};
    }
    check(result.places?.length === 1 && place.worktreeId === task.worktree && place.agent === task.agent,
    '会话或工作树身份有变化，请核对原任务');
    return place;
  }
  async function inspect(task, session, worktree) {
    const row = {...task, session, worktree};
    check(sessionIdFormat.test(session), '未找到主会话');
    await verify(row);
    return {session,worktree};
  }
  async function launch(task, retryId) {
    const {result} = await orca(run,['worktree','create','--repo','id:' + task.repoId,
      '--name','plan-' + task.id.slice(-16),'--no-parent','--setup','skip','--comment',marker(task),
      '--agent',task.agent,'--surface','chat',...orcaModelArgs(task),
      ...(retryId ? ['--retry-launch',retryId] : [])],task.path);
    const {worktree,launch} = result;
    check(worktree?.repoId === task.repoId && worktree?.id && !worktree.isMainWorktree &&
      launch?.worktreeId === worktree.id && launch.outcome?.kind === 'structured' &&
      sessionIdFormat.test(launch.outcome.sessionId) && (!retryId || retryId === launch.operationId), '请核对建树回执');
    if (!launch.operationId || !worktree.instanceId) return inspect(task,launch.outcome.sessionId,worktree.id);
    check(worktree.comment === marker(task) && !worktree.isArchived, '请核对工作树任务标记');
    return {session:launch.outcome.sessionId,worktree:worktree.id,launchId:launch.operationId,treeInstance:worktree.instanceId};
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
    launch:task=>launch(task),
    async recover(task) {
      if (task.pending?.operationId) return launch(task,task.pending.operationId);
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
      await verify(task,{allowEmpty:true});
      return orca(run,['worktree','set','--worktree','id:' + task.worktree,'--display-name',task.title],task.path);
    },
    async send(task,text) {
      await verify(task,{allowEmpty:task.pending?.key === 'first-'+task.id});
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
      const final = result.state === 'done' && tail?.role === 'assistant' && tail === result.entries.at(-1);
      return {state, live, final, limited:result.limited, messages:visible.map(({role,text}) => ({role,text}))};
    },
  };
}
