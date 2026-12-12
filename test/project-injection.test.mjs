import { putSetting, setSetting } from './fixtures/config-settings.mjs';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, constants, openSync } from 'node:fs';
import { access, chmod, cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { openWriterClaims } from '../src/agents/writer-claims.mjs';
import { manageClarificationHooks, runClarificationHook } from '../src/control/clarification-hook.mjs';
import { pretoolHookDefinition } from '../src/control/pretool-guard-hook.mjs';
import { codexHookTrust, readCodexHookTrust } from '../src/control/codex-hook-trust.mjs';
import { admitProjectTask } from '../src/control/project-admission.mjs';
import { projectInjection } from '../src/control/project-injection.mjs';
import { openProjectStore } from '../src/control/project-store.mjs';
import { hasActiveRepoStopGuard, manageStopGuardHooks } from '../src/control/stop-guard-hook.mjs';
import { issueTaskId } from '../src/domain/issue-task.mjs';
import { bindWorktreeScope } from '../src/domain/path-policy.mjs';

const exec = promisify(execFile);
const repository = 'acme/injection-fixture';
const issue = 96;
const taskId = issueTaskId(repository, issue);
const pluginIds = ['requirement-clarification', 'project-git-hooks', 'agent-stop-guard', 'agent-pretool-guard'];
const item = (report, id) => report.items.find(row => row.id === id);
const gitHook = report => report.items.find(row => row.id === 'git-hooks');


test('apply leaves the registry available to independent SQLite writers while external work is pending', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const run = async (...args) => {
    entered.resolve();
    await release.promise;
    return f.run(...args);
  };
  const applying = f.injection('apply', {run});
  await entered.promise;
  const independent = new DatabaseSync(f.filename, {timeout: 100});
  try {
    independent.exec('BEGIN IMMEDIATE');
    independent.exec('ROLLBACK');
  } finally {
    independent.close();
    release.resolve();
    await applying;
  }
  assert.deepEqual(f.update(store => Object.keys(store).filter(key => key.startsWith('transaction'))), ['transaction']);
});

test('concurrent applies recheck the same confirmed plan after the first finishes', async t => {
  const f = await fixture(t);
  const {planId} = await f.injection('plan');
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const first = f.injection('apply', {planId, run: async (...args) => {
    entered.resolve();
    await release.promise;
    return f.run(...args);
  }});
  await entered.promise;
  const second = f.injection('apply', {planId});
  release.resolve();
  const [applied, stale] = await Promise.all([first, second]);
  assert.ok(applied.results.length > 0);
  assert.ok(applied.results.every(row => row.status === 'applied'));
  assert.equal(stale.expired, true);
  assert.deepEqual(stale.results, []);
  assert.deepEqual(stale.readback, applied.readback);
});

test('a rejected plan rebuild releases the registry injection lock', async t => {
  const f = await fixture(t);
  await assert.rejects(f.injection('apply', {repository: 'example/missing'}), /项目尚未登记/);
  const retried = await f.injection('apply');
  assert.ok(retried.results.some(row => row.status === 'applied'));
});

// 在宿主 PATH 上找到某个程序，夹具用自己的 PATH 单独引用它。
async function locate(program) {
  for (const directory of (process.env.PATH ?? '').split(path.delimiter).filter(path.isAbsolute)) {
    const found = await stat(path.join(directory, program)).then(value => value.isFile(), () => false);
    if (found) return path.join(directory, program);
  }
  throw new Error('宿主 PATH 上找不到 ' + program);
}

async function fixture(t, {linkedSource = false, defaultRegistry = false, sourceAlias = false, acceptanceOnly = false} = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'xieshu-injection-'));
  t.after(() => rm(directory, {recursive: true, force: true}));
  const home = path.join(directory, 'home');
  const main = path.join(directory, 'main');
  const target = path.join(directory, 'target');
  const filename = defaultRegistry ? path.join(main, '.git/xieshu-v2/projects/registry.sqlite') : path.join(directory, 'registry.sqlite');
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
  let sourcePath = linkedSource ? target : main;
  if (sourceAlias) {
    const alias = path.join(directory, 'registered-source');
    await symlink(sourcePath, alias);
    sourcePath = alias;
  }
  const repo = {id: 'source', kind: 'git', path: sourcePath,
    gitRemoteIdentity: {remoteName: 'origin', canonicalKey: 'github.com/' + repository}};
  const call = args => {
    if (args[0] === 'repo' && args[1] === 'list') return {repos: [repo]};
    if (args[0] === 'worktree' && args[1] === 'list') return {worktrees: [tree]};
    if (args[0] === 'worktree' && args[1] === 'show') return {worktree: tree};
    throw new Error('unexpected Orca request: ' + args.join(' '));
  };
  const run = async (program, args, cwd) => program === 'git' ? git(cwd, ...args)
    : JSON.stringify({ok: true, result: call(args)});
  const profile = {repository, baseBranch: 'main', ...(!acceptanceOnly &&
    {workflow: 'check.yml', job: 'check', allowedPaths: ['README.md']})};
  const registration = {state: 'active', profile, repositoryId: 10, onboardPlan: 'fixture'};
  const update = action => {
    const store = openProjectStore(filename);
    try { return action(store); } finally { store.close(); }
  };
  update(store => {
    store.put(registration);
    if (!acceptanceOnly) store.putOperation(repository, {id: taskId + '-intake', type: 'issueTaskIntake', state: 'done',
      onboardPlan: registration.onboardPlan, managed: {pathPolicy: bindWorktreeScope(repository, taskId)}});
    putSetting(store, 'admission.requireApprovedRevision', true, {repository});
  });
  const snapshot = {checks: [
    {name: '项目接入', status: 'pass', detail: 'fixture onboarded'},
    {name: '项目 CI', status: 'failed', detail: 'fixture job failed'},
    {name: '项目依赖', status: 'unconfigured', detail: 'optional workflow unconfigured'},
  ]};
  const config = {filename, home, run, env, snapshot};
  const injection = (action, {user = false, ...options} = {}) =>
    projectInjection(action, {...config, ...(user ? {user} : {repository}), ...options});
  return {home, main, target, tree, filename, registration, git, run, update, injection, env, directory};
}

function admit(f, id, health = async () => ({checks: []})) {
  return admitProjectTask(f.registration.profile, {type: 'autoSinglePr', id}, {filename: f.filename, health});
}

function injectionLease(f) {
  const db = new DatabaseSync(f.filename, {readOnly: true});
  try {
    return db.prepare('SELECT lease_id, intent, repository, state, owner_pid FROM injection_leases').get();
  } finally { db.close(); }
}

test('an uninstall excludes admissions already checking health and new admissions until its Git writes finish', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const healthEntered = Promise.withResolvers();
  const healthRelease = Promise.withResolvers();
  const inFlight = admit(f, 'first', async () => {
    healthEntered.resolve();
    await healthRelease.promise;
    return {checks: []};
  });
  await healthEntered.promise;
  const gitEntered = Promise.withResolvers();
  const gitRelease = Promise.withResolvers();
  const uninstall = f.injection('apply', {uninstall: true, run: async (program, args, cwd) => {
    if (program === 'git' && args.includes('--unset-all')) {
      gitEntered.resolve();
      await gitRelease.promise;
    }
    return f.run(program, args, cwd);
  }});
  try {
    // Race against completion so a broken fixture fails instead of hanging.
    assert.equal(await Promise.race([gitEntered.promise, uninstall]), undefined);
    healthRelease.resolve();
    await assert.rejects(inFlight, /uninstall-active/);
    await assert.rejects(admit(f, 'second'), /uninstall-active/);
    const database = new DatabaseSync(f.filename, {timeout: 100});
    try {
      database.exec('BEGIN IMMEDIATE');
      database.exec('UPDATE injection_leases SET created_at = 1, updated_at = 1');
      database.exec('COMMIT');
    } finally { database.close(); }
    const lease = injectionLease(f);
    assert.equal(lease.owner_pid, process.pid);
    assert.equal(lease.state, 'active');
    assert.equal(lease.intent, 'uninstall');
    assert.equal(lease.repository, repository);
    for (const recoverStaleLease of [true, false]) {
      await assert.rejects(f.injection('apply', {recoverStaleLease}), /injection-busy/);
    }
    assert.deepEqual(injectionLease(f), lease);
    assert.equal(f.update(store => store.operations(repository).some(row => ['first', 'second'].includes(row.id))), false);
  } finally {
    healthRelease.resolve();
    gitRelease.resolve();
    await inFlight.catch(() => {});
    await uninstall;
  }
  const report = await uninstall;
  assert.deepEqual(report.results.filter(row => row.status === 'failed'), []);
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'first'));
});

test('an accepted operation blocks uninstall before writes and leaves no lease', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  assert.ok(await admit(f, 'first'));
  const removal = await f.injection('apply', {uninstall: true, run: (...args) => {
    assert.equal(injectionLease(f), undefined);
    return f.run(...args);
  }});
  assert.match(removal.blockers[0].reasons.join(' '), /在途/);
  assert.deepEqual(removal.results, []);
  assert.equal(gitHook(removal.readback).status, 'pass');
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'second'));
});

async function killedApply(f, uninstall) {
  const options = {repository, filename: f.filename, home: f.home, snapshot: {checks: []}, uninstall};
  const repoList = await f.run('orca', ['repo', 'list']);
  const script = `
    import { command } from './src/agents/native-orca.mjs';
    import { projectInjection } from './src/control/project-injection.mjs';
    const [options, repoList] = JSON.parse(process.argv[1]);
    await projectInjection('apply', {...options, run: async (program, args, cwd) => {
      if (program !== 'git') {
        if (!options.uninstall) process.kill(process.pid, 'SIGKILL');
        return repoList;
      }
      const output = await command(program, args, cwd);
      if (args.includes('--unset-all')) process.kill(process.pid, 'SIGKILL');
      return output;
    }});
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, JSON.stringify([options, repoList])],
    {env: f.env, encoding: 'utf8', timeout: 60000});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.throws(() => process.kill(child.pid, 0), {code: 'ESRCH'});
  return child.pid;
}

async function recoverRepoInjectionCLI(f) {
  const orca = path.join(f.directory, 'orca-fixture');
  const repoList = await f.run('orca', ['repo', 'list']);
  await writeFile(orca, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(repoList) + ');\n', {mode: 0o700});
  const {stdout} = await exec(process.execPath, ['bin/project.mjs', 'injection', 'apply', repository, '--recover-stale-lease'],
    {env: {...f.env, ORCA_CLI_COMMAND: orca, XIESHU_PROJECT_STATE: f.filename}});
  return JSON.parse(stdout);
}

test('SIGKILL during uninstall keeps admission closed until explicit recovery repairs and verifies Git hooks', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const ownerPid = await killedApply(f, true);
  const lock = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks.lock');
  assert.equal((await stat(lock)).isDirectory(), true);
  await assert.rejects(admit(f, 'after-crash'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);
  assert.equal(injectionLease(f).owner_pid, ownerPid);
  assert.equal(injectionLease(f).state, 'recovery-required');
  assert.equal((await stat(lock)).isDirectory(), true);
  const recovery = await recoverRepoInjectionCLI(f);
  assert.deepEqual(recovery.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(recovery.readback).status, 'pass');
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'after-crash'));
});

test('uninstall write failure requires recovery and a live owner cannot be replaced', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const removal = await f.injection('apply', {uninstall: true, run: async (program, args, cwd) => {
    if (program === 'git' && args.includes('--unset-all')) throw new Error('fixture Git write failed');
    return f.run(program, args, cwd);
  }});
  assert.ok(removal.results.some(row => row.id === 'git-hooks' && row.status === 'failed' &&
    row.reason.includes('fixture Git write failed')));
  const lease = injectionLease(f);
  assert.equal(lease.state, 'recovery-required');
  assert.equal(lease.owner_pid, process.pid);
  await assert.rejects(admit(f, 'after-write-failure'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
  assert.deepEqual(injectionLease(f), lease);
});

test('explicit recovery keeps the uninstall fence when source readback fails after reinstall', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  await killedApply(f, true);
  let installed = false;
  await assert.rejects(f.injection('apply', {recoverStaleLease: true, run: async (program, args, cwd) => {
    if (installed && program !== 'git') throw new Error('fixture source unavailable during readback');
    const value = await f.run(program, args, cwd);
    if (program === 'git' && args.includes('--replace-all')) installed = true;
    return value;
  }}), /uninstall-recovery-required/);
  assert.equal(installed, true);
  assert.equal(gitHook(await f.injection('status')).status, 'pass');
  assert.equal(injectionLease(f).state, 'recovery-required');
  await assert.rejects(admit(f, 'after-failed-readback'), /uninstall-recovery-required/);
});

test('an abandoned user uninstall blocks project admission until the user scope is explicitly recovered', async t => {
  const f = await fixture(t);
  const script = `
    import { openProjectStore } from './src/control/project-store.mjs';
    const store = openProjectStore(process.argv[1]);
    store.acquireInjectionLease({intent: 'uninstall'});
    process.kill(process.pid, 'SIGKILL');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.filename], {encoding: 'utf8'});
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  await assert.rejects(admit(f, 'after-user-crash'), /uninstall-recovery-required/);
  await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
  assert.equal(injectionLease(f).repository, null);
  const {stdout} = await exec(process.execPath, ['bin/project.mjs', 'injection', 'apply', '--user', '--recover-stale-lease'],
    {env: {...f.env, XIESHU_PROJECT_STATE: f.filename}});
  assert.equal(item(JSON.parse(stdout).readback, 'cli').status, 'pass');
  assert.equal(injectionLease(f), undefined);
  assert.ok(await admit(f, 'after-user-crash'));
});

test('a dead install owner can be replaced by an ordinary idempotent apply', async t => {
  const f = await fixture(t);
  const ownerPid = await killedApply(f, false);
  assert.equal(injectionLease(f).owner_pid, ownerPid);
  assert.equal(injectionLease(f).intent, 'install');
  const install = await f.injection('apply');
  assert.equal(gitHook(install.readback).status, 'pass');
  assert.equal(injectionLease(f), undefined);
});

test('default injection previews, applies and reads back all layers idempotently; project uninstall releases even an active reference', async t => {
  const f = await fixture(t);
  const {target, main, injection, home, filename, git} = f;
  const custom = {type: 'command', command: 'echo user-owned'};
  const repoHooks = path.join(main, '.codex/hooks.json');
  const tracked = JSON.stringify({hooks: {Stop: [{hooks: [custom]}]}});
  await mkdir(path.dirname(repoHooks));
  await writeFile(repoHooks, tracked);
  await git(main, 'add', '.codex/hooks.json');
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
  const ids = plan.items.map(row => row.id);
  for (const plugin of pluginIds) assert.ok(ids.includes(plugin) && ids.indexOf(plugin) < ids.indexOf('git-hooks'));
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
  assert.equal(await readFile(repoHooks, 'utf8'), tracked);
  await assert.rejects(readFile(path.join(target, '.codex/hooks.json')), {code: 'ENOENT'});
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
  const blocked = await injection('apply', {user: true, uninstall: true});
  assert.equal(blocked.blockers[0].repository, repository);
  assert.deepEqual(blocked.results, []);
  assert.equal(item(blocked.readback, 'hook-launcher').status, 'pass');
  const uninstalled = await injection('apply', {uninstall: true});
  assert.deepEqual(uninstalled.results.filter(row => row.status === 'failed'), []);
  assert.equal(gitHook(uninstalled.readback).status, 'disabled');
  assert.equal(item(uninstalled.readback, 'cli').status, 'pass');
  for (const id of pluginIds) assert.equal(item(uninstalled.readback, id).status,
    id === 'agent-pretool-guard' ? 'pass' : 'disabled');
  assert.equal(f.update(store => store.get(repository)).state, 'active');
  assert.equal(f.update(store => store.projectConfig(store.projectIdentity(repository).projectId)).document.admission.requireApprovedRevision, true);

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
  assert.equal(item(sharedRemoval.readback, 'hook-launcher').status, 'missing');
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), {hooks: {Stop: [{hooks: [custom]}]}, orca: {preserve: true}});
  assert.equal(await readFile(userConflict, 'utf8'), 'user skill');
});

const promptEventKey = 'user_prompt_submit';

async function codexPromptApproval(file, groupIndex = 0, event = 'UserPromptSubmit', handlerIndex = 0) {
  const {hooks} = JSON.parse(await readFile(file, 'utf8'));
  const {command, timeout, type} = hooks[event][groupIndex].hooks[handlerIndex];
  const eventKey = event === 'Stop' ? 'stop' : promptEventKey;
  const fingerprint = createHash('sha256').update(JSON.stringify({
    event_name: eventKey, hooks: [{async: false, command, timeout, type}],
  })).digest('hex');
  return `[hooks.state."${file}:${eventKey}:${groupIndex}:${handlerIndex}"]\ntrusted_hash = "sha256:${fingerprint}"\n`;
}

test('injection reports repository Hook trust independently of the user Hook and the install plan', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoHooks = path.join(f.main, '.codex/hooks.json');
  const userHooks = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const repoId = 'clarification-hook-codex';
  const userId = 'user-' + repoId;
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const userTrust = await codexPromptApproval(userHooks);
  const repoTrust = await codexPromptApproval(repoHooks);
  const repoEntry = `[hooks.state."${repoHooks}:${promptEventKey}:0:0"]\n`;
  await writeFile(config, workspace + userTrust);
  assert.equal(item(await f.injection('status'), repoId).status, 'missing');
  const first = await f.injection('plan');
  assert.equal(item(first, repoId).status, 'missing');
  assert.equal(item(first, repoId).configurationStatus, 'pass');
  assert.equal(item(first, repoId).runtimeStatus, 'untrusted');
  assert.equal(item(first, repoId).change, 'skip');
  assert.equal(item(first, userId).status, 'pass');
  assert.equal(item(first, userId).runtimeStatus, 'trusted');
  for (const agent of ['claude', 'antigravity']) {
    const result = item(first, 'clarification-hook-' + agent);
    assert.equal(result.status, 'unknown');
    assert.equal(result.configurationStatus, 'pass');
    assert.equal(result.runtimeStatus, 'unknown');
  }

  for (const [toml, status, runtimeStatus] of [
    [workspace + userTrust + repoTrust, 'pass', 'trusted'],
    [workspace + userTrust + repoEntry + 'trusted_hash = "old"\n', 'drifted', 'modified'],
    [workspace + userTrust + repoTrust + 'enabled = false\n', 'disabled', 'disabled'],
    [userTrust + repoTrust, 'unknown', 'unknown'],
    [workspace.replace('"trusted"', '"untrusted"') + userTrust + repoTrust, 'missing', 'untrusted'],
    ['[malformed\n', 'unknown', 'unknown'],
  ]) {
    await writeFile(config, toml);
    const report = await f.injection('plan');
    assert.equal(item(report, repoId).status, status);
    assert.equal(item(report, repoId).runtimeStatus, runtimeStatus);
    assert.equal(item(report, repoId).change, 'skip');
    assert.equal(report.planId, first.planId);
    assert.equal(await readFile(config, 'utf8'), toml);
  }
});

