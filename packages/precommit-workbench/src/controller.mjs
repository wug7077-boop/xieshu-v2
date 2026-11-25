import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { deliveryReadback } from './delivery-readback.mjs';

const exec = promisify(execFile);

export function precommitWorkbench({repository, statePath} = {}, getRecords = () => undefined) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      (statePath !== undefined && (typeof statePath !== 'string' || !path.isAbsolute(statePath)))) {
    throw new Error('提交前检查需要可信的协枢仓库和项目登记路径');
  }

  const active = new Set();
  let accepting = true;
  async function invoke(args) {
    try {
      const {stdout} = await exec(process.execPath, [path.join(repository, 'bin/project.mjs'), ...args], {
        cwd: repository, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
        env: {...process.env, ...(statePath && {XIESHU_PROJECT_STATE: statePath})},
      });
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
    await Promise.allSettled(active);
  }

  function badRequest(message) {
    throw Object.assign(new Error(message), {status: 400});
  }
  let smokeFixture;
  let smokeBusy = false;
  async function precommitSmoke(body) {
    const action = body === undefined ? 'status' : body?.action;
    if (body !== undefined && (!['init', 'enable', 'disable', 'uninstall'].includes(action) ||
        Object.keys(body).length !== 1)) {
      badRequest('提交前检查试验仅接受操作名称');
    }
    if (smokeBusy) {
      throw Object.assign(new Error('提交前检查试验正在执行操作'), { status: 503 });
    }
    smokeBusy = true;
    try {
      if (action === 'init' && !smokeFixture) {
        smokeFixture = await invoke(['precommit-smoke', 'init']);
      }
      if (!smokeFixture) {
        if (action === 'status') return null;
        badRequest('请先创建临时试验');
      }
      const command = action === 'init' ? 'status' : action;
      const status = await invoke(['precommit-smoke', command, smokeFixture.root]);
      return { target: smokeFixture.target, sibling: smokeFixture.sibling, status };
    } finally {
      smokeBusy = false;
    }
  }

  function precommitWorktree(repository, identity) {
    const repo = validateRepository(repository);
    if (identity === null) return invoke(['precommit-worktree', 'list', repo]);
    return invoke(['precommit-worktree', 'status', repo, validateWorktreeIdentity(identity)]);
  }

  function changePrecommitWorktree(body) {
    if (!body || Object.keys(body).length !== 4 || body.confirmed !== true ||
        !['enable', 'disable', 'uninstall'].includes(body.action)) {
      badRequest('请确认指定工作树的提交前检查操作');
    }
    return invoke(['precommit-worktree', body.action, validateRepository(body.repository),
      validateWorktreeIdentity(body.identity)]);
  }

  function validateWorktreeIdentity(identity) {
    if (typeof identity !== 'string' || !/^wt2:[a-zA-Z0-9_:-]{1,200}$/.test(identity)) {
      badRequest('请选择本地 Orca 工作树');
    }
    return identity;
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
    projects: () => run(() => invoke(['precommit-worktree', 'projects'])),
    smoke: body => run(() => precommitSmoke(body)),
    worktree: (repo, identity) => run(() => precommitWorktree(repo, identity)),
    change: body => run(() => changePrecommitWorktree(body)),
    context: repo => run(() => invoke(['gate-context', validateRepository(repo)])),
    deliveries: repo => run(() => delivery.list(validateRepository(repo))),
    delivery: (repo, id, runId) => run(() => delivery.run(validateRepository(repo), id, runId)),
    dispose,
  };
}
