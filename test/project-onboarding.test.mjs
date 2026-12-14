import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Context } from '@temporalio/activity';
import { parse as parseYaml } from 'yaml';
import { bindDeliveryWriter } from '../src/agents/delivery-writer-binding.mjs';
import { issueDeliveryCoreActivities, issueDeliveryManifest } from '../src/control/issue-delivery-core.mjs';
import { createWorkflowBlobResolver } from '../src/control/managed-workflow-blob.mjs';
import { admitProjectTask, projectIssueMode } from '../src/control/project-admission.mjs';
import { inspectWiring, isReadinessBlocker, projectHealth } from '../src/control/project-health.mjs';
import { projectLifecycle } from '../src/control/project-lifecycle.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { sliceDeliveryManifest, slicePrActivities } from '../src/control/slice-pr-activities.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindPathPolicy, matchesPathPolicyBinding, parsePathPolicy } from '../src/domain/path-policy.mjs';
import { projectDigest } from '../src/domain/project.mjs';
import { inspectWorkflow } from '../src/github/project-checks.mjs';
import { submitProjectChange } from '../src/github/project-remote.mjs';

const profile = {
  repository: 'example/target', baseBranch: 'main', workflow: 'ci.yml', job: 'required job', allowedPaths: ['src/main.mjs'],
};
const sha = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const tested = 'd'.repeat(40);
const workflowFile = '.github/workflows/ci.yml';
const originalWorkflow = 'on: pull_request\njobs:\n  test:\n    name: required job\n';
const health = {checkedAt: new Date().toISOString(), checks: [{name: '项目接入', status: 'pass'}]};
const request404 = () => Object.assign(new Error('missing'), {stderr: 'gh: Not Found (HTTP 404)'});
const file = (sha, text) => ({type: 'file', encoding: 'base64', sha, content: Buffer.from(text).toString('base64')});

async function fixture(t, {workflow = originalWorkflow} = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xieshu-project-test-'));
  const filename = path.join(dir, 'registry.sqlite');
  const store = openProjectStore(filename);
  t.after(async () => { store.close(); await rm(dir, {recursive: true, force: true}); });
  const files = new Map([
    ['package.json', file('pkg', '{"scripts":{"test":"node --test"}}')],
    ['package-lock.json', file('lock', '{}')],
  ]);
  if (workflow) files.set(workflowFile, file('ci-blob', workflow));
  const remote = {pullHead: candidate, observedRun: candidate, job: 'required job'};
  const pulls = new Map();
  let writers = [];
  const writes = [];
  async function request(repo, endpoint) {
    if (!endpoint) return {full_name: repo, id: repo === profile.repository ? 17 : 18};
    if (endpoint === 'git/ref/heads/main') return {ref: 'refs/heads/main', object: {type: 'commit', sha}};
    if (endpoint.startsWith('contents/')) {
      const key = endpoint.slice('contents/'.length).split('?')[0];
      if (files.has(key)) return files.get(key);
      throw request404();
    }
    if (endpoint === 'branches/main') return {commit: {sha}};
    if (endpoint === 'commits/' + tested) return {sha: tested, parents: [{sha}, {sha: candidate}]};
    if (endpoint.startsWith('actions/runs/223/artifacts')) return {artifacts: remote.noReceipt ? [] : [{
      id: 456, expired: false, workflow_run: {id: 223, head_sha: candidate},
      name: ['delivery-verification', 223, 2, candidate, sha, tested].join('-'),
    }]};
    if (endpoint === 'actions/workflows/ci.yml') return {state: 'active', path: workflowFile};
    if (endpoint.startsWith('actions/workflows/ci.yml/runs?')) return {workflow_runs: [{
      id: 223, workflow_id: 91, run_attempt: 2, head_sha: remote.observedRun, head_repository: {full_name: repo}, head_branch: 'probe',
      event: 'pull_request', pull_requests: [{number: 4, base: {ref: 'main', sha}, head: {ref: 'probe', sha: candidate}}],
      status: 'completed', conclusion: 'success', html_url: 'https://github.com/example/target/actions/runs/223',
    }]};
    if (endpoint === 'actions/runs/223/attempts/2/jobs') return {jobs: [{name: remote.job, head_sha: candidate, conclusion: 'success'}]};
    if (endpoint === 'pulls/4') return {number: 4, state: 'open', base: {ref: 'main', sha, repo: {full_name: repo}},
      head: {sha: remote.pullHead, ref: 'probe', repo: {full_name: repo}}};
    throw new Error('unexpected endpoint: ' + endpoint);
  }
  const service = projectLifecycle(store, {request, health: async () => health, readOperations: async () => [],
    readWriters: async () => writers, readChange: async change => pulls.get(change.path),
    submit: async change => {
      if (!pulls.has(change.path)) {
        writes.push(change);
        pulls.set(change.path, {repository: change.repository, path: change.path, number: writes.length, state: 'open'});
      }
      return pulls.get(change.path);
    }});
  return {filename, service, store, files, remote, request, pulls, writes, setWriters: next => { writers = next; }};
}

test('managed admission toggles new Issue work and preserves original reservations through pause and exit', async t => {
  const {filename, store, service, writes} = await fixture(t);
  const {repository} = profile;
  const plan = await service.planOnboard(profile);
  await service.apply(plan.id);
  assert.throws(() => service.setIssuePolicy(repository, 'required'), /接入验收/);
  await service.verify(repository, 4, candidate);
  assert.equal(await projectIssueMode(profile, {filename}), 'off');
  const operation = id => ({id, workflowId: id, type: 'issueTaskIntake'});
  await assert.rejects(admitProjectTask(profile, operation('racing'), {filename, issueMode:'off', health: async () => {
    service.setIssuePolicy(repository, 'required');
    return health;
  }}), /准入设置已变化/);
  assert.equal(store.operation(repository, 'racing'), null);
  assert.equal(await projectIssueMode(profile, {filename}), 'required');
  const pin = await admitProjectTask(profile, operation('original'), {filename, issueMode:'required', health:async () => health});
  service.setIssuePolicy(repository, 'off');
  assert.equal(await projectIssueMode({...profile, issueAdmission:'required'}, {filename}), 'off');
  await service.pause(repository);
  assert.deepEqual(await admitProjectTask(profile, operation('original'), {filename}), pin);
  await assert.rejects(admitProjectTask(profile, operation('blocked'), {filename, issueMode:'off'}), /暂停接单/);
  await assert.rejects(service.planOffboard(repository), /仍有在途任务/);
  store.transaction(() => {
    store.putOperation(repository, {...store.operation(repository, 'original'), state:'done'});
  });
  const exit = await service.planOffboard(repository);
  assert.equal((await service.apply(exit.id)).state, 'removed');
  assert.throws(() => service.setIssuePolicy(repository, 'required'), /接入验收/);
  assert.deepEqual(store.operation(repository, 'original').managed, pin);
  const rejoin = await service.planOnboard(profile);
  await service.apply(rejoin.id);
  await service.verify(repository, 4, candidate);
  assert.equal(await projectIssueMode(profile, {filename}), 'off');
  assert.deepEqual(writes, []);
});

