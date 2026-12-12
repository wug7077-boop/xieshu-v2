import { createHash } from 'node:crypto';
import { createDaemonCommand } from '@xieshu-v2/daemon-client';
import { badRequest, projectCommands, validateRepository } from '@xieshu-v2/project-console';
import { deliveryReadback } from './delivery-readback.mjs';

export function precommitWorkbench(config = {}, getRecords = () => undefined) {
  const {repository, statePath} = config;
  const commands = projectCommands(
    {repository, statePath},
    {
      timeout: 60_000,
      maxBuffer: 2 * 1024 * 1024,
      allowGitHub: false,
      allowOperatorCredential: false,
      closeStdin: true,
      structuredFailure: () => false,
      configError: '提交前检查需要可信的协枢仓库和项目登记路径',
      stoppingMessage: '提交前检查正在停止',
      errorMessage: '提交前检查暂不可用',
    },
  );

  const writeAllowlist = createDaemonCommand(config, 'projects/path-allowlist');
  const active = new Set();
  let accepting = true;
  const invoke = args => commands.run(args);

  function run(action) {
    if (!accepting) throw Object.assign(new Error('提交前检查正在停止'), {status: 503});
    let operation;
    try {
      operation = Promise.resolve(action());
    } catch (error) {
      return Promise.reject(error);
    }
    active.add(operation);
    return operation.finally(() => active.delete(operation));
  }

  async function dispose() {
    accepting = false;
    const allowlistDone = writeAllowlist.dispose();
    await Promise.allSettled(active);
    await Promise.all([commands.dispose(), allowlistDone]);
  }

  /** 工作树指纹与真实交付记录里的绑定同一算法：页面据此把原 Run 的绑定核对到本项目唯一的工作树。 */
  function trees(repo) {
    return invoke(['gate-diagnose', 'worktrees', validateRepository(repo)]).then(rows =>
      rows.map(row => ({...row, workspaceFingerprint: createHash('sha256').update(row.identity).digest('hex').slice(0, 12)})));
  }

  /** 请求体只接受显式列出的键：安装与卸载改源仓公共目录，须显式确认。 */
  function changeGitHooks(body) {
    if (!body || body.confirmed !== true || !['install', 'uninstall'].includes(body.action) ||
        Object.keys(body).some(key => !['repository', 'action', 'confirmed'].includes(key))) {
      badRequest('请确认所选项目的项目级 Git 钩子操作');
    }
    return invoke(['git-hooks', body.action, validateRepository(body.repository)]);
  }

  /** 名单与开关在同一次项目登记更新中保存，只影响之后登记的新普通工单。 */
  function setPathAllowlist(body, requestOrigin) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.confirmed !== true ||
        typeof body.enabled !== 'boolean' || typeof body.paths !== 'string' ||
        (body.operationKey !== undefined && typeof body.operationKey !== 'string') ||
        Object.keys(body).some(key => !['repository', 'enabled', 'paths', 'confirmed', 'operationKey'].includes(key))) {
      badRequest('请确认指定项目的路径白名单和开关');
    }
    const repository = validateRepository(body.repository);
    return writeAllowlist.run({repository, enabled: body.enabled, paths: body.paths,
      ...(body.operationKey !== undefined && {operationKey: body.operationKey}),
    }, requestOrigin);
  }

  const delivery = deliveryReadback(getRecords, badRequest);
  return {
    projects: () => run(() => invoke(['gate-diagnose', 'projects'])),
    trees: repo => run(() => trees(repo)),
    gitHooks: repo => run(() => invoke(['git-hooks', 'status', validateRepository(repo)])),
    changeGitHooks: body => run(() => changeGitHooks(body)),
    allowlist: setPathAllowlist,
    context: repo => run(() => invoke(['gate-context', validateRepository(repo)])),
    deliveries: repo => run(() => delivery.list(validateRepository(repo))),
    delivery: (repo, id, runId) => run(() => delivery.run(validateRepository(repo), id, runId)),
    dispose,
  };
}
