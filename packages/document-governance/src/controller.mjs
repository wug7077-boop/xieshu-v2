import { projectCommands, badRequest, validateRepository } from '@xieshu-v2/project-console';

export function documentGovernance(config) {
  const { run, dispose } = projectCommands(config);
  const planPattern = /^[a-f0-9]{64}$/;
  return {
    list: () => run(['status']),
    inspect: repo => run(['governance', validateRepository(repo)]),
    progress(repository, planId) {
      const repo = validateRepository(repository);
      if (planId !== null && !planPattern.test(planId)) badRequest('治理计划 ID 无效');
      return run(['governance-progress', repo, ...(planId ? [planId] : [])]);
    },
    dispatch(body) {
      const repo = validateRepository(body?.repository);
      if (body.action !== 'governance-dispatch' || body.confirmed !== true ||
          typeof body.planId !== 'string' || !planPattern.test(body.planId) ||
          typeof body.baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(body.baseSha)) {
        badRequest('请先确认完整治理计划和基线 SHA');
      }
      return run(['governance-dispatch', repo, body.planId, body.baseSha]);
    },
    dispose,
  };
}
