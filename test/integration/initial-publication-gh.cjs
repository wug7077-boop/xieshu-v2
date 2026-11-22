#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const env = process.env;
const args = process.argv.slice(2);
if (env.INITIAL_TRANSPORT_LOG) {
  fs.appendFileSync(env.INITIAL_TRANSPORT_LOG, JSON.stringify({ command: 'gh', args }) + '\n');
}
const endpoint = args.find(value => value.startsWith('repos/'));
const fixture = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
const { repository, pr, mergeSha, approval } = fixture;
const base = { ref: 'main', repo: { full_name: repository } };
const marker = '<!-- xieshu-v2-pilot ' + env.PILOT_WORKFLOW_ID + ' -->';
const requests = fixture.initialCreate.requests;
function save() { fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(fixture)); }
function record(request) { requests.push(request); save(); }
function pull({ sha = fixture.initialCreate.sha, merged = false } = {}) {
  return {
    number: pr,
    state: merged ? 'closed' : 'open',
    merged,
    head: { sha, ref: env.PILOT_BRANCH, repo: { full_name: repository } },
    base,
    body: marker,
    merge_commit_sha: merged ? mergeSha : null,
  };
}
function output(value) { process.stdout.write(JSON.stringify(value)); }
function fail(message) { process.stderr.write(message); process.exit(1); }

if (endpoint === 'repos/' + repository + '/pulls' && args.includes('--method') && args.includes('POST')) {
  const received = env.LOSE_INITIAL_PUSH_REPLY === '1' || env.PILOT_CREATE_PR_REPLY_RECEIVED === '1';
  const value = key => args.find(arg => arg.startsWith(key + '='))?.slice(key.length + 1);
  if (value('head') !== env.PILOT_BRANCH || value('base') !== base.ref || !value('body')?.includes(marker)) {
    fail('create POST did not target the workflow branch and marker');
  }
  fixture.initialCreate.created = true;
  record({ method: 'POST', endpoint, pr, repository, branch: env.PILOT_BRANCH,
    baseBranch: base.ref, head: fixture.initialCreate.sha, bodyContainsWorkflowMarker: true,
    applied: true, acknowledgement: received ? 'received' : 'lost' });
  if (received) { output({ number: pr }); process.exit(0); }
  process.stderr.write('fixture lost the created pull request response');
  process.exit(28);
}
if (endpoint?.startsWith('repos/' + repository + '/pulls?') && !args.includes('--method')) {
  const create = fixture.initialCreate;
  const postCount = requests.filter(request => request.method === 'POST').length;
  let matches = [];
  let available = true;
  if (create.created) {
    const observation = create.readbacks[Math.min(create.readNumber, create.readbacks.length - 1)];
    create.readNumber += 1;
    available = observation === 'found';
    if (available) matches = [pull()];
  }
  record({ method: 'GET', endpoint, readNumber: create.readNumber,
    kind: 'create-readback', createPostCount: postCount, available });
  output(args.includes('--slurp') ? [matches] : matches);
  process.exit(0);
}
if (endpoint === 'repos/' + repository + '/pulls/' + pr + '/merge' && args.includes('--method')) {
  const method = args[args.indexOf('--method') + 1];
  const sha = args.find(value => value.startsWith('sha='))?.slice(4);
  const applied = method === 'PUT' && sha === approval.sha &&
    args.includes('merge_method=merge') && !fixture.merged;
  const call = { method, endpoint, sha, mergeSha, applied, acknowledgement: applied ? 'received' : 'rejected' };
  fixture.mergeCalls.push(call);
  if (!applied) {
    save();
    fail('unexpected or duplicate merge write');
  }
  fixture.merged = true;
  save();
  output({ merged: true, sha: mergeSha });
  process.exit(0);
}
if (endpoint === 'repos/' + repository + '/pulls/' + pr && !args.includes('--method')) {
  const create = fixture.initialCreate;
  const readNumber = ++create.directReadNumber;
  const status = create.directReadbacks?.[Math.min(readNumber - 1, (create.directReadbacks?.length ?? 1) - 1)] ?? 'found';
  const available = status === 'found';
  const kind = create.trackDirectReads
    ? create.createdPrConfirmed ? 'ci-pr-read' : 'created-pr-read'
    : fixture.merged ? 'merge-receipt' : readNumber === 1 ? 'publication-confirmation' : 'pr-read';
  record({ method: 'GET', endpoint, pr: Number(pr), readNumber, kind,
    createPostCount: requests.filter(request => request.method === 'POST').length,
    available, afterMerge: fixture.merged });
  const readback = { method: 'GET', endpoint, pr: Number(pr), kind, afterMerge: fixture.merged, available };
  fixture.mergeCalls.push(readback);
  if (available && create.trackDirectReads) create.createdPrConfirmed = true;
  save();
  if (!available) fail('fixture temporarily cannot read PR #' + pr + ' details');
  output(pull({ merged: fixture.merged }));
  process.exit(0);
}
if (endpoint?.startsWith('repos/' + repository + '/actions/workflows/pilot.yml/runs?')) {
  const params = new URLSearchParams(endpoint.slice(endpoint.indexOf('?') + 1));
  if (params.get('head_sha') !== approval.sha || params.get('branch') !== env.PILOT_BRANCH)
    fail('CI lookup did not match the approved PR head');
  fixture.mergeCalls.push({ method: 'GET', endpoint, kind: 'ci' });
  save();
  output({ workflow_runs: [{ id: 111, run_attempt: 1, head_sha: approval.sha,
    head_repository: { full_name: repository }, head_branch: env.PILOT_BRANCH,
    event: 'pull_request', pull_requests: [{ number: pr, base: { ref: 'main' } }],
    html_url: 'https://github.com/' + repository + '/actions/runs/111',
    status: 'completed', conclusion: 'success' }] });
  process.exit(0);
}
if (endpoint === 'repos/' + repository + '/actions/runs/111/attempts/1/jobs') {
  fixture.mergeCalls.push({ method: 'GET', endpoint, kind: 'ci' });
  save();
  output({ jobs: [{ name: 'candidate-test', conclusion: 'success', head_sha: approval.sha }] });
  process.exit(0);
}
fail('unexpected GitHub API request: ' + endpoint);