test('activation rechecks the registry uninstall lease after external readiness checks', async t => {
  const {store, service, request} = await fixture(t);
  const {repository} = profile;
  const plan = await service.planOnboard(profile);
  await service.apply(plan.id);
  let leaseId;
  const lifecycle = projectLifecycle(store, {request, health: async () => {
    leaseId ??= store.acquireInjectionLease({intent: 'uninstall', repository}).leaseId;
    return health;
  }});
  await assert.rejects(lifecycle.verify(repository, 4, candidate), {code: 'uninstall-active'});
  assert.equal(store.get(repository).state, 'installing');
  store.releaseInjectionLease(leaseId);
  ({leaseId} = store.acquireInjectionLease({intent: 'uninstall', repository: 'example/shared-source'}));
  store.requireInjectionRecovery(leaseId);
  await assert.rejects(lifecycle.verify(repository, 4, candidate), {code: 'uninstall-recovery-required'});
  assert.equal(store.get(repository).state, 'installing');
  store.releaseInjectionLease(leaseId);
  assert.equal((await service.verify(repository, 4, candidate)).state, 'active');
});

test('each project keeps its own allowlist and every new Issue task pins the setting at registration', async t => {
  const {filename, store, service} = await fixture(t);
  const {repository} = profile;
  const plan = await service.planOnboard(profile);
  await service.apply(plan.id);
  assert.throws(() => service.setPathAllowlist(repository, true, 'README.md'), /接入验收/);
  await service.verify(repository, 4, candidate);
  const intake = issue => {
    const id = issueTaskId(repository, issue) + '-intake';
    return {id, workflowId: id, type: 'issueTaskIntake'};
  };
  const admit = (operation, options = {}) =>
    admitProjectTask(profile, operation, {filename, health: async () => health, ...options});
  const registered = operation => store.operation(repository, operation.id).managed;
  const pinned = managed => matchesPathPolicyBinding(managed.pathPolicy, repository,
    managed.pathPolicy.taskId, managed.pathPolicy.digest);

  // 未配置过的项目不改登记：新工单固定为一般路径模式，没有项目规则时平台规则仍然生效。
  const open = await admit(intake(17));
  assert.equal(open.pathPolicy.mode, 'open');
  assert.deepEqual(open.pathPolicy.rules, []);
  assert.equal('allowlist' in open.pathPolicy, false);
  assert.equal(pinned(open), true);
  assert.equal(store.get(repository).pathAllowlist, undefined);

  // 启用空名单或含无效路径的名单被拒，原设置不被覆盖。
  assert.throws(() => service.setPathAllowlist(repository, true, ' \n'), /清单不能为空/);
  assert.throws(() => service.setPathAllowlist(repository, true, 'src/main.mjs\n../outside.mjs'), /无效路径「\.\.\/outside\.mjs」/);
  assert.throws(() => service.setPathAllowlist(repository, true, '.github/workflows/ci.yml'), /无效路径/);
  assert.throws(() => service.setPathAllowlist(repository, 'yes', ''), /开关须为 on 或 off/);
  assert.equal(store.get(repository).pathAllowlist, undefined);

  service.setPathAllowlist(repository, true, 'test/new.test.mjs\nsrc/main.mjs\ntest/new.test.mjs');
  const strict = await admit(intake(18));
  assert.equal(strict.pathPolicy.mode, 'strict');
  assert.deepEqual(strict.pathPolicy.allowlist, ['src/main.mjs', 'test/new.test.mjs']);
  assert.equal(pinned(strict), true);
  // 开启白名单不改变接入清单身份。
  assert.equal(store.get(repository).profileDigest, undefined);
  assert.deepEqual(store.get(repository).profile, profile);

  // 编辑只影响之后登记的工单；已登记的工单续办时读回原快照，敏感路径策略另行保存。
  service.setPathAllowlist(repository, true, 'docs/only.md');
  assert.deepEqual(await admit(intake(18)), strict);
  service.setPathAllowlist(repository, false);
  assert.deepEqual(store.get(repository).pathAllowlist, {enabled: false, paths: ['docs/only.md']});
  const relaxed = await admit(intake(19));
  assert.equal(relaxed.pathPolicy.mode, 'open');
  const sensitive = {rules: [{id: 'project.private', path: 'private/'}]};
  service.setPathPolicy(repository, sensitive);
  const configured = parsePathPolicy(repository, sensitive);
  const guarded = await admit(intake(20));
  assert.equal(guarded.pathPolicy.mode, 'open');
  assert.deepEqual(guarded.pathPolicy.rules, configured.rules);
  assert.deepEqual(await admit(intake(18)), strict);
  assert.deepEqual(registered(intake(18)), strict);

  // 模式引入前的登记：续办读回原快照；原登记没有策略的旧 Run 续办时仍不固定策略。
  const earlier = {...intake(21), onboardPlan: store.get(repository).onboardPlan, address: undefined, state: 'reserved',
    managed: {repositoryId: 17, workflowBlob: 'ci-blob',
      pathPolicy: bindPathPolicy(repository, issueTaskId(repository, 21), configured)}};
  store.putOperation(repository, earlier);
  assert.equal('mode' in (await admit(intake(21))).pathPolicy, false);
  assert.equal('pathPolicy' in await admit(intake(22), {legacyIntake: true}), false);
  assert.equal('pathPolicy' in registered(intake(22)), false);

  await service.pause(repository);
  service.setPathAllowlist(repository, false, 'README.md');
  assert.deepEqual(await admit(intake(18)), strict);
});

test('adopts existing CI only after exact PR and job proof and recognizes drift before new work', async t => {
  const {filename, service, files, remote, request, writes} = await fixture(t);
  const plan = await service.planOnboard(profile);
  assert.equal((await service.apply(plan.id)).state, 'installing');
  const [details] = service.list(profile.repository);
  assert.match(details.profileDigest, /^[a-f0-9]{64}$/);
  assert.equal(details.plans[0].targetBase, sha);
  assert.deepEqual(details.project.profile.allowedPaths, profile.allowedPaths);
  remote.observedRun = sha;
  await assert.rejects(service.verify(profile.repository, 4, candidate), /完整 SHA/);
  remote.observedRun = candidate;
  remote.job = 'different';
  await assert.rejects(service.verify(profile.repository, 4, candidate), /完整 SHA/);
  remote.job = profile.job;
  assert.equal((await service.verify(profile.repository, 4, candidate)).state, 'active');
  assert.equal(writes.length, 0);

  const wiring = async project => ({...health, checks: [(await inspectWiring(project, request)).report]});
  const task = {id: 'task-1', type: 'autoSinglePr', workflowId: 'task-1'};
  const pin = await admitProjectTask(profile, task, {filename, health: wiring});
  assert.equal(pin.workflowBlob, 'ci-blob');
  files.set(workflowFile, file('drifted-ci', originalWorkflow + '# changed'));
  await assert.rejects(admitProjectTask(profile, {...task, id: 'task-2'}, {filename, health: wiring}), /内容已变化/);
  await service.pause(profile.repository);
  assert.deepEqual(await admitProjectTask(profile, task, {filename, health: wiring}), pin);
  await assert.rejects(service.planOffboard(profile.repository), /仍有在途/);
});

