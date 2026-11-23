import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function projectAdmin(config) {
  const {repository, statePath, temporalAddress} = config ?? {};
  if (!repository) return undefined;
  if (!path.isAbsolute(repository) || statePath && !path.isAbsolute(statePath)) {
    throw new Error('项目管理需要可信的绝对路径');
  }
  async function run(args) {
    try {
      const {stdout} = await exec(process.execPath, [path.join(repository, 'bin/project.mjs'), ...args], {
        cwd: repository, timeout: 60_000, maxBuffer: 2 * 1024 * 1024,
        env: {...process.env, ...(statePath && {XIESHU_PROJECT_STATE: statePath}),
          ...(temporalAddress && {TEMPORAL_ADDRESS: temporalAddress})},
      });
      return JSON.parse(stdout);
    } catch (error) {
      // doctor exits nonzero for a failed check while retaining its structured evidence.
      if (args[0] === 'doctor' && error.stdout) {
        try { return JSON.parse(error.stdout); }
        catch { /* fall back to the message below */ }
      }
      const message = typeof error.stderr === 'string' && error.stderr.trim() || '项目管理暂不可用';
      throw Object.assign(new Error(message), {status: 422});
    }
  }
  function execute(body) {
    const repo = body?.repository;
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) throw Object.assign(new Error('请填写 owner/repo'), {status: 400});
    if (body.action === 'doctor') return run(['doctor', repo]);
    if (body.action === 'offboard') return run(['plan', 'offboard', repo]);
    if (body.action === 'onboard') {
      const draft = {repository: repo, baseBranch: body.baseBranch, workflow: body.workflow,
        job: body.job, allowedPaths: body.allowedPaths};
      const args = ['plan', 'onboard', '--draft=' + JSON.stringify(draft)];
      if (body.nodeVersion) args.push('--node-version=' + body.nodeVersion);
      if (body.controlRepository || body.controlBranch) {
        args.push('--control-repo=' + body.controlRepository, '--control-branch=' + body.controlBranch);
      }
      if (body.dependencyWorkflow) args.push('--dependency-workflow=' + body.dependencyWorkflow);
      return run(args);
    }
    throw Object.assign(new Error('项目工作台支持生成计划和刷新就绪状态'), {status: 400});
  }
  return {list: () => run(['status']), execute};
}
