import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';

const pluginIdPattern = /^[a-z0-9][a-z0-9-]{1,63}$/;
const allowedKeys = new Set(['id', 'enabled', 'repository']);

export function flowPluginsController(config) {
  const { run, dispose } = projectCommands(config);

  function toggle(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      badRequest('流程插件请求格式错误');
    }
    if (Object.keys(body).some(key => !allowedKeys.has(key))) {
      badRequest('流程插件请求含未知字段');
    }
    if (typeof body.id !== 'string' || !pluginIdPattern.test(body.id)) {
      badRequest('流程插件 ID 不合法');
    }
    if (typeof body.enabled !== 'boolean') {
      badRequest('启停状态须为布尔值');
    }
    if (body.repository !== undefined && (typeof body.repository !== 'string' || !body.repository)) {
      badRequest('仓库须为 owner/repo');
    }
    return run([
      'flow-plugins', body.enabled ? 'enable' : 'disable', body.id,
      ...(body.repository === undefined ? [] : ['--repository', body.repository]),
    ]);
  }

  function investigation(action, body) {
    const fields = action === 'list' ? ['repository'] :
      action === 'review' ? ['repository', 'decisionId'] : ['repository', 'decisionId', 'revision'];
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) {
      badRequest('调查审批请求字段不完整或含未知字段');
    }
    const { repository, ...input } = body;
    validateRepository(repository);
    if (action !== 'list' && (typeof input.decisionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.decisionId))) {
      badRequest('调查决定 ID 不合法');
    }
    if (action === 'approve' && (typeof input.revision !== 'string' || !/^[a-f0-9]{64}$/.test(input.revision))) {
      badRequest('批准调查需要使用已回读的版本');
    }
    return run(['clarification-review', action, repository], input);
  }

  return {
    list: repository => run([
      'flow-plugins', 'list',
      ...(repository === undefined ? [] : ['--repository', repository]),
    ]),
    repositories: () => run(['repositories']),
    worktrees: () => run(['worktree-inventory']),
    toggle,
    investigation,
    dispose,
  };
}
