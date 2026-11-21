#!/usr/bin/env node
'use strict';

// A private local executable stands in for gh. Only the creation POST and the
// merge PUT change simulated PR state; the ledger is durable before the
// creation command loses its reply.
const fs = require('node:fs');
const env = process.env;
const fixture = JSON.parse(fs.readFileSync(env.GH_FIXTURE, 'utf8'));
const calls = fs.readFileSync(env.CREATE_LEDGER, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const { repository, pr, sha } = fixture.approval;
const args = process.argv.slice(2);
const endpoint = args.find(value => value.startsWith('repos/'));
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const pulls = 'repos/' + repository + '/pulls/' + pr;
const listQuery = 'repos/' + repository + '/pulls?';
const runsQuery = 'repos/' + repository + '/actions/workflows/pilot.yml/runs?';
const checkUrl = 'https://github.com/' + repository + '/actions/runs/111';
const merged = calls.some(call => call.method === 'PUT' && call.applied);
const call = { method, endpoint, afterCreate: calls.some(item => item.method === 'POST' && item.applied) };

function finish(value, error) {
  fs.appendFileSync(env.CREATE_LEDGER, JSON.stringify(call) + '\n');
  if (error) { process.stderr.write(error); process.exit(1); }
  process.stdout.write(JSON.stringify(value));
  process.exit(0);
}

function field(name) {
  return args.find(arg => arg.startsWith(name + '='))?.slice(name.length + 1);
}

function markerText() {
  return '<!-- xieshu-v2-pilot ' + env.PILOT_WORKFLOW_ID + ' -->';
}

function pullView(overrides = {}) {
  return {
    number: pr,
    state: merged ? 'closed' : 'open',
    merged,
    head: { sha, ref: env.PILOT_BRANCH, repo: { full_name: repository } },
    base: { ref: 'main', repo: { full_name: repository } },
    body: markerText(),
    merge_commit_sha: merged ? fixture.mergeSha : null,
    ...overrides,
  };
}

// The listing observation cycles through the configured readbacks; the last
// entry repeats so a scenario can poll beyond the scripted sequence.
function listing(observation) {
  if (observation === 'empty') return [];
  if (observation === 'unavailable') return finish(null, 'fixture: PR listing currently unavailable');
  if (observation === 'duplicate') return [pullView(), pullView({ number: pr + 1 })];
  if (observation === 'closed') return [pullView({ state: 'closed', merged: false })];
  if (observation === 'third') return [pullView({ head: { sha: '3'.repeat(40), ref: env.PILOT_BRANCH, repo: { full_name: repository } } })];
  if (observation === 'foreign-base') return [pullView({ base: { ref: 'dev', repo: { full_name: repository } } })];
  if (observation === 'other-marker') return [pullView({ body: 'unrelated pull request' })];
  if (observation === 'other-repo') return [pullView({ head: { sha, ref: env.PILOT_BRANCH, repo: { full_name: 'other/' + repository.split('/')[1] } } })];
  return [pullView()];
}

if (method === 'POST' && endpoint === 'repos/' + repository + '/pulls') {
  if (field('head') !== env.PILOT_BRANCH || field('base') !== 'main' ||
      !field('title') || !(field('body') ?? '').includes(markerText())) {
    finish(null, 'invalid create request');
  }
  call.applied = true;
  call.acknowledgement = 'lost';
  finish(null, 'fixture: response lost after GitHub created the PR');
}

if (method === 'GET' && endpoint?.startsWith(listQuery)) {
  const params = new URLSearchParams(endpoint.slice(listQuery.length));
  if (params.get('state') !== 'all' || params.get('head') !== repository.split('/')[0] + ':' + env.PILOT_BRANCH ||
      params.get('base') !== 'main') finish(null, 'invalid list query');
  // The pre-publication occupancy check always sees an unpublished branch.
  if (!call.afterCreate) finish([]);
  const read = calls.filter(item => item.method === 'GET' && item.endpoint?.startsWith(listQuery) && item.afterCreate).length;
  const observation = fixture.readbacks[Math.min(read, fixture.readbacks.length - 1)];
  call.listReadNumber = read + 1;
  call.observation = observation;
  finish(listing(observation));
}

if (method === 'GET' && endpoint === pulls) finish(pullView());
if (method === 'GET' && endpoint?.startsWith(runsQuery)) {
  const params = new URLSearchParams(endpoint.slice(runsQuery.length));
  if (params.get('head_sha') !== sha || params.get('branch') !== env.PILOT_BRANCH) finish(null, 'invalid CI lookup');
  finish({ workflow_runs: [{ id: 111, run_attempt: 1, head_sha: sha, head_repository: { full_name: repository },
    head_branch: env.PILOT_BRANCH, event: 'pull_request', pull_requests: [{ number: pr, base: { ref: 'main' } }],
    html_url: checkUrl, status: 'completed', conclusion: 'success' }] });
}
if (method === 'GET' && endpoint === 'repos/' + repository + '/actions/runs/111/attempts/1/jobs')
  finish({ jobs: [{ name: 'candidate-test', conclusion: 'success', head_sha: sha }] });
if (method === 'PUT' && endpoint === pulls + '/merge') {
  if (field('sha') !== sha || !args.includes('merge_method=merge')) finish(null, 'invalid merge request');
  call.applied = true;
  call.acknowledgement = 'received';
  finish({ merged: true, sha, merge_commit_sha: fixture.mergeSha });
}
finish(null, 'unexpected local fixture request: ' + method + ' ' + endpoint);
