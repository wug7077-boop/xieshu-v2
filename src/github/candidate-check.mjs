import { api } from './api.mjs';

const hex = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);

function isRemoteCommitMissing(error) {
  if (error?.status === 404) return true;
  const text = `${error?.stderr ?? ''} ${error?.message ?? ''}`;
  return /\bHTTP\s+404\b/i.test(text) || (/\bHTTP\s+422\b/i.test(text) && /No commit found for SHA/i.test(text));
}

function verificationFromArtifacts(artifacts, run, sha) {
  const prefix = `delivery-verification-${run.id}-${run.run_attempt}-${sha}-`;
  const matches = artifacts.filter(item => item.name?.startsWith(prefix) && item.expired !== true);
  if (matches.length !== 1) return null;
  const parts = matches[0].name.split('-');
  if (parts.length !== 7 || parts[0] !== 'delivery' || parts[1] !== 'verification' ||
      parts[2] !== String(run.id) || parts[3] !== String(run.run_attempt) || parts[4] !== sha ||
      ![parts[5], parts[6]].every(value => /^[a-f0-9]{40}$/.test(value))) return null;
  return {baseSha: parts[5], testedSha: parts[6]};
}

async function associatedPull(repository, run, pr, sha, request) {
  if (run.pull_requests?.length) {
    const listed = run.pull_requests.find(item => item.number === pr);
    return listed && (!listed.head?.sha || listed.head.sha === sha) ? listed : null;
  }
  const pulls = await request(repository, `commits/${sha}/pulls`);
  const matches = Array.isArray(pulls) ? pulls.filter(item => item.number === pr && item.head?.sha === sha) : [];
  return matches.length === 1 ? matches[0] : null;
}

async function runArtifacts(repository, runId, request) {
  const endpoint = `actions/runs/${runId}/artifacts`;
  const first = await request(repository, endpoint);
  const artifacts = [...(first.artifacts ?? [])];
  for (let page = 2; artifacts.length < first.total_count; page++) {
    const next = await request(repository, `${endpoint}?page=${page}`);
    if (!next.artifacts?.length) break;
    artifacts.push(...next.artifacts);
  }
  return artifacts;
}