test('install and cleanup collect separate target and control PRs while retaining manually modified CI', async t => {
  const f = await fixture(t, {workflow: null});
  const {files, service, pulls, writes, setWriters} = f;
  const plan = await service.planOnboard(profile, {nodeVersion: '24', control: {repository: 'example/control', branch: 'main'}});
  assert.equal(plan.workflowChange.before, null);
  assert.match(plan.workflowChange.after, /npm ci --ignore-scripts/);
  assert.match(plan.workflowChange.after, /merge_group:/);
  assert.match(plan.workflowChange.after, /delivery-verification-\$GITHUB_RUN_ID-\$GITHUB_RUN_ATTEMPT/);
  const staged = await service.apply(plan.id);
  const waiting = await inspectWiring(staged, f.request);
  assert.equal(waiting.report.status, 'blocked');
  assert.deepEqual(waiting.report.evidence, {baseSha: sha, workflowBlob: null, workflowPath: workflowFile});
  await assert.rejects(service.pause(profile.repository), /引导 PR 仍开放/);
  await service.apply(plan.id);
  assert.deepEqual(writes.map(change => change.repository), ['example/target', 'example/control']);
  files.set(workflowFile, file('ci-installed', plan.workflowChange.after));
  files.set(plan.profileChange.path, file('profile-installed', plan.profileChange.after));
  await assert.rejects(service.verify(profile.repository, 4, candidate), /引导 PR/);
  for (const receipt of pulls.values()) receipt.state = 'merged';
  f.remote.noReceipt = true;
  await assert.rejects(service.verify(profile.repository, 4, candidate), /交付验证回执/);
  f.remote.noReceipt = false;
  assert.equal((await service.verify(profile.repository, 4, candidate)).state, 'active');

  await service.pause(profile.repository);
  setWriters([{id: 'claim', type: 'writer', state: 'held', workflowId: 'existing'}]);
  await assert.rejects(service.planOffboard(profile.repository), /写入占用/);
  setWriters([]);
  files.set(workflowFile, file('ci-edited', plan.workflowChange.after + '# human change\n'));
  const removal = await service.planOffboard(profile.repository);
  assert.deepEqual(removal.changes.map(change => change.path), [plan.profileChange.path]);
  assert.equal(removal.retained[0].path, workflowFile);
  pulls.delete(plan.profileChange.path);
  assert.equal((await service.apply(removal.id)).state, 'removing');
  pulls.get(plan.profileChange.path).state = 'merged';
  files.delete(plan.profileChange.path);
  assert.equal((await service.apply(removal.id)).state, 'removed');
  assert.equal((await service.apply(plan.id)).state, 'removed');
});

test('operator confirmation binds an approved plan to its repository before any write', async t => {
  const {service, store, writes} = await fixture(t, {workflow: null});
  const plan = await service.planOnboard(profile, {nodeVersion: '24'});
  await assert.rejects(service.apply(plan.id, 'example/other'), /仓库与原计划不符/);
  assert.equal(store.get(profile.repository), null);
  assert.equal(writes.length, 0);
  assert.equal((await service.apply(plan.id, profile.repository)).state, 'installing');
  assert.equal(writes.length, 1);
});

test('onboard and offboard preserve previously adopted CI', async t => {
  const {service, writes} = await fixture(t);
  const first = await service.planOnboard(profile);
  await service.apply(first.id);
  await service.verify(profile.repository, 4, candidate);
  await service.pause(profile.repository);
  const removal = await service.planOffboard(profile.repository);
  assert.equal(removal.retained[0].reason, 'reused');
  assert.deepEqual(removal.changes, []);
  assert.equal((await service.apply(removal.id)).state, 'removed');
  const next = await service.planOnboard(profile);
  assert.notEqual(first.id, next.id);
  assert.equal((await service.apply(next.id)).state, 'installing');
  assert.equal(writes.length, 0);
});

test('pausing during live readiness validation prevents a new reservation', async t => {
  const {filename, service, store} = await fixture(t);
  await service.apply((await service.planOnboard(profile)).id);
  await service.verify(profile.repository, 4, candidate);
  const result = admitProjectTask(profile, {id: 'new', type: 'autoSinglePr', workflowId: 'new'},
    {filename, health: async () => { await service.pause(profile.repository); return health; }});
  await assert.rejects(result, /暂停接单/);
  assert.equal(store.operations(profile.repository).length, 0);
});

test('candidate workflow parser detects wrong event, branch, update trigger and job', () => {
  assert.equal(inspectWorkflow(originalWorkflow, profile), null);
  assert.match(inspectWorkflow(originalWorkflow.replace('pull_request', 'push'), profile), /事件/);
  assert.match(inspectWorkflow(originalWorkflow.replace('pull_request', '{pull_request: {branches: [release]}}'), profile), /分支过滤/);
  assert.match(inspectWorkflow(originalWorkflow.replace('pull_request', '{pull_request: {types: [opened]}}'), profile), /候选更新/);
  assert.match(inspectWorkflow(originalWorkflow.replace('name: required job', 'name: other'), profile), /job/);
});

test('recovers a lost PR response without repeating a managed GitHub mutation', async () => {
  let branch;
  let branchTip;
  let pull;
  const mutations = [];
  const change = {repository: profile.repository, repositoryId: 17, baseBranch: 'main', baseSha: sha,
    path: workflowFile, before: null, after: originalWorkflow};
  async function request(repo, endpoint, ...args) {
    assert.equal(repo, profile.repository);
    if (!endpoint) return {full_name: repo, id: 17};
    if (endpoint.startsWith('pulls?')) return pull ? [pull] : [];
    if (endpoint === 'git/ref/heads/main') return {ref: 'refs/heads/main', object: {type: 'commit', sha}};
    if (endpoint.startsWith('git/ref/heads/')) {
      if (!branch) throw request404();
      return {ref: 'refs/heads/' + branch, object: {type: 'commit', sha: branchTip}};
    }
    if (args[0] === '--method') {
      const fields = Object.fromEntries(args.filter((value, index) => index > 1 && index % 2 === 1)
        .map(entry => [entry.split('=')[0], entry.slice(entry.indexOf('=') + 1)]));
      mutations.push([args[1], endpoint]);
      if (endpoint === 'git/refs') {
        branch = fields.ref.slice('refs/heads/'.length);
        branchTip = sha;
        return {};
      }
      if (endpoint === 'contents/' + workflowFile) {
        assert.equal(Buffer.from(fields.content, 'base64').toString(), originalWorkflow);
        branchTip = candidate;
        return {};
      }
      if (endpoint === 'pulls') {
        pull = {number: 9, state: 'open', body: fields.body, base: {ref: 'main'},
          head: {sha: candidate, ref: branch, repo: {full_name: repo}}};
        throw new Error('response lost');
      }
    }
    if (endpoint.startsWith('contents/')) {
      if (endpoint.endsWith(candidate)) return file('added', originalWorkflow);
      throw request404();
    }
    if (endpoint === 'compare/main...' + candidate) return {files: [{filename: workflowFile, status: 'added'}]};
    if (endpoint === 'pulls/9') return pull;
    throw new Error('unexpected endpoint: ' + endpoint);
  }
  assert.equal((await submitProjectChange(change, 'c'.repeat(64), request)).number, 9);
  assert.equal((await submitProjectChange(change, 'c'.repeat(64), request)).number, 9);
  assert.equal(mutations.length, 3);
});

