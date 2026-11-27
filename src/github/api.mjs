import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export async function run(program, args, cwd, { env } = {}) {
  const { stdout } = await exec(program, args, { cwd, ...(env && { env }), timeout: 45_000, maxBuffer: 2_000_000 });
  return stdout.trim();
}

export function api(repository, endpoint, ...args) {
  return run('gh', ['api', '--hostname', 'github.com', `repos/${repository}${endpoint ? "/" + endpoint : ""}`, ...args]).then(JSON.parse);
}

export async function observeIssue(repository, issue, {verifyRepository = false, includeClosed = false, request = api} = {}) {
  const observed = await request(repository, 'issues/' + issue);
  const isIssue = observed?.number === issue && (observed.state === 'open' || includeClosed && observed.state === 'closed') && !observed.pull_request &&
    typeof observed.title === 'string' && observed.title.trim().length > 0;
  const url = `https://github.com/${repository}/issues/${issue}`;
  const sameRepository = !verifyRepository || observed?.html_url?.toLowerCase() === url.toLowerCase();
  if (!isIssue || !sameRepository) {
    throw Object.assign(new Error(!isIssue ? (includeClosed ? '关联目标不是 Issue' : '关联目标不是 open issue') : '工单所属仓库与项目清单不符'),
      {conflictReason: 'binding-or-scope'});
  }
  return {title: observed.title, body: observed.body ?? null, state: observed.state};
}

export async function openIssue(repository, issue, options) {
  const {title, body} = await observeIssue(repository, issue, {...options, includeClosed: false});
  return {title, body};
}

export async function openIssueTitle(repository, issue, options) {
  return (await openIssue(repository, issue, options)).title;
}