test('project injection reads a Codex zero limit from the declaration and rechecks each scope independently', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const original = JSON.parse(await readFile(repoFile, 'utf8'));
  const handler = original.hooks.UserPromptSubmit[0].hooks[0];
  handler.additionalContextLimit = 0;
  const normalized = {event_name: promptEventKey, hooks: [{additionalContextLimit: 0,
    async: false, command: handler.command, timeout: handler.timeout, type: 'command'}]};
  const hash = createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
  const userGrant = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n` + await codexPromptApproval(userFile);
  const repoGrant = `[hooks.state.${JSON.stringify(repoFile + ':' + promptEventKey + ':0:0')}]\ntrusted_hash="sha256:${hash}"\n`;
  await writeFile(trustFile, userGrant + repoGrant);
  for (const token of ['0', '-0']) {
    const raw = JSON.stringify(original).replace('"additionalContextLimit":0', '"additionalContextLimit":' + token);
    await writeFile(repoFile, raw);
    const plan = await f.injection('plan');
    const repo = item(plan, 'clarification-hook-codex');
    assert.equal(repo.status, 'pass');
    assert.equal(repo.runtimeStatus, 'trusted');
    assert.equal(await readFile(repoFile, 'utf8'), raw);
    await writeFile(trustFile, userGrant);
    const withoutGrant = await f.injection('plan');
    assert.equal(withoutGrant.planId, plan.planId);
    const untrusted = item(withoutGrant, 'clarification-hook-codex');
    assert.equal(untrusted.status, 'missing');
    assert.equal(untrusted.runtimeStatus, 'untrusted');
    assert.equal(item(withoutGrant, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    assert.equal(await readFile(trustFile, 'utf8'), userGrant);
    await writeFile(trustFile, userGrant + repoGrant);
  }
});

test('Codex health uses the main checkout definition when the registered source is a linked worktree', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const cwd of [f.main, f.target]) {
    await manageClarificationHooks('install', cwd, {statePath: f.filename, env: f.env});
  }
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const main = JSON.parse(await readFile(mainHooks, 'utf8'));
  main.hooks.UserPromptSubmit.unshift({hooks: [{type: 'command', command: 'echo other'}]});
  await writeFile(mainHooks, JSON.stringify(main));
  const mainTrust = await codexPromptApproval(mainHooks, 1);
  const linkedTrust = await codexPromptApproval(linkedHooks);
  const workspace = root => `[projects."${root}"]\ntrust_level = "trusted"\n`;

  await writeFile(config, workspace(f.main) + mainTrust);
  const first = await f.injection('plan');
  const row = item(first, 'clarification-hook-codex');
  assert.equal(row.status, 'pass');
  assert.equal(row.runtimeStatus, 'trusted');
  assert.equal(row.path, linkedHooks);
  assert.equal(row.runtimePath, mainHooks);

  await writeFile(config, workspace(f.target) + linkedTrust);
  const second = await f.injection('plan');
  const untrusted = item(second, 'clarification-hook-codex');
  assert.equal(untrusted.status, 'missing');
  assert.equal(untrusted.runtimeStatus, 'untrusted');
  assert.equal(untrusted.configurationStatus, 'pass');
  assert.equal(second.planId, first.planId);

  for (const absent of [{}, {disableAllHooks: true}]) {
    await writeFile(mainHooks, JSON.stringify(absent));
    const missing = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(missing.status, 'unknown');
    assert.equal(missing.configurationStatus, 'pass');
    assert.equal(missing.runtimePath, mainHooks);
  }

  await writeFile(mainHooks, JSON.stringify({...main, disableAllHooks: true}));
  const invalidRoot = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(invalidRoot.runtimeStatus, 'unknown');
  assert.equal(invalidRoot.runtimePath, mainHooks);
});

test('Codex feature switch applies to trusted repository and user Hooks without changing the plan', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const root of [f.main, f.target]) {
    await manageClarificationHooks('install', root, {statePath: f.filename, env: f.env});
  }
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const workspaces = [f.main, f.target].map(root => `[projects."${root}"]\ntrust_level = "trusted"\n`).join('');
  const approvals = workspaces
    + await codexPromptApproval(repoFile) + await codexPromptApproval(userFile);
  await writeFile(config, approvals);
  const enabled = await f.injection('plan');
  const ids = ['clarification-hook-codex', 'user-clarification-hook-codex'];
  for (const id of ids) assert.equal(item(enabled, id).runtimeStatus, 'trusted');

  const disabled = '[features]\nhooks = false\n' + approvals;
  await writeFile(config, disabled);
  const report = await f.injection('plan');
  for (const id of ids) {
    const row = item(report, id);
    assert.equal(row.configurationStatus, 'pass');
    assert.equal(row.runtimeStatus, 'disabled', id);
    assert.equal(row.status, 'disabled');
    assert.notEqual(row.advisory, true, id + ' must affect the project health summary');
  }
  assert.equal(report.planId, enabled.planId);
  assert.equal(await readFile(config, 'utf8'), disabled);

  const override = '[features]\nhooks = true\n';
  await writeFile(path.join(f.main, '.codex/config.toml'), override);
  const mainOnly = await f.injection('plan');
  for (const id of ids) assert.equal(item(mainOnly, id).runtimeStatus, 'disabled', id);
  await writeFile(path.join(f.target, '.codex/config.toml'), override);
  const linked = await f.injection('plan');
  for (const id of ids) assert.equal(item(linked, id).runtimeStatus, 'trusted', id);
  assert.equal(linked.planId, enabled.planId);
  const user = await f.injection('status', {user: true});
  assert.equal(item(user, 'user-clarification-hook-codex').runtimeStatus, 'disabled');
});

test('Codex health reads legacy feature flags and invalid sibling approvals in both scopes', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.codex/config.toml');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(path.join(f.main, '.codex/hooks.json'))
    + await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  const rows = ['clarification-hook-codex', 'user-clarification-hook-codex'];
  await writeFile(config, approvals);
  const initial = await f.injection('plan');
  for (const id of rows) assert.equal(item(initial, id).runtimeStatus, 'trusted');
  for (const [setting, runtime] of [
    ['[features]\ncodex_hooks = false\n', 'disabled'],
    ['[hooks.state.other]\nenabled = "false"\n', 'unknown'],
  ]) {
    const text = approvals + setting;
    await writeFile(config, text);
    const report = await f.injection('plan');
    for (const id of rows) {
      assert.equal(item(report, id).runtimeStatus, runtime, id);
      assert.equal(item(report, id).status, runtime, id);
    }
    assert.equal(report.planId, initial.planId);
    assert.equal(await readFile(config, 'utf8'), text);
  }
});

test('workspace feature overrides use the real path of an Orca source alias', async t => {
  const f = await fixture(t, {sourceAlias: true});
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.codex/config.toml');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  await writeFile(config, approvals);
  await mkdir(path.join(f.main, '.codex'), {recursive: true});
  await writeFile(path.join(f.main, '.codex/config.toml'), '[features]\nhooks = false\n');
  const id = 'user-clarification-hook-codex';
  assert.equal(item(await f.injection('status'), id).runtimeStatus, 'disabled');
  assert.equal(item(await f.injection('status', {user: true}), id).runtimeStatus, 'trusted');

  const alias = path.join(f.directory, 'registered-source');
  await writeFile(config, approvals.replace(JSON.stringify(f.main), JSON.stringify(alias))
    + await codexPromptApproval(path.join(f.main, '.codex/hooks.json')));
  assert.equal(item(await f.injection('status'), id).runtimeStatus, 'disabled');
  await rm(path.join(f.main, '.codex/config.toml'));
  const repo = 'clarification-hook-codex';
  const aliasFile = path.join(alias, '.codex/hooks.json');
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: alias,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: alias, hook_event_name: 'UserPromptSubmit', prompt: '核对仓级 Hook',
    })});
  const onlyPhysical = item(await f.injection('plan'), repo);
  assert.equal(onlyPhysical.runtimeStatus, 'untrusted');
  assert.equal(onlyPhysical.runtimePath, aliasFile);
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  await writeFile(config, approvals + await codexPromptApproval(aliasFile));
  const ready = item(await f.injection('status'), repo);
  assert.equal(ready.status, 'pass');
  assert.equal(ready.runtimeStatus, 'trusted');
  assert.equal(ready.runtimePath, aliasFile);
  assert.equal((await userHook()).decision.reason, 'active-repository-hook');
});

test('Codex positional declarations retain their handler indices during inspection and uninstall', async t => {
  const f = await fixture(t, {sourceAlias: true});
  const alias = path.join(f.directory, 'registered-source');
  const file = path.join(alias, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const options = {agents: ['codex'], statePath: f.filename, env: f.env};
  await manageClarificationHooks('install', f.main, options);
  const declared = JSON.parse(await readFile(file, 'utf8'));
  const handlers = declared.hooks.UserPromptSubmit[0].hooks;
  handlers.push({type: 'command', command: 'true', timeout: 7});
  await writeFile(file, JSON.stringify(declared));
  await mkdir(path.dirname(config), {recursive: true});
  await writeFile(config, `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`
    + await codexPromptApproval(file) + await codexPromptApproval(file, 0, 'UserPromptSubmit', 1));
  const positional = JSON.stringify([null, {UserPromptSubmit: [[null, handlers]]}]);
  await writeFile(file, positional);
  const row = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(row.configurationStatus, 'pass');
  assert.equal(row.runtimeStatus, 'trusted');
  const result = await manageClarificationHooks('uninstall', f.main, options);
  assert.equal(result.agents.codex.change, 'none');
  assert.equal(await readFile(file, 'utf8'), positional);
});

test('Codex rejects an invalid sibling event for the entire repository or user Hook file', async t => {
  const f = await fixture(t);
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const approvals = `[projects."${f.main}"]\ntrust_level = "trusted"\n`
    + await codexPromptApproval(repoFile) + await codexPromptApproval(userFile);
  await writeFile(path.join(f.home, '.codex/config.toml'), approvals);
  const repoId = 'clarification-hook-codex';
  const userId = 'user-' + repoId;
  for (const [file, id, other] of [[repoFile, repoId, userId], [userFile, userId, repoId]]) {
    const original = await readFile(file, 'utf8');
    const config = JSON.parse(original);
    config.hooks.Stop = 'invalid';
    const invalidEvent = JSON.stringify(config);
    config.hooks.Stop = [{hooks: [{type: 'command', command: 'true', timeout: 72147}]}];
    const invalidTimeout = JSON.stringify(config).replace('"timeout":72147', '"timeout":1e0');
    const invalidDescription = JSON.stringify({...JSON.parse(original), description: String.fromCharCode(0xd800)});
    const invalidBytes = Buffer.concat([
      Buffer.from(original.trimEnd().slice(0, -1) + ',"description":"'), Buffer.from([0xff]), Buffer.from('"}'),
    ]);
    for (const text of [invalidEvent, invalidTimeout, invalidDescription, invalidBytes]) {
      await writeFile(file, text);
      const report = await f.injection('status');
      assert.equal(item(report, id).runtimeStatus, 'unknown', id);
      assert.notEqual(item(report, id).advisory, true, id + ' file rejection affects project health');
      assert.equal(item(report, other).runtimeStatus, 'trusted', other);
    }
    await writeFile(file, original);
  }
});

function legacyRelativeClarificationCommand(entry) {
  return ': xieshu-clarification-hook; ' +
    `if [ -f ./${entry} ]; then node ./${entry} --agent codex; elif [ -f ../${entry} ]; then node ../${entry} --agent codex; else printf '{}\\n'; fi`;
}

test('Codex health and clarification fallback recognize a trusted legacy relative command in the registered checkout', async t => {
  const f = await fixture(t, {defaultRegistry: true});
  const entry = 'bin/clarification-hook.mjs';
  const script = path.join(f.main, entry);
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  await manageClarificationHooks('install', f.main, {agents: ['codex'], env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const userFile = path.join(f.home, '.codex/hooks.json');
  const json = JSON.parse(await readFile(repoFile, 'utf8'));
  json.hooks.UserPromptSubmit[0].hooks[0].command = legacyRelativeClarificationCommand(entry);
  await writeFile(repoFile, JSON.stringify(json));
  const config = path.join(f.home, '.codex/config.toml');
  const workspace = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`;
  const userGrant = await codexPromptApproval(userFile);
  const repoGrant = await codexPromptApproval(repoFile);
  const check = async (status, runtimeStatus, yieldToRepo) => {
    const report = await f.injection('status');
    const repo = item(report, 'clarification-hook-codex');
    assert.equal(repo.status, status);
    assert.equal(repo.runtimeStatus, runtimeStatus);
    assert.equal(item(report, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    const {decision} = await runClarificationHook({agent: 'codex', scope: 'user', cwd: f.main,
      filename: f.filename, env: f.env, stdinText: JSON.stringify({
        cwd: f.main, hook_event_name: 'UserPromptSubmit', prompt: '核对旧仓级入口',
      })});
    assert.equal(decision.reason === 'active-repository-hook', yieldToRepo);
  };
  await writeFile(config, workspace + userGrant + repoGrant);
  await check('pass', 'trusted', true);
  await writeFile(config, workspace + userGrant);
  await check('missing', 'untrusted', false);
  await writeFile(config, workspace + userGrant + repoGrant);
  await rm(script);
  await check('drifted', 'unknown', false);

  const release = path.join(f.directory, 'other-release');
  await f.git(f.directory, 'init', '--quiet', '--template=', release);
  const foreignRegistry = path.join(release, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(foreignRegistry), {recursive: true});
  await writeFile(foreignRegistry, '');
  const otherScript = path.join(release, entry);
  await mkdir(path.dirname(otherScript));
  await writeFile(otherScript, '');
  await symlink(otherScript, script);
  await check('drifted', 'unknown', false);
});

test('Codex health and user fallback agree when portable clarification commands inherit the registry', async t => {
  const f = await fixture(t);
  const entry = 'bin/clarification-hook.mjs';
  const script = path.join(f.main, entry);
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  await manageClarificationHooks('install', f.main, {agents: ['codex'], env: f.env});
  await f.injection('apply', {user: true});
  const repoFile = path.join(f.main, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  const userGrant = await codexPromptApproval(path.join(f.home, '.codex/hooks.json'));
  const workspace = `[projects.${JSON.stringify(f.main)}]\ntrust_level="trusted"\n`;
  const json = JSON.parse(await readFile(repoFile, 'utf8'));
  const handler = json.hooks.UserPromptSubmit[0].hooks[0];
  const check = async (inherited, expected) => {
    const env = {...f.env, XIESHU_PROJECT_STATE: inherited};
    const report = await f.injection('status', {env});
    const row = item(report, 'clarification-hook-codex');
    assert.deepEqual([row.status, row.runtimeStatus], expected ? ['pass', 'trusted'] : ['drifted', 'unknown']);
    assert.equal(item(report, 'user-clarification-hook-codex').runtimeStatus, 'trusted');
    const {decision} = await runClarificationHook({agent: 'codex', scope: 'user', cwd: f.main,
      env: {...f.env, XIESHU_PROJECT_STATE: f.filename, XIESHU_HOOK_PARENT_PROJECT_STATE: inherited},
      stdinText: JSON.stringify({cwd: f.main, hook_event_name: 'UserPromptSubmit', prompt: '核对登记库'}),
    });
    assert.equal(decision.reason === 'active-repository-hook', expected);
  };
  const other = path.join(f.directory, 'other.sqlite');
  await writeFile(other, '');
  for (const command of [legacyRelativeClarificationCommand(entry), handler.command]) {
    handler.command = command;
    await writeFile(repoFile, JSON.stringify(json));
    await writeFile(config, workspace + userGrant + await codexPromptApproval(repoFile));
    await check(f.filename, true);
    await check(other, false);
    await check(path.join(f.directory, 'missing.sqlite'), false);
    await check('relative.sqlite', false);
    await check('', false);
  }
  await rm(script);
  await check(f.filename, false);
});

test('Codex health and user Hook fallback agree on the default registry across installation modes', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const scripts = path.join(f.target, 'bin');
  await mkdir(scripts);
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: f.target,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: f.target, hook_event_name: 'UserPromptSubmit', prompt: '核对仓级 Hook',
    })});

  for (const [mode, statePath] of [['portable', undefined], ['explicit default registry', f.filename]]) {
    await rm(linkedHooks, {force: true});
    await manageClarificationHooks('install', f.target, {statePath, env: f.env});
    await writeFile(config, workspace + await codexPromptApproval(mainHooks));
    assert.equal((await userHook()).decision.reason, 'active-repository-hook');
    const ready = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(ready.status, 'pass', mode);
    assert.equal(ready.configurationStatus, 'pass', mode);
    assert.equal(ready.runtimeStatus, 'trusted', mode);
    assert.equal(ready.runtimePath, mainHooks);

    await writeFile(config, workspace + await codexPromptApproval(linkedHooks));
    assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
    const untrusted = item(await f.injection('status'), 'clarification-hook-codex');
    assert.equal(untrusted.status, 'missing', mode);
    assert.equal(untrusted.runtimeStatus, 'untrusted', mode);
  }

  const original = await readFile(mainHooks, 'utf8');
  const main = JSON.parse(original);
  await writeFile(config, workspace + await codexPromptApproval(mainHooks));
  main.hooks.PostToolUse = 1;
  await writeFile(mainHooks, JSON.stringify(main));
  assert.equal(item(await f.injection('status'), 'clarification-hook-codex').runtimeStatus, 'unknown');
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  await writeFile(mainHooks, original);

  await rm(linkedHooks);
  await manageClarificationHooks('install', f.target, {statePath: path.join(f.directory, 'other.sqlite'), env: f.env});
  await writeFile(config, workspace + await codexPromptApproval(mainHooks));
  const drifted = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.configurationStatus, 'drifted');
  assert.equal(drifted.runtimeStatus, 'trusted');
  assert.equal(drifted.runtimePath, mainHooks);

  await writeFile(linkedHooks, '{invalid');
  const conflict = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(conflict.status, 'conflict');
  assert.equal(conflict.configurationStatus, 'conflict');
  assert.equal(conflict.runtimeStatus, 'trusted');
  assert.equal(conflict.runtimePath, mainHooks);
});

test('Codex health requires a usable executable and the correct custom registry', async t => {
  const f = await fixture(t, {linkedSource: true});
  const scripts = path.join(f.directory, 'control/bin');
  const root = path.dirname(scripts);
  await mkdir(scripts, {recursive: true});
  const stopScript = path.join(scripts, 'stop-guard-hook.mjs');
  await writeFile(stopScript, '');
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {controlRoot: root, statePath: f.filename, env: f.env});
  await manageClarificationHooks('install', f.target, {controlRoot: root, env: f.env});
  for (const cwd of [f.main, f.target]) {
    await manageStopGuardHooks('install', cwd, {controlRoot: root, statePath: f.filename, env: f.env});
  }
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userConfig = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(userConfig));
  await writeFile(userConfig, `[projects."${f.main}"]\ntrust_level = "trusted"\n` +
    await codexPromptApproval(mainHooks) + await codexPromptApproval(mainHooks, 0, 'Stop'));

  const before = await f.injection('status', {root});
  const unbound = item(before, 'clarification-hook-codex');
  assert.equal(unbound.status, 'drifted');
  assert.equal(unbound.runtimeStatus, 'trusted');
  assert.equal(unbound.runtimePath, mainHooks);
  assert.equal(item(before, 'stop-hook-codex').status, 'pass');

  await rm(stopScript);
  const missingExecutable = item(await f.injection('status', {root}), 'stop-hook-codex');
  assert.equal(missingExecutable.status, 'drifted');
  assert.equal(missingExecutable.runtimeStatus, 'unknown');
  assert.equal(missingExecutable.runtimePath, mainHooks);
});

