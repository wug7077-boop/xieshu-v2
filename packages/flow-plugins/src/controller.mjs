import { badRequest, projectCommands } from '@xieshu-v2/project-console';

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

  return {
    list: repository => run([
      'flow-plugins', 'list',
      ...(repository === undefined ? [] : ['--repository', repository]),
    ]),
    repositories: () => run(['repositories']),
    toggle,
    dispose,
  };
}
