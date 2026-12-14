import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises';
import {execFile as execFileCallback} from 'node:child_process';
import {promisify} from 'node:util';
import {readCandidateCheck, requiredJob} from '../src/github/candidate-check.mjs';
import {githubActivitiesFor} from '../src/github/activities.mjs';
import {parseProject, projectDigest} from '../src/domain/project.mjs';

const execFile = promisify(execFileCallback);

const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const tested = 'c'.repeat(40);

function candidateApi({runId = 71, runAttempt = 2, baseSha = base, listedPulls = true, parentHead = head,
  status = 'completed', conclusion = 'success', extraRun = false} = {}) {
  const run = {id: runId, workflow_id: 13, run_attempt: runAttempt, head_sha: head,
    head_repository: {full_name: 'acme/repo'}, head_branch: 'feature/x', event: 'pull_request',
    status, conclusion, html_url: `https://github.com/acme/repo/actions/runs/${runId}`,
    pull_requests: listedPulls ? [{number: 9, head: {sha: head, ref: 'feature/x'},
      base: {ref: 'main', repo: {id: 1, name: 'repo', url: 'https://api.github.com/repos/acme/repo'}}}] : []};
  return async (_repository, endpoint) => {
    if (endpoint.startsWith('actions/workflows/')) return {workflow_runs: extraRun ? [run,
      {...run, id: runId + 1, html_url: `https://github.com/acme/repo/actions/runs/${runId + 1}`}] : [run]};
    if (endpoint === `commits/${head}/pulls`) return [{number: 9, head: {sha: head, ref: 'feature/x'},
      base: {ref: 'main', repo: {url: 'https://api.github.com/repos/acme/repo'}}}];
    if (endpoint === `actions/runs/${runId}/attempts/${runAttempt}/jobs`) return {jobs: [{name: 'delivery-checks', head_sha: head, conclusion: 'success'}]};
    if (endpoint === 'pulls/9') return {number: 9, head: {sha: head, ref: 'feature/x', repo: {full_name: 'acme/repo'}},
      base: {sha: baseSha, ref: 'main', repo: {full_name: 'acme/repo'}}};
    if (endpoint === 'branches/main') return {commit: {sha: baseSha}};
    if (endpoint === `actions/runs/${runId}/artifacts`) return {artifacts: [{
      name: `delivery-verification-${runId}-${runAttempt}-${head}-${base}-${tested}`, expired: false,
    }]};
    if (endpoint === `commits/${tested}`) return {sha: tested, parents: [{sha: base}, {sha: parentHead}]};
    throw new Error(`Unexpected API request ${endpoint}`);
  };
}

const input = {repository: 'acme/repo', branch: 'feature/x', base: 'main', workflow: 'check.yml',
  jobName: 'delivery-checks', pr: 9, sha: head};

test('managed candidate inspection binds the receipt to current PR base and merge snapshot', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi(), {requireVerification: true});
  assert.equal(result.status, 'passed');
  assert.deepEqual(result.verification, {repository: 'acme/repo', pr: 9, runId: 71, attempt: 2,
    headSha: head, headBranch: 'feature/x', baseBranch: 'main', workflow: 'check.yml',
    jobName: 'delivery-checks', baseSha: base, testedSha: tested, workflowId: 13});
});

test('managed candidate inspection rejects an artifact based on an older target commit', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi({baseSha: 'd'.repeat(40)}), {requireVerification: true});
  assert.equal(result.status, 'stale');
  assert.equal(result.verification, undefined);
});

test('baseline recovery can prove its frozen base after the target branch advances', async () => {
  const currentBaseSha = 'd'.repeat(40);
  const previousRequest = candidateApi();
  const request = async (repository, endpoint) => {
    if (endpoint === 'pulls/9') return {number: 9,
      head: {sha: head, ref: 'feature/x', repo: {full_name: 'acme/repo'}},
      base: {sha: currentBaseSha, ref: 'main', repo: {full_name: 'acme/repo'}}};
    if (endpoint === 'branches/main') return {commit: {sha: currentBaseSha}};
    return previousRequest(repository, endpoint);
  };
  const result = await readCandidateCheck(input, {head}, request,
    {requireVerification: true, runId: 71, expectedAttempt: 2, frozenBaseSha: base});
  assert.equal(result.status, 'passed');
  assert.equal(result.verification.baseSha, base);
});