test('portable Codex Stop health follows the registry used by the running linked-worktree hook', async t => {
  const f = await fixture(t, {linkedSource: true});
  const root = fileURLToPath(new URL('../', import.meta.url));
  // Run the installed command from the linked checkout so its default registry is isolated too.
  await cp(path.join(root, 'src'), path.join(f.target, 'src'), {recursive: true});
  for (const name of ['packages', 'node_modules']) await symlink(path.join(root, name), path.join(f.target, name));
  for (const directory of [f.main, f.target]) {
    await cp(path.join(root, 'bin/stop-guard-hook.mjs'), path.join(directory, 'bin/stop-guard-hook.mjs'));
    await manageStopGuardHooks('install', directory, {agents: ['codex'], env: f.env});
  }
  const mainFile = path.join(f.main, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await manageStopGuardHooks('install', undefined, {user: true, agents: ['codex'], homeDir: f.home,
    statePath: f.filename, env: f.env});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const trustBoth = async () => writeFile(config, `[projects.${JSON.stringify(f.main)}]\ntrust_level = "trusted"\n` +
    await codexPromptApproval(mainFile, 0, 'Stop') + await codexPromptApproval(userFile, 0, 'Stop'));
  await trustBoth();
  const {command} = JSON.parse(await readFile(mainFile, 'utf8')).hooks.Stop[0].hooks[0];
  const userCommand = JSON.parse(await readFile(userFile, 'utf8')).hooks.Stop[0].hooks[0].command;
  const claims = await openWriterClaims(f.main);
  const claim = {repository, gitDir: (await f.git(f.target, 'rev-parse', '--absolute-git-dir')).trim(),
    workspaceIdentity: f.tree.identity.key, workflowId: taskId, sliceId: 'delivery',
    operationId: 'portable-stop-fixture', scopeDigest: 'a'.repeat(64)};
  try {
    claims.acquire(claim);
    claims.beginLaunch(claim);
    claims.confirmLaunch(claim, 'stop-session');
  } finally {
    claims.close();
  }

  const defaultFile = path.join(f.main, '.git/xieshu-v2/projects/registry.sqlite');
  const other = openProjectStore(defaultFile);
  other.close();
  const inputFile = path.join(f.directory, 'stop-event.json');
  await writeFile(inputFile, JSON.stringify({cwd: f.target, session_id: 'stop-session', last_assistant_message: 'done'}));
  const blocks = (installed, env, cwd = f.target, shell = '/bin/sh') => {
    // A hook can return before reading the event. Give each invocation its own file offset.
    const input = openSync(inputFile, 'r');
    try {
      const output = execFileSync(shell, ['-c', installed], {cwd, env, stdio: [input, 'pipe', 'pipe'], encoding: 'utf8'});
      return Boolean(output.trim()) && JSON.parse(output).decision === 'block';
    } finally {
      closeSync(input);
    }
  };
  for (const selected of [f.filename, defaultFile, undefined, 'relative.sqlite', path.join(f.directory, 'missing.sqlite')]) {
    const env = {...f.env};
    if (selected !== undefined) env.XIESHU_PROJECT_STATE = selected;
    const active = selected === f.filename;
    assert.equal(blocks(command, env), active, 'repository Stop for ' + selected);
    assert.equal(blocks(userCommand, env), !active, 'user Stop for ' + selected);
    const row = item(await f.injection('status', {env}), 'stop-hook-codex');
    assert.deepEqual([row.status, row.runtimeStatus, row.runtimePath],
      [active ? 'pass' : 'drifted', active ? 'trusted' : 'unknown', mainFile], String(selected));
  }

  const gitOnly = path.join(f.directory, 'git-only');
  await mkdir(gitOnly);
  await symlink(await locate('git'), path.join(gitOnly, 'git'));
  const noNode = {...f.env, PATH: gitOnly, XIESHU_PROJECT_STATE: f.filename};
  await t.test('the user launcher keeps checking when the repository shell cannot run node', async t => {
    const denied = path.join(f.directory, 'not-executable');
    const directory = path.join(f.directory, 'directory-only');
    await mkdir(denied);
    await writeFile(path.join(denied, 'node'), '', {mode: 0o644});
    await mkdir(path.join(directory, 'node'), {recursive: true});
    // In both PATH spellings, the link changes which parent directory the kernel visits for '..'.
    const withNode = path.join(f.directory, 'with-node');
    const withoutNode = path.join(f.directory, 'without-node');
    await mkdir(path.join(withNode, 'child'), {recursive: true});
    await mkdir(path.join(withoutNode, 'child'), {recursive: true});
    await symlink(process.execPath, path.join(withNode, 'node'));
    const intoWith = path.join(withoutNode, 'into-with');
    const intoWithout = path.join(withNode, 'into-without');
    await symlink(path.join(withNode, 'child'), intoWith);
    await symlink(path.join(withoutNode, 'child'), intoWithout);
    const relativeTools = path.relative(f.target, path.join(f.directory, 'tools'));
    await symlink(process.execPath, path.join(f.target, 'node'));
    for (const [name, searchPath, available] of [
      ['missing', gitOnly, false],
      ['non-executable file and directory', [denied, directory, gitOnly].join(path.delimiter), false],
      ['executable after unusable entries', [directory, denied, relativeTools, gitOnly].join(path.delimiter), true],
      ['empty component searches the shell cwd', path.delimiter + gitOnly, true],
      ['absolute symlink before .. reaches a missing node', intoWithout + '/..' + path.delimiter + gitOnly, false],
      ['absolute symlink before .. reaches an executable node', intoWith + '/..' + path.delimiter + gitOnly, true],
      ['relative symlink before .. reaches a missing node', path.relative(f.target, intoWithout) + '/..' + path.delimiter + gitOnly, false],
      ['relative symlink before .. reaches an executable node', path.relative(f.target, intoWith) + '/..' + path.delimiter + gitOnly, true],
    ]) {
      await t.test(name, async () => {
        const env = {...noNode, PATH: searchPath};
        const shellFindsNode = execFileSync('/bin/sh', ['-c', 'command -v node >/dev/null && printf yes || printf no'],
          {cwd: f.target, env, encoding: 'utf8'}) === 'yes';
        assert.equal(shellFindsNode, available);
        const row = item(await f.injection('status', {env}), 'stop-hook-codex');
        const decisions = {repositoryBlocks: blocks(command, env), userBlocks: blocks(userCommand, env)};
        assert.deepEqual({config: row.configurationStatus, runtime: row.runtimeStatus, status: row.status, ...decisions},
          {config: 'pass', runtime: available ? 'trusted' : 'unknown', status: available ? 'pass' : 'unknown',
            repositoryBlocks: available, userBlocks: !available});
      });
    }
    const broken = path.join(f.directory, 'broken-shim');
    const ordinary = path.join(f.directory, 'node-install/bin');
    const opaque = path.join(f.directory, 'opaque-shim');
    const unrelated = path.join(f.directory, 'unrelated-program');
    const truncated = path.join(f.directory, 'truncated-elf');
    for (const directory of [broken, ordinary, opaque, unrelated, truncated]) await mkdir(directory, {recursive: true});
    await writeFile(path.join(broken, 'node'), '#!' + path.join(f.directory, 'removed-interpreter') + '\n', {mode: 0o755});
    await cp(process.execPath, path.join(ordinary, 'node'), {mode: constants.COPYFILE_FICLONE});
    await symlink('/usr/bin/true', path.join(unrelated, 'node'));
    await writeFile(path.join(truncated, 'node'), Buffer.from([0x7f, 0x45, 0x4c, 0x46]), {mode: 0o755});
    const marker = path.join(f.directory, 'shim-invocation');
    await writeFile(path.join(opaque, 'node'), '#!/bin/sh\nprintf x >> "' + marker + '"\nprintf "{}\n"\n', {mode: 0o755});
    for (const [name, dirs, shell] of [
      ['missing shebang interpreter', [broken], '/bin/sh'],
      ['separate native Node installation', [ordinary], '/bin/sh'],
      ['missing interpreter before working Node in sh', [broken, ordinary], '/bin/sh'],
      ['missing interpreter before working Node in bash', [broken, ordinary], '/bin/bash'],
      ['working Node before broken shim', [ordinary, broken], '/bin/sh'],
      ['different ELF executable named node shadows the actual Node', [unrelated, ordinary], '/bin/sh'],
      ['ELF magic alone does not identify Node', [truncated], '/bin/sh'],
      ['opaque script intercepts Node', [opaque, ordinary], '/bin/sh'],
    ]) await t.test(name, async () => {
      const env = {...noNode, SHELL: shell, PATH: [...dirs, gitOnly].join(path.delimiter)};
      const runsNode = name !== 'opaque script intercepts Node' && spawnSync(shell, ['-c', 'node -p 42'],
        {cwd: f.target, env, encoding: 'utf8'}).stdout.trim() === '42';
      assert.equal(execFileSync(shell, ['-c', 'command -v node'], {cwd: f.target, env, encoding: 'utf8'}).trim(),
        path.join(dirs[0], 'node'));
      const row = item(await f.injection('status', {env}), 'stop-hook-codex');
      await assert.rejects(readFile(marker), {code: 'ENOENT'}); // health must not invoke the shim
      const repositoryBlocks = blocks(command, env, f.target, shell);
      const userBlocks = blocks(userCommand, env, f.target, shell);
      assert.deepEqual({config: row.configurationStatus, runtime: row.runtimeStatus, repositoryBlocks, userBlocks}, {
        config: 'pass', runtime: runsNode ? 'trusted' : 'unknown', repositoryBlocks: runsNode, userBlocks: !runsNode,
      });
      if (name === 'opaque script intercepts Node') assert.equal(await readFile(marker, 'utf8'), 'x');
    });
    const customShell = {...noNode, SHELL: '/bin/sh', PATH: [broken, ordinary, gitOnly].join(path.delimiter)};
    assert.equal(blocks(command, customShell, f.target, '/bin/bash'), false);
    assert.equal(blocks(userCommand, customShell, f.target, '/bin/bash'), true,
      'a live user launcher uses the actual Hook shell even when SHELL indicates a different login shell');
    const partial = {HOME: f.home, XIESHU_PROJECT_STATE: f.filename};
    assert.equal(item(await f.injection('status', {env: partial}), 'stop-hook-codex').runtimeStatus, 'trusted');
    const defaultPath = execFileSync('/bin/sh', ['-c', 'printf %s "$PATH"'], {env: partial, encoding: 'utf8'});
    assert.equal(hasActiveRepoStopGuard(f.target, 'codex', f.filename, {env: partial}),
      hasActiveRepoStopGuard(f.target, 'codex', f.filename, {env: {...partial, PATH: defaultPath}}),
      'a live session with no PATH uses the shell default');
  });

  // With no override a shared default can also do the work.
  await rm(defaultFile);
  await symlink(f.filename, defaultFile);
  assert.equal(blocks(command, f.env), true);
  assert.equal(blocks(userCommand, f.env), false);

  // The payload still names the linked tree when the shell is outside Git.
  assert.equal(blocks(command, f.env, f.directory), false);
  assert.equal(blocks(userCommand, f.env, f.directory), true);

  // The previous portable command also resolves the checkout with Git.
  const mainDefinition = JSON.parse(await readFile(mainFile, 'utf8'));
  const legacy = command.replace('root=$(git ', `root=''; if [ -z "$root" ]; then root=$(git `)
    .replace('2>/dev/null); if', '2>/dev/null); fi; if');
  mainDefinition.hooks.Stop[0].hooks[0].command = legacy;
  await writeFile(mainFile, JSON.stringify(mainDefinition));
  await trustBoth();
  assert.equal(blocks(legacy, f.env), true);
  assert.equal(blocks(userCommand, f.env), false);
  assert.equal(blocks(legacy, noNode), false);
  assert.equal(blocks(userCommand, noNode), true);
  const different = {...f.env, XIESHU_PROJECT_STATE: path.join(f.directory, 'not-registered.sqlite')};
  assert.equal(blocks(legacy, different), false);
  assert.equal(blocks(userCommand, different), true);

  // An old bound launcher did not save the session registry before overwriting it.
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  await writeFile(launcher, (await readFile(launcher, 'utf8')).replace(/^export XIESHU_HOOK_PARENT_PROJECT_STATE=.*\n/m, ''));
  assert.equal(blocks(userCommand, different), true);

  // An explicit directory binding still establishes the same registry through an older user launcher.
  await rm(mainFile);
  await manageStopGuardHooks('install', f.main, {agents: ['codex'], statePath: f.filename, env: f.env});
  await trustBoth();
  const bound = JSON.parse(await readFile(mainFile, 'utf8')).hooks.Stop[0].hooks[0].command;
  assert.equal(blocks(bound, different, f.directory), true);
  assert.equal(blocks(userCommand, different, f.directory), false);
  assert.equal(blocks(bound, noNode, f.directory), false);
  assert.equal(blocks(userCommand, noNode, f.directory), true);
});

test('an implicit Codex binding is healthy only if the control checkout uses the same default registry', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const control = path.join(f.directory, 'shared-control');
  const external = path.join(f.directory, 'external-control');
  await f.git(f.main, 'worktree', 'add', '--quiet', '--detach', control);
  await f.git(f.directory, 'init', '--quiet', '--template=', external);
  const externalRegistry = path.join(external, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(externalRegistry), {recursive: true});
  await writeFile(externalRegistry, '');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const linkedHooks = path.join(f.target, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(config));
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;

  for (const [root, status, runtimeStatus] of [[control, 'pass', 'trusted'], [external, 'drifted', 'unknown']]) {
    await mkdir(path.join(root, 'bin'));
    await writeFile(path.join(root, 'bin/clarification-hook.mjs'), '');
    await rm(mainHooks, {force: true});
    await rm(linkedHooks, {force: true});
    for (const cwd of [f.main, f.target]) await manageClarificationHooks('install', cwd, {controlRoot: root, env: f.env});
    await writeFile(config, workspace + await codexPromptApproval(mainHooks));
    const result = item(await f.injection('status', {root}), 'clarification-hook-codex');
    assert.equal(result.status, status);
    assert.equal(result.runtimeStatus, runtimeStatus);
    assert.equal(result.runtimePath, mainHooks);
  }

  const externalStore = openProjectStore(externalRegistry);
  try { externalStore.put(f.registration); } finally { externalStore.close(); }
  const controlDefault = item(await f.injection('status', {root: external, filename: externalRegistry}), 'clarification-hook-codex');
  assert.equal(controlDefault.status, 'pass');
  assert.equal(controlDefault.runtimeStatus, 'trusted');
  const equivalentRegistry = `${path.dirname(externalRegistry)}/./${path.basename(externalRegistry)}`;
  const equivalent = item(await f.injection('status', {root: external, filename: equivalentRegistry}), 'clarification-hook-codex');
  assert.equal(equivalent.status, 'pass');
  assert.equal(equivalent.runtimeStatus, 'trusted');
});

test('a standalone release does not report an implicit Codex Stop binding as usable', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const root = path.join(f.directory, 'standalone');
  await mkdir(path.join(root, 'bin'), {recursive: true});
  await writeFile(path.join(root, 'bin/stop-guard-hook.mjs'), '');
  for (const cwd of [f.main, f.target]) await manageStopGuardHooks('install', cwd, {controlRoot: root, env: f.env});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userConfig = path.join(f.home, '.codex/config.toml');
  await mkdir(path.dirname(userConfig));
  await writeFile(userConfig, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks, 0, 'Stop'));
  const result = item(await f.injection('status', {root}), 'stop-hook-codex');
  assert.equal(result.status, 'drifted');
  assert.equal(result.runtimeStatus, 'unknown');
  assert.equal(result.runtimePath, mainHooks);
});

test('a JSON-disabled Codex handler keeps its position while TOML controls its runtime state', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const scripts = path.join(f.target, 'bin');
  await mkdir(scripts);
  await writeFile(path.join(scripts, 'clarification-hook.mjs'), '');
  await manageClarificationHooks('install', f.main, {statePath: f.filename, env: f.env});
  await manageClarificationHooks('install', f.target, {env: f.env});
  await f.injection('apply', {user: true});
  const userFile = path.join(f.home, '.codex/hooks.json');
  const mainFile = path.join(f.main, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  await writeFile(trustFile, workspace + await codexPromptApproval(mainFile) + await codexPromptApproval(userFile));
  for (const cwd of [f.main, f.target]) {
    const file = path.join(cwd, '.codex/hooks.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.hooks.UserPromptSubmit[0].hooks[0].enabled = false;
    await writeFile(file, JSON.stringify(config));
  }
  for (const stale of [false, true]) {
    if (stale) {
      for (const cwd of [f.main, f.target]) {
        const file = path.join(cwd, '.codex/hooks.json');
        const config = JSON.parse(await readFile(file, 'utf8'));
        config.hooks.UserPromptSubmit[0].hooks[0].command += ' # previous release';
        await writeFile(file, JSON.stringify(config));
      }
    }
    const result = item(await f.injection('plan'), 'clarification-hook-codex');
    assert.equal(result.status, 'disabled');
    assert.equal(result.configurationStatus, 'disabled');
    assert.equal(result.runtimeStatus, stale ? 'unknown' : 'trusted');
    assert.equal(result.change, 'skip');
  }

  for (const cwd of [f.main, f.target]) {
    const file = path.join(cwd, '.codex/hooks.json');
    const config = JSON.parse(await readFile(file, 'utf8'));
    config.hooks.UserPromptSubmit.push(config.hooks.UserPromptSubmit[0]);
    await writeFile(file, JSON.stringify(config));
  }
  const duplicatesReport = await f.injection('plan');
  const duplicates = item(duplicatesReport, 'clarification-hook-codex');
  assert.equal(duplicates.configurationStatus, 'drifted');
  assert.equal(duplicates.runtimeStatus, 'unknown');
  assert.equal(duplicates.change, 'skip');

  const disabledPositions = [0, 1].map(index =>
    `[hooks.state."${mainFile}:${promptEventKey}:${index}:0"]\nenabled = false\n`).join('');
  await writeFile(trustFile, workspace + disabledPositions + await codexPromptApproval(userFile));
  const inactive = await f.injection('plan');
  assert.equal(item(inactive, 'clarification-hook-codex').runtimeStatus, 'disabled');
  assert.equal(inactive.planId, duplicatesReport.planId);

  const userConfig = JSON.parse(await readFile(userFile, 'utf8'));
  const handler = userConfig.hooks.UserPromptSubmit[0].hooks[0];
  handler.enabled = false;
  await writeFile(userFile, JSON.stringify(userConfig));
  const user = item(await f.injection('plan', {user: true}), 'user-clarification-hook-codex');
  assert.equal(user.status, 'disabled');
  assert.equal(user.configurationStatus, 'disabled');
  assert.equal(user.runtimeStatus, 'trusted');
  assert.equal(user.change, 'skip');
  handler.command += ' # previous release';
  await writeFile(userFile, JSON.stringify(userConfig));
  const modified = item(await f.injection('plan', {user: true}), 'user-clarification-hook-codex');
  assert.equal(modified.runtimeStatus, 'modified');
  assert.equal(modified.change, 'skip');
});

test('an explicitly installed Codex binding accepts a registry path alias for the same file', async t => {
  const f = await fixture(t, {linkedSource: true});
  const registryAlias = `${path.dirname(f.filename)}/./${path.basename(f.filename)}`;
  const control = path.join(f.directory, 'release');
  const controlAlias = path.join(f.directory, 'active-release');
  await mkdir(path.join(control, 'bin'), {recursive: true});
  await writeFile(path.join(control, 'bin/clarification-hook.mjs'), '');
  await symlink(control, controlAlias);
  for (const cwd of [f.main, f.target]) {
    await manageClarificationHooks('install', cwd, {controlRoot: controlAlias, statePath: registryAlias, env: f.env});
  }
  const config = path.join(f.home, '.codex/config.toml');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  await mkdir(path.dirname(config));
  await writeFile(config, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks));
  const alias = item(await f.injection('status', {root: control}), 'clarification-hook-codex');
  assert.equal(alias.status, 'pass');
  assert.equal(alias.runtimeStatus, 'trusted');
  assert.equal(alias.runtimePath, mainHooks);

  const script = path.join(control, 'bin/clarification-hook.mjs');
  await chmod(script, 0);
  if (await access(script, constants.R_OK).then(() => false, () => true)) {
    const unreadable = item(await f.injection('status', {root: control}), 'clarification-hook-codex');
    assert.equal(unreadable.status, 'drifted');
    assert.equal(unreadable.runtimeStatus, 'unknown');
  } else {
    t.diagnostic('当前用户拥有绕过文件权限的能力');
  }
});

