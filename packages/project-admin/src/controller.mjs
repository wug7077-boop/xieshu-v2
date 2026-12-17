import { createDaemonCommand } from '@xieshu-v2/daemon-client';
import { projectCommands, badRequest, validateRepository } from '@xieshu-v2/project-console';

const injectionActions = new Map([
  ['injection-status', 'status'],
  ['injection-plan', 'plan'],
  ['injection-apply', 'apply'],
]);
const issueReadActions = new Set(['issue-preview', 'issue-diff', 'issue-readback']);

function injectionArgs(command, body) {
  let target;
  if (body.scope === 'project') target = validateRepository(body.repository);
  else if (body.scope === 'user' && body.repository === undefined) target = '--user';
  else badRequest('请选择项目或本机共享底座');

  const args = ['injection', command, target];
  if (command === 'status') return args;
  if (!['install', 'uninstall'].includes(body.mode)) badRequest('请选择注入或卸载');
  if (body.mode === 'uninstall') args.push('--uninstall');
  if (command === 'apply') {
    if (body.confirmed !== true) badRequest('请确认注入计划');
    if (typeof body.planId !== 'string' || !/^[a-f0-9]{64}$/.test(body.planId))
      badRequest('请先预览并确认完整注入计划 ID');
    args.push('--plan-id', body.planId);
  }
  return args;
}

export function projectAdmin(config) {
  const commands = projectCommands(config);
  const { run } = commands;
  const write = createDaemonCommand(config, 'projects/pause');
  function execute(body, requestOrigin) {
    const injection = injectionActions.get(body?.action);
    if (injection) return run(injectionArgs(injection, body));
    const repo = validateRepository(body?.repository);
    if (body.action === 'workflow-diff') return run(['workflow-diff', repo]);
    if (body.action === 'issue-list') {
      if (!Number.isInteger(body.page) || body.page < 1 || body.page > 99999) badRequest('请提供有效页码');
      return run(['issue-list', repo, String(body.page)]);
    }
    if (body.action === 'confirm-revision') {
      if (body.confirmed !== true || !Number.isSafeInteger(body.issue) || body.issue < 1 ||
          typeof body.revision !== 'string' || typeof body.operationKey !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision) || !/^[a-f0-9-]{36}$/.test(body.operationKey)) badRequest('请核对项目、工单、完整版本和决定 ID');
      return run(['repositories']).then(repositories => {
        if (!repositories.includes(repo)) badRequest('请先登记项目');
        return run(['issue-approve', repo, String(body.issue), body.revision, body.operationKey]);
      }).then(({decisionId, revision}) => ({decisionId, revision}));
    }
    if (issueReadActions.has(body.action)) {
      if (Object.keys(body).some(key => !['action', 'repository', 'issue'].includes(key))) {
        badRequest('工单只读查询只接受仓库和工单编号');
      }
      if (!Number.isSafeInteger(body.issue) || body.issue < 1) {
        badRequest('请填写正整数工单编号');
      }
      return run([body.action, repo, String(body.issue)]);
    }
    if (body.action === 'stop-guard') {
      if (Object.keys(body).some(key => !['action', 'repository', 'identity'].includes(key)))
        badRequest('交卷自检只接受项目与工作树');
      if (body.identity === undefined) return run(['gate-diagnose', 'worktrees', repo]);
      if (typeof body.identity !== 'string' || !/^wt2:[a-zA-Z0-9_:-]{1,200}$/.test(body.identity))
        badRequest('请选择本地 Orca 工作树');
      return run(['gate-diagnose', 'health', repo, body.identity, 'agent-stop-guard']);
    }
    if (body.action === 'doctor') return run(['doctor', repo, '--summary']);
    if (['apply', 'pause', 'verify'].includes(body.action)) {
      if (body.confirmed !== true) badRequest('请确认当前项目操作');
      if (body.action === 'pause') return write.run({ repository: repo, operationKey: body.operationKey }, requestOrigin);
      if (body.action === 'apply') {
        if (
          typeof body.planId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(body.planId)
        )
          badRequest('请确认完整计划 ID');
        return run(['apply', body.planId, '--repository', repo]).then(({state}) => ({state}));
      }
      if (body.basic === true) {
        if (body.pr !== undefined || body.sha !== undefined || body.workflowBlob !== undefined) badRequest('基础项目验收无需 PR 或候选 SHA');
        // CLI 依据登记清单复核项目类型，单 PR 项目不能跳过验证。
        return run(['verify', repo]).then(({state}) => ({state}));
      }
      if (
        !Number.isSafeInteger(body.pr) ||
        body.pr < 1 ||
        typeof body.sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(body.sha)
      ) {
        badRequest('请填写 PR 编号和完整候选 SHA');
      }
      const options = [];
      if (body.workflowBlob !== undefined) {
        if (typeof body.workflowBlob !== 'string' || !/^[a-f0-9]{40}$/.test(body.workflowBlob)) badRequest('请确认检查文件的完整 Git blob SHA');
        options.push('--workflow-blob=' + body.workflowBlob);
      }
      return run(['verify', repo, String(body.pr), body.sha, ...options]).then(({state}) => ({state}));
    }
    if (body.action === 'offboard') return run(['plan', 'offboard', repo]);
    if (body.action === 'onboard') {
      if (Boolean(body.controlRepository) !== Boolean(body.controlBranch))
        badRequest('控制仓和控制分支需同时填写');
      const draft = {
        repository: repo,
        baseBranch: body.baseBranch,
        workflow: body.workflow,
        job: body.job,
        allowedPaths: body.allowedPaths,
      };
      const args = ['plan', 'onboard', '--draft=' + JSON.stringify(draft)];
      if (body.nodeVersion) args.push('--node-version=' + body.nodeVersion);
      if (body.controlRepository || body.controlBranch) {
        args.push(
          '--control-repo=' + body.controlRepository,
          '--control-branch=' + body.controlBranch,
        );
      }
      if (body.dependencyWorkflow)
        args.push('--dependency-workflow=' + body.dependencyWorkflow);
      return run(args);
    }
    return badRequest('不支持该项目操作');
  }
  return {
    list: () => run(['status', '--summary']),
    listRepositories: () => run(['repositories']),
    execute,
    dispose: () => Promise.all([commands.dispose(), write.dispose()]),
  };
}