test('empty run pull request metadata uses the commit association fallback and still verifies the PR', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi({listedPulls: false}), {requireVerification: true});
  assert.equal(result.status, 'passed');
});

test('managed candidate inspection rejects a merge snapshot with different parents', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi({parentHead: 'd'.repeat(40)}), {requireVerification: true});
  assert.equal(result.status, 'stale');
});

test('the compatibility path can inspect existing successful CI without a verification artifact', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi(), {requireVerification: false});
  assert.equal(result.status, 'passed');
  assert.equal(result.verification, undefined);
});

test('rerun inspection rejects an attempt other than the single authorized next attempt', async () => {
  const request = candidateApi({runAttempt: 3});
  const result = await readCandidateCheck(input, {head}, request,
    {requireVerification: true, runId: 71, expectedAttempt: 2});
  assert.equal(result.status, 'stale');
});

test('rerun inspection rejects a newer run id than the approved baseline', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi({extraRun: true}),
    {requireVerification: true, runId: 71, expectedAttempt: 2, requireLatestRun: true});
  assert.equal(result.status, 'stale');
});

test('failed rerun remains failed instead of waiting forever for a receipt', async () => {
  const result = await readCandidateCheck(input, {head}, candidateApi({conclusion: 'failure'}),
    {requireVerification: true, runId: 71, expectedAttempt: 2});
  assert.equal(result.status, 'failed');
});

test('rerun accepts a local runner merge commit when hydrated base lags behind live branch tip', async () => {
  const stalePullBase = '1'.repeat(40);
  const liveBase = '2'.repeat(40);
  const localTested = '3'.repeat(40);
  for (const missingError of [
    Object.assign(new Error('missing'), {stderr: 'gh: Not Found (HTTP 404)'}),
    Object.assign(new Error('missing'), {stderr: `gh: No commit found for SHA: ${localTested} (HTTP 422)`}),
  ]) {
    const baseApi = candidateApi({runAttempt: 2});
    const request = async (repository, endpoint) => {
      if (endpoint === 'pulls/9') {
        return {number: 9, head: {sha: head, ref: 'feature/x', repo: {full_name: 'acme/repo'}},
          base: {sha: stalePullBase, ref: 'main', repo: {full_name: 'acme/repo'}}};
      }
      if (endpoint === 'branches/main') return {commit: {sha: liveBase}};
      if (endpoint === 'actions/runs/71/artifacts') {
        return {artifacts: [{name: `delivery-verification-71-2-${head}-${liveBase}-${localTested}`, expired: false}]};
      }
      if (endpoint === `commits/${localTested}`) throw missingError;
      if (endpoint === `commits/${liveBase}`) return {sha: liveBase, parents: [{sha: stalePullBase}]};
      if (endpoint === `commits/${head}`) return {sha: head, parents: [{sha: stalePullBase}]};
      return baseApi(repository, endpoint);
    };
    const result = await readCandidateCheck(input, {head}, request,
      {requireVerification: true, runId: 71, expectedAttempt: 2, requireLatestRun: true});
    assert.equal(result.status, 'passed');
    assert.equal(result.verification.baseSha, liveBase);
    assert.equal(result.verification.testedSha, localTested);
  }
});

test('rerun rejects stale receipt when receipt baseSha lags behind live branch even if it matches hydrated pull base', async () => {
  const stalePullBase = '1'.repeat(40);
  const liveBase = '2'.repeat(40);
  const localTested = '3'.repeat(40);
  const baseApi = candidateApi({runAttempt: 2});
  const request = async (repository, endpoint) => {
    if (endpoint === 'pulls/9') {
      return {number: 9, head: {sha: head, ref: 'feature/x', repo: {full_name: 'acme/repo'}},
        base: {sha: stalePullBase, ref: 'main', repo: {full_name: 'acme/repo'}}};
    }
    if (endpoint === 'branches/main') return {commit: {sha: liveBase}};
    if (endpoint === 'actions/runs/71/artifacts') {
      return {artifacts: [{name: `delivery-verification-71-2-${head}-${stalePullBase}-${localTested}`, expired: false}]};
    }
    return baseApi(repository, endpoint);
  };
  const result = await readCandidateCheck(input, {head}, request,
    {requireVerification: true, runId: 71, expectedAttempt: 2, requireLatestRun: true});
  assert.equal(result.status, 'stale');
  assert.equal(result.verification, undefined);
});

