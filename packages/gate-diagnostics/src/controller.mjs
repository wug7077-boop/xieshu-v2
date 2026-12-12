import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';

const identityPattern = /^wt2:[a-zA-Z0-9_:-]{1,200}$/;
const gateIdPattern = /^[a-z0-9][a-z0-9-]{1,63}$/;

export function gateController({repository, statePath, temporalAddress} = {}) {
  const commands = projectCommands(
    {repository, statePath, temporalAddress},
    {
      timeout: 120_000,
      maxBuffer: 8 * 1024 * 1024,
      allowGitHub: false,
      allowOperatorCredential: false,
      wrapError: false,
      structuredFailure: () => false,
      configError: '门禁诊断需要可信的协枢控制树和登记路径',
      stoppingMessage: '门禁诊断正在停止',
    },
  );
  const invoke = args => commands.run(['gate-diagnose', ...args]);

  return {
    catalog: () => invoke(['catalog']),
    projects: () => invoke(['projects']),
    worktrees: repo => invoke(['worktrees', validateRepository(repo)]),
    health: (repo, identity) => {
      validateRepository(repo);
      if (typeof identity !== 'string' || !identityPattern.test(identity)) badRequest('请选择本地 Orca 工作树');
      return invoke(['health', repo, identity]);
    },
    smoke: id => {
      if (id !== undefined && (typeof id !== 'string' || !gateIdPattern.test(id))) badRequest('门禁 ID 不合法');
      return invoke(id ? ['smoke', id] : ['smoke']);
    },
    dispose: commands.dispose,
  };
}