test('a portable Codex symlink uses the registry of the resolved entry point', async t => {
  const f = await fixture(t, {linkedSource: true, defaultRegistry: true});
  const external = path.join(f.directory, 'external-release');
  await f.git(f.directory, 'init', '--quiet', '--template=', external);
  const externalRegistry = path.join(external, '.git/xieshu-v2/projects/registry.sqlite');
  await mkdir(path.dirname(externalRegistry), {recursive: true});
  await writeFile(externalRegistry, '');
  const script = path.join(external, 'bin/clarification-hook.mjs');
  await mkdir(path.dirname(script));
  await writeFile(script, '');
  for (const cwd of [f.main, f.target]) {
    await mkdir(path.join(cwd, 'bin'));
    await symlink(script, path.join(cwd, 'bin/clarification-hook.mjs'));
    await manageClarificationHooks('install', cwd, {env: f.env});
  }
  const config = path.join(f.home, '.codex/config.toml');
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  await mkdir(path.dirname(config));
  await writeFile(config, `[projects."${f.main}"]\ntrust_level = "trusted"\n` + await codexPromptApproval(mainHooks));
  const userHook = () => runClarificationHook({agent: 'codex', scope: 'user', cwd: f.target,
    filename: f.filename, env: f.env, stdinText: JSON.stringify({
      cwd: f.target, hook_event_name: 'UserPromptSubmit', prompt: '核对登记库',
    })});
  assert.notEqual((await userHook()).decision.reason, 'active-repository-hook');
  const drifted = item(await f.injection('plan'), 'clarification-hook-codex');
  assert.equal(drifted.status, 'drifted');
  assert.equal(drifted.runtimeStatus, 'unknown');
  assert.equal(drifted.change, 'skip');

  await rm(externalRegistry);
  const fallback = item(await f.injection('status'), 'clarification-hook-codex');
  assert.equal(fallback.status, 'pass');
  assert.equal(fallback.runtimeStatus, 'trusted');
  assert.equal((await userHook()).decision.reason, 'active-repository-hook');
});

test('a Codex positional disable remains visible after its command changes', async t => {
  const f = await fixture(t, {linkedSource: true});
  for (const cwd of [f.main, f.target]) await manageClarificationHooks('install', cwd, {statePath: f.filename, env: f.env});
  await f.injection('apply', {user: true});
  const mainHooks = path.join(f.main, '.codex/hooks.json');
  const userHooks = path.join(f.home, '.codex/hooks.json');
  const config = path.join(f.home, '.codex/config.toml');
  for (const file of [mainHooks, userHooks]) {
    const existing = JSON.parse(await readFile(file, 'utf8'));
    existing.hooks.UserPromptSubmit[0].hooks[0].command += ' # previous release';
    await writeFile(file, JSON.stringify(existing));
  }
  const workspace = `[projects."${f.main}"]\ntrust_level = "trusted"\n`;
  const approved = workspace + await codexPromptApproval(mainHooks);
  const oldUserApproval = `[hooks.state."${userHooks}:${promptEventKey}:0:0"]\ntrusted_hash = "old"\n`;
  await writeFile(config, approved + oldUserApproval);
  const before = await f.injection('plan');
  assert.equal(item(before, 'clarification-hook-codex').runtimeStatus, 'unknown');
  assert.equal(item(before, 'user-clarification-hook-codex').configurationStatus, 'drifted');
  assert.equal(item(before, 'user-clarification-hook-codex').runtimeStatus, 'modified');

  const disabled = approved + 'enabled = false\n' + `[hooks.state."${userHooks}:${promptEventKey}:0:0"]\nenabled = false\n`;
  await writeFile(config, disabled);
  const after = await f.injection('plan');
  const repo = item(after, 'clarification-hook-codex');
  assert.equal(repo.status, 'disabled');
  assert.equal(repo.configurationStatus, 'pass');
  assert.equal(repo.runtimeStatus, 'disabled');
  assert.equal(repo.runtimePath, mainHooks);
  assert.equal(repo.change, 'skip');
  const user = item(after, 'user-clarification-hook-codex');
  assert.equal(user.status, 'drifted');
  assert.equal(user.configurationStatus, 'drifted');
  assert.equal(user.runtimeStatus, 'disabled');
  assert.equal(after.planId, before.planId);
  assert.equal(await readFile(config, 'utf8'), disabled);
});

test('injection preserves a disabled Codex position during a matcher migration', async t => {
  const f = await fixture(t);
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const installed = JSON.parse(await readFile(file, 'utf8'));
  const groups = installed.hooks.PreToolUse;
  groups[0].matcher = 'OldMatcher';
  groups.push({matcher: 'Bash', hooks: [{type: 'command', command: 'echo user-hook'}]});
  const previous = JSON.stringify(installed);
  await writeFile(file, previous);
  const previousPlan = await f.injection('plan', {user: true});
  assert.equal(item(previousPlan, 'user-pretool-hook-codex').change, 'update');

  const disable = `[hooks.state."${file}:pre_tool_use:0:0"]\nenabled = false\n`;
  await writeFile(trustFile, disable);
  const nextPlan = await f.injection('plan', {user: true});
  const row = item(nextPlan, 'user-pretool-hook-codex');
  assert.equal(row.configurationStatus, 'drifted');
  assert.equal(row.runtimeStatus, 'disabled');
  assert.equal(row.change, 'skip');
  assert.equal(nextPlan.planId, previousPlan.planId);

  const applied = await f.injection('apply', {user: true, planId: previousPlan.planId});
  assert.equal(applied.expired, undefined);
  assert.ok(applied.results.every(result => result.id !== 'user-pretool-hook-codex'));
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), disable);

  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const standalone = await exec(process.execPath, [projectCli, 'pretool-guard-hooks', 'install', '--user'], {
    cwd: f.directory, env: {...f.env, XIESHU_PROJECT_STATE: f.filename},
  });
  const direct = JSON.parse(standalone.stdout).agents.codex;
  assert.equal(direct.change, 'none');
  assert.match(direct.positionBlocker, /已停用/);
  assert.equal(await readFile(file, 'utf8'), previous);

  await rm(trustFile);
  groups[1].hooks[0].enabled = false;
  const thirdPartyDisabled = JSON.stringify(installed);
  await writeFile(file, thirdPartyDisabled);
  const thirdPartyPlan = await f.injection('plan', {user: true});
  assert.equal(item(thirdPartyPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: thirdPartyPlan.planId});
  assert.equal(await readFile(file, 'utf8'), thirdPartyDisabled);

  delete groups[1].hooks[0].enabled;
  await writeFile(file, previous);
  const group = groups[1];
  const handler = group.hooks[0];
  const fingerprint = createHash('sha256').update(JSON.stringify({
    event_name: 'pre_tool_use', hooks: [{async: false, command: handler.command, timeout: 600, type: 'command'}], matcher: group.matcher,
  })).digest('hex');
  const approval = `[hooks.state."${file}:pre_tool_use:1:0"]\ntrusted_hash = "sha256:${fingerprint}"\n`;
  await writeFile(trustFile, approval);
  const approvedPosition = {filename: file, event: 'PreToolUse', group, handler, groupIndex: 1, handlerIndex: 0};
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), approvedPosition), 'trusted');
  const approvedPlan = await f.injection('plan', {user: true});
  assert.equal(approvedPlan.planId, previousPlan.planId);
  assert.equal(item(approvedPlan, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: approvedPlan.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const unreadable = '[incomplete';
  await writeFile(trustFile, unreadable);
  const unknownTrust = await f.injection('plan', {user: true});
  assert.equal(unknownTrust.planId, previousPlan.planId);
  assert.equal(item(unknownTrust, 'user-pretool-hook-codex').change, 'skip');
  await f.injection('apply', {user: true, planId: unknownTrust.planId});
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), unreadable);
});

test('a missing user-level Codex definition also reports unknown runtime state', async t => {
  const f = await fixture(t);
  const file = path.join(f.home, '.codex/hooks.json');
  await mkdir(path.dirname(file));
  await writeFile(file, JSON.stringify({hooks: {UserPromptSubmit: [{hooks: [{type: 'command', command: 'echo user-hook'}]}]}}));
  const result = item(await f.injection('status', {user: true}), 'user-clarification-hook-codex');
  assert.equal(result.status, 'missing');
  assert.equal(result.configurationStatus, 'missing');
  assert.equal(result.runtimeStatus, 'unknown');
});

test('standalone communication changes preserve approvals from the configured Codex home', async t => {
  const f = await fixture(t);
  const codexHome = path.join(f.directory, 'codex-home');
  await mkdir(codexHome);
  const projectCli = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const hooks = action => exec(process.execPath, [projectCli, 'communication', action, f.target], {
    cwd: f.directory, env: {...f.env, CODEX_HOME: codexHome},
  });
  await hooks('install-hooks');
  const file = path.join(f.target, '.codex/hooks.json');
  const config = JSON.parse(await readFile(file, 'utf8'));
  const group = config.hooks.Stop[0];
  const owned = group.hooks[0];
  const handler = {type: 'command', command: 'echo external-hook', timeout: 600};
  group.hooks = [owned, {...owned}, handler];
  const previous = JSON.stringify(config);
  await writeFile(file, previous);
  const trustFile = path.join(codexHome, 'config.toml');
  const approval = await codexPromptApproval(file, 0, 'Stop', 2);
  await writeFile(trustFile, approval);
  assert.equal(codexHookTrust(readCodexHookTrust(trustFile), {
    filename: file, event: 'Stop', group, handler, groupIndex: 0, handlerIndex: 2,
  }), 'trusted');

  const installed = JSON.parse((await hooks('install-hooks')).stdout);
  const stop = installed.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(stop.change, 'none');
  assert.match(stop.positionBlocker, /授权位置/);
  assert.equal(await readFile(file, 'utf8'), previous);
  assert.equal(await readFile(trustFile, 'utf8'), approval);

  const uninstalled = JSON.parse((await hooks('uninstall-hooks')).stdout);
  const retained = uninstalled.find(report => report.agents.codex?.event === 'Stop').agents.codex;
  assert.equal(retained.change, 'none');
  assert.match(retained.positionBlocker, /授权位置/);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).hooks.Stop, config.hooks.Stop);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
});

test('uninstall keeps the shared launcher when removal would move a third-party approval', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const trustFile = path.join(f.home, '.codex/config.toml');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const original = await readFile(file, 'utf8');
  const originalLauncher = await readFile(launcher, 'utf8');
  const config = JSON.parse(original);
  const group = config.hooks.UserPromptSubmit[0];
  group.hooks.push({type: 'command', command: 'echo unrelated', timeout: 600});
  const withThirdParty = JSON.stringify(config);
  await writeFile(file, withThirdParty);
  const approval = await codexPromptApproval(file, 0, 'UserPromptSubmit', 1);
  await writeFile(trustFile, approval);

  const options = {user: true, uninstall: true};
  const plan = await f.injection('plan', options);
  assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
  assert.equal(item(plan, 'hook-launcher').change, 'skip');
  const held = await f.injection('apply', {...options, planId: plan.planId});
  assert.deepEqual(held.results, []);
  assert.equal(await readFile(file, 'utf8'), withThirdParty);
  assert.equal(await readFile(trustFile, 'utf8'), approval);
  assert.equal(await readFile(launcher, 'utf8'), originalLauncher);

  const disabled = `[hooks.state."${file}:${promptEventKey}:0:0"]\nenabled = false\n`;
  const ownedOnly = JSON.parse(original);
  ownedOnly.hooks.UserPromptSubmit = [ownedOnly.hooks.UserPromptSubmit[0]];
  await writeFile(file, JSON.stringify(ownedOnly));
  await writeFile(trustFile, disabled);
  assert.equal(item(await f.injection('plan', options), 'user-clarification-hook-codex').change, 'remove');
  await f.injection('apply', options);
  await assert.rejects(readFile(file, 'utf8'), {code: 'ENOENT'});
  assert.equal(await readFile(trustFile, 'utf8'), disabled);
});

test('用户级注入升级旧命令，切换发布与登记库只更新两个启动器', async t => {
  const f = await fixture(t);
  const roots = [path.join(f.directory, 'release-A'), path.join(f.directory, 'release-B')];
  for (const root of roots) {
    await mkdir(root);
    await symlink(new URL('../bin/', import.meta.url), path.join(root, 'bin'));
  }
  const [codex, claude, gemini] = ['.codex/hooks.json', '.claude/settings.json', '.gemini/config/hooks.json']
    .map(file => path.join(f.home, file));
  const readConfigs = () => Promise.all([codex, claude, gemini].map(file => readFile(file)));
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const oldScript = path.join(roots[0], 'bin/clarification-hook.mjs');
  const fallback = "printf '%s\\n' '{}'";
  const legacy = {type: 'command', timeout: 10, command: `: xieshu-clarification-hook; if [ -f '${oldScript}' ]; then ` +
    `XIESHU_PROJECT_STATE='${f.filename}' node '${oldScript}' --agent codex --scope user || ${fallback}; else ${fallback}; fi`};
  const custom = {type: 'command', command: 'echo user-owned'};
  await mkdir(path.dirname(codex));
  await writeFile(codex, JSON.stringify({hooks: {UserPromptSubmit: [{hooks: [custom, legacy]}]}, keep: true}));
  const first = {user: true, root: roots[0]};
  const plan = await f.injection('plan', first);
  assert.equal(item(plan, 'user-clarification-hook-codex').status, 'drifted');
  assert.equal(item(plan, 'user-clarification-hook-codex').change, 'update');
  assert.equal(plan.items.filter(row => row.id.startsWith('user-communication-hook-') && row.change === 'install').length, 14);
  const installed = await f.injection('apply', {...first, planId: plan.planId});
  assert.ok(installed.results.every(row => row.status === 'applied'));
  assert.equal((await stat(launcher)).mode & 0o777, 0o755);
  const original = await readConfigs();
  const [codexConfig, claudeConfig, geminiConfig] = original.map(bytes => JSON.parse(bytes));
  for (const contents of original) {
    assert.ok(!contents.includes(roots[0]));
    assert.ok(!contents.includes(f.filename));
  }
  function check(handler, key, agent, timeout) {
    assert.equal(handler.type, 'command');
    assert.ok(handler.command.includes(launcher), handler.command);
    assert.ok(handler.command.includes(` ${key} --agent ${agent} --scope user`), handler.command);
    assert.equal(handler.timeout, timeout);
  }
  const common = {SessionStart: ['communication'], UserPromptSubmit: ['clarification', 'communication'],
    Stop: ['stop-guard', 'communication'], SessionEnd: ['communication'], PreToolUse: ['pretool-guard']};
  for (const [agent, config, ending] of [['codex', codexConfig, 'Interrupt'], ['claude', claudeConfig, 'StopFailure']]) {
    const expected = {...common, [ending]: ['communication']};
    assert.deepEqual(Object.keys(config.hooks).sort(), Object.keys(expected).sort());
    for (const [event, keys] of Object.entries(expected)) {
      const handlers = config.hooks[event].flatMap(group => group.hooks).filter(h => h.command !== custom.command);
      assert.equal(handlers.length, keys.length);
      for (const key of keys) {
        const handler = handlers.find(h => h.command.includes(` ${key} --agent `));
        assert.ok(handler, `${agent} ${event} ${key}`);
        check(handler, key, agent, [ending, 'SessionEnd'].includes(event) ? 3 : 10);
      }
    }
  }
  assert.deepEqual(Object.keys(geminiConfig).sort(), ['xieshu-clarification', 'xieshu-communication', 'xieshu-pretool-guard', 'xieshu-stop-guard']);
  assert.deepEqual(Object.keys(geminiConfig['xieshu-communication']).sort(), ['PreInvocation', 'PreToolUse', 'SessionStart', 'Stop']);
  for (const [event, entries] of Object.entries(geminiConfig['xieshu-communication'])) {
    assert.equal(entries.length, 1);
    if (event === 'PreToolUse') {
      assert.equal(entries[0].matcher, 'schedule');
      assert.equal(entries[0].hooks.length, 1);
      check(entries[0].hooks[0], 'communication', 'antigravity', 10);
    } else {
      check(entries[0], 'communication', 'antigravity', 10);
    }
  }
  assert.equal(geminiConfig['xieshu-pretool-guard'].PreToolUse.length, 1);
  assert.equal(geminiConfig['xieshu-pretool-guard'].PreToolUse[0].matcher, pretoolHookDefinition.matchers.antigravity);
  check(geminiConfig['xieshu-pretool-guard'].PreToolUse[0].hooks[0], 'pretool-guard', 'antigravity', 10);
  check(geminiConfig['xieshu-clarification'].PreInvocation[0], 'clarification', 'antigravity', 10);
  check(geminiConfig['xieshu-stop-guard'].Stop[0], 'stop-guard', 'antigravity', 10);

  const second = {user: true, root: roots[1], filename: path.join(f.directory, 'next-registry.sqlite')};
  const updated = await f.injection('apply', second);
  assert.deepEqual(updated.results.map(({id, change, status}) => [id, change, status]).sort(),
    [['cli', 'update', 'applied'], ['hook-launcher', 'update', 'applied']]);
  assert.deepEqual(await readConfigs(), original);
  for (const id of ['cli', 'hook-launcher']) {
    const text = await readFile(item(updated.readback, id).path, 'utf8');
    assert.ok(text.includes(roots[1]) && text.includes(second.filename));
  }
  assert.deepEqual((await f.injection('apply', second)).results, []);

  const end = codexConfig.hooks.SessionEnd[0].hooks[0];
  end.timeout = 10;
  await writeFile(codex, JSON.stringify(codexConfig));
  const repair = await f.injection('plan', second);
  assert.equal(item(repair, 'user-communication-hook-codex-sessionend').status, 'drifted');
  assert.equal((await f.injection('apply', {...second, planId: repair.planId})).results.length, 1);
  assert.deepEqual(await readConfigs(), original);
  const removed = await f.injection('apply', {...second, uninstall: true});
  assert.ok(removed.results.every(row => row.status === 'applied'));
  assert.equal(removed.results.filter(row => row.id.startsWith('user-communication-hook-') && row.change === 'remove').length, 14);
  assert.deepEqual(JSON.parse(await readFile(codex)), {hooks: {UserPromptSubmit: [{hooks: [custom]}]}, keep: true});
  for (const file of [claude, gemini, launcher]) await assert.rejects(readFile(file), {code: 'ENOENT'});
});

