import { createDaemonCommand } from '@xieshu-v2/daemon-client';
import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';

const pluginIdPattern = /^[a-z0-9][a-z0-9-]{1,63}$/;
const mandatoryPluginIds = new Set(['delivery-verification']);
const allowedKeys = new Set(['id', 'enabled', 'repository', 'model', 'agent', 'operationKey']);

function reviewAgent(value) {
  if (!['claude', 'codex', 'antigravity'].includes(value)) badRequest('审查 Agent 须为 claude、codex 或 antigravity');
  return value;
}

export function flowPluginsController(config) {
  const commands = projectCommands(config);
  const { run } = commands;
  const write = createDaemonCommand(config, 'flow-plugins/state');
  const configure = createDaemonCommand(config, 'flow-plugins/configure');

  function update(body, requestOrigin) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      badRequest('流程插件请求格式错误');
    }
    if (Object.keys(body).some(key => !allowedKeys.has(key))) {
      badRequest('流程插件请求含未知字段');
    }
    if (typeof body.id !== 'string' || !pluginIdPattern.test(body.id)) {
      badRequest('流程插件 ID 不合法');
    }
    if (Object.hasOwn(body, 'model') || Object.hasOwn(body, 'agent')) {
      if (body.id !== 'issue-review' || Object.hasOwn(body, 'enabled') ||
          (Object.hasOwn(body, 'model') && typeof body.model !== 'string')) {
        badRequest('审查设置仅适用于候选独立审查');
      }
      const repository = validateRepository(body.repository);
      return configure.run({ id: body.id, repository,
        ...(Object.hasOwn(body, 'agent') && { agent: reviewAgent(body.agent) }),
        ...(Object.hasOwn(body, 'model') && { model: body.model }),
        ...(body.operationKey !== undefined && { operationKey: body.operationKey }),
      }, requestOrigin);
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
    return write.run(body, requestOrigin);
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
    reviewModels: (repository, agent = 'claude') => run(['flow-plugins', 'models', 'issue-review', '--repository', validateRepository(repository), '--agent', reviewAgent(agent)]),
    repositories: () => run(['repositories']),
    worktrees: () => run(['worktree-inventory']),
    update,
    investigation,
    dispose: () => Promise.all([commands.dispose(), write.dispose(), configure.dispose()]),
  };
}
