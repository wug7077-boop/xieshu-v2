import { createHash } from 'node:crypto';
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
    await Promise.allSettled(active);
    await commands.dispose();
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

  const delivery = deliveryReadback(getRecords, badRequest);
  return {
    projects: () => run(() => invoke(['gate-diagnose', 'projects'])),
    trees: repo => run(() => trees(repo)),
    gitHooks: repo => run(() => invoke(['git-hooks', 'status', validateRepository(repo)])),
    changeGitHooks: body => run(() => changeGitHooks(body)),
    context: repo => run(() => invoke(['gate-context', validateRepository(repo)])),
    deliveries: repo => run(() => delivery.list(validateRepository(repo))),
    delivery: (repo, id, runId) => run(() => delivery.run(validateRepository(repo), id, runId)),
    dispose,
  };
}
