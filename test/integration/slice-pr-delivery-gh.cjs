#!/usr/bin/env node
'use strict';

// The fixture never contacts GitHub. The real local remote provides ref and merge evidence.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const fixture = JSON.parse(readFileSync(process.env.SLICE_PR_CONFIG, 'utf8'));
const { repository, issue, remote, ledger, pullsPath, numbers } = fixture;
const prefix = 'repos/' + repository + '/';
const args = process.argv.slice(2);
const method = args.includes('--method') ? args[args.indexOf('--method') + 1] : 'GET';
const endpoint = args.find(value => value.startsWith(prefix))?.slice(prefix.length);
const readFields = () => Object.fromEntries(args.flatMap((arg, index) => {
  if (arg !== '-f') return [];
  const pair = args[index + 1];
  const at = pair.indexOf('=');
  return [[pair.slice(0, at), pair.slice(at + 1)]];
}));
const details = {method, endpoint};
const log = row => appendFileSync(ledger, JSON.stringify(row) + '\n');
const writeJson = (file, value, flag = 'w') => writeFileSync(file, JSON.stringify(value), {flag, mode: 0o600});
const git = (...argv) => execFileSync(process.env.SLICE_PR_REAL_GIT, ['--git-dir', remote, ...argv], {encoding:'utf8'}).trim();
const fileFor = pr => path.join(pullsPath, String(pr) + '.json');
const closesParent = body => new RegExp('\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s+#' + issue + '\\b', 'i').test(body);
function readPull(pr) {
  try {
    const pull = JSON.parse(readFileSync(fileFor(pr), 'utf8'));
    if (pull.state === 'open') pull.head.sha = git('rev-parse', '--verify', 'refs/heads/' + pull.head.ref);
    return pull;
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function record(action, pull) {
  Object.assign(details, {action, pr: pull?.number, branch: pull?.head.ref, sha: pull?.head.sha,
    mergeSha: pull?.merge_commit_sha || undefined});
}
function publish(output) {
  log({...details, ok:true});
  process.stdout.write(JSON.stringify(output));
}

try {
  assert.equal(args[0], 'api');
  assert.ok(args.includes('github.com'));
  assert.ok(endpoint);
  const url = new URL(endpoint, 'https://fixture.invalid');
  const route = url.pathname;
  const search = url.searchParams;
  if (issue !== undefined && method === 'GET' && route === '/issues/' + issue) {
    const closed = Object.values(numbers).map(readPull).some(pull => pull?.merged && closesParent(pull.body));
    const state = closed ? 'closed' : 'open';
    Object.assign(details, {action:'read-parent-issue', issue, state});
    publish({number: issue, state});
  } else if (method === 'GET' && route === '/pulls') {
    const branch = search.get('head')?.split(':')[1];
    assert.equal(search.get('head'), repository.split('/')[0] + ':' + branch);
    assert.ok(Object.hasOwn(numbers, branch));
    const row = readPull(numbers[branch]);
    Object.assign(details, {action:'list', branch});
    const rows = row ? [row] : [];
    publish(args.includes('--slurp') ? [rows] : rows);
  } else if (method === 'POST' && route === '/pulls') {
    const {head:branch, base, title, body} = readFields();
    Object.assign(details, {action:'create-pr', branch});
    assert.equal(base,'main');
    assert.ok(typeof title === 'string' && /<!-- xieshu-v2-pilot [\w.-]+ -->/.test(body));
    if (issue !== undefined) {
      assert.ok(body.includes('关联工单 #' + issue));
      assert.equal(closesParent(body), false);
      details.issue = issue;
    }
    assert.ok(Object.hasOwn(numbers, branch));
    const number = numbers[branch];
    const sha = git('rev-parse', '--verify', 'refs/heads/' + branch);
    const pull = {number, title, body, state:'open', merged:false, merge_commit_sha:null,
      head:{sha, ref:branch, repo:{full_name:repository}},
      base:{ref:base, repo:{full_name:repository}}};
    record('create-pr', pull);
    writeJson(fileFor(number), pull, 'wx');
    publish({number});
  } else if (method === 'GET' && /^\/pulls\/\d+$/.test(route)) {
    const pull = readPull(Number(route.split('/')[2]));
    assert.ok(pull);
    record('pull', pull);
    details.merged = pull.merged;
    publish(pull);
  } else if (method === 'GET' && route === '/actions/workflows/test.yml/runs') {
    const branch = search.get('branch');
    const pull = Object.hasOwn(numbers, branch) && readPull(numbers[branch]);
    assert.ok(pull);
    assert.equal(search.get('head_sha'), pull.head.sha);
    assert.equal(search.get('event'), 'pull_request');
    record('check', pull);
    const fixed = fixture.failedSha && pull.number === numbers['trial/slice-B'] && pull.head.sha !== fixture.failedSha;
    const runId = (fixed ? 200 : 100) + pull.number;
    publish({workflow_runs:[{
      id: runId, name:'test.yml', run_attempt:1,
      html_url:'https://github.com/' + repository + '/actions/runs/' + runId,
      head_sha:pull.head.sha, head_repository:{full_name:repository}, head_branch:branch, event:'pull_request',
      pull_requests:[{number:pull.number, base:{ref:'main'}}], status:'completed', conclusion:pull.head.sha === fixture.failedSha ? 'failure' : 'success',
    }]});
  } else if (method === 'GET' && /^\/actions\/runs\/\d+\/attempts\/1\/jobs$/.test(route)) {
    const runId = Number(route.split('/')[3]);
    const pull = readPull(runId % 100);
    assert.ok(pull);
    record('job', pull);
    publish({jobs:[{name:'test', conclusion:'success', head_sha:pull.head.sha}]});
  } else if (method === 'PUT' && /^\/pulls\/\d+\/merge$/.test(route)) {
    const pull = readPull(Number(route.split('/')[2]));
    assert.ok(pull && !pull.merged);
    record('merge-pr', pull);
    const fields = readFields();
    details.requestedSha = fields.sha;
    assert.equal(fields.sha, pull.head.sha);
    assert.equal(fields.merge_method, 'merge');
    assert.equal(git('rev-parse', '--verify', 'refs/heads/' + pull.head.ref), fields.sha);
    const base = git('rev-parse', '--verify', 'refs/heads/main');
    const tree = git('merge-tree', '--write-tree', base, fields.sha).split('\n')[0];
    const merge = git('-c','user.name=Fixture GitHub','-c','user.email=fixture@example.invalid',
      'commit-tree',tree,'-p',base,'-p',fields.sha,'-m','Fixture merge PR #' + pull.number);
    git('update-ref','refs/heads/main',merge,base);
    pull.state = 'closed';
    pull.merged = true;
    pull.merge_commit_sha = merge;
    details.mergeSha = merge;
    writeJson(fileFor(pull.number), pull);
    publish({merged:true,sha:merge});
  } else {
    throw new Error('Unrecognized transport: ' + method + ' ' + route);
  }
} catch (error) {
  log({...details, ok:false, error:error.message});
  process.stderr.write('fixture: ' + error.message);
  process.exitCode = 1;
}