test('用户级启动器与已有文件冲突时保留三端 Hook 配置', async t => {
  const f = await fixture(t);
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  await mkdir(path.dirname(launcher), {recursive: true});
  await writeFile(launcher, 'user executable', {mode: 0o755});
  const codex = path.join(f.home, '.codex/hooks.json');
  await mkdir(path.dirname(codex));
  const untouched = '{"hooks":{},"keep":true}\n';
  await writeFile(codex, untouched);
  const plan = await f.injection('plan', {user: true});
  assert.equal(item(plan, 'hook-launcher').status, 'conflict');
  assert.equal(item(plan, 'user-communication-hook-codex-stop').change, 'skip');
  await f.injection('apply', {user: true, planId: plan.planId});
  assert.equal(await readFile(launcher, 'utf8'), 'user executable');
  assert.equal(await readFile(codex, 'utf8'), untouched);
  for (const file of ['.claude/settings.json', '.gemini/config/hooks.json']) {
    await assert.rejects(readFile(path.join(f.home, file)), {code: 'ENOENT'});
  }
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
  const codexHome = path.join(f.directory, 'codex-profile');
  const env = {...f.env, CODEX_HOME: codexHome, PATH: fakeBin + path.delimiter + f.env.PATH, XIESHU_PROJECT_STATE: f.filename,
    ORCA_CLI_COMMAND: path.join(fakeBin, 'orca')};
  const command = async (program, args, cwd) => {
    try {
      const {stdout} = await exec(program, args, {env, cwd});
      return {code: 0, result: JSON.parse(stdout)};
    } catch (error) {
      return {code: error.code, result: JSON.parse(error.stdout)};
    }
  };
  const cli = (...args) => command(process.execPath, ['bin/project.mjs', ...args]);
  const xieshu = (...args) => command(path.join(f.home, '.local/bin/xieshu'), args, f.target);
  await mkdir(codexHome);
  const hooks = path.join(codexHome, 'hooks.json');
  const config = path.join(codexHome, 'config.toml');
  const other = {type: 'command', command: 'echo other'};
  const old = {type: 'command', command: ': xieshu-stop-guard-hook; older entry'};
  await writeFile(hooks, JSON.stringify({hooks: {Stop: [{hooks: [other]}, {hooks: [other, old]}]}}));
  const toml = [
    '[hooks.state]', `[hooks.state."${hooks}:stop:0:0"]`, 'enabled = false',
    `[hooks.state."${hooks}:stop:1:1"]`, 'enabled = false',
    `[hooks.state."${hooks}:stop:2:0"]`, 'trusted_hash = "obsolete-fixture"',
    `[hooks.state."${f.main}/.codex/hooks.json:session_start:0:0"]`, 'enabled = false', '',
  ].join('\n');
  await writeFile(config, toml);
  assert.equal((await cli('injection', 'apply', '--user')).code, 0);
  const shared = await xieshu('injection', 'status', '--user');
  const trust = item(shared.result, 'user-codex-hook-trust');
  assert.equal(trust.path, config);
  assert.match(trust.repair, /Codex.*\/hooks.*允许/);
  assert.match(trust.reason, /缺少信任记录/);
  assert.match(trust.reason, /已禁用/);
  assert.match(trust.reason, /重新授权/);
  assert.equal(trust.records.length, 8);
  assert.deepEqual(trust.records.filter(row => row.event === 'Stop').map(row => [row.groupIndex, row.handlerIndex, row.status]),
    [[1, 1, 'disabled'], [2, 0, 'modified']]);
  assert.equal(trust.records.find(row => row.event === 'SessionStart').status, 'untrusted');
  const status = await cli('injection', 'status', repository);
  assert.equal(status.code, 0);
  const plan = await cli('injection', 'plan', repository);
  const expired = await cli('injection', 'apply', repository, '--uninstall', '--plan-id', plan.result.planId);
  assert.equal(expired.code, 1);
  assert.equal(expired.result.expired, true);
  assert.deepEqual(expired.result.results, []);
  assert.deepEqual(expired.result.readback, status.result);
  const doctor = await xieshu('doctor');
  assert.deepEqual(doctor.result.injection, status.result);
  assert.equal(item(doctor.result.injection, 'onboarding').status, 'pass');
  assert.equal(gitHook(doctor.result.injection).status, 'missing');
  assert.ok(doctor.result.injectionWarnings.every(warning => warning.repair));
  assert.deepEqual(doctor.result.injectionWarnings.find(warning => warning.id === trust.id), trust);
  assert.equal(await readFile(config, 'utf8'), toml);
  assert.deepEqual(doctor.result.project.health.checks
    .filter(check => check.blocking !== false && check.status !== 'pass').map(check => check.name), ['Temporal']);
  assert.equal(doctor.code, 1, 'the existing Temporal check is the sole blocker');
});

for (const status of ['conflict', 'unknown']) {
  test('用户卸载遇到 ' + status + ' 的 Hook 配置时保留共享启动器', {
    skip: status === 'unknown' && process.getuid?.() === 0 && 'root 可读取无权限文件',
  }, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const file = path.join(f.home, '.codex/hooks.json');
    const original = await readFile(file, 'utf8');
    const external = path.join(f.directory, 'user-hooks.json');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const originalLauncher = await readFile(launcher, 'utf8');
    if (status === 'conflict') {
      await writeFile(external, original);
      await rm(file);
      await symlink(external, file);
    } else {
      await chmod(file, 0);
    }

    const options = {user: true, uninstall: true};
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'user-clarification-hook-codex').status, status);
    const launcherStep = item(plan, 'hook-launcher');
    assert.equal(launcherStep.change, 'skip');
    assert.ok(launcherStep.skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    const held = await f.injection('apply', {...options, planId: plan.planId});
    assert.deepEqual(item(held, 'hook-launcher'), launcherStep);
    assert.ok(!held.results.some(row => row.id === 'hook-launcher'));
    assert.equal(item(held.readback, 'cli').status, 'missing');
    assert.equal(await readFile(launcher, 'utf8'), originalLauncher);
    if (status === 'conflict') {
      assert.equal(await readFile(file, 'utf8'), original);
      await rm(file);
      await writeFile(file, original);
    } else {
      await chmod(file, 0o600);
      assert.equal(await readFile(file, 'utf8'), original);
    }

    const retry = await f.injection('plan', options);
    assert.equal(item(retry, 'hook-launcher').change, 'remove');
    const removed = await f.injection('apply', {...options, planId: retry.planId});
    assert.equal(removed.results.find(row => row.id === 'hook-launcher')?.status, 'applied');
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}

test('共享卸载遇到重复的 Codex 声明字段时保留原文和启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  const options = {user: true, uninstall: true};
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const originalLauncher = await readFile(launcher);
  const {hooks} = JSON.parse(await readFile(file, 'utf8'));
  for (const values of [[hooks, {}], [{}, hooks]]) {
    const invalid = '{"hooks":' + JSON.stringify(values[0]) + ',"hooks":' + JSON.stringify(values[1]) + '}';
    await writeFile(file, invalid);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
    await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(await readFile(file, 'utf8'), invalid);
    assert.deepEqual(await readFile(launcher), originalLauncher);
    assert.equal(item(await f.injection('status', {user: true}), 'cli').status, 'missing');
    await f.injection('apply', {user: true});
    assert.equal(await readFile(file, 'utf8'), invalid);
  }

  const unreadableEvent = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'unsupported', command: launcher}]}]}});
  await writeFile(file, unreadableEvent);
  const held = await f.injection('plan', options);
  assert.ok(item(held, 'hook-launcher').skipReason.includes(file));
  await f.injection('apply', {...options, planId: held.planId});
  assert.equal(await readFile(file, 'utf8'), unreadableEvent);
  assert.deepEqual(await readFile(launcher), originalLauncher);

  const customReference = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: launcher}]}]}});
  await writeFile(file, customReference);
  const retained = await f.injection('plan', options);
  assert.ok(item(retained, 'hook-launcher').skipReason.includes(file));
  await f.injection('apply', {...options, planId: retained.planId});
  assert.equal(await readFile(file, 'utf8'), customReference);
  assert.deepEqual(await readFile(launcher), originalLauncher);

  const legacy = JSON.stringify({hooks, keep: true});
  await writeFile(file, legacy);
  const safe = await f.injection('plan', options);
  assert.equal(item(safe, 'hook-launcher').change, 'remove');
  await f.injection('apply', {...options, planId: safe.planId});
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {keep: true});
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  await f.injection('apply', {user: true});

  const thirdPartyOnly = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: 'true'}]}]}});
  await writeFile(file, thirdPartyOnly);
  const retry = await f.injection('plan', options);
  assert.equal(item(retry, 'hook-launcher').change, 'remove');
  await f.injection('apply', {...options, planId: retry.planId});
  assert.equal(await readFile(file, 'utf8'), thirdPartyOnly);
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
});

test('共享卸载保留含无效第三方处理器的混合配置和引用的启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const file = path.join(f.home, '.codex/hooks.json');
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const originalLauncher = await readFile(launcher);
  const {hooks: {UserPromptSubmit}} = JSON.parse(await readFile(file, 'utf8'));
  const options = {user: true, uninstall: true};
  for (const command of ['"$HOME/.local/bin/xieshu-hook" custom', 'xieshu-hook custom']) {
    const hooks = {UserPromptSubmit, Stop: [{hooks: [{type: 'unsupported', command}]}]};
    const mixed = JSON.stringify({hooks});
    await writeFile(file, mixed);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'user-clarification-hook-codex').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.equal(await readFile(file, 'utf8'), mixed);
    assert.deepEqual(await readFile(launcher), originalLauncher);

    // After repair the managed hook can go, but the third party still uses the launcher.
    hooks.Stop[0].hooks[0].type = 'command';
    await writeFile(file, JSON.stringify({hooks}));
    const repaired = await f.injection('plan', options);
    assert.equal(item(repaired, 'user-clarification-hook-codex').change, 'remove');
    assert.equal(item(repaired, 'hook-launcher').change, 'skip');
    await f.injection('apply', {...options, planId: repaired.planId});
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {hooks: {Stop: hooks.Stop}});
    assert.deepEqual(await readFile(launcher), originalLauncher);
  }
});

for (const source of ['Codex TOML', 'Claude', 'Antigravity']) {
  test('共享卸载保留 ' + source + ' 第三方 Hook 所用的启动器', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    f.env.CODEX_HOME = path.join(f.home, 'codex-profile');
    f.env.CLAUDE_CONFIG_DIR = path.join(f.home, 'claude-profile');
    await f.injection('apply', {user: true});
    const toml = path.join(f.env.CODEX_HOME, 'config.toml');
    const options = {user: true, uninstall: true};
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const originalLauncher = await readFile(launcher);
    const cleanPlan = await f.injection('plan', options);
    assert.equal(item(cleanPlan, 'hook-launcher').change, 'remove');

    const command = {
      'Codex TOML': 'hook=$HOME/.local/bin/xieshu-hook; exec "$hook" clarification --agent codex',
      Claude: 'hook="${HOME}/.local/bin/xieshu-hook"; exec "$hook" custom',
      Antigravity: 'hook=xieshu-hook; exec "$hook" custom',
    }[source];
    const thirdParty = {type: 'command', command};
    const file = {'Codex TOML': toml, Claude: path.join(f.env.CLAUDE_CONFIG_DIR, 'settings.json'),
      Antigravity: path.join(f.home, '.gemini/config/hooks.json')}[source];
    let tomlText;
    if (source === 'Codex TOML') {
      tomlText = '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
      await writeFile(file, tomlText);
    } else {
      const settings = JSON.parse(await readFile(file, 'utf8'));
      if (source === 'Claude') settings.hooks.Stop.push({hooks: [thirdParty]});
      else settings.custom = {Stop: [thirdParty]};
      await writeFile(file, JSON.stringify(settings));
    }
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    assert.equal((await f.injection('apply', {...options, planId: cleanPlan.planId})).expired, true);
    if (tomlText) {
      tomlText += '\n[hooks.state."third-party"]\ntrusted_hash = "fixture"\n';
      await writeFile(toml, tomlText);
      assert.equal((await f.injection('plan', options)).planId, plan.planId);
    }
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(applied.results.filter(row => row.status === 'failed').length, 0);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(launcher), originalLauncher);
    if (tomlText) assert.equal(await readFile(file, 'utf8'), tomlText);
    else {
      const kept = JSON.parse(await readFile(file, 'utf8'));
      if (source === 'Claude') assert.deepEqual(kept.hooks.Stop, [{hooks: [thirdParty]}]);
      else assert.deepEqual(kept.custom.Stop, [thirdParty]);
    }
    await rm(file);
    const retry = await f.injection('plan', options);
    assert.equal(item(retry, 'hook-launcher').change, 'remove');
    await f.injection('apply', {...options, planId: retry.planId});
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}

test('共享卸载区分启动器别名、变量目录和已知独立的同名程序', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const dir = path.join(f.directory, 'other');
  await mkdir(dir);
  const other = path.join(dir, 'xieshu-hook');
  const toml = path.join(f.home, '.codex/config.toml');
  const options = {user: true, uninstall: true};

  const setCommand = command => writeFile(toml,
    '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n');
  const launcherStep = async () => item(await f.injection('plan', options), 'hook-launcher');
  await setCommand('bin="$HOME/.local/bin"; hook="$bin/xieshu-hook"; exec "$hook" custom');
  assert.equal((await launcherStep()).change, 'skip');
  await setCommand('hook=xieshu-hook-helper; exec "$hook"');
  assert.equal((await launcherStep()).change, 'remove');
  await setCommand('hook=${XIESHU_HOOK_BIN:-other-xieshu-hook}; exec "$hook"');
  assert.equal((await launcherStep()).change, 'remove');

  await symlink(launcher, other);
  await setCommand('exec "' + other + '" custom');
  assert.equal((await launcherStep()).change, 'skip');
  await rm(other);
  await writeFile(other, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  assert.equal((await launcherStep()).change, 'remove');
  await setCommand('exec "' + other + '" || xieshu-hook custom');
  assert.equal((await launcherStep()).change, 'skip');
});

test('共享卸载按内核的逐段路径解析识别软链后的父目录', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const actual = path.join(f.directory, 'actual');
  const leaf = path.join(actual, 'leaf');
  await mkdir(leaf, {recursive: true});
  const alias = path.join(f.directory, 'entry');
  await symlink(leaf, alias);
  await symlink(launcher, path.join(actual, 'team-hook'));
  await writeFile(path.join(f.directory, 'team-hook'), '#!/bin/sh\necho independent\n', {mode: 0o755});
  const dir = alias + '/..';
  const config = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  for (const command of ['exec "' + dir + '/team-hook" clarification --agent claude',
    'PATH="' + dir + '"; exec team-hook clarification --agent claude']) {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/sh', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), '{}');
    assert.equal(item(await f.injection('plan', options), 'hook-launcher').change, 'skip', command);
  }
});

test('共享卸载按 shell 的工作目录与 AND 列表中的可能路径核对启动器', async t => {
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  for (const operator of [':-', '-']) {
    const scenarios = [
      ['PWD after cd', ({b, target}) => 'cd "' + b + '"; PATH="$PWD/tools"; /usr/bin/timeout 3 ' + target, 'B', 'skip'],
      ['OLDPWD after cd', ({b, target}) => 'cd "' + b + '"; PATH="$OLDPWD/tools"; /usr/bin/timeout 3 ' + target, 'A', 'skip'],
      ['conditional relative PATH and launcher', ({b, target}) => 'cd "' + b + '" && PATH=./tools /usr/bin/timeout 3 ' + target, 'B', 'skip'],
      ['conditional relative PATH and absolute independent program', ({b, target}) =>
        'cd "' + b + '" && PATH=./tools /usr/bin/timeout 3 ' + target, 'B', 'remove'],
      ['skipped conditional assignment before a subsequent command', ({a, b, target}) =>
        'PATH="' + a + '/tools"; false && PATH="' + b + '/tools"; /usr/bin/timeout 3 ' + target, 'A', 'skip'],
    ];
    for (const [name, statement, targetDirectory, change] of scenarios) await t.test(name + ' ' + operator, async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const a = path.join(f.directory, 'A');
      const b = path.join(f.directory, 'B');
      for (const directory of [a, b]) await mkdir(path.join(directory, 'tools'), {recursive: true});
      const env = {...f.env, PWD: a, OLDPWD: b, XIESHU_PROJECT_STATE: f.filename};
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {cwd: a, env})).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const bytes = await readFile(launcher);
      await symlink(launcher, path.join(f.directory, targetDirectory, 'tools/team-hook'));
      const target = '"${TEAM_HOOK' + operator + (change === 'skip' ? 'team-hook' : '/usr/bin/true') + '}"';
      const command = statement({a, b, target}) + ' clarification --agent claude';
      const config = path.join(f.home, '.claude/settings.json');
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => {
        const result = spawnSync('/bin/sh', ['-c', command], {cwd: a, env, input: '', encoding: 'utf8'});
        return [result.status, result.stdout.trim()];
      };
      const expected = [0, change === 'skip' ? '{}' : ''];
      assert.deepEqual(invoke(), expected);
      const plan = await cli('plan', '--user', '--uninstall');
      const step = item(plan, 'hook-launcher');
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.deepEqual({change: step.change, invokedAfter: invoke()}, {change, invokedAfter: expected});
      if (change === 'skip') {
        assert.ok(step.skipReason.includes(config));
        assert.deepEqual(await readFile(launcher), bytes);
      } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    });
  }
});

test('共享卸载区分 shell 未引号参数的字段拆分与完整引号路径', async t => {
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const scenarios = [
    ['split with :-', alias => 'hook="' + alias + ' clarification"; hook=true ${hook:-unused} --agent claude', 'skip', '{}'],
    ['split with -', alias => 'hook="' + alias + ' clarification"; hook=true ${hook-unused} --agent claude', 'skip', '{}'],
    ['quoted executable with a space', alias => 'hook="' + alias + ' clarification"; hook=true "${hook:-unused}"', 'remove', 'quoted'],
    ['independent unquoted command and argument', alias => 'hook="' + alias + '-solo data"; ${hook:-unused}', 'remove', 'data'],
    ['wrapper arguments split from one parameter', alias => 'hook="3 ' + alias + ' clarification"; /usr/bin/timeout $hook --agent claude', 'skip', '{}'],
    ['nonstandard IFS', alias => 'IFS=:; hook="' + alias + ':clarification"; ${hook:-unused} --agent claude', 'skip', '{}'],
    ['pathname expansion after splitting', alias => 'hook="' + alias.replace('team-hook', 'tea?-hook') +
      ' clarification"; ${hook:-unused} --agent claude', 'skip', '{}'],
    ['concatenated command word', alias => 'dir="' + path.dirname(alias) + '"; ${dir}/team-hook clarification --agent claude', 'skip', '{}'],
  ];
  for (const [name, script, change, stdout] of scenarios) await t.test(name, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const bytes = await readFile(launcher);
    const alias = path.join(f.directory, 'tools/team-hook');
    await symlink(launcher, alias);
    await writeFile(alias + ' clarification', '#!/bin/sh\nprintf quoted\n', {mode: 0o755});
    await writeFile(alias + '-solo', '#!/bin/sh\nprintf %s "$1"\n', {mode: 0o755});
    const command = script(alias);
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/sh', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return [result.status, result.stdout.trim()];
    };
    assert.deepEqual(invoke(), [0, stdout]);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, invokedAfter: invoke()}, {change, invokedAfter: [0, stdout]});
    if (change === 'skip') {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), bytes);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
});

