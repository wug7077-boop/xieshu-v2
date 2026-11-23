import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function run(program, args, cwd) {
  const { stdout } = await exec(program, args, { cwd, timeout: 45_000, maxBuffer: 2_000_000 });
  return stdout.trim();
}

export function api(repository, endpoint, ...args) {
  return run('gh', ['api', '--hostname', 'github.com', `repos/${repository}${endpoint ? "/" + endpoint : ""}`, ...args]).then(JSON.parse);
}

export async function openIssue(repository, issue, { verifyRepository = false } = {}) {
  const observed = await api(repository, 'issues/' + issue);
  const isOpen = observed?.number === issue && observed.state === 'open' && !observed.pull_request &&
    typeof observed.title === 'string' && observed.title.trim().length > 0;
  const url = `https://github.com/${repository}/issues/${issue}`;
  const sameRepository = !verifyRepository || observed?.html_url?.toLowerCase() === url.toLowerCase();
  if (!isOpen || !sameRepository) {
    throw Object.assign(new Error(!isOpen ? '关联目标不是 open issue' : '工单所属仓库与项目清单不符'),
      {conflictReason: 'binding-or-scope'});
  }
  return {title: observed.title, body: observed.body ?? null};
}

export async function openIssueTitle(repository, issue, options) {
  return (await openIssue(repository, issue, options)).title;
}
