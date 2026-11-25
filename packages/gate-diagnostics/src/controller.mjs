import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const repositoryPattern = /^[a-z0-9][a-z0-9-]{0,37}\/[a-z0-9._-]{1,100}$/i;
const identityPattern = /^wt2:[a-zA-Z0-9_:-]{1,200}$/;
const gateIdPattern = /^[a-z0-9][a-z0-9-]{1,63}$/;

function badRequest(message) {
  throw Object.assign(new Error(message), {status: 400});
}

export function gateController({repository, statePath, temporalAddress} = {}) {
  if (typeof repository !== 'string' || !path.isAbsolute(repository) ||
      (statePath && !path.isAbsolute(statePath))) {
    throw new Error('门禁诊断需要可信的协枢控制树和登记路径');
  }
  const active = new Set();
  let accepting = true;
  const env = () => ({...process.env, ...(statePath && {XIESHU_PROJECT_STATE: statePath}),
    ...(temporalAddress && {TEMPORAL_ADDRESS: temporalAddress})});

  function invoke(args) {
    if (!accepting) throw Object.assign(new Error('门禁诊断正在停止'), {status: 503});
    const operation = exec(process.execPath, [path.join(repository, 'bin/project.mjs'),
      'gate-diagnose', ...args], {cwd: repository, timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env: env()})
      .then(({stdout}) => JSON.parse(stdout));
    active.add(operation);
    return operation.finally(() => active.delete(operation));
  }

  function validateRepository(value) {
    if (typeof value !== 'string' || !repositoryPattern.test(value)) badRequest('请填写 owner/repo');
    return value;
  }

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
    async dispose() {
      accepting = false;
      await Promise.allSettled(active);
    },
  };
}