test('共享卸载保留第三方通过异名绝对路径软链引用的启动器', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const options = {user: true, uninstall: true};
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const alias = path.join(f.directory, 'team-hook');
  const secondAlias = path.join(f.directory, 'team hook');
  const toml = path.join(f.home, '.codex/config.toml');
  const original = await readFile(launcher);
  await symlink(launcher, alias);
  await symlink(alias, secondAlias);
  const commandConfig = command => '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
  for (const command of ['exec "' + secondAlias + '" clarification --agent codex',
    'hook="' + secondAlias + '"; exec "$hook"', 'exec ' + alias]) {
    await writeFile(toml, commandConfig(command));
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(toml));
  }
  const plan = await f.injection('plan', options);
  const before = await readFile(toml);
  const result = await f.injection('apply', {...options, planId: plan.planId});
  assert.equal(item(result.readback, 'cli').status, 'missing');
  assert.deepEqual(await readFile(secondAlias), original);
  assert.deepEqual(await readFile(toml), before);
  await rm(alias);
  await writeFile(alias, '#!/bin/sh\nexit 0\n', {mode: 0o755});
  const retry = await f.injection('plan', options);
  assert.equal(item(retry, 'hook-launcher').change, 'remove');
});

test('共享卸载核对 timeout 的物理程序、选项和子命令参数', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const tools = path.join(f.directory, 'tools');
  const localTimeout = path.join(tools, 'timeout');
  // Some coreutils builds require the invoked file to keep the utility's name.
  const verifiedAlias = path.join(tools, 'system', 'timeout');
  await mkdir(path.dirname(verifiedAlias), {recursive: true});
  await symlink('/usr/bin/timeout', verifiedAlias);
  await symlink(launcher, path.join(tools, '3'));
  await symlink(launcher, path.join(tools, 'team-hook'));
  await writeFile(localTimeout, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
  const config = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  for (const [statement, change, output] of [
    ['/usr/bin/timeout -vk.3s --signal 15 --foreground --preserve-status -- 2e0s /usr/bin/true', 'remove', ''],
    ['/usr/bin/timeout -sTERM --kill-after=0.25s --verbose 3 /usr/bin/printf %s team-hook', 'remove', 'team-hook'],
    ['/usr/bin/timeout 3 /usr/bin/dirname -- team/team-hook', 'remove', 'team'],
    ['"' + verifiedAlias + '" 3 /usr/bin/timeout --signal=TERM -k 1s 3 /usr/bin/true', 'remove', ''],
    ['/usr/bin/timeout 3 /usr/bin/env team-hook clarification --agent claude', 'skip', '{}'],
    ['"' + localTimeout + '" 3 /usr/bin/true', 'skip', '{}'],
    ['/usr/bin/timeout 3 "' + localTimeout + '" 3 /usr/bin/true', 'skip', '{}'],
    ['/usr/bin/timeout --unknown-option 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout --kill-after=bad 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout --signal=bad 3 /usr/bin/true', 'skip'],
    ['/usr/bin/timeout -k 3', 'skip'],
  ]) {
    const command = 'cd "' + f.directory + '"; PATH=./tools; ' + statement;
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    if (output !== undefined) assert.equal(execFileSync('/bin/sh', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), output, statement);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, change, statement);
    if (change === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
  }
});

test('共享卸载区分有效的变量初始化、字面文本和未知 shell 展开', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const dir = path.join(f.directory, 'team tools');
  const alias = path.join(dir, 'team-hook');
  await mkdir(dir);
  await symlink(path.join(f.home, '.local/bin/xieshu-hook'), alias);
  const config = path.join(f.home, '.claude/settings.json');
  const runVariable = '/usr/bin/timeout 3 "${TEAM_HOOK:-/usr/bin/true}" clarification --agent claude';
  const runName = '/usr/bin/timeout 3 team-hook clarification --agent claude';
  for (const [script, change, stdout, shell = '/bin/sh'] of [
    ['prefix="' + f.directory + '/"; PATH="$prefix"\'team \'"tools":/usr/bin; ' + runName, 'skip', '{}'],
    ['PATH=' + dir.replace(' ', '\\ ') + ':/usr/bin; ' + runName, 'skip', '{}'],
    ['PATH="${UNKNOWN_DIR:-' + dir + '}":/usr/bin; ' + runName, 'skip', '{}'],
    [': \'${TEAM_HOOK:=' + alias + '}\'; ' + runVariable, 'remove', ''],
    [': "\\${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=/usr/bin/true; : "${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=; : "${TEAM_HOOK=' + alias + '}"; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK=; : "${TEAM_HOOK:=' + alias + '}"; ' + runVariable, 'skip', '{}'],
    ['printf %s "${TEAM_HOOK:=' + alias + '}" >/dev/null; ' + runVariable, 'skip', '{}'],
    ['TEAM_HOOK="' + alias + '" command :; ' + runVariable, 'remove', ''],
    ['TEAM_HOOK="' + alias + '"; TEAM_HOOK=/usr/bin/true :; ' + runVariable, 'skip', '{}', '/bin/bash'],
  ]) {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: script}]}]}}));
    assert.equal(execFileSync(shell, ['-c', script], {cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8'}).trim(), stdout, script);
    const plan = await f.injection('plan', {user: true, uninstall: true});
    assert.equal(item(plan, 'hook-launcher').change, change, script);
  }
});

test('共享卸载 CLI 核对 Bash printf 的变量写入和普通文本', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
  const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
  const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
    cwd: f.home, env,
  })).stdout);
  const bin = path.join(f.home, '.local/bin');
  const launcher = path.join(bin, 'xieshu-hook');
  const alias = path.join(f.directory, 'team hook');
  await symlink(launcher, alias);
  await symlink(launcher, path.join(f.directory, 'tools/0'));
  const independent = path.join(f.directory, 'independent');
  await writeFile(independent, '#!/bin/sh\nprintf independent\n', {mode: 0o755});
  const file = path.join(f.home, '.claude/settings.json');
  const run = '; /usr/bin/timeout 3 "$TEAM_HOOK" clarification --agent claude';
  const invoke = (shell, command) => execFileSync(shell, ['-c', command], {
    cwd: f.home, env, input: '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'],
  }).trim();
  const shWrites = invoke('/bin/sh', 'value=no; printf -v value %s yes 2>/dev/null; echo "$value"') === 'yes';
  for (const [command, expected, shell, output] of [
    ['TEAM_HOOK=/usr/bin/true; printf -v TEAM_HOOK %s "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['BASH_TEAM_HOOK=/usr/bin/true; printf -v BASH_TEAM_HOOK %s "' + independent + '"' +
      run.replace('TEAM_HOOK', 'BASH_TEAM_HOOK'), 'remove', '/bin/bash', 'independent'],
    ['TEAM_HOOK="' + alias + '"; printf -v TEAM_HOOK %s "' + independent + '"' + run, 'skip', '/bin/sh', shWrites ? 'independent' : '{}'],
    ['TEAM_HOOK=/usr/bin/true; printf -v TEAM_HOOK %b "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['TEAM_HOOK=/usr/bin/true; printf %n TEAM_HOOK' + run, 'skip', '/bin/bash', '{}'],
    ['TEAM_HOOK=/usr/bin/true; declare -n DEST=TEAM_HOOK; printf -v DEST %s "' + alias + '"' + run, 'skip', '/bin/bash', '{}'],
    ['PATH="' + path.dirname(process.execPath) + '"; printf -v BASH_CMDS %s "' + alias + '"; 0 clarification --agent claude', 'skip', '/bin/bash', '{}'],
    ['printf -- %s "' + alias + '"', 'remove', '/bin/bash', alias],
  ]) {
    await cli('apply', '--user');
    const installed = await readFile(launcher);
    const raw = Buffer.from(JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    await writeFile(file, raw);
    assert.equal(invoke(shell, command), output);
    const plan = await cli('plan', '--user', '--uninstall');
    assert.equal(item(plan, 'hook-launcher').change, expected, command);
    if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(bin, 'xieshu')), {code: 'ENOENT'});
    assert.deepEqual(await readFile(file), raw);
    if (expected === 'skip') assert.deepEqual(await readFile(launcher), installed);
    else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    assert.equal(invoke(shell, command), output);
  }
});

for (const scenario of ['分段 PATH', '参数赋值', '失效解释器', '冒号前缀赋值', '多个独立目标']) {
  test('共享卸载 CLI 核对 shell ' + scenario + ' 的实际目标', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
      cwd: f.home, env,
    })).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const bytes = await readFile(launcher);
    const shared = path.join(f.directory, 'team tools');
    const independent = path.join(f.directory, 'other tools');
    await mkdir(shared);
    await mkdir(independent);
    await symlink(launcher, path.join(shared, 'team-hook'));
    await writeFile(path.join(independent, 'team-hook'), '#!/bin/sh\nprintf independent\n', {mode: 0o755});
    const config = path.join(f.home, '.claude/settings.json');
    const first = path.join(f.directory, 'tools');
    let cases = [[shared, 'skip', '{}'], [independent, 'remove', 'independent']];
    if (scenario === '失效解释器') {
      await writeFile(path.join(first, 'team-hook'), '#!' + path.join(first, 'missing') + '\n', {mode: 0o755});
    } else if (scenario === '多个独立目标') {
      await symlink('/usr/bin/true', path.join(first, 'team-hook'));
      cases = [[independent, 'remove', '']];
    }
    for (const [dir, change, output] of cases) {
      const program = path.join(dir, 'team-hook');
      const run = '/usr/bin/timeout 3 "${TEAM_HOOK:-/usr/bin/true}"';
      const scripts = {
        '分段 PATH': 'PATH=' + f.directory + '/"' + path.basename(dir) + '":/usr/bin; /usr/bin/timeout 3 team-hook',
        '参数赋值': ': "${TEAM_HOOK:=' + program + '}"; ' + run,
        '多个独立目标': 'PATH="' + first + ':' + dir + '"; /usr/bin/timeout 3 team-hook',
        '失效解释器': 'PATH="' + first + '":' + f.directory + '/"' + path.basename(dir) + '":"' + shared +
          '":/usr/bin; /usr/bin/timeout 3 team-hook',
        '冒号前缀赋值': 'TEAM_HOOK="' + program + '" :; TEAM_HOOK="' + path.join(shared, 'team-hook') +
          '" /usr/bin/true; ' + run,
      };
      const command = scripts[scenario] + ' clarification --agent claude';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, change, command);
      if (change === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(applied.readback, 'cli').status, 'missing');
      if (change === 'skip') assert.deepEqual(await readFile(launcher), bytes);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });
}

async function checkBashLauncherUninstall(t, configure) {
  for (const dependent of [true, false]) await t.test(dependent ? '共享启动器' : '独立程序', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const bin = path.join(f.home, '.local/bin');
    const launcher = path.join(bin, 'xieshu-hook');
    const {command, expected, searchPath = f.env.PATH} = await configure(f, launcher, dependent);
    const env = {...f.env, PATH: searchPath, XIESHU_PROJECT_STATE: f.filename, _: '/usr/bin/true'};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args],
      {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const installed = await readFile(launcher);
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/bash', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return {status: result.status, stdout: result.stdout, stderr: result.stderr};
    };
    const before = invoke();
    assert.deepEqual([before.status, before.stdout.trim()], typeof expected === 'function' ? expected(installed) : expected);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(bin, 'xieshu')), {code: 'ENOENT'});
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, after: invoke()}, {change: dependent ? 'skip' : 'remove', after: before});
    if (dependent) {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), installed);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
}

for (const expansion of ['$_', '{team,other}', '{team,\\\nother}', '班组@2/{team,other}']) {
  test('共享卸载 CLI 核对 Bash 展开 ' + expansion.replace('\n', '换行') + ' 的实际目标', async t => {
    await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
      const expression = path.join(f.directory, expansion);
      const targetDirectory = path.dirname(expression);
      await mkdir(targetDirectory, {recursive: true});
      const target = path.join(targetDirectory, 'team');
      if (dependent) await symlink(launcher, target);
      else await writeFile(target, '#!/bin/sh\nprintf "%s" "$1"\n', {mode: 0o755});
      const lastArgument = expansion === '$_';
      const command = lastArgument
        ? 'TOOL=/usr/bin/true; true "' + target + '"; printf -v TOOL %s "$_"; /usr/bin/timeout 3 "$TOOL" clarification --agent claude'
        : '/usr/bin/timeout 3 ' + expression;
      // The second brace word becomes the launcher's unrecognized subcommand (exit 64).
      const expected = dependent ? (lastArgument ? [0, '{}'] : [64, ''])
        : [0, lastArgument ? 'clarification' : path.join(targetDirectory, 'other')];
      return {command, expected};
    });
  });
}

test('共享卸载 CLI 核对 Bash 续行拼接的变量名和 timeout 目标', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    const tools = path.join(f.directory, 'tools');
    if (!dependent) {
      await writeFile(path.join(tools, path.basename(launcher)), '#!/bin/sh\nprintf "%s\\n" "$@"\n', {mode: 0o755});
    }
    const command = 'TO\\\nOL=xieshu-hook; /usr/bin/timeout 3 "${TOOL:-/usr/bin/true}" /tmp/{one,\\\ntwo}';
    return {command, searchPath: tools + path.delimiter + path.dirname(launcher),
      expected: dependent ? [64, ''] : [0, '/tmp/one\n/tmp/two']};
  });
});

test('共享卸载 CLI 核对 Bash 命令哈希变量的普通赋值', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    // Bash exposes the command hash table as an associative array. A scalar assignment sets key 0.
    const command = dependent
      ? 'BASH_C\\\nMDS="' + launcher + '"; 0 clarification --agent claude'
      : 'TO\\\nOL=/usr/bin/true; "$TOOL" clarification --agent claude';
    return {command, searchPath: '/usr/bin:/bin', expected: dependent ? [0, '{}'] : [0, '']};
  });
});

test('共享卸载 CLI 核对 cat 从当前目录读取的文件操作数', async t => {
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    const file = path.join(f.home, 'team-hook');
    if (dependent) await symlink(launcher, file);
    else await writeFile(file, 'independent\n');
    const operand = dependent ? 'team-hook' : '"' + file + '"';
    const command = 'TO\\\nOL=/usr/bin/cat; /usr/bin/timeout 3 "$TOOL" ' + operand;
    return {command, searchPath: '/usr/bin:/bin',
      expected: dependent ? installed => [0, installed.toString('utf8').trim()] : [0, 'independent']};
  });
});

test('共享卸载 CLI 区分叫作 basename 的 cat 与系统 basename', async t => {
  const tools = await mkdtemp(path.join(os.tmpdir(), 'xieshu-cat-alias-'));
  t.after(() => rm(tools, {recursive: true, force: true}));
  const alias = path.join(tools, 'basename');
  await symlink('/usr/bin/cat', alias);
  // Some multicall distributions dispatch or reject the invocation by basename.
  const probe = spawnSync(alias, [], {input: 'cat probe\n', encoding: 'utf8'});
  if (probe.status !== 0 || probe.stdout !== 'cat probe\n') {
    return t.skip('本机系统 cat 不以异名执行文件读取');
  }
  await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
    await symlink(launcher, path.join(f.home, 'team-hook'));
    const program = dependent ? alias : '/usr/bin/basename';
    return {command: '/usr/bin/timeout 3 "' + program + '" team-hook', searchPath: '/usr/bin:/bin',
      expected: dependent ? installed => [0, installed.toString('utf8').trim()] : [0, 'team-hook']};
  });
});

for (const [options, lines] of [['', 10], ['-n 1 -- ', 1]]) {
  test('共享卸载 CLI 保护 head 按工作目录读取的裸文件名 ' + options.trim(), async t => {
    await checkBashLauncherUninstall(t, async (f, launcher, dependent) => {
      const file = path.join(f.home, 'team-hook');
      if (dependent) await symlink(launcher, file);
      else await writeFile(file, 'first\nsecond\n');
      const operand = dependent ? 'team-hook' : '"' + file + '"';
      return {command: '/usr/bin/head ' + options + operand, searchPath: '/usr/bin:/bin',
        expected: installed => {
          const content = dependent ? installed.toString('utf8') : 'first\nsecond\n';
          return [0, content.split('\n').slice(0, lines).join('\n').trim()];
        }};
    });
  });
}

test('共享卸载按 shell 的引号、注释和成对反斜杠解释续行', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const config = path.join(f.home, '.claude/settings.json');
  const continued = '\\\n';
  const literal = path.join(f.home, '.local/bin', 'xieshu-' + continued + 'hook');
  await writeFile(literal, '#!/bin/sh\nprintf independent\n', {mode: 0o755});
  const run = '; /usr/bin/timeout 3 "${TOOL:-/usr/bin/true}" clarification --agent claude';
  for (const [prefix, change, output] of [
    ['TOOL="' + literal + '"', 'skip', '{}'],
    ["TOOL='" + literal + "'", 'remove', 'independent'],
    ['# comment' + continued + 'TOOL=xieshu-hook', 'skip', '{}'],
    ['printf %s \\' + continued + 'TOOL=xieshu-hook', 'skip', '\\{}'],
  ]) {
    const command = prefix + run;
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/bash', ['-c', command], {
      cwd: f.home, env: f.env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim(), output);
    const plan = await f.injection('plan', {user: true, uninstall: true});
    assert.equal(item(plan, 'hook-launcher').change, change, JSON.stringify(command));
  }
});

test('共享卸载区分文件访问、路径文本与重定向目标', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const alias = path.join(f.directory, 'team-hook');
  await symlink(launcher, alias);
  const operand = '"' + alias + '"';
  const file = path.join(f.home, '.claude/settings.json');
  const options = {user: true, uninstall: true};
  const shell = command => execFileSync('/bin/sh', ['-c', command], {
    cwd: f.home, env: {...f.env, INPUT_FILE: alias}, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
  });
  const settings = command => JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
  for (const [command, expected] of [
    ['test -x ' + operand, 'skip'], ['[ -e ' + operand + ' ]', 'skip'], ['/bin/cat ' + operand + ' >/dev/null', 'skip'],
    [operand + ' clarification --agent claude >/dev/null', 'skip'], [operand + '>/dev/null clarification --agent claude', 'skip'],
    ['/usr/bin/true < ' + operand, 'skip'], ['/usr/bin/true < "$INPUT_FILE"', 'skip'],
    ['/usr/bin/basename ' + operand + ' >/dev/null', 'remove'], ['/usr/bin/true >/dev/null', 'remove'],
    ['/usr/bin/true>/dev/null', 'remove'], ['/usr/bin/dirname ' + operand + ' 2>> "/dev/null"', 'remove'],
    ['[ -e /dev/null ]', 'remove'], ['test sample = sample', 'remove'],
  ]) {
    await writeFile(file, settings(command));
    shell(command);
    assert.equal(item(await f.injection('plan', options), 'hook-launcher').change, expected, command);
  }
  const final = '/usr/bin/basename ' + operand + ' >/dev/null';
  await writeFile(file, settings(final));
  const plan = await f.injection('plan', options);
  await f.injection('apply', {...options, planId: plan.planId});
  await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  assert.equal(await readFile(file, 'utf8'), settings(final));
  assert.equal(shell(final), '');
});