test('recent candidate failure is visible while incompatible merge configuration blocks admission', async t => {
  const f = await fixture(t);
  const plan = await f.service.planOnboard(profile);
  const registered = await f.service.apply(plan.id);
  const repo = {full_name: profile.repository, id: 17, permissions: {push: true}, allow_merge_commit: true};
  const branch = {name: 'main', protected: true};
  let rules = [];
  let associatedPulls;
  async function request(repository, endpoint) {
    if (!endpoint) return repo;
    if (endpoint === 'branches/main') return branch;
    if (endpoint === 'rules/branches/main') return rules;
    if (endpoint === 'branches/main/protection') throw request404();
    if (endpoint.startsWith('actions/runs?')) return {workflow_runs: []};
    if (endpoint.startsWith('issues?') || endpoint.startsWith('pulls?')) return [];
    if (endpoint.startsWith('actions/workflows/ci.yml/runs?') && associatedPulls) {
      const {workflow_runs} = await f.request(repository, endpoint);
      return {workflow_runs: [{...workflow_runs[0], pull_requests: []}]};
    }
    if (endpoint === 'commits/' + candidate + '/pulls') return associatedPulls;
    if (endpoint === 'actions/runs/223/attempts/2/jobs') {
      return {jobs: [{name: profile.job, head_sha: candidate, conclusion: 'failure'}]};
    }
    return f.request(repository, endpoint);
  }
  const inspect = () => projectHealth(registered, {
    request, findOrca: async () => ({}), inspectTemporal: async () => ({name: 'Temporal', status: 'pass'}),
    inspectSender: async () => ({name: '4330 唤醒发件身份', status: 'unknown', detail: 'sender-unavailable'}),
  });
  const healthy = await inspect();
  assert.equal(healthy.checks.find(check => check.name === '4330 唤醒发件身份').blocking, false);
  assert.equal(healthy.checks.find(check => check.name === '项目 CI').status, 'failed');
  assert.equal(healthy.checks.some(isReadinessBlocker), false);
  const pull = await f.request(profile.repository, 'pulls/4');
  associatedPulls = [{...pull, head: {...pull.head, sha}}];
  assert.equal((await inspect()).checks.find(check => check.name === '项目 CI').status, 'unknown');
  associatedPulls = [pull];
  assert.equal((await inspect()).checks.find(check => check.name === '项目 CI').status, 'failed');
  associatedPulls = [pull, {...pull, number: 5, base: {...pull.base, ref: 'other'}}];
  assert.equal((await inspect()).checks.find(check => check.name === '项目 CI').status, 'unknown');
  rules = [{type: 'required_linear_history'}];
  const blocked = await inspect();
  assert.match(blocked.checks.find(isReadinessBlocker).detail, /线性历史/);
});

test('failed publication stays outstanding until successful delivery or explicit discard', async t => {
  const {service, store} = await fixture(t);
  await service.apply((await service.planOnboard(profile)).id);
  await service.verify(profile.repository, 4, candidate);
  const repository = profile.repository;
  const source = {id:'slices', type:'parallelSliceCollection', workflowId:'slices',
    runId:'source-run', state:'awaiting-publication'};
  const publication = {id:'publish', type:'slicePrDelivery', workflowId:'publish',
    sourceWorkflowId:source.workflowId, sourceRunId:source.runId, state:'done'};
  store.putOperation(repository, source);
  await service.pause(repository);
  for (const result of [publication, {...publication, publicationMerged:false},
    {...publication, publicationMerged:true, sourceRunId:'other-run'}]) {
    store.putOperation(repository, result);
    await assert.rejects(service.planOffboard(repository), /待发布切片/);
    assert.equal(store.operation(repository, source.id).state, 'awaiting-publication');
  }
  store.putOperation(repository, {...publication, publicationMerged:true});
  assert.equal((await service.planOffboard(repository)).kind, 'offboard');
  assert.equal(store.operation(repository, source.id).publication, publication.workflowId);
});

test('paused projects resume original writers and admit only publication of their bound slices despite CI drift', async t => {
  const {service, store, filename} = await fixture(t);
  await service.apply((await service.planOnboard(profile)).id);
  const active = await service.verify(profile.repository, 4, candidate);
  const repository = profile.repository;
  const ready = async () => health;
  const writer = {id:'original-writer', type:'writer', workflowId:'slices'};
  const pin = await admitProjectTask(profile, writer, {filename, health:ready});
  store.putOperation(repository, {id:'slices', workflowId:'slices', runId:'source-run', type:'parallelSliceCollection',
    state:'awaiting-publication', onboardPlan:active.onboardPlan, address:process.env.TEMPORAL_ADDRESS});
  await service.pause(repository);
  const drift = async () => ({...health, checks:[{name:'项目接入',status:'blocked',detail:'CI 漂移'}]});
  const args = {filename, health:drift};
  assert.deepEqual(await admitProjectTask(profile, writer, args), pin);
  await assert.rejects(admitProjectTask(profile, {...writer, id:'new-writer'}, args), /暂停接单/);
  const publish = {id:'publish', workflowId:'publish', type:'slicePrDelivery', sourceWorkflowId:'slices', sourceRunId:'source-run'};
  await assert.rejects(admitProjectTask(profile, {...publish, sourceRunId:'other-run'}, args), /暂停接单/);
  assert.deepEqual(await admitProjectTask(profile, publish, args), pin);
});

test('offboarding retains a file edited after the cleanup plan was generated', async t => {
  const {service, files, pulls, writes} = await fixture(t, {workflow:null});
  const onboarding = await service.planOnboard(profile, {nodeVersion:'24'});
  await service.apply(onboarding.id);
  files.set(workflowFile, file('original-ci', onboarding.workflowChange.after));
  pulls.get(workflowFile).state = 'merged';
  await service.verify(profile.repository, 4, candidate);
  await service.pause(profile.repository);
  const removal = await service.planOffboard(profile.repository);
  assert.equal(removal.changes[0].path, workflowFile);
  pulls.delete(workflowFile);
  files.set(workflowFile, file('human-edit', onboarding.workflowChange.after + '# maintain separately\n'));
  const result = await service.apply(removal.id);
  assert.equal(result.state, 'removed');
  assert.equal(writes.length, 1);
  assert.deepEqual(result.retained, [{repository:profile.repository, path:workflowFile,
    sha:'human-edit', reason:'changed-after-plan'}]);
});

