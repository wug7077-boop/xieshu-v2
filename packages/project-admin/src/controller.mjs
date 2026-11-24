import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function projectAdmin(config) {
  const { repository, statePath, temporalAddress } = config ?? {};
  if (
    typeof repository !== 'string' ||
    !path.isAbsolute(repository) ||
    (statePath && !path.isAbsolute(statePath))
  ) {
    throw new Error('项目管理需要可信的绝对路径');
  }
  const active = new Set();
  let accepting = true;
  let worker;
  const env = () => ({
    ...process.env,
    ...(statePath && { XIESHU_PROJECT_STATE: statePath }),
    ...(temporalAddress && { TEMPORAL_ADDRESS: temporalAddress }),
  });

  function ensureWorker(status) {
    if (!status?.running || worker || !accepting) return status;
    const child = spawn(process.execPath,[path.join(repository,'bin/project.mjs'),'governance-worker'],
      {cwd:repository,env:env(),stdio:['ignore','ignore','inherit']});
    const done = new Promise(resolve=>child.once('close',()=>{
      if (worker?.child===child) worker = undefined;
      resolve();
    }));
    child.on('error',()=>{});
    worker = {child,done};
    return status;
  }

  async function invoke(args) {
    try {
      const { stdout } = await exec(
        process.execPath,
        [path.join(repository, 'bin/project.mjs'), ...args],
        {
          cwd: repository,
          timeout: 60_000,
          maxBuffer: 2 * 1024 * 1024,
          env: env(),
        },
      );
      return JSON.parse(stdout);
    } catch (error) {
      // doctor exits nonzero for a failed check while retaining its structured evidence.
      if (args[0] === 'doctor' && error.stdout) {
        try {
          return JSON.parse(error.stdout);
        } catch {
          /* fall back to the message below */
        }
      }
      const message =
        (typeof error.stderr === 'string' && error.stderr.trim()) ||
        '项目管理暂不可用';
      throw Object.assign(new Error(message), { status: 422 });
    }
  }
  function run(args) {
    if (!accepting)
      throw Object.assign(new Error('项目管理正在停止'), { status: 503 });
    const operation = invoke(args);
    active.add(operation);
    return operation.finally(() => active.delete(operation));
  }

  async function dispose() {
    accepting = false;
    await Promise.allSettled(active);
    if (worker) {
      const {child,done} = worker;
      child.kill('SIGTERM');
      await done;
    }
  }

  function badRequest(message) {
    throw Object.assign(new Error(message), { status: 400 });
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
        smokeFixture = await run(['precommit-smoke', 'init']);
      }
      if (!smokeFixture) {
        if (action === 'status') return null;
        badRequest('请先创建临时试验');
      }
      const command = action === 'init' ? 'status' : action;
      const status = await run(['precommit-smoke', command, smokeFixture.root]);
      return { target: smokeFixture.target, sibling: smokeFixture.sibling, status };
    } finally {
      smokeBusy = false;
    }
  }

  function precommitWorktree(repository, identity) {
    const repo = validateRepository(repository);
    if (identity === null) return run(['precommit-worktree', 'list', repo]);
    return run(['precommit-worktree', 'status', repo, validateWorktreeIdentity(identity)]);
  }

  function changePrecommitWorktree(body) {
    if (!body || Object.keys(body).length !== 4 || body.confirmed !== true ||
        !['enable', 'disable', 'uninstall'].includes(body.action)) {
      badRequest('请确认指定工作树的提交前检查操作');
    }
    return run(['precommit-worktree', body.action, validateRepository(body.repository),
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
  function execute(body) {
    const repo = validateRepository(body?.repository);
    if (body.action === 'governance-dispatch') {
      if (body.confirmed !== true || typeof body.planId !== 'string' || !/^[a-f0-9]{64}$/.test(body.planId) ||
          typeof body.baseSha !== 'string' || !/^[a-f0-9]{40}$/.test(body.baseSha)) {
        badRequest('请先确认完整治理计划和基线 SHA');
      }
      return run(['governance-dispatch',repo,body.planId,body.baseSha]).then(ensureWorker);
    }
    if (body.action === 'doctor') return run(['doctor', repo]);
    if (['apply', 'pause', 'verify'].includes(body.action)) {
      if (body.confirmed !== true) badRequest('请确认当前项目操作');
      if (body.action === 'pause') return run(['pause', repo]);
      if (body.action === 'apply') {
        if (
          typeof body.planId !== 'string' ||
          !/^[a-f0-9]{64}$/.test(body.planId)
        )
          badRequest('请确认完整计划 ID');
        return run(['apply', body.planId, '--repository', repo]);
      }
      if (
        !Number.isSafeInteger(body.pr) ||
        body.pr < 1 ||
        typeof body.sha !== 'string' ||
        !/^[a-f0-9]{40}$/.test(body.sha)
      ) {
        badRequest('请填写 PR 编号和完整候选 SHA');
      }
      const result = run(['verify', repo, String(body.pr), body.sha]);
      return result.then(({ profilePath, ...project }) => project);
    }
    if (body.action === 'offboard') return run(['plan', 'offboard', repo]);
    if (body.action === 'onboard') {
      const draft = {
        repository: repo,
        baseBranch: body.baseBranch,
        workflow: body.workflow,
        job: body.job,
        allowedPaths: body.allowedPaths,
      };
      const args = ['plan', 'onboard', '--draft=' + JSON.stringify(draft)];
      if (body.nodeVersion) args.push('--node-version=' + body.nodeVersion);
      if (body.controlRepository || body.controlBranch) {
        args.push(
          '--control-repo=' + body.controlRepository,
          '--control-branch=' + body.controlBranch,
        );
      }
      if (body.dependencyWorkflow)
        args.push('--dependency-workflow=' + body.dependencyWorkflow);
      return run(args);
    }
    return badRequest('不支持该项目操作');
  }
  return { list: () => run(['status']),
    governanceProgress(repository,planId) {
      const repo = validateRepository(repository);
      if (planId !== null && !/^[a-f0-9]{64}$/.test(planId)) badRequest('治理计划 ID 无效');
      return run(['governance-progress',repo,...(planId ? [planId] : [])]).then(ensureWorker);
    },
    governance: repository => run(['governance', validateRepository(repository)]), execute, precommitSmoke, precommitWorktree, changePrecommitWorktree, dispose };
}
