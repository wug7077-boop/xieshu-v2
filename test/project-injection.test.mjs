import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { manageClarificationHooks } from '../src/control/clarification-hook.mjs';
import { projectInjection } from '../src/control/project-injection.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';

const exec = promisify(execFile);
const repository = 'acme/injection-fixture';
const issue = 96;
const taskId = issueTaskId(repository, issue);
const pluginIds = ['requirement-clarification', 'project-git-hooks', 'agent-stop-guard'];
const item = (report, id) => report.items.find(row => row.id === id);
const gitHook = report => report.items.find(row => row.id === 'git-hooks');
const storeScope = 'repository:' + repository;

// 在宿主 PATH 上找到某个程序，夹具用自己的 PATH 单独引用它。
async function locate(program) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const found = await stat(path.join(directory, program)).then(value => value.isFile(), () => false);
    if (found) return path.join(directory, program);
  }
  throw new Error('宿主 PATH 上找不到 ' + program);
}

async function fixture(t) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-injection-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const home = path.join(directory, 'home');
  const main = path.join(directory, 'main');
  const target = path.join(directory, 'target');
  const filename = path.join(directory, 'registry.sqlite');
  await mkdir(home);
  // PATH 只放夹具目录和 node、git 的符号链接：宿主 PATH 上有没有同名 xieshu，结果都一样。
  const tools = path.join(directory, 'tools');
  await mkdir(tools);
  for (const program of [process.execPath, await locate('git')]) {
    await symlink(program, path.join(tools, path.basename(program)));
  }
  const env = {HOME: home, PATH: path.join(home, '.local/bin') + path.delimiter + tools,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null'};
  const git = async (cwd, ...args) => (await exec('git', args, {cwd, env})).stdout;
  await git(directory, 'init', '--quiet', '--template=', '-b', 'main', main);
  await git(main, '-c', 'user.name=Injection', '-c', 'user.email=fixture@example.test',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture');
  await git(main, 'remote', 'add', 'origin', 'https://github.com/' + repository + '.git');
  await git(main, 'worktree', 'add', '--quiet', '-b', 'xieshu/' + taskId, target);
  const tree = {id: 'tree', repoId: 'source', projectId: 'github:' + repository, path: target,
    identity: {key: 'wt2:injection'}, branch: 'refs/heads/xieshu/' + taskId, linkedIssue: issue};
  const repo = {id: 'source', kind: 'git', path: main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  const call = args => {
    if (args[0] === 'repo' && args[1] === 'list') return {repos: [repo]};
    if (args[0] === 'worktree' && args[1] === 'list') return {worktrees: [tree]};
    if (args[0] === 'worktree' && args[1] === 'show') return {worktree: tree};
    throw new Error('unexpected Orca request: ' + args.join(' '));
  };
  const run = async (program, args, cwd) => program === 'git' ? git(cwd, ...args)
    : JSON.stringify({ok: true, result: call(args)});
  const profile = {repository, baseBranch: 'main', workflow: 'check.yml', job: 'check', syncPaths: ['README.md']};
  const registration = {state: 'active', profile, repositoryId: 10, onboardPlan: 'fixture'};
  const update = action => {
    const store = openProjectStore(filename);
    try { return action(store); } finally { store.close(); }
  };
  update(store => {
    store.put(registration);
    store.putOperation(repository, {id: taskId + '-intake', type: 'issueTaskIntake', state: 'done',
      onboardPlan: registration.onboardPlan, managed: {pathPolicy: bindWorktreeScope(repository, taskId)}});
    store.putFlowPlugin({id: 'issue-revision-admission', scope: storeScope, enabled: true});
  });
  const snapshot = {checks: [
    {name: '项目接入', status: 'pass', detail: 'fixture onboarded'},
    {name: '项目 CI', status: 'failed', detail: 'fixture job failed'},
    {name: '项目依赖', status: 'unconfigured', detail: 'optional workflow unconfigured'},
  ]};
  const config = {filename, home, run, env, snapshot};
  const injection = (action, {user = false, ...options} = {}) =>
    projectInjection(action, {...config, ...(user ? {user} : {repository}), ...options});
  return {home, main, target, tree, filename, registration, git, update, injection, env, directory};
}

test('default injection previews, applies and reads back all layers idempotently; project uninstall releases even an active reference', async t => {
  const f = await fixture(t);
  const {target, main, injection, home, filename, git} = f;
  const custom = {type: 'command', command: 'echo user-owned'};
  const settings = path.join(home, '.claude/settings.json');
  await mkdir(path.dirname(settings));
  await writeFile(settings, JSON.stringify({hooks: {Stop: [{hooks: [custom]}]}, orca: {preserve: true}}));
  const userConflict = path.join(home, '.agents/skills/xieshu-flow/SKILL.md');
  await mkdir(path.dirname(userConflict), {recursive: true});
  const external = path.join(home, 'own-skill');
  await writeFile(external, 'user skill');
  await symlink(external, userConflict);
  const before = await readFile(filename);
  const status = await injection('status');
  const plan = await injection('plan');
  assert.match(plan.planId, /^[a-f0-9]{64}$/);
  assert.deepEqual(await readFile(filename), before, 'status and plan are read-only');
  assert.deepEqual(plan.items.map(({change, skipReason, ...state}) => state), status.items);
  assert.equal(item(status, 'ci').status, 'drifted');
  assert.equal(item(status, 'dependency-ci'), undefined);
  // 项目级 Git 钩子是一条仓级条目：不再有工作树私有配置，也不按工作树逐条列出。
  // 插件开关条目排在项目级 Git 钩子之前：同一次 apply 先启用开关，再安装钩子。
  assert.match(plan.items.map(row => row.id).join(' '), /agent-stop-guard git-hooks user-clarification-hook-claude/);
  assert.ok(!plan.items.some(row => row.id === 'worktree-config' || row.id.startsWith('git-hooks:')));
  assert.equal(item(status, 'project-git-hooks').status, 'pass');
  assert.equal(gitHook(status).scope, 'repository');
  assert.equal(gitHook(status).status, 'missing');
  assert.match(gitHook(status).reason, /尚未安装项目级 Git 钩子/);
  assert.equal(item(status, 'requirement-clarification').status, 'disabled');
  assert.equal(item(status, 'skill-codex').status, 'conflict');
  assert.equal(item(plan, 'project-git-hooks').change, 'skip');
  assert.equal(gitHook(plan).change, 'install');
  assert.equal(item(plan, 'clarification-hook-claude').change, 'skip');
  assert.equal(item(plan, 'document-governance').change, 'skip');
  const wrongMode = await injection('apply', {uninstall: true, planId: plan.planId});
  assert.equal(wrongMode.expired, true);
  assert.deepEqual(wrongMode.results, []);
  assert.equal(gitHook(wrongMode.readback).status, 'missing');
  const applied = await injection('apply', {planId: plan.planId});
  assert.equal(applied.expired, undefined);
  assert.deepEqual(applied.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(applied.readback).status, 'pass');
  assert.equal(item(applied.readback, 'cli').status, 'pass');
  assert.equal(gitHook(applied.readback).scope, 'repository');
  // 安装落在源仓公共目录并以绝对路径生效；工作树私有配置与私有目录都不再写入。
  const common = (await git(main, 'rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
  const hooksPath = path.join(common, 'xieshu-v2', 'git-hooks');
  assert.equal(await git(main, 'config', '--get', 'core.hooksPath'), hooksPath + '\n');
  assert.equal(await git(target, 'config', '--get', 'core.hooksPath'), hooksPath + '\n');
  assert.equal(gitHook(applied.readback).path, hooksPath);
  const targetGitDir = (await git(target, 'rev-parse', '--absolute-git-dir')).trim();
  await assert.rejects(readFile(path.join(targetGitDir, 'config.worktree')), {code: 'ENOENT'});
  assert.deepEqual((await readdir(targetGitDir)).filter(name => name.startsWith('xieshu')), []);
  assert.equal(item(applied.readback, 'clarification-hook-claude').status, 'missing');
  assert.equal(item(applied.readback, 'clarification-hook-claude')?.scope, 'repository');
  const appliedSettings = JSON.parse(await readFile(settings, 'utf8'));
  assert.deepEqual(appliedSettings.hooks.Stop[0].hooks, [custom]);
  assert.deepEqual(appliedSettings.orca, {preserve: true});
  assert.equal(await readFile(userConflict, 'utf8'), 'user skill');
  // 令牌权限过宽时条目为 drifted：修复计划重新安装，只收紧权限，令牌内容不变。
  const token = path.join(hooksPath, 'push-token');
  const secret = await readFile(token, 'utf8');
  await chmod(token, 0o644);
  const repair = await injection('plan');
  assert.deepEqual([gitHook(repair).status, gitHook(repair).change], ['drifted', 'install']);
  assert.match(gitHook(repair).reason, /令牌（push-token）须为 0600/);
  const tightened = await injection('apply', {planId: repair.planId});
  assert.deepEqual(tightened.results, [{id: 'git-hooks', scope: 'repository', change: 'install', status: 'applied'}]);
  assert.equal(gitHook(tightened.readback).status, 'pass');
  assert.deepEqual([await readFile(token, 'utf8'), (await stat(token)).mode & 0o777], [secret, 0o600]);
  assert.deepEqual((await injection('apply')).results, []);
  const legacy = manageClarificationHooks('install', main, {statePath: filename});
  assert.equal(legacy.installed, true);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers[0].repository, repository);
  const uninstalled = await injection('apply', {uninstall: true});
  assert.deepEqual(uninstalled.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(uninstalled.readback).status, 'missing');
  assert.equal(item(uninstalled.readback, 'cli').status, 'pass');
  for (const id of pluginIds) assert.equal(item(uninstalled.readback, id).status, 'disabled');
  assert.equal(f.update(store => store.get(repository)).state, 'active');
  assert.equal(f.update(store => store.flowPlugin('issue-revision-admission', storeScope)).enabled, true);

  const referencesBefore = await readFile(filename);
  const userStatus = await injection('status', {user: true});
  assert.deepEqual(userStatus.sharedDependencies, {count: 0, projects: []});
  assert.deepEqual(uninstalled.readback.sharedDependencies, userStatus.sharedDependencies);
  assert.deepEqual(await readFile(filename), referencesBefore);
  const removal = await injection('plan', {user: true, uninstall: true});
  assert.equal(removal.blockers.length, 0);
  assert.equal((await injection('apply')).readback.sharedDependencies.count, 1, 'reinject restores reference');
  const staleRemoval = await injection('apply', {user: true, uninstall: true, planId: removal.planId});
  assert.equal(staleRemoval.expired, true);
  assert.deepEqual(staleRemoval.results, []);
  assert.equal(staleRemoval.blockers[0].repository, repository);
  assert.equal(item(staleRemoval.readback, 'cli').status, 'pass');
  await injection('apply', {uninstall: true});
  const sharedRemoval = await injection('apply', {user: true, uninstall: true});
  assert.deepEqual(sharedRemoval.blockers, []);
  assert.deepEqual(sharedRemoval.results.filter(row => row.status === 'failed'), []);
  assert.equal(item(sharedRemoval.readback, 'cli').status, 'missing');
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {hooks: {Stop: [{hooks: [custom]}]}, orca: {preserve: true}});
  assert.equal(await readFile(userConflict, 'utf8'), 'user skill');
});

test('PATH 上的同名 xieshu 是显式冲突：如实报告，不被覆盖，移出 PATH 后可照常安装', async t => {
  const f = await fixture(t);
  const foreign = path.join(f.directory, 'foreign/bin');
  await mkdir(foreign, {recursive: true});
  const other = path.join(foreign, 'xieshu');
  const contents = '#!/bin/sh\necho foreign xieshu\n';
  await writeFile(other, contents, {mode: 0o755});
  const env = {...f.env, PATH: foreign + path.delimiter + f.env.PATH};
  const status = await f.injection('status', {env});
  assert.equal(item(status, 'cli').status, 'conflict');
  assert.equal(item(status, 'cli').conflictPath, other);
  const plan = await f.injection('plan', {env});
  assert.equal(item(plan, 'cli').change, 'skip');
  const applied = await f.injection('apply', {planId: plan.planId, env});
  assert.equal(item(applied.readback, 'cli').status, 'conflict');
  assert.equal(await readFile(other, 'utf8'), contents);
  assert.equal(item(await f.injection('status'), 'cli').status, 'missing');
  assert.equal(item(await f.injection('plan'), 'cli').change, 'install');
});

test('external Git hook paths stay in place and paused dependencies remain protected', async t => {
  const f = await fixture(t);
  const {main, target, tree, injection, git, registration, update} = f;
  const external = path.join(f.directory, 'external-hooks');
  await mkdir(external);
  const script = path.join(external, 'pre-commit');
  await writeFile(script, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  await git(main, 'config', '--local', 'core.hooksPath', external);
  const plan = await injection('plan');
  assert.equal(gitHook(plan).status, 'conflict');
  assert.equal(gitHook(plan).change, 'skip');
  assert.deepEqual((await injection('apply')).results.filter(row => row.status === 'failed'), []);
  assert.equal(await git(target, 'config', 'core.hooksPath'), external + '\n');
  assert.equal(await readFile(script, 'utf8'), '#!/bin/sh\nexit 0\n');

  update(store => store.put({...registration, state: 'paused'}));
  const paused = await injection('status', {user: true});
  assert.match(paused.sharedDependencies.projects[0].reasons.join(' '), /仍启用/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);

  const writer = await openWriterClaims(main);
  t.after(() => writer.close());
  const gitDir = (await git(target, 'rev-parse', '--absolute-git-dir')).trim();
  const claim = {repository, gitDir, workspaceIdentity: tree.identity.key, workflowId: taskId, sliceId: 'delivery',
    operationId: 'writer-fixture', scopeDigest: 'a'.repeat(64)};
  const removal = await injection('plan', {uninstall: true});
  assert.deepEqual(removal.blockers, []);
  writer.acquire(claim);
  const staleRemoval = await injection('apply', {uninstall: true, planId: removal.planId});
  assert.equal(staleRemoval.expired, true);
  assert.deepEqual(staleRemoval.results, []);
  assert.match(staleRemoval.blockers[0].reasons[0], /writer claim/);
  assert.equal(item(staleRemoval.readback, 'project-git-hooks').status, 'pass');
  assert.match((await injection('apply', {uninstall: true})).blockers[0].reasons[0], /writer claim/);
  writer.release(claim);
  await injection('apply', {uninstall: true});

  writer.acquire({...claim, operationId: 'writer-fixture-2'});
  const writerOnly = await injection('status', {user: true});
  assert.match(writerOnly.sharedDependencies.projects[0].reasons[0], /writer claim/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);
  writer.release({...claim, operationId: 'writer-fixture-2'});
  update(store => store.putOperation(repository, {id: 'in-flight', type: 'autoSinglePr', state: 'reserved'}));
  assert.match((await injection('status', {user: true})).sharedDependencies.projects[0].reasons[0], /在途/);
  assert.equal((await injection('apply', {user: true, uninstall: true})).blockers.length, 1);
  assert.equal(await git(target, 'config', 'core.hooksPath'), external + '\n');
});

test('project doctor and injection status expose the same manifest through the control CLI', async t => {
  const f = await fixture(t);
  const fakeBin = path.join(f.directory, 'bin');
  await mkdir(fakeBin);
  const sha = 'a'.repeat(40);
  const workflow = '.github/workflows/check.yml';
  const endpoints = {
    '': {full_name: repository, id: 10},
    'git/ref/heads/main': {ref: 'refs/heads/main', object: {type: 'commit', sha}},
    ['contents/' + workflow]: {type: 'file', encoding: 'base64', sha,
      content: Buffer.from('on: pull_request\njobs:\n  check: {}\n').toString('base64')},
    'actions/workflows/check.yml': {state: 'active', path: workflow},
    issues: [], pulls: [], 'actions/runs': {workflow_runs: []}, 'branches/main': {name: 'main'},
    'actions/workflows/check.yml/runs': {workflow_runs: []},
  };
  await writeFile(path.join(fakeBin, 'gh'), '#!/usr/bin/env node\n' +
    'const endpoints = ' + JSON.stringify(endpoints) + ';\n' +
    'const endpoint = process.argv[5].split("?")[0].split("/").slice(3).join("/");\n' +
    'console.log(JSON.stringify(endpoints[endpoint]));\n', {mode: 0o700});
  const repo = {id: 'source', kind: 'git', path: f.main,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  await writeFile(path.join(fakeBin, 'orca'), '#!/usr/bin/env node\n' +
    'const result = process.argv.includes("repo") ? ' + JSON.stringify({repos: [repo]}) +
    ' : process.argv.includes("list") ? ' + JSON.stringify({worktrees: [f.tree]}) +
    ' : ' + JSON.stringify({worktree: f.tree}) + ';\nconsole.log(JSON.stringify({ok: true, result}));\n', {mode: 0o700});
  const env = {...f.env, PATH: fakeBin + path.delimiter + f.env.PATH, XIESHU_PROJECT_STATE: f.filename,
    ORCA_CLI_COMMAND: path.join(fakeBin, 'orca')};
  const cli = async (...args) => {
    try {
      const {stdout} = await exec(process.execPath, ['bin/project.mjs', ...args], {env});
      return {code: 0, result: JSON.parse(stdout)};
    } catch (error) {
      return {code: error.code, result: JSON.parse(error.stdout)};
    }
  };
  const status = await cli('injection', 'status', repository);
  assert.equal(status.code, 0);
  const plan = await cli('injection', 'plan', repository);
  const expired = await cli('injection', 'apply', repository, '--uninstall', '--plan-id', plan.result.planId);
  assert.equal(expired.code, 1);
  assert.equal(expired.result.expired, true);
  assert.deepEqual(expired.result.results, []);
  assert.deepEqual(expired.result.readback, status.result);
  const doctor = await cli('doctor', repository);
  assert.deepEqual(doctor.result.injection, status.result);
  assert.equal(item(doctor.result.injection, 'onboarding').status, 'pass');
  assert.equal(gitHook(doctor.result.injection).status, 'missing');
  assert.ok(doctor.result.injectionWarnings.every(warning => warning.repair));
  assert.deepEqual(doctor.result.project.health.checks
    .filter(check => check.blocking !== false && check.status !== 'pass').map(check => check.name), ['Temporal']);
  assert.equal(doctor.code, 1, 'the existing Temporal check is the sole blocker');
});
