#!/usr/bin/env node
'use strict';

// A private local executable stands in for gh. Only the merge PUT changes
// simulated PR state; the ledger is durable before that command loses its reply.
const fs = require('node:fs');
const env = process.env;
const fixture = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
const calls = fs.readFileSync(env.MERGE_LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const alreadyMerged = calls.some(call => call.applied);
const { repository, pr, sha } = fixture.approval;
const args = process.argv.slice(2);
const endpoint = args.find(value => value.startsWith('repos/'));
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const pulls = 'repos/' + repository + '/pulls/' + pr;
const query = 'repos/' + repository + '/actions/workflows/pilot.yml/runs?';
const checkUrl = 'https://github.com/' + repository + '/actions/runs/111';
const call = { method, endpoint, afterMerge: alreadyMerged };

function finish(value, error) {
  fs.appendFileSync(env.MERGE_LEDGER, JSON.stringify(call) + '\n');
  if (error) { process.stderr.write(error); process.exit(1); }
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
}

if (method === 'PUT' && endpoint === pulls + '/merge') {
  call.sha = args.find(arg => arg.startsWith('sha='))?.slice(4);
  if (call.sha !== sha || !args.includes('merge_method=merge')) finish(null, 'invalid merge request');
  if (fixture.mergeResponse?.httpStatus) {
    call.applied = false;
    call.acknowledgement = 'http-rejection';
    finish(null, `HTTP ${fixture.mergeResponse.httpStatus}: merge explicitly rejected`);
  }
  if (fixture.mergeResponse?.merged === false) {
    call.applied = false;
    call.acknowledgement = 'rejected';
    finish(fixture.mergeResponse);
  }
  call.applied = true;
  if (fixture.mergeResponse !== undefined) {
    call.acknowledgement = 'received';
    finish(fixture.mergeResponse);
  }
  call.acknowledgement = 'lost';
  finish(null, 'fixture: response lost after GitHub applied merge');
}

if (method === 'GET' && endpoint === pulls) {
  const read = calls.filter(item => item.method === 'GET' && item.endpoint === pulls && item.afterMerge).length;
  const observation = alreadyMerged
    ? fixture.readbacks[Math.min(read, fixture.readbacks.length - 1)]
    : fixture.check?.status === 'unavailable' ? 'unavailable' : 'open';
  if (observation === 'unavailable') {
    call.available = false;
    finish(null, 'fixture: merge receipt currently unavailable');
  }
  const value = typeof observation === 'object' && observation ? observation : {};
  const merged = value.merged ?? observation === 'merged';
  call.available = true;
  call.merged = merged;
  finish({
    number: value.number ?? pr, merged, state: value.state ?? (merged ? 'closed' : 'open'),
    head: { sha: value.head ?? fixture.check?.head ?? sha, ref: value.branch ?? env.PILOT_BRANCH, repo: { full_name: value.headRepository ?? repository } },
    base: { ref: value.baseRef ?? 'main', repo: { full_name: value.baseRepository ?? repository } },
    body: value.body ?? '<!-- xieshu-v2-pilot ' + env.PILOT_WORKFLOW_ID + ' -->',
    merge_commit_sha: Object.hasOwn(value, 'mergeSha') ? value.mergeSha : merged ? fixture.mergeSha : null,
  });
}
if (method === 'GET' && endpoint?.startsWith(query)) {
  const params = new URLSearchParams(endpoint.slice(query.length));
  if (params.get('head_sha') !== sha || params.get('branch') !== env.PILOT_BRANCH) finish(null, 'invalid CI lookup');
  const status = fixture.check?.status ?? 'passed';
  call.checkStatus = status;
  finish({ workflow_runs: [{ id: 111, name: 'pilot', run_attempt: 1, head_sha: sha, head_repository: { full_name: repository },
    head_branch: env.PILOT_BRANCH, event: 'pull_request', pull_requests: [{ number: pr, base: { ref: 'main' } }],
    html_url: checkUrl, status: status === 'pending' ? 'in_progress' : 'completed',
    conclusion: status === 'pending' ? null : status === 'failed' ? 'failure' : 'success' }] });
}
if (method === 'GET' && endpoint === 'repos/' + repository + '/actions/runs/111/attempts/1/jobs')
  finish({ jobs: [{ name: 'candidate-test', conclusion: 'success', head_sha: sha }] });
finish(null, 'unexpected local fixture request: ' + method + ' ' + endpoint);
