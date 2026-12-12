import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { topicGit } from '../../src/control/clarification-files.mjs';
import { clarification, clarificationReview } from '../../src/control/requirement-clarification.mjs';
import { communicationService } from '../../src/control/communication.mjs';
import { openProjectStore } from '../../src/control/project-store.mjs';
import { setSetting } from './config-settings.mjs';
import { issueTaskId } from '../../src/domain/issue-task.mjs';

export const draft = {
  title: '恢复需求草稿', context: '协调者结束本轮访谈后重新进入',
  goal: '接手者能继续原主题', boundaries: ['只读协枢本仓'], examples: ['草稿未提交，恢复仍见最新条目'],
  items: [{id: 'D1', text: '是否需要兼容旧的草稿查询？', status: 'open', scopeAffecting: true,
    kind: 'fact-dependent', branches: [{when: '有旧格式', meaning: '向用户回报迁移成本'},
      {when: '没有旧格式', meaning: '向用户回报无需迁移'}], userDecision: '用户决定是否保留旧格式'}],
  investigation: {objective: '查明现有草稿查询入口', permissions: ['只读固定提交'],
    questions: ['旧格式查询的实现位置在哪里？']},
};

// Real Git objects/worktrees and SQLite across calls. Only Orca is replaced at its command boundary.
export async function fixture(t, {issue = null} = {}) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'xieshu-clarification-control-'));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const filename = path.join(root, 'registry.sqlite');
  const repos = [];
  const trees = new Map();
  const state = {starts: 0, taskVisible: true, journalVisible: true, loseResponse: false, currentRun: 'run_01', currentRunReads: 0,
    workerStartResponse: null, blockReadback: false, rejectNaming: false};
  function addTree(repo, branch, comment, head, name = branch) {
    const treePath = path.join(root, 'tree-' + trees.size);
    topicGit(repo.path, ['worktree', 'add', '-b', branch, treePath, head]);
    const tree = {path: treePath, id: repo.id + '::' + treePath, repoId: repo.id,
      branch: 'refs/heads/' + branch, comment, projectId: 'github:' + repo.name, identity: {key: 'wt2:' + randomUUID()}, displayName: name};
    trees.set(tree.identity.key, tree);
    return tree;
  }
  async function addRepo(name) {
    const source = path.join(root, name.split('/')[1]);
    mkdirSync(source);
    topicGit(source, ['init', '-b', 'main']);
    topicGit(source, ['config', 'user.name', 'Fixture']);
    topicGit(source, ['config', 'user.email', 'fixture@example.org']);
    topicGit(source, ['remote', 'add', 'origin', 'https://github.com/' + name + '.git']);
    writeFileSync(path.join(source, 'code'), 'original version\n');
    topicGit(source, ['add', 'code']);
    topicGit(source, ['commit', '-m', 'baseline']);
    topicGit(source, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    const head = topicGit(source, ['rev-parse', 'HEAD']).trim();
    const repo = {id: 'repo-' + repos.length, name, path: source, kind: 'git',
      gitRemoteIdentity: {canonicalKey: 'github.com/' + name, remoteName: 'origin'}};
    repos.push(repo);
    const store = openProjectStore(filename);
    try { store.put({profile: {repository: name, baseBranch: 'main'}, state: 'active'}); } finally { store.close(); }
    await setSetting('clarification.enabled', true, {filename, repository: name});
    const target = addTree(repo, 'investigator', '', head);
    return {repo, target, head, source};
  }

  const first = await addRepo('demo/one');
  const runId = 'run_01', taskId = 'task_01', dispatchId = 'ctx_01', sessionId = randomUUID();
  const envelope = result => JSON.stringify({ok: true, result});
  async function run(program, args, cwd) {
    if (program === 'git') return topicGit(cwd, args);
    const value = flag => args[args.indexOf(flag) + 1];
    if (state.blockReadback && !(args[0] === 'orchestration' && args[1] === 'worker-start')) {
      throw new Error('模拟原生回读不可用');
    }
    switch (args.slice(0, 2).join(' ')) {
      case 'repo list': return envelope({repos, truncated: false});
      case 'worktree list': return envelope({worktrees: [...trees.values()].filter(tree => 'id:' + tree.repoId === value('--repo')), truncated: false});
      case 'worktree create': {
        const repo = repos.find(repo => 'id:' + repo.id === value('--repo'));
        const tree = addTree(repo, value('--branch'), value('--comment'), value('--base-branch'), value('--name'));
        if (state.loseTree) throw new Error('建树响应丢失');
        return envelope({worktree: tree});
      }
      case 'worktree show': return envelope({worktree: trees.get(value('--worktree').slice(9))});
      case 'worktree ps': return envelope({worktrees: [...trees.values()], truncated: false});
      case 'worktree set': {
        if (state.rejectNaming) throw new Error('Orca 拒绝修改显示名');
        const tree = trees.get(value('--worktree').slice(9));
        tree.displayName = value('--display-name');
        return envelope({worktree: tree});
      }
      case 'orchestration run-current': {
        state.currentRunReads++;
        state.runCurrentArgs = args;
        return envelope({run: {id: state.currentRun}});
      }
      case 'orchestration worker-start': {
        state.starts++;
        state.brief = readFileSync(value('--spec-file'), 'utf8');
        state.agent = value('--agent');
        state.model = args.includes('--model') ? value('--model') : undefined;
        state.effort = args.includes('--effort') ? value('--effort') : undefined;
        state.recipient = trees.get(value('--worktree').slice(9));
        if (state.workerStartResponse) {
          state.blockReadback = true;
          if (state.workerStartResponse.exitNonzero) {
            throw Object.assign(new Error('模拟原生 worker-start 非零退出'), {
              stdout: JSON.stringify(state.workerStartResponse.envelope),
            });
          }
          return JSON.stringify(state.workerStartResponse.envelope);
        }
        if (state.loseResponse) throw new Error('模拟 worker-start 响应丢失');
        return envelope({runId, taskId, dispatchId, turnStart: 'observed', mutation: {requestId: 'req-01'}});
      }
      case 'orchestration task-list': return envelope({runId, tasks: state.taskVisible && state.brief ?
        [{id: taskId, run_id: runId, dispatch_id: dispatchId, spec: state.brief}] : []});
      case 'orchestration dispatch-show': return envelope({dispatch: {id: dispatchId, run_id: runId, task_id: taskId,
        assignee_orca_session_id: sessionId, status: 'completed'}});
      case 'agent show': return envelope({orcaSessionId: sessionId, places: [{worktreeId: state.recipient.id}]});
      case 'agent read': return envelope({orcaSessionId: sessionId, agent: state.agent, kind: 'chat', entries: state.journalVisible ?
        [{kind: 'message', role: 'user', text: 'Orca preamble\n=== TASK ===\n' + state.brief}] : []});
      default: throw new Error('Unexpected Orca command ' + args.join(' '));
    }
  }
  // 当前任务主会话已绑定一条任务对话：preview 生成的审批卡进入这条对话。
  const threadId = issue ? issueTaskId(first.repo.name, issue) : 'task-clarification', mainSession = randomUUID();
  const operator = {role: 'user', entry: 'workbench', principal: 'operator'};
  const bind = (threadId, repository = first.repo.name, session = randomUUID()) => {
    const store = openProjectStore(filename);
    try {
      store.putCommunicationThread({threadId, repository, issue, task: issue ? null : threadId, sessionId: session,
        boundAt: '2026-11-28T00:00:00.000Z', readSequence: 0});
    } finally { store.close(); }
    return session;
  };
  // 当前任务主会话已绑定一条任务对话：preview 生成的审批卡进入这条对话。
  bind(threadId, undefined, mainSession);
  const call = (action, input, repository = first.repo.name) =>
    clarification(action, repository, 'recover', input, {run, filename, request: state.request, session: mainSession});
  const callAs = (action, input, session = mainSession) =>
    clarification(action, first.repo.name, 'recover', input, {run, filename, request: state.request, session});
  const preview = {decisionId: 'release-01', runId, targetIdentity: first.target.identity.key, codeBase: first.head};
  const review = (action, input = {}, repository = first.repo.name) =>
    clarificationReview(action, repository, input, {run, filename});
  const toggle = enabled => setSetting('interaction.operatorChannel', enabled ? 'workbench' : 'main-agent', {filename});
  // 工作台批准从任务对话的专用事件动作提交；控制端随即沿原决定接续派发。
  const approveAs = async (actor, {decisionId, revision}, entry = threadId) => {
    const store = openProjectStore(filename);
    try { return await communicationService(store, {run}).investigationApproval(entry, {decisionId, revision}, actor); } finally { store.close(); }
  };
  const approve = (input, entry) => approveAs(operator, input, entry);
  // 主会话也可用 CLI 批准，绑定会话沿原 Run 领取派发。
  const confirm = ({decisionId, revision}) => call('approve', {decisionId, revision});
  const conversation = (entry = threadId) => {
    const store = openProjectStore(filename);
    try { return communicationService(store).view(entry); } finally { store.close(); }
  };
  return {...first, filename, state, trees, run, call, callAs, addRepo, preview, review, approve, approveAs, confirm, toggle, bind,
    threadId, mainSession, operator, conversation, native: {runId, taskId, dispatchId, sessionId}};
}
