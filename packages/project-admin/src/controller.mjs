import { projectCommands, badRequest, validateRepository } from '@xieshu-v2/project-console';

export function projectAdmin(config) {
  const { run, dispose } = projectCommands(config);
  function execute(body) {
    const repo = validateRepository(body?.repository);
    if (body.action === 'doctor') return run(['doctor', repo]);
    if (['apply', 'pause', 'verify'].includes(body.action)) {
      if (body.confirmed !== true) badRequest('请确认当前项目操作');
      if (body.action === 'pause') return run(['pause', repo]);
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
    dispose,
  };
}
