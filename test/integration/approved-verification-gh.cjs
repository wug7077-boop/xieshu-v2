#!/usr/bin/env node
'use strict';

// Scenario-only GitHub API stand-in for the strict verification readback used by
// inspectCandidate and mergeCandidate. Every write is recorded before replying.
const fs = require('node:fs');
const env = process.env;
const args = process.argv.slice(2);
const endpoint = args.find(value => value.startsWith('repos/'));
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const config = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
const repository = config.repository;
const pr = config.pr;
const sha = config.candidateSha;
const run = {...config.run, run_attempt: config.attempt,
  status: config.checkStatus === 'pending' ? 'in_progress' : 'completed',
  conclusion: config.checkStatus === 'failed' ? 'failure' : config.checkStatus === 'passed' ? 'success' : null};
const log = call => fs.appendFileSync(env.GH_CALLS, JSON.stringify(call) + '\n');
const finish = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
const fail = message => { process.stderr.write(message); process.exit(1); };

const pulls = `repos/${repository}/pulls/${pr}`;
const branch = {commit: {sha: config.currentBaseSha}};
const pull = {number: pr, state: config.merged ? 'closed' : 'open', merged: config.merged === true,
  head: {sha, ref: config.branch, repo: {full_name: repository}},
  base: {sha: config.currentBaseSha, ref: config.baseBranch, repo: {full_name: repository}},
  body: `<!-- xieshu-v2-pilot ${config.workflowId} -->`,
  merge_commit_sha: config.merged ? config.mergeSha : null};

log({method, endpoint});
if (method === 'PUT' && endpoint === `${pulls}/merge`) {
  const requestedSha = args.find(value => value.startsWith('sha='))?.slice(4);
  if (requestedSha !== sha || !args.includes('merge_method=merge')) fail('verification fixture rejected merge binding');
  config.merged = true;
  fs.writeFileSync(env.GH_FIXTURE, JSON.stringify(config));
  const entry = {method, endpoint, sha: requestedSha, acknowledgement: 'received', applied: true};
  const prior = fs.readFileSync(env.GH_CALLS, 'utf8').trim().split('\n').filter(Boolean);
  const calls = prior.map(line => JSON.parse(line));
  calls[calls.length - 1] = entry;
  fs.writeFileSync(env.GH_CALLS, calls.map(item => JSON.stringify(item)).join('\n') + '\n');
  finish({merged: true, sha: config.mergeSha});
}
if (method === 'GET' && endpoint === pulls) finish(pull);
if (method === 'GET' && endpoint === `repos/${repository}/branches/${encodeURIComponent(config.baseBranch)}`) finish(branch);
if (method === 'GET' && endpoint.startsWith(`repos/${repository}/actions/workflows/${config.workflow}/runs?`)) {
  const query = new URLSearchParams(endpoint.split('?')[1]);
  if (query.get('head_sha') !== sha || query.get('branch') !== config.branch) fail('verification fixture candidate mismatch');
  finish({workflow_runs: [run]});
}
if (method === 'GET' && endpoint === `repos/${repository}/actions/runs/${config.run.id}`) finish(run);
if (method === 'GET' && endpoint === `repos/${repository}/actions/runs/${config.run.id}/attempts/${config.attempt}/jobs`) {
  finish({jobs: [{name: config.job, head_sha: sha, conclusion: config.checkStatus === 'passed' ? 'success' : 'failure'}]});
}
if (method === 'GET' && endpoint === `repos/${repository}/actions/runs/${config.run.id}/artifacts`) {
  finish({artifacts: [{name: `delivery-verification-${config.run.id}-${config.attempt}-${sha}-${config.currentBaseSha}-${config.testedSha}`, expired: false}]});
}
if (method === 'GET' && endpoint === `repos/${repository}/commits/${config.testedSha}`) {
  finish({sha: config.testedSha, parents: [{sha: config.currentBaseSha}, {sha}]});
}
fail(`unexpected verification fixture request: ${method} ${endpoint}`);