for (const operator of ['', ':-', '-']) {
  test('共享卸载 CLI 识别系统 timeout 的时长和执行目标 ' + (operator || '直接调用'), async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
      cwd: f.home, env,
    })).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const bytes = await readFile(launcher);
    await symlink(launcher, path.join(f.directory, 'tools/team-hook'));
    const config = path.join(f.home, '.claude/settings.json');
    for (const [target, expected, output] of [['team-hook', 'skip', '{}'], ['/usr/bin/true', 'remove', '']]) {
      const word = operator ? '"${TEAM_HOOK' + operator + target + '}"' : target;
      const command = 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 ' + word + ' clarification --agent claude';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, expected, command);
      if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      if (expected === 'skip') assert.deepEqual(await readFile(launcher), bytes);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(config, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });
}

for (const operator of [':-', '-']) {
  for (const utility of ['basename', 'dirname']) {
    test('共享卸载 CLI 区分软链的执行与数据参数 ' + utility + ' ' + operator, async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
      const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
        cwd: f.home, env,
      })).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const installed = await readFile(launcher);
      const tools = path.join(f.directory, 'tools');
      const alias = path.join(tools, 'team-hook');
      const wrapper = path.join(tools, utility);
      await symlink(launcher, alias);
      await writeFile(wrapper, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
      const config = path.join(f.home, '.claude/settings.json');
      const run = script => execFileSync('/bin/sh', ['-c', script], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      const set = script => writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command: script}]}]}}));
      const command = program => 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 "${TEAM_HOOK' +
        operator + program + '}" "' + alias + '"';
      const pure = command('/usr/bin/' + utility);
      const data = utility === 'basename' ? 'team-hook' : tools;
      const execute = '"' + alias + '" clarification --agent claude';
      for (const [script, output] of [[execute, '{}'], [command(wrapper), '{}'],
        [pure + '; ' + execute, data + '\n{}']]) {
        await set(script);
        assert.equal(run(script), output);
        const plan = await cli('plan', '--user', '--uninstall');
        assert.equal(item(plan, 'hook-launcher').change, 'skip', script);
        assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      }
      // A redirect is interpreted by the shell, even when the executable only prints text.
      await set(pure + ' < "' + alias + '"');
      const hold = await cli('plan', '--user', '--uninstall');
      assert.equal(item(hold, 'hook-launcher').change, 'skip');
      const held = await cli('apply', '--user', '--uninstall', '--plan-id', hold.planId);
      assert.equal(item(held.readback, 'cli').status, 'missing');
      assert.deepEqual(await readFile(launcher), installed);

      await set(pure);
      const before = await readFile(config);
      assert.equal(run(pure), data);
      const safe = await cli('plan', '--user', '--uninstall');
      assert.equal(item(safe, 'hook-launcher').change, 'remove');
      await cli('apply', '--user', '--uninstall', '--plan-id', safe.planId);
      await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.deepEqual(await readFile(config), before);
      assert.equal(run(pure), data);
    });
  }

  test('共享卸载 CLI 区分系统 basename 的数据与同名包装程序的子命令 ' + operator, async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
      cwd: f.home, env,
    })).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const tools = path.join(f.directory, 'tools');
    await symlink(launcher, path.join(tools, 'clarification'));
    const wrapper = path.join(tools, 'basename');
    await writeFile(wrapper, '#!/bin/sh\nexec "$1" clarification --agent claude\n', {mode: 0o755});
    const file = path.join(f.home, '.claude/settings.json');
    for (const [program, expected, output] of [[wrapper, 'skip', '{}'], ['basename', 'skip', '{}'],
      ['/usr/bin/basename', 'remove', 'clarification']]) {
      const command = 'cd "' + f.directory + '"; PATH=./tools; /usr/bin/timeout 3 "${TEAM_HOOK' +
        operator + program + '}" clarification';
      const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(file, raw);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), output);
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, expected, command);
      if (expected === 'skip') assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      if (expected === 'skip') assert.deepEqual(await readFile(launcher), installed);
      else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(file, 'utf8'), raw);
      assert.equal(invoke(), output);
    }
  });

  for (const scenario of ['包装程序', '临时赋值']) {
    test('共享卸载 CLI 保护' + scenario + '调用的 ' + operator + ' 默认程序', async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
      const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
      const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args], {
        cwd: f.home, env,
      })).stdout);
      await cli('apply', '--user');
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const installed = await readFile(launcher);
      await symlink(launcher, path.join(f.directory, 'tools/team-hook'));
      const file = path.join(f.home, '.claude/settings.json');
      const candidate = '"${TEAM_HOOK' + operator + 'team-hook}"';
      const timeout = '"' + await locate('timeout') + '" 3 ';
      const statement = scenario === '包装程序' ? timeout + candidate :
        'hook=' + candidate + '; hook=true "$hook"';
      const command = 'cd "' + f.directory + '"; PATH=./tools; ' + statement + ' clarification --agent claude';
      const settings = command => JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      const raw = settings(command);
      await writeFile(file, raw);
      const invoke = script => execFileSync('/bin/sh', ['-c', script], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(command), '{}');
      const plan = await cli('plan', '--user', '--uninstall');
      assert.equal(item(plan, 'hook-launcher').change, 'skip');
      assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
      const result = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
      assert.equal(item(result.readback, 'cli').status, 'missing');
      await assert.rejects(readFile(path.join(f.home, '.local/bin/xieshu')), {code: 'ENOENT'});
      assert.deepEqual(await readFile(launcher), installed);
      assert.equal(await readFile(file, 'utf8'), raw);
      assert.equal(invoke(command), '{}');

      const tools = path.join(f.directory, 'tools');
      await writeFile(path.join(tools, 'independent'), '#!/bin/sh\nprintf independent\n', {mode: 0o755});
      const control = 'PATH="' + tools + '"; ' + (scenario === '包装程序' ?
        timeout + '"${TEAM_HOOK' + operator + 'independent}"' : 'hook=independent; hook=team-hook "$hook"');
      await writeFile(file, settings(control));
      assert.equal(invoke(control), 'independent');
      const retry = await cli('plan', '--user', '--uninstall');
      assert.equal(item(retry, 'hook-launcher').change, 'remove');
      await cli('apply', '--user', '--uninstall', '--plan-id', retry.planId);
      await assert.rejects(readFile(launcher), {code: 'ENOENT'});
      assert.equal(await readFile(file, 'utf8'), settings(control));
      assert.equal(invoke(control), 'independent');
    });
  }

  for (const context of ['条件分支', '切换工作目录']) {
    test('共享卸载在' + context + '中保留 ' + operator + ' 默认值可调用的启动器', async t => {
      const f = await fixture(t);
      f.update(store => store.put({...f.registration, state: 'removed'}));
      await f.injection('apply', {user: true});
      const launcher = path.join(f.home, '.local/bin/xieshu-hook');
      const saved = await readFile(launcher);
      const tools = path.join(f.directory, 'tools');
      await symlink(launcher, path.join(tools, 'team-hook'));
      const env = {...f.env, PATH: tools + path.delimiter + f.env.PATH};
      const invocation = '"${TEAM_HOOK' + operator + 'team-hook}" clarification --agent claude';
      const command = context === '条件分支' ? 'if true; then exec ' + invocation + '; fi' :
        'cd "' + f.directory + '" && PATH=./tools ' + invocation;
      const config = path.join(f.home, '.claude/settings.json');
      const contents = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
      await writeFile(config, contents);
      const invoke = () => execFileSync('/bin/sh', ['-c', command], {
        cwd: f.home, env, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
      }).trim();
      assert.equal(invoke(), '{}');
      const options = {user: true, uninstall: true, env};
      const plan = await f.injection('plan', options);
      assert.equal(item(plan, 'hook-launcher').change, 'skip');
      assert.ok(item(plan, 'hook-launcher').skipReason.includes(config));
      const applied = await f.injection('apply', {...options, planId: plan.planId});
      assert.equal(item(applied.readback, 'cli').status, 'missing');
      assert.deepEqual(await readFile(launcher), saved);
      assert.equal(await readFile(config, 'utf8'), contents);
      assert.equal(invoke(), '{}');
    });
  }

  test('共享卸载按 PATH 的首个可执行文件核对 ' + operator + ' 默认命令', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const first = path.join(f.directory, 'first');
    const second = path.join(f.directory, 'second');
    await mkdir(first);
    await mkdir(second);
    const shadow = path.join(first, 'team-hook');
    await writeFile(shadow, '#!/bin/sh\nprintf "%s\\n" independent\n', {mode: 0o644});
    await symlink(launcher, path.join(second, 'team-hook'));
    const env = {...f.env, PATH: [first, second, f.env.PATH].join(path.delimiter)};
    const options = {user: true, uninstall: true, env};
    const config = operator === ':-' ? path.join(f.home, '.claude/settings.json') : path.join(f.home, '.codex/config.toml');
    const setCommand = command => {
      const handler = {type: 'command', command};
      return writeFile(config, operator === ':-' ? JSON.stringify({hooks: {Stop: [{hooks: [handler]}]}}) :
        '[[hooks.Stop]]\nhooks = [{type="command", command=' + JSON.stringify(command) + '}]\n');
    };
    const command = 'hook=${TEAM_HOOK' + operator + 'team-hook}; exec "$hook" clarification --agent claude';
    const invoke = (script = command, shellEnv = env) => execFileSync('/bin/sh', ['-c', script], {
      cwd: f.home, env: shellEnv, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8',
    }).trim();
    const plan = async () => f.injection('plan', options);
    await setCommand(command);
    const original = await readFile(config);
    assert.equal(invoke(), '{}');
    const protect = await plan();
    assert.equal(item(protect, 'hook-launcher').change, 'skip');
    assert.ok(item(protect, 'hook-launcher').skipReason.includes(config));
    const applied = await f.injection('apply', {...options, planId: protect.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(launcher), installed);
    assert.deepEqual(await readFile(config), original);
    assert.equal(invoke(), '{}');

    for (const [script, expected] of [
      ['exec team-hook custom', 'skip'],
      ['hook=team-hook; exec "$hook" custom', 'skip'],
      ['cd "' + f.directory + '"; PATH=./tools; exec team-hook custom', 'skip'],
      ['exec "team""-hook" custom', 'skip'],
      ['printf "%s" "$(team-hook clarification --agent claude)"', 'skip'],
      ["printf '%s' team-hook", 'remove'],
      ["printf '%s' '$(team-hook)'", 'remove'],
      ["printf '%s' 'if true; then team-hook; fi'", 'remove'],
      ['label=${TEAM_HOOK' + operator + 'team-hook}; printf "%s" "$label"', 'remove'],
    ]) {
      await setCommand(script);
      assert.equal(item(await plan(), 'hook-launcher').change, expected, script);
    }
    await chmod(shadow, 0o755);
    const reversed = {...f.env, PATH: [second, first, f.env.PATH].join(path.delimiter)};
    for (const [prefix, ambient, expected, output] of [
      ['PATH="' + second + ':$PATH"; ', env, 'skip', '{}'],
      ['PATH="' + first + '"; ', reversed, 'remove', 'independent'],
      ['PATH="' + second + '" /bin/true; ', env, 'remove', 'independent'],
      ['PATH="$(printf %s ' + second + ')"; ', env, 'skip', '{}'],
    ]) {
      const script = prefix + command;
      await setCommand(script);
      assert.equal(invoke(script, ambient), output);
      const observed = await f.injection('plan', {...options, env: ambient});
      assert.equal(item(observed, 'hook-launcher').change, expected, script);
    }
    await setCommand('PATH="$(printf %s ' + second + ')"; label=team-hook; printf "%s" "$label"');
    assert.equal(item(await plan(), 'hook-launcher').change, 'remove');
    await setCommand(command);
    assert.equal(invoke(), 'independent');
    const remove = await plan();
    assert.equal(item(remove, 'hook-launcher').change, 'remove');
    await f.injection('apply', {...options, planId: remove.planId});
    await assert.rejects(readFile(launcher), {code: 'ENOENT'});
    assert.deepEqual(await readFile(config), original);
    assert.equal(invoke(), 'independent');
  });

  test('共享卸载核对 shell 默认值 ' + operator + ' 中异名软链的实际目标', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const options = {user: true, uninstall: true};
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const alias = path.join(f.directory, 'team-hook');
    const spacedAlias = path.join(f.directory, 'team hook');
    const backslashAlias = path.join(f.directory, 'team\\hook');
    const toml = path.join(f.home, '.codex/config.toml');
    const installed = await readFile(launcher);
    await symlink(launcher, alias);
    await symlink(alias, spacedAlias);
    await symlink(alias, backslashAlias);

    const commandConfig = word => {
      const command = 'hook=${XIESHU_HOOK_BIN' + operator + word + '}; exec "$hook" clarification --agent codex';
      return '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
    };
    const planFor = async word => {
      await writeFile(toml, commandConfig(word));
      return f.injection('plan', options);
    };
    const plan = await planFor(alias);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(toml));
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    assert.deepEqual(await readFile(alias), installed);
    assert.equal(await readFile(toml, 'utf8'), commandConfig(alias));

    const spellings = ['"' + spacedAlias + '"', "'" + spacedAlias + "'", spacedAlias, spacedAlias.replace(' ', '\\ '),
      '"' + backslashAlias + '"', backslashAlias.replace('\\', '\\\\')];
    for (const spelling of spellings) {
      assert.equal(item(await planFor(spelling), 'hook-launcher').change, 'skip', spelling);
    }
    // A value with further substitutions cannot be resolved statically.
    assert.equal(item(await planFor(f.directory + '/$HOOK_NAME'), 'hook-launcher').change, 'skip');
    await rm(alias);
    await writeFile(alias, '#!/bin/sh\nexit 0\n', {mode: 0o755});
    const other = path.join(f.directory, 'xieshu-hook');
    await symlink(alias, other);
    for (const spelling of [alias, other, ...spellings]) {
      assert.equal(item(await planFor(spelling), 'hook-launcher').change, 'remove', spelling);
    }
  });

  test('共享卸载保留 shell 默认值 ' + operator + ' 引用的启动器', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    await f.injection('apply', {user: true});
    const options = {user: true, uninstall: true};
    const file = path.join(f.home, '.codex/config.toml');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const installed = await readFile(launcher);
    const command = 'hook=${XIESHU_HOOK_BIN' + operator + 'xieshu-hook}; exec "$hook" custom';
    const toml = '[[hooks.Stop]]\nhooks = [{ type = "command", command = ' + JSON.stringify(command) + ' }]\n';
    await writeFile(file, toml);
    const plan = await f.injection('plan', options);
    assert.equal(item(plan, 'hook-launcher').change, 'skip');
    assert.ok(item(plan, 'hook-launcher').skipReason.includes(file));
    assert.equal(item(plan, 'cli').change, 'remove');
    const applied = await f.injection('apply', {...options, planId: plan.planId});
    assert.equal(applied.results.some(row => row.status === 'failed'), false);
    assert.deepEqual(await readFile(launcher), installed);
    assert.equal(await readFile(file, 'utf8'), toml);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
  });
}

test('共享卸载 CLI 按 /bin/sh 的词边界保留全角空格路径', async t => {
  for (const dependent of [true, false]) await t.test(dependent ? '启动器软链' : '同名独立程序', async t => {
    const f = await fixture(t);
    f.update(store => store.put({...f.registration, state: 'removed'}));
    const env = {...f.env, XIESHU_PROJECT_STATE: f.filename};
    const project = fileURLToPath(new URL('../bin/project.mjs', import.meta.url));
    const cli = async (...args) => JSON.parse((await exec(process.execPath, [project, 'injection', ...args],
      {cwd: f.home, env})).stdout);
    await cli('apply', '--user');
    const launcher = path.join(f.home, '.local/bin/xieshu-hook');
    const original = await readFile(launcher);
    const program = path.join(f.directory, 'team\u3000hook');
    if (dependent) await symlink(launcher, program);
    else await writeFile(program, '#!/bin/sh\nprintf "%s %s %s" "$1" "$2" "$3"\n', {mode: 0o755});
    const command = '/usr/bin/timeout 3 ' + program + ' clarification --agent claude';
    const config = path.join(f.home, '.claude/settings.json');
    const raw = JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}});
    await writeFile(config, raw);
    const invoke = () => {
      const result = spawnSync('/bin/sh', ['-c', command], {cwd: f.home, env, input: '', encoding: 'utf8'});
      return [result.status, result.stdout.trim()];
    };
    const expected = [0, dependent ? '{}' : 'clarification --agent claude'];
    assert.deepEqual(invoke(), expected);
    const plan = await cli('plan', '--user', '--uninstall');
    const step = item(plan, 'hook-launcher');
    const applied = await cli('apply', '--user', '--uninstall', '--plan-id', plan.planId);
    assert.equal(item(applied.readback, 'cli').status, 'missing');
    await assert.rejects(readFile(path.join(f.home, '.local/bin/xieshu')), {code: 'ENOENT'});
    assert.equal(await readFile(config, 'utf8'), raw);
    assert.deepEqual({change: step.change, after: invoke()}, {change: dependent ? 'skip' : 'remove', after: expected});
    if (dependent) {
      assert.ok(step.skipReason.includes(config));
      assert.deepEqual(await readFile(launcher), original);
    } else await assert.rejects(readFile(launcher), {code: 'ENOENT'});
  });
});

