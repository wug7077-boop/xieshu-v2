import { projectCommands, badRequest, validateRepository } from '@xieshu-v2/project-console';

export function documentGovernance(config) {
  const { run, dispose } = projectCommands(config);
  const planPattern = /^[a-f0-9]{64}$/;
  return {
    list: () => run(['status']),
    inspect: repo => run(['governance', validateRepository(repo)]),
    progress(repository, planId) {
      validateRepository(repository);
      if (planId !== null && !planPattern.test(planId)) badRequest('治理计划 ID 无效');
      return Promise.resolve(null);
    },
    dispatch(body) {
      validateRepository(body?.repository);
      if (body.action !== 'governance-dispatch' || body.confirmed !== true ||
          typeof body.planId !== 'string' || !planPattern.test(body.planId) ||
          typeof body.baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(body.baseSha)) {
        badRequest('请先确认完整治理计划和基线 SHA');
      }
      throw Object.assign(new Error('文档治理后台 Temporal 派发已按 ADR-0004 退场，请使用本地文档巡检与治理脚本'), { status: 410 });
    },
    dispose,
  };
}
