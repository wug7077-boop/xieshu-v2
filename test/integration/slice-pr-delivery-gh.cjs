#!/usr/bin/env node
'use strict';

// The fixture never contacts GitHub. The real local remote provides ref and merge evidence.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const fixture = JSON.parse(readFileSync(process.env.SLICE_PR_CONFIG, 'utf8'));
const { repository, issue, remote, ledger, pullsPath, numbers,
  workflow = 'test.yml', job = 'test', fault, hold } = fixture;
const held = hold && existsSync(hold);
const runsPath = path.join(pullsPath, 'runs');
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
    pull.base.sha = git('rev-parse', '--verify', 'refs/heads/' + pull.base.ref);
    return pull;
  }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function record(action, pull) {
  Object.assign(details, {action, pr: pull?.number, branch: pull?.head.ref, sha: pull?.head.sha,
    mergeSha: pull?.merge_commit_sha || undefined});
}
function runPath(id) { return path.join(runsPath, String(id) + '.json'); }
function readRun(id) {
  try { return JSON.parse(readFileSync(runPath(id), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function saveRun(run) {
  mkdirSync(runsPath, {recursive:true});
  writeJson(runPath(run.id), run);
}
function testedSnapshot(baseSha, headSha) {
  const tree = git('merge-tree', '--write-tree', baseSha, headSha).split('\n')[0];
  return git('-c','user.name=Fixture GitHub','-c','user.email=fixture@example.invalid',
    'commit-tree',tree,'-p',baseSha,'-p',headSha,'-m','Fixture verification merge');
}
function makeAttempt(pull, id, attempt, status = 'success') {
  const baseSha = git('rev-parse', '--verify', 'refs/heads/' + pull.base.ref);
  const testedSha = testedSnapshot(baseSha, pull.head.sha);
  return {id, attempt, baseSha, testedSha, status, headSha:pull.head.sha};
}
function ensureRun(pull) {
  const repaired = fixture.failedSha && pull.head.sha !== fixture.failedSha &&
    pull.head.ref === (fixture.repairBranch ?? 'trial/slice-B');
  const id = (repaired ? 200 : 100) + pull.number;
  let run = readRun(id);
  if (!run || run.head_sha !== pull.head.sha) {
    const initialStatus = pull.head.sha === fixture.failedSha || pull.head.ref === fixture.failedBranch ? 'failure' : 'success';
    run = {id, workflow_id:73, name:workflow, html_url:'https://github.com/' + repository + '/actions/runs/' + id,
      head_sha:pull.head.sha, head_repository:{full_name:repository}, head_branch:pull.head.ref, event:'pull_request',
      pull_requests:[{number:pull.number,
        head:{sha:pull.head.sha,ref:pull.head.ref,repo:{full_name:repository}},
        base:{sha:pull.base.sha,ref:pull.base.ref,repo:{full_name:repository}}}],
      status:'completed', conclusion:initialStatus,
      attempts:[makeAttempt(pull,id,1,initialStatus)]};
    saveRun(run);
  }
  return run;
}
function runAttempt(id, attempt) {
  const run = readRun(id);
  return run?.attempts.find(row => row.attempt === attempt);
}
function runStatus(attempt) {
  return held && fault === 'rerun-pending' && attempt.attempt === 2
    ? {status:'in_progress', conclusion:null} : {status:'completed', conclusion:attempt.status};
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
    if (held && fault === 'create-reply' && row) throw new Error('PR list temporarily unavailable after create');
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
    if (fault === 'create-reply') {
      details.receiptLost = true;
      throw new Error('Create reply lost after the PR was saved');
    }
    publish({number});
  } else if (method === 'GET' && /^\/pulls\/\d+$/.test(route)) {
    const pull = readPull(Number(route.split('/')[2]));
    assert.ok(pull);
    if (held && fault === 'repair-reply' && pull.head.sha !== fixture.failedSha) {
      details.remoteHead = pull.head.sha;
      pull.head.sha = fixture.failedSha;
    }
    record('pull', pull);
    details.merged = pull.merged;
    if (held && (fault === 'pr-details' || (fault === 'merge-reply' && pull.merged))) {
      throw new Error('PR details temporarily unavailable');
    }
    publish(pull);
  } else if (method === 'GET' && route === '/actions/workflows/' + workflow + '/runs') {
    const branch = search.get('branch');
    const pull = Object.hasOwn(numbers, branch) && readPull(numbers[branch]);
    assert.ok(pull);
    assert.equal(search.get('head_sha'), pull.head.sha);
    assert.equal(search.get('event'), 'pull_request');
    record('check', pull);
    const current = ensureRun(pull);
    const runId = current.id;
    publish({workflow_runs:[{
      id: runId, name:workflow, workflow_id:current.workflow_id, run_attempt:current.attempts.at(-1).attempt,
      html_url:current.html_url,
      head_sha:pull.head.sha, head_repository:{full_name:repository}, head_branch:branch, event:'pull_request',
      pull_requests:current.pull_requests, ...runStatus(current.attempts.at(-1)),
    }]});
  } else if (method === 'GET' && /^\/actions\/runs\/\d+$/.test(route)) {
    const id = Number(route.split('/')[3]);
    const run = readRun(id);
    assert.ok(run);
    const latest = run.attempts.at(-1);
    publish({...run, run_attempt:latest.attempt, head_sha:latest.headSha, ...runStatus(latest)});
  } else if (method === 'POST' && /^\/actions\/runs\/\d+\/rerun$/.test(route)) {
    const id = Number(route.split('/')[3]);
    const run = readRun(id);
    assert.ok(run);
    const latest = run.attempts.at(-1);
    assert.equal(latest.attempt, 1, 'the fixture refuses a duplicate rerun request');
    const pull = readPull(run.pull_requests[0].number);
    assert.ok(pull && pull.head.sha === run.head_sha);
    const next = makeAttempt(pull,id,latest.attempt + 1,'success');
    run.attempts.push(next);
    run.conclusion = next.status;
    run.run_attempt = next.attempt;
    saveRun(run);
    Object.assign(details,{action:'rerun-check',pr:pull.number,branch:pull.head.ref,sha:pull.head.sha,
      attempt:next.attempt,baseSha:next.baseSha,testedSha:next.testedSha});
    publish({run_id:id,run_attempt:next.attempt});
  } else if (method === 'GET' && /^\/actions\/runs\/\d+\/artifacts$/.test(route)) {
    const id = Number(route.split('/')[3]);
    const run = readRun(id);
    const attempt = runAttempt(id,run?.attempts.at(-1).attempt);
    assert.ok(run && attempt);
    publish({artifacts:[{name:`delivery-verification-${id}-${attempt.attempt}-${attempt.headSha}-${attempt.baseSha}-${attempt.testedSha}`, expired:false}]});
  } else if (method === 'GET' && /^\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/.test(route)) {
    const [, , , idText, , attemptText] = route.split('/');
    const id = Number(idText), attempt = Number(attemptText);
    const run = readRun(id), result = runAttempt(id,attempt);
    assert.ok(run && result);
    publish({jobs:[{name:job, conclusion:result.status, head_sha:result.headSha}]});
  } else if (method === 'GET' && /^\/commits\/[^/]+\/pulls$/.test(route)) {
    const sha = route.split('/')[2];
    const pull = Object.values(numbers).map(number => readPull(number)).find(row => row?.head.sha === sha);
    publish(pull ? [pull] : []);
  } else if (method === 'GET' && /^\/commits\/[a-f0-9]{40}$/.test(route)) {
    const sha = route.split('/')[2];
    const parents = git('show','-s','--format=%P',sha).split(/\s+/).filter(Boolean);
    publish({sha,parents:parents.map(parent=>({sha:parent}))});
  } else if (method === 'GET' && route === '/branches/main') {
    publish({name:'main',commit:{sha:git('rev-parse','--verify','refs/heads/main')}});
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
    details.baseSha = base;
    const tree = git('merge-tree', '--write-tree', base, fields.sha).split('\n')[0];
    const merge = git('-c','user.name=Fixture GitHub','-c','user.email=fixture@example.invalid',
      'commit-tree',tree,'-p',base,'-p',fields.sha,'-m','Fixture merge PR #' + pull.number);
    git('update-ref','refs/heads/main',merge,base);
    pull.state = 'closed';
    pull.merged = true;
    pull.merge_commit_sha = merge;
    details.mergeSha = merge;
    writeJson(fileFor(pull.number), pull);
    if (fault === 'merge-reply') {
      details.receiptLost = true;
      throw new Error('Merge reply lost after the PR was merged');
    }
    publish({merged:true,sha:merge});
  } else {
    throw new Error('Unrecognized transport: ' + method + ' ' + route);
  }
} catch (error) {
  log({...details, ok:false, error:error.message});
  process.stderr.write('fixture: ' + error.message);
  process.exitCode = 1;
}
