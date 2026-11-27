import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { deliveryReadback } from './delivery-readback.mjs';

const exec = promisify(execFile);
const localRules = ['staged-diff', 'block-direct-push'];

export function precommitWorkbench({repository, statePath} = {}, getRecords = () => undefined) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      (statePath !== undefined && (typeof statePath !== 'string' || !path.isAbsolute(statePath)))) {
    throw new Error('提交前检查需要可信的协枢仓库和项目登记路径');
  }

  const active = new Set();
  let accepting = true;
  async function invoke(args, input) {
    try {
      const pending = exec(process.execPath, [path.join(repository, 'bin/project.mjs'), ...args], {
        cwd: repository, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
        env: {...process.env, ...(statePath && {XIESHU_PROJECT_STATE: statePath})},
      });
      // 白名单文本经标准输入传给可信控制端，不进入命令参数或临时文件。
      pending.child.stdin.end(input);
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
    if (identity === null) {
      // 与真实交付记录里的工作树指纹同一算法：页面据此把原 Run 的绑定核对到本项目唯一的工作树。
      return invoke(['precommit-worktree', 'list', repo]).then(rows =>
        rows.map(row => ({...row, workspaceFingerprint: createHash('sha256').update(row.identity).digest('hex').slice(0, 12)})));
    }
    return invoke(['precommit-worktree', 'status', repo, validateWorktreeIdentity(identity)]);
  }

  /** 请求体只接受显式列出的键：不带 rule 的旧请求沿用只切换 staged-diff，未知字段一律拒绝。 */
  function changePrecommitWorktree(body) {
    const keys = ['repository', 'identity', 'action', 'confirmed', 'rule'];
    if (!body || body.confirmed !== true || !['enable', 'disable', 'uninstall'].includes(body.action) ||
        Object.keys(body).some(key => !keys.includes(key)) ||
        (body.rule !== undefined && (!['enable', 'disable'].includes(body.action) || !localRules.includes(body.rule)))) {
      badRequest('请确认指定工作树的提交前检查操作');
    }
    return invoke(['precommit-worktree', body.action, validateRepository(body.repository),
      validateWorktreeIdentity(body.identity), ...(body.rule !== undefined ? [body.rule] : [])]);
  }

  function enableWorktreeConfig(body) {
    if (!body || body.confirmed !== true || Object.keys(body).some(key => !['repository', 'confirmed'].includes(key))) {
      badRequest('请确认开启源仓的工作树配置');
    }
    return invoke(['worktree-config', validateRepository(body.repository), 'on']);
  }

  function validateWorktreeIdentity(identity) {
    if (typeof identity !== 'string' || !/^wt2:[a-zA-Z0-9_:-]{1,200}$/.test(identity)) {
      badRequest('请选择本地 Orca 工作树');
    }
    return identity;
  }

  /** 名单与开关在同一次项目登记更新中保存，只影响之后登记的新普通工单。 */
  function setPathAllowlist(body) {
    if (!body || Object.keys(body).length !== 4 || body.confirmed !== true || typeof body.enabled !== 'boolean' ||
        typeof body.paths !== 'string') {
      badRequest('请确认指定项目的路径白名单和开关');
    }
    return invoke(['path-allowlist', validateRepository(body.repository), body.enabled ? 'on' : 'off', '-'], body.paths);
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
    stopGuard: (repo, identity) => run(() => invoke(['gate-diagnose', 'health',
      validateRepository(repo), validateWorktreeIdentity(identity), 'agent-stop-guard'])),
    worktreeConfig: repo => run(() => invoke(['worktree-config', validateRepository(repo)])),
    enableWorktreeConfig: body => run(() => enableWorktreeConfig(body)),
    allowlist: body => run(() => setPathAllowlist(body)),
    context: repo => run(() => invoke(['gate-context', validateRepository(repo)])),
    deliveries: repo => run(() => delivery.list(validateRepository(repo))),
    delivery: (repo, id, runId) => run(() => delivery.run(validateRepository(repo), id, runId)),
    dispose,
  };
}