test('attempt 1 still rejects a remote-missing testedSha and attempt > 1 still checks remote parents or missing endpoints', async () => {
  const notFound = () => Object.assign(new Error('missing'), {stderr: 'gh: Not Found (HTTP 404)'});
  const liveBase = '2'.repeat(40);
  const localTested = '3'.repeat(40);

  // attempt === 1 with 404 on commits/<testedSha> must be rejected as stale.
  const attempt1Api = candidateApi({runAttempt: 1});
  const attempt1Result = await readCandidateCheck(input, {head}, async (repository, endpoint) => {
    if (endpoint === `commits/${tested}`) throw notFound();
    return attempt1Api(repository, endpoint);
  }, {requireVerification: true, runId: 71, expectedAttempt: 1});
  assert.equal(attempt1Result.status, 'stale');

  // attempt > 1 with remote-missing testedSha must still fail if commits/<baseSha> is missing remotely.
  const rerunApi = candidateApi({runAttempt: 2});
  const missingBaseResult = await readCandidateCheck(input, {head}, async (repository, endpoint) => {
    if (endpoint === 'branches/main') return {commit: {sha: liveBase}};
    if (endpoint === 'actions/runs/71/artifacts') {
      return {artifacts: [{name: `delivery-verification-71-2-${head}-${liveBase}-${localTested}`, expired: false}]};
    }
    if (endpoint === `commits/${localTested}` || endpoint === `commits/${liveBase}`) throw notFound();
    if (endpoint === `commits/${head}`) return {sha: head, parents: []};
    return rerunApi(repository, endpoint);
  }, {requireVerification: true, runId: 71, expectedAttempt: 2});
  assert.equal(missingBaseResult.status, 'stale');

  // attempt > 1 with a transient 500 error on commits/<testedSha> must throw, never pass.
  await assert.rejects(readCandidateCheck(input, {head}, async (repository, endpoint) => {
    if (endpoint === `commits/${tested}`) {
      throw Object.assign(new Error('server error'), {stderr: 'gh: Internal Server Error (HTTP 500)'});
    }
    return rerunApi(repository, endpoint);
  }, {requireVerification: true, runId: 71, expectedAttempt: 2}), /server error/);
});

test('the historical inspection path still accepts the old minimal pull_requests shape', async () => {
  const legacy = async (_repository, endpoint) => {
    if (endpoint.startsWith('actions/workflows/')) return {workflow_runs: [{id: 71, run_attempt: 2, head_sha: head,
      head_repository: {full_name: 'acme/repo'}, head_branch: 'feature/x', event: 'pull_request',
      status: 'completed', conclusion: 'success', pull_requests: [{number: 9, base: {ref: 'main'}}]}]};
    if (endpoint === 'actions/runs/71/attempts/2/jobs') return {jobs: [{name: 'delivery-checks', head_sha: head, conclusion: 'success'}]};
    throw new Error(`Unexpected legacy API request ${endpoint}`);
  };
  const result = await readCandidateCheck(input, {head}, legacy);
  assert.equal(result.status, 'passed');
});

