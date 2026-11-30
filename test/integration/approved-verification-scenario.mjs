import assert from 'node:assert/strict';
import { ApplicationFailure } from '@temporalio/common';
import { readFile, writeFile } from 'node:fs/promises';
import { createPublicationFixture } from './publication-fixture.mjs';

const puts = calls => calls.filter(call => call.method === 'PUT');

async function createVerificationFixture(workflowId) {
  const mergeSha = '9'.repeat(40);
  let configPath, callsPath, approval;
  const fixture = await createPublicationFixture({workflowId, pr: 42, remoteAtCandidate: true,
    async configureTransport({root, bin, env, input, candidateSha, pr}) {
      const run = {id: 7001, workflow_id: 7001, run_attempt: 3, head_sha: candidateSha,
        head_repository: {full_name: input.repository}, head_branch: input.branch, event: 'pull_request',
        name: input.workflowId, html_url: `https://github.com/${input.repository}/actions/runs/7001`,
        pull_requests: [{number: pr, head: {sha: candidateSha, ref: input.branch},
          base: {ref: input.baseBranch, repo: {full_name: input.repository}}}]};
      const testedSha = 'd'.repeat(40);
      approval = {repository: input.repository, pr, sha: candidateSha, decisionId: workflowId + '-approval'};
      const approvalPath = `${root}/approval.json`;
      configPath = env.GH_FIXTURE;
      callsPath = env.GH_CALLS;
      await Promise.all([
        writeFile(`${bin}/gh`, await readFile(new URL('./approved-verification-gh.cjs', import.meta.url)), {mode: 0o755}),
        writeFile(approvalPath, JSON.stringify({action: 'merge', workflowId, ...approval, source: 'local fixture'})),
        writeFile(configPath, JSON.stringify({repository: input.repository, pr, workflowId, branch: input.branch,
          baseBranch: input.baseBranch, workflow: 'pilot.yml', job: 'candidate-test', candidateSha,
          currentBaseSha: input.baseSha, testedSha, run, attempt: 3, checkStatus: 'passed', merged: false, mergeSha})),
        writeFile(callsPath, ''),
      ]);
      env.PILOT_APPROVAL_FILE = approvalPath;
    }});
  const calls = async () => (await readFile(callsPath, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return {...fixture, approval, mergeSha, configPath,
    async setCheck(status, head = fixture.candidateSha) {
      const config = JSON.parse(await readFile(configPath, 'utf8'));
      config.checkStatus = status;
      if (head !== fixture.candidateSha) config.candidateSha = head;
      await writeFile(configPath, JSON.stringify(config));
    },
    async calls() { return calls(); },
  };
}

export async function createVerificationScenario(workflowId, terminal) {
  const fixture = await createVerificationFixture(workflowId);
  let release;
  const changed = new Promise(resolve => { release = resolve; });
  const baseline = {
    repository: fixture.input.repository, pr: fixture.pr, runId: 7001, attempt: 3,
    headSha: fixture.candidateSha, baseSha: fixture.input.baseSha, testedSha: 'd'.repeat(40), workflowId: 7001,
    headBranch: fixture.input.branch, baseBranch: fixture.input.baseBranch,
    workflow: 'pilot.yml', jobName: 'candidate-test',
  };
  const state = { fixture, terminal, baseline, requestCalls: [], rerunWrites: [], inspectCalls: [], released: false,
    observedRerun: null };
  state.requestVerificationRerun = async (input, approval, pr, sha, verification) => {
    assert.equal(input.verifyForMerge, true);
    assert.deepEqual(approval, fixture.approval);
    assert.equal(pr, fixture.pr);
    assert.equal(sha, fixture.candidateSha);
    assert.deepEqual(verification, baseline);
    state.requestCalls.push({ input, approval, pr, sha, verification });
    state.rerunWrites.push({runId: verification.runId, count: 1});
    if (terminal === 'uncertain') throw ApplicationFailure.nonRetryable('rerun request receipt is unknown', 'VerificationRerunUncertain');
    return { status: 'requested', verification };
  };
  state.inspectVerificationRerun = async (input, pr, sha, verification) => {
    assert.equal(input.verifyForMerge, true);
    assert.equal(pr, fixture.pr);
    assert.equal(sha, fixture.candidateSha);
    assert.deepEqual(verification, baseline, 'read the original verification identity');
    state.inspectCalls.push({ input, pr, sha, verification });
    const proof = { ...baseline, attempt: baseline.attempt + 1,
      ...(terminal === 'stale' && state.released ? { baseSha: fixture.previousSha } : {}) };
    if (!state.released) return { status: 'pending', head: fixture.candidateSha, verification: proof };
    if (terminal === 'stale') return { status: 'stale', head: fixture.candidateSha, verification: proof,
      summary: 'target branch advanced before merge' };
    if (terminal === 'uncertain') {
      state.observedRerun = proof;
      return {status: 'passed', head: fixture.candidateSha,
        verification: {...proof, baseSha: fixture.input.baseSha, testedSha: 'e'.repeat(40)},
        checkUrl: `https://ci.example.invalid/${workflowId}/merge`};
    }
    if (terminal === 'passed') state.observedRerun = proof;
    return { status: terminal === 'failed' ? 'failed' : 'passed', head: fixture.candidateSha, verification: proof,
      checkUrl: `https://ci.example.invalid/${workflowId}/merge` };
  };
  state.watchVerificationRerun = async () => { await changed; return true; };
  state.release = async () => {
    state.released = true;
    if (terminal === 'uncertain' || terminal === 'passed') {
      const config = JSON.parse(await readFile(fixture.configPath, 'utf8'));
      config.attempt = 4;
      config.run.run_attempt = 4;
      config.testedSha = terminal === 'uncertain' ? 'e'.repeat(40) : 'f'.repeat(40);
      config.checkStatus = 'passed';
      await writeFile(fixture.configPath, JSON.stringify(config));
    }
    release();
  };
  return state;
}

export async function exerciseVerificationRerun(workflowId, terminal, capture, state,
  { startWorker, startWorkflow, waitFor }) {
  capture.worker = await startWorker(workflowId);
  const handle = capture.handle = await startWorkflow(workflowId);
  state.runId = handle.firstExecutionRunId;
  const ready = await waitFor(handle, value => value.phase === 'awaiting-approval', capture);
  assert.equal(ready.sha, state.fixture.candidateSha);
  const update = await handle.startUpdate('approve', { args: [state.fixture.approval], waitForStage: 'ACCEPTED' });
  const pending = await waitFor(handle, value => value.phase === 'rechecking-for-merge' &&
    value.verification?.stage === 'premerge' && value.verification.status === 'pending', capture);
  assert.deepEqual(pending.verification.identity, state.baseline);
  assert.equal(pending.verification.identity.attempt, state.baseline.attempt);
  assert.equal(puts(await state.fixture.calls()).length, 0);
  assert.equal(state.requestCalls.length, 1);
  await state.release();

  if (terminal === 'passed' || terminal === 'uncertain') {
    const result = await update.result();
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'merged');
    assert.equal(result.mergeSha, '9'.repeat(40));
    assert.equal(puts(await state.fixture.calls()).length, 1);
    assert.deepEqual(state.mergeVerification, state.baseline);
  } else {
    await assert.rejects(update.result(), { name: 'WorkflowUpdateFailedError' });
    capture.result = await handle.result();
    assert.equal(capture.result.phase, 'reconciliation-required');
    assert.equal(puts(await state.fixture.calls()).length, 0);
  }
  assert.equal(state.requestCalls.length, 1, 'never resend an uncertain or accepted rerun request');
  assert.deepEqual(state.rerunWrites, [{runId: state.baseline.runId, count: 1}], 'the rerun POST is never sent twice');
  if (terminal === 'uncertain') {
    assert.equal(state.observedRerun.runId, state.baseline.runId, 'recover by inspecting the same run');
    assert.equal(state.observedRerun.attempt, state.baseline.attempt + 1, 'the run has exactly the next attempt');
  }
  assert.ok(state.inspectCalls.length >= 1);
  for (const call of state.inspectCalls) assert.deepEqual(call.verification, state.baseline);
}