test('共享卸载区分 shell 的空白分隔符、参数拆分和重定向文件名', async t => {
  const f = await fixture(t);
  f.update(store => store.put({...f.registration, state: 'removed'}));
  await f.injection('apply', {user: true});
  const launcher = path.join(f.home, '.local/bin/xieshu-hook');
  const config = path.join(f.home, '.claude/settings.json');
  const prefix = path.join(f.directory, 'input');
  await writeFile(prefix, 'independent');
  const inspect = async (command, change, output) => {
    await writeFile(config, JSON.stringify({hooks: {Stop: [{hooks: [{type: 'command', command}]}]}}));
    assert.equal(execFileSync('/bin/sh', ['-c', command], {cwd: f.home, env: f.env, encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']}).trim(), output);
    const step = item(await f.injection('plan', {user: true, uninstall: true}), 'hook-launcher');
    assert.equal(step.change, change, JSON.stringify(command));
    if (change === 'skip') assert.ok(step.skipReason.includes(config));
  };

  for (const char of ['\u3000', '\u00a0', '\r', '\v', '\f', '\u2028']) {
    const program = prefix + char + 'hook';
    await symlink(launcher, program);
    await inspect('/usr/bin/timeout 3 ' + program + ' clarification --agent claude', 'skip', '{}');
    await inspect('args="' + program + '\tclarification"; /usr/bin/timeout 3 $args --agent claude', 'skip', '{}');
    // The shorter path also exists. Opening it must not hide the full redirection target.
    await inspect('/usr/bin/true <' + program, 'skip', '');
    await inspect('/usr/bin/true <"' + prefix + '"' + char + 'hook', 'skip', '');
    await rm(program);
    await writeFile(program, 'independent');
    await inspect('/usr/bin/true <' + program, 'remove', '');
  }

  await inspect('/usr/bin/true\t' + launcher, 'remove', '');
  await inspect('/usr/bin/true\n' + launcher + ' clarification --agent claude', 'skip', '{}');
});

test('同一安装面的容器需求独立回读，最后一个需求退出后才卸载', async t => {
  const f = await fixture(t);
  const {projectId} = f.update(store => store.projectIdentity(repository));
  f.update(store => store.putContainer({projectId, containerId: 'second', businessType: 'single-pr', name: 'second'}));
  await setSetting('gitHooks.installationRequested', true, {filename: f.filename, repository, containerId: 'second'});
  await setSetting('gitHooks.installationRequested', false, {filename: f.filename, repository});
  const install = await f.injection('apply');
  assert.equal(gitHook(install.readback).status, 'pass');
  assert.equal(f.update(store => store.projectConfig(projectId)).document.gitHooks.installationRequested, false);
  const installed = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const retained = await f.injection('apply', {uninstall: true});
  assert.deepEqual(gitHook(retained).demanders, [{repository, containerId: 'second'}]);
  assert.equal(gitHook(retained).status, 'retained');
  assert.equal((await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim(), installed);
  f.update(store => store.deleteContainer(projectId, 'second'));
  const removed = await f.injection('apply', {uninstall: true});
  assert.equal(gitHook(removed).change, 'remove');
  await assert.rejects(stat(installed), {code: 'ENOENT'});
});

test('authoritative injection updates only project config and keeps the writer Floor when uninstalling', async t => {
  const f = await fixture(t);
  const floor = 'agent-pretool-guard';
  const item = (report, id) => report.items.find(row => row.id === id);
  const {projectId} = f.update(store => {
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    return store.projectIdentity(repository);
  });
  const db = new DatabaseSync(f.filename);
  t.after(() => db.close());
  db.exec(`CREATE TABLE flow_plugins(id TEXT, scope TEXT, data TEXT);
    INSERT INTO flow_plugins VALUES('agent-pretool-guard', 'repository:${repository}', '{"enabled":false}');`);
  for (const verb of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER freeze_${verb} BEFORE ${verb} ON flow_plugins
      BEGIN SELECT RAISE(ABORT, 'flow_plugins frozen'); END`);
  }
  const install = await f.injection('plan');
  assert.equal(item(install, floor).status, 'pass');
  assert.equal(item(install, floor).change, 'skip');
  const installed = await f.injection('apply', {planId: install.planId});
  assert.equal(gitHook(installed.readback).status, 'pass');
  assert.ok(installed.results.every(row => row.status === 'applied'), JSON.stringify(installed.results));
  assert.equal(f.update(store => store.projectConfig(projectId)).document.clarification.enabled, true);
  assert.ok(db.prepare("SELECT count(*) AS n FROM change_stream WHERE entity_kind='project-config'").get().n > 0);

  f.update(store => {
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
    store.putContainerConfigOverride(projectId, 'single-pr-default', {set: {'gitHooks.installationRequested': true}},
      {expectedRevision: 0});
  });
  db.exec('DROP TABLE flow_plugins');
  const retained = await f.injection('apply', {uninstall: true});
  assert.equal(gitHook(retained).status, 'retained');
  assert.equal(item(retained, floor).change, 'skip');
  assert.deepEqual(f.update(store => store.projectConfig(projectId)).document, {
    schemaVersion: 1, admission: {requireApprovedRevision: true}, clarification: {enabled: false}, gitHooks: {installationRequested: false},
    guards: {stop: {enabled: false}},
  });
  const shared = await f.injection('plan', {user: true, uninstall: true});
  assert.match(shared.blockers.flatMap(row => row.reasons).join(), /容器需求共享 Git Hook/);
  f.update(store => store.putContainerConfigOverride(projectId, 'single-pr-default',
    {unset: ['gitHooks']}, {expectedRevision: 1}));
  const removed = await f.injection('apply', {uninstall: true});
  assert.ok(removed.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
  const user = await f.injection('apply', {user: true, uninstall: true});
  assert.deepEqual(user.blockers, []);
  assert.ok(user.results.length > 0);
  assert.ok(user.results.every(row => row.status === 'applied'));
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='flow_plugins'").get(), undefined);
  f.update(store => store.save({...store.get(repository), state: 'removed'}));
  assert.equal(item(await f.injection('status'), floor).status, 'disabled');
});

test('authoritative injection skips Git Hook installation for an acceptance-only project', async t => {
  const f = await fixture(t, {acceptanceOnly: true});
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
  });
  const plan = await f.injection('plan');
  assert.equal(gitHook(plan).status, 'disabled');
  assert.equal(gitHook(plan).change, 'skip');
  const applied = await f.injection('apply');
  assert.equal(gitHook(applied.readback).status, 'disabled');
  assert.ok(applied.results.every(row => row.status === 'applied'), JSON.stringify(applied.results));
});

function interruptedProjectUninstall(f, set) {
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import {openProjectStore} from './src/control/project-store.mjs';
    const store = openProjectStore(process.argv[1]);
    const repository = process.argv[2];
    const {projectId} = store.projectIdentity(repository);
    store.acquireInjectionLease({repository, intent: 'uninstall'});
    const {revision} = store.projectConfig(projectId);
    store.putProjectConfig(projectId, {set: JSON.parse(process.argv[3])}, {expectedRevision: revision});
    process.kill(process.pid, 'SIGKILL');
  `, f.filename, repository, JSON.stringify(set)], {env: f.env, timeout: 60000});
  assert.equal(child.signal, 'SIGKILL');
  return child.pid;
}

test('authoritative acceptance-only recovery releases an interrupted uninstall without installing Git Hooks', async t => {
  const f = await fixture(t, {acceptanceOnly: true});
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
  });
  await f.injection('apply');
  const ownerPid = interruptedProjectUninstall(f, {'clarification.enabled': false});
  const db = new DatabaseSync(f.filename);
  try { db.exec('DROP TABLE IF EXISTS flow_plugins'); } finally { db.close(); }
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');

  const lock = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks.lock');
  await mkdir(lock, {recursive: true});
  await symlink(String(ownerPid), path.join(lock, 'owner'));
  await writeFile(path.join(lock, 'uninstall'), '');
  const recovery = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovery.readback).status, 'disabled');
  assert.equal(item(recovery.readback, 'requirement-clarification').status, 'pass');
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
  assert.equal(injectionLease(f), undefined);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('authoritative recovery preserves external Git Hooks when no Git Hook is demanded', async t => {
  for (const scenario of ['external hooksPath', 'default hooks directory', 'orphaned fingerprint', 'mixed hooksPath']) {
    await t.test(scenario, async t => {
      const f = await fixture(t, {acceptanceOnly: true});
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putContainer({projectId, containerId: 'acceptance', businessType: 'acceptance', name: 'acceptance'});
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
      });
      await f.injection('apply');
      const gitDirectory = path.join(f.main, '.git');
      const stateDirectory = path.join(gitDirectory, 'xieshu-v2');
      const managedDirectory = path.join(stateDirectory, 'git-hooks');
      const externalDirectory = path.join(f.directory, 'external-hooks');
      const file = path.join(scenario === 'default hooks directory' ? path.join(gitDirectory, 'hooks') : externalDirectory, 'pre-commit');
      const content = '#!/bin/sh\n# User-owned Git hook\nexit 0\n';
      await mkdir(path.dirname(file), {recursive: true});
      await writeFile(file, content, {mode: 0o755});
      const configured = [];
      if (scenario !== 'default hooks directory') configured.push(externalDirectory);
      if (scenario === 'mixed hooksPath') configured.push(managedDirectory);
      for (const value of configured) await f.git(f.main, 'config', '--local', '--add', 'core.hooksPath', value);

      const ownerPid = interruptedProjectUninstall(f, {'clarification.enabled': false});
      const lock = path.join(stateDirectory, 'git-hooks.lock');
      if (scenario === 'external hooksPath') {
        await mkdir(lock, {recursive: true});
        await symlink(String(ownerPid), path.join(lock, 'owner'));
        await writeFile(path.join(lock, 'uninstall'), '');
      }
      const receipt = path.join(stateDirectory, 'git-hooks-fingerprint.json');
      const invalidReceipt = JSON.stringify({hooksPath: managedDirectory, manifestSha256: '0'.repeat(64)});
      if (scenario === 'orphaned fingerprint') {
        await mkdir(stateDirectory, {recursive: true});
        await writeFile(receipt, invalidReceipt);
      }
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
      if (scenario === 'external hooksPath') {
        const setInstance = state => f.update(store => store.putInstance({projectId: store.projectIdentity(repository).projectId,
          containerId: 'acceptance', instanceId: 'busy-acceptance', state}));
        setInstance('active');
        await assert.rejects(recoverRepoInjectionCLI(f), /uninstall-recovery-required/);
        assert.equal(injectionLease(f).state, 'recovery-required');
        assert.equal(await readFile(path.join(lock, 'uninstall'), 'utf8'), '');
        setInstance('closed');
      }
      if (scenario === 'orphaned fingerprint' || scenario === 'mixed hooksPath') {
        await assert.rejects(recoverRepoInjectionCLI(f), /uninstall-recovery-required/);
        assert.equal(injectionLease(f).state, 'recovery-required');
        if (scenario === 'orphaned fingerprint') assert.equal(await readFile(receipt, 'utf8'), invalidReceipt);
      } else {
        const recovered = await recoverRepoInjectionCLI(f);
        assert.ok(recovered.results.some(row => row.id === 'git-hooks' && row.change === 'remove' && row.status === 'applied'));
        assert.equal(gitHook(recovered.readback).status, 'disabled');
        await assert.rejects(stat(lock), {code: 'ENOENT'});
        await assert.rejects(stat(managedDirectory), {code: 'ENOENT'});
        assert.equal(injectionLease(f), undefined);
        assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
      }
      assert.equal(await readFile(file, 'utf8'), content);
      assert.equal((await stat(file)).mode & 0o777, 0o755);
      if (configured.length) assert.equal(await f.git(f.main, 'config', '--get-all', 'core.hooksPath'), configured.join('\n') + '\n');
      else await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
    });
  }
});

test('recovery finishes a partially removed Git Hook once the container withdraws its last demand', async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const receipt = path.join(f.main, '.git', 'xieshu-v2', 'git-hooks-fingerprint.json');
  await killedApply(f, true);
  // Recover a partial removal started before file hashes were recorded.
  await writeFile(path.join(path.dirname(directory), 'git-hooks.lock', 'uninstall'), '');
  // Simulate interruption after unlinking one of the fingerprinted files.
  await rm(path.join(directory, 'pre-commit'));
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    store.putContainerConfigOverride(projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  });
  const recovered = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovered.readback).status, 'disabled');
  await assert.rejects(stat(directory), {code: 'ENOENT'});
  await assert.rejects(stat(receipt), {code: 'ENOENT'});
  assert.equal(injectionLease(f), undefined);
});

test('recovery cleans Git Hook uninstall remnants after all managed files are gone', async t => {
  for (const scenario of ['receipt and directories', 'directories only', 'invalid receipt']) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.injection('apply');
      const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
      const receipt = path.join(path.dirname(directory), 'git-hooks-fingerprint.json');
      const lock = path.join(path.dirname(directory), 'git-hooks.lock');
      const marker = path.join(lock, 'uninstall');
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
        store.putContainerConfigOverride(projectId, 'single-pr-default',
          {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
      });
      await killedApply(f, true);
      const {files} = JSON.parse(await readFile(marker, 'utf8'));
      for (const [file] of files) await rm(path.join(directory, file));
      await rm(path.join(directory, 'push-token'));
      assert.ok((await stat(directory)).isDirectory());
      await assert.rejects(admit(f, 'after-hook-files-removed'), /uninstall-recovery-required/);
      await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});

      if (scenario === 'invalid receipt') {
        await writeFile(receipt, JSON.stringify({hooksPath: directory, manifestSha256: '0'.repeat(64)}));
        await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
        await Promise.all([stat(directory), stat(receipt), stat(marker)]);
        assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
        return;
      }
      if (scenario === 'directories only') await rm(receipt);
      else assert.ok((await stat(receipt)).isFile());

      const recovered = await recoverRepoInjectionCLI(f);
      assert.ok(recovered.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
      assert.equal(gitHook(recovered.readback).status, 'disabled');
      for (const file of [directory, receipt, lock]) await assert.rejects(stat(file), {code: 'ENOENT'});
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
      assert.ok(await admit(f, 'after-hook-files-removed'));
    });
  }
});

test('a graceful partial Git Hook uninstall failure preserves its evidence for explicit recovery', {
  skip: process.getuid?.() === 0 || process.platform === 'win32' ? 'requires non-root POSIX directory permissions' : false,
}, async t => {
  const f = await fixture(t);
  await f.injection('apply');
  const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
  const protectedDir = path.join(directory, 'src', 'agents');
  f.update(store => {
    const {projectId} = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    store.putContainerConfigOverride(projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
  });
  await chmod(protectedDir, 0o500);
  let failed;
  try {
    const repoList = await f.run('orca', ['repo', 'list']);
    const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', `
      import {command} from './src/agents/native-orca.mjs';
      import {projectInjection} from './src/control/project-injection.mjs';
      const [options, repoList] = JSON.parse(process.argv[1]);
      const result = await projectInjection('apply', {...options, run: (program, args, cwd) =>
        program === 'git' ? command(program, args, cwd) : repoList});
      console.log(JSON.stringify(result));
    `, JSON.stringify([{repository, filename: f.filename, home: f.home, snapshot: {checks: []}, uninstall: true},
      repoList])], {env: f.env, timeout: 60000});
    failed = JSON.parse(stdout);
  } finally { await chmod(protectedDir, 0o700); }
  assert.match(failed.results.find(row => row.id === 'git-hooks')?.reason, /EACCES/);
  assert.equal(injectionLease(f).state, 'recovery-required');
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), 'uninstall-recovery-required');
  const lock = path.join(path.dirname(directory), 'git-hooks.lock');
  assert.ok((await stat(path.join(lock, 'uninstall'))).isFile());
  await assert.rejects(stat(path.join(directory, 'pre-commit')), {code: 'ENOENT'});
  const recovered = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(gitHook(recovered.readback).status, 'disabled');
  await assert.rejects(stat(directory), {code: 'ENOENT'});
  await assert.rejects(stat(lock), {code: 'ENOENT'});
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('authoritative injection applies the confirmed plan without overwriting a default container declaration', async t => {
  const f = await fixture(t);
  const containerId = 'single-pr-default';
  const {projectId} = f.update(store => {
    const owner = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
    const row = store.container(owner.projectId, containerId);
    store.putContainer({...row, config: {...row.config, gitHooks: {installationRequested: false}}});
    return owner;
  });
  const plan = await f.injection('plan');
  assert.equal(gitHook(plan).change, 'skip');
  const confirmed = await f.injection('apply', {planId: plan.planId});
  assert.equal(confirmed.expired, undefined);
  assert.equal(gitHook(confirmed.readback).status, 'disabled');
  const unconfirmed = await f.injection('apply');
  assert.equal(gitHook(unconfirmed.readback).status, 'disabled');
  assert.ok(!unconfirmed.results.some(row => row.id === 'git-hooks'));
  assert.equal(f.update(store => {
    store.save(store.get(repository));
    return store.container(projectId, containerId).config.gitHooks?.installationRequested;
  }), false);
  await assert.rejects(f.git(f.main, 'config', '--get', 'core.hooksPath'), {code: 1});
});

test('authoritative recovery reinstalls the hooks demanded by a container with the project switch disabled', async t => {
  const f = await fixture(t);
  const {projectId} = f.update(store => {
    const owner = store.projectIdentity(repository);
    store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'retired'});
    store.putContainerConfigOverride(owner.projectId, 'single-pr-default',
      {set: {'gitHooks.installationRequested': true}}, {expectedRevision: 0});
    return owner;
  });
  await f.injection('apply');
  interruptedProjectUninstall(f, {'gitHooks.installationRequested': false});
  await assert.rejects(f.injection('apply'), /uninstall-recovery-required/);

  const recovery = await f.injection('apply', {recoverStaleLease: true});
  assert.equal(item(recovery.readback, 'project-git-hooks').status, 'disabled');
  assert.equal(gitHook(recovery.readback).status, 'pass');
  assert.ok(recovery.results.some(row => row.id === 'git-hooks' && row.status === 'applied'));
  assert.equal(f.update(store => store.projectConfig(projectId).document.gitHooks.installationRequested), false);
  assert.equal(injectionLease(f), undefined);
  assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
});

test('recovery authenticates remaining files from an older Hook installation', async t => {
  for (const [scenario, change] of [
    ['verified older bytes are removed', null],
    ['changed remaining bytes block recovery', 'file'],
    ['rewriting the marker cannot override the installation receipt', 'marker'],
  ]) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      await f.injection('apply');
      const directory = (await f.git(f.main, 'config', '--get', 'core.hooksPath')).trim();
      const receipt = path.join(path.dirname(directory), 'git-hooks-fingerprint.json');
      const oldSource = path.join(directory, 'src/agents/git-hook-check.mjs');
      await writeFile(oldSource, '// Installed by an older release\n' + await readFile(oldSource, 'utf8'));
      await rm(path.join(directory, 'src/agents/path-scope-extensions.mjs'));
      const paths = ['pre-commit', 'pre-push', 'src/agents/git-hook-check.mjs', 'src/domain/path-policy.mjs',
        'src/domain/project.mjs', 'src/domain/issue-task.mjs'];
      const files = await Promise.all(paths.map(async name => [name,
        createHash('sha256').update(await readFile(path.join(directory, name))).digest('hex')]));
      const saved = {hooksPath: directory,
        manifestSha256: createHash('sha256').update(JSON.stringify(files)).digest('hex')};
      await writeFile(receipt, JSON.stringify(saved));
      f.update(store => {
        const {projectId} = store.projectIdentity(repository);
        store.putConfigMigration({migrationKey: 'container-config-v1', phase: 'cutover-frozen'});
        store.putContainerConfigOverride(projectId, 'single-pr-default',
          {set: {'gitHooks.installationRequested': false}}, {expectedRevision: 0});
      });
      await killedApply(f, true);
      const marker = path.join(path.dirname(directory), 'git-hooks.lock', 'uninstall');
      assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), {schemaVersion: 1, ...saved, files});
      await rm(path.join(directory, 'pre-commit'));

      if (change) {
        const changed = '// Changed after the uninstall was interrupted\n';
        await writeFile(oldSource, changed);
        if (change === 'marker') {
          files.find(([name]) => name === 'src/agents/git-hook-check.mjs')[1] = createHash('sha256').update(changed).digest('hex');
          await writeFile(marker, JSON.stringify({schemaVersion: 1, ...saved, files}));
        }
        await assert.rejects(f.injection('apply', {recoverStaleLease: true}), /uninstall-recovery-required/);
        assert.equal(await readFile(oldSource, 'utf8'), changed);
        assert.equal(injectionLease(f).state, 'recovery-required');
        return;
      }
      const recovered = await f.injection('apply', {recoverStaleLease: true});
      assert.equal(gitHook(recovered.readback).status, 'disabled');
      await assert.rejects(stat(directory), {code: 'ENOENT'});
      await assert.rejects(stat(receipt), {code: 'ENOENT'});
      assert.equal(f.update(store => store.uninstallAdmissionBlocker(repository)), null);
    });
  }
});
