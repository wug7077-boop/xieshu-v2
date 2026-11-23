import { api } from './api.mjs';

/** Resolve the matching PR run and its latest attempt's required job. */
export async function readCandidateCheck({repository, branch, base, workflow, jobName, pr, sha}, result, request = api) {
  const query = new URLSearchParams({ event: 'pull_request', head_sha: sha, branch: branch, per_page: '100' });
  const { workflow_runs: runs } = await request(repository, `actions/workflows/${workflow}/runs?${query}`);
  const eligible = runs.filter(run => run.head_sha === sha && run.head_repository?.full_name === repository &&
    run.head_branch === branch && run.event === 'pull_request' &&
    run.pull_requests?.some(item => item.number === pr && item.base.ref === base));
  const latest = eligible.sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt)[0];
  if (!latest) return { ...result, status: 'pending' };
  result.checkUrl = latest.html_url;
  if (latest.status !== 'completed') return { ...result, status: 'pending' };
  if (!['success', 'failure', 'timed_out'].includes(latest.conclusion)) return { ...result, status: 'stale' };
  if (latest.conclusion !== 'success') return {
    ...result, status: 'failed', summary: `GitHub Actions ${latest.name} · attempt ${latest.run_attempt} · ${latest.conclusion}。查看所附 run 的失败步骤，修复后在同一分支提交并回报新候选。`,
  };
  const job = await requiredJob(repository, latest, jobName, sha, request);
  return { ...result, status: job?.conclusion === 'success' ? 'passed' : 'failed' };
}

export async function requiredJob(repository, run, jobName, sha, request = api) {
  const jobs = await request(repository, `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`);
  const matches = Array.isArray(jobs.jobs) ? jobs.jobs.filter(item => item.name === jobName) : [];
  return matches.length === 1 && matches[0].head_sha === sha ? matches[0] : null;
}
