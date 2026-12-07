import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';

export function investigationsController(config) {
  const { run, dispose } = projectCommands(config);

  async function channel() {
    const { plugins } = await run(['flow-plugins', 'list']);
    const control = plugins.find(plugin => plugin.id === 'workbench-control');
    return { channel: control?.enabled === false ? 'main-agent' : 'workbench' };
  }

  function investigation(action, body) {
    const fields = action === 'list' ? ['repository'] : ['repository', 'decisionId'];
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) {
      badRequest('调查详情请求字段不完整或含未知字段');
    }
    const { repository, ...input } = body;
    validateRepository(repository);
    if (action === 'review' && (typeof input.decisionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.decisionId))) {
      badRequest('调查决定 ID 不合法');
    }
    return run(['clarification-review', action, repository], input);
  }

  return { channel, repositories: () => run(['repositories']), investigation, dispose };
}
