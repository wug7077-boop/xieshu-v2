import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';

const pluginIdPattern = /^[a-z0-9][a-z0-9-]{1,63}$/;
const mandatoryPluginIds = new Set(['delivery-verification']);
const allowedKeys = new Set(['id', 'enabled', 'repository', 'model']);

export function flowPluginsController(config) {
  const { run, dispose } = projectCommands(config);

  function update(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      badRequest('流程插件请求格式错误');
    }
    if (Object.keys(body).some(key => !allowedKeys.has(key))) {
      badRequest('流程插件请求含未知字段');
    }
    if (typeof body.id !== 'string' || !pluginIdPattern.test(body.id)) {
      badRequest('流程插件 ID 不合法');
    }
    if (Object.hasOwn(body, 'model')) {
      if (body.id !== 'issue-review' || Object.hasOwn(body, 'enabled') || typeof body.model !== 'string') {
        badRequest('模型设置仅适用于候选独立审查，请单独提交模型 ID');
      }
      const repository = validateRepository(body.repository);
      return run(['flow-plugins', 'configure', body.id, '--repository', repository, '--model=' + body.model]);
    }
    if (typeof body.enabled !== 'boolean') {
      badRequest('启停状态须为布尔值');
    }
    if (mandatoryPluginIds.has(body.id) && !body.enabled) {
      badRequest('交付验证始终启用，不能停用');
    }
    if (body.repository !== undefined && (typeof body.repository !== 'string' || !body.repository)) {
      badRequest('仓库须为 owner/repo');
    }
    return run([
      'flow-plugins', body.enabled ? 'enable' : 'disable', body.id,
      ...(body.repository === undefined ? [] : ['--repository', body.repository]),
    ]);
  }

  // 「调查详情」只回读清单和单份预览；批准由任务对话页提交给沟通控制端。
  function investigation(action, body) {
    const fields = action === 'list' ? ['repository'] : ['repository', 'decisionId'];
    if (!body || typeof body !== 'object' || Array.isArray(body) ||
        Object.keys(body).length !== fields.length || fields.some(field => !Object.hasOwn(body, field))) {
      badRequest('调查详情请求字段不完整或含未知字段');
    }
    const { repository, ...input } = body;
    validateRepository(repository);
    if (action !== 'list' && (typeof input.decisionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.decisionId))) {
      badRequest('调查决定 ID 不合法');
    }
    return run(['clarification-review', action, repository], input);
  }

  return {
    list: repository => run([
      'flow-plugins', 'list',
      ...(repository === undefined ? [] : ['--repository', repository]),
    ]),
    reviewModels: repository => run(['flow-plugins', 'models', 'issue-review', '--repository', validateRepository(repository)]),
    repositories: () => run(['repositories']),
    worktrees: () => run(['worktree-inventory']),
    update,
    investigation,
    dispose,
  };
}