export async function readCandidateCheck({repository, branch, base, workflow, jobName, pr, sha}, result, request = api,
  {requireVerification = false, runId, expectedAttempt, requireLatestRun = false, frozenBaseSha} = {}) {
  const query = new URLSearchParams({ event: 'pull_request', head_sha: sha, branch, per_page: '100' });
  const {workflow_runs: runs} = await request(repository, `actions/workflows/${workflow}/runs?${query}`);
  if (!requireVerification) {
    const eligible = runs.filter(run => run.head_sha === sha && run.head_repository?.full_name === repository &&
      run.head_branch === branch && run.event === 'pull_request' &&
      run.pull_requests?.some(item => item.number === pr && item.base.ref === base));
    const latest = eligible.sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt)[0];
    if (!latest) return {...result, status: 'pending'};
    result.checkUrl = latest.html_url;
    if (latest.status !== 'completed') return {...result, status: 'pending'};
    if (!['success', 'failure', 'timed_out'].includes(latest.conclusion)) return {...result, status: 'stale'};
    if (latest.conclusion !== 'success') return {...result, status: 'failed',
      summary: `GitHub Actions ${latest.name} · attempt ${latest.run_attempt} · ${latest.conclusion}。查看所附 run 的失败步骤，修复后在同一分支提交并回报新候选。`};
    const job = await requiredJob(repository, latest, jobName, sha, request);
    return {...result, status: job?.conclusion === 'success' ? 'passed' : 'failed'};
  }
  const eligible = runs.filter(run => run.head_sha === sha && run.head_repository?.full_name === repository &&
    run.head_branch === branch && run.event === 'pull_request');
  eligible.sort((a, b) => b.id - a.id || b.run_attempt - a.run_attempt);
  const newest = eligible[0];
  if (runId !== undefined && requireLatestRun && newest?.id !== runId) return {...result, status: 'stale',
    summary: '候选已有更新的 CI 运行，需以最新验证重新确认。'};
  const latest = runId === undefined ? newest : eligible.find(run => run.id === runId);
  if (!latest) return {...result, status: 'pending'};
  result.checkUrl = latest.html_url;
  if (latest.status !== 'completed') return {...result, status: 'pending'};
  if (!['success', 'failure', 'timed_out'].includes(latest.conclusion)) return {...result, status: 'stale',
    summary: `GitHub Actions ${latest.name} · attempt ${latest.run_attempt} · ${latest.conclusion ?? latest.status}。请检查失败或取消原因后重新验证。`};
  if (latest.conclusion !== 'success') return {...result, status: 'failed',
    summary: `GitHub Actions ${latest.name} · attempt ${latest.run_attempt} · ${latest.conclusion}。查看所附 run 的失败步骤，修复后在同一分支提交并回报新候选。`};

  const pull = await associatedPull(repository, latest, pr, sha, request);
  const baseRepoUrl = pull?.base?.repo?.url;
  if (!pull || pull.head?.ref !== branch || pull.base?.ref !== base ||
      pull.base?.repo?.full_name !== undefined && pull.base.repo.full_name !== repository ||
      baseRepoUrl !== undefined && baseRepoUrl !== `https://api.github.com/repos/${repository}`) {
    return {...result, status: 'stale', summary: '无法证明 CI 运行对应当前 PR 与分支，请更新候选分支后重新验证。'};
  }
  const job = await requiredJob(repository, latest, jobName, sha, request);
  if (job?.conclusion !== 'success') return {...result, status: 'failed',
    summary: `必需检查 ${jobName} 缺失或未成功，请查看 CI 运行并修复后重新验证。`};
  if (expectedAttempt !== undefined && latest.run_attempt !== expectedAttempt) return {...result, status: 'stale',
    summary: '候选验证尝试已变化，请重新确认候选并发起新的合并前验证。'};
  const hydrated = await request(repository, `pulls/${pr}`);
  if (hydrated?.number !== pr || hydrated.head?.sha !== sha || hydrated.head?.ref !== branch ||
      hydrated.base?.ref !== base || hydrated.head?.repo?.full_name !== repository ||
      hydrated.base?.repo?.full_name !== repository) return {...result, status: 'stale',
    summary: 'PR 或源/目标分支已变化，请更新分支后重新验证。'};
  let expectedBaseSha = frozenBaseSha;
  if (expectedBaseSha === undefined) {
    const currentBase = await request(repository, `branches/${encodeURIComponent(base)}`);
    expectedBaseSha = currentBase?.commit?.sha;
    if (!hex(expectedBaseSha)) {
      return {...result, status: 'stale', summary: '无法确认目标分支当前提交，请更新分支后重新验证。'};
    }
  } else if (!hex(expectedBaseSha)) {
    return {...result, status: 'stale', summary: '无法确认冻结的验证基线，请更新分支后重新验证。'};
  }
  const artifacts = await runArtifacts(repository, latest.id, request);
  const receipt = verificationFromArtifacts(artifacts, latest, sha);
  if (!receipt || receipt.baseSha !== expectedBaseSha) {
    return {...result, status: 'stale',
      summary: '成功 CI 缺少与验证基线匹配的凭据，请更新候选分支后重新验证。'};
  }
  let tested;
  try {
    tested = await request(repository, `commits/${receipt.testedSha}`);
  } catch (error) {
    if (!isRemoteCommitMissing(error)) throw error;
    tested = null;
  }
  if (tested !== null) {
    if (tested?.sha !== receipt.testedSha || tested.parents?.length !== 2 ||
        tested.parents[0]?.sha !== receipt.baseSha || tested.parents[1]?.sha !== sha) {
      return {...result, status: 'stale', summary: 'CI 验证凭据与实际合并快照不匹配，请更新分支后重新验证。'};
    }
  } else {
    if (latest.run_attempt <= 1 || receipt.testedSha === receipt.baseSha || receipt.testedSha === sha) {
      return {...result, status: 'stale', summary: 'CI 验证凭据与实际合并快照不匹配，请更新分支后重新验证。'};
    }
    let baseCommit;
    let headCommit;
    try {
      [baseCommit, headCommit] = await Promise.all([
        request(repository, `commits/${receipt.baseSha}`),
        request(repository, `commits/${sha}`),
      ]);
    } catch (error) {
      if (!isRemoteCommitMissing(error)) throw error;
      return {...result, status: 'stale', summary: 'CI 验证凭据引用的目标或候选提交在远端不存在，请更新分支后重新验证。'};
    }
    if (baseCommit?.sha !== receipt.baseSha || headCommit?.sha !== sha) {
      return {...result, status: 'stale', summary: 'CI 验证凭据引用的目标或候选提交与远端不符，请更新分支后重新验证。'};
    }
  }
  const verification = {repository, pr, runId: latest.id, attempt: latest.run_attempt, headSha: sha,
    headBranch: branch, baseBranch: base, workflow, jobName, baseSha: receipt.baseSha,
    testedSha: receipt.testedSha, workflowId: latest.workflow_id};
  return {...result, status: 'passed', verification};
}

export async function requiredJob(repository, run, jobName, sha, request = api) {
  const endpoint = `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`;
  const first = await request(repository, endpoint);
  const items = Array.isArray(first?.jobs) ? [...first.jobs] : [];
  for (let page = 2; items.length < (first?.total_count ?? 0); page++) {
    const next = await request(repository, `${endpoint}?page=${page}`);
    if (!Array.isArray(next?.jobs) || !next.jobs.length) break;
    items.push(...next.jobs);
  }
  const matches = items.filter(item => item.name === jobName);
  return matches.length === 1 && matches[0].head_sha === sha ? matches[0] : null;
}
