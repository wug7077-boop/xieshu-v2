import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { createDaemonCommand } from '@xieshu-v2/daemon-client';
import { deliveryReadback } from './delivery-readback.mjs';

const exec = promisify(execFile);

export function precommitWorkbench(config = {}, getRecords = () => undefined) {
  const {repository, statePath} = config;
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      (statePath !== undefined && (typeof statePath !== 'string' || !path.isAbsolute(statePath)))) {
    throw new Error('提交前检查需要可信的协枢仓库和项目登记路径');
  }

  const writeAllowlist = createDaemonCommand(config, 'projects/path-allowlist');
  const active = new Set();
  let accepting = true;
  async function invoke(args) {
    try {
      const pending = exec(process.execPath, [path.join(repository, 'bin/project.mjs'), ...args], {
        cwd: repository, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
        env: {...process.env, ...(statePath && {XIESHU_PROJECT_STATE: statePath})},
      });
      pending.child.stdin.end();
      const {stdout} = await pending;
      return JSON.parse(stdout);
    } catch (error) {
      throw Object.assign(new Error(error.stderr?.trim() || '提交前检查暂不可用'), {status: 422});
    }
  }

  function run(action) {
    if (!accepting) throw Object.assign(new Error('提交前检查正在停止'), {status: 503});
    const operation = Promise.resolve().then(action);
    active.add(operation);
    return operation.finally(() => active.delete(operation));
  }

  async function dispose() {
    accepting = false;
    await Promise.all([Promise.allSettled(active), writeAllowlist.dispose()]);
  }

  function badRequest(message) {
    throw Object.assign(new Error(message), {status: 400});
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

  function validateRepository(repo) {
    if (
      typeof repo !== 'string' ||
      !/^[a-z0-9][a-z0-9-]{0,37}\/[a-z0-9._-]{1,100}$/i.test(repo)
    ) {
      badRequest('请填写 owner/repo');
    }
    return repo;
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
