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

// previewIssue performs up to 2 serial GitHub API reads (issue + pinned design doc),
// each with withReadOnlyRetry (maxElapsedMs 60s + max retry delay 1.5s + 45s per gh call = 106.5s).
// 240s covers the full 213s worst-case live preview budget plus local commit headroom (< Node 300s requestTimeout).
const ISSUE_APPROVAL_TIMEOUT_MS = 240_000;

export function projectAdmin(config) {
  const commands = projectCommands(config);
  const { run } = commands;
  const write = createDaemonCommand(config, 'projects/pause');
  const approve = createDaemonCommand(config, 'projects/issue-approval', { timeout: ISSUE_APPROVAL_TIMEOUT_MS });
  function execute(body, requestOrigin) {
    const injection = injectionActions.get(body?.action);
    if (injection) return run(injectionArgs(injection, body));
    const repo = validateRepository(body?.repository);
    if (issueReadActions.has(body.action)) {
      if (Object.keys(body).some(key => !['action', 'repository', 'issue'].includes(key))) {
        badRequest('工单只读查询只接受仓库和工单编号');
      }
      if (!Number.isSafeInteger(body.issue) || body.issue < 1) {
        badRequest('请填写正整数工单编号');
      }
      return run([body.action, repo, String(body.issue)]);
    }
    if (body.action === 'issue-approve') {
      if (Object.keys(body).some(key => !['action', 'confirmed', 'repository', 'issue', 'revision', 'decisionId', 'operationKey'].includes(key))) {
        badRequest('工单定稿批准包含不支持的参数');
      }
      if (body.confirmed !== true) badRequest('请确认批准当前工单定稿');
      if (!Number.isSafeInteger(body.issue) || body.issue < 1) {
        badRequest('请填写正整数工单编号');
      }
      if (typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)) {
        badRequest('请先预览并核对完整工单版本');
      }
      if (typeof body.decisionId !== 'string' || !body.decisionId.trim()) {
        badRequest('请提供非空决定 ID');
      }
      return approve.run({
        repository: repo,
        issue: body.issue,
        revision: body.revision,
        decisionId: body.decisionId.trim(),
        operationKey: body.operationKey,
      }, requestOrigin);
    }
    if (body.action === 'stop-guard') {
      if (Object.keys(body).some(key => !['action', 'repository', 'identity'].includes(key)))
        badRequest('交卷自检只接受项目与工作树');
      if (body.identity === undefined) return run(['gate-diagnose', 'worktrees', repo]);
      if (typeof body.identity !== 'string' || !/^wt2:[a-zA-Z0-9_:-]{1,200}$/.test(body.identity))
        badRequest('请选择本地 Orca 工作树');
      return run(['gate-diagnose', 'health', repo, body.identity, 'agent-stop-guard']);
    }
    if (body.action === 'doctor') return run(['doctor', repo]);
    if (['apply', 'pause', 'verify'].includes(body.action)) {
      if (body.confirmed !== true) badRequest('请确认当前项目操作');
      if (body.action === 'pause') return write.run({ repository: repo, operationKey: body.operationKey }, requestOrigin);
      if (body.action === 'apply') {
        if (
          typeof body.planId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(body.planId)
        )
          badRequest('请确认完整计划 ID');
        return run(['apply', body.planId, '--repository', repo]);
      }
      if (
        !Number.isSafeInteger(body.pr) ||
        body.pr < 1 ||
        typeof body.sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(body.sha)
      ) {
        badRequest('请填写 PR 编号和完整候选 SHA');
      }
      const result = run(['verify', repo, String(body.pr), body.sha]);
      return result.then(({ profilePath, ...project }) => project);
    }
    if (body.action === 'offboard') return run(['plan', 'offboard', repo]);
    if (body.action === 'onboard') {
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
    list: () => run(['status']),
    listRepositories: () => run(['repositories']),
    execute,
    dispose: () => Promise.all([commands.dispose(), write.dispose(), approve.dispose()]),
  };
}