test('已有项目只在显式核对新 workflow blob 与当前真实 PR 回执后更新登记', async t => {
  const f = await fixture(t, {workflow: null});
  const plan = await f.service.planOnboard(profile, {nodeVersion: '24'});
  await f.service.apply(plan.id);
  const fresh = 'e'.repeat(40);
  f.files.set(workflowFile, file('initial-ci', plan.workflowChange.after));
  for (const receipt of f.pulls.values()) receipt.state = 'merged';
  await assert.rejects(f.service.verify(profile.repository, 4, candidate, {workflowBlob: fresh}), /已验收的项目/);
  await f.service.verify(profile.repository, 4, candidate);
  f.files.set(workflowFile, file(fresh, plan.workflowChange.after + '# approved revision\n'));
  const verify = blob => f.service.verify(profile.repository, 4, candidate, {workflowBlob: blob});
  await assert.rejects(verify(undefined), /内容已变化/);
  await assert.rejects(verify('a'.repeat(40)), /内容已变化/);
  f.remote.noReceipt = true;
  await assert.rejects(verify(fresh), /验证回执/);
  assert.equal(f.store.get(profile.repository).workflowBlob, 'initial-ci');
  f.remote.noReceipt = false;
  assert.equal((await verify(fresh)).workflowBlob, fresh);
  assert.equal((await verify(undefined)).workflowBlob, fresh);
});