test('requestVerificationRerun calls the real activity export and sends exactly one gh POST', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'verification-rerun-'));
  const original = {PATH: process.env.PATH, ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND};
  try {
    const repoDir = path.join(root, 'repo');
    const binDir = path.join(root, 'bin');
    await mkdir(repoDir);
    await mkdir(binDir);
    const git = async (...args) => (await execFile('git', args, {cwd: repoDir,
      env: {...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
        GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com'}})).stdout.trim();
    await git('init', '-q', '-b', 'main');
    await writeFile(path.join(repoDir, 'sum.mjs'), 'export const sum = (a, b) => a + b;\n');
    await git('add', 'sum.mjs');
    await git('commit', '-qm', 'base');
    const baseSha = await git('rev-parse', 'HEAD');
    await git('checkout', '-qb', 'pilot/rerun-test');
    await writeFile(path.join(repoDir, 'sum.mjs'), 'export const sum = (a, b) => a + b + 0;\n');
    await git('commit', '-qam', 'candidate');
    const candidateSha = await git('rev-parse', 'HEAD');
    await git('checkout', 'main');
    await writeFile(path.join(repoDir, 'sum.mjs'), 'export const sum = (a, b) => a + b + 1;\n');
    await git('commit', '-qam', 'target advanced');
    const currentBaseSha = await git('rev-parse', 'HEAD');
    await git('checkout', 'pilot/rerun-test');
    await git('remote', 'add', 'origin', 'https://github.com/wug7077-boop/xieshu-v2-pilot.git');

    const workflowId = 'rerun-test';
    const workspaceIdentity = 'wt2:fixture:rerun';
    const sessionId = '00000000-0000-4000-8000-000000000051';
    const project = parseProject({repository: 'wug7077-boop/xieshu-v2-pilot', baseBranch: 'main', workflow: 'pilot.yml',
      job: 'candidate-test', allowedPaths: ['sum.mjs', 'test/sum.test.mjs', 'test/sum-all.test.mjs', 'test/sumAll.test.mjs']});
    const approval = {repository: project.repository, pr: 17, sha: candidateSha, decisionId: 'rerun-test-approval'};
    const approvalFile = path.join(root, 'approval.json');
    await writeFile(approvalFile, JSON.stringify({action: 'merge', workflowId, ...approval, source: 'test'}));
    const callsFile = path.join(root, 'gh-posts.jsonl');
    const configFile = path.join(root, 'gh-config.json');
    const testedSha = 'c'.repeat(40);
    const runId = 123;
    const run = {id: runId, workflow_id: 15, run_attempt: 1, head_sha: candidateSha,
      head_repository: {full_name: project.repository}, head_branch: 'pilot/rerun-test', event: 'pull_request',
      status: 'completed', conclusion: 'success', html_url: 'https://github.com/example/run/123',
      pull_requests: [{number: 17, head: {sha: candidateSha, ref: 'pilot/rerun-test'},
        base: {sha: baseSha, ref: 'main', repo: {full_name: project.repository}}}]};
    await writeFile(configFile, JSON.stringify({repository: project.repository, pr: 17, candidateSha, baseSha, currentBaseSha,
      testedSha, run, callsFile}));
    await writeFile(path.join(binDir, 'gh'), `#!/usr/bin/env node\nconst fs=require('node:fs');\n`+
      `const c=JSON.parse(fs.readFileSync(${JSON.stringify(configFile)},'utf8'));\n`+
      `const a=process.argv.slice(2), endpoint=a.find(x=>x.startsWith('repos/')), method=a[a.indexOf('--method')+1]||'GET';\n`+
      `if(method==='POST'){fs.appendFileSync(c.callsFile,JSON.stringify({method,endpoint})+'\\n');process.exit(0);}\n`+
      `const data=endpoint===('repos/'+c.repository+'/actions/runs/'+c.run.id)?c.run:\n`+
      `endpoint===('repos/'+c.repository+'/pulls/'+c.pr)?{number:c.pr,state:'open',merged:false,head:{sha:c.candidateSha,ref:'pilot/rerun-test',repo:{full_name:c.repository}},base:{sha:c.pullBaseSha||c.currentBaseSha,ref:'main',repo:{full_name:c.repository}},body:'<!-- xieshu-v2-pilot rerun-test -->'}:\n`+
      `endpoint===('repos/'+c.repository+'/branches/main')?{commit:{sha:c.currentBaseSha}}:\n`+
      `endpoint.includes('/actions/workflows/pilot.yml/runs?')?{workflow_runs:[c.run]}:\n`+
      `endpoint.endsWith('/attempts/'+c.run.run_attempt+'/jobs')?{jobs:[{name:'candidate-test',head_sha:c.candidateSha,conclusion:c.jobConclusion||'success'}]}:\n`+
      `endpoint.endsWith('/artifacts')?{artifacts:[{name:'delivery-verification-'+c.run.id+'-'+c.run.run_attempt+'-'+c.candidateSha+'-'+(c.artifactBaseSha||c.baseSha)+'-'+(c.artifactTestedSha||c.testedSha),expired:false}]}:\n`+
      `endpoint.endsWith('/commits/'+c.testedSha)?(c.testedRemoteMissing?null:{sha:c.testedSha,parents:[{sha:c.artifactBaseSha||c.baseSha},{sha:c.candidateSha}]}):\n`+
      `endpoint.endsWith('/commits/'+c.currentBaseSha)?{sha:c.currentBaseSha,parents:[{sha:c.baseSha}]}:\n`+
      `endpoint.endsWith('/commits/'+c.candidateSha)?{sha:c.candidateSha,parents:[{sha:c.baseSha}]}:null;\n`+
      `if(data===null){process.stderr.write(c.testedRemoteMissing&&endpoint.endsWith('/commits/'+c.testedSha)?'gh: Not Found (HTTP 404)':'unexpected '+endpoint);process.exit(1)}process.stdout.write(JSON.stringify(data));\n`, {mode: 0o755});
    const orca = path.join(binDir, 'orca');
    await writeFile(orca, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ok:true,result:{worktree:{identity:{key:${JSON.stringify(workspaceIdentity)}},projectId:'github:${project.repository}',path:${JSON.stringify(repoDir)},branch:'refs/heads/pilot/rerun-test'}}}));\n`, {mode: 0o755});
    process.env.PATH = binDir + path.delimiter + original.PATH;
    process.env.ORCA_CLI_COMMAND = orca;
    const input = {repository: project.repository, baseBranch: 'main', branch: 'pilot/rerun-test',
      workflowId, workspaceIdentity, sessionId};
    const activity = githubActivitiesFor(async () => ({project, workflowId, workspaceIdentity, branch: input.branch,
      sessionId, candidateSha, worktreePath: repoDir, approvalFile}));
    const verification = {repository: project.repository, pr: 17, runId, attempt: 1, headSha: candidateSha,
      headBranch: input.branch, baseBranch: 'main', workflow: 'pilot.yml', jobName: 'candidate-test',
      baseSha, testedSha, workflowId: run.workflow_id};
    const result = await activity.requestVerificationRerun(input, approval, 17, candidateSha, verification);
    assert.deepEqual(result, {status: 'requested', runId, previousAttempt: 1, expectedAttempt: 2});
    const posts = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual(posts, [{method: 'POST', endpoint: `repos/${project.repository}/actions/runs/${runId}/rerun`}]);

    const rerunTestedSha = 'd'.repeat(40);
    const rerunConfig = JSON.parse(await readFile(configFile, 'utf8'));
    rerunConfig.run.run_attempt = 2;
    rerunConfig.pullBaseSha = baseSha;
    rerunConfig.artifactBaseSha = currentBaseSha;
    rerunConfig.artifactTestedSha = rerunTestedSha;
    rerunConfig.testedSha = rerunTestedSha;
    rerunConfig.testedRemoteMissing = true;
    await writeFile(configFile, JSON.stringify(rerunConfig));
    const rerun = await activity.inspectVerificationRerun(input, 17, candidateSha, verification);
    assert.equal(rerun.status, 'passed');
    assert.equal(rerun.verification.baseSha, currentBaseSha);
    assert.equal(rerun.verification.testedSha, rerunTestedSha);
    assert.deepEqual((await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)), posts);

    // If receipt still references the stale base after branch advanced, inspectVerificationRerun returns stale.
    await writeFile(configFile, JSON.stringify({...rerunConfig, artifactBaseSha: baseSha}));
    const staleRerun = await activity.inspectVerificationRerun(input, 17, candidateSha, verification);
    assert.equal(staleRerun.status, 'stale');

    // If rerun failed, inspectVerificationRerun returns failed.
    await writeFile(configFile, JSON.stringify({...rerunConfig, run: {...rerunConfig.run, conclusion: 'failure'}}));
    const failedRerun = await activity.inspectVerificationRerun(input, 17, candidateSha, verification);
    assert.equal(failedRerun.status, 'failed');

    // mergeCandidate also passes when pulls/17.base.sha lags behind branches/main and rerun testedSha is local-only (404),
    // and rejects if branches/main advances again right before the merge write.
    await writeFile(configFile, JSON.stringify(rerunConfig));
    const mergeInput = {...input, verifyForMerge: true, approval, verification};
    await assert.rejects(
      activity.mergeCandidate(mergeInput, 17, candidateSha, {
        beforeWrite: async () => {
          const advanced = 'e'.repeat(40);
          await writeFile(configFile, JSON.stringify({...rerunConfig, currentBaseSha: advanced}));
        },
      }),
      error => error?.type === 'MergeVerificationChangedBeforeWrite' && error?.details?.[0]?.status === 'stale',
    );
  } finally {
    if (original.PATH === undefined) delete process.env.PATH; else process.env.PATH = original.PATH;
    if (original.ORCA_CLI_COMMAND === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = original.ORCA_CLI_COMMAND;
    await rm(root, {recursive: true, force: true});
  }
});

test('requiredJob paginates past 30 jobs and enforces cross-page uniqueness and head_sha', async () => {
  const makeJob = (name, overrides = {}) => ({name, head_sha: head, conclusion: 'success', ...overrides});
  const makePagedApi = (pages, calls = []) => async (_repo, endpoint) => {
    calls.push(endpoint);
    if (endpoint.startsWith('actions/runs/71/attempts/2/jobs')) {
      const page = Number(new URL(endpoint, 'https://api.github.com/').searchParams.get('page') ?? 1);
      return pages[page - 1] ?? {total_count: 0, jobs: []};
    }
    throw new Error(`unexpected endpoint ${endpoint}`);
  };
  const run = {id: 71, run_attempt: 2};

  // Required job on page 2 (#31) is found.
  const calls1 = [];
  const page1 = Array.from({length: 30}, (_, i) => makeJob(`matrix-${i + 1}`));
  const target = makeJob('delivery-checks');
  const found = await requiredJob('acme/repo', run, 'delivery-checks', head, makePagedApi([
    {total_count: 31, jobs: page1},
    {total_count: 31, jobs: [target]},
  ], calls1));
  assert.deepEqual(found, target);
  assert.deepEqual(calls1, ['actions/runs/71/attempts/2/jobs', 'actions/runs/71/attempts/2/jobs?page=2']);

  // Duplicate required job split across page 1 and page 2 is rejected.
  const dup = await requiredJob('acme/repo', run, 'delivery-checks', head, makePagedApi([
    {total_count: 31, jobs: [target, ...page1.slice(0, 29)]},
    {total_count: 31, jobs: [makeJob('delivery-checks', {conclusion: 'failure'})]},
  ]));
  assert.equal(dup, null);

  // Inflated total_count with empty page 2 terminates safely.
  const calls3 = [];
  const stopped = await requiredJob('acme/repo', run, 'delivery-checks', head, makePagedApi([
    {total_count: 90, jobs: page1},
  ], calls3));
  assert.equal(stopped, null);
  assert.equal(calls3.length, 2);
});

test('readCandidateCheck rejects expired artifacts, paginates runArtifacts, and guards required job edge cases', async () => {
  const input = {repository: 'acme/repo', branch: 'feature/x', base: 'main', workflow: 'check.yml',
    jobName: 'delivery-checks', pr: 9, sha: head};
  const receiptName = baseSha => `delivery-verification-71-2-${head}-${baseSha}-${tested}`;
  const run = {id: 71, workflow_id: 13, run_attempt: 2, head_sha: head,
    head_repository: {full_name: 'acme/repo'}, head_branch: 'feature/x', event: 'pull_request',
    status: 'completed', conclusion: 'success', html_url: 'https://github.com/acme/repo/actions/runs/71',
    pull_requests: [{number: 9, head: {sha: head, ref: 'feature/x'},
      base: {ref: 'main', repo: {full_name: 'acme/repo', url: 'https://api.github.com/repos/acme/repo'}}}]};
  const makeApi = ({artifactPages, jobs = [{name: 'delivery-checks', head_sha: head, conclusion: 'success'}], calls = []}) =>
    async (_repo, endpoint) => {
      calls.push(endpoint);
      if (endpoint.startsWith('actions/workflows/')) return {workflow_runs: [run]};
      if (endpoint === 'actions/runs/71/attempts/2/jobs') return {total_count: jobs.length, jobs};
      if (endpoint === 'pulls/9') return {number: 9, head: {sha: head, ref: 'feature/x', repo: {full_name: 'acme/repo'}},
        base: {ref: 'main', repo: {full_name: 'acme/repo'}}};
      if (endpoint === 'branches/main') return {commit: {sha: base}};
      if (endpoint.startsWith('actions/runs/71/artifacts')) {
        const page = Number(new URL(endpoint, 'https://api.github.com/').searchParams.get('page') ?? 1);
        return artifactPages[page - 1] ?? {total_count: 0, artifacts: []};
      }
      if (endpoint === `commits/${tested}`) return {sha: tested, parents: [{sha: base}, {sha: head}]};
      throw new Error(`unexpected endpoint ${endpoint}`);
    };

  // Expired verification artifact must return stale.
  const expiredOnly = await readCandidateCheck(input, {head}, makeApi({
    artifactPages: [{total_count: 1, artifacts: [{name: receiptName(base), expired: true}]}],
  }), {requireVerification: true});
  assert.equal(expiredOnly.status, 'stale');
  assert.equal(expiredOnly.verification, undefined);

  // Artifact on page 2 (#31) succeeds and stops when page 2 is empty on inflated total_count.
  const pageCalls = [];
  const filler = Array.from({length: 30}, (_, i) => ({name: `build-${i}`, expired: false}));
  const pagedPass = await readCandidateCheck(input, {head}, makeApi({
    artifactPages: [
      {total_count: 31, artifacts: filler},
      {total_count: 31, artifacts: [{name: receiptName(base), expired: false}]},
    ],
    calls: pageCalls,
  }), {requireVerification: true});
  assert.equal(pagedPass.status, 'passed');
  assert.deepEqual(pageCalls.filter(e => e.includes('/artifacts')), ['actions/runs/71/artifacts', 'actions/runs/71/artifacts?page=2']);

  const emptyStopCalls = [];
  const emptyStop = await readCandidateCheck(input, {head}, makeApi({
    artifactPages: [{total_count: 90, artifacts: filler}],
    calls: emptyStopCalls,
  }), {requireVerification: true});
  assert.equal(emptyStop.status, 'stale');
  assert.equal(emptyStopCalls.filter(e => e.includes('/artifacts')).length, 2);

  // Required job ambiguity / SHA mismatch / failure / missing all fail on both managed and compat paths.
  const validArtifacts = [{total_count: 1, artifacts: [{name: receiptName(base), expired: false}]}];
  for (const jobs of [
    [{name: 'delivery-checks', head_sha: head, conclusion: 'success'}, {name: 'delivery-checks', head_sha: head, conclusion: 'failure'}],
    [{name: 'delivery-checks', head_sha: 'd'.repeat(40), conclusion: 'success'}],
    [{name: 'delivery-checks', head_sha: head, conclusion: 'failure'}],
    [{name: 'other-check', head_sha: head, conclusion: 'success'}],
  ]) {
    assert.equal((await readCandidateCheck(input, {head}, makeApi({artifactPages: validArtifacts, jobs}), {requireVerification: true})).status, 'failed');
    assert.equal((await readCandidateCheck(input, {head}, makeApi({artifactPages: validArtifacts, jobs}))).status, 'failed');
  }
});

test('requestVerificationRerun classifies ambiguous 502/SIGKILL as VerificationRerunUncertain and 422 as definitive failure with one POST', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-rerun-classify-'));
  const original = {PATH: process.env.PATH, ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND};
  t.after(async () => {
    process.env.PATH = original.PATH;
    if (original.ORCA_CLI_COMMAND === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = original.ORCA_CLI_COMMAND;
    await rm(root, {recursive: true, force: true});
  });
  const repoDir = path.join(root, 'repo');
  const binDir = path.join(root, 'bin');
  await mkdir(repoDir);
  await mkdir(binDir);
  const git = async (...args) => (await execFile('git', args, {cwd: repoDir,
    env: {...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com'}})).stdout.trim();
  await git('init', '-q', '-b', 'main');
  await writeFile(path.join(repoDir, 'sum.mjs'), 'export const sum = (a, b) => a + b;\n');
  await git('add', 'sum.mjs');
  await git('commit', '-qm', 'base');
  const baseSha = await git('rev-parse', 'HEAD');
  await git('checkout', '-qb', 'pilot/rerun-classify');
  await writeFile(path.join(repoDir, 'sum.mjs'), 'export const sum = (a, b) => a + b + 0;\n');
  await git('commit', '-qam', 'candidate');
  const candidateSha = await git('rev-parse', 'HEAD');
  await git('remote', 'add', 'origin', 'https://github.com/wug7077-boop/xieshu-v2-pilot.git');

  const repository = 'wug7077-boop/xieshu-v2-pilot';
  const branch = 'pilot/rerun-classify';
  const workflowId = 'rerun-classify';
  const workspaceIdentity = 'wt2:rerun:classify';
  const sessionId = '00000000-0000-4000-8000-000000000062';
  const project = parseProject({repository, baseBranch: 'main', workflow: 'pilot.yml', job: 'candidate-test', allowedPaths: ['sum.mjs']});
  const profileDigest = projectDigest(project);
  const approval = {repository, pr: 17, sha: candidateSha, decisionId: 'rerun-classify-approval'};
  const approvalFile = path.join(root, 'approval.json');
  await writeFile(approvalFile, JSON.stringify({action: 'merge', workflowId, ...approval, source: 'test'}));
  const callsFile = path.join(root, 'gh-posts.jsonl');
  const configFile = path.join(root, 'gh-config.json');
  const config = {repository, pr: 17, candidateSha, baseSha, testedSha: tested, runId: 123, callsFile, postFailure: null,
    run: {id: 123, workflow_id: 15, run_attempt: 1, head_sha: candidateSha,
      head_repository: {full_name: repository}, head_branch: branch, event: 'pull_request',
      status: 'completed', conclusion: 'success', html_url: 'https://github.com/example/run/123',
      pull_requests: [{number: 17, head: {sha: candidateSha, ref: branch},
        base: {sha: baseSha, ref: 'main', repo: {full_name: repository}}}]}};
  await writeFile(configFile, JSON.stringify(config));
  await writeFile(path.join(binDir, 'gh'), `#!/usr/bin/env node
const fs=require('node:fs');
const c=JSON.parse(fs.readFileSync(${JSON.stringify(configFile)},'utf8'));
const a=process.argv.slice(2), endpoint=a.find(x=>x.startsWith('repos/')), method=a[a.indexOf('--method')+1]||'GET';
if(method==='POST'){
  fs.appendFileSync(c.callsFile,JSON.stringify({method,endpoint})+'\\n');
  if(c.postFailure==='SIGKILL'){process.kill(process.pid,'SIGKILL');}
  if(c.postFailure){process.stderr.write(c.postFailure);process.exit(1);}
  process.exit(0);
}
const data=endpoint===('repos/'+c.repository+'/actions/runs/'+c.runId)?c.run:
  endpoint===('repos/'+c.repository+'/pulls/'+c.pr)?{number:c.pr,state:'open',merged:false,
    head:{sha:c.candidateSha,ref:'${branch}',repo:{full_name:c.repository}},
    base:{sha:c.baseSha,ref:'main',repo:{full_name:c.repository}},body:'<!-- xieshu-v2-pilot ${workflowId} -->'}:
  endpoint.includes('/actions/workflows/pilot.yml/runs?')?{workflow_runs:[c.run]}:
  endpoint.endsWith('/attempts/'+c.run.run_attempt+'/jobs')?{jobs:[{name:'candidate-test',head_sha:c.candidateSha,conclusion:'success'}]}:
  endpoint.endsWith('/artifacts')?{total_count:1,artifacts:[{name:'delivery-verification-'+c.run.id+'-'+c.run.run_attempt+'-'+c.candidateSha+'-'+c.baseSha+'-'+c.testedSha,expired:false}]}:
  endpoint.endsWith('/commits/'+c.testedSha)?{sha:c.testedSha,parents:[{sha:c.baseSha},{sha:c.candidateSha}]}:null;
if(data===null){process.stderr.write('unexpected '+endpoint);process.exit(1);}
process.stdout.write(JSON.stringify(data));
`, {mode: 0o755});
  const orcaBin = path.join(binDir, 'orca');
  await writeFile(orcaBin, `#!/usr/bin/env node
process.stdout.write(JSON.stringify({ok:true,result:{worktree:{identity:{key:${JSON.stringify(workspaceIdentity)}},
  projectId:'github:${repository}',path:${JSON.stringify(repoDir)},branch:'refs/heads/${branch}'}}}));
`, {mode: 0o755});
  process.env.PATH = binDir + path.delimiter + original.PATH;
  process.env.ORCA_CLI_COMMAND = orcaBin;
  const input = {repository, baseBranch: 'main', branch, workflowId, workspaceIdentity, sessionId, profileDigest};
  const activity = githubActivitiesFor(async () => ({project, workflowId, workspaceIdentity, branch,
    sessionId, candidateSha, worktreePath: repoDir, approvalFile}));
  const verification = {repository, pr: 17, runId: 123, attempt: 1, headSha: candidateSha, headBranch: branch,
    baseBranch: 'main', workflow: 'pilot.yml', jobName: 'candidate-test', baseSha, testedSha: tested, workflowId: 15};

  for (const [mode, expectUncertain] of [
    ['gh: HTTP 502 Bad Gateway\n', true],
    ['SIGKILL', true],
    ['gh: Validation Failed (HTTP 422)\n', false],
  ]) {
    await writeFile(callsFile, '');
    await writeFile(configFile, JSON.stringify({...config, postFailure: mode}));
    await assert.rejects(
      activity.requestVerificationRerun(input, approval, 17, candidateSha, verification),
      error => expectUncertain
        ? error.type === 'VerificationRerunUncertain' && error.nonRetryable === true
        : error.type !== 'VerificationRerunUncertain' && /HTTP 422/.test(error.stderr ?? error.message),
    );
    const posts = (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean);
    assert.equal(posts.length, 1, mode);
  }
});