test('Node 接入引导模板在重测时显式合并远端最新目标分支且不依赖 refs/pull/<PR>/merge', async t => {
  const f = await fixture(t, {workflow: null});
  const plan = await f.service.planOnboard(profile, {nodeVersion: '24'});
  const yamlText = plan.workflowChange.after;
  assert.equal(inspectWorkflow(yamlText, profile), null);
  assert.doesNotMatch(yamlText, /refs\/pull\//);
  const parsed = parseYaml(yamlText);
  const steps = parsed.jobs.required.steps;
  const prepareStep = steps.find(step => step.id === 'prepare');
  const verifyStep = steps.find(step => step.id === 'verify');
  assert.ok(prepareStep && verifyStep);
  assert.match(prepareStep.if, /github\.event_name == 'pull_request' && github\.run_attempt > 1/);

  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-template-rerun-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const remoteDir = path.join(root, 'remote.git');
  const seedDir = path.join(root, 'seed');
  const workDir = path.join(root, 'work');
  const gitIn = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args],
    {cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']}).trim();

  gitIn(root, 'init', '--bare', remoteDir);
  gitIn(remoteDir, 'config', 'uploadpack.allowReachableSHA1InWant', 'true');
  gitIn(root, 'clone', remoteDir, seedDir);
  gitIn(seedDir, 'checkout', '-b', 'main');
  writeFileSync(path.join(seedDir, 'shared.txt'), 'base-v0\n');
  writeFileSync(path.join(seedDir, 'lib.mjs'), 'export const n = 1;\n');
  gitIn(seedDir, 'add', '.');
  gitIn(seedDir, 'commit', '-m', 'base0');
  const base0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'main');

  gitIn(seedDir, 'checkout', '-b', 'feat', base0);
  writeFileSync(path.join(seedDir, 'shared.txt'), 'candidate-change\n');
  writeFileSync(path.join(seedDir, 'check.mjs'), 'import { n } from "./lib.mjs";\nif (n !== 1) process.exit(1);\n');
  gitIn(seedDir, 'add', '.');
  gitIn(seedDir, 'commit', '-m', 'candidate');
  const headSha = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'feat');

  gitIn(seedDir, 'checkout', '--detach', base0);
  gitIn(seedDir, 'merge', '--no-ff', headSha, '-m', 'initial snapshot');
  const merged0 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', `${merged0}:refs/pull/4/merge`);

  // Advance main cleanly.
  gitIn(seedDir, 'checkout', 'main');
  writeFileSync(path.join(seedDir, 'extra.txt'), 'advanced\n');
  gitIn(seedDir, 'add', 'extra.txt');
  gitIn(seedDir, 'commit', '-m', 'base1');
  const base1 = gitIn(seedDir, 'rev-parse', 'HEAD');
  gitIn(seedDir, 'push', 'origin', 'main');

  gitIn(root, 'clone', remoteDir, workDir);
  gitIn(workDir, 'fetch', 'origin', 'refs/pull/4/merge');
  gitIn(workDir, 'checkout', '--detach', merged0);

  // Attempt 1 keeps existing checkout + verify semantics (no prepare step).
  const attempt1Out = path.join(root, 'attempt1.out');
  execFileSync('bash', ['-c', verifyStep.run], {
    cwd: workDir,
    env: {
      ...process.env,
      GITHUB_REPOSITORY: profile.repository,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_RUN_ID: '88',
      GITHUB_RUN_ATTEMPT: '1',
      GITHUB_SHA: merged0,
      TESTED_SHA: merged0,
      HEAD_SHA: headSha,
      BASE_SHA: base0,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: attempt1Out,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(readFileSync(attempt1Out, 'utf8'),
    `artifact=delivery-verification-88-1-${headSha}-${base0}-${merged0}\n`);

  // Attempt 2: prepare merges latest main (base1) + headSha, test passes, verify records receipt.
  const prepareOut = path.join(root, 'prepare.out');
  const verifyOut = path.join(root, 'verify.out');
  execFileSync('bash', ['-c', prepareStep.run], {
    cwd: workDir,
    env: {...process.env, BASE_REF: 'main', HEAD_SHA: headSha, GITHUB_OUTPUT: prepareOut},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = Object.fromEntries(readFileSync(prepareOut, 'utf8').trim().split('\n').map(line => line.split('=')));
  assert.equal(out.base, base1);
  assert.equal(gitIn(workDir, 'show', '-s', '--format=%P', 'HEAD'), `${base1} ${headSha}`);
  execFileSync(process.execPath, [path.join(workDir, 'check.mjs')], {cwd: workDir});
  execFileSync('bash', ['-c', verifyStep.run], {
    cwd: workDir,
    env: {
      ...process.env,
      GITHUB_REPOSITORY: profile.repository,
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_RUN_ID: '88',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_SHA: merged0,
      TESTED_SHA: out.commit,
      HEAD_SHA: headSha,
      BASE_SHA: out.base,
      RUNNER_TEMP: root,
      GITHUB_OUTPUT: verifyOut,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const receipt = JSON.parse(readFileSync(path.join(root, 'delivery-verification.json'), 'utf8'));
  assert.deepEqual([receipt.headSha, receipt.baseSha, receipt.testedSha, receipt.status],
    [headSha, base1, out.commit, 'passed']);
  assert.equal(readFileSync(verifyOut, 'utf8'),
    `artifact=delivery-verification-88-2-${headSha}-${base1}-${out.commit}\n`);

  // Incompatible non-conflicting change on main fails check.mjs on merged tree.
  gitIn(seedDir, 'checkout', 'main');
  writeFileSync(path.join(seedDir, 'lib.mjs'), 'export const n = 2;\n');
  gitIn(seedDir, 'commit', '-am', 'break check');
  gitIn(seedDir, 'push', 'origin', 'main');
  gitIn(workDir, 'checkout', '--detach', merged0);
  writeFileSync(prepareOut, '');
  execFileSync('bash', ['-c', prepareStep.run], {
    cwd: workDir,
    env: {...process.env, BASE_REF: 'main', HEAD_SHA: headSha, GITHUB_OUTPUT: prepareOut},
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.throws(() => execFileSync(process.execPath, [path.join(workDir, 'check.mjs')], {cwd: workDir}));

  // Conflicting change on main causes prepare step to fail directly.
  gitIn(seedDir, 'checkout', 'main');
  writeFileSync(path.join(seedDir, 'shared.txt'), 'conflict-on-base\n');
  gitIn(seedDir, 'commit', '-am', 'conflict');
  gitIn(seedDir, 'push', 'origin', 'main');
  gitIn(workDir, 'checkout', '--detach', merged0);
  const conflictOut = path.join(root, 'conflict.out');
  assert.throws(() => execFileSync('bash', ['-c', prepareStep.run], {
    cwd: workDir,
    env: {...process.env, BASE_REF: 'main', HEAD_SHA: headSha, GITHUB_OUTPUT: conflictOut},
    stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.equal(existsSync(conflictOut), false);
});

test('在途交付按登记库刷新已验收 workflowBlob，未验收漂移与候选漂移转 block-for-human，瞬态读错转 read-unavailable', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xieshu-workflow-blob-refresh-'));
  const prevPath = process.env.PATH;
  const prevOrca = process.env.ORCA_CLI_COMMAND;
  const prevState = process.env.XIESHU_TEST_GH_STATE;
  t.after(async () => {
    process.env.PATH = prevPath;
    if (prevOrca === undefined) delete process.env.ORCA_CLI_COMMAND;
    else process.env.ORCA_CLI_COMMAND = prevOrca;
    if (prevState === undefined) delete process.env.XIESHU_TEST_GH_STATE;
    else process.env.XIESHU_TEST_GH_STATE = prevState;
    await rm(root, {recursive: true, force: true});
  });

  const repository = profile.repository;
  const issue = 443;
  const threadId = issueTaskId(repository, issue);
  const workflowId = threadId + '-intake';
  const runId = 'run-blob-refresh-443';
  const branch = 'xieshu/' + threadId;
  const sessionId = 'session-blob-443';
  const workspaceIdentity = 'wt2:local:blob-443';
  const profileDigestValue = projectDigest(profile);
  const pathPolicy = bindPathPolicy(repository, threadId, {rules: [], exceptions: []}, {mode: 'open'});
  const blobA = 'a'.repeat(40);
  const blobB = 'b'.repeat(40);
  const blobC = 'c'.repeat(40);
  const testedSha = 'd'.repeat(40);

  const repoDir = path.join(root, 'repo');
  const stateRoot = path.join(root, 'state');
  const binDir = path.join(root, 'bin');
  await mkdir(repoDir, {recursive: true});
  await mkdir(stateRoot, {recursive: true});
  await mkdir(binDir, {recursive: true});
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
    '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', ...args], {cwd: repoDir, encoding: 'utf8'}).trim();
  git('init', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  await writeFile(path.join(repoDir, 'a.txt'), '1\n');
  git('add', 'a.txt');
  git('commit', '-m', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  git('checkout', '-b', branch);
  await writeFile(path.join(repoDir, 'a.txt'), '2\n');
  git('add', 'a.txt');
  git('commit', '-m', 'candidate');
  const headSha = git('rev-parse', 'HEAD');
  const tree = await realpath(repoDir);

  const stateFile = path.join(root, 'gh-state.json');
  const ghPath = path.join(binDir, 'gh');
  const orcaPath = path.join(binDir, 'orca');
  await writeFile(orcaPath, `#!/usr/bin/env node
const cfg = JSON.parse(require('node:fs').readFileSync(process.env.XIESHU_TEST_GH_STATE, 'utf8'));
process.stdout.write(JSON.stringify({ok: true, result: {worktree: {
  id: 'wt-443', identity: {key: cfg.workspaceIdentity}, repoId: 'repo-443',
  projectId: 'github:' + cfg.repository, path: cfg.tree, branch: 'refs/heads/' + cfg.branch, head: cfg.headSha,
}}}));
`);
  await chmod(orcaPath, 0o755);
  await writeFile(ghPath, `#!/usr/bin/env node
const fs = require('node:fs');
const cfg = JSON.parse(fs.readFileSync(process.env.XIESHU_TEST_GH_STATE, 'utf8'));
const endpoint = process.argv.slice(2).find(a => a.startsWith('repos/'));
const prefix = 'repos/' + cfg.repository;
const fail = msg => { process.stderr.write(msg); process.exit(1); };
const ok = v => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (endpoint === prefix + '/pulls/7') {
  ok({
    number: 7, state: 'open', merged: false,
    head: {sha: cfg.headSha, ref: cfg.branch, repo: {full_name: cfg.repository}},
    base: {ref: 'main', repo: {full_name: cfg.repository}},
    body: '<!-- xieshu-v2-pilot ' + cfg.threadId + ' -->',
  });
}
if (cfg.failWorkflowRead && (endpoint === prefix || endpoint.startsWith(prefix + '/git/ref/') ||
    endpoint.startsWith(prefix + '/contents/') || endpoint === prefix + '/actions/workflows/ci.yml')) {
  fail('gh: Internal Server Error (HTTP 500)');
}
if (cfg.failMetadata500 && endpoint === prefix + '/actions/workflows/ci.yml') {
  fail('gh: Internal Server Error (HTTP 500)');
}
if (cfg.repo404 && endpoint === prefix) fail('gh: Not Found (HTTP 404)');
if (endpoint === prefix) ok({full_name: cfg.repository, id: cfg.repoId});
if (endpoint === prefix + '/git/ref/heads/main') ok({ref: 'refs/heads/main', object: {type: 'commit', sha: cfg.baseSha}});
if (endpoint === prefix + '/contents/.github/workflows/ci.yml?ref=' + cfg.baseSha) {
  if (cfg.baseEntry === '404') fail('gh: Not Found (HTTP 404)');
  if (cfg.baseEntry === 'dir') ok([{type: 'file', name: 'nested.yml', sha: cfg.baseBlob}]);
  ok({type: 'file', encoding: 'base64', sha: cfg.baseBlob, content: Buffer.from('on: pull_request\\n').toString('base64')});
}
if (endpoint === prefix + '/contents/.github/workflows/ci.yml?ref=' + cfg.headSha) {
  if (cfg.candidateEntry === '404') fail('gh: Not Found (HTTP 404)');
  if (cfg.candidateEntry === 'dir') ok([{type: 'file', name: 'nested.yml', sha: cfg.candidateBlob}]);
  if (cfg.candidateEntry === 'symlink') ok({type: 'symlink', target: 'other.yml', sha: cfg.candidateBlob});
  ok({type: 'file', encoding: 'base64', sha: cfg.candidateBlob, content: Buffer.from('on: pull_request\\n').toString('base64')});
}
if (endpoint === prefix + '/actions/workflows/ci.yml') {
  if (cfg.workflowMetadata404) fail('gh: Not Found (HTTP 404)');
  ok({state: cfg.workflowState, path: '.github/workflows/ci.yml'});
}
if (endpoint.startsWith(prefix + '/actions/workflows/ci.yml/runs?')) {
  ok({workflow_runs: [{
    id: 223, workflow_id: 91, run_attempt: 1, head_sha: cfg.headSha,
    head_repository: {full_name: cfg.repository}, head_branch: cfg.branch,
    event: 'pull_request', pull_requests: [{number: 7, base: {ref: 'main', sha: cfg.baseSha}, head: {ref: cfg.branch, sha: cfg.headSha}}],
    status: 'completed', conclusion: 'success', html_url: 'https://github.com/example/target/actions/runs/223',
  }]});
}
if (endpoint === prefix + '/actions/runs/223/attempts/1/jobs') ok({jobs: [{name: 'required job', head_sha: cfg.headSha, conclusion: 'success'}]});
if (endpoint.startsWith(prefix + '/actions/runs/223/artifacts')) {
  ok({artifacts: [{id: 1, expired: false, workflow_run: {id: 223, head_sha: cfg.headSha},
    name: ['delivery-verification', 223, 1, cfg.headSha, cfg.baseSha, cfg.testedSha].join('-')}]});
}
if (endpoint === prefix + '/commits/' + cfg.testedSha) ok({sha: cfg.testedSha, parents: [{sha: cfg.baseSha}, {sha: cfg.headSha}]});
if (endpoint === prefix + '/branches/main') ok({commit: {sha: cfg.baseSha}});
fail('unexpected: ' + endpoint);
`);
  await chmod(ghPath, 0o755);
  process.env.PATH = binDir + path.delimiter + process.env.PATH;
  process.env.ORCA_CLI_COMMAND = orcaPath;
  process.env.XIESHU_TEST_GH_STATE = stateFile;

  const registry = path.join(root, 'registry.sqlite');
  const managed = {repositoryId: 17, workflowBlob: blobA, pathPolicy};
  const writeRegistry = projectRow => {
    const db = openProjectStore(registry);
    try {
      db.put(projectRow);
      db.putOperation(repository, {id: workflowId, workflowId, type: 'issueTaskIntake', engineVersion: 'v2',
        onboardPlan: 'plan-1', state: 'reserved', runId, managed});
    } finally { db.close(); }
  };
  writeRegistry({profile, state: 'active', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'});

  const taskInput = {workflowId: threadId, repository, issue, baseBranch: 'main', branch, baseSha,
    profileDigest: profileDigestValue, pathPolicyDigest: pathPolicy.digest, pathMode: pathPolicy.mode,
    sessionId, workspaceIdentity, verifyForMerge: true};
  const taskReceipt = {result: {worktree: {path: tree, branch: 'refs/heads/' + branch, identity: {key: workspaceIdentity}},
    launch: {outcome: {sessionId}}}};
  await bindDeliveryWriter(tree, taskInput, taskReceipt);
  const task = {input: taskInput, receipt: taskReceipt, plan: {operationId: 'plan-op'}};

  t.mock.method(Context, 'current', () => ({
    info: {workflowExecution: {workflowId, runId}},
    heartbeat: () => {},
    cancellationSignal: new AbortController().signal,
  }));

  const activities = issueDeliveryCoreActivities({
    request: {workflowId: threadId, repository, issue, stateRoot, profileDigest: profileDigestValue,
      pathPolicyDigest: pathPolicy.digest, gateManifest: issueDeliveryManifest},
    project: profile,
    managed,
    filename: registry,
    runId,
    attachIssueConversation: async () => {},
  });
  const gate = issueDeliveryManifest.entries.find(e => e.id === 'candidate-verification');
  const gateCtx = {instanceId: runId, stage: 'candidate', round: 1,
    target: {repository, pr: 7, branch, sha: headSha, baseSha, policyDigest: pathPolicy.digest},
    manifestDigest: issueDeliveryManifest.manifestDigest, gate, task};
  const setGh = overrides => writeFile(stateFile, JSON.stringify({
    repository, threadId, branch, baseSha, headSha, testedSha, tree, workspaceIdentity,
    repoId: 17, workflowState: 'active', failWorkflowRead: false, baseBlob: blobB, candidateBlob: blobB, ...overrides,
  }));

  // AC1: active/paused 同 repositoryId + 同 onboardPlan + 同 workflow/job 更新为 blobB 后自动采纳并继续 readCandidateCheck。
  await setGh({baseBlob: blobB, candidateBlob: blobB});
  const passedActive = await activities.evaluateGate(gateCtx);
  assert.equal(passedActive.verdict, 'pass');
  assert.equal(passedActive.receipt.runId, 223);
  // 历史 operations.managed.workflowBlob 保持原值不变。
  const verifyStore = openProjectStore(registry, {readOnly: true});
  try { assert.equal(verifyStore.operation(repository, workflowId).managed.workflowBlob, blobA); }
  finally { verifyStore.close(); }

  writeRegistry({profile, state: 'paused', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'});
  assert.equal((await activities.evaluateGate(gateCtx)).verdict, 'pass');

  // AC2: removed/removing、repositoryId 不符、onboardPlan 变化、workflow/job 变更、非 40 位 hex 均不采纳新 blob 且安全拒绝。
  for (const row of [
    {profile, state: 'removed', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'},
    {profile, state: 'removing', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'},
    {profile, state: 'active', repositoryId: 99, workflowBlob: blobB, onboardPlan: 'plan-1'},
    {profile, state: 'active', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-2'},
    {profile: {...profile, workflow: 'other.yml'}, state: 'active', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'},
    {profile: {...profile, job: 'other job'}, state: 'active', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'},
    {profile, state: 'active', repositoryId: 17, workflowBlob: 'not-a-40-hex-sha', onboardPlan: 'plan-1'},
  ]) {
    writeRegistry(row);
    const blocked = await activities.evaluateGate(gateCtx);
    assert.equal(blocked.verdict, 'block-for-human');
    assert.equal(blocked.reason, 'project-ci-config-drift');
  }

  // AC2: 登记库暂不可读时返回 read-unavailable。
  const missingActivities = issueDeliveryCoreActivities({
    request: {workflowId: threadId, repository, issue, stateRoot, profileDigest: profileDigestValue,
      pathPolicyDigest: pathPolicy.digest, gateManifest: issueDeliveryManifest},
    project: profile,
    managed,
    filename: path.join(root, 'missing-registry.sqlite'),
    runId,
    attachIssueConversation: async () => {},
  });
  const missingResolver = createWorkflowBlobResolver({
    filename: path.join(root, 'missing-registry.sqlite'), repository, operationId: workflowId, project: profile, managed,
  });
  assert.deepEqual(missingResolver(), {status: 'read-unavailable'});
  assert.equal(createWorkflowBlobResolver({filename: undefined, repository, operationId: workflowId, project: profile, managed}), undefined);
  assert.equal((await missingActivities.evaluateGate(gateCtx)).verdict, 'read-unavailable');

  // 恢复有效 active + blobB 行，验证 AC3 / AC4 / AC5。
  writeRegistry({profile, state: 'active', repositoryId: 17, workflowBlob: blobB, onboardPlan: 'plan-1'});

  // AC3: 目标分支未验收变更、停用、删除/改名（Contents 404 + workflow 元数据 404）与非普通文件 -> project-ci-config-drift -> block-for-human。
  await setGh({baseBlob: blobC, candidateBlob: blobC});
  const baseDrift = await activities.evaluateGate(gateCtx);
  assert.equal(baseDrift.verdict, 'block-for-human');
  assert.equal(baseDrift.reason, 'project-ci-config-drift');
  assert.match(baseDrift.summary, /项目 CI 配置漂移/);

  await setGh({baseBlob: blobB, candidateBlob: blobB, workflowState: 'disabled_manually'});
  const disabledDrift = await activities.evaluateGate(gateCtx);
  assert.equal(disabledDrift.verdict, 'block-for-human');
  assert.equal(disabledDrift.reason, 'project-ci-config-drift');

  await setGh({baseBlob: blobB, candidateBlob: blobB, baseEntry: '404', workflowMetadata404: true});
  const deletedWorkflowDrift = await activities.evaluateGate(gateCtx);
  assert.equal(deletedWorkflowDrift.verdict, 'block-for-human');
  assert.equal(deletedWorkflowDrift.reason, 'project-ci-config-drift');

  await setGh({baseBlob: blobB, candidateBlob: blobB, baseEntry: 'dir', workflowMetadata404: true});
  const baseDirDrift = await activities.evaluateGate(gateCtx);
  assert.equal(baseDirDrift.verdict, 'block-for-human');
  assert.equal(baseDirDrift.reason, 'project-ci-config-drift');

  // AC4: 目标分支匹配 blobB 但候选分支为 blobC、缺失、目录或符号链接 -> candidate-workflow-drift -> block-for-human。
  await setGh({baseBlob: blobB, candidateBlob: blobC});
  const candDrift = await activities.evaluateGate(gateCtx);
  assert.equal(candDrift.verdict, 'block-for-human');
  assert.equal(candDrift.reason, 'candidate-workflow-drift');
  assert.match(candDrift.summary, /候选分支 CI 配置与已验收基线不符/);

  for (const candidateEntry of ['404', 'dir', 'symlink']) {
    await setGh({baseBlob: blobB, candidateBlob: blobB, candidateEntry});
    const entryDrift = await activities.evaluateGate(gateCtx);
    assert.equal(entryDrift.verdict, 'block-for-human');
    assert.equal(entryDrift.reason, 'candidate-workflow-drift');
  }

  // AC5: GitHub 瞬态读错、元数据 500 或仓库 404 不可达 -> read-unavailable（不误判为 config-drift）。
  await setGh({baseBlob: blobB, candidateBlob: blobB, failWorkflowRead: true});
  const readErr = await activities.evaluateGate(gateCtx);
  assert.equal(readErr.verdict, 'read-unavailable');
  assert.equal(readErr.reason, 'verification-read-unavailable');

  await setGh({baseBlob: blobB, candidateBlob: blobB, failMetadata500: true});
  assert.equal((await activities.evaluateGate(gateCtx)).verdict, 'read-unavailable');

  await setGh({baseBlob: blobB, candidateBlob: blobB, repo404: true, workflowMetadata404: true});
  assert.equal((await activities.evaluateGate(gateCtx)).verdict, 'read-unavailable');

  // 切片交付同样接入 resolveWorkflowBlob 并将 config-drift 映射为 block-for-human。
  const sliceWorkflowId = 'slice-pr-443';
  const childWorkflowId = sliceWorkflowId + '-1';
  const sliceManifest = sliceDeliveryManifest(0);
  const approvalRoot = path.join(root, 'slice-approvals');
  const childDir = path.join(approvalRoot, childWorkflowId);
  await mkdir(childDir, {recursive: true});
  const realApprovalRoot = await realpath(approvalRoot);
  const sliceDb = openProjectStore(registry);
  try {
    sliceDb.putOperation(repository, {id: sliceWorkflowId, workflowId: sliceWorkflowId, type: 'slicePrDelivery',
      onboardPlan: 'plan-1', state: 'reserved', managed: {repositoryId: 17, workflowBlob: blobA}});
  } finally { sliceDb.close(); }
  const sliceChildRunId = 'slice-child-run-1';
  const sliceGate = sliceManifest.entries.find(e => e.id === 'candidate-verification');
  const sliceTarget = {repository, pr: 7, branch, sha: headSha, baseSha, policyDigest: profileDigestValue, reportId: 'slice:1'};
  const sliceActivities = slicePrActivities({
    request: {
      workflowId: sliceWorkflowId, sourceWorkflowId: 'src-443', sourceRunId: 'src-run-443',
      slices: [{id: 's1', sha: headSha, workspaceIdentity, branch, sessionId}],
      deliveries: [{id: 's1', sha: headSha, input: {
        engineVersion: 'v2', workflowId: childWorkflowId, repository, baseBranch: 'main',
        verifyForMerge: true, workspaceIdentity, branch, baseSha, profileDigest: profileDigestValue,
        maxRepairs: 0, sessionId, gateManifest: sliceManifest, target: sliceTarget,
        sliceDelivery: {mode: 'split', sourceWorkflowId: 'src-443', sourceRunId: 'src-run-443', slices: [{id: 's1', sha: headSha}]},
      }}],
    },
    targets: new Map([['s1', {tree: {path: tree}, resource: {gitDirKey: 'gk-1', repository}}]]),
    project: profile,
    approvalRoot: realApprovalRoot,
    handle: {fetchHistory: async () => ({events: [{childWorkflowExecutionStartedEventAttributes: {
      workflowType: {name: 'deliveryCoreV2'}, workflowExecution: {workflowId: childWorkflowId, runId: sliceChildRunId},
    }}]})},
    runId: 'slice-parent-run-1',
    managed: {repositoryId: 17, workflowBlob: blobA},
    filename: registry,
  });
  t.mock.method(Context, 'current', () => ({
    info: {workflowType: 'deliveryCoreV2', workflowExecution: {workflowId: childWorkflowId, runId: sliceChildRunId}},
    heartbeat: () => {},
    cancellationSignal: new AbortController().signal,
  }));
  const sliceEvalCtx = {instanceId: sliceChildRunId, stage: 'candidate', round: 1,
    target: sliceTarget, manifestDigest: sliceManifest.manifestDigest, gate: sliceGate};
  await setGh({threadId: childWorkflowId, baseBlob: blobB, candidateBlob: blobB});
  assert.equal((await sliceActivities.evaluateGate(sliceEvalCtx)).verdict, 'pass');
  await setGh({threadId: childWorkflowId, baseBlob: blobB, candidateBlob: blobC});
  const sliceDrift = await sliceActivities.evaluateGate(sliceEvalCtx);
  assert.equal(sliceDrift.verdict, 'block-for-human');
  assert.equal(sliceDrift.reason, 'candidate-workflow-drift');
  await setGh({threadId: childWorkflowId, baseBlob: blobB, candidateBlob: blobB, baseEntry: '404', workflowMetadata404: true});
  const sliceDeletedDrift = await sliceActivities.evaluateGate(sliceEvalCtx);
  assert.equal(sliceDeletedDrift.verdict, 'block-for-human');
  assert.equal(sliceDeletedDrift.reason, 'project-ci-config-drift');
  await setGh({threadId: childWorkflowId, baseBlob: blobB, candidateBlob: blobB, candidateEntry: 'dir'});
  const sliceDirDrift = await sliceActivities.evaluateGate(sliceEvalCtx);
  assert.equal(sliceDirDrift.verdict, 'block-for-human');
  assert.equal(sliceDirDrift.reason, 'candidate-workflow-drift');
});
